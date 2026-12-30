/**
 * The tmux control-mode protocol, read (DESIGN §3 "Talking to tmux", Attachment).
 *
 * `tmux -C attach` writes one line per event. A command's output is wrapped in
 * `%begin <time> <number> <flags>` … `%end`/`%error` with the same three fields, and
 * notifications (`%output`, `%window-add`, …) only ever appear between blocks, never inside
 * one. Everything here is checked against the real streams in test/fixtures/tmux/control-*.txt,
 * captured from tmux 3.1c, 3.2a, 3.4 and 3.5a. Facts those captures pinned down:
 *
 *  - `%output` escapes every byte below 0x20 and the backslash as `\ooo` octal, and passes
 *    everything else through raw — UTF-8 included. So pane data is decoded as BYTES, never
 *    as a string: a multi-byte character may be split across two `%output` lines.
 *  - A window killed while it is the session's current one is reported as
 *    `%unlinked-window-close`, not `%window-close`. Both mean the tab is gone.
 *  - tmux 3.1c never prints `%exit` — not on detach, not when the session is killed. The end
 *    of the stream is the only reliable "it is over".
 *
 * This file is a pure parser: bytes in, typed events out, no I/O. Server output is untrusted
 * input, so it is bounded: a line longer than `MAX_LINE_BYTES` or a reply longer than
 * `MAX_REPLY_LINES` stops the parser for good rather than buffering without end.
 */

/** tmux's own ids. Checked by shape before they are used to address anything. */
const WINDOW_ID = /^@\d{1,9}$/;
const PANE_ID = /^%\d{1,9}$/;
const SESSION_ID = /^\$\d{1,9}$/;

export function isWindowId(value: unknown): value is string {
  return typeof value === 'string' && WINDOW_ID.test(value);
}
export function isPaneId(value: unknown): value is string {
  return typeof value === 'string' && PANE_ID.test(value);
}
export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID.test(value);
}

/**
 * The longest line kept. tmux writes pane output in pieces of a few KiB, and the escaping can
 * at most quadruple that; a megabyte is far past anything a working server sends.
 */
export const MAX_LINE_BYTES = 1024 * 1024;
/** A visible screen is at most a few hundred rows; a list of windows, a few hundred lines. */
export const MAX_REPLY_LINES = 10_000;

export type ControlEvent =
  /** The output of one command, in the order the commands were sent. */
  | { kind: 'reply'; ok: boolean; lines: string[]; fromThisClient: boolean }
  | { kind: 'output'; paneId: string; data: Buffer }
  | { kind: 'window-add'; windowId: string }
  /** `%window-close` and `%unlinked-window-close` alike. */
  | { kind: 'window-close'; windowId: string }
  | { kind: 'window-renamed'; windowId: string; name: string }
  | { kind: 'layout-change'; windowId: string; width: number; height: number }
  | { kind: 'session-window-changed'; sessionId: string; windowId: string }
  | { kind: 'window-pane-changed'; windowId: string; paneId: string }
  /** Some session on the server was created or destroyed — possibly ours. */
  | { kind: 'sessions-changed' }
  /** Some client attached, detached or moved session (3.2+; 3.1c says nothing). */
  | { kind: 'clients-changed' }
  | { kind: 'exit' }
  /** The stream broke a rule. The parser emits nothing after this. */
  | { kind: 'protocol-error' };

const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;

/**
 * `%output` data: `\ooo` becomes that byte; every other byte is itself. A backslash that is
 * not followed by three octal digits is kept as it is — tmux never writes one, and dropping
 * bytes would be worse than showing them.
 */
export function decodeOutput(raw: Buffer): Buffer {
  const out = Buffer.allocUnsafe(raw.length);
  let length = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const byte = raw[index] as number;
    const a = raw[index + 1];
    const b = raw[index + 2];
    const c = raw[index + 3];
    if (byte === BACKSLASH && isOctal(a) && isOctal(b) && isOctal(c)) {
      // `& 0xff`: `\777` is not something tmux writes, but it must not become a 9-bit value.
      out[length] = (((a - 0x30) << 6) | ((b - 0x30) << 3) | (c - 0x30)) & 0xff;
      length += 1;
      index += 3;
    } else {
      out[length] = byte;
      length += 1;
    }
  }
  return out.subarray(0, length);
}

function isOctal(byte: number | undefined): byte is number {
  return byte !== undefined && byte >= 0x30 && byte <= 0x37;
}

/** `a87d,100x30,0,0,0` → 100 × 30: the first cell of a layout is the whole window. */
function layoutSize(layout: string | undefined): { width: number; height: number } | null {
  const match = /^[0-9a-f]{4},(\d{1,5})x(\d{1,5}),/.exec(layout ?? '');
  if (match === null) {
    return null;
  }
  return { width: Number(match[1]), height: Number(match[2]) };
}

interface OpenBlock {
  number: string;
  fromThisClient: boolean;
  lines: string[];
}

export class ControlParser {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private block: OpenBlock | null = null;
  private broken = false;

  constructor(private readonly emit: (event: ControlEvent) => void) {}

  /** Feed bytes as they arrive. Lines may be split across chunks anywhere. */
  push(chunk: Buffer): void {
    let start = 0;
    while (!this.broken) {
      const newline = chunk.indexOf(NEWLINE, start);
      if (newline === -1) {
        this.hold(chunk.subarray(start));
        return;
      }
      this.hold(chunk.subarray(start, newline));
      if (this.broken) {
        return;
      }
      const line = this.pending.length === 1 ? (this.pending[0] as Buffer) : Buffer.concat(this.pending);
      this.pending = [];
      this.pendingBytes = 0;
      this.line(line);
      start = newline + 1;
    }
  }

  private hold(piece: Buffer): void {
    if (piece.length === 0) {
      return;
    }
    this.pendingBytes += piece.length;
    if (this.pendingBytes > MAX_LINE_BYTES) {
      this.fail();
      return;
    }
    // Copied: the caller's buffer may be reused once push() returns.
    this.pending.push(Buffer.from(piece));
  }

  private fail(): void {
    this.broken = true;
    this.pending = [];
    this.block = null;
    this.emit({ kind: 'protocol-error' });
  }

  private line(raw: Buffer): void {
    // Inside a block every line is output of the command, even one that starts with `%`,
    // until the matching %end or %error.
    if (this.block !== null) {
      const text = raw.toString('utf8');
      const guard = /^%(end|error) \d+ (\d+) \d+$/.exec(text);
      if (guard !== null && guard[2] === this.block.number) {
        const { lines, fromThisClient } = this.block;
        this.block = null;
        this.emit({ kind: 'reply', ok: guard[1] === 'end', lines, fromThisClient });
        return;
      }
      if (this.block.lines.length >= MAX_REPLY_LINES) {
        this.fail();
        return;
      }
      this.block.lines.push(text);
      return;
    }

    if (raw.subarray(0, 8).toString('latin1') === '%output ') {
      const space = raw.indexOf(0x20, 8);
      const paneId = raw.subarray(8, space === -1 ? raw.length : space).toString('latin1');
      if (isPaneId(paneId)) {
        this.emit({ kind: 'output', paneId, data: space === -1 ? Buffer.alloc(0) : decodeOutput(raw.subarray(space + 1)) });
      }
      return;
    }

    const text = raw.toString('utf8');
    const begin = /^%begin \d+ (\d+) (\d+)$/.exec(text);
    if (begin !== null) {
      // Flag bit 0: the command came from this client. The attach itself has flags 0.
      this.block = { number: begin[1] as string, fromThisClient: (Number(begin[2]) & 1) === 1, lines: [] };
      return;
    }
    this.notification(text);
  }

  private notification(text: string): void {
    const space = text.indexOf(' ');
    const name = space === -1 ? text : text.slice(0, space);
    const fields = space === -1 ? [] : text.slice(space + 1).split(' ');
    const [first, second] = fields;
    switch (name) {
      case '%window-add':
        if (isWindowId(first)) {
          this.emit({ kind: 'window-add', windowId: first });
        }
        return;
      case '%window-close':
      case '%unlinked-window-close':
        if (isWindowId(first)) {
          this.emit({ kind: 'window-close', windowId: first });
        }
        return;
      case '%window-renamed':
        if (isWindowId(first)) {
          // The name is the rest of the line, spaces and all.
          this.emit({ kind: 'window-renamed', windowId: first, name: text.slice(space + 1 + first.length + 1) });
        }
        return;
      case '%layout-change': {
        const size = layoutSize(second);
        if (isWindowId(first) && size !== null) {
          this.emit({ kind: 'layout-change', windowId: first, ...size });
        }
        return;
      }
      case '%session-window-changed':
        if (isSessionId(first) && isWindowId(second)) {
          this.emit({ kind: 'session-window-changed', sessionId: first, windowId: second });
        }
        return;
      case '%window-pane-changed':
        if (isWindowId(first) && isPaneId(second)) {
          this.emit({ kind: 'window-pane-changed', windowId: first, paneId: second });
        }
        return;
      case '%sessions-changed':
        this.emit({ kind: 'sessions-changed' });
        return;
      case '%client-session-changed':
      case '%client-detached':
        // Who: not read. attachment.ts asks tmux for the list (its size rule, F-29).
        this.emit({ kind: 'clients-changed' });
        return;
      case '%exit':
        this.emit({ kind: 'exit' });
        return;
      default:
        // %session-changed, %pane-mode-changed, %paste-buffer-changed
        // and whatever a newer tmux adds: nothing here acts on them. A line that is not a
        // notification at all — a shell startup file printing before tmux ran — is skipped
        // for the same reason: it cannot be mistaken for one, because it does not start
        // with a name this switch knows.
        return;
    }
  }
}
