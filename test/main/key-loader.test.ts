/**
 * The macOS key loader (src/main/ssh/key-loader.ts): what it runs, with what, and when.
 *
 * `ssh-add` is replaced by a recorder here; the integration suite runs the transport against
 * a real agent. What matters most is visible in these calls: belayterm only ever hands
 * `ssh-add` a path the config named, never a passphrase, and a dialog is shown only for a key
 * that is still missing after the Keychain was tried.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { utils } from 'ssh2';
import { describe, expect, it } from 'vitest';

import {
  isLoadablePath,
  KEYCHAIN_TIMEOUT_MS,
  macKeyLoader,
  PROMPT_TIMEOUT_MS,
  PUBLIC_KEY_TIMEOUT_MS,
  SSH_ADD,
  SSH_KEYGEN,
  type RunForOutput,
  type RunProgram,
} from '../../src/main/ssh/key-loader';

interface Call {
  file: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
}

const ASKPASS = '/Applications/belayterm.app/Contents/Resources/askpass-macos';
const SOCKET = '/tmp/agent.sock';
const KEY = '/Users/alice/.ssh/id_work';
const OTHER = '/Users/alice/.ssh/id_other';

/** An agent that starts holding `held`, and gains what the keychain or a prompt adds. */
function setup(options: { keychainHas?: string[]; promptAdds?: boolean; held?: string[] } = {}) {
  const held = new Set(options.held ?? []);
  const calls: Call[] = [];
  const run: RunProgram = (file, args, env, timeoutMs) => {
    calls.push({ file, args, env, timeoutMs });
    if (args[0] === '--apple-load-keychain') {
      for (const key of options.keychainHas ?? []) held.add(key);
    } else if (options.promptAdds !== false) {
      held.add(args[args.length - 1] ?? '');
    }
    return Promise.resolve(0);
  };
  const loader = macKeyLoader({ askpass: ASKPASS, homeDir: '/Users/alice', run });
  const stillMissing = (files: readonly string[]): Promise<string[]> => Promise.resolve(files.filter((file) => !held.has(file)));
  return { loader, calls, stillMissing, held };
}

const live = (): AbortSignal => new AbortController().signal;

describe('loading the keys a host needs into the agent (macOS)', () => {
  it('does nothing when the agent already holds them', async () => {
    const { loader, calls, stillMissing } = setup({ held: [KEY] });
    await loader.load([KEY], SOCKET, stillMissing, live());
    expect(calls).toEqual([]);
  });

  it('tries the Keychain first, and prompts for nothing it found there', async () => {
    const { loader, calls, stillMissing } = setup({ keychainHas: [KEY] });
    await loader.load([KEY], SOCKET, stillMissing, live());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ file: SSH_ADD, args: ['--apple-load-keychain'], timeoutMs: KEYCHAIN_TIMEOUT_MS });
  });

  it('then asks ssh-add for each key still missing, with the native dialog and nothing else', async () => {
    const { loader, calls, stillMissing } = setup({ keychainHas: [OTHER] });
    await loader.load([KEY, OTHER], SOCKET, stillMissing, live());
    expect(calls.map((call) => call.args)).toEqual([['--apple-load-keychain'], ['--', KEY]]);
    const prompt = calls[1];
    expect(prompt?.file).toBe('/usr/bin/ssh-add');
    expect(prompt?.timeoutMs).toBe(PROMPT_TIMEOUT_MS);
    // Exactly these variables: none of belayterm's own environment rides along.
    expect(prompt?.env).toEqual({
      SSH_AUTH_SOCK: SOCKET,
      HOME: '/Users/alice',
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      SSH_ASKPASS: ASKPASS,
      SSH_ASKPASS_REQUIRE: 'force',
    });
  });

  it('never puts a passphrase, or anything but the config\'s path, on the command line', async () => {
    const { loader, calls, stillMissing } = setup();
    await loader.load([KEY], SOCKET, stillMissing, live());
    for (const call of calls) {
      expect(call.args.every((arg) => arg === '--apple-load-keychain' || arg === '--' || arg === KEY)).toBe(true);
    }
  });

  it('shows one dialog for a key two hosts share, when both connect at once', async () => {
    const { loader, calls, stillMissing } = setup();
    await Promise.all([
      loader.load([KEY], SOCKET, stillMissing, live()),
      loader.load([KEY], SOCKET, stillMissing, live()),
    ]);
    expect(calls.filter((call) => call.args[0] === '--')).toHaveLength(1);
  });

  it('refuses a path ssh-add could read as an option, or one that is not absolute', async () => {
    const { loader, calls, stillMissing } = setup();
    await loader.load(['-D', 'id_rsa', '~/.ssh/id_rsa', `${KEY}\0x`], SOCKET, stillMissing, live());
    expect(calls).toEqual([]);
    expect(isLoadablePath(KEY)).toBe(true);
    expect(isLoadablePath('-D')).toBe(false);
  });

  it('shows no dialog once the user has given up on connecting', async () => {
    const { loader, calls, stillMissing } = setup();
    const abort = new AbortController();
    abort.abort();
    await loader.load([KEY], SOCKET, stillMissing, abort.signal);
    expect(calls).toEqual([]);
  });

  it('resolves, rather than failing the connect, when ssh-add cannot run or the user cancels', async () => {
    const loader = macKeyLoader({ askpass: ASKPASS, homeDir: '/Users/alice', run: () => Promise.reject(new Error('no ssh-add')) });
    await expect(loader.load([KEY], SOCKET, (files) => Promise.resolve([...files]), live())).resolves.toBeUndefined();
    // And the queue is not left broken for the next host.
    const { loader: next, calls, stillMissing } = setup();
    await next.load([KEY], SOCKET, stillMissing, live());
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe('the public half of a key with no .pub (an AWS .pem)', () => {
  // Made for this run, so no key line is ever committed (test/repo-hygiene.test.ts).
  const LINE = utils.generateKeyPairSync('ed25519').public.trim().split(/\s+/).slice(0, 2).join(' ');

  function deriving(printed: string | null) {
    const calls: Array<{ file: string; args: readonly string[]; env: Readonly<Record<string, string>>; timeoutMs: number }> = [];
    const runForOutput: RunForOutput = (file, args, env, timeoutMs) => {
      calls.push({ file, args, env, timeoutMs });
      return Promise.resolve(printed);
    };
    return { calls, loader: macKeyLoader({ askpass: ASKPASS, homeDir: '/Users/alice', run: () => Promise.resolve(0), runForOutput }) };
  }

  it('asks /usr/bin/ssh-keygen -y with an empty passphrase, so it never prompts, and keeps only the public blob', async () => {
    const { calls, loader } = deriving(`${LINE} alice@example.com\n`);
    const blob = await loader.publicKeyOf('/Users/alice/.ssh/aws.pem', live());
    expect(blob?.toString('base64')).toBe(LINE.split(' ')[1]);
    expect(calls).toEqual([
      {
        file: SSH_KEYGEN,
        args: ['-y', '-P', '', '-f', '/Users/alice/.ssh/aws.pem'],
        env: { HOME: '/Users/alice', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
        timeoutMs: PUBLIC_KEY_TIMEOUT_MS,
      },
    ]);
    expect(SSH_KEYGEN).toBe('/usr/bin/ssh-keygen');
  });

  it('gives up quietly on a key it cannot read (a passphrase), output that is not a public key, or a bad path', async () => {
    expect(await deriving(null).loader.publicKeyOf('/Users/alice/.ssh/locked.pem', live())).toBeNull();
    expect(await deriving('not a public key line\n').loader.publicKeyOf('/Users/alice/.ssh/x.pem', live())).toBeNull();
    const relative = deriving(`${LINE}\n`);
    expect(await relative.loader.publicKeyOf('-f', live())).toBeNull();
    expect(await relative.loader.publicKeyOf('aws.pem', live())).toBeNull();
    expect(relative.calls).toEqual([]);
  });
});

describe('the askpass script', () => {
  const script = readFileSync(path.join(__dirname, '..', '..', 'resources', 'askpass-macos'), 'utf8');

  it('hands the prompt to AppleScript as an argument, never as script text', () => {
    // ssh-add's prompt contains the key path and comment; spliced into -e it could be code.
    const scriptText = [...script.matchAll(/-e '([^']*)'/g)].map((match) => match[1]).join('\n');
    expect(scriptText).not.toMatch(/\$/);
    expect(scriptText).toContain('item 1 of argv');
    expect(script).toMatch(/^\s*"\$\{1:-[^"]*\}"\s*$/m);
  });

  it('runs osascript by its full path and writes nothing to disk', () => {
    expect(script).toContain('exec /usr/bin/osascript');
    expect(script).not.toMatch(/>\s*[^&]|tee |mktemp|defaults write|security add/);
  });

  it('is packaged beside the asar, where ssh-add can execute it', () => {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
      build: { mac: { extraResources: Array<{ from: string; to: string }> } };
    };
    expect(pkg.build.mac.extraResources).toContainEqual({ from: 'resources/askpass-macos', to: 'askpass-macos' });
  });
});
