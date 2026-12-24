/**
 * The session journal (DESIGN §8 phase 7c): the lines belayterm writes for it, and what real
 * tmux 3.1c, 3.2a, 3.4 and 3.5a did with them — replies and the files on disk — captured by
 * test/fixtures/tmux/capture-journal.sh. Nothing tmux printed is written here by hand.
 */
import { describe, expect, it } from 'vitest';

import { parseJournalStatus } from '../../src/main/tmux/attachment';
import { ControlParser, type ControlEvent } from '../../src/main/tmux/control';
import {
  closePanePipe,
  JOURNAL_CAP_BYTES,
  JOURNAL_HOOK_INDEX,
  JOURNAL_SHELL_COMMAND,
  journalOff,
  journalOn,
  journalPane,
  journalStatus,
} from '../../src/main/tmux/control-commands';
import { JOURNAL_CAP_TEXT } from '../../src/renderer/components/SessionHeader';
import { journalCaptures, journalCommands, section } from '../helpers/tmux-fixtures';

const captures = journalCaptures();

describe('the journal lines', () => {
  it('are, byte for byte, the ones capture-journal.sh gave real tmux', () => {
    expect(journalCommands()).toEqual({
      on: [journalStatus('$0'), ...journalOn('$0'), journalPane('%0'), journalPane('%1'), journalStatus('$0')],
      off: [...journalOff('$0'), closePanePipe('%0'), closePanePipe('%1'), closePanePipe('%2'), journalStatus('$0')],
    });
  });

  it('hold no quote, $, backslash or newline in the shell command: tmux would read them, not the shell', () => {
    expect(JOURNAL_SHELL_COMMAND).not.toMatch(/['"$\\\n]/);
    // strftime runs over the command: every % is one of ours, for the date in the file name.
    expect(JOURNAL_SHELL_COMMAND.match(/%./g)).toEqual(['%Y', '%m', '%d', '%H', '%M', '%S']);
  });

  it('keep the files private and out of git, and cap them', () => {
    expect(JOURNAL_SHELL_COMMAND).toContain('umask 077');
    expect(JOURNAL_SHELL_COMMAND).toContain('/.belayterm/.gitignore');
    // POSIX ulimit -f counts 512-byte blocks; the writer is cat, which never holds output back.
    expect(JOURNAL_SHELL_COMMAND).toContain(`ulimit -f ${String(JOURNAL_CAP_BYTES / 512)};`);
    expect(JOURNAL_SHELL_COMMAND).toMatch(/exec cat >> \S+\.log$/);
    expect(JOURNAL_CAP_TEXT).toBe(`${String(JOURNAL_CAP_BYTES / 1024 / 1024)} MiB`);
  });

  it('touch only belayterm\'s own hook slot, never the whole hook', () => {
    for (const line of [...journalOn('$0'), ...journalOff('$0')].filter((each) => each.startsWith('set-hook'))) {
      expect(line).toContain(`[${String(JOURNAL_HOOK_INDEX)}]'`);
    }
  });

  it('refuse anything but a tmux id as a target', () => {
    expect(() => journalPane('%0; kill-server')).toThrow();
    expect(() => closePanePipe('@1')).toThrow();
    expect(() => journalOn('$0 ; kill-server')).toThrow();
    expect(() => journalStatus('work')).toThrow();
  });
});

describe('reading the journal state', () => {
  it('takes the mark and one line per pane', () => {
    expect(parseJournalStatus(['on'], ['%0|1', '%12|0'])).toEqual({
      on: true,
      panes: [
        { paneId: '%0', piped: true },
        { paneId: '%12', piped: false },
      ],
    });
    expect(parseJournalStatus([''], [])).toEqual({ on: false, panes: [] });
  });

  it.each([
    ['a pane line that is not %id|0/1', [''], ['%0|2']],
    ['a pane id that is not one', [''], ['@0|1']],
    ['extra text', [''], ['%0|1 x']],
    ['a mark of more than one line', ['on', 'on'], ['%0|1']],
  ])('refuses %s', (_name, mark, panes) => {
    expect(parseJournalStatus(mark, panes)).toBeNull();
  });
});

/** The output of each reply block this client got, in order, as the app's own parser sees it. */
function replies(stream: string): { ok: boolean; lines: string[] }[] {
  const found: { ok: boolean; lines: string[] }[] = [];
  const parser = new ControlParser((event: ControlEvent) => {
    if (event.kind === 'reply' && event.fromThisClient) {
      found.push({ ok: event.ok, lines: event.lines });
    }
  });
  parser.push(Buffer.from(stream, 'utf8'));
  return found;
}

describe.each(captures.map((capture) => [capture.version, capture] as const))('what real %s did', (_version, capture) => {
  const on = replies(section(capture, 'control on').output);
  const off = replies(section(capture, 'control off').output);
  const lines = (name: string): string[] => section(capture, name).output.split('\n').filter((line) => line !== '');

  it('took every line without an error', () => {
    expect([...on, ...off].every((reply) => reply.ok)).toBe(true);
    expect(on).toHaveLength(9);
    expect(off).toHaveLength(8);
  });

  it('reported off before, on with both panes writing after, and off with none after turning it off', () => {
    const state = (mark: { lines: string[] } | undefined, panes: { lines: string[] } | undefined): unknown =>
      parseJournalStatus(mark?.lines ?? ['?', '?'], panes?.lines ?? []);
    expect(state(on[0], on[1])).toEqual({ on: false, panes: [{ paneId: '%0', piped: false }, { paneId: '%1', piped: false }] });
    expect(state(on[7], on[8])).toEqual({ on: true, panes: [{ paneId: '%0', piped: true }, { paneId: '%1', piped: true }] });
    expect(state(off[6], off[7])).toEqual({
      on: false,
      panes: [
        { paneId: '%0', piped: false },
        { paneId: '%1', piped: false },
        { paneId: '%2', piped: false },
      ],
    });
  });

  it('journalled what each pane PRINTED, a window made from outside belayterm included', () => {
    expect(lines('panes after')).toEqual(['%0|1', '%1|1', '%2|1']);
    // The typed lines were `echo answer-$((100+i))`: only the output contains these.
    expect(lines('journalled lines')).toEqual(['answer-100', 'answer-101', 'answer-102']);
  });

  it('stopped at the cap, and left the pane running', () => {
    // capture-journal.sh set the cap to one 512-byte block for this run.
    expect(lines('cap')).toEqual(['bytes 512', 'writing 0', 'pane dead 0']);
  });

  it('wrote private files in the pane\'s own folder, under a folder git ignores', () => {
    expect(lines('files')).toEqual([
      '700 .belayterm',
      '600 .belayterm/.gitignore',
      '700 .belayterm/journal',
      // A session named "my s/x": the slash and space cannot make a path or split a word.
      '600 .belayterm/journal/my_s_x-0.0-DATE.log',
      '600 .belayterm/journal/my_s_x-0.1-DATE.log',
      '600 .belayterm/journal/my_s_x-1.0-DATE.log',
    ]);
    expect(lines('gitignore')).toEqual(['*']);
  });

  it('left the user\'s own hook running, and in place after off', () => {
    expect(lines('user hook')).toEqual(['ran']);
    const hooks = lines('hooks after off');
    expect(hooks).toContain('after-new-window[0] set-option -t "$0" @userhook ran');
    expect(hooks.join('\n')).not.toContain(`[${String(JOURNAL_HOOK_INDEX)}]`);
    expect(hooks.join('\n')).not.toContain('pipe-pane');
  });
});
