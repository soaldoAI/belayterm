/**
 * The three `hosts:` channels, driven through the REAL handlers.
 *
 * The property under test is the one that matters most in this phase: the renderer can ask
 * for a connection to a host the user's config already names, and to nowhere else. It cannot
 * supply an address, a port, a user or a command, because the only input is an id that must
 * already be in the list main produced (CLAUDE.md security rule 3: "Every IPC handler
 * validates its input").
 *
 * `ipcMain` is a recorder, as in ipc-validation.test.ts. The host service is the real one,
 * reading the captured fixture config; only the SSH transport is replaced, by a connector
 * that records which host it was asked to dial — so "what would have been connected to" is
 * observable without a network.
 */
import { claudeAgentsCommand } from '../../src/main/tmux/commands';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HostList, HostStateEvent, SessionListResult } from '@shared/ipc';

import {
  EXPECTED_HOST_STATE_EVENT_KEYS,
  EXPECTED_HOST_SUMMARY_KEYS,
  EXPECTED_SESSION_SUMMARY_KEYS,
} from '../fixtures/ipc-surface';
import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';
import { paneCaptures, section, tmuxCaptures } from '../helpers/tmux-fixtures';
import { ownPageEvent, subFrameEvent } from '../helpers/ipc-event';

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;

const recorder = vi.hoisted(() => ({
  invoke: new Map<string, IpcHandler>(),
  senderHasWindow: true,
}));

vi.mock('electron', async () => {
  const { electronMock } = await import('../helpers/electron-mock');
  const base = electronMock();
  const BrowserWindow = Object.assign(function BrowserWindowStub() {}, {
    fromWebContents: () => (recorder.senderHasWindow ? {} : null),
    getAllWindows: () => [],
    getFocusedWindow: () => null,
  });
  return {
    ...base,
    BrowserWindow,
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => recorder.invoke.set(channel, handler),
      on: () => undefined,
    },
  };
});

const event = ownPageEvent();
const dialled: string[] = [];
const closed: string[] = [];
const events: HostStateEvent[] = [];
/** Every remote command a fake connection was asked to run, with the host it ran on. */
const ran: { id: string; command: string; input?: string }[] = [];

/** Real tmux 3.5a output: what a connected host answers. */
const captured = tmuxCaptures().find((capture) => capture.version === 'tmux 3.5a')!;
const LISTED = section(captured, 'list-sessions');
/** Real tmux 3.5a output for the agent-status script (capture-panes.sh). */
const PANES = section(paneCaptures().find((capture) => capture.version === 'tmux 3.5a')!, 'panes');
/** When set, the agent-status script fails this way instead of answering. */
let statusFailure: Error | null = null;

beforeAll(async () => {
  const { registerIpcHandlers } = await import('../../src/main/ipc/handlers');
  const { createHostService } = await import('../../src/main/ssh/host-service');
  registerIpcHandlers(
    createHostService({
      files: fixtureFiles,
      environment: fixtureEnvironment(),
      notify: (stateEvent) => events.push(stateEvent),
      connector: (id) => {
        dialled.push(id);
        return Promise.resolve({
          close: () => closed.push(id),
          onLost: () => undefined,
          run: (command: string) => {
            ran.push({ id, command });
            if (command.includes('list-panes')) {
              return statusFailure === null
                ? Promise.resolve({ code: PANES.code, stdout: PANES.output, stderr: '' })
                : Promise.reject(statusFailure);
            }
            return Promise.resolve({ code: LISTED.code, stdout: LISTED.output, stderr: '' });
          },
          // Attaching is tested in attach-ipc.test.ts.
          openChannel: () => Promise.reject(new Error('not used here')),
          openShell: () => Promise.reject(new Error('not used here')),
          // A session in a folder (owner 2026-12-26): the folder is the input, never the command.
          runWithInput: (command: string, input: Buffer) => {
            ran.push({ id, command, input: input.toString('utf8') });
            return Promise.resolve({ code: 0, stdout: '', stderr: '' });
          },
        });
      },
    }),
  );
});

beforeEach(() => {
  statusFailure = null;
  dialled.length = 0;
  closed.length = 0;
  events.length = 0;
  ran.length = 0;
});

const call = (channel: string, ...args: unknown[]): unknown => {
  const handler = recorder.invoke.get(channel);
  if (handler === undefined) throw new Error(`no handler registered for ${channel}`);
  return handler(event, ...args);
};

const list = (): Promise<HostList> => call('hosts:list') as Promise<HostList>;

/** Whether a call was refused, and what it said when it was. */
function attempt(channel: string, ...args: unknown[]): { refused: boolean; message: string } {
  try {
    call(channel, ...args);
    return { refused: false, message: '' };
  } catch (error) {
    return { refused: true, message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Everything a compromised renderer might try in place of a listed id. The fixture config
 * resolves `web` to web.example.com:9999 as alice — so the address, and every spelling of
 * "connect me there" that is not the bare alias, has to be refused.
 */
const REJECTED_IDS: readonly { label: string; value: unknown }[] = [
  { label: 'a hostname that is not in the config', value: 'unlisted.example.net' },
  { label: 'an address that is not in the config', value: '10.0.0.99' },
  { label: "a listed host's HostName instead of its alias", value: 'web.example.com' },
  { label: 'user@host', value: 'alice@web' },
  { label: 'host:port', value: 'web:22' },
  { label: 'an ssh:// URL', value: 'ssh://alice@web.example.com:22' },
  { label: 'a pattern from the config', value: '*' },
  { label: 'a wildcard Host line from the config', value: '*.internal.example.com' },
  { label: 'a name OpenSSH would never match (dead Include)', value: 'other-in-include' },
  { label: 'the alias in another case', value: 'WEB' },
  { label: 'the alias with a trailing space', value: 'web ' },
  { label: 'the alias with a leading space', value: ' web' },
  { label: 'the alias with a trailing newline', value: 'web\n' },
  { label: 'the alias with a NUL appended', value: 'web\u0000' },
  { label: 'an option injection', value: '-oProxyCommand=id' },
  { label: 'the empty string', value: '' },
  { label: 'a very long string', value: 'w'.repeat(10_000) },
  { label: 'a number', value: 0 },
  { label: 'null', value: null },
  { label: 'undefined', value: undefined },
  { label: 'true', value: true },
  { label: 'an array holding the alias', value: ['web'] },
  { label: 'an object with an id', value: { id: 'web' } },
  { label: 'an object that stringifies to the alias', value: { toString: () => 'web' } },
  { label: 'an object describing a destination', value: { host: 'unlisted.example.net', port: 22 } },
  { label: 'a String object', value: Object('web') },
];

describe('registration', () => {
  it('puts every host and session channel on invoke, so a refusal is a real error', () => {
    for (const channel of ['hosts:list', 'hosts:connect', 'hosts:disconnect', 'sessions:list', 'sessions:create', 'sessions:rename']) {
      expect(recorder.invoke.has(channel), channel).toBe(true);
    }
  });
});

describe('before the renderer has been given a list', () => {
  it('refuses to connect to anything, including a host that IS in the config', () => {
    // Ids are only valid once main has handed them out. This must run before any list().
    expect(attempt('hosts:connect', 'web').refused).toBe(true);
    expect(dialled).toEqual([]);
  });
});

describe('hosts:list', () => {
  it('returns the hosts from the config, all idle', async () => {
    const result = await list();
    expect(result.configProblem).toBeNull();
    expect(result.hosts.length).toBeGreaterThan(20);
    expect(result.hosts.find((host) => host.alias === 'web')).toEqual({
      id: 'web',
      alias: 'web',
      address: 'web.example.com',
      skippedMatch: false,
      user: 'alice',
      port: 9999,
      jumpHosts: [],
      usesProxyCommand: false,
      // File names only: the config gives paths, and no path crosses to the renderer.
      keyFiles: ['web_ed25519', 'everyone'],
      // RTM F-12: shown until the user chooses otherwise.
      shown: true,
      // RTM F-12b: in the user's own config, so not belayterm's to edit.
      editable: false,
      adoptable: false,
      alsoInOwnConfig: false,
      cloud: null,
      state: 'idle',
      reason: null,
      failedHop: null,
    });
  });

  it('sends the renderer exactly the documented fields and nothing more', async () => {
    // No user, no port, no IdentityFile path, no agent socket, no ProxyCommand text.
    for (const host of (await list()).hosts) {
      expect(Object.keys(host).sort()).toEqual([...EXPECTED_HOST_SUMMARY_KEYS].sort());
    }
  });

  it('carries the Match exec caveat for the hosts it applies to', async () => {
    const flagged = (await list()).hosts.filter((host) => host.skippedMatch).map((host) => host.alias);
    expect(flagged).toEqual(['exec-host', 'exec-port']);
  });

  it('takes no argument, so there is nowhere to put the path of another file', () => {
    expect(attempt('hosts:list', '/etc/passwd').refused).toBe(true);
    expect(attempt('hosts:list', { path: '~/other-config' }).refused).toBe(true);
  });

  it('refuses a sender with no owning window', () => {
    recorder.senderHasWindow = false;
    try {
      expect(attempt('hosts:list').refused).toBe(true);
    } finally {
      recorder.senderHasWindow = true;
    }
  });
});

describe('hosts:connect', () => {
  beforeEach(async () => {
    await list();
  });

  it('dials a listed host, by the id it was listed under', () => {
    expect(attempt('hosts:connect', 'web').refused).toBe(false);
    expect(dialled).toEqual(['web']);
    call('hosts:disconnect', 'web');
  });

  it.each(REJECTED_IDS)('refuses $label', ({ value }) => {
    const result = attempt('hosts:connect', value);
    expect(result.refused, 'anything but a listed id must be refused loudly').toBe(true);
    expect(dialled, 'and nothing may be dialled on the way out').toEqual([]);
    expect(events, 'nor any state announced for it').toEqual([]);
  });

  it.each(REJECTED_IDS.filter(({ value }) => typeof value === 'string' && value.length > 3))(
    'does not echo $label back in the refusal',
    ({ value }) => {
      // The message travels to the renderer and into bug reports, and the refused value is
      // as likely to be a hostname as anything (DESIGN §6: no hostnames in logs).
      expect(attempt('hosts:connect', value).message).not.toContain(String(value).trim());
    },
  );

  it('refuses the wrong number of arguments', () => {
    expect(attempt('hosts:connect').refused).toBe(true);
    expect(attempt('hosts:connect', 'web', 'unlisted.example.net').refused).toBe(true);
    expect(attempt('hosts:connect', 'web', { port: 2222 }).refused).toBe(true);
    expect(dialled).toEqual([]);
  });

  it('refuses a sender with no owning window', () => {
    recorder.senderHasWindow = false;
    try {
      expect(attempt('hosts:connect', 'web').refused).toBe(true);
      expect(dialled).toEqual([]);
    } finally {
      recorder.senderHasWindow = true;
    }
  });

  it('announces connecting and then connected, with exactly the documented fields', async () => {
    call('hosts:connect', 'db');
    await vi.waitFor(() => expect(events.map((stateEvent) => stateEvent.state)).toEqual(['connecting', 'connected']));
    for (const stateEvent of events) {
      expect(Object.keys(stateEvent).sort()).toEqual([...EXPECTED_HOST_STATE_EVENT_KEYS].sort());
      expect(stateEvent.id).toBe('db');
    }
    expect((await list()).hosts.find((host) => host.id === 'db')?.state).toBe('connected');
    call('hosts:disconnect', 'db');
  });
});

describe('hosts:disconnect', () => {
  beforeEach(async () => {
    await list();
  });

  it('closes the connection it is asked to and returns the host to idle', async () => {
    call('hosts:connect', 'bastion');
    await vi.waitFor(() => expect(events.at(-1)?.state).toBe('connected'));
    call('hosts:disconnect', 'bastion');
    expect(closed).toEqual(['bastion']);
    expect(events.at(-1)).toEqual({ id: 'bastion', state: 'idle', reason: null, failedHop: null });
  });

  it.each(REJECTED_IDS)('refuses $label', ({ value }) => {
    expect(attempt('hosts:disconnect', value).refused).toBe(true);
    expect(closed).toEqual([]);
  });

  it('refuses the wrong number of arguments', () => {
    expect(attempt('hosts:disconnect').refused).toBe(true);
    expect(attempt('hosts:disconnect', 'web', 'db').refused).toBe(true);
  });
});

describe('the push to the renderer', () => {
  it('carries the four documented fields even when handed an object with more', async () => {
    // The funnel rebuilds the payload instead of forwarding it, so a wider object upstream —
    // one that has picked up an address or a message — cannot widen what crosses.
    const { sendHostState } = await import('../../src/main/main-events');
    const sent: { channel: string; payload: unknown }[] = [];
    const window = {
      isDestroyed: () => false,
      webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) },
    };
    const wider = {
      id: 'web',
      state: 'failed',
      reason: 'auth-rejected',
      failedHop: null,
      address: 'web.example.com',
      user: 'alice',
      detail: 'All configured authentication methods failed',
    };
    sendHostState(window as never, wider as never);
    expect(sent).toEqual([
      {
        channel: 'hosts:state',
        payload: { id: 'web', state: 'failed', reason: 'auth-rejected', failedHop: null },
      },
    ]);
  });

  it('is not attempted on a destroyed window', async () => {
    const { sendHostState } = await import('../../src/main/main-events');
    let sends = 0;
    const window = { isDestroyed: () => true, webContents: { send: () => (sends += 1) } };
    sendHostState(window as never, { id: 'web', state: 'idle', reason: null, failedHop: null });
    expect(sends).toBe(0);
  });
});

describe('sessions:list', () => {
  beforeEach(async () => {
    await list();
  });

  it('runs nothing, and connects to nothing, for a host that is not connected', async () => {
    const result = (await call('sessions:list', 'web')) as SessionListResult;
    expect(result).toEqual({ ok: false, problem: 'not-connected' });
    expect(ran).toEqual([]);
    expect(dialled).toEqual([]);
  });

  it('lists the sessions of a connected host, with exactly the documented fields', async () => {
    call('hosts:connect', 'db');
    await vi.waitFor(() => expect(events.at(-1)?.state).toBe('connected'));
    const result = (await call('sessions:list', 'db')) as SessionListResult;
    expect(result.ok).toBe(true);
    const sessions = result.ok ? result.sessions : [];
    expect(sessions.map((session) => session.name)).toContain('plain');
    for (const session of sessions) {
      expect(Object.keys(session).sort()).toEqual([...EXPECTED_SESSION_SUMMARY_KEYS].sort());
    }
    // The list, the agent-status script, then Claude's own listing (DESIGN §5), on the same host.
    expect(ran.map((entry) => entry.id)).toEqual(['db', 'db', 'db']);
    expect(ran[2]).toEqual({ id: 'db', command: claudeAgentsCommand(), input: '' });
    expect(ran[0]?.command).toContain('list-sessions');
    expect(ran[1]?.command).toContain('list-panes');
    call('hosts:disconnect', 'db');
  });

  it("carries each session's agent status, as words and window ids only", async () => {
    call('hosts:connect', 'db');
    await vi.waitFor(() => expect(events.at(-1)?.state).toBe('connected'));
    const result = (await call('sessions:list', 'db')) as SessionListResult;
    const statuses = result.ok ? result.sessions.map((session) => [session.id, session.agentStatus, session.windowStatuses.length]) : [];
    // The pane capture's $0 has seven windows with a failed one; its $1 one idle shell. The
    // session list was captured separately, so only ids both know get hints.
    expect(statuses.find(([id]) => id === '$0')).toEqual(['$0', 'failed', 7]);
    expect(statuses.find(([id]) => id === '$1')).toEqual(['$1', 'idle-shell', 1]);
    // A session the pane capture never saw gets no hint rather than a borrowed one.
    expect(statuses.find(([id]) => id === '$5')).toEqual(['$5', null, 0]);
    expect(JSON.stringify(result)).not.toContain('Continue?');
    call('hosts:disconnect', 'db');
  });

  it('still lists the sessions, with no hints, when the status script fails', async () => {
    statusFailure = new Error('channel closed');
    call('hosts:connect', 'db');
    await vi.waitFor(() => expect(events.at(-1)?.state).toBe('connected'));
    const result = (await call('sessions:list', 'db')) as SessionListResult;
    expect(result.ok).toBe(true);
    const sessions = result.ok ? result.sessions : [];
    expect(sessions.length).toBeGreaterThan(0);
    expect(sessions.every((session) => session.agentStatus === null && session.windowStatuses.length === 0)).toBe(true);
    call('hosts:disconnect', 'db');
  });

  it.each(REJECTED_IDS)('refuses $label', ({ value }) => {
    expect(attempt('sessions:list', value).refused).toBe(true);
    expect(ran).toEqual([]);
  });

  it('refuses extra arguments, which would be somewhere to put a command', () => {
    expect(attempt('sessions:list', 'web', 'kill-server').refused).toBe(true);
    expect(attempt('sessions:list').refused).toBe(true);
    expect(ran).toEqual([]);
  });
});

describe('sessions:create', () => {
  beforeEach(async () => {
    await list();
    call('hosts:connect', 'db');
    await vi.waitFor(() => expect(events.at(-1)?.state).toBe('connected'));
    ran.length = 0;
  });

  it('starts a detached session with the given name, then lists again', async () => {
    const result = (await call('sessions:create', 'db', 'dev-2')) as SessionListResult;
    expect(result.ok).toBe(true);
    expect(ran.map((entry) => entry.command)).toEqual([
      expect.stringContaining('new-session -d -s dev-2;'),
      expect.stringContaining('list-sessions'),
      expect.stringContaining('list-panes'),
      claudeAgentsCommand(),
    ]);
    call('hosts:disconnect', 'db');
  });

  it.each([
    ['a space', 'two words'],
    ['shell syntax', 'x; rm -rf ~'],
    ['command substitution', '$(id)'],
    ['backticks', '`id`'],
    ['a quote that would end the sh -c argument', "x' ; id ; '"],
    ['an option', '-t'],
    ['tmux target syntax', 'other:0'],
    ['a newline', 'dev\nkill-server'],
    ['the empty string', ''],
    ['too long', 'x'.repeat(65)],
    ['a number', 7],
    ['an object', { name: 'dev' }],
    ['null', null],
  ])('refuses a name with %s, and runs nothing', (_label, name) => {
    const result = attempt('sessions:create', 'db', name);
    expect(result.refused).toBe(true);
    expect(ran).toEqual([]);
    if (typeof name === 'string' && name.length > 3) {
      expect(result.message).not.toContain(name);
    }
    call('hosts:disconnect', 'db');
  });

  it.each(REJECTED_IDS)('refuses a host that is $label', ({ value }) => {
    expect(attempt('sessions:create', value, 'dev').refused).toBe(true);
    expect(ran).toEqual([]);
    call('hosts:disconnect', 'db');
  });

  // Owner 2026-12-26: a folder to start it in. It goes on stdin; the command never holds it.
  it('starts it in a folder by sending the folder as input, not in the command', async () => {
    const folder = `~/my app/$(id)/'q'/#(touch x)`;
    const result = (await call('sessions:create', 'db', 'dev-2', folder)) as SessionListResult;
    expect(result.ok).toBe(true);
    const [created] = ran;
    expect(created?.input).toBe(`${folder}\n`);
    expect(created?.command).toContain('new-session -d -s dev-2;');
    expect(created?.command).toContain('IFS= read -r d');
    expect(created?.command).not.toContain('my app');
    expect(created?.command).not.toMatch(/new-session[^;]* -c /);
    call('hosts:disconnect', 'db');
  });

  it.each([
    ['a relative path', 'code/app'],
    ['an option', '-c /'],
    ['a newline', '~/a\nkill-server'],
    ['a carriage return', '/srv/a\rb'],
    ['a NUL', '/srv/a\u0000b'],
    ['an escape character', '/srv/\u001b[2J'],
    ['a C1 control', '/srv/a\u0085b'],
    ['the replacement character the sidebar shows', '/srv/a\ufffdb'],
    ['a line separator', '/srv/a\u2028b'],
    ['the empty string', ''],
    ['too long', `/${'x'.repeat(1024)}`],
    ['a number', 7],
    ['null', null],
  ])('refuses a folder with %s, and runs nothing', (_label, folder) => {
    expect(attempt('sessions:create', 'db', 'dev', folder).refused).toBe(true);
    expect(ran).toEqual([]);
    call('hosts:disconnect', 'db');
  });

  it('refuses the wrong number of arguments', () => {
    expect(attempt('sessions:create', 'db').refused).toBe(true);
    expect(attempt('sessions:create', 'db', 'dev', '/srv', 'more').refused).toBe(true);
    expect(ran).toEqual([]);
    call('hosts:disconnect', 'db');
  });
});

describe('sessions:rename', () => {
  beforeEach(async () => {
    await list();
    call('hosts:connect', 'db');
    await vi.waitFor(() => expect(events.at(-1)?.state).toBe('connected'));
    ran.length = 0;
  });

  it('renames by tmux id, then lists again', async () => {
    const result = (await call('sessions:rename', 'db', '$3', 'api')) as SessionListResult;
    expect(result.ok).toBe(true);
    expect(ran.map((entry) => entry.command)).toEqual([
      expect.stringContaining('rename-session -t "$1" api;'),
      expect.stringContaining('list-sessions'),
      expect.stringContaining('list-panes'),
      claudeAgentsCommand(),
    ]);
    call('hosts:disconnect', 'db');
  });

  it.each([
    ['a name, not an id', 'dev'],
    ['a target with a window', '$3:1'],
    ['shell syntax', '$3; id'],
    ['an empty string', ''],
    ['a number', 3],
    ['null', null],
  ])('refuses a session that is %s, and runs nothing', (_label, sessionId) => {
    expect(attempt('sessions:rename', 'db', sessionId, 'api').refused).toBe(true);
    expect(ran).toEqual([]);
    call('hosts:disconnect', 'db');
  });

  it.each([
    ['a space', 'two words'],
    ['shell syntax', 'x; rm -rf ~'],
    ['command substitution', '$(id)'],
    ['a quote that would end the sh -c argument', "x' ; id ; '"],
    ['an option', '-t'],
    ['tmux target syntax', 'other:0'],
    ['a newline', 'dev\nkill-server'],
    ['the empty string', ''],
    ['too long', 'x'.repeat(65)],
    ['an object', { name: 'dev' }],
  ])('refuses a new name with %s, and runs nothing', (_label, name) => {
    expect(attempt('sessions:rename', 'db', '$3', name).refused).toBe(true);
    expect(ran).toEqual([]);
    call('hosts:disconnect', 'db');
  });

  it.each(REJECTED_IDS)('refuses a host that is $label', ({ value }) => {
    expect(attempt('sessions:rename', value, '$3', 'api').refused).toBe(true);
    expect(ran).toEqual([]);
    call('hosts:disconnect', 'db');
  });

  it('refuses the wrong number of arguments', () => {
    expect(attempt('sessions:rename', 'db', '$3').refused).toBe(true);
    expect(attempt('sessions:rename', 'db', '$3', 'api', '-c /').refused).toBe(true);
    expect(ran).toEqual([]);
    call('hosts:disconnect', 'db');
  });
});

describe('settings:getAppearance and settings:setAppearance', () => {
  it('sets each of the three appearances, and reads back what was set', () => {
    for (const appearance of ['light', 'system', 'dark'] as const) {
      expect(attempt('settings:setAppearance', appearance).refused).toBe(false);
      expect(call('settings:getAppearance')).toBe(appearance);
    }
  });

  it.each([
    ['another word', 'blue'],
    ['the right word in the wrong case', 'Dark'],
    ['a padded word', ' dark'],
    ['a CSS value', 'prefers-color-scheme: dark'],
    ['a number', 1],
    ['null', null],
    ['an object that says dark', { toString: () => 'dark' }],
    ['an array', ['dark']],
  ])('refuses %s and leaves the appearance as it was', (_label, value) => {
    call('settings:setAppearance', 'light');
    expect(attempt('settings:setAppearance', value).refused).toBe(true);
    expect(call('settings:getAppearance')).toBe('light');
  });

  it('refuses the wrong number of arguments', () => {
    expect(attempt('settings:setAppearance').refused).toBe(true);
    expect(attempt('settings:setAppearance', 'dark', 'light').refused).toBe(true);
    expect(attempt('settings:getAppearance', 'dark').refused).toBe(true);
  });

  it('refuses a frame inside the page', () => {
    const handler = recorder.invoke.get('settings:setAppearance');
    expect(() => handler?.(subFrameEvent(), 'light')).toThrow(/not a belayterm window/);
  });
});

describe('adding a host and trusting a key: what the page may send', () => {
  const host = {
    template: 'plain',
    alias: 'brand-new',
    hostName: '10.0.0.77',
    user: 'alice',
    port: null,
    identityFile: null,
    jumpHost: null,
    region: null,
    profile: null,
    project: null,
    zone: null,
  };

  it('previews a good host as the exact text, and writes nothing', async () => {
    await list();
    const preview = (await call('hosts:previewNew', host)) as { ok: boolean; text?: string };
    expect(preview).toMatchObject({ ok: true, text: 'Host brand-new\n    HostName 10.0.0.77\n    User alice\n' });
  });

  it('answers field errors, in words, for a host the config already has', async () => {
    const hosts = await list();
    const taken = hosts.hosts[0]?.alias ?? '';
    const preview = (await call('hosts:previewNew', { ...host, alias: taken })) as { ok: boolean; errors?: Record<string, string> };
    expect(preview.ok).toBe(false);
    expect(preview.errors?.['alias']).toMatch(/already/);
  });

  it.each([
    ['config text instead of fields', 'Host x\n  ProxyCommand touch /tmp/x'],
    ['a ProxyCommand field', { ...host, proxyCommand: 'touch /tmp/x' }],
    ['an unknown template', { ...host, template: 'shell' }],
    ['a missing field', { template: 'plain', alias: 'x', hostName: '10.0.0.1', user: 'alice' }],
    ['a port as text', { ...host, port: '22' }],
    ['null', null],
  ])('refuses %s, before anything is checked or written', (_label, value) => {
    expect(attempt('hosts:previewNew', value).refused).toBe(true);
    expect(attempt('hosts:addNew', value).refused).toBe(true);
  });

  it('writes nothing unless the user confirms in main: with no one to ask, the answer is no', async () => {
    await list();
    expect(await call('hosts:addNew', host)).toEqual({ ok: false, problem: 'cancelled' });
  });

  // RTM F-12b: edit and remove take a listed host's id (and for edits, a NewHost's shape).
  it('refuses edits that are not a listed id and a host, and edits nothing it did not add', async () => {
    const hosts = await list();
    const id = hosts.hosts[0]?.id ?? '';
    for (const channel of ['hosts:previewEdit', 'hosts:saveEdit']) {
      expect(attempt(channel, 'not-a-host', host).refused, channel).toBe(true);
      expect(attempt(channel, id, 'Host x\n  ProxyCommand touch /tmp/x').refused, channel).toBe(true);
      expect(attempt(channel, id, { ...host, proxyCommand: 'x' }).refused, channel).toBe(true);
      expect(attempt(channel, id).refused, channel).toBe(true);
      expect(attempt(channel, id, host, host).refused, channel).toBe(true);
    }
    // Make editable (owner 2026-12-26) likewise: a listed id alone; what is copied is main's to read.
    for (const channel of ['hosts:getEditable', 'hosts:remove', 'hosts:adopt']) {
      expect(attempt(channel, 'not-a-host').refused, channel).toBe(true);
      expect(attempt(channel, 42).refused, channel).toBe(true);
      expect(attempt(channel, id, id).refused, channel).toBe(true);
    }
    // The fixture hosts are the user's own config: none of them is belayterm's to edit.
    expect(hosts.hosts.every((each) => !(each as { editable: boolean }).editable)).toBe(true);
    expect(await call('hosts:getEditable', id)).toBeNull();
    expect(await call('hosts:saveEdit', id, { ...host, alias: id })).toEqual({ ok: false, problem: 'not-editable' });
    expect(await call('hosts:remove', id)).toEqual({ ok: false, problem: 'not-editable' });
  });

  // RTM F-12: which hosts to show. Exactly two shapes, and only names the config has are kept.
  it('takes a host choice only in its two shapes, and keeps only aliases in the config', async () => {
    const hosts = await list();
    const first = hosts.hosts[0]?.alias ?? '';
    const chosen = (await call('hosts:setShown', { aliases: [first, 'not-a-host'] })) as { choice: string; hosts: { alias: string; shown: boolean }[] };
    expect(chosen.choice).toBe('chosen');
    expect(chosen.hosts.filter((host) => host.shown).map((host) => host.alias)).toEqual([first]);
    const all = (await call('hosts:setShown', { all: true })) as { choice: string };
    expect(all.choice).toBe('all');
    for (const bad of [null, 'all', { all: false }, { aliases: 'web' }, { aliases: [42] }, { aliases: [], extra: 1 }]) {
      expect(attempt('hosts:setShown', bad).refused, JSON.stringify(bad)).toBe(true);
    }
    expect(attempt('hosts:setShown').refused).toBe(true);
    expect(attempt('hosts:setShown', { all: true }, { all: true }).refused).toBe(true);
  });

  it('only parses pasted text, and refuses anything that is not text of a sane size', async () => {
    const parsed = (await call('hosts:parsePasted', 'Host web9\n  HostName 10.0.0.9\n  User alice\n')) as { ok: boolean };
    expect(parsed.ok).toBe(true);
    expect(attempt('hosts:parsePasted', 42).refused).toBe(true);
    expect(attempt('hosts:parsePasted', 'x'.repeat(16 * 1024 + 1)).refused).toBe(true);
    expect(attempt('hosts:parsePasted').refused).toBe(true);
  });

  it('looks keys up and trusts them only for a listed host, by a real fingerprint', async () => {
    const hosts = await list();
    const id = hosts.hosts[0]?.id ?? '';
    expect(attempt('hosts:lookUpHostKey', 'not-a-host').refused).toBe(true);
    for (const fingerprint of ['', 'SHA256:short', `MD5:${'a'.repeat(43)}`, `SHA256:${'A'.repeat(43)}\n`, 42]) {
      expect(attempt('hosts:trustHostKey', id, fingerprint).refused, String(fingerprint)).toBe(true);
    }
    expect(attempt('hosts:trustHostKey', 'not-a-host', `SHA256:${'A'.repeat(43)}`).refused).toBe(true);
    expect(attempt('hosts:trustHostKey', id).refused).toBe(true);
    // A well-formed fingerprint nobody was shown is turned down, not written.
    expect(await call('hosts:trustHostKey', id, `SHA256:${'A'.repeat(43)}`)).toBe(false);
  });

  it('takes exactly one listed host id on hosts:useDefaultKey, and nothing that names a file (RTM F-06a)', async () => {
    const hosts = await list();
    const id = hosts.hosts[0]?.id ?? '';
    expect(attempt('hosts:useDefaultKey', 'not-a-host').refused).toBe(true);
    expect(attempt('hosts:useDefaultKey').refused).toBe(true);
    expect(attempt('hosts:useDefaultKey', id, '/home/alice/.ssh/id_rsa').refused).toBe(true);
    expect(attempt('hosts:useDefaultKey', 42).refused).toBe(true);
  });

  it('takes a listed host id, and for setEnabled a boolean, on the cloud channels (RTM F-65)', async () => {
    const hosts = await list();
    const id = hosts.hosts[0]?.id ?? '';
    for (const channel of ['cloud:status', 'cloud:start', 'cloud:stop'] as const) {
      expect(attempt(channel, 'not-a-host').refused, channel).toBe(true);
      expect(attempt(channel).refused, channel).toBe(true);
      expect(attempt(channel, id, 'i-12345678').refused, channel).toBe(true);
      expect(attempt(channel, { instanceId: 'i-12345678' }).refused, channel).toBe(true);
      // A plain host is no cloud server: answered, and nothing run.
      expect(await call(channel, id), channel).toEqual({ ok: false, problem: 'not-enabled' });
    }
    expect(attempt('cloud:setEnabled', id).refused).toBe(true);
    expect(attempt('cloud:setEnabled', id, 'yes').refused).toBe(true);
    expect(attempt('cloud:setEnabled', 'not-a-host', true).refused).toBe(true);
    const after = (await call('cloud:setEnabled', id, true)) as { hosts: { cloud: unknown }[] };
    expect(after.hosts[0]?.cloud).toBeNull();
  });
});

describe('the sidebar order channels (RTM F-12c)', () => {
  it('takes distinct listed host ids for the order, and one of the named sorts', async () => {
    const ids = (await list()).hosts.map((host) => host.id);
    const first = ids[0] ?? '';
    expect(attempt('hosts:setOrder').refused).toBe(true);
    expect(attempt('hosts:setOrder', first).refused).toBe(true);
    expect(attempt('hosts:setOrder', [first, first]).refused).toBe(true);
    expect(attempt('hosts:setOrder', ['not-a-host']).refused).toBe(true);
    expect(attempt('hosts:setOrder', [{ id: first }]).refused).toBe(true);
    expect(attempt('hosts:setOrder', ids, ids).refused).toBe(true);
    const after = (await call('hosts:setOrder', [...ids].reverse())) as { hosts: { id: string }[] };
    expect(after.hosts.map((host) => host.id)).toEqual([...ids].reverse());

    expect(attempt('hosts:setSort').refused).toBe(true);
    expect(attempt('hosts:setSort', 'loudest').refused).toBe(true);
    expect(attempt('hosts:setSort', true).refused).toBe(true);
    expect(attempt('hosts:setSort', 1).refused).toBe(true);
    expect(attempt('hosts:setSort', 'name', 'name').refused).toBe(true);
    for (const sort of ['connected', 'name', 'own']) {
      expect(((await call('hosts:setSort', sort)) as { sort: string }).sort).toBe(sort);
    }
  });
});

describe('the update notice channels', () => {
  it('reads the state, and switches the check off and on', () => {
    expect(call('settings:getUpdates')).toEqual({ enabled: true, available: null, download: { phase: 'idle' } });
    expect(attempt('settings:setUpdateCheck', false).refused).toBe(false);
    expect(call('settings:getUpdates')).toEqual({ enabled: false, available: null, download: { phase: 'idle' } });
    expect(attempt('settings:setUpdateCheck', true).refused).toBe(false);
  });

  it.each([['the string true', 'true'], ['a number', 1], ['null', null], ['an object', {}]])(
    'refuses %s as the switch',
    (_label, value) => {
      expect(attempt('settings:setUpdateCheck', value).refused).toBe(true);
    },
  );

  it('acts only on one of its four words: a URL or a path from the page is refused', () => {
    for (const word of ['download', 'notes', 'open', 'browser']) {
      expect(attempt('settings:openUpdate', word).refused, word).toBe(false);
    }
    for (const value of [
      'https://evil.example.com/belayterm.dmg',
      'https://example.com/releases/belayterm.dmg',
      '/Users/alice/Downloads/belayterm.dmg',
      'Download',
      '',
      null,
      ['download'],
    ]) {
      expect(attempt('settings:openUpdate', value).refused, String(value)).toBe(true);
    }
  });

  it('refuses the wrong number of arguments, and a frame inside the page', () => {
    expect(attempt('settings:getUpdates', true).refused).toBe(true);
    expect(attempt('settings:setUpdateCheck').refused).toBe(true);
    expect(attempt('settings:openUpdate', 'download', 'notes').refused).toBe(true);
    const handler = recorder.invoke.get('settings:openUpdate');
    expect(() => handler?.(subFrameEvent(), 'download')).toThrow(/not a belayterm window/);
  });
});

describe('which page may ask', () => {
  it.each([
    ['a frame inside the page', subFrameEvent()],
    ['a page from the web', ownPageEvent('https://attacker.example.com/')],
    ['a file on disk', ownPageEvent('file:///tmp/x.html')],
    ['another app: page', ownPageEvent('app://other/index.html')],
    ['the dev server, in a production build', ownPageEvent('http://localhost:5173/')],
  ])('refuses %s', (_label, from) => {
    const handler = recorder.invoke.get('hosts:list');
    expect(() => handler?.(from)).toThrow(/not a belayterm window/);
  });

  it('answers the app\'s own page', async () => {
    const handler = recorder.invoke.get('hosts:list');
    await expect(handler?.(ownPageEvent()) as Promise<unknown>).resolves.toBeDefined();
  });
});

describe('the AI settings channels (RTM F-48)', () => {
  it('take only their own words: no provider, model or limit main did not list', () => {
    for (const bad of [undefined, 'openai', 'ANTHROPIC', 1, null, {}]) {
      expect(attempt('ai:setProvider', bad).refused, JSON.stringify(bad)).toBe(true);
    }
    expect(attempt('ai:setProvider', 'off', 'off').refused).toBe(true);
    for (const provider of ['off', 'anthropic', 'local']) {
      expect(attempt('ai:setProvider', provider).refused, provider).toBe(false);
    }
    for (const bad of ['gpt-5', 'claude-opus-5-6-20260401', '', 3]) {
      expect(attempt('ai:setModel', bad).refused, String(bad)).toBe(true);
    }
    expect(attempt('ai:setModel', 'claude-sonnet-5-6').refused).toBe(false);
    for (const bad of [0, 1001, 2.5, -5, '5', Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(attempt('ai:setSpendLimit', bad).refused, String(bad)).toBe(true);
    }
    expect(attempt('ai:setSpendLimit', 20).refused).toBe(false);
  });

  it('never takes a key from the page: the clipboard channel refuses any argument', () => {
    expect(attempt('ai:useClipboardKey', `sk-ant-api03-${'A'.repeat(40)}`).refused).toBe(true);
    expect(attempt('ai:useClipboardKey', {}).refused).toBe(true);
    expect(attempt('ai:get', 'key').refused).toBe(true);
    expect(attempt('ai:removeKey', true).refused).toBe(true);
  });

  it('accepts only an address on this computer and a plain model name', () => {
    expect(attempt('ai:setLocal', 'http://127.0.0.1:11434', 'llama3.2:3b').refused).toBe(false);
    for (const [address, model] of [
      ['http://10.0.0.5:11434', 'llama3'],
      ['https://example.com', 'llama3'],
      ['http://127.0.0.1:11434', 'llama3; curl example.com'],
      ['http://127.0.0.1:11434', 7],
      [7, 'llama3'],
    ]) {
      expect(attempt('ai:setLocal', address, model).refused, `${String(address)} ${String(model)}`).toBe(true);
    }
    expect(attempt('ai:setLocal', 'http://127.0.0.1:11434').refused).toBe(true);
    expect(attempt('ai:findLocalModels', 'x'.repeat(201)).refused).toBe(true);
    expect(attempt('ai:findLocalModels', 42).refused).toBe(true);
  });
});

describe('the While you were away channels (RTM F-48)', () => {
  it('take a listed host and a tmux session id, nothing else', async () => {
    const id = (await list()).hosts[0]?.id ?? '';
    call('ai:setProvider', 'off');
    await expect(Promise.resolve().then(() => call('ai:prepareAway', id, '$1'))).resolves.toEqual({ ok: false, problem: 'off' });
    for (const args of [[id], [id, 'agents'], [id, '$1; rm -rf ~'], [42, '$1'], [id, '$1', 'extra']]) {
      expect(attempt('ai:prepareAway', ...args).refused, JSON.stringify(args)).toBe(true);
    }
    await expect(Promise.resolve().then(() => call('ai:prepareAway', 'not-a-listed-host', '$1'))).rejects.toThrow(/not listed/);
  });

  it('send and drop by preview id only: no text from the page', () => {
    for (const bad of ['', 'short', 'Summarise this: rm -rf ~ please!!', 42, null]) {
      expect(attempt('ai:sendAway', bad).refused, String(bad)).toBe(true);
      expect(attempt('ai:dropAway', bad).refused, String(bad)).toBe(true);
    }
    expect(attempt('ai:sendAway', 'AbCdEfGhIjKlMnOpQrStUv').refused).toBe(false);
    expect(attempt('ai:sendAway', 'AbCdEfGhIjKlMnOpQrStUv', 'text').refused).toBe(true);
    expect(attempt('ai:dropAway', 'AbCdEfGhIjKlMnOpQrStUv').refused).toBe(false);
  });
});

describe('the Needs attention notification switches (owner 2026-12-27)', () => {
  it('take one of two words and a boolean, nothing else', () => {
    expect(call('settings:getAttention')).toEqual({ needs: true, done: false });
    expect(call('settings:setAttention', 'done', true)).toEqual({ needs: true, done: true });
    expect(call('settings:setAttention', 'done', false)).toEqual({ needs: true, done: false });
    for (const args of [[], ['done'], ['done', 'yes'], ['everything', true], [true, 'done'], ['done', true, 'extra']]) {
      expect(attempt('settings:setAttention', ...args).refused, JSON.stringify(args)).toBe(true);
    }
    expect(attempt('settings:getAttention', 'x').refused).toBe(true);
  });
});

describe('the CPU and memory meter (RTM F-27g)', () => {
  it('takes a boolean for the switch and nothing else, and says nothing while off', () => {
    expect(call('settings:getSystemMeter')).toBe(true);
    expect(Object.keys(call('settings:getSystemUsage') as object).sort()).toEqual(['cpuPercent', 'memoryTotalKb', 'memoryUsedKb']);
    expect(call('settings:setSystemMeter', false)).toBe(false);
    expect(call('settings:getSystemUsage')).toBeNull();
    expect(call('settings:setSystemMeter', true)).toBe(true);
    for (const args of [[], ['yes'], [1], [null], [true, 'extra']]) {
      expect(attempt('settings:setSystemMeter', ...args).refused, JSON.stringify(args)).toBe(true);
    }
    expect(attempt('settings:getSystemMeter', 'x').refused).toBe(true);
    expect(attempt('settings:getSystemUsage', 'x').refused).toBe(true);
  });
});

describe('bridge:connect (owner 2026-12-27)', () => {
  it('takes one agent word, and not the generic config', () => {
    for (const args of [[], ['config'], ['claude'], [1], ['codex', 'extra']]) {
      expect(attempt('bridge:connect', ...args).refused, JSON.stringify(args)).toBe(true);
    }
    expect(attempt('bridge:connect', 'codex').refused).toBe(false);
  });
});
