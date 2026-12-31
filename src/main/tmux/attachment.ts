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
  windowPaneFolders,
  killSession as killSessionCommand,
  killWindow as killWindowCommand,
  listWindows,
  newWindow as newWindowCommand,
  PANE_SNAPSHOT_REPLIES,
  paneSnapshot,
  refreshClientSize,
  refreshIgnoreSize,
  SESSION_CLIENTS_REPLIES,
  sessionClients,
  renameWindow as renameWindowCommand,
  selectWindow as selectWindowCommand,
  sendKeys,
  type ControlCommand,
} from './control-commands.js';
import { TMUX_NOT_FOUND_EXIT } from './commands.js';
import { displayFolder, displayName } from './sessions.js';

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
  | { kind: 'sizing'; biggerElsewhere: boolean }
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

/** How long to wait for tmux to say a folder: past it the box opens without, not later. */
export const FOLDER_WAIT_MS = 1500;

/**
 * The folder of a window's active pane, from `windowPaneFolders`' reply, shown as the sidebar
 * shows folders. Null when tmux named none, or when a line is not `0|…` or `1|…`: a folder with
 * a newline in its name makes such lines, and which line belongs to what is then guesswork.
 */
export function parseActiveFolder(lines: readonly string[]): string | null {
  if (!lines.every((text) => /^[01]\|/.test(text))) {
    return null;
  }
  const active = lines.filter((text) => text.startsWith('1|'));
  return active.length === 1 ? displayFolder((active[0] ?? '').slice(2)) : null;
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

/** Another client on the session, as far as its size matters. `rows` is null when tmux gives none. */
export interface OtherClient {
  columns: number;
  rows: number | null;
}

const CLIENT_LINE = /^([^|]{1,200})\|(\d{1,5})\|(\d{0,5})\|([a-zA-Z0-9,_-]{0,200})$/;

/**
 * The two replies of `sessionClients`: this client's name, then a line per client. Leaves out
 * this client, clients tmux itself leaves out (`ignore-size`), and lines that are not what
 * tmux prints (test/fixtures/tmux/sizes-*.txt).
 */
export function parseOtherClients(own: readonly string[], lines: readonly string[]): OtherClient[] {
  const others: OtherClient[] = [];
  for (const text of lines) {
    const match = text.match(CLIENT_LINE);
    if (match === null || match[1] === own[0] || (match[4] ?? '').split(',').includes('ignore-size')) {
      continue;
    }
    others.push({ columns: Number(match[2]), rows: match[3] === '' ? null : Number(match[3]) });
  }
  return others;
}

/** Wider first, height only between equally wide ones: so of any two clients at most one gives way. */
export function isBigger(other: OtherClient, own: { columns: number; rows: number }): boolean {
  return other.columns > own.columns || (other.columns === own.columns && other.rows !== null && other.rows > own.rows);
}

/** How often a client that gave way on tmux 3.1, which announces no departures, looks again. */
export const RECHECK_CLIENTS_MS = 10_000;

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
  /** The size last sent and still counted by tmux. */
  private sentSize: { columns: number; rows: number } | null = null;
  /** The session's other clients as last listed; null until tmux has answered once. */
  private others: OtherClient[] | null = null;
  private clientsAsking = false;
  private clientsAgain = false;
  /** This client gives way to a bigger one: tmux is told not to count it (RTM F-29). */
  private yielding = false;
  /** Whether tmux took the flag. False on 3.1, where the size is simply not sent instead. */
  private canIgnore: boolean | null = null;
  /** "Fit to this window": asked, then held once a window is our size, until it grows again. */
  private fitting: 'no' | 'asked' | 'held' = 'no';
  private biggerElsewhere = false;
  private recheck: ReturnType<typeof setInterval> | null = null;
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

  /**
   * How big this client's terminal is. tmux sizes the session's windows from it, unless a
   * bigger client is on the session too: then this one gives way (`settleSize`).
   */
  resize(columns: number, rows: number): void {
    if (!isTerminalSize(columns, rows)) {
      return;
    }
    if (this.size !== null && this.size.columns === columns && this.size.rows === rows) {
      return;
    }
    this.size = { columns, rows };
    if (this.others === null) {
      this.refreshClients();
    } else {
      this.settleSize();
      // Smaller company, one of which may have been fitted to its own window: tmux would leave
      // it that size, since the last to use a window owns it. Resizing ours takes it back.
      const active = this.activeWindow();
      if (!this.yielding && this.others.length > 0 && active !== undefined && this.attached && !this.ended) {
        this.send(selectWindowCommand(active.id));
      }
    }
  }

  private activeWindow(): WindowState | undefined {
    return [...this.windows.values()].find((window) => window.active);
  }

  /**
   * The user chose this window's size over the bigger one's. The size is sent, and the window
   * being looked at selected again: tmux gives a window to the client that used it last, and
   * typing through `send-keys` does not count as use (3.2a–3.5a, sizes-*.txt). Lasts until
   * somebody makes the window bigger again.
   */
  fitHere(): void {
    const active = this.activeWindow();
    if (!this.attached || this.ended || this.size === null || active === undefined) {
      return;
    }
    this.fitting = 'asked';
    this.sentSize = null;
    this.settleSize();
    this.send(selectWindowCommand(active.id));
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
   * The folder a window's active pane is in at this moment, or null when tmux does not say in
   * time. Asked when it is needed: a session's own folder is only where it was started, and a
   * window may have moved far from it since.
   */
  windowFolder(windowId: string): Promise<string | null> {
    if (!this.attached || this.ended || !this.windows.has(windowId)) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve(null);
      }, FOLDER_WAIT_MS);
      this.send(windowPaneFolders(windowId), (ok, lines) => {
        clearTimeout(timer);
        resolve(ok ? parseActiveFolder(lines) : null);
      });
    });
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
        if (this.yielding && this.canIgnore === true) {
          // tmux 3.2 starts a window at the size of the client that made it, flag or not, and
          // sizes it properly the next time any client says how big it is.
          this.sentSize = null;
          this.sendSize();
        }
        this.list();
        return;
      case 'layout-change':
        if (this.fitting !== 'no' && this.size !== null && this.windows.get(event.windowId)?.active === true) {
          if (event.width <= this.size.columns && event.height <= this.size.rows) {
            this.fitting = 'held';
          } else if (this.fitting === 'held') {
            this.fitting = 'no';
          }
        }
        this.list();
        // Our own size coming back says nothing new; any other size is somebody else's.
        if (this.yielding || this.size?.columns !== event.width || this.size.rows !== event.height) {
          this.refreshClients();
        }
        return;
      case 'window-pane-changed':
        this.list();
        return;
      case 'clients-changed':
        this.refreshClients();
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
      this.refreshClients();
      this.list();
      return;
    }
    if (!fromThisClient) {
      return;
    }
    this.replies.shift()?.(ok, lines);
  }

  /**
   * Asks who else is on the session, then settles the size. Asked BEFORE this client's size is
   * first sent: a control client that never sent one is not counted, so a small window joining
   * a big one never shrinks it, not even for a moment. Coalesced like `list`.
   */
  private refreshClients(): void {
    if (!this.attached || this.ended || this.size === null) {
      return;
    }
    if (this.clientsAsking) {
      this.clientsAgain = true;
      return;
    }
    this.clientsAsking = true;
    let own: string[] = [];
    const handlers: ReplyHandler[] = [
      (ok, lines) => {
        own = ok ? lines : [];
      },
      (ok, lines) => {
        this.clientsAsking = false;
        // Refused: as if alone, which is how every client behaved before this rule.
        this.others = ok && own.length === 1 ? parseOtherClients(own, lines) : [];
        this.settleSize();
        if (this.clientsAgain) {
          this.clientsAgain = false;
          this.refreshClients();
        }
      },
    ];
    if (handlers.length !== SESSION_CLIENTS_REPLIES) {
      throw new Error('client reply handlers out of step with sessionClients');
    }
    this.send(sessionClients(this.sessionId), ...handlers);
  }

  /** Counts for the size, or gives way to a bigger client (DESIGN §3, "One session, two windows"). */
  private settleSize(): void {
    const { size, others } = this;
    if (!this.attached || this.ended || size === null || others === null) {
      return;
    }
    const bigger = others.some((other) => isBigger(other, size));
    if (bigger && this.fitting === 'no') {
      if (!this.yielding) {
        this.yielding = true;
        this.sentSize = null;
        this.send(refreshIgnoreSize(true), (ok) => {
          this.canIgnore = ok;
          if (!this.yielding) {
            return;
          }
          if (ok) {
            this.sendSize();
          } else {
            this.recheck ??= setInterval(() => this.refreshClients(), RECHECK_CLIENTS_MS);
          }
        });
      } else if (this.canIgnore === true) {
        this.sendSize();
      }
    } else {
      if (this.yielding) {
        this.yielding = false;
        this.stopRechecking();
        this.sentSize = null;
        if (this.canIgnore !== false) {
          this.send(refreshIgnoreSize(false));
        }
      }
      this.sendSize();
    }
    if (bigger !== this.biggerElsewhere) {
      this.biggerElsewhere = bigger;
      this.emit({ kind: 'sizing', biggerElsewhere: bigger });
    }
  }

  private sendSize(): void {
    const { size, sentSize } = this;
    if (size === null || (sentSize !== null && sentSize.columns === size.columns && sentSize.rows === size.rows)) {
      return;
    }
    this.sentSize = size;
    this.send(refreshClientSize(size.columns, size.rows));
  }

  private stopRechecking(): void {
    if (this.recheck !== null) {
      clearInterval(this.recheck);
      this.recheck = null;
    }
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
    this.stopRechecking();
    this.replies.length = 0;
    this.emit({ kind: 'ended', reason });
  }
}
