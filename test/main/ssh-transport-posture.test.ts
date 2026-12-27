/**
 * What the SSH layer must never do, asserted from its source.
 *
 * Phase 2 is where credentials appear, so this is the phase-2 counterpart of
 * security-posture.test.ts: a short list of properties that are easy to trade away for
 * convenience and expensive to notice missing. Like that file, it reads `src/main/**` as
 * comment-stripped text. The behaviour itself is exercised for real in
 * test/integration/ssh-connect.itest.ts; these are the tripwires that run on every `npm test`.
 */
import { execFileSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { startProxyCommand } from '../../src/main/ssh/proxy-command';
import { classifyConnectError, ConnectFailure } from '../../src/main/ssh/transport';
import { joinCode, readSources } from '../helpers/source';

const PROXY_REASONS = [
  'proxy-command-failed',
  'proxy-command-not-found',
  'proxy-aws-plugin-missing',
  'proxy-aws-profile-missing',
  'proxy-aws-no-credentials',
  'proxy-aws-denied',
  'proxy-aws-target-offline',
  'proxy-tls-failed',
];

const sshSources = readSources('src/main/ssh', ['.ts']);
const sshCode = joinCode(sshSources);
const allSources = readSources('src', ['.ts', '.tsx']);
const transport = sshSources.find((file) => file.rel === 'src/main/ssh/transport.ts');

describe('the SSH layer exists', () => {
  it('has source to assert against', () => {
    // Every check below is "X does not appear". Against an empty directory they all pass.
    expect(sshSources.length).toBeGreaterThanOrEqual(7);
    expect(transport, 'src/main/ssh/transport.ts is missing').toBeDefined();
    expect(transport?.code).toContain('new Client(');
  });
});

describe('one door to the network', () => {
  it('imports ssh2 in exactly one file', () => {
    const importers = allSources
      .filter((file) => /from\s+['"]ssh2['"]|require\(\s*['"]ssh2['"]\s*\)/.test(file.code))
      .map((file) => file.rel);
    expect(importers, 'every SSH connection should be opened by the one audited module').toEqual([
      'src/main/ssh/transport.ts',
    ]);
  });

  it('imports ssh2 in a way plain Node can load, not only the test runner', () => {
    /*
     * ssh2 is CommonJS and the main process is compiled to ES modules. Node only exposes the
     * named exports its static analysis can see: `Client` is one, `utils` is NOT (verified
     * 2026-12-22 on ssh2 2.0.0 — `import { utils }` is a SyntaxError at load). Vitest papers
     * over the difference, so without this a bad import would pass every test and then stop
     * the packaged app from starting. Whatever the transport imports by name is checked here
     * under the real loader.
     */
    const code = transport?.code ?? '';
    const clause = /import\s+(\w+\s*,\s*)?\{([^}]*)\}\s*from\s*'ssh2'/.exec(code);
    const named = clause?.[2] ?? '';
    const values = named
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '' && !part.startsWith('type '));
    expect(values, 'the transport should import at least Client by name').toContain('Client');
    const probe = `import { ${values.join(', ')} } from 'ssh2'; process.stdout.write('ok');`;
    expect(execFileSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8' })).toBe('ok');

    // What is destructured from the default import must exist on it, under the real loader too.
    const defaultName = clause?.[1]?.replace(',', '').trim();
    if (defaultName !== undefined) {
      const fromDefault = new RegExp(`const\\s*\\{([^}]*)\\}\\s*=\\s*${defaultName}\\b`).exec(code)?.[1] ?? '';
      const names = fromDefault.split(',').map((part) => part.trim()).filter((part) => part !== '');
      expect(names.length, `nothing is taken from the default import "${defaultName}"`).toBeGreaterThan(0);
      const check = `import m from 'ssh2'; const missing = ${JSON.stringify(names)}.filter((n) => typeof m[n] !== 'function'); process.stdout.write(missing.join(',') || 'ok');`;
      expect(execFileSync(process.execPath, ['--input-type=module', '-e', check], { encoding: 'utf8' })).toBe('ok');
    }
  });

  it('creates an SSH client in exactly one place', () => {
    expect((sshCode.match(/new Client\(/g) ?? []).length).toBe(1);
  });
});

describe('host key verification cannot be forgotten', () => {
  it('passes a hostVerifier to the connection', () => {
    // ssh2 README: "Default: (auto-accept if hostVerifier is not set)". A connect() without
    // one trusts whoever answers. This is the single most important line in the transport.
    expect(/\bhostVerifier\s*:/.test(transport?.code ?? '')).toBe(true);
  });

  it('has no verifier that simply says yes', () => {
    const code = transport?.code ?? '';
    expect(/hostVerifier\s*:\s*\(\s*\)\s*=>\s*true/.test(code)).toBe(false);
    expect(/hostVerifier\s*:\s*\(?\s*_?\w*\s*\)?\s*=>\s*true\b/.test(code)).toBe(false);
  });

  it('refuses to call a connection ready unless the verdict was "trusted"', () => {
    expect(/verdict\s*!==\s*'trusted'/.test(transport?.code ?? '')).toBe(true);
  });

  it('never writes to a known_hosts file, or to anything else', () => {
    // The connection code stays read-only by construction. Trusting a key is a separate,
    // user-confirmed step in main/host-files.ts, checked in "writing to ~/.ssh" below.
    const writes = /\b(writeFile|appendFile|createWriteStream|writeFileSync|appendFileSync|mkdir|mkdirSync|rename|unlink|rm|chmod|copyFile)\w*\s*\(/;
    for (const file of sshSources) {
      expect(writes.test(file.code), `${file.rel} writes to the filesystem`).toBe(false);
    }
  });
});

/*
 * Replaces "no accept-and-remember path", with the owner's approval (2026-12-23): Add host and
 * trust on first use need to write, so the test now pins exactly where, what and when.
 *
 * Extended with the owner's approval (RTM F-12b, 2026-12-23/24, "edit hosts belayterm added,
 * with a backup"): rewriting one block of belayterm.conf, belayterm's own file. Pinned the same
 * way: a backup that can never replace a file, a staged copy, one rename over belayterm.conf.
 * ~/.ssh/config is still only ever prefixed with the Include, once; nothing is ever deleted.
 *
 * Extended with the owner's approval (2026-12-26, "yes add the downloader"): the in-app update
 * download, main/update-download.ts, may write ONE file, the checked installer, in the user's
 * Downloads folder and nowhere else. Pinned below, in its own describe: a `.part` created new
 * beside it, renamed over only once its SHA-256 matched the release's sums. It touches no
 * ~/.ssh file, and these SSH tests still hold every other module to reading only.
 */
describe('the update download writes one checked installer, in Downloads, and nothing else (owner 2026-12-26)', () => {
  const mainSources = readSources('src/main', ['.ts']);
  const download = mainSources.find((file) => file.rel === 'src/main/update-download.ts')?.code ?? '';
  const index = mainSources.find((file) => file.rel === 'src/main/index.ts')?.code ?? '';

  it('imports only open, rename, rm and chmod, and touches only its .part and the final file', () => {
    expect(download.match(/import\s*\{([^}]*)\}\s*from\s*['"]node:fs\/promises['"]/)?.[1]?.split(',').map((name) => name.trim()).filter(Boolean).sort()).toEqual(
      ['chmod', 'open', 'rename', 'rm'],
    );
    expect(/from\s*['"]node:fs['"]/.test(download)).toBe(false);
    const calls = [...download.matchAll(/\b(open|rename|rm|chmod)\(\s*([^,)]+)/g)].map((match) => `${match[1] ?? ''} ${(match[2] ?? '').trim()}`);
    expect([...new Set(calls)].sort()).toEqual(['chmod partPath', 'open partPath', 'rename partPath', 'rm partPath']);
    expect(/rename\(partPath, finalPath\)/.test(download)).toBe(true);
  });

  it('names its file from the given directory and a fixed name, and opens it new, never over one', () => {
    expect(/const finalPath = join\(options\.directory, fileName\);/.test(download)).toBe(true);
    expect(/const partPath = `\$\{finalPath\}\.part`;/.test(download)).toBe(true);
    expect(/open\(partPath, "wx", 0o644\)/.test(download)).toBe(true);
    // The version is part of the name: three numbers only, so no slash or `..` reaches it.
    expect(download.includes('const PLAIN_VERSION = /^\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}$/;')).toBe(true);
    expect(/if \(!PLAIN_VERSION\.test\(options\.version\)\)/.test(download)).toBe(true);
  });

  it('is given the Downloads folder by main, and no other', () => {
    const directories = [...index.matchAll(/directory:\s*([^,\n]+)/g)].map((match) => (match[1] ?? '').trim());
    expect(directories).toEqual(['app.getPath("downloads")']);
  });
});

describe('writing to ~/.ssh: one module, appends and two staged rewrites, always after the user said yes', () => {
  const mainSources = readSources('src/main', ['.ts']);
  const hostFiles = mainSources.find((file) => file.rel === 'src/main/host-files.ts');
  const hostService = sshSources.find((file) => file.rel === 'src/main/ssh/host-service.ts');
  const WRITERS = /\b(writeFile|appendFile|createWriteStream|copyFile|rename|mkdir|truncate|unlink|rm|rmdir|chmod|chown|symlink|link|cp)(Sync)?\b/;

  it('lets only three files in main import anything that writes: preferences, host-files and the update download', () => {
    const importers = mainSources
      .filter((file) =>
        [...file.code.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]node:fs(\/promises)?['"]/g)].some((match) =>
          WRITERS.test(match[1] ?? ''),
        ),
      )
      .map((file) => file.rel);
    expect(importers.sort()).toEqual(['src/main/appearance.ts', 'src/main/host-files.ts', 'src/main/update-download.ts']);
    for (const file of mainSources) {
      expect(/import\s+\*\s+as\s+\w+\s+from\s+['"]node:fs|require\(\s*['"](node:)?fs/.test(file.code), file.rel).toBe(false);
    }
  });

  it('never deletes or truncates in host-files: create-only, append, and two staged renames', () => {
    const code = hostFiles?.code ?? '';
    expect(/\b(unlink|rm|rmdir|truncate|ftruncate|chown|symlink)\w*\s*\(/.test(code)).toBe(false);
    // Every write names its target from sshPaths(), or the backup/staged copy beside config.
    const targets = [...code.matchAll(/\b(writeFile|appendFile|copyFile|rename)\(\s*([^,]+),/g)].map((match) => `${match[1] ?? ''} ${(match[2] ?? '').trim()}`);
    expect(targets.sort()).toEqual(
      [
        'appendFile paths.belayterm',
        'appendFile paths.knownHosts',
        'copyFile paths.config',
        'copyFile paths.belayterm',
        'rename staged',
        'rename staged',
        'writeFile paths.belayterm',
        'writeFile paths.config',
        'writeFile staged',
        'writeFile staged',
      ].sort(),
    );
    // A new file is only ever created, never written over; the backup never replaces one.
    expect(code.match(/flag: 'wx'/g)?.length).toBe(2);
    expect(/copyFile\(paths\.config, backup, constants\.COPYFILE_EXCL\)/.test(code)).toBe(true);
    expect(/rename\(staged, paths\.config\)/.test(code)).toBe(true);
    // F-12b: the same for belayterm.conf, and each staged copy sits beside its own file.
    expect(/copyFile\(paths\.belayterm, backup, constants\.COPYFILE_EXCL\)/.test(code)).toBe(true);
    expect(/rename\(staged, paths\.belayterm\)/.test(code)).toBe(true);
    expect(code.match(/const staged = `\$\{paths\.(config|belayterm)\}\.belayterm-new`;/g)?.length).toBe(2);
    expect(code.match(/const backup = `\$\{paths\.(config|belayterm)\}\.belayterm-backup-\$\{stamp\(now\)\}`;/g)?.length).toBe(2);
  });

  it('writes only after the native confirmation, and a key only while still unknown', () => {
    const code = hostService?.code ?? '';
    // rewriteHost twice: an edit and a remove (F-12b). Each call, not only the first, is checked.
    // writeNewHost twice, with the owner's approval (2026-12-26, "yes fix this"): Add host, and
    // "Make editable", which appends a copy of the user's own block to belayterm.conf.
    for (const [writer, calls] of [['writeNewHost(paths', 2], ['appendKnownHost(paths', 1], ['rewriteHost(paths', 2]] as const) {
      expect(code.split(writer).length - 1, writer).toBe(calls);
      for (let at = code.indexOf(writer); at !== -1; at = code.indexOf(writer, at + 1)) {
        const asked = code.lastIndexOf('await confirmWrite(', at);
        expect(asked, `${writer} without asking first`).toBeGreaterThan(-1);
        // Asked within the same method: no other method's body starts between the two.
        expect(/\n {4}(async )?\w+\(/.test(code.slice(asked, at)), writer).toBe(false);
      }
    }
    const trust = code.slice(code.indexOf('async trustHostKey('), code.indexOf('appendKnownHost(paths'));
    expect(trust).toContain("if (verdict !== 'unknown')");
    expect(trust).toContain('hostKeyFingerprint(key.key) !== fingerprint');
    // With no confirmation wired in, nothing is ever written.
    expect(code).toContain('options.confirmWrite ?? ((): Promise<boolean> => Promise.resolve(false))');
  });

  it('is reached from nowhere else: only host-service and the IPC shape check import it', () => {
    const importers = readSources('src', ['.ts', '.tsx'])
      .filter((file) => /from '[./]*host-files(\.js)?'/.test(file.code))
      .map((file) => file.rel);
    expect(importers.sort()).toEqual(['src/main/ipc/handlers.ts', 'src/main/ssh/host-service.ts']);
    const handlers = mainSources.find((file) => file.rel === 'src/main/ipc/handlers.ts')?.code ?? '';
    expect(/import \{ asNewHost \} from '\.\.\/host-files\.js';/.test(handlers)).toBe(true);
  });
});

describe('credentials (CLAUDE.md security rules 1 and 2)', () => {
  it('authenticates with the agent and names no other method', () => {
    const code = transport?.code ?? '';
    expect(/authHandler\s*:\s*\[\s*'agent'\s*\]/.test(code)).toBe(true);
    for (const forbidden of ['password', 'passphrase', 'privateKey', 'keyboard-interactive', 'hostbased']) {
      expect(sshCode.includes(forbidden), `src/main/ssh mentions "${forbidden}"`).toBe(false);
    }
  });

  it('never turns on keyboard-interactive or agent forwarding', () => {
    expect(/tryKeyboard\s*:\s*true/.test(sshCode)).toBe(false);
    expect(/agentForward\s*:\s*true/.test(sshCode)).toBe(false);
    // Stated, not defaulted: forwarding the agent hands the remote host the user's keys.
    expect(/agentForward\s*:\s*false/.test(transport?.code ?? '')).toBe(true);
  });

  it('opens the PUBLIC half of an IdentityFile and never the private key', () => {
    // "Only read key files directly when the user explicitly points at one." An IdentityFile
    // line is the user pointing — but only the `.pub` beside it is needed to ask the agent
    // for the right key, so only that is read, in one module that refuses anything else.
    const keys = sshSources.find((file) => file.rel === 'src/main/ssh/public-keys.ts');
    expect(keys, 'src/main/ssh/public-keys.ts is missing').toBeDefined();
    expect(/if\s*\(\s*!path\.endsWith\('\.pub'\)\s*\)\s*\{\s*return null;/.test(keys?.code ?? '')).toBe(true);
    // The only things done with the paths: carried along, and turned into a `.pub` read.
    const users = sshSources.filter((file) => /identityFiles?\b/i.test(file.code)).map((file) => file.rel).sort();
    expect(users).toEqual([
      'src/main/ssh/config-resolve.ts',
      'src/main/ssh/public-keys.ts',
      'src/main/ssh/route.ts',
      'src/main/ssh/transport.ts',
    ]);
  });

  it('opens files in three modules only: config, known_hosts, and the .pub reader', () => {
    const readers = sshSources
      .filter((file) => /\b(readFile(Sync)?|open(Sync)?)\s*\(/.test(file.code))
      .map((file) => file.rel)
      .sort();
    expect(readers).toEqual([
      'src/main/ssh/config-load.ts',
      'src/main/ssh/host-service.ts',
      'src/main/ssh/public-keys.ts',
    ]);
  });
});

describe('nothing is executed', () => {
  it('starts LOCAL processes in ONE module, the ProxyCommand runner', () => {
    // `exec(` not preceded by a dot: child_process.exec destructured. A method call on an
    // SSH client (`client.exec(`) runs on the REMOTE host and has its own rule below.
    const spawners = allSources
      .filter((file) => file.rel.startsWith('src/main/'))
      .filter((file) => /child_process|\bexecFile\b|\bspawn\b|\bexecSync\b|\bfork\(|(?<!\.)\bexec\(/.test(file.code))
      .map((file) => file.rel);
    // Two since the macOS key loader (DESIGN §6 "Keys"); the next one is a design decision too.
    // Three since cloud Start/Stop (RTM F-65, the owner's request of 2026-12-24): the user's
    // own `aws` CLI, held to the rule below. Four since the terminal panel (the owner's request
    // of 2026-12-23, confirmed 2026-12-26): the user's own shell on this computer, held to the
    // rule below it. Five since one-click Connect (the owner's request of 2026-12-27, "they
    // click and the system does everything for them"): the user's own agent CLI, adding
    // belayterm to itself, held to the rule below.
    expect(spawners).toEqual([
      'src/main/agent-bridge/connect.ts',
      'src/main/cloud/aws-instance.ts',
      'src/main/local-terminals.ts',
      'src/main/ssh/key-loader.ts',
      'src/main/ssh/proxy-command.ts',
    ]);
  });

  it('lets Connect run only an agent CLI it found by a fixed name, with its own fixed arguments', () => {
    const connect = allSources.find((file) => file.rel === 'src/main/agent-bridge/connect.ts')?.code ?? '';
    // One call that starts a process, with an argument list, never a shell.
    expect(connect.match(/\bexecFile\(/g)).toHaveLength(1);
    expect(connect).not.toMatch(/\bshell\s*:/);
    expect(connect).not.toMatch(/\bspawn\b|\bexecSync\b|(?<![.\w])exec\(|\bfork\(/);
    // The programs: three names, looked for in folders, never one the page sends.
    expect(connect).toMatch(/const CLI_NAME: Partial<Record<BridgeAgent, string>> = \{ 'claude-code': 'claude', gemini: 'gemini', grok: 'grok' \};/);
    expect(connect).toMatch(/const found = await findCli\(CLI_NAME\[which\]!, deps\);/);
    // What it can ask them: their own mcp add and mcp remove, of belayterm only.
    const verbs = [...connect.matchAll(/\['mcp', '([a-z]+)'/g)].map((match) => match[1]).sort();
    expect(verbs).toEqual(['add', 'add', 'add', 'remove', 'remove', 'remove']);
    const runs = connect.match(/\bdeps\.run\(\s*[^)]*\)/g) ?? [];
    expect(runs.sort()).toEqual(['deps.run(found.file, steps.add, pathValue)', 'deps.run(found.file, steps.remove, pathValue)']);
    // And the page can name only an agent from the list, which the handler checks.
    const handlers = allSources.find((file) => file.rel === 'src/main/ipc/handlers.ts')?.code ?? '';
    expect(handlers).toMatch(/assertArgumentCount\('bridge:connect', args, 1\);\s*const which = args\[0\];\s*if \(typeof which !== 'string' \|\| !\(BRIDGE_AGENTS as readonly string\[\]\)\.includes\(which\)\)/);
  });

  it('lets the terminal panel start the user\'s own shell and nothing the page names', () => {
    const local = allSources.find((file) => file.rel === 'src/main/local-terminals.ts')?.code ?? '';
    // No child_process at all: one pseudo-terminal spawn, of the shell chooseShell picked.
    expect(local).not.toMatch(/child_process|\bexecFile\b|\bexecSync\b|(?<![.\w])exec\(|\bfork\(/);
    expect(local.match(/this\.spawn\(/g)).toHaveLength(1);
    expect(local).toMatch(/const shell = chooseShell\(this\.platform, this\.env\);\s*let pty: Pty;\s*try \{\s*pty = this\.spawn\(shell\.file, shell\.args, \{/);
    // Its folder is home and its environment main's own, never an argument.
    expect(local).toMatch(/cwd: this\.home\(\),\s*env: shellEnvironment\(this\.env\),/);
    // And `open` takes a size and nothing else, from a handler that checks it is one.
    expect(local).toMatch(/\bopen\(columns: number, rows: number\): LocalOpenResult/);
    const handlers = allSources.find((file) => file.rel === 'src/main/ipc/handlers.ts')?.code ?? '';
    expect(handlers).toMatch(/assertArgumentCount\('local:open', args, 2\);\s*if \(!isTerminalSize\(args\[0\], args\[1\]\)\)/);
    expect(handlers.match(/localTerminals\.open\(/g)).toHaveLength(1);
  });

  it('lets the cloud module run `aws` and nothing else, never through a shell, with fixed argument lists', () => {
    const cloud = allSources.find((file) => file.rel === 'src/main/cloud/aws-instance.ts')?.code ?? '';
    // One call that starts a process, naming the program as a literal...
    expect(cloud.match(/\bexecFile\(/g)).toHaveLength(1);
    expect(cloud).toMatch(/\bexecFile\(\s*'aws',/);
    // ...with an argument list, never a shell.
    expect(cloud).not.toMatch(/\bshell\s*:/);
    expect(cloud).not.toMatch(/\bspawn\b|\bexecSync\b|(?<![.\w])exec\(/);
    // The EC2 commands it can name: status, start, stop. Never terminate, run, modify or create.
    const ec2Commands = [...cloud.matchAll(/'([a-z]+-instances?)'/g)].map((match) => match[1]).sort();
    expect(ec2Commands).toEqual(['describe-instances', 'start-instances', 'stop-instances']);
    // (`'terminated'` is a state it can be TOLD, so the check is on commands, not the word.)
    expect(cloud).not.toMatch(/'(?:terminate|run|modify|create|delete|reboot)-[a-z-]*'/);
    // And the only places a run happens: those argument lists, and `aws --version`.
    const runs = cloud.match(/\brun\(\s*[^)]*\)/g) ?? [];
    expect(runs.sort()).toEqual(["run(['--version'])", 'run(awsArguments(action, target)']);
  });

  it('lets the key loader run /usr/bin/ssh-add and /usr/bin/ssh-keygen and nothing else, never through a shell', () => {
    const loader = allSources.find((file) => file.rel === 'src/main/ssh/key-loader.ts')?.code ?? '';
    expect(loader).toMatch(/export const SSH_ADD = '\/usr\/bin\/ssh-add';/);
    expect(loader).toMatch(/export const SSH_KEYGEN = '\/usr\/bin\/ssh-keygen';/);
    // Every program it runs is named by one of those constants...
    const runs = loader.match(/\bawait (?:run|runForOutput)\(\s*([A-Za-z_]+)/g) ?? [];
    expect(runs.length).toBeGreaterThanOrEqual(3);
    expect(runs.every((call) => call.endsWith('SSH_ADD') || call.endsWith('SSH_KEYGEN'))).toBe(true);
    // ...through execFile, which takes an argument list: no shell to interpret anything.
    expect(loader).not.toMatch(/\bshell\s*:/);
    expect(loader).not.toMatch(/\bspawn\b|\bexecSync\b|(?<![.\w])exec\(/);
  });

  it('runs REMOTE commands in one place, and only ones built from fixed templates', () => {
    // Phase 3 (DESIGN §3 "Talking to tmux"): discovery is a plain command over SSH. One call
    // site, in the transport, taking the RemoteCommand type that only tmux/commands.ts makes.
    // `\w.exec(`: called on a name. A RegExp's `.exec` follows `)` or a regex literal's `/`.
    const remoteExec = /\w\.exec\(/g;
    const callers = allSources
      .filter((file) => file.rel.startsWith('src/main/') && new RegExp(remoteExec.source).test(file.code))
      .map((file) => file.rel);
    expect(callers).toEqual(['src/main/ssh/transport.ts']);
    expect((transport?.code.match(remoteExec) ?? []).length).toBe(1);
    expect(/function runCommand\(client: Client, command: RemoteCommand\)/.test(transport?.code ?? '')).toBe(true);
    const minters = allSources.filter((file) => /as RemoteCommand\b/.test(file.code)).map((file) => file.rel);
    expect(minters).toEqual(['src/main/tmux/commands.ts']);
  });

  /*
   * Replaced, with the owner's approval (2026-12-27, "the terminal panel follows the host"), a
   * check that no interactive shell was ever opened. The terminal panel now offers the user's
   * own login shell on a host they connected, as `ssh host` would. What that check stood for
   * is kept as narrowly as the feature allows: ONE shell call, sending a terminal type and a
   * size and nothing else (no command, no environment, no X11, no agent forwarding), reached
   * only from a handler that takes a listed host id and a size. Commands still never get a pty.
   */
  it('opens an interactive shell in one place only, asking for a terminal size and nothing else', () => {
    expect((sshCode.match(/\.shell\(/g) ?? []).length).toBe(1);
    expect(transport?.code).toMatch(
      /function openRemoteShell\(client: Client, columns: number, rows: number, handlers: RemoteShellHandlers\): Promise<RemoteShell> \{\s*return new Promise\(\(resolve, reject\) => \{\s*client\.shell\(\{ term: 'xterm-256color', cols: columns, rows, width: 0, height: 0 \}, \(error, channel\) => \{/,
    );
    expect(/\bpty\s*:/.test(sshCode)).toBe(false);
    // The connection says no to agent forwarding once, and nothing turns it or X11 on.
    expect(sshCode.match(/agentForward\s*:/g) ?? []).toEqual(['agentForward:']);
    expect(transport?.code).toMatch(/agentForward: false,/);
    expect(/\bx11\s*:|forwardAgent/i.test(sshCode)).toBe(false);
    // Only the host service asks for one, and only main's panel terminals ask it.
    const callers = allSources
      .filter((file) => file.rel.startsWith('src/main/') && /\.openShell\(/.test(file.code))
      .map((file) => file.rel);
    expect(callers).toEqual(['src/main/index.ts', 'src/main/ssh/host-service.ts']);
    const handlers = allSources.find((file) => file.rel === 'src/main/ipc/handlers.ts')?.code ?? '';
    expect(handlers).toMatch(
      /assertArgumentCount\('local:openOnHost', args, 3\);\s*const hostId = listedHostId\('local:openOnHost', args\.slice\(0, 1\)\);\s*if \(!isTerminalSize\(args\[1\], args\[2\]\)\)/,
    );
    expect(handlers.match(/localTerminals\.openOnHost\(/g)).toHaveLength(1);
  });

  it('never runs Match exec: reading the config executes nothing', () => {
    // Listing hosts must never run anything. Only connecting may, and only a ProxyCommand.
    const parsing = sshSources.filter((file) => /config-(syntax|load|resolve)\.ts$/.test(file.rel));
    expect(parsing.length).toBe(3);
    for (const file of parsing) {
      expect(/proxy-command|child_process|\bspawn\b/.test(file.code), `${file.rel} can run a command`).toBe(false);
    }
  });

  /*
   * Replaced, with the owner's approval (2026-12-23), a check that stderr was thrown away
   * unread: belayterm now reads it to say WHY a ProxyCommand failed (proxy-command.ts,
   * classifyProxyFailure). The rule that check stood for is tested directly here: aws ssm and
   * friends print instance ids and hostnames on stderr (and Session Manager's plugin on stdout,
   * before the SSH greeting), and none of it may leave the module.
   * Only one of a fixed set of reason codes does.
   */
  it.skipIf(process.platform === 'win32')(
    "never lets a ProxyCommand's stderr out: not logged, not exposed, only a fixed reason",
    async () => {
      const marker = 'leak-canary-7f3a.example.com i-0fedcba9876543210';
      const seen: string[] = [];
      const record = (...args: unknown[]): void => {
        seen.push(args.map(String).join(' '));
      };
      const saved = {
        log: console.log,
        info: console.info,
        warn: console.warn,
        error: console.error,
        debug: console.debug,
        out: process.stdout.write.bind(process.stdout),
        err: process.stderr.write.bind(process.stderr),
      };
      console.log = console.info = console.warn = console.error = console.debug = record;
      process.stdout.write = ((chunk: unknown) => (record(chunk), true));
      process.stderr.write = ((chunk: unknown) => (record(chunk), true));
      try {
        const proxy = startProxyCommand(`sh -c 'printf "%s\\n" "${marker}" >&2; printf "%s\\n" "${marker}"; exit 1'`, {
          ...process.env,
          SHELL: '/bin/sh',
        });
        proxy.stream.resume();
        await proxy.closed();
        const reason = proxy.problem();
        expect(PROXY_REASONS).toContain(reason);
        expect(JSON.stringify(proxy)).not.toContain('leak-canary');
        expect(Object.values(proxy).map(String).join(' ')).not.toContain('leak-canary');
      } finally {
        Object.assign(console, { log: saved.log, info: saved.info, warn: saved.warn, error: saved.error, debug: saved.debug });
        process.stdout.write = saved.out;
        process.stderr.write = saved.err;
      }
      expect(seen.join('\n')).not.toContain('leak-canary');
    },
  );

  it("exposes no way to read a ProxyCommand's output as text", () => {
    const runner = sshSources.find((file) => file.rel === 'src/main/ssh/proxy-command.ts');
    const surface = /export interface ProxyProcess \{([\s\S]*?)\n\}/.exec(runner?.code ?? '')?.[1] ?? '';
    expect(surface).toContain('problem(): ProxyFailureReason');
    expect(/:\s*string\b|\(\)\s*:\s*string/.test(surface), 'a member that returns text').toBe(false);
  });
});

describe('nothing is logged (DESIGN §6)', () => {
  it('has no console call anywhere in the SSH layer', () => {
    // Not "no hostnames in the log lines" — no log lines. Every value this layer handles is a
    // hostname, a username, an address or a path under ~/.ssh.
    for (const file of sshSources) {
      expect(/\bconsole\s*\./.test(file.code), `${file.rel} logs`).toBe(false);
    }
  });

  it('never enables ssh2 debug output, which prints the whole handshake', () => {
    expect(/\bdebug\s*:/.test(sshCode)).toBe(false);
  });

  it('never reads an error message, only its fields', () => {
    expect(/\.message\b/.test(sshCode)).toBe(false);
    expect(/String\(\s*error\s*\)|\$\{\s*error\s*\}/.test(sshCode)).toBe(false);
  });
});

describe('errors are reduced to codes', () => {
  /** The shapes ssh2 and node:net actually produce: a `level`, sometimes a `code`. */
  const shaped = (level: string, code?: string): Error =>
    Object.assign(new Error('connect to alice@10.0.0.11 port 22 failed'), { level, ...(code ? { code } : {}) });

  it.each([
    ['client-socket', 'ECONNREFUSED', 'refused'],
    ['client-socket', 'ENOTFOUND', 'name-not-found'],
    ['client-socket', 'EHOSTUNREACH', 'unreachable'],
    ['client-socket', 'ETIMEDOUT', 'timed-out'],
    ['client-socket', 'ECONNRESET', 'connection-lost'],
    ['client-timeout', undefined, 'timed-out'],
    ['client-authentication', undefined, 'auth-rejected'],
    ['agent', undefined, 'agent-unavailable'],
    ['protocol', undefined, 'protocol-error'],
  ])('%s %s → %s', (level, code, reason) => {
    expect(classifyConnectError(shaped(level, code))).toBe(reason);
  });

  it('survives things that are not errors', () => {
    for (const value of [undefined, null, 'ECONNREFUSED', 42, {}]) {
      expect(classifyConnectError(value)).toBe('protocol-error');
    }
  });

  it('carries a status and a fixed message — nothing of what caused it', () => {
    const failure = new ConnectFailure('failed', 'host-key-changed', 'bastion');
    expect(failure.message).toBe('SSH connection failed');
    expect(failure.status).toEqual({ state: 'failed', reason: 'host-key-changed', failedHop: 'bastion' });
  });
});
