/**
 * tmux control mode (phase 4, DESIGN §3 "Attachment"): the parser, the lines belayterm writes,
 * and the attachment state machine — all against what real tmux 3.1c, 3.2a, 3.4 and 3.5a
 * wrote, captured by test/fixtures/tmux/capture-control.sh. No control-mode output in this
 * file is written by hand: replies and notifications are cut out of those captures.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import type { AttachEndReason, AttachedWindow } from '@shared/ipc';

import { Attachment, FOLDER_WAIT_MS, isBigger, MAX_INPUT_BYTES, parseOtherClients, parseWindowLine, RECHECK_CLIENTS_MS, type AttachmentEvent } from '../../src/main/tmux/attachment';
import { attachControlCommand } from '../../src/main/tmux/commands';
import { ControlParser, decodeOutput, MAX_LINE_BYTES, type ControlEvent } from '../../src/main/tmux/control';
import {
  closePanePipe,
  isWindowName,
  journalOff,
  journalOn,
  journalPane,
  journalStatus,
  killSession,
  killWindow,
  listWindows,
  newWindow,
  paneSnapshot,
  refreshClientSize,
  refreshIgnoreSize,
  renameWindow,
  selectWindow,
  sendKeys,
  SEND_KEYS_CHUNK_BYTES,
  sessionClients,
  windowPaneFolders,
} from '../../src/main/tmux/control-commands';
import { isValidWindowName } from '../../src/renderer/hostStatus';
import {
  controlCaptures,
  controlStreamBytes,
  folderCaptures,
  journalCaptures,
  journalCommands,
  replyBlocks,
  section,
  sizeCaptures,
  type TmuxCapture,
} from '../helpers/tmux-fixtures';

const captures = controlCaptures();

function parseAll(bytes: Buffer, chunkSize = bytes.length): ControlEvent[] {
  const events: ControlEvent[] = [];
  const parser = new ControlParser((event) => events.push(event));
  for (let start = 0; start < bytes.length; start += chunkSize) {
    parser.push(bytes.subarray(start, start + chunkSize));
  }
  return events;
}

function commandsOf(capture: TmuxCapture): string[] {
  return section(capture, 'control commands').output.split('\n').filter((line) => line !== '');
}

/** The bytes `sh /tmp/show` printed (control-scenario.sh), as a terminal must receive them. */
const SHOW_OUTPUT = Buffer.from('plain\ttab back\\slash ünï 名 \x1b[31mred\x1b[0m\r\n', 'utf8');

describe('the captures', () => {
  it('cover the four tmux versions the discovery fixtures do', () => {
    expect(captures.map((capture) => capture.version)).toEqual(['tmux 3.1c', 'tmux 3.2a', 'tmux 3.4', 'tmux 3.5a']);
  });

  it('contain no real host or user name — only the container hostname "box"', () => {
    for (const capture of captures) {
      const text = [...capture.sections.values()].map((run) => run.output).join('\n');
      // An allowlist rather than a list of real names, which would itself publish them: every
      // user@host in a capture must be on the test container "box" or an example.com host.
      for (const [, host = ''] of text.matchAll(/[\w.-]+@([\w.-]+)/g)) {
        expect(host === 'box' || host === 'example.com' || host.endsWith('.example.com'), `user@${host}`).toBe(true);
      }
    }
  });
});

describe.each(captures.map((capture) => [capture.version, capture] as const))('the control-mode parser, %s', (_version, capture) => {
  const bytes = controlStreamBytes(capture);
  const events = parseAll(bytes);

  it('reads the same events however the stream is split into chunks', () => {
    expect(parseAll(bytes, 1)).toEqual(events);
    expect(parseAll(bytes, 7)).toEqual(events);
    expect(parseAll(bytes, 4096)).toEqual(events);
  });

  it('sees the attach as a reply that did not come from this client, first', () => {
    expect(events[0]).toEqual({ kind: 'reply', ok: true, lines: [], fromThisClient: false });
  });

  it('decodes pane output to the exact bytes the program wrote — tab, backslash, UTF-8, colour', () => {
    const fromPane0 = Buffer.concat(
      events.flatMap((event) => (event.kind === 'output' && event.paneId === '%0' ? [event.data] : [])),
    );
    expect(fromPane0.includes(SHOW_OUTPUT)).toBe(true);
  });

  it('pairs every reply with a command, in order, the snapshot line giving two', () => {
    const replies = events.filter((event) => event.kind === 'reply' && event.fromThisClient);
    const expected = commandsOf(capture).reduce((count, command) => count + command.split(' ; ').length, 0);
    // The last command — asking about a session already killed — gets no answer on any version.
    const lastCommandReplies = commandsOf(capture).at(-1)?.split(' ; ').length ?? 0;
    expect(replies.length).toBe(expected - lastCommandReplies);
  });

  it('reads the window list reply as text, the split window included', () => {
    const list = events.find(
      (event): event is Extract<ControlEvent, { kind: 'reply' }> =>
        event.kind === 'reply' && event.lines.some((line) => line.startsWith('@0|')),
    );
    expect(list?.lines.map(parseWindowLine)).toEqual([
      { id: '@0', index: 0, active: true, panes: 1, paneId: '%0', columns: 100, rows: 30, name: 'sh' },
      { id: '@1', index: 1, active: false, panes: 2, paneId: '%2', columns: 100, rows: 14, name: 'logs' },
    ]);
  });

  it('gets the screen with its colours from capture-pane -e', () => {
    const screen = events.find(
      (event): event is Extract<ControlEvent, { kind: 'reply' }> =>
        event.kind === 'reply' && event.lines.some((line) => line.includes('tab back')),
    );
    expect(screen?.lines.join('\n')).toContain('\x1b[31mred');
  });

  it('reports an unknown command as a failed reply, not as output', () => {
    expect(events).toContainEqual({
      kind: 'reply',
      ok: false,
      lines: ['parse error: unknown command: this-is-not-a-command'],
      fromThisClient: true,
    });
  });

  it('reports a window added, renamed and — as %unlinked-window-close — killed', () => {
    expect(events).toContainEqual({ kind: 'window-add', windowId: '@2' });
    expect(events).toContainEqual({ kind: 'window-renamed', windowId: '@2', name: 'build' });
    expect(events).toContainEqual({ kind: 'window-close', windowId: '@2' });
  });

  it('reads a layout change as the window\'s size', () => {
    expect(events).toContainEqual({ kind: 'layout-change', windowId: '@1', width: 100, height: 30 });
  });

  it('notices the session list changing when another client kills the session', () => {
    expect(events).toContainEqual({ kind: 'sessions-changed' });
  });

  it('says %exit on every version but 3.1c, which never does', () => {
    expect(events.some((event) => event.kind === 'exit')).toBe(capture.version !== 'tmux 3.1c');
  });

  it('reads attaching to a session that does not exist as a failed first reply', () => {
    const failed = parseAll(Buffer.from(section(capture, 'control attach, missing session').output));
    expect(failed[0]).toEqual({ kind: 'reply', ok: false, lines: ["can't find session: $99"], fromThisClient: false });
    // 3.2 and later add %exit; 3.1c just ends.
    expect(failed.slice(1)).toEqual(capture.version === 'tmux 3.1c' ? [] : [{ kind: 'exit' }]);
  });
});

describe('the control-mode parser, at its limits', () => {
  const real = controlStreamBytes(captures[0] as TmuxCapture);

  it('stops for good, saying so, at a line longer than the cap', () => {
    const events: ControlEvent[] = [];
    const parser = new ControlParser((event) => events.push(event));
    parser.push(Buffer.alloc(MAX_LINE_BYTES + 1, 0x61));
    parser.push(real);
    expect(events).toEqual([{ kind: 'protocol-error' }]);
  });

  it('keeps a line inside a reply that only looks like the end of a different one', () => {
    // A real block, with a line a program could print inserted: "%end" with another number.
    const text = real.toString('utf8');
    const forged = text.replace('@0|0|1|1|%0|100|30|sh\n', '@0|0|1|1|%0|100|30|sh\n%end 1 9999 1\n');
    const list = parseAll(Buffer.from(forged)).find(
      (event): event is Extract<ControlEvent, { kind: 'reply' }> => event.kind === 'reply' && event.lines.includes('%end 1 9999 1'),
    );
    expect(list?.lines).toContain('@1|1|0|2|%2|100|14|logs');
  });

  it('skips lines that are not notifications — a shell startup file printing before tmux ran', () => {
    const noisy = Buffer.concat([Buffer.from('Welcome to box!\nlast login: never\n'), real]);
    expect(parseAll(noisy)).toEqual(parseAll(real));
  });

  it('decodes every escaped byte and leaves a stray backslash alone', () => {
    expect(decodeOutput(Buffer.from('\\033[1m\\134\\015\\012'))).toEqual(Buffer.from('\x1b[1m\\\r\n'));
    expect(decodeOutput(Buffer.from('a\\9b\\'))).toEqual(Buffer.from('a\\9b\\'));
    expect(decodeOutput(Buffer.from('\\777'))[0]).toBe(0xff);
  });
});

describe('the lines belayterm writes are the lines real tmux was given', () => {
  const commands = commandsOf(captures[0] as TmuxCapture);
  for (const capture of captures) {
    it(`uses the same scenario on ${capture.version}`, () => {
      expect(commandsOf(capture)).toEqual(commands);
    });
  }

  it('builds each from its template', () => {
    expect(refreshClientSize(100, 30)).toBe(commands[0]);
    expect(listWindows('$0')).toBe(commands[1]);
    expect(sendKeys('%0', Buffer.from('sh /tmp/show\r'))).toEqual([commands[2]]);
    // "seq 1 50" in %2, so its snapshot below carries history (0.1.7).
    expect(sendKeys('%2', Buffer.from('seq 1 50\r'))).toEqual([commands[3]]);
    expect(paneSnapshot('%0')).toBe(commands[4]);
    expect(paneSnapshot('%2')).toBe(commands[5]);
    expect(selectWindow('@1')).toBe(commands[6]);
    expect(newWindow('$0')).toBe(commands[7]);
    expect(killWindow('@2')).toBe(commands[9]);
    expect(selectWindow('@0')).toBe(commands[10]);
    expect(listWindows('$0')).toBe(commands[12]);
    expect(killSession('$0')).toBe("kill-session -t '$0'");
  });

  it('refuses anything that is not a tmux id of the right kind, rather than writing it', () => {
    for (const bad of ['@1', '%1', '1', '$1 ; kill-server', "$1'", '$', '$1\n', '$1234567890']) {
      expect(() => listWindows(bad), bad).toThrow();
      expect(() => newWindow(bad), bad).toThrow();
      expect(() => killSession(bad), bad).toThrow();
    }
    for (const bad of ['$1', '%1', '@', '@1 ; kill-server', '@1\n']) {
      expect(() => selectWindow(bad), bad).toThrow();
      expect(() => killWindow(bad), bad).toThrow();
    }
    for (const bad of ['@1', '$1', '%', '%1;kill-server']) {
      expect(() => sendKeys(bad, Buffer.from('x')), bad).toThrow();
      expect(() => paneSnapshot(bad), bad).toThrow();
    }
  });

  it('renames a window with the name single-quoted, as real tmux 3.1c–3.5a takes it literally', () => {
    expect(renameWindow('@2', 'build')).toBe("rename-window -t @2 'build'\n".trimEnd());
    expect(renameWindow('@0', 'web server-1.2_x')).toBe("rename-window -t @0 'web server-1.2_x'");
  });

  it('refuses a window name that could be more than a name', () => {
    for (const bad of [
      '',
      ' lead',
      'trail ',
      "it's",
      'a;b',
      'a\nb',
      'a\tb',
      '#{pane_id}',
      '$HOME',
      '~root',
      'a"b',
      'a\\b',
      'x'.repeat(65),
      'ünï',
    ]) {
      expect(isWindowName(bad), JSON.stringify(bad)).toBe(false);
      expect(() => renameWindow('@0', bad), JSON.stringify(bad)).toThrow();
    }
    expect(() => renameWindow('@0 ; kill-server', 'x')).toThrow();
  });

  it('keeps the renderer\'s window-name rule the same as main\'s', () => {
    // Every printable ASCII character alone, in the middle, and at either end; spaces; length.
    const samples: string[] = ['', ' ', 'a b', 'a  b', 'x'.repeat(64), 'x'.repeat(65), 'ünï', 'a\tb'];
    for (let code = 32; code < 127; code += 1) {
      const c = String.fromCharCode(code);
      samples.push(c, `a${c}b`, `${c}ab`, `ab${c}`);
    }
    for (const sample of samples) {
      expect(isValidWindowName(sample), JSON.stringify(sample)).toBe(isWindowName(sample));
    }
  });

  it('sends keystrokes as hex only, so no byte can become tmux syntax', () => {
    const every = Buffer.from(Array.from({ length: 256 }, (_unused, byte) => byte));
    const lines = sendKeys('%3', every);
    expect(lines).toHaveLength(Math.ceil(256 / SEND_KEYS_CHUNK_BYTES));
    for (const line of lines) {
      expect(line).toMatch(/^send-keys -t %3 -H( [0-9a-f]{2})+$/);
    }
    const sent = lines.flatMap((line) => line.split(' -H ')[1]?.split(' ') ?? []).map((hex) => parseInt(hex, 16));
    expect(Buffer.from(sent)).toEqual(every);
  });

  it('refuses a size out of range or not whole', () => {
    for (const [columns, rows] of [[1, 24], [80, 1], [1001, 24], [80, 501], [80.5, 24], [Number.NaN, 24]] as const) {
      expect(() => refreshClientSize(columns, rows)).toThrow();
    }
  });
});

describe('the attach command, through a real shell', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'belayterm-attach-'));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  // A stand-in tmux that prints the arguments it was given, one per line.
  writeFileSync(path.join(directory, 'tmux'), '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n');
  chmodSync(path.join(directory, 'tmux'), 0o755);

  for (const shell of ['sh', 'bash']) {
    // The command runs on the SERVER, whose shell is POSIX; a Windows client has none on its
    // PATH (first CI run: spawnSync sh ENOENT). The Linux and macOS jobs run this.
    it.skipIf(process.platform === 'win32')(`hands tmux the session id intact, as one argument (${shell})`, () => {
      const output = execFileSync(shell, ['-c', attachControlCommand('$3')], {
        env: { PATH: `${directory}:/usr/bin:/bin` },
        encoding: 'utf8',
      });
      expect(output.split('\n').filter((line) => line !== '')).toEqual(['-u', '-C', 'attach-session', '-t', '$3']);
    });
  }

  it('refuses anything that is not a session id', () => {
    for (const bad of ['3', '$3 x', "$3'", '$3;reboot', '@3', '$']) {
      expect(() => attachControlCommand(bad), bad).toThrow();
    }
  });
});

/* ------------------------------------------------------------------ *
 * The attachment, against a stand-in tmux that answers from a capture
 * ------------------------------------------------------------------ */

interface ReplayTmux {
  attachment: Attachment;
  events: AttachmentEvent[];
  written: string[];
  closed: () => boolean;
  /** Feeds a raw line from the capture's stream, as tmux would have sent it. */
  notify(line: string): void;
  /** Sends the replies `withhold` kept back, as a slow tmux finally would. */
  release(): void;
  /** The ended reason, if any. */
  ended(): AttachEndReason | null;
  windows(): AttachedWindow[] | undefined;
}

function sizesFor(capture: TmuxCapture): TmuxCapture {
  const sizes = sizeCaptures().find((each) => each.version === capture.version);
  if (sizes === undefined) {
    throw new Error(`no sizes capture for ${capture.version}; run test/fixtures/tmux/capture-sizes.sh`);
  }
  return sizes;
}

function linesOf(capture: TmuxCapture, name: string): string[] {
  return section(capture, name).output.split('\n').filter((line) => line !== '');
}

/**
 * Real reply blocks, by the exact command line that produced them, from every recorded run —
 * the journal's too (capture-journal.sh), from the same tmux version.
 */
function replyBook(capture: TmuxCapture): Map<string, string[]> {
  const book = new Map<string, string[]>();
  const record = (commands: readonly string[], blocks: string[]): void => {
    for (const command of commands) {
      const count = command.split(' ; ').length;
      const replies = blocks.splice(0, count);
      if (replies.length === count && !book.has(command)) {
        book.set(command, replies);
      }
    }
  };
  for (const [commandsSection, streamSection] of [
    ['control commands', 'control stream'],
    ['kill commands', 'kill stream'],
  ] as const) {
    const commands = section(capture, commandsSection).output.split('\n').filter((line) => line !== '');
    record(commands, replyBlocks(section(capture, streamSection).output));
  }
  const journal = journalCaptures().find((each) => each.version === capture.version);
  if (journal === undefined) {
    throw new Error(`no journal capture for ${capture.version}; run test/fixtures/tmux/capture-journal.sh`);
  }
  const sent = journalCommands();
  record(sent.on, replyBlocks(section(journal, 'control on').output));
  record(sent.off, replyBlocks(section(journal, 'control off').output));
  const sizes = sizesFor(capture);
  record(linesOf(sizes, 'alone commands'), replyBlocks(section(sizes, 'alone stream').output));
  return book;
}

/**
 * Real tmux's reply to `command`: the one recorded for that exact line, or else the one
 * recorded for the same command verb with different ids (`kill-window -t @1` answered as
 * `kill-window -t @2` was). A verb never recorded is a test failure: the stand-in does not
 * make replies up.
 */
function answer(book: ReadonlyMap<string, string[]>, command: string): string[] {
  const exact = book.get(command);
  if (exact !== undefined) {
    return exact;
  }
  const verb = (line: string): string => line.split(' ; ').map((part) => part.split(' ')[0]).join(';');
  for (const [recorded, replies] of book) {
    if (verb(recorded) === verb(command)) {
      return replies;
    }
  }
  throw new Error(`belayterm wrote a command real tmux was never given: ${command}`);
}

function streamLine(capture: TmuxCapture, prefix: string): string {
  const found = section(capture, 'control stream').output.split('\n').find((line) => line.startsWith(prefix));
  if (found === undefined) {
    throw new Error(`${capture.file} has no stream line starting "${prefix}"`);
  }
  return found;
}

function replay(
  capture: TmuxCapture,
  sessionId = '$0',
  withhold: (command: string) => boolean = () => false,
  /** A different REAL reply for a command, when the test needs tmux's later answer. */
  override: (command: string) => string[] | undefined = () => undefined,
): ReplayTmux {
  const book = replyBook(capture);
  const events: AttachmentEvent[] = [];
  const written: string[] = [];
  let closed = false;
  const owed: string[] = [];
  const held: string[] = [];
  let attachment: Attachment | null = null;
  const link = {
    write(text: string) {
      for (const command of text.split('\n').filter((line) => line !== '')) {
        written.push(command);
        (withhold(command) ? held : owed).push(...(override(command) ?? answer(book, command)));
      }
    },
    close() {
      closed = true;
    },
  };
  attachment = new Attachment(sessionId, link, (event) => events.push(event));
  const current = attachment;
  // Replies go back after the write that asked for them, the way a real stream would.
  const pump = (): void => {
    while (owed.length > 0) {
      current.receive(Buffer.from(owed.shift() ?? ''));
    }
  };
  const originalWrite = link.write.bind(link);
  link.write = (text: string) => {
    originalWrite(text);
    queueMicrotask(pump);
  };
  return {
    attachment: current,
    events,
    written,
    closed: () => closed,
    notify: (line) => {
      current.receive(Buffer.from(`${line}\n`));
    },
    release: () => {
      owed.push(...held.splice(0));
      pump();
    },
    ended: () => {
      const end = events.find((event) => event.kind === 'ended');
      return end?.kind === 'ended' ? end.reason : null;
    },
    windows: () => {
      const lists = events.filter((event): event is Extract<AttachmentEvent, { kind: 'windows' }> => event.kind === 'windows');
      return lists.at(-1)?.windows;
    },
  };
}

/** The attach handshake as real tmux sends it: the attach's own reply, then %session-changed. */
function handshake(capture: TmuxCapture): string[] {
  const lines = section(capture, 'control stream').output.split('\n');
  return [lines[0] ?? '', lines[1] ?? '', lines[2] ?? ''];
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe.each(captures.map((capture) => [capture.version, capture] as const))('an attachment, replayed against %s', (_version, capture) => {
  async function attached(): Promise<ReplayTmux> {
    const tmux = replay(capture);
    tmux.attachment.resize(100, 30);
    for (const line of handshake(capture)) {
      tmux.notify(line);
    }
    await settle();
    return tmux;
  }

  it('asks for its size, the windows, a snapshot of each window\'s pane and the journal\'s state — and nothing else', async () => {
    const tmux = await attached();
    expect(tmux.written).toEqual([
      // F-29: who else is on the session is asked before the size is given, never after.
      sessionClients('$0'),
      listWindows('$0'),
      refreshClientSize(100, 30),
      paneSnapshot('%0'),
      paneSnapshot('%2'),
      // Phase 7c: read, never written. Nothing on the server changes until the user asks.
      journalStatus('$0'),
    ]);
  });

  it('starts a tab with the pane\'s history above its screen, so it can be scrolled back (0.1.7)', async () => {
    const tmux = await attached();
    const reset = tmux.events.find((event) => event.kind === 'reset' && event.windowId === '@1');
    const text = reset?.kind === 'reset' ? reset.data.toString('utf8') : '';
    // "seq 1 50" ran in a 14-row pane: most of it is history, and all of it arrives.
    const ESC = String.fromCharCode(27);
    const clear = `${ESC}[0m${ESC}[H${ESC}[2J`;
    expect(text.startsWith(clear)).toBe(true);
    const lines = text.slice(clear.length).split('\r\n');
    expect(lines).toContain('1');
    expect(lines).toContain('50');
    // History, then exactly the 14 screen rows: the cursor goes back to row 14 of the screen.
    expect(lines.length).toBeGreaterThan(14);
    expect(text.slice(text.lastIndexOf(`${ESC}[0m`) + `${ESC}[0m`.length)).toMatch(/^.\[14;\d+H$/);
  });

  it('keeps a line tmux wrapped whole, so a long URL copied from a reopened tab is not broken (issue #40)', async () => {
    const tmux = await attached();
    const reset = tmux.events.find((event) => event.kind === 'reset' && event.windowId === '@0');
    const text = reset?.kind === 'reset' ? reset.data.toString('utf8') : '';
    const url =
      'https://example.com/path01-abcdefgh/path02-abcdefgh/path03-abcdefgh/path04-abcdefgh/path05-abcdefgh/path06-abcdefgh/path07-abcdefgh/path08-abcdefgh/end';
    // 151 characters in a 100-column pane: one line, never split at the pane's edge.
    expect(text.split('\r\n').some((line) => line.includes(url))).toBe(true);
  });

  it('reports the windows as tabs, with no pane id crossing to the renderer', async () => {
    const tmux = await attached();
    expect(tmux.windows()).toEqual([
      { id: '@0', index: 0, active: true, panes: 1, columns: 100, rows: 30, name: 'sh' },
      { id: '@1', index: 1, active: false, panes: 2, columns: 100, rows: 14, name: 'logs' },
    ]);
  });

  it('starts each tab with the screen as it is, cursor put back where tmux had it', async () => {
    const tmux = await attached();
    const reset = tmux.events.find(
      (event): event is Extract<AttachmentEvent, { kind: 'reset' }> => event.kind === 'reset' && event.windowId === '@0',
    );
    const text = reset?.data.toString('utf8') ?? '';
    expect(text.startsWith('\x1b[0m\x1b[H\x1b[2J')).toBe(true);
    expect(text).toContain('tab back\\slash ünï 名 \x1b[31mred');
    // Rows joined with CR LF, and the cursor placed from the display-message reply (1-based).
    expect(text).toContain('\r\n');
    expect(text).toMatch(new RegExp(`${'\u001b'}\\[\\d+;\\d+H$`));
    expect(tmux.events.some((event) => event.kind === 'reset' && event.windowId === '@1')).toBe(true);
  });

  it('forwards pane output to the tab showing that pane, once it has its snapshot', async () => {
    const tmux = await attached();
    tmux.notify(streamLine(capture, '%output %0 plain'));
    const last = tmux.events.at(-1);
    expect(last?.kind === 'output' && last.windowId).toBe('@0');
    // 3.2a delivered the next prompt in the same piece; the program's bytes come first, intact.
    expect(last?.kind === 'output' && last.data.subarray(0, SHOW_OUTPUT.length)).toEqual(SHOW_OUTPUT);
  });

  it('drops output for a pane no tab shows (the hidden half of a split)', async () => {
    const tmux = await attached();
    const before = tmux.events.length;
    tmux.notify('%output %1 ' + 'hidden pane'.replace(/ /g, '\\040'));
    expect(tmux.events.length).toBe(before);
  });

  it('drops output that arrives before the snapshot, which already contains it', () => {
    const tmux = replay(capture);
    for (const line of handshake(capture)) {
      tmux.notify(line);
    }
    tmux.notify(streamLine(capture, '%output %0 plain'));
    expect(tmux.events.filter((event) => event.kind === 'output')).toEqual([]);
  });

  it('drops output for a pane its tab shows until that pane\'s snapshot is in', async () => {
    // The window list is in, so the pane HAS a tab; only the snapshot is outstanding. Output
    // now is already in that snapshot, and written before the reset it would be wiped anyway.
    const tmux = replay(capture, '$0', (command) => command.startsWith('display-message'));
    for (const line of handshake(capture)) {
      tmux.notify(line);
    }
    await settle();
    expect(tmux.windows()?.map((window) => window.id)).toEqual(['@0', '@1']);
    tmux.notify(streamLine(capture, '%output %0 plain'));
    expect(tmux.events.filter((event) => event.kind === 'output' || event.kind === 'reset')).toEqual([]);

    tmux.release();
    await settle();
    expect(tmux.events.some((event) => event.kind === 'reset' && event.windowId === '@0')).toBe(true);
    tmux.notify(streamLine(capture, '%output %0 plain'));
    expect(tmux.events.at(-1)?.kind).toBe('output');
  });

  it('types into the active pane of the window named — main decides the pane', async () => {
    const tmux = await attached();
    tmux.attachment.input('@0', 'sh /tmp/show\r');
    expect(tmux.written.at(-1)).toBe(commandsOf(capture)[2]);
    tmux.attachment.input('@1', 'x');
    expect(tmux.written.at(-1)).toBe('send-keys -t %2 -H 78');
  });

  it('writes nothing for a window it does not know, empty input, or more than a paste', async () => {
    const tmux = await attached();
    const before = tmux.written.length;
    tmux.attachment.input('@9', 'x');
    tmux.attachment.input('%0', 'x');
    tmux.attachment.input('@0', '');
    tmux.attachment.input('@0', 'x'.repeat(MAX_INPUT_BYTES + 1));
    tmux.attachment.selectWindow('@9');
    tmux.attachment.killWindow('@9');
    expect(tmux.written.length).toBe(before);
  });

  it('switches, opens and kills windows with the real commands', async () => {
    const tmux = await attached();
    tmux.attachment.selectWindow('@1');
    tmux.attachment.newWindow();
    expect(tmux.written.slice(-2)).toEqual([commandsOf(capture)[6], commandsOf(capture)[7]]);
    tmux.attachment.killWindow('@1');
    expect(tmux.written.at(-1)).toBe('kill-window -t @1');
  });

  it('follows tmux\'s current window', async () => {
    const tmux = await attached();
    tmux.notify(streamLine(capture, '%session-window-changed $0 @1'));
    expect(tmux.windows()?.map((window) => [window.id, window.active])).toEqual([
      ['@0', false],
      ['@1', true],
    ]);
  });

  it('drops a closed window\'s tab at once, and asks for the list again', async () => {
    const tmux = await attached();
    tmux.notify('%window-close @1');
    expect(tmux.windows()?.map((window) => window.id)).toEqual(['@0']);
    expect(tmux.written.at(-1)).toBe(listWindows('$0'));
  });

  it('asks again on a new window or a layout change, one list in flight at a time', async () => {
    const tmux = await attached();
    const before = tmux.written.length;
    tmux.notify(streamLine(capture, '%window-add @2'));
    tmux.notify(streamLine(capture, '%layout-change @1'));
    tmux.notify(streamLine(capture, '%layout-change @0'));
    // One sent now; the others fold into one more once it is answered. Each answered list
    // asks after the journal once (phase 7c: panes may have come or gone).
    expect(tmux.written.slice(before)).toEqual([listWindows('$0')]);
    await settle();
    await settle();
    expect(tmux.written.slice(before)).toEqual([listWindows('$0'), journalStatus('$0'), listWindows('$0'), journalStatus('$0')]);
  });

  it('takes a renamed window\'s new name, made safe to show', async () => {
    const tmux = await attached();
    tmux.notify('%window-renamed @0 build \u202Edorp\u001b[31m');
    expect(tmux.windows()?.[0]?.name).toBe('build \uFFFDdorp\uFFFD[31m');
  });

  it('calls a stream that ends after %exit the session ending, and one that just stops a lost connection', async () => {
    const tmux = await attached();
    for (const line of section(capture, 'control stream').output.split('\n')) {
      if (line === '%exit') {
        tmux.notify(line);
      }
    }
    tmux.attachment.channelClosed(0);
    // 3.1c never says %exit: without the registry's list-sessions check it looks like a drop.
    expect(tmux.ended()).toBe(capture.version === 'tmux 3.1c' ? 'connection-lost' : 'session-ended');
  });

  it('ends as session-ended when told the session is gone (how 3.1c is caught)', async () => {
    const tmux = await attached();
    tmux.attachment.sessionGone();
    expect(tmux.ended()).toBe('session-ended');
  });

  it('detaches by closing the channel, writes nothing more, and reports detached', async () => {
    const tmux = await attached();
    const before = tmux.written.length;
    tmux.attachment.detach();
    tmux.attachment.input('@0', 'x');
    tmux.attachment.killSession();
    tmux.attachment.channelClosed(0);
    expect(tmux.closed()).toBe(true);
    expect(tmux.written.length).toBe(before);
    expect(tmux.events.filter((event) => event.kind === 'ended')).toEqual([{ kind: 'ended', reason: 'detached' }]);
  });

  it('kills the session only when asked, and then reports killed, not lost', async () => {
    const tmux = await attached();
    expect(tmux.written.some((line) => line.startsWith('kill-'))).toBe(false);
    tmux.attachment.killSession();
    expect(tmux.written.at(-1)).toBe(section(capture, 'kill commands').output.trim());
    await settle();
    // What real tmux sent after its own client's kill-session, then the stream ends.
    for (const line of section(capture, 'kill stream').output.split('\n').filter((text) => text.startsWith('%sessions') || text === '%exit')) {
      tmux.notify(line);
    }
    tmux.attachment.channelClosed(0);
    expect(tmux.ended()).toBe('killed');
  });

  it('reports a session that was gone by the time the attach reached tmux', () => {
    const tmux = replay(capture, '$99');
    tmux.notify(section(capture, 'control attach, missing session').output.trimEnd());
    expect(tmux.ended()).toBe('session-not-found');
    expect(tmux.closed()).toBe(true);
    expect(tmux.written).toEqual([]);
  });

  it('stops listening, and says so, when the stream breaks the protocol', async () => {
    const tmux = await attached();
    tmux.attachment.receive(Buffer.alloc(MAX_LINE_BYTES + 1, 0x61));
    expect(tmux.ended()).toBe('protocol-error');
    expect(tmux.closed()).toBe(true);
  });
});

describe('an attachment that never attached', () => {
  const capture = captures[0] as TmuxCapture;

  it('says tmux is not installed when the command exited 127 before any reply', () => {
    const tmux = replay(capture);
    tmux.attachment.channelClosed(127);
    expect(tmux.ended()).toBe('tmux-not-installed');
  });

  it('otherwise says the session was not found', () => {
    const tmux = replay(capture);
    tmux.attachment.channelClosed(1);
    expect(tmux.ended()).toBe('session-not-found');
  });

  it('keeps the size it was given and sends it once attached', async () => {
    const tmux = replay(capture);
    tmux.attachment.resize(100, 30);
    tmux.attachment.resize(100, 30);
    expect(tmux.written).toEqual([]);
    for (const line of handshake(capture)) {
      tmux.notify(line);
    }
    await settle();
    expect(tmux.written.filter((line) => line.startsWith('refresh-client'))).toEqual([refreshClientSize(100, 30)]);
  });
});

describe.each(captures.map((capture) => [capture.version, capture] as const))(
  'the session journal (phase 7c), replayed against %s',
  (_version, capture) => {
    const journal = journalCaptures().find((each) => each.version === capture.version);
    if (journal === undefined) {
      throw new Error(`no journal capture for ${capture.version}`);
    }
    const onBlocks = replyBlocks(section(journal, 'control on').output);
    const offBlocks = replyBlocks(section(journal, 'control off').output);
    // capture-journal.sh: status (off, 2 panes), 5 lines, status (on, 2 of 2) | 6 lines, status (off, 3 panes).
    const STATUS = {
      offTwoPanes: onBlocks.slice(0, 2),
      onBothWriting: onBlocks.slice(7, 9),
      offThreePanes: offBlocks.slice(6, 8),
    };

    async function attached(status: { reply: string[] }): Promise<ReplayTmux> {
      const tmux = replay(capture, '$0', () => false, (command) =>
        command === journalStatus('$0') ? status.reply : undefined,
      );
      tmux.attachment.resize(100, 30);
      for (const line of handshake(capture)) {
        tmux.notify(line);
      }
      await settle();
      await settle();
      return tmux;
    }

    const journalEvents = (tmux: ReplayTmux): unknown[] =>
      tmux.events.filter((event) => event.kind === 'journal').map((event) => (event.kind === 'journal' ? event.journal : null));

    it('reports the state tmux gives, on attach, without changing anything', async () => {
      const tmux = await attached({ reply: STATUS.offTwoPanes });
      expect(journalEvents(tmux)).toEqual([{ on: false, recording: 0, panes: 2 }]);
      expect(tmux.written.filter((line) => /pipe-pane|set-hook|set-option/.test(line))).toEqual([]);
    });

    it('on: the hooks and the mark, a pipe for each pane not writing, then the state read back', async () => {
      const status = { reply: STATUS.offTwoPanes };
      const tmux = await attached(status);
      const before = tmux.written.length;
      tmux.attachment.setJournal(true);
      await settle();
      expect(tmux.written.slice(before)).toEqual([
        ...journalOn('$0'),
        journalStatus('$0'),
        journalPane('%0'),
        journalPane('%1'),
        journalStatus('$0'),
      ]);
      status.reply = STATUS.onBothWriting;
      tmux.notify(streamLine(capture, '%layout-change @0'));
      await settle();
      await settle();
      expect(journalEvents(tmux).at(-1)).toEqual({ on: true, recording: 2, panes: 2 });
    });

    it('off: only belayterm\'s hooks and mark go, each writing pane\'s pipe is closed, the state read back', async () => {
      const status = { reply: STATUS.onBothWriting };
      const tmux = await attached(status);
      expect(journalEvents(tmux)).toEqual([{ on: true, recording: 2, panes: 2 }]);
      const before = tmux.written.length;
      tmux.attachment.setJournal(false);
      await settle();
      expect(tmux.written.slice(before)).toEqual([
        ...journalOff('$0'),
        journalStatus('$0'),
        closePanePipe('%0'),
        closePanePipe('%1'),
        journalStatus('$0'),
      ]);
      status.reply = STATUS.offThreePanes;
      tmux.notify(streamLine(capture, '%layout-change @0'));
      await settle();
      await settle();
      expect(journalEvents(tmux).at(-1)).toEqual({ on: false, recording: 0, panes: 3 });
    });

    it('does not announce an unchanged journal on every list', async () => {
      const tmux = await attached({ reply: STATUS.offTwoPanes });
      tmux.notify(streamLine(capture, '%layout-change @0'));
      await settle();
      await settle();
      expect(journalEvents(tmux)).toHaveLength(1);
    });

    it('writes nothing once the attachment has ended', async () => {
      const tmux = await attached({ reply: STATUS.offTwoPanes });
      tmux.attachment.detach();
      const before = tmux.written.length;
      tmux.attachment.setJournal(true);
      expect(tmux.written.slice(before)).toEqual([]);
    });
  },
);

/* ------------------------------------------------------------------ *
 * The folder of the open tab (owner 2026-12-31, testing 0.1.25: Send a secret showed the folder
 * the session was started in, not the open tab's, so a key could go to another project)
 * ------------------------------------------------------------------ */

describe.each(folderCaptures().map((capture) => [capture.version, capture] as const))('the folder a tab is in, as real %s tells it', (version, capture) => {
  const control = captures.find((each) => each.version === version);
  if (control === undefined) {
    throw new Error(`no control capture for ${version}`);
  }

  /** What `windowFolder` answers when tmux replies as it did in `step`. */
  async function folderIn(step: string): Promise<string | null> {
    const reply = replyBlocks(section(capture, step).output);
    expect(reply).toHaveLength(1);
    const tmux = replay(control!, '$0', () => false, (command) => (command === windowPaneFolders('@0') ? reply : undefined));
    tmux.attachment.resize(100, 30);
    for (const line of handshake(control!)) {
      tmux.notify(line);
    }
    await settle();
    const folder = await tmux.attachment.windowFolder('@0');
    expect(tmux.written.at(-1)).toBe('list-panes -t @0 -F "#{pane_active}|#{pane_current_path}"');
    return folder;
  }

  it('is where the tab is now, not where the session was started', async () => {
    expect(await folderIn('started')).toBe('~/shop');
    expect(await folderIn('moved')).toBe('~/other');
  });

  it('is the active pane\'s when the tab is split', async () => {
    expect(await folderIn('split')).toBe('~/shop');
  });

  it('keeps a name with |, %, a space and an accent whole', async () => {
    expect(await folderIn('odd')).toBe('~/a|b 100%d é');
  });

  it('is not guessed when the name holds a line break that looks like a second pane', async () => {
    expect(await folderIn('broken')).toBeNull();
  });
});

describe('asking for a tab\'s folder', () => {
  const capture = captures[0]!;
  it('asks tmux nothing for a window it never reported, or before it is attached', async () => {
    const tmux = replay(capture);
    expect(await tmux.attachment.windowFolder('@0')).toBeNull();
    tmux.attachment.resize(100, 30);
    for (const line of handshake(capture)) {
      tmux.notify(line);
    }
    await settle();
    expect(await tmux.attachment.windowFolder('@99')).toBeNull();
    expect(tmux.written.filter((line) => line.startsWith('list-panes'))).toEqual([]);
  });

  it('gives up when tmux does not answer, so the box still opens', async () => {
    const tmux = replay(capture, '$0', (command) => command.startsWith('list-panes'), (command) => (command.startsWith('list-panes') ? [] : undefined));
    tmux.attachment.resize(100, 30);
    for (const line of handshake(capture)) {
      tmux.notify(line);
    }
    await settle();
    vi.useFakeTimers();
    try {
      const asked = tmux.attachment.windowFolder('@0');
      expect(tmux.written.at(-1)).toMatch(/^list-panes/);
      vi.advanceTimersByTime(FOLDER_WAIT_MS);
      expect(await asked).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ------------------------------------------------------------------ *
 * One session, a big and a small window (RTM F-29)
 * ------------------------------------------------------------------ */

describe.each(sizeCaptures().map((capture) => [capture.version, capture] as const))('sharing a session, as real %s does it', (version, capture) => {
  describe.each(['terminal', 'control'] as const)('with a bigger %s client', (kind) => {
    const steps = new Map(linesOf(capture, `${kind} sizes`).map((line) => line.split(': ') as [string, string]));
    const first = (step: string): string | undefined => steps.get(step)?.split(' ')[0];

    it('the small client never shrinks the window the big one is on, until it asks to be counted', () => {
      const before = [...steps.keys()].slice(0, [...steps.keys()].indexOf('small asks to be counted'));
      expect(before.length).toBeGreaterThanOrEqual(5);
      for (const step of before) {
        expect(first(step), step).toBe('@0=200x50');
      }
    });

    it('asking to be counted and selecting the window makes it fit the small one', () => {
      expect(first('small selects the window it is on')).toBe('@0=80x24');
    });

    it('was driven with the lines belayterm writes', () => {
      const lines = new Set([
        sessionClients('$0'), refreshIgnoreSize(true), refreshIgnoreSize(false), refreshClientSize(80, 24), newWindow('$0'), selectWindow('@0'),
      ] as string[]);
      expect(linesOf(capture, `${kind} commands`).filter((line) => !lines.has(line))).toEqual([]);
    });

    it('lists the big client, and not itself', () => {
      const [own = '', list = ''] = replyBlocks(section(capture, `${kind} stream`).output);
      const body = (block: string): string[] => block.trimEnd().split('\n').slice(1, -1);
      const height = kind === 'terminal' ? 51 : version === 'tmux 3.1c' ? 50 : null;
      expect(parseOtherClients(body(own), body(list))).toEqual([{ columns: 200, rows: height }]);
    });
  });
});

describe('which client gives way', () => {
  it('the narrower one; the shorter one only between equally wide ones', () => {
    const own = { columns: 120, rows: 40 };
    expect(isBigger({ columns: 200, rows: 20 }, own)).toBe(true);
    expect(isBigger({ columns: 120, rows: 41 }, own)).toBe(true);
    expect(isBigger({ columns: 120, rows: 40 }, own)).toBe(false);
    expect(isBigger({ columns: 120, rows: null }, own)).toBe(false);
    expect(isBigger({ columns: 80, rows: 90 }, own)).toBe(false);
  });

  it('leaves out clients tmux leaves out, and anything that is not a client line', () => {
    const lines = ['me|80||attached', 'a|200||attached,ignore-size,UTF-8', 'b|x|50|', '', 'c|1|2|3|4', 'd|150|40|attached'];
    expect(parseOtherClients(['me'], lines)).toEqual([{ columns: 150, rows: 40 }]);
  });
});

describe.each(captures.map((capture) => [capture.version, capture] as const))(
  'a small window joining a big one keeps the big one\'s size (RTM F-29), replayed against %s',
  (version, capture) => {
    const sizes = sizesFor(capture);
    const knowsFlag = version !== 'tmux 3.1c';
    /** Taking the flag off, where there was one to take off. */
    const counted = knowsFlag ? [refreshIgnoreSize(false)] : [];
    const recorded = replyBlocks(section(sizes, 'terminal stream').output);
    const alone = replyBlocks(section(sizes, 'alone stream').output);
    const layout = (size: string): string => {
      const line = section(sizes, 'terminal stream').output.split('\n').find((each) => each.startsWith('%layout-change') && each.includes(`,${size},`));
      // Which window it was recorded for does not matter here; the first tab is @0.
      return (line ?? `%layout-change @0 b25d,${size},0,0,0 b25d,${size},0,0,0 *`).replace(/^%layout-change @\d+/, '%layout-change @0');
    };
    const clients = { reply: recorded.slice(0, 2) };

    async function join(): Promise<ReplayTmux> {
      clients.reply = recorded.slice(0, 2);
      const tmux = replay(capture, '$0', () => false, (command) => {
        if (command === sessionClients('$0')) return clients.reply;
        // 3.1c answers either form of -f with its usage and %error.
        return command === refreshIgnoreSize(true) || command === refreshIgnoreSize(false) ? [recorded[2] ?? ''] : undefined;
      });
      tmux.attachment.resize(100, 30);
      for (const line of handshake(capture)) tmux.notify(line);
      for (let turn = 0; turn < 6; turn += 1) await settle();
      return tmux;
    }
    const sizing = (tmux: ReplayTmux): string[] => tmux.written.filter((line) => line.startsWith('refresh-client'));
    const bigger = (tmux: ReplayTmux): unknown[] =>
      tmux.events.flatMap((event) => (event.kind === 'sizing' ? [event.biggerElsewhere] : []));

    it('asks not to be counted before it gives its size, or on 3.1 gives none', async () => {
      const tmux = await join();
      expect(sizing(tmux)).toEqual(knowsFlag ? [refreshIgnoreSize(true), refreshClientSize(100, 30)] : [refreshIgnoreSize(true)]);
      expect(bigger(tmux)).toEqual([true]);
      tmux.attachment.detach();
    });

    it('takes over the size when the bigger one has gone', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const tmux = await join();
        clients.reply = alone;
        if (knowsFlag) tmux.notify('%client-detached /dev/pts/1');
        else vi.advanceTimersByTime(RECHECK_CLIENTS_MS);
        await settle();
        await settle();
        expect(sizing(tmux).slice(-counted.length - 1)).toEqual([...counted, refreshClientSize(100, 30)]);
        expect(bigger(tmux)).toEqual([true, false]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('counts again as soon as it is itself the wider one', async () => {
      const tmux = await join();
      tmux.attachment.resize(220, 30);
      expect(sizing(tmux).slice(-counted.length - 1)).toEqual([...counted, refreshClientSize(220, 30)]);
      tmux.attachment.detach();
    });

    it('"Fit to this window" counts, takes the window, and holds until somebody makes it bigger again', async () => {
      const tmux = await join();
      const before = tmux.written.length;
      tmux.attachment.fitHere();
      expect(tmux.written.slice(before)).toEqual([...counted, refreshClientSize(100, 30), selectWindow('@0')]);
      await settle();
      const fitted = sizing(tmux).length;
      tmux.notify(layout('80x24'));
      for (let turn = 0; turn < 4; turn += 1) await settle();
      expect(sizing(tmux).length).toBe(fitted);
      tmux.notify(layout('200x50'));
      for (let turn = 0; turn < 4; turn += 1) await settle();
      expect(sizing(tmux)[fitted]).toBe(refreshIgnoreSize(true));
      tmux.attachment.detach();
    });

    it('resizing the wider window takes the size back from a smaller one that was fitted', async () => {
      const tmux = await join();
      tmux.attachment.resize(220, 30);
      const before = tmux.written.length;
      tmux.attachment.resize(230, 30);
      expect(tmux.written.slice(before)).toEqual([refreshClientSize(230, 30), selectWindow('@0')]);
      tmux.attachment.detach();
    });

    it('stops looking once the attachment ends', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const tmux = await join();
        tmux.attachment.detach();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  },
);
