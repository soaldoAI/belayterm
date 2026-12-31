/**
 * Needs attention (owner 2026-12-27): telling the user when a window on any connected host
 * starts waiting for them, fails, or finishes, even with belayterm in the background.
 *
 * Built on the window statuses belayterm already reads (tmux/agent-status.ts): no AI, nothing
 * sent anywhere. This file only compares one listing of a host with the one before and says
 * what changed; index.ts decides whether to show a system notification.
 *
 * Only CHANGES count. The first listing after a host connects sets the baseline and says
 * nothing, so connecting never floods the user with a notification per window. A window seen
 * for the first time says nothing either. The same window and kind is not repeated within
 * REPEAT_AFTER_MS, so a status that flickers cannot nag.
 */
import type { AgentAsks, AgentStatus, SessionListResult } from '../shared/ipc.js';

/** `stopped`: an agent ended its turn. Never called finished: only the user can judge that. */
export type AttentionKind = 'awaiting' | 'failed' | 'stopped' | 'done';

export interface AttentionEvent {
  hostId: string;
  sessionId: string;
  /** Display only: tmux's name for the session. */
  sessionName: string;
  windowId: string;
  /** 1-based position among the session's windows; null when the session has just one. */
  windowNumber: number | null;
  kind: AttentionKind;
  /** With `awaiting`, when the agent itself says it waits; without it, that is a guess. */
  reported?: true;
  asks?: AgentAsks;
}

export const REPEAT_AFTER_MS = 5 * 60_000;

/** What a change from one status to the next means to the user, if anything. */
export function kindOf(before: AgentStatus | null | undefined, after: AgentStatus | null): AttentionKind | null {
  if (before === undefined || before === after) {
    return null;
  }
  if (after === 'awaiting-you') {
    return 'awaiting';
  }
  if (after === 'failed') {
    return 'failed';
  }
  if (before === 'running' && after === 'stopped') {
    return 'stopped';
  }
  // A program that was printing is back at the shell prompt, or exited cleanly.
  if (before === 'running' && (after === 'idle-shell' || after === 'finished')) {
    return 'done';
  }
  return null;
}

export class AttentionWatch {
  /** Per host: each window's status in the last listing, keyed `sessionId windowId`. */
  private readonly last = new Map<string, Map<string, AgentStatus | null>>();
  /** When each `host session window kind` was last reported. */
  private readonly reported = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  observe(hostId: string, result: SessionListResult): AttentionEvent[] {
    if (!result.ok) {
      // A failed listing is no evidence either way: keep the baseline.
      return [];
    }
    const before = this.last.get(hostId);
    const next = new Map<string, AgentStatus | null>();
    const events: AttentionEvent[] = [];
    for (const session of result.sessions) {
      session.windowStatuses.forEach((window, index) => {
        const key = `${session.id} ${window.windowId}`;
        next.set(key, window.status);
        if (before === undefined) {
          return;
        }
        const kind = kindOf(before.get(key), window.status);
        if (kind === null || this.recentlyReported(`${hostId} ${key} ${kind}`)) {
          return;
        }
        events.push({
          hostId,
          sessionId: session.id,
          sessionName: session.name,
          windowId: window.windowId,
          windowNumber: session.windowStatuses.length > 1 ? index + 1 : null,
          kind,
          ...(window.reported === undefined ? {} : { reported: window.reported }),
          ...(window.asks === undefined ? {} : { asks: window.asks }),
        });
      });
    }
    this.last.set(hostId, next);
    return events;
  }

  /** The host disconnected: its next listing is a new baseline, not a change. */
  forget(hostId: string): void {
    this.last.delete(hostId);
  }

  private recentlyReported(key: string): boolean {
    const now = this.now();
    const at = this.reported.get(key);
    if (at !== undefined && now - at < REPEAT_AFTER_MS) {
      return true;
    }
    this.reported.set(key, now);
    return false;
  }
}

const KIND_WORDS: Record<AttentionKind, string> = {
  awaiting: 'may be waiting for you',
  failed: 'failed',
  stopped: 'has stopped and is ready to check',
  done: 'finished',
};

/** The event in words. "May be" only where it is a guess. */
function kindWords(event: AttentionEvent): string {
  if (event.kind === 'awaiting' && event.reported === true) {
    return event.asks === 'permission' ? 'asks for your permission' : event.asks === 'question' ? 'asks you a question' : 'is waiting for you';
  }
  return KIND_WORDS[event.kind];
}

const KIND_TITLE: Record<AttentionKind, string> = {
  awaiting: 'A session needs you',
  failed: 'Something failed',
  stopped: 'An agent has stopped',
  done: 'Something finished',
};

/** One window, as the notification and the panel name it: `agents · window 2 on build-box`. */
export function placeText(event: Pick<AttentionEvent, 'sessionName' | 'windowNumber'>, alias: string): string {
  const window = event.windowNumber === null ? '' : ` · window ${String(event.windowNumber)}`;
  return `${event.sessionName}${window} on ${alias}`;
}

/**
 * One notification for everything one listing found, so a burst is one notice. The host is
 * named by the alias the user gave it, as the sidebar does; this is shown on this computer
 * only, never logged or sent.
 */
export function notificationText(events: readonly AttentionEvent[], aliasOf: (hostId: string) => string): { title: string; body: string } | null {
  const [first] = events;
  if (first === undefined) {
    return null;
  }
  if (events.length === 1) {
    return { title: KIND_TITLE[first.kind], body: `${placeText(first, aliasOf(first.hostId))} ${kindWords(first)}.` };
  }
  const shown = events.slice(0, 3).map((event) => `${placeText(event, aliasOf(event.hostId))} ${kindWords(event)}`);
  const more = events.length > 3 ? ` and ${String(events.length - 3)} more` : '';
  return { title: `${String(events.length)} sessions need a look`, body: `${shown.join('; ')}${more}.` };
}
