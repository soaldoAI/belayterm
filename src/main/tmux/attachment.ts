/**
 * One attached tmux session, driven over control mode (DESIGN §3 "Attachment", §8 phase 4).
 *
 * Sits between a byte stream (the SSH channel running `tmux -C attach`, see
 * commands.ts `attachControlCommand`) and the renderer, and keeps the renderer's half of the
 * deal narrow: the renderer names windows by tmux id and sends keystrokes, a size, or one of
 * four actions. It never names a pane and never writes a tmux command. Which pane a window's
 * keystrokes go to, and every line written to tmux, is decided here (control-commands.ts).
 *
 * Knows nothing about SSH or Electron, so the whole state machine is tested by replaying the
 * real control-mode streams in test/fixtures/tmux/control-*.txt.
 *
 * What a window shows: its ACTIVE pane. Split windows get one terminal showing the active
 * pane at its own size; the tab says how many panes the window has. Drawing splits natively
 * is later work (DESIGN §5), and showing one pane honestly beats drawing a layout wrong.
 */
import type { AttachEndReason, AttachedWindow, JournalState } from '../../shared/ipc.js';
import { ControlParser, isPaneId, isWindowId, type ControlEvent } from './control.js';
import {
  closePanePipe,
  isTerminalSize,
  JOURNAL_STATUS_REPLIES,
  journalOff,
  journalOn,
  journalPane,
  journalStatus,
  killSession as killSessionCommand,
  killWindow as killWindowCommand,
  listWindows,
  newWindow as newWindowCommand,
  PANE_SNAPSHOT_REPLIES,
  paneSnapshot,
  refreshClientSize,
  renameWindow as renameWindowCommand,
  selectWindow as selectWindowCommand,
  sendKeys,
  type ControlCommand,
} from './control-commands.js';
import { TMUX_NOT_FOUND_EXIT } from './commands.js';
import { displayName } from './sessions.js';

/** What the attachment writes to. In the app, an SSH channel's stdin. */
export interface ControlLink {
  write(text: string): void;
  close(): void;
}

export type AttachmentEvent =
  | { kind: 'windows'; windows: AttachedWindow[] }
  | { kind: 'output'; windowId: string; data: Buffer }
  | { kind: 'reset'; windowId: string; data: Buffer }
  | { kind: 'journal'; journal: JournalState }
  | { kind: 'ended'; reason: AttachEndReason };

/** More windows than this in one session is a server misbehaving, not a workload. */
export const MAX_WINDOWS = 1000;
/** The most keystroke bytes one `input` call may carry: a generous paste. */
export const MAX_INPUT_BYTES = 64 * 1024;

type ReplyHandler = (ok: boolean, lines: string[]) => void;

interface WindowState extends AttachedWindow {
  paneId: string;
}

interface PanePipe {
  paneId: string;
  piped: boolean;
}

const PANE_PIPE = /^(%\d{1,9})\|([01])$/;

/**
 * The two replies of `journalStatus`: the session's mark, then `%id|0/1` per pane. Null when
 * anything is not what tmux prints (test/fixtures/tmux/journal-tmux-*.txt).
 */
export function parseJournalStatus(
  mark: readonly string[],
  paneLines: readonly string[],
): { on: boolean; panes: PanePipe[] } | null {
  if (mark.length > 1 || paneLines.length > MAX_WINDOWS * 16) {
    return null;
  }
  const panes: PanePipe[] = [];
  for (const text of paneLines) {
    const match = text.match(PANE_PIPE);
    if (match === null) {
      return null;
    }
    panes.push({ paneId: match[1] ?? '', piped: match[2] === '1' });
  }
  return { on: mark[0] === 'on', panes };
}

/** Control and invisible characters out, length capped: a name is display text. */
function windowName(raw: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return displayName(raw.replace(/[\u0000-\u001f\u007f]/g, '\uFFFD'));
}

const COUNT = /^\d{1,9}$/;

/** One `list-windows -F WINDOW_FORMAT` line, or null. The name is last and may contain `|`. */
export function parseWindowLine(text: string): WindowState | null {
  const parts = text.split('|');
  if (parts.length < 8) {
    return null;
  }
  const [id, index, active, panes, paneId, columns, rows] = parts;
  if (
    !isWindowId(id) ||
    !isPaneId(paneId) ||
    ![index, active, panes, columns, rows].every((value) => value !== undefined && COUNT.test(value))
  ) {
    return null;
  }
  return {
    id,
    index: Number(index),
    active: active === '1',
    panes: Number(panes),
    paneId,
    columns: Number(columns),
    rows: Number(rows),
    name: windowName(parts.slice(7).join('|')),
  };
}

/**
 * The pane as `capture-pane -p -e -S -N` printed it — history, then the screen — plus where
 * the cursor was, as bytes a terminal can replay: clear, home, each line on its own line, so
 * the history scrolls up into the terminal's scrollback and the last pane_height lines are
 * the screen; then the cursor put back, counted from the top of that screen.
 */
export function screenFromSnapshot(cursorLine: string | undefined, rows: readonly string[]): Buffer {
  const cursor = /^(\d{1,5})\|(\d{1,5})\|/.exec(cursorLine ?? '');
  // `-J` keeps a line's trailing blanks, and 3.1c and 3.2a pad with them (fixtures): dropped,
  // as tmux drops them without `-J`. The cursor is placed by position, so nothing moves.
  const body = rows.map((row) => row.replace(/ +$/, '')).join('\r\n');
  const place = cursor === null ? '' : `\x1b[${String(Number(cursor[2]) + 1)};${String(Number(cursor[1]) + 1)}H`;
  return Buffer.from(`\x1b[0m\x1b[H\x1b[2J${body}\x1b[0m${place}`, 'utf8');
}

export class Attachment {
  private readonly parser: ControlParser;
  /** One handler per reply owed, in the order the commands were written. */
  private readonly replies: ReplyHandler[] = [];
  private attached = false;
  private ended = false;
  /** What the user asked for, if anything: decides how a closing stream is described. */
  private requested: 'detached' | 'killed' | null = null;
  private sawExit = false;
  private windows = new Map<string, WindowState>();
  /**
   * Panes whose screen has been sent. Output for a pane is forwarded only after its snapshot:
   * what came before is already in the snapshot, and sending it again would draw it twice.
   */
  private readonly live = new Set<string>();
  private readonly snapshotting = new Set<string>();
  private listing = false;
  private listAgain = false;
  private size: { columns: number; rows: number } | null = null;
  private journalAsking = false;
  private journalAgain = false;
  /** What was last reported, so an unchanged journal is not announced on every list. */
  private journal: string | null = null;

  constructor(
    private readonly sessionId: string,
    private readonly link: ControlLink,
    private readonly emit: (event: AttachmentEvent) => void,
    /** Some session on the server came or went. tmux 3.1c says nothing else when ours goes. */
    private readonly onSessionsChanged: () => void = () => undefined,
  ) {
    this.parser = new ControlParser((event) => {
      this.handle(event);
    });
  }

  /** Bytes from the channel. */
  receive(chunk: Buffer): void {
    if (!this.ended) {
      this.parser.push(chunk);
    }
  }

  /** The channel closed. `exitCode` is the remote command's, when the server sent one. */
  channelClosed(exitCode: number | null = null): void {
    if (this.requested !== null) {
      this.finish(this.requested);
    } else if (!this.attached) {
      this.finish(exitCode === TMUX_NOT_FOUND_EXIT ? 'tmux-not-installed' : 'session-not-found');
    } else {
      this.finish(this.sawExit ? 'session-ended' : 'connection-lost');
    }
  }

  /** The session was found to be gone by other means (a fresh `list-sessions`). */
  sessionGone(): void {
    this.finish('session-ended');
  }

  get sessionIdentifier(): string {
    return this.sessionId;
  }

  /** Keystrokes for one window. Sent to that window's active pane — main decides which. */
  input(windowId: string, data: string): void {
    const window = this.windows.get(windowId);
    if (window === undefined || this.ended) {
      return;
    }
    const bytes = Buffer.from(data, 'utf8');
    if (bytes.length === 0 || bytes.length > MAX_INPUT_BYTES) {
      return;
    }
    for (const command of sendKeys(window.paneId, bytes)) {
      this.send(command);
    }
  }

  /** How big this client's terminal is. tmux sizes the session's windows from it. */
  resize(columns: number, rows: number): void {
    if (!isTerminalSize(columns, rows)) {
      return;
    }
    if (this.size !== null && this.size.columns === columns && this.size.rows === rows) {
      return;
    }
    this.size = { columns, rows };
    if (this.attached && !this.ended) {
      this.send(refreshClientSize(columns, rows));
    }
  }

  selectWindow(windowId: string): void {
    if (this.windows.has(windowId) && !this.ended) {
      this.send(selectWindowCommand(windowId));
    }
  }

  newWindow(): void {
    if (this.attached && !this.ended) {
      this.send(newWindowCommand(this.sessionId));
    }
  }

  /** Names a window. Its tab follows when tmux reports %window-renamed, as for any rename. */
  renameWindow(windowId: string, name: string): void {
    if (this.windows.has(windowId) && !this.ended) {
      this.send(renameWindowCommand(windowId, name));
    }
  }

  /** Ends one window on the server. Only after the user chose Kill. */
  killWindow(windowId: string): void {
    if (this.windows.has(windowId) && !this.ended) {
      this.send(killWindowCommand(windowId));
    }
  }

  /** Ends the whole session on the server. Only after the user chose Kill. */
  killSession(): void {
    if (this.attached && !this.ended) {
      this.requested = 'killed';
      this.send(killSessionCommand(this.sessionId));
    }
  }

  /**
   * Turns the session journal on or off (DESIGN §8 phase 7c; control-commands.ts says where it
   * goes and how). On: the hooks and the mark, then every pane not already writing somewhere
   * gets a pipe. Off: the hooks and the mark go, and every pane's pipe is closed — tmux does
   * not say whose a pipe is, so a pipe the user started by hand is closed too (the UI says so).
   * What is reported afterwards is read back from tmux, never assumed.
   */
  setJournal(on: boolean): void {
    if (!this.attached || this.ended) {
      return;
    }
    for (const command of on ? journalOn(this.sessionId) : journalOff(this.sessionId)) {
      this.send(command);
    }
    this.askJournal((status) => {
      for (const pane of status.panes) {
        if (on && !pane.piped) {
          this.send(journalPane(pane.paneId));
        } else if (!on && pane.piped) {
          this.send(closePanePipe(pane.paneId));
        }
      }
      this.refreshJournal();
    });
  }

  /** Leaves everything running and stops listening. Closing stdin is how a client detaches. */
  detach(): void {
    if (this.ended) {
      return;
    }
    this.requested ??= 'detached';
    this.link.close();
    this.finish(this.requested);
  }

  /** Writes one line. `handlers`: one per reply the line produces, in order. */
  private send(command: ControlCommand, ...handlers: ReplyHandler[]): void {
    if (handlers.length === 0) {
      this.replies.push(() => undefined);
    }
    this.replies.push(...handlers);
    this.link.write(`${command}\n`);
  }

  private handle(event: ControlEvent): void {
    if (this.ended) {
      return;
    }
    switch (event.kind) {
      case 'reply':
        this.reply(event.ok, event.lines, event.fromThisClient);
        return;
      case 'output': {
        if (!this.live.has(event.paneId)) {
          return;
        }
        for (const window of this.windows.values()) {
          if (window.paneId === event.paneId) {
            this.emit({ kind: 'output', windowId: window.id, data: event.data });
          }
        }
        return;
      }
      case 'window-renamed': {
        const window = this.windows.get(event.windowId);
        if (window !== undefined) {
          window.name = windowName(event.name);
          this.announce();
        }
        return;
      }
      case 'window-close':
        if (this.windows.delete(event.windowId)) {
          this.announce();
        }
        this.list();
        return;
      case 'window-add':
      case 'layout-change':
      case 'window-pane-changed':
        this.list();
        return;
      case 'session-window-changed':
        if (event.sessionId === this.sessionId) {
          for (const window of this.windows.values()) {
            window.active = window.id === event.windowId;
          }
          this.announce();
        }
        return;
      case 'sessions-changed':
        this.onSessionsChanged();
        return;
      case 'exit':
        this.sawExit = true;
        return;
      case 'protocol-error':
        this.link.close();
        this.finish('protocol-error');
        return;
    }
  }

  private reply(ok: boolean, lines: string[], fromThisClient: boolean): void {
    if (!this.attached) {
      // The first block is the attach itself (flags 0). An error there is tmux saying the
      // session does not exist.
      if (fromThisClient) {
        return;
      }
      if (!ok) {
        this.link.close();
        this.finish('session-not-found');
        return;
      }
      this.attached = true;
      if (this.size !== null) {
        this.send(refreshClientSize(this.size.columns, this.size.rows));
      }
      this.list();
      return;
    }
    if (!fromThisClient) {
      return;
    }
    this.replies.shift()?.(ok, lines);
  }

  /** Asks for the window list, coalescing: one request in flight, at most one queued. */
  private list(): void {
    if (!this.attached) {
      return;
    }
    if (this.listing) {
      this.listAgain = true;
      return;
    }
    this.listing = true;
    this.send(listWindows(this.sessionId), (ok, lines) => {
      this.listing = false;
      if (!ok) {
        // `list-windows -t '$N'` fails only when the session is gone.
        this.link.close();
        this.finish('session-ended');
        return;
      }
      this.update(lines);
      // Panes came, went or changed: whether each is writing its journal may have too.
      this.refreshJournal();
      if (this.listAgain) {
        this.listAgain = false;
        this.list();
      }
    });
  }

  private update(lines: readonly string[]): void {
    const next = new Map<string, WindowState>();
    for (const text of lines) {
      const window = parseWindowLine(text);
      if (window !== null && next.size < MAX_WINDOWS) {
        next.set(window.id, window);
      }
    }
    // A pane that no window shows any more stops being live, so if it comes back (the user
    // switches panes back) it gets a fresh snapshot rather than a gap.
    const shown = new Set([...next.values()].map((window) => window.paneId));
    for (const paneId of [...this.live]) {
      if (!shown.has(paneId)) {
        this.live.delete(paneId);
      }
    }
    this.windows = next;
    this.announce();
    for (const window of next.values()) {
      if (!this.live.has(window.paneId) && !this.snapshotting.has(window.paneId)) {
        this.snapshot(window.paneId);
      }
    }
  }

  private snapshot(paneId: string): void {
    this.snapshotting.add(paneId);
    let cursorLine: string | undefined;
    const handlers: ReplyHandler[] = [
      // Two replies to one line: the cursor first, then the screen.
      (ok, lines) => {
        cursorLine = ok ? lines[0] : undefined;
      },
      (ok, rows) => {
        this.snapshotting.delete(paneId);
        if (!ok) {
          // The pane went away between the list and the snapshot; the next list says so.
          return;
        }
        this.live.add(paneId);
        const data = screenFromSnapshot(cursorLine, rows);
        for (const window of this.windows.values()) {
          if (window.paneId === paneId) {
            this.emit({ kind: 'reset', windowId: window.id, data });
          }
        }
      },
    ];
    if (handlers.length !== PANE_SNAPSHOT_REPLIES) {
      throw new Error('snapshot reply handlers out of step with paneSnapshot');
    }
    this.send(paneSnapshot(paneId), ...handlers);
  }

  /** Asks tmux for the journal's state, then hands it to `then`; refused or malformed: `otherwise`. */
  private askJournal(
    then: (status: { on: boolean; panes: PanePipe[] }) => void,
    otherwise: () => void = () => undefined,
  ): void {
    let mark: string[] = [];
    const handlers: ReplyHandler[] = [
      (ok, lines) => {
        mark = ok ? lines : ['?', '?'];
      },
      (ok, lines) => {
        const status = ok ? parseJournalStatus(mark, lines) : null;
        if (status === null) {
          otherwise();
        } else {
          then(status);
        }
      },
    ];
    if (handlers.length !== JOURNAL_STATUS_REPLIES) {
      throw new Error('journal reply handlers out of step with journalStatus');
    }
    this.send(journalStatus(this.sessionId), ...handlers);
  }

  /** Reports the journal's state when it changed. Coalesced like `list`. */
  private refreshJournal(): void {
    if (this.journalAsking) {
      this.journalAgain = true;
      return;
    }
    this.journalAsking = true;
    const done = (): void => {
      this.journalAsking = false;
      if (this.journalAgain) {
        this.journalAgain = false;
        this.refreshJournal();
      }
    };
    this.askJournal((status) => {
      const journal: JournalState = {
        on: status.on,
        recording: status.panes.filter((pane) => pane.piped).length,
        panes: status.panes.length,
      };
      const key = JSON.stringify(journal);
      if (key !== this.journal) {
        this.journal = key;
        this.emit({ kind: 'journal', journal });
      }
      done();
    }, done);
  }

  private announce(): void {
    const windows = [...this.windows.values()]
      .sort((a, b) => a.index - b.index)
      .map(({ paneId: _paneId, ...window }) => window);
    this.emit({ kind: 'windows', windows });
  }

  private finish(reason: AttachEndReason): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.replies.length = 0;
    this.emit({ kind: 'ended', reason });
  }
}
