/**
 * Needs attention, in the window (owner 2026-12-27): which windows, on every connected host,
 * are waiting for the user, have failed, or have just finished. Built only from the statuses
 * main already reports with each session listing; no AI, nothing sent.
 *
 * Waiting and failed are read straight from the latest listing. "Finished" is a change, not a
 * state: a window that was running and is now back at its shell prompt (or exited cleanly).
 * It stays listed until the user opens it, dismisses it, or it starts running again.
 *
 * Pure: the hook in App.tsx keeps the state and calls these.
 */
import type { WindowAgentStatus } from '../shared/ipc';
import type { AgentStatus, Host, TmuxSession } from './types';

/** `stopped`: an agent ended its turn. Never called finished: only the user can judge that. */
export type AttentionKind = 'awaiting' | 'failed' | 'stopped' | 'done';

export interface AttentionState {
  /** Each window's status in the latest listing, by window key. */
  statuses: Map<string, AgentStatus | null>;
  /** When each window entered its current status, as far as this window has seen. */
  since: Map<string, number>;
  /** Windows that finished, and when. */
  done: Map<string, number>;
  /** `key kind` pairs the user dismissed; cleared when that window changes status. */
  dismissed: Set<string>;
}

export interface AttentionItem {
  key: string;
  host: Host;
  session: TmuxSession;
  windowId: string;
  /** 1-based position among the session's windows; null when it has just one. */
  windowNumber: number | null;
  kind: AttentionKind;
  /** The kind in words, saying "may be" only where it is a guess. */
  label: string;
  since: number;
}

export function emptyAttention(): AttentionState {
  return { statuses: new Map(), since: new Map(), done: new Map(), dismissed: new Set() };
}

export const windowKey = (hostId: string, sessionId: string, windowId: string): string => `${hostId} ${sessionId} ${windowId}`;

function kindOfStatus(status: AgentStatus | null): AttentionKind | null {
  return status === 'awaiting-you' ? 'awaiting' : status === 'failed' ? 'failed' : null;
}

/** The window in front of the user, when belayterm itself is. */
export interface Watched {
  hostId: string;
  sessionId: string;
  windowId: string;
}

/**
 * The next state from a fresh host list. Hosts that are not connected, or not listed, drop out.
 * An agent that stops in the `watched` window is not news: Claude ends its turn after every
 * reply, and the user is reading that reply.
 */
export function nextAttention(previous: AttentionState, hosts: readonly Host[], now: number, watched: Watched | null = null): AttentionState {
  const next = emptyAttention();
  for (const host of hosts) {
    if (host.state !== 'connected' || host.sessionsStatus !== 'ready') {
      continue;
    }
    for (const session of host.sessions) {
      for (const window of session.windowStatuses) {
        const key = windowKey(host.id, session.id, window.windowId);
        const before = previous.statuses.get(key);
        const status = window.status;
        next.statuses.set(key, status);
        const changed = before !== undefined && before !== status;
        next.since.set(key, changed || before === undefined ? now : (previous.since.get(key) ?? now));
        const finishedNow = before === 'running' && (status === 'idle-shell' || status === 'finished' || status === 'stopped');
        const doneAt = finishedNow ? now : status === 'idle-shell' || status === 'finished' || status === 'stopped' ? previous.done.get(key) : undefined;
        const read =
          status === 'stopped' && watched?.hostId === host.id && watched.sessionId === session.id && watched.windowId === window.windowId;
        if (doneAt !== undefined && !read) {
          next.done.set(key, doneAt);
        }
        if (!changed) {
          for (const kind of ['awaiting', 'failed', 'stopped', 'done'] as const) {
            if (previous.dismissed.has(`${key} ${kind}`)) {
              next.dismissed.add(`${key} ${kind}`);
            }
          }
        }
      }
    }
  }
  return next;
}

const ORDER: Record<AttentionKind, number> = { awaiting: 0, failed: 1, stopped: 2, done: 3 };

/** What the panel lists: waiting first, then failed, then stopped, then finished; oldest first in each. */
export function attentionItems(state: AttentionState, hosts: readonly Host[]): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const host of hosts) {
    if (host.state !== 'connected' || host.sessionsStatus !== 'ready') {
      continue;
    }
    for (const session of host.sessions) {
      session.windowStatuses.forEach((window, index) => {
        const key = windowKey(host.id, session.id, window.windowId);
        const kind = kindOfStatus(window.status) ?? (state.done.has(key) ? (window.status === 'stopped' ? 'stopped' : 'done') : null);
        if (kind === null || state.dismissed.has(`${key} ${kind}`)) {
          return;
        }
        items.push({
          key,
          host,
          session,
          windowId: window.windowId,
          windowNumber: session.windowStatuses.length > 1 ? index + 1 : null,
          kind,
          label: kindLabel(kind, window),
          since: (kind === 'done' || kind === 'stopped' ? state.done.get(key) : state.since.get(key)) ?? 0,
        });
      });
    }
  }
  return items.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || a.since - b.since);
}

export function dismiss(state: AttentionState, item: Pick<AttentionItem, 'key' | 'kind'>): AttentionState {
  const dismissed = new Set(state.dismissed);
  dismissed.add(`${item.key} ${item.kind}`);
  return { ...state, dismissed };
}

/** Opening a window is reading it: a "finished" note for it has done its job. */
export function opened(state: AttentionState, hostId: string, sessionId: string): AttentionState {
  const prefix = `${hostId} ${sessionId} `;
  const done = new Map([...state.done].filter(([key]) => !key.startsWith(prefix)));
  return done.size === state.done.size ? state : { ...state, done };
}

/** How many windows are running, across connected hosts: what the empty panel reports. */
export function runningCount(hosts: readonly Host[]): number {
  return hosts
    .filter((host) => host.state === 'connected')
    .reduce((total, host) => total + host.sessions.reduce((sum, session) => sum + session.windowStatuses.filter((w) => w.status === 'running').length, 0), 0);
}

export const KIND_LABEL: Record<AttentionKind, string> = {
  awaiting: 'May be waiting for you',
  failed: 'Failed',
  stopped: 'Ready to check',
  done: 'Finished',
};

export function kindLabel(kind: AttentionKind, window: Pick<WindowAgentStatus, 'reported' | 'asks'>): string {
  if (kind === 'awaiting' && window.reported === true) {
    return window.asks === 'permission' ? 'Asks for your permission' : window.asks === 'question' ? 'Asks you a question' : 'Waiting for you';
  }
  return KIND_LABEL[kind];
}

/** "just now", "4 min", "2 h": how long, from main's own clock readings in this window. */
export function ago(since: number, now: number): string {
  const minutes = Math.floor((now - since) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${String(minutes)} min`;
  return `${String(Math.floor(minutes / 60))} h`;
}
