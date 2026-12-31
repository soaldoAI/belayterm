/**
 * Reads the tmux output captured by test/fixtures/tmux/capture.sh.
 *
 * Each file holds `@@<section>` headers, the section's output, and an `@@exit <code>` line
 * where the exit status was recorded. Parsed here once so that no test is tempted to write
 * its own copy of tmux output by hand (CLAUDE.md: real fixtures, not hand-written strings).
 */
import { readdirSync, readFileSync } from 'node:fs';

import { repoPath } from './source';

export interface CapturedRun {
  output: string;
  code: number | null;
}

export interface TmuxCapture {
  file: string;
  version: string;
  sections: ReadonlyMap<string, CapturedRun>;
}

const DIRECTORY = repoPath('test', 'fixtures', 'tmux');

function parse(file: string, text: string, marker = '@@'): TmuxCapture {
  const sections = new Map<string, CapturedRun>();
  let current: string | null = null;
  let lines: string[] = [];
  const close = (code: number | null): void => {
    if (current !== null) {
      sections.set(current, { output: lines.length === 0 ? '' : `${lines.join('\n')}\n`, code });
    }
    current = null;
    lines = [];
  };
  for (const line of text.split('\n')) {
    if (line.startsWith('# belayterm test fixture')) {
      continue;
    }
    const exit = line.startsWith(`${marker}exit `) ? /^\S+exit (\d+)$/.exec(line) : null;
    if (exit !== null) {
      close(Number(exit[1]));
    } else if (line.startsWith(marker) && !line.startsWith(`${marker}@`)) {
      close(null);
      current = line.slice(marker.length);
    } else if (current !== null) {
      lines.push(line);
    }
  }
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  close(null);
  const version = sections.get('version')?.output.trim() ?? '';
  return { file, version, sections };
}

/** What capture.sh recorded: discovery commands (`tmux-<version>.txt`). */
export function tmuxCaptures(): TmuxCapture[] {
  return readdirSync(DIRECTORY)
    .filter((name) => name.startsWith('tmux-') && name.endsWith('.txt'))
    .sort()
    .map((name) => parse(name, readFileSync(`${DIRECTORY}/${name}`, 'utf8')));
}

/**
 * What capture-control.sh recorded: a control-mode client's whole session
 * (`control-tmux-<version>.txt`). Sections are text; `controlStreamBytes` gives the stream as
 * the bytes tmux wrote, which is what the parser must be fed.
 */
export function controlCaptures(): TmuxCapture[] {
  return readdirSync(DIRECTORY)
    .filter((name) => name.startsWith('control-tmux-') && name.endsWith('.txt'))
    .sort()
    .map((name) => parse(name, readFileSync(`${DIRECTORY}/${name}`, 'utf8')));
}

/**
 * What capture-panes.sh recorded: the agent-status script's output (`panes-tmux-<version>.txt`).
 * Its sections are marked `@@@`, because the script's own output uses `@@now` and `@@last`.
 */
export function paneCaptures(): TmuxCapture[] {
  return readdirSync(DIRECTORY)
    .filter((name) => name.startsWith('panes-tmux-') && name.endsWith('.txt'))
    .sort()
    .map((name) => parse(name, readFileSync(`${DIRECTORY}/${name}`, 'utf8'), '@@@'));
}

/** What capture-sizes.sh recorded: a big and a small client on one session (`sizes-tmux-<version>.txt`). */
export function sizeCaptures(): TmuxCapture[] {
  return readdirSync(DIRECTORY)
    .filter((name) => name.startsWith('sizes-tmux-') && name.endsWith('.txt'))
    .sort()
    .map((name) => parse(name, readFileSync(`${DIRECTORY}/${name}`, 'utf8')));
}

/** The control stream exactly as tmux wrote it, as bytes. */
export function controlStreamBytes(capture: TmuxCapture): Buffer {
  return Buffer.from(section(capture, 'control stream').output, 'utf8');
}

/** A section that must exist, as a RemoteResult: stdout/stderr split the way the capture did it. */
export function section(capture: TmuxCapture, name: string): CapturedRun {
  const found = capture.sections.get(name);
  if (found === undefined) {
    throw new Error(`${capture.file} has no "${name}" section; re-run test/fixtures/tmux/capture.sh`);
  }
  return found;
}

/**
 * What capture-journal.sh recorded (`journal-tmux-<version>.txt`): real tmux's replies to the
 * session-journal lines, and what landed on disk (DESIGN §8 phase 7c).
 */
export function journalCaptures(): TmuxCapture[] {
  return readdirSync(DIRECTORY)
    .filter((name) => name.startsWith('journal-tmux-') && name.endsWith('.txt'))
    .sort()
    .map((name) => parse(name, readFileSync(`${DIRECTORY}/${name}`, 'utf8')));
}

/** What capture-folders.sh recorded: the folders of a window's panes, in a session started elsewhere. */
export function folderCaptures(): TmuxCapture[] {
  return readdirSync(DIRECTORY)
    .filter((name) => name.startsWith('folders-tmux-') && name.endsWith('.txt'))
    .sort()
    .map((name) => parse(name, readFileSync(`${DIRECTORY}/${name}`, 'utf8')));
}

/** The lines capture-journal.sh sent, as journal-commands.txt holds them: `on`, then `off`. */
export function journalCommands(): { on: string[]; off: string[] } {
  const capture = parse('journal-commands.txt', readFileSync(`${DIRECTORY}/journal-commands.txt`, 'utf8'));
  const lines = (name: string): string[] => section(capture, name).output.split('\n').filter((line) => line !== '');
  return { on: lines('on'), off: lines('off') };
}

/**
 * The reply blocks THIS client's commands got (flag 1), in order, each `%begin` to `%end` or
 * `%error` inclusive and newline-terminated: exactly the bytes tmux wrote for it.
 */
export function replyBlocks(stream: string): string[] {
  const lines = stream.split('\n');
  const blocks: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (/^%begin \d+ \d+ 1$/.test(line)) {
      const block = [line];
      while (index + 1 < lines.length && !/^%(end|error) /.test(block[block.length - 1] ?? '')) {
        index += 1;
        block.push(lines[index] ?? '');
      }
      blocks.push(`${block.join('\n')}\n`);
    }
  }
  return blocks;
}
