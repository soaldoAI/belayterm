/**
 * Send a secret (RTM F-92): what is read from the clipboard, how it is written, and that the
 * value goes to the server's stdin and nowhere else. Through the REAL handlers and host
 * service, over a stand-in connection. The scripts themselves run against real git and awk in
 * test/integration/send-secret.itest.ts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SecretPrepareResult, SecretSendResult, SecretTakeResult } from '@shared/ipc';

import { readCopied, writeValue } from '../../src/main/secrets/env-text';
import { agentLine, createSendSecret, HOLD_MS, parseEnvCheck } from '../../src/main/secrets/send-secret';
import { envCheckInput, envSaveInput, parseSessionFolder } from '../../src/main/tmux/commands';
import { ownPageEvent } from '../helpers/ipc-event';
import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;
const recorder = vi.hoisted(() => ({ invoke: new Map<string, IpcHandler>() }));

vi.mock('electron', async () => {
  const { electronMock } = await import('../helpers/electron-mock');
  const BrowserWindow = Object.assign(function BrowserWindowStub() {}, {
    fromWebContents: () => ({}),
    getAllWindows: () => [],
    getFocusedWindow: () => null,
  });
  return {
    ...electronMock(),
    BrowserWindow,
    ipcMain: { handle: (channel: string, handler: IpcHandler) => recorder.invoke.set(channel, handler), on: () => undefined },
  };
});

const VALUE = 'made-up-value-1';
const report = (has: string[] = [], over = ''): string =>
  `@@env\ngit ignored\nfile yes\nopen no\nhome /home/alice\nhere /home/alice/shop\n${has.map((name) => `has ${name}\n`).join('')}${over}`;
const ran: { command: string; input: string }[] = [];
let checked = report();
let saved: { code: number | null; stdout: string } = { code: 0, stdout: '@@saved\n' };
let copied = '';
const event = ownPageEvent();

async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = recorder.invoke.get(channel);
  if (handler === undefined) throw new Error(`no handler registered for ${channel}`);
  return (await handler(event, ...args)) as T;
}
async function draftId(text: string): Promise<string> {
  copied = text;
  const taken = await call<SecretTakeResult>('secrets:take');
  if (!taken.ok) throw new Error(taken.problem);
  return taken.draft.id;
}
async function planId(text = `STRIPE_KEY=${VALUE}`): Promise<string> {
  const prepared = await call<SecretPrepareResult>('secrets:prepare', { draftId: await draftId(text), hostId: 'web', folder: '~/shop', name: '' });
  if (!prepared.ok) throw new Error(prepared.problem);
  return prepared.plan.id;
}

beforeAll(async () => {
  const { registerIpcHandlers } = await import('../../src/main/ipc/handlers');
  const { createHostService } = await import('../../src/main/ssh/host-service');
  const service = createHostService({
    files: fixtureFiles,
    environment: fixtureEnvironment(),
    connector: () =>
      Promise.resolve({
        close: () => undefined,
        onLost: () => undefined,
        run: () => Promise.resolve({ code: 0, stdout: '', stderr: '' }),
        runWithInput: (command: string, input: Buffer) => {
          ran.push({ command, input: input.toString('utf8') });
          return Promise.resolve(command.includes('mktemp') ? { ...saved, stderr: '' } : { code: 0, stdout: checked, stderr: '' });
        },
        openShell: () => Promise.reject(new Error('not used here')),
        openChannel: () => Promise.reject(new Error('not used here')),
      }),
  });
  const secrets = createSendSecret(service, {
    read: () => Promise.resolve(copied),
    write: (text) => {
      copied = text;
      return Promise.resolve();
    },
  });
  registerIpcHandlers(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, secrets);
  await call('hosts:list');
  await call('hosts:connect', 'web');
  await new Promise((resolve) => setTimeout(resolve, 0));
});

beforeEach(async () => {
  await call('secrets:drop');
  ran.length = 0;
  checked = report();
  saved = { code: 0, stdout: '@@saved\n' };
});
afterEach(() => vi.useRealTimers());

describe('the value', () => {
  it('goes to the stdin of the save, and to nothing else: no answer, command or check holds it', async () => {
    const answers: unknown[] = [];
    copied = `${VALUE}\n`;
    const taken = await call<SecretTakeResult>('secrets:take');
    answers.push(taken);
    expect(taken).toMatchObject({ ok: true, draft: { names: [], length: VALUE.length } });
    const prepared = await call<SecretPrepareResult>('secrets:prepare', { draftId: taken.ok ? taken.draft.id : '', hostId: 'web', folder: '~/shop', name: 'STRIPE_KEY' });
    answers.push(prepared);
    expect(prepared).toMatchObject({ ok: true, plan: { names: ['STRIPE_KEY'], file: '~/shop/.env', git: 'ignored', isNew: false } });
    expect(JSON.stringify(ran)).not.toContain(VALUE);
    const sent = await call<SecretSendResult>('secrets:send', prepared.ok ? prepared.plan.id : '', false);
    answers.push(sent);
    expect(sent).toMatchObject({ ok: true, cleared: true });
    expect(JSON.stringify(answers)).not.toContain(VALUE);
    expect(ran.map((each) => each.command).join()).not.toContain(VALUE);
    expect(ran.at(-1)?.input).toMatch(new RegExp(`\n/home/alice/shop\n0 STRIPE_KEY=${VALUE}\n\\.\n$`));
  });

  it('is taken off the clipboard afterwards, but not when something else was copied since', async () => {
    await call('secrets:send', await planId(), false);
    expect(copied).toBe('STRIPE_KEY is in ~/shop/.env. Read it from there when the code needs it; do not print it.');
    const id = await planId();
    copied = 'something of the user';
    expect(await call('secrets:send', id, false)).toMatchObject({ ok: true, cleared: false });
    expect(copied).toBe('something of the user');
  });

  it('is forgotten when the box closes, after sending, and by itself after a while', async () => {
    const id = await planId();
    await call('secrets:drop');
    expect(await call('secrets:send', id, false)).toEqual({ ok: false, problem: 'expired' });
    const once = await planId();
    await call('secrets:send', once, false);
    expect(await call('secrets:send', once, false)).toEqual({ ok: false, problem: 'expired' });
    vi.useFakeTimers();
    const late = await planId();
    vi.advanceTimersByTime(HOLD_MS);
    expect(await call('secrets:send', late, false)).toEqual({ ok: false, problem: 'expired' });
  });

  it('stays held after a failed send, so the user need not copy it again', async () => {
    const draft = await draftId(`A_KEY=${VALUE}`);
    const request = { draftId: draft, hostId: 'web', folder: '~/shop', name: '' };
    const first = await call<SecretPrepareResult>('secrets:prepare', request);
    saved = { code: 16, stdout: '' };
    expect(await call('secrets:send', first.ok ? first.plan.id : '', false)).toEqual({ ok: false, problem: 'changed' });
    expect(copied).toBe(`A_KEY=${VALUE}`);
    expect(await call('secrets:prepare', request)).toMatchObject({ ok: true });
  });
});

describe('replacing', () => {
  it('needs a yes, and main asks for it whatever the page does', async () => {
    checked = report(['STRIPE_KEY']);
    const id = await planId();
    ran.length = 0;
    expect(await call('secrets:send', id, false)).toEqual({ ok: false, problem: 'would-replace' });
    expect(ran).toEqual([]);
    expect(await call('secrets:send', id, true)).toMatchObject({ ok: true });
    expect(ran[0]?.input).toContain('\n1 STRIPE_KEY=');
  });

  it('a yes covers only what the plan named', async () => {
    checked = report(['A_KEY']);
    await call('secrets:send', await planId('A_KEY=1\nB_KEY=2'), true);
    expect(ran.at(-1)?.input).toContain('\n1 A_KEY=1\n0 B_KEY=2\n');
  });
});

it.each([[5, 'no-such-folder'], [10, 'not-ignored'], [11, 'tracked'], [12, 'git-unsure'], [13, 'not-a-file'], [14, 'no-access'], [15, 'unreadable'], [17, 'connection-lost'], [null, 'connection-lost'], [99, 'failed']] as const)(
  'exit %s is told as %s',
  async (code, problem) => {
    saved = { code, stdout: '' };
    expect(await call('secrets:send', await planId(), false)).toEqual({ ok: false, problem });
  },
);

it('an exit of 0 without the word that it was saved is not a success', async () => {
  saved = { code: 0, stdout: '' };
  expect(await call('secrets:send', await planId(), false)).toEqual({ ok: false, problem: 'failed' });
});

describe('what the handlers refuse', () => {
  const good = { draftId: 'A'.repeat(22), hostId: 'web', folder: '~/shop', name: '' };
  it.each([
    [{ ...good, value: VALUE }, 'exactly'],
    [{ ...good, hostId: 'nowhere' }, 'id of a host'],
    [{ ...good, folder: 'shop' }, 'a folder'],
    [{ ...good, folder: '~/x\ny' }, 'a folder'],
    [{ ...good, name: 'A=1' }, 'variable name'],
    [{ ...good, name: 'A\nB' }, 'variable name'],
    [{ ...good, draftId: 'short' }, 'an id'],
    [null, 'one request object'],
  ])('secrets:prepare %#', async (value, message) => {
    await expect(call('secrets:prepare', value)).rejects.toThrow(message);
    expect(ran).toEqual([]);
  });
  it('secrets:take given anything, and secrets:send without an id and a boolean', async () => {
    await expect(call('secrets:take', VALUE)).rejects.toThrow('secrets:take');
    await expect(call('secrets:send', 'A'.repeat(22), 'yes')).rejects.toThrow('secrets:send');
    await expect(call('secrets:send', 'A'.repeat(22))).rejects.toThrow('secrets:send');
  });
});

describe('reading what was copied', () => {
  const entries = (text: string): unknown => {
    const read = readCopied(text);
    return read.ok ? read.entries.map(({ name, value }) => [name, value]) : read.problem;
  };
  it('one value, and one NAME=value line', () => {
    expect(entries(`  ${VALUE}\r\n`)).toEqual([[null, VALUE]]);
    expect(entries('DB_PASSWORD=x y')).toEqual([['DB_PASSWORD', 'x y']]);
    expect(entries('export db_password="x"')).toEqual([['db_password', 'x']]);
  });
  // Else the first half of a password would be shown on screen as its name.
  it.each(['hunter=2x', 'Zm9vYmFy=', 'ABCDEFGH==', 'aB3=dE4', '#hash-first'])('takes %s for one value, not a name and a value', (text) => {
    expect(entries(text)).toEqual([[null, text]]);
  });
  it('a list, with comments, blank lines, quotes and an empty value', () => {
    expect(entries('# keys\nA=1 # one\n\nexport B=\'two # words\'\nC="three" # c\nD=\ne=a#b')).toEqual([['A', '1'], ['B', 'two # words'], ['C', 'three'], ['D', ''], ['e', 'a#b']]);
  });
  it.each([
    ['', 'empty'],
    [' \n ', 'empty'],
    ['A=1\nnot a line', 'not-a-list'],
    ['A=1\nB="open', 'not-a-list'],
    ['A=1\nB="a\\nb"', 'not-a-list'],
    ['line one\nline two', 'not-a-list'],
    ['A=1\nA=2', 'repeated'],
    ['abc\u200bdef', 'hidden'],
    ['a\tb', 'hidden'],
    [`it's "both"`, 'quotes'],
    ['ends in a space and backslash \\', 'quotes'],
    ['x'.repeat(8 * 1024 + 1), 'too-big'],
    [Array.from({ length: 101 }, (_, n) => `A${String(n)}=1`).join('\n'), 'too-big'],
  ])('%#: refuses with %s', (text, problem) => {
    expect(entries(text)).toBe(problem);
  });
  it('quotes a value only where something in it needs that', () => {
    expect(['abc/+=', '', 'a b', 'a$b', "it's", `it's $5`, 'a\\b'].map(writeValue)).toEqual(['abc/+=', '', "'a b'", "'a$b'", `"it's"`, null, "'a\\b'"]);
  });
});

describe('what the server says', () => {
  it.each(['', 'welcome\n' + report(), report(['OTHER']), report([], 'more\n'), report().replace('git ignored', 'git maybe'), report().replace('/home/alice/shop', 'shop')])('is refused when it is not the report: %#', (text) => {
    expect(parseEnvCheck(text, ['A'])).toBeNull();
  });
});

it('nothing with a line break or a bad name can be put on stdin', () => {
  const folder = parseSessionFolder('~/shop')!;
  expect(() => envSaveInput(folder, [{ name: 'A', written: '1\n1 B=2', mayReplace: false }])).toThrow('refusing');
  expect(() => envSaveInput(folder, [{ name: 'A B', written: '1', mayReplace: false }])).toThrow('refusing');
  expect(() => envCheckInput(folder, ['A=1'])).toThrow('refusing');
});

it('the line for the agent names a long list briefly', () => {
  expect(agentLine(['A', 'B', 'C', 'D', 'E', 'F', 'G'], '~/.env')).toBe('A, B, C, D, E and 2 more are in ~/.env. Read them from there when the code needs them; do not print them.');
});
