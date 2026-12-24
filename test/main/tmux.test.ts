/**
 * tmux session discovery (DESIGN §8 phase 3), against output captured from real tmux.
 *
 * Every expectation about what tmux prints comes from test/fixtures/tmux/*.txt, recorded by
 * capture.sh from tmux 3.1c, 3.2a, 3.4 and 3.5a. The cases those captures pin down are the
 * ones that broke the first attempt: a TAB separator comes back as `_`, a tab in a name comes
 * back raw from 3.1 and as `\t` from 3.2, and non-ASCII names need `-u`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  listSessionsCommand,
  MAX_SESSION_NAME_LENGTH,
  newSessionCommand,
  sessionRenameCommand,
  parseSessionName,
  SESSION_FORMAT,
  FOLDER_FORMAT,
  type SessionName,
} from '../../src/main/tmux/commands';
import {
  MAX_DISPLAY_NAME_LENGTH,
  MAX_SESSIONS,
  parseSessionList,
  displayFolder,
  readCreateResult,
  readListResult,
} from '../../src/main/tmux/sessions';
import { section, tmuxCaptures } from '../helpers/tmux-fixtures';
import { repoPath } from '../helpers/source';

const captures = tmuxCaptures();

describe('the fixtures', () => {
  it('cover four tmux versions, oldest to newest', () => {
    expect(captures.map((capture) => capture.version)).toEqual(['tmux 3.1c', 'tmux 3.2a', 'tmux 3.4', 'tmux 3.5a']);
  });

  it('were captured with the format the app sends', () => {
    // capture.sh carries its own copy of the format; if they drift the fixtures prove nothing.
    const script = readFileSync(repoPath('test', 'fixtures', 'tmux', 'capture.sh'), 'utf8');
    expect(script).toContain(`format='${SESSION_FORMAT}'`);
  });
});

describe.each(captures)('list-sessions from $version', (capture) => {
  const listed = section(capture, 'list-sessions');

  it('parses every session, in the order tmux printed them', () => {
    const sessions = parseSessionList(listed.output);
    expect(sessions?.map((session) => session.name)).toEqual([
      '0123',
      'has space',
      // The name is the last field, so a `|` inside it survives.
      'pipe|in|name',
      'plain',
      // 3.1 prints the tab itself; later versions escape it. Either way it is display text.
      capture.version === 'tmux 3.1c' ? 'tab\tname' : 'tab\\tname',
      // -u: without it a server with no UTF-8 locale prints `_` for every non-ASCII byte.
      'ünïcødé-名前',
    ]);
  });

  it('reads the counts and ids as numbers and tmux ids', () => {
    const plain = parseSessionList(listed.output)?.find((session) => session.name === 'plain');
    expect(plain?.windows).toBe(3);
    expect(plain?.attachedClients).toBe(0);
    expect(plain?.id).toMatch(/^\$\d+$/);
    expect(plain?.createdAt).toBeGreaterThan(1_700_000_000);
    expect(plain?.lastActivityAt).toBeGreaterThanOrEqual(plain?.createdAt ?? Infinity);
  });

  it('gives every session a distinct id', () => {
    const ids = parseSessionList(listed.output)?.map((session) => session.id) ?? [];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(6);
  });

  it('reads "no server yet" as no sessions, not as a failure', () => {
    const noServer = section(capture, 'list-sessions, no server');
    expect(readListResult({ code: noServer.code, stdout: '', stderr: noServer.output })).toEqual({
      ok: true,
      sessions: [],
    });
  });

  it('reads a duplicate name as session-exists', () => {
    const duplicate = section(capture, 'new-session, duplicate name');
    expect(readCreateResult({ code: duplicate.code, stdout: '', stderr: duplicate.output })).toEqual({
      ok: false,
      problem: 'session-exists',
    });
  });

  it('reads a missing tmux as tmux-not-installed', () => {
    const missing = section(capture, 'missing tmux');
    expect(readListResult({ code: missing.code, stdout: '', stderr: '' })).toEqual({
      ok: false,
      problem: 'tmux-not-installed',
    });
    expect(readCreateResult({ code: missing.code, stdout: '', stderr: '' })).toEqual({
      ok: false,
      problem: 'tmux-not-installed',
    });
  });
});

describe('output that is not what the parser was written for', () => {
  const real = section(captures[captures.length - 1]!, 'list-sessions').output;

  it('rejects the whole list when any line is unreadable, rather than showing part of it', () => {
    // The usual cause: a shell startup file that prints, on a host where it runs for ssh commands.
    expect(parseSessionList(`Welcome to the server!\n${real}`)).toBeNull();
    expect(readListResult({ code: 0, stdout: `Welcome!\n${real}`, stderr: '' })).toEqual({
      ok: false,
      problem: 'unreadable-output',
    });
  });

  it('rejects output in the tab-separated shape tmux actually produces for a tab separator', () => {
    // What the first design (DESIGN §3, `\t` between fields) gets back from every version.
    const tabMangled = real.replaceAll('|', '_');
    expect(parseSessionList(tabMangled)).toBeNull();
  });

  it('treats any other error exit as tmux-failed, and an exit with no status as a lost connection', () => {
    expect(readListResult({ code: 1, stdout: '', stderr: 'some other error\n' })).toEqual({
      ok: false,
      problem: 'tmux-failed',
    });
    expect(readListResult({ code: null, stdout: '', stderr: '' })).toEqual({ ok: false, problem: 'connection-lost' });
    expect(readCreateResult({ code: 2, stdout: '', stderr: '' })).toEqual({ ok: false, problem: 'tmux-failed' });
  });

  it('accepts an empty list', () => {
    expect(parseSessionList('')).toEqual([]);
  });
});

describe('session names a user may create', () => {
  it.each(['dev', 'agent-tg', 'build_2', '0123', 'A', 'x'.repeat(MAX_SESSION_NAME_LENGTH)])('accepts %j', (name) => {
    expect(parseSessionName(name)).toBe(name);
  });

  it.each([
    ['empty', ''],
    ['too long', 'x'.repeat(MAX_SESSION_NAME_LENGTH + 1)],
    ['a space', 'has space'],
    ['a dot (tmux 3.1 refuses it; target syntax)', 'a.b'],
    ['a colon (target syntax)', 'a:b'],
    ['a leading dash (reads as an option)', '-t'],
    ['a single quote', "it's"],
    ['a double quote', 'a"b'],
    ['a semicolon', 'a;id'],
    ['command substitution', '$(id)'],
    ['backticks', '`id`'],
    ['a dollar', '$HOME'],
    ['a pipe', 'a|b'],
    ['a newline', 'a\nb'],
    ['a tab', 'a\tb'],
    ['a NUL', 'a\u0000'],
    ['a backslash', 'a\\b'],
    ['non-ASCII', 'café'],
    ['a glob', 'a*'],
    ['a number', 7],
    ['null', null],
    ['an object', { toString: () => 'dev' }],
  ])('refuses %s', (_label, value) => {
    expect(parseSessionName(value)).toBeNull();
  });
});

describe('the commands themselves', () => {
  it('lists with the captured format, asking for UTF-8', () => {
    expect(listSessionsCommand()).toContain(`-u list-sessions -F "${SESSION_FORMAT}"`);
  });

  it('asks for the folders in the same call, with the captured format', () => {
    expect(listSessionsCommand()).toContain(`"${SESSION_FORMAT}" ";" list-sessions -F "${FOLDER_FORMAT}"`);
    const script = readFileSync(repoPath('test', 'fixtures', 'tmux', 'capture.sh'), 'utf8');
    expect(script).toContain(`folders='${FOLDER_FORMAT}'`);
    expect(script).toContain('list-sessions -F "$FORMAT" ";" list-sessions -F "$FOLDERS"');
  });

  it('starts a session detached, with the validated name and nothing else', () => {
    const command = newSessionCommand(parseSessionName('dev')!);
    expect(command).toContain('new-session -d -s dev;');
  });

  it('renames by tmux id, passed as $1, with the validated name and nothing else', () => {
    const command = sessionRenameCommand('$3', parseSessionName('api')!);
    expect(command).toContain('rename-session -t "$1" api;');
    expect(command.endsWith(" '$3'")).toBe(true);
  });

  it('refuses to build rename-session for anything but a tmux id and a checked name', () => {
    expect(() => sessionRenameCommand('dev', parseSessionName('api')!)).toThrow();
    expect(() => sessionRenameCommand('$3; id', parseSessionName('api')!)).toThrow();
    expect(() => sessionRenameCommand('$3', 'a; rm -rf ~' as SessionName)).toThrow();
  });

  it('refuses to build new-session for a name that only claims to be valid', () => {
    expect(() => newSessionCommand('a; rm -rf ~' as SessionName)).toThrow();
  });

  it('hands the remote login shell one single-quoted sh -c and nothing it could reinterpret', () => {
    // bash, zsh, fish and tcsh all read `sh -c '<no quote, backslash or newline>'` the same way.
    for (const command of [listSessionsCommand(), newSessionCommand(parseSessionName('dev')!)]) {
      expect(command.startsWith("sh -c '")).toBe(true);
      expect(command.endsWith("'")).toBe(true);
      const script = command.slice("sh -c '".length, -1);
      expect(script).not.toMatch(/['\\\n!]/);
    }
  });

  it('looks for tmux where Homebrew puts it, without changing PATH', () => {
    const command = listSessionsCommand();
    expect(command).toContain('/opt/homebrew/bin/tmux');
    expect(command).toContain('/usr/local/bin/tmux');
    expect(command).not.toMatch(/PATH=/);
  });

  // Windows: the script runs on the server's POSIX sh, which a Windows client does not have
  // (first CI run: no /bin/sh). The Linux and macOS jobs run this.
  it.skipIf(process.platform === 'win32' || existsSync('/opt/homebrew/bin/tmux') || existsSync('/usr/local/bin/tmux'))(
    'exits 127 from a real sh when no candidate exists',
    () => {
    // Not a hand-written expectation of shell behaviour: the script is run here, with a PATH
    // holding no tmux, and must exit with the code readListResult treats as "not installed".
    const script = listSessionsCommand().slice("sh -c '".length, -1);
    let status = 0;
    try {
      execFileSync('/bin/sh', ['-c', script], {
        env: { PATH: '/nonexistent' },
        stdio: 'ignore',
      });
    } catch (error) {
      status = (error as { status: number }).status;
    }
    expect(status).toBe(127);
  },
  );
});

describe('names a hostile server might choose (security review, 2026-12-22)', () => {
  const line = (name: string): string => `$0|1|0|1797925634|1797925634|${name}\n`;

  it.each([
    ['a right-to-left override', 'safe\u202Edorp', 'safe\uFFFDdorp'],
    ['a bidi isolate', 'a\u2066b\u2069c', 'a\uFFFDb\uFFFDc'],
    ['a zero-width space', 'pro\u200Bd', 'pro\uFFFDd'],
    ['a zero-width joiner', 'de\u200Dv', 'de\uFFFDv'],
    ['a byte-order mark', '\uFEFFdev', '\uFFFDdev'],
    ['a line separator', 'a\u2028b', 'a\uFFFDb'],
  ])('marks %s visibly instead of passing it through', (_label, raw, shown) => {
    expect(parseSessionList(line(raw))?.[0]?.name).toBe(shown);
  });

  it('leaves ordinary non-ASCII alone', () => {
    expect(parseSessionList(line('ünïcødé-名前'))?.[0]?.name).toBe('ünïcødé-名前');
  });

  it('cuts a very long name, visibly', () => {
    const name = parseSessionList(line('x'.repeat(5000)))?.[0]?.name ?? '';
    expect([...name].length).toBe(MAX_DISPLAY_NAME_LENGTH);
    expect(name.endsWith('…')).toBe(true);
  });

  it('refuses a list longer than anyone runs', () => {
    const lines = Array.from({ length: MAX_SESSIONS + 1 }, (_, index) => `$${String(index)}|1|0|1|1|s${String(index)}`);
    expect(parseSessionList(`${lines.join('\n')}\n`)).toBeNull();
    expect(parseSessionList(`${lines.slice(0, MAX_SESSIONS).join('\n')}\n`)?.length).toBe(MAX_SESSIONS);
  });
});

// RTM F-27: sessions grouped by project folder. From real tmux, every captured version.
describe.each(captures)('session folders from $version', (capture) => {
  const listed = section(capture, 'list-sessions with folders');
  const sessions = parseSessionList(listed.output);
  const folderOf = (name: string): string | null | undefined =>
    sessions?.find((session) => session.name === name)?.folder;

  it('still reads every session', () => {
    expect(listed.code).toBe(0);
    expect(sessions).toHaveLength(10);
  });

  it('gives each session the folder it was started in', () => {
    expect(folderOf('in-app')).toBe('/srv/app');
    expect(folderOf('plain')).toBe('/');
  });

  it('keeps a | and a comma inside a folder name', () => {
    expect(folderOf('odd-dir')).toBe('/srv/odd|dir,x');
  });

  it('shows no folder for one with a newline in it, rather than guess, and still reads the rest', () => {
    expect(folderOf('newline-dir')).toBeNull();
    expect(folderOf('odd-dir')).toBe('/srv/odd|dir,x');
  });

  // Regression (e2e, 2026-12-23): the newline that ends the output was read as the rest of
  // the LAST session's folder, so that one session fell under "Other".
  it('gives every other session a folder, the last one listed included', () => {
    const missing = sessions?.filter((session) => session.folder === null).map((session) => session.name);
    expect(missing).toEqual(['newline-dir']);
  });

  it('shortens a home folder to ~, with or without a trailing slash', () => {
    // 3.1c reports the pane's folder (no trailing slash); later versions the one given to -c.
    expect(folderOf('homed')).toBe('~/proj');
  });
});

describe('displayFolder', () => {
  it.each([
    ['/home/alice', '~'],
    ['/home/alice/', '~'],
    ['/Users/alice/code/app', '~/code/app'],
    ['/root/x', '~/x'],
    ['/homework/a', '/homework/a'],
    ['/', '/'],
  ])('shows %j as %j', (raw, shown) => {
    expect(displayFolder(raw)).toBe(shown);
  });

  it('refuses what is not an absolute path, or is far too long', () => {
    expect(displayFolder('')).toBeNull();
    expect(displayFolder('relative/dir')).toBeNull();
    expect(displayFolder(`/${'a'.repeat(2000)}`)).toBeNull();
  });

  it('marks invisible and control characters instead of passing them on', () => {
    expect(displayFolder('/srv/\u202eprod')).toBe('/srv/\uFFFDprod');
    expect(displayFolder('/srv/a\u001bb')).toBe('/srv/a\uFFFDb');
  });
});

it('refuses a folder line whose session id is not one', () => {
  expect(parseSessionList('$0|1|0|1|1|a\n@path|nope|/srv')).toBeNull();
});
