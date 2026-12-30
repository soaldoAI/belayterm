/**
 * The attached tmux sessions, by the opaque id the renderer is given for each (phase 4).
 *
 * The renderer holds an `attachId` and nothing else: no host address, no channel, no pane. It
 * can only name an attachment this registry handed out, and through it only the windows tmux
 * reported for that session (attachment.ts). An id is random, so one renderer cannot guess
 * another attachment's.
 */
import { randomUUID } from 'node:crypto';

import type { AttachEvent, AttachOpenResult } from '../shared/ipc.js';
import type { HostService } from './ssh/host-service.js';
import { Attachment } from './tmux/attachment.js';
import { isSessionId } from './tmux/control.js';
import { SeenLinks } from './seen-links.js';

/** Far more than one person works in at once; a cap so a looping renderer cannot open channels without end. */
export const MAX_ATTACHMENTS = 32;

interface Entry {
  hostId: string;
  attachment: Attachment;
}

export class AttachmentRegistry {
  private readonly entries = new Map<string, Entry>();
  /** What each attachment's panes printed, for attach:openLink. */
  private readonly links = new SeenLinks();

  constructor(
    private readonly hosts: HostService,
    private readonly notify: (event: AttachEvent) => void,
  ) {}

  async open(hostId: string, sessionId: string): Promise<AttachOpenResult> {
    if (!isSessionId(sessionId)) {
      throw new Error('not a tmux session id');
    }
    if (this.entries.size >= MAX_ATTACHMENTS) {
      return { ok: false, problem: 'too-many' };
    }
    const attachId = randomUUID();
    let attachment: Attachment | null = null;
    // Bytes may arrive before openControl resolves; they wait here until the attachment exists.
    const early: Buffer[] = [];
    let earlyClose: { code: number | null } | null = null;

    const opened = await this.hosts.openControl(hostId, sessionId, {
      onData: (chunk) => {
        if (attachment === null) {
          early.push(Buffer.from(chunk));
        } else {
          attachment.receive(chunk);
        }
      },
      onClose: (code) => {
        if (attachment === null) {
          earlyClose = { code };
        } else {
          attachment.channelClosed(code);
        }
      },
    });
    if (!opened.ok) {
      return opened;
    }

    const created = new Attachment(
      sessionId,
      {
        write: (text) => opened.channel.write(text),
        close: () => opened.channel.close(),
      },
      (event) => {
        if (event.kind === 'ended') {
          this.entries.delete(attachId);
          this.links.forget(attachId);
          opened.channel.close();
          this.notify({ attachId, kind: 'ended', reason: event.reason });
        } else if (event.kind === 'windows') {
          this.notify({ attachId, kind: 'windows', windows: event.windows });
        } else if (event.kind === 'journal') {
          this.notify({ attachId, kind: 'journal', journal: { ...event.journal } });
        } else if (event.kind === 'sizing') {
          this.notify({ attachId, kind: 'sizing', biggerElsewhere: event.biggerElsewhere });
        } else {
          this.links.record(attachId, event.windowId, event.data);
          this.notify({ attachId, kind: event.kind, windowId: event.windowId, data: new Uint8Array(event.data) });
        }
      },
      () => {
        void this.checkSession(attachId);
      },
    );
    attachment = created;
    this.entries.set(attachId, { hostId, attachment: created });
    for (const chunk of early) {
      created.receive(chunk);
    }
    const closedEarly = earlyClose as { code: number | null } | null;
    if (closedEarly !== null) {
      created.channelClosed(closedEarly.code);
    }
    return { ok: true, attachId };
  }

  /** The host an attachment is on, for a pasted picture (attach:pasteImage). */
  hostOf(attachId: string): string | undefined {
    return this.entries.get(attachId)?.hostId;
  }

  /** Whether this attachment's panes printed exactly `url` (attach:openLink). */
  sawLink(attachId: string, url: string): boolean {
    return this.links.saw(attachId, url);
  }

  get(attachId: string): Attachment | undefined {
    return this.entries.get(attachId)?.attachment;
  }

  /** Leaves every session running. Before a host is disconnected, and on quit. */
  detachHost(hostId: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.hostId === hostId) {
        entry.attachment.detach();
      }
    }
  }

  detachAll(): void {
    for (const entry of [...this.entries.values()]) {
      entry.attachment.detach();
    }
  }

  /**
   * tmux said some session came or went. tmux 3.1c gives an attached client no other sign
   * that its own session was killed (test/fixtures/tmux/control-tmux-3.1c.txt), so ask with a
   * fresh `list-sessions` over the same connection.
   */
  private async checkSession(attachId: string): Promise<void> {
    const entry = this.entries.get(attachId);
    if (entry === undefined) {
      return;
    }
    const listed = await this.hosts.listSessions(entry.hostId);
    if (listed.ok && !listed.sessions.some((session) => session.id === entry.attachment.sessionIdentifier)) {
      entry.attachment.sessionGone();
    }
  }
}
