/**
 * The real transport, against a real sshd, through a real ssh-agent — and, since phase 3,
 * real tmux on that server.
 *
 * Nothing here is mocked. A container runs OpenSSH's sshd; a private `ssh-agent` holds a key
 * generated for this run; `ssh-keyscan` writes the known_hosts file the verifier reads. The
 * app's own code path is used end to end: config text → host service → route → ssh2.
 *
 * No private key touches the disk, even here: the key pair is generated in memory and piped
 * to `ssh-add -` on stdin (CLAUDE.md security rule 1). The agent socket lives in a private
 * temporary directory that is removed afterwards.
 *
 * Needs: docker, ssh-agent, ssh-add, ssh-keyscan. If any is missing the suite FAILS and says
 * which — it does not skip, because a skipped security test reads as a passing one.
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer, connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';

import { utils } from 'ssh2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AttachedWindow, AttachEndReason, AttachEvent, HostStateEvent, HostStatus } from '@shared/ipc';

import { AttachmentRegistry } from '../../src/main/attachments';

import type { ConfigEnvironment, ConfigFiles } from '../../src/main/ssh/config-load';
import { createHostService, readKnownHosts, type HostService, type WriteConfirmation } from '../../src/main/ssh/host-service';
import { parseKnownHosts, type KnownHostEntry } from '../../src/main/ssh/known-hosts';
import type { KeyLoader } from '../../src/main/ssh/key-loader';
import { parsePublicKeyLine } from '../../src/main/ssh/public-keys';
import type { SessionFolder, SessionName } from '../../src/main/tmux/commands';
import { createApprovals } from '../../src/main/agents/approvals';

const run = promisify(execFile);

const IMAGE = process.env['BELAYTERM_CAPTURE_IMAGE'] ?? 'alpine:3.22';
const HOME = '/home/alice';

let workDir = '';
let container = '';
let port = 0;
let closedPort = 0;
let scanned = '';
let goodAgent: { socket: string };
let strangerAgent: { socket: string };
/** Three keys the host rejects, THEN the one it accepts: more wrong keys than MaxAuthTries. */
let crowdedAgent: { socket: string };
/** The accepted key's path, as an IdentityFile line names it. Only `<path>.pub` exists. */
let acceptedKeyPath = '';
/** The accepted private key, in memory only: what a real `ssh-add` would read from disk. */
let acceptedPrivateKey = '';
/** Its public line, as `ssh-keygen -y` would print it for a key with no .pub (an AWS .pem). */
let acceptedPublicLine = '';
/** A ProxyCommand: a tiny TCP relay over stdin/stdout, as `nc` would be. */
let relayScript = '';

/** Every agent this file started, so that a failure in setup cannot leave one running. */
const agents: ChildProcess[] = [];

/** `expect.poll` only works inside a test; setup needs the same thing in a hook. */
async function waitUntil(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function publicKeyLine(pair: { public: string }): string {
  return pair.public.trim().split(/\s+/).slice(0, 2).join(' ');
}

/** A private agent holding keys that were never written to disk, added in the order given. */
async function startAgent(name: string, ...privateKeys: string[]): Promise<{ socket: string }> {
  const socket = join(workDir, `${name}.sock`);
  const agent = spawn('ssh-agent', ['-D', '-a', socket], { stdio: 'ignore' });
  agents.push(agent);
  await waitUntil(
    () => {
      try {
        execFileSync('ssh-add', ['-l'], { env: { ...process.env, SSH_AUTH_SOCK: socket }, stdio: 'ignore' });
        return true;
      } catch (error) {
        // Exit status 1 is "agent reachable, no identities" — which is the state we want.
        return (error as { status?: number }).status === 1;
      }
    },
    'the ssh-agent to answer',
    10_000,
  );
  for (const privateKey of privateKeys) {
    execFileSync('ssh-add', ['-q', '-'], {
      env: { ...process.env, SSH_AUTH_SOCK: socket },
      input: privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
  }
  return { socket };
}

function canConnect(targetPort: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = tcpConnect({ host: '127.0.0.1', port: targetPort });
    socket.once('data', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
    // Docker's port proxy accepts and then hangs up while sshd is still starting: no data, no
    // error, and the idle timer never fires on a closed socket. Without this the wait hangs.
    socket.once('close', () => resolve(false));
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address !== null ? address.port : 0));
    });
  });
}

beforeAll(async () => {
  for (const tool of ['docker', 'ssh-agent', 'ssh-add', 'ssh-keyscan']) {
    try {
      execFileSync('sh', ['-c', `command -v ${tool}`], { stdio: 'ignore' });
    } catch {
      throw new Error(`the integration suite needs "${tool}" on PATH and it is not there`);
    }
  }

  workDir = mkdtempSync(join(tmpdir(), 'belayterm-it-'));

  const accepted = utils.generateKeyPairSync('ed25519');
  acceptedPrivateKey = accepted.private;
  acceptedPublicLine = publicKeyLine(accepted);
  const stranger = utils.generateKeyPairSync('ed25519');
  goodAgent = await startAgent('good', accepted.private);
  strangerAgent = await startAgent('stranger', stranger.private);
  const extras = [1, 2, 3].map(() => utils.generateKeyPairSync('ed25519').private);
  crowdedAgent = await startAgent('crowded', ...extras, accepted.private);

  // The PUBLIC half only, where `ssh` would look for it beside the IdentityFile.
  acceptedKeyPath = join(workDir, 'accepted');
  writeFileSync(`${acceptedKeyPath}.pub`, `${publicKeyLine(accepted)} alice@example.com\n`);

  relayScript = join(workDir, 'relay.mjs');
  writeFileSync(
    relayScript,
    [
      "import { connect } from 'node:net';",
      "import { writeFileSync } from 'node:fs';",
      'const [host, port, pidFile] = process.argv.slice(2);',
      'if (pidFile) writeFileSync(pidFile, String(process.pid));',
      'const socket = connect(Number(port), host);',
      'process.stdin.pipe(socket);',
      'socket.pipe(process.stdout);',
      "socket.on('close', () => process.exit(0));",
      "socket.on('error', () => process.exit(1));",
    ].join('\n'),
  );

  const setup = [
    // tmux for phase 3: sessions are listed and started on this same server.
    // procps: busybox's ps cannot name a process's terminal (claude-agents.ts).
    'apk add --no-cache openssh-server tmux procps >/dev/null',
    'ssh-keygen -A >/dev/null',
    'adduser -D alice',
    // An account with no password is "locked" to sshd until it is given an unusable one.
    "sed -i 's/^alice:!/alice:*/' /etc/shadow",
    'mkdir -p /home/alice/.ssh',
    'printf "%s\\n" "$AUTHORIZED_KEY" > /home/alice/.ssh/authorized_keys',
    'chown -R alice:alice /home/alice/.ssh',
    'chmod 700 /home/alice/.ssh && chmod 600 /home/alice/.ssh/authorized_keys',
    // MaxAuthTries 2: real servers hang up after a few wrong keys (6 by default). An agent
    // offering keys in its own order then never reaches the right one.
    // PerSourcePenalties no: OpenSSH 9.8+ refuses an address for 15 s or more after a failed
    // login, so one test that fails on purpose would make the next ones fail by accident.
    'exec /usr/sbin/sshd -D -e -o PasswordAuthentication=no -o AllowTcpForwarding=yes -o MaxAuthTries=2 -o PerSourcePenalties=no',
  ].join(' && ');
  const started = await run('docker', [
    'run', '-d', '--rm',
    '-p', '127.0.0.1::22',
    '-e', `AUTHORIZED_KEY=${publicKeyLine(accepted)}`,
    IMAGE, 'sh', '-c', setup,
  ]);
  container = started.stdout.trim();

  const mapping = await run('docker', ['port', container, '22/tcp']);
  port = Number(mapping.stdout.trim().split('\n')[0]?.split(':').pop());
  expect(port).toBeGreaterThan(0);
  await waitUntil(() => canConnect(port), 'sshd in the container to accept connections', 120_000);

  // What the user's own `ssh` would have recorded, written by the real tool.
  const scan = await run('ssh-keyscan', ['-p', String(port), '-t', 'ed25519,ecdsa,rsa', '127.0.0.1']);
  scanned = scan.stdout;
  expect(parseKnownHosts(scanned).length).toBeGreaterThan(0);

  closedPort = await freePort();
});

afterAll(async () => {
  for (const agent of agents) {
    agent.kill();
  }
  if (container !== '') {
    await run('docker', ['rm', '-f', container]).catch(() => undefined);
  }
  if (workDir !== '') {
    rmSync(workDir, { recursive: true, force: true });
  }
});

/** A config, as text, served as alice's ~/.ssh/config. */
function configFiles(text: string): ConfigFiles {
  return {
    read: (path) =>
      Promise.resolve(
        // Any home's: a test may move the home directory (see `homeDir` below).
        path.endsWith('/.ssh/config') ? { ok: true, text } : { ok: false, reason: 'missing' },
      ),
    list: () => Promise.resolve([]),
  };
}

const environment: ConfigEnvironment = { homeDir: HOME, localUser: 'alice', env: {}, path: posix };

interface Session {
  service: HostService;
  events: HostStateEvent[];
  /** Connects and resolves with the first state that is not `connecting`. */
  outcome(id: string): Promise<HostStatus>;
}

function session(options: {
  config?: string;
  knownHosts: string;
  agent: string | null;
  keyLoader?: KeyLoader;
  /** Another home directory, for tests about the files in ~/.ssh. */
  homeDir?: string;
  /** Answers main's own dialogs. Without one, nothing is ever agreed to. */
  confirmWrite?: (request: WriteConfirmation) => Promise<boolean>;
}): Session {
  const events: HostStateEvent[] = [];
  const entries: KnownHostEntry[] = parseKnownHosts(options.knownHosts);
  const service = createHostService({
    files: configFiles(
      options.config ??
        [
          'Host box',
          '    HostName 127.0.0.1',
          `    Port ${String(port)}`,
          '    User alice',
          '',
          '# Reached THROUGH box: the same sshd, seen from inside the container on port 22.',
          'Host inner',
          '    HostName 127.0.0.1',
          '    User alice',
          '    ProxyJump box',
          '',
          'Host nothing-listening',
          '    HostName 127.0.0.1',
          `    Port ${String(closedPort)}`,
          '    User alice',
        ].join('\n'),
    ),
    environment: options.homeDir === undefined ? environment : { ...environment, homeDir: options.homeDir },
    notify: (event) => events.push(event),
    ...(options.keyLoader === undefined ? {} : { keyLoader: options.keyLoader }),
    ...(options.confirmWrite === undefined ? {} : { confirmWrite: options.confirmWrite }),
    transport: {
      loadKnownHosts: () => Promise.resolve(entries),
      agentSocket: () => options.agent,
      readyTimeoutMs: 20_000,
    },
  });
  return {
    service,
    events,
    async outcome(id) {
      await service.list();
      const from = events.length;
      service.connect(id);
      let settled: HostStateEvent | undefined;
      await expect
        .poll(
          () => {
            settled = events.slice(from).find((event) => event.id === id && event.state !== 'connecting');
            return settled !== undefined;
          },
          { timeout: 40_000, interval: 50 },
        )
        .toBe(true);
      const { state, reason, failedHop } = settled as HostStateEvent;
      return { state, reason, failedHop };
    },
  };
}

/** The scanned host keys, re-labelled for the container's own port 22 (the `inner` hop). */
const innerKnownHosts = (): string =>
  scanned
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => line.replace(/^\S+/, '127.0.0.1'))
    .join('\n');

/** The same lines with a DIFFERENT key of each type: what "the host key changed" looks like. */
function changedKnownHosts(source: string): string {
  return source
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => {
      const [host = '', type = ''] = line.split(' ');
      const other =
        type === 'ssh-ed25519'
          ? utils.generateKeyPairSync('ed25519')
          : type === 'ssh-rsa'
            ? utils.generateKeyPairSync('rsa', { bits: 2048 })
            : utils.generateKeyPairSync('ecdsa', { bits: 256 });
      return `${host} ${publicKeyLine(other)}`;
    })
    .join('\n');
}

describe('connecting through the agent', () => {
  it('reaches connected when the host key is on record and the agent holds an accepted key', async () => {
    const current = session({ knownHosts: scanned, agent: goodAgent.socket });
    expect(await current.outcome('box')).toEqual({ state: 'connected', reason: null, failedHop: null });
    expect(current.events.map((event) => event.state)).toEqual(['connecting', 'connected']);
    current.service.shutdown();
  });

  it('really authenticated: the server shows a session for alice while connected, and none after', async () => {
    const sessions = async (): Promise<number> => {
      // "[s]shd" so the pattern does not match the grep (and the sh -c) that carries it.
      const listed = await run('docker', ['exec', container, 'sh', '-c', 'ps -o args | grep -c "[s]shd.*alice" || true']);
      return Number(listed.stdout.trim());
    };
    // The baseline matters: without it "more than zero" could be satisfied by anything.
    await expect.poll(sessions, { timeout: 10_000 }).toBe(0);
    const current = session({ knownHosts: scanned, agent: goodAgent.socket });
    await current.outcome('box');
    await expect.poll(sessions, { timeout: 10_000 }).toBeGreaterThan(0);
    current.service.disconnect('box');
    expect(current.events.at(-1)).toMatchObject({ id: 'box', state: 'idle' });
    await expect.poll(sessions, { timeout: 10_000 }).toBe(0);
  });

  it('is refused when the agent holds only a key the host does not accept', async () => {
    const current = session({ knownHosts: scanned, agent: strangerAgent.socket });
    expect(await current.outcome('box')).toEqual({ state: 'failed', reason: 'auth-rejected', failedHop: null });
  });

  it('is refused, without dialling, when there is no agent', async () => {
    const current = session({ knownHosts: scanned, agent: null });
    expect(await current.outcome('box')).toEqual({ state: 'failed', reason: 'agent-unavailable', failedHop: null });
  });

  it('says so when the agent socket named does not exist', async () => {
    const current = session({ knownHosts: scanned, agent: join(workDir, 'no-such-agent.sock') });
    expect(await current.outcome('box')).toEqual({ state: 'failed', reason: 'agent-unavailable', failedHop: null });
  });
});

describe('host key verification (CLAUDE.md security rule 5)', () => {
  it('blocks a host whose key has CHANGED, even with a perfectly good agent key', async () => {
    const current = session({ knownHosts: changedKnownHosts(scanned), agent: goodAgent.socket });
    expect(await current.outcome('box')).toEqual({ state: 'failed', reason: 'host-key-changed', failedHop: null });
    // The symptom, named: at no point was this connection reported as up.
    expect(current.events.some((event) => event.state === 'connected')).toBe(false);
  });

  it('blocks a host with nothing on record — there is no silent first-use accept', async () => {
    const current = session({ knownHosts: '', agent: goodAgent.socket });
    expect(await current.outcome('box')).toEqual({ state: 'failed', reason: 'host-key-unknown', failedHop: null });
    expect(current.events.some((event) => event.state === 'connected')).toBe(false);
  });

  it('blocks a host whose key is on record under a different port only', async () => {
    const current = session({ knownHosts: innerKnownHosts(), agent: goodAgent.socket });
    expect((await current.outcome('box')).reason).toBe('host-key-unknown');
  });

  it('blocks a revoked key even though the same key is also listed as trusted', async () => {
    const revoked = scanned
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((line) => `@revoked * ${line.split(' ').slice(1).join(' ')}`)
      .join('\n');
    const current = session({ knownHosts: `${scanned}\n${revoked}`, agent: goodAgent.socket });
    expect(await current.outcome('box')).toEqual({ state: 'failed', reason: 'host-key-revoked', failedHop: null });
  });
});

describe('ProxyJump', () => {
  it('connects through a jump host, verifying both host keys', async () => {
    const current = session({ knownHosts: `${scanned}\n${innerKnownHosts()}`, agent: goodAgent.socket });
    expect(await current.outcome('inner')).toEqual({ state: 'connected', reason: null, failedHop: null });
    current.service.shutdown();
  });

  it('blocks when the DESTINATION key is unknown, although the jump host is fine', async () => {
    const current = session({ knownHosts: scanned, agent: goodAgent.socket });
    expect(await current.outcome('inner')).toEqual({ state: 'failed', reason: 'host-key-unknown', failedHop: null });
  });

  it('blocks when the JUMP HOST key has changed, and says it was the hop', async () => {
    const current = session({
      knownHosts: `${changedKnownHosts(scanned)}\n${innerKnownHosts()}`,
      agent: goodAgent.socket,
    });
    expect(await current.outcome('inner')).toEqual({ state: 'failed', reason: 'host-key-changed', failedHop: 'box' });
  });

  it('blocks when the destination key has changed behind a good jump host', async () => {
    const current = session({
      knownHosts: `${scanned}\n${changedKnownHosts(innerKnownHosts())}`,
      agent: goodAgent.socket,
    });
    expect(await current.outcome('inner')).toEqual({ state: 'failed', reason: 'host-key-changed', failedHop: null });
    expect(current.events.some((event) => event.state === 'connected')).toBe(false);
  });
});

/** One host block, reaching the container's sshd directly, plus whatever lines are given. */
const boxConfig = (alias: string, ...lines: string[]): string =>
  [`Host ${alias}`, '    HostName 127.0.0.1', `    Port ${String(port)}`, '    User alice', ...lines.map((line) => `    ${line}`)].join(
    '\n',
  );

describe('choosing the agent key the config names', () => {
  it('fails with a crowded agent when nothing says which key — the setup bites', async () => {
    // Without this, the next test could pass because the server was lenient, not because the
    // right key was offered first.
    const current = session({ config: boxConfig('plain'), knownHosts: scanned, agent: crowdedAgent.socket });
    // Regression (2026-12-23): sshd's "Too many authentication failures" was shown as "the SSH
    // handshake failed", which sent the user looking at algorithms instead of keys.
    expect(await current.outcome('plain')).toEqual({ state: 'failed', reason: 'auth-rejected', failedHop: null });
  });

  it("connects with the crowded agent when nothing is named but ~/.ssh/id_ed25519.pub is the key, as ssh's defaults do", async () => {
    // Regression (2026-12-23): hosts with no IdentityFile failed against an agent holding many
    // keys, while plain `ssh` worked because it tries ~/.ssh/id_* first.
    const home = join(workDir, 'home-defaults');
    mkdirSync(join(home, '.ssh'), { recursive: true });
    writeFileSync(join(home, '.ssh', 'id_ed25519.pub'), `${acceptedPublicLine} alice@example.com\n`);
    for (const [alias, extra] of [['defaults', []], ['defaultsonly', ['IdentitiesOnly yes']]] as const) {
      const current = session({ config: boxConfig(alias, ...extra), knownHosts: scanned, agent: crowdedAgent.socket, homeDir: home });
      expect(await current.outcome(alias)).toEqual({ state: 'connected', reason: null, failedHop: null });
      current.service.shutdown();
    }
  });

  it('connects with the crowded agent when IdentityFile names a .pem with no .pub, with no key loader (Linux)', async () => {
    // Regression (2026-12-23): only the macOS loader worked out a .pem's public half, so
    // elsewhere the key was not put first and the server hung up before reaching it.
    // A throwaway key, written to the test's temporary directory only: the real ssh-keygen
    // has to read a real file.
    const pem = join(workDir, 'linux-style.pem');
    writeFileSync(pem, `${acceptedPrivateKey.trimEnd()}\n`, { mode: 0o600 });
    const current = session({ config: boxConfig('linuxpem', `IdentityFile ${pem}`), knownHosts: scanned, agent: crowdedAgent.socket });
    expect(await current.outcome('linuxpem')).toEqual({ state: 'connected', reason: null, failedHop: null });
    current.service.shutdown();
  });

  it('connects with the same crowded agent once IdentityFile names the key: it is offered first', async () => {
    const current = session({
      config: boxConfig('named', `IdentityFile ${acceptedKeyPath}`),
      knownHosts: scanned,
      agent: crowdedAgent.socket,
    });
    expect(await current.outcome('named')).toEqual({ state: 'connected', reason: null, failedHop: null });
    current.service.shutdown();
  });

  it('connects with IdentitiesOnly, offering that key alone', async () => {
    const current = session({
      config: boxConfig('only', `IdentityFile ${acceptedKeyPath}`, 'IdentitiesOnly yes'),
      knownHosts: scanned,
      agent: crowdedAgent.socket,
    });
    expect(await current.outcome('only')).toEqual({ state: 'connected', reason: null, failedHop: null });
    current.service.shutdown();
  });

  it('says the named key is not in the agent, rather than just "rejected"', async () => {
    const current = session({
      config: boxConfig('missing', `IdentityFile ${acceptedKeyPath}`),
      knownHosts: scanned,
      agent: strangerAgent.socket,
    });
    expect(await current.outcome('missing')).toEqual({ state: 'failed', reason: 'key-not-in-agent', failedHop: null });
  });
});

describe('a named key the agent lacks is loaded, then used (macOS key loader)', () => {
  /** Stands in for /usr/bin/ssh-add reading the key file: adds the key to the REAL agent. */
  function loaderThat(
    adds: boolean,
    derives: Record<string, string> = {},
  ): { loader: KeyLoader; asked: string[][]; missingBefore: string[][]; derived: string[] } {
    const asked: string[][] = [];
    const missingBefore: string[][] = [];
    const derived: string[] = [];
    return {
      asked,
      missingBefore,
      derived,
      loader: {
        publicKeyOf(file) {
          derived.push(file);
          const line = derives[file];
          return Promise.resolve(line === undefined ? null : parsePublicKeyLine(line));
        },
        async load(files, socket, stillMissing) {
          asked.push([...files]);
          missingBefore.push(await stillMissing(files));
          if (adds) {
            execFileSync('ssh-add', ['-q', '-'], {
              env: { ...process.env, SSH_AUTH_SOCK: socket },
              input: `${acceptedPrivateKey.trimEnd()}\n`,
              stdio: ['pipe', 'ignore', 'ignore'],
            });
          }
        },
      },
    };
  }

  it('asks for exactly the key the config names, finds it missing, and connects once it is loaded', async () => {
    const empty = await startAgent(`empty-${String(Date.now())}`);
    const { loader, asked, missingBefore } = loaderThat(true);
    const current = session({
      config: boxConfig('loads', `IdentityFile ${acceptedKeyPath}`),
      knownHosts: scanned,
      agent: empty.socket,
      keyLoader: loader,
    });
    expect(await current.outcome('loads')).toEqual({ state: 'connected', reason: null, failedHop: null });
    expect(asked).toEqual([[acceptedKeyPath]]);
    expect(missingBefore).toEqual([[acceptedKeyPath]]);
    current.service.shutdown();
  });

  it('is not asked again once the agent holds the key', async () => {
    const { loader, missingBefore } = loaderThat(false);
    const current = session({
      config: boxConfig('held', `IdentityFile ${acceptedKeyPath}`),
      knownHosts: scanned,
      agent: goodAgent.socket,
      keyLoader: loader,
    });
    expect(await current.outcome('held')).toEqual({ state: 'connected', reason: null, failedHop: null });
    // The real agent already holds it, so the loader's own check finds nothing to do.
    expect(missingBefore).toEqual([[]]);
    current.service.shutdown();
  });

  it('works out the public half of a key with no .pub (an AWS .pem), then loads and connects', async () => {
    const pem = join(workDir, 'aws-style.pem');
    const empty = await startAgent(`pem-${String(Date.now())}`);
    const { loader, asked, missingBefore, derived } = loaderThat(true, { [pem]: acceptedPublicLine });
    const current = session({
      config: boxConfig('pem', `IdentityFile ${pem}`),
      knownHosts: scanned,
      agent: empty.socket,
      keyLoader: loader,
    });
    expect(await current.outcome('pem')).toEqual({ state: 'connected', reason: null, failedHop: null });
    expect(derived).toEqual([pem]);
    expect(asked).toEqual([[pem]]);
    expect(missingBefore).toEqual([[pem]]);
    current.service.shutdown();
  });

  it('does not ask again for a .pem the agent already holds', async () => {
    const pem = join(workDir, 'aws-style-held.pem');
    const { loader, missingBefore } = loaderThat(false, { [pem]: acceptedPublicLine });
    const current = session({
      config: boxConfig('pemheld', `IdentityFile ${pem}`),
      knownHosts: scanned,
      agent: goodAgent.socket,
      keyLoader: loader,
    });
    expect(await current.outcome('pemheld')).toEqual({ state: 'connected', reason: null, failedHop: null });
    expect(missingBefore).toEqual([[]]);
    current.service.shutdown();
  });

  it('leaves a key whose public half cannot be worked out alone — no prompt on every connect', async () => {
    const pem = join(workDir, 'passphrase-protected.pem');
    const { loader, asked } = loaderThat(true);
    const current = session({
      config: boxConfig('pemlocked', `IdentityFile ${pem}`),
      knownHosts: scanned,
      agent: goodAgent.socket,
      keyLoader: loader,
    });
    expect(await current.outcome('pemlocked')).toEqual({ state: 'connected', reason: null, failedHop: null });
    expect(asked).toEqual([]);
    current.service.shutdown();
  });

  it('still says the key is not in the agent when loading it failed (say, the user cancelled)', async () => {
    const empty = await startAgent(`cancelled-${String(Date.now())}`);
    const { loader } = loaderThat(false);
    const current = session({
      config: boxConfig('cancelled', `IdentityFile ${acceptedKeyPath}`),
      knownHosts: scanned,
      agent: empty.socket,
      keyLoader: loader,
    });
    expect(await current.outcome('cancelled')).toEqual({ state: 'failed', reason: 'key-not-in-agent', failedHop: null });
  });
});

describe('a host that names no key, with the default key not in the agent (RTM F-06a)', () => {
  /** A home whose ~/.ssh/id_ed25519.pub is the key the server accepts; the private half stays out. */
  function defaultsHome(name: string): string {
    const home = join(workDir, name);
    mkdirSync(join(home, '.ssh'), { recursive: true });
    writeFileSync(join(home, '.ssh', 'id_ed25519.pub'), `${acceptedPublicLine} alice@example.com\n`);
    return home;
  }
  /** Stands in for /usr/bin/ssh-add: adds the accepted key to the REAL agent, and records what it was asked. */
  function addingLoader(asked: string[][]): KeyLoader {
    return {
      publicKeyOf: () => Promise.resolve(null),
      async load(files, socket, stillMissing) {
        asked.push([...files]);
        if ((await stillMissing(files)).length > 0) {
          execFileSync('ssh-add', ['-q', '-'], {
            env: { ...process.env, SSH_AUTH_SOCK: socket },
            input: `${acceptedPrivateKey.trimEnd()}\n`,
            stdio: ['pipe', 'ignore', 'ignore'],
          });
        }
      },
    };
  }

  it('says the DEFAULT key is not in the agent, not "the key your config names"', async () => {
    // Regression (2026-12-28): a host failed from belayterm after the computer restarted, while ssh
    // in Terminal worked, and the message pointed at an IdentityFile line that does not exist.
    const current = session({ config: boxConfig('nokey'), knownHosts: scanned, agent: strangerAgent.socket, homeDir: defaultsHome('home-nokey') });
    expect(await current.outcome('nokey')).toEqual({ state: 'failed', reason: 'default-key-not-in-agent', failedHop: null });
    current.service.shutdown();
  });

  it('does not load the default key on its own: only after the user says yes', async () => {
    const asked: string[][] = [];
    const empty = await startAgent(`defaults-quiet-${String(Date.now())}`);
    const current = session({
      config: boxConfig('quiet'),
      knownHosts: scanned,
      agent: empty.socket,
      keyLoader: addingLoader(asked),
      homeDir: defaultsHome('home-quiet'),
    });
    expect(await current.outcome('quiet')).toEqual({ state: 'failed', reason: 'default-key-not-in-agent', failedHop: null });
    expect(asked.flat()).toEqual([]);
    current.service.shutdown();
  });

  it('after "Use my default key" and a yes, loads it with the loader and connects', async () => {
    const asked: string[][] = [];
    const shown: WriteConfirmation[] = [];
    const empty = await startAgent(`defaults-yes-${String(Date.now())}`);
    const home = defaultsHome('home-yes');
    const current = session({
      config: boxConfig('usedefault'),
      knownHosts: scanned,
      agent: empty.socket,
      keyLoader: addingLoader(asked),
      homeDir: home,
      confirmWrite: (request) => {
        shown.push(request);
        return Promise.resolve(true);
      },
    });
    expect(await current.outcome('usedefault')).toEqual({ state: 'failed', reason: 'default-key-not-in-agent', failedHop: null });
    const from = current.events.length;
    expect(await current.service.useDefaultKey('usedefault')).toEqual({ ok: true });
    // The dialog names the file in ~ form; never the private key's contents.
    expect(shown).toEqual([{ kind: 'use-default-key', alias: 'usedefault', files: ['~/.ssh/id_ed25519'] }]);
    await expect.poll(() => current.events.slice(from).find((event) => event.state !== 'connecting')?.state, { timeout: 30_000 }).toBe('connected');
    // Before the yes it was asked for no file; after it, for exactly the default key.
    expect(asked.flat()).toEqual([join(home, '.ssh', 'id_ed25519')]);
    current.service.shutdown();
  });

  it('asks nothing and changes nothing when the user cancels', async () => {
    const asked: string[][] = [];
    const empty = await startAgent(`defaults-no-${String(Date.now())}`);
    const current = session({
      config: boxConfig('declined'),
      knownHosts: scanned,
      agent: empty.socket,
      keyLoader: addingLoader(asked),
      homeDir: defaultsHome('home-no'),
      confirmWrite: () => Promise.resolve(false),
    });
    expect(await current.outcome('declined')).toEqual({ state: 'failed', reason: 'default-key-not-in-agent', failedHop: null });
    expect(await current.service.useDefaultKey('declined')).toEqual({ ok: false, problem: 'cancelled' });
    expect(await current.outcome('declined')).toEqual({ state: 'failed', reason: 'default-key-not-in-agent', failedHop: null });
    expect(asked.flat()).toEqual([]);
    current.service.shutdown();
  });

  it('refuses a host that names its own key, and says so where there is no key loader', async () => {
    const named = session({
      config: boxConfig('ownkey', `IdentityFile ${acceptedKeyPath}`),
      knownHosts: scanned,
      agent: strangerAgent.socket,
      keyLoader: addingLoader([]),
      homeDir: defaultsHome('home-own'),
      confirmWrite: () => Promise.resolve(true),
    });
    await named.service.list();
    expect(await named.service.useDefaultKey('ownkey')).toEqual({ ok: false, problem: 'not-eligible' });
    named.service.shutdown();
    const linux = session({ config: boxConfig('noloader'), knownHosts: scanned, agent: strangerAgent.socket, homeDir: defaultsHome('home-linux'), confirmWrite: () => Promise.resolve(true) });
    await linux.service.list();
    expect(await linux.service.useDefaultKey('noloader')).toEqual({ ok: false, problem: 'cannot-load' });
    linux.service.shutdown();
  });

  it('says there is no default key when ~/.ssh has none with a .pub', async () => {
    const bare = join(workDir, 'home-bare');
    mkdirSync(join(bare, '.ssh'), { recursive: true });
    const current = session({ config: boxConfig('bare'), knownHosts: scanned, agent: strangerAgent.socket, keyLoader: addingLoader([]), homeDir: bare, confirmWrite: () => Promise.resolve(true) });
    await current.service.list();
    expect(await current.service.useDefaultKey('bare')).toEqual({ ok: false, problem: 'no-default-key' });
    current.service.shutdown();
  });
});

describe('ProxyCommand', () => {
  const relay = (pidFile = ''): string =>
    `ProxyCommand "${process.execPath}" "${relayScript}" %h %p ${pidFile === '' ? '' : `"${pidFile}"`}`;

  it('connects through the command, as ssh does', async () => {
    const current = session({ config: boxConfig('proxied', relay()), knownHosts: scanned, agent: goodAgent.socket });
    expect(await current.outcome('proxied')).toEqual({ state: 'connected', reason: null, failedHop: null });
    current.service.shutdown();
  });

  it('still verifies the host key of whatever answers at the other end', async () => {
    const current = session({
      config: boxConfig('proxied', relay()),
      knownHosts: changedKnownHosts(scanned),
      agent: goodAgent.socket,
    });
    expect(await current.outcome('proxied')).toEqual({ state: 'failed', reason: 'host-key-changed', failedHop: null });
    expect(current.events.some((event) => event.state === 'connected')).toBe(false);
  });

  it('reports a command that exits before connecting — a stopped SSM instance looks like this', async () => {
    const current = session({ config: boxConfig('dead', 'ProxyCommand false'), knownHosts: scanned, agent: goodAgent.socket });
    expect(await current.outcome('dead')).toEqual({ state: 'failed', reason: 'proxy-command-failed', failedHop: null });
  });

  it('runs nothing when the command uses a token it does not know', async () => {
    const marker = join(workDir, 'should-not-exist');
    const current = session({
      config: boxConfig('odd', `ProxyCommand touch "${marker}" %Z`),
      knownHosts: scanned,
      agent: goodAgent.socket,
    });
    expect(await current.outcome('odd')).toEqual({ state: 'failed', reason: 'proxy-command-unsupported', failedHop: null });
    expect(existsSync(marker)).toBe(false);
  });

  it('runs nothing for a host whose key is unknown — the check comes first', async () => {
    const pidFile = join(workDir, 'unknown.pid');
    const current = session({ config: boxConfig('proxied', relay(pidFile)), knownHosts: '', agent: goodAgent.socket });
    expect((await current.outcome('proxied')).reason).toBe('host-key-unknown');
    expect(existsSync(pidFile)).toBe(false);
  });

  it('ends the command when the host is disconnected', async () => {
    const pidFile = join(workDir, 'relay.pid');
    const current = session({ config: boxConfig('proxied', relay(pidFile)), knownHosts: scanned, agent: goodAgent.socket });
    expect((await current.outcome('proxied')).state).toBe('connected');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const alive = (): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true);
    current.service.disconnect('proxied');
    await expect.poll(alive, { timeout: 10_000 }).toBe(false);
  });
});

describe('tmux sessions (phase 3), on the real server', () => {
  /** What alice's tmux says, asked inside the container: an observation the app did not make. */
  async function tmuxOnServer(...args: string[]): Promise<string> {
    const { stdout } = await run('docker', ['exec', '-u', 'alice', container, 'tmux', ...args]).catch(
      (error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }),
    );
    return stdout;
  }

  async function connected(): Promise<Session> {
    const ssh = session({ knownHosts: scanned, agent: goodAgent.socket });
    expect(await ssh.outcome('box')).toEqual({ state: 'connected', reason: null, failedHop: null });
    return ssh;
  }

  it('says "not connected" for a host that is not, and contacts nothing', async () => {
    const ssh = session({ knownHosts: scanned, agent: goodAgent.socket });
    await ssh.service.list();
    expect(await ssh.service.listSessions('box')).toEqual({ ok: false, problem: 'not-connected' });
    expect(ssh.events).toEqual([]);
  });

  it('lists no sessions, without calling it a failure, where tmux has never run', async () => {
    const ssh = await connected();
    try {
      expect(await ssh.service.listSessions('box')).toEqual({ ok: true, sessions: [] });
    } finally {
      ssh.service.shutdown();
    }
  });

  it('starts a detached session that is really there, and lists it', async () => {
    const ssh = await connected();
    try {
      const result = await ssh.service.createSession('box', 'dev' as SessionName);
      expect(result.ok).toBe(true);
      const dev = result.ok ? result.sessions.find((listed) => listed.name === 'dev') : undefined;
      expect(dev).toMatchObject({ name: 'dev', windows: 1, attachedClients: 0 });
      expect(dev?.id).toMatch(/^\$\d+$/);
      expect(await tmuxOnServer('list-sessions', '-F', '#{session_name}')).toContain('dev');
    } finally {
      ssh.service.shutdown();
    }
  });

  // Owner 2026-12-26: a session started in a folder, over real ssh into a real tmux. The
  // folder's name holds a space, a quote, $( ) and #( ): only bytes on stdin, never syntax.
  it('starts a session in the folder given, and refuses one that is not there', async () => {
    const folder = "proj it's $(id) #(id)";
    await run('docker', ['exec', '-u', 'alice', container, 'mkdir', '-p', `/home/alice/${folder}`]);
    const ssh = await connected();
    try {
      const made = await ssh.service.createSession('box', 'infolder' as SessionName, `~/${folder}` as SessionFolder);
      expect(made.ok).toBe(true);
      expect(made.ok && made.sessions.find((listed) => listed.name === 'infolder')?.folder).toBe(`~/${folder}`);
      expect((await tmuxOnServer('display', '-p', '-t', 'infolder', '#{pane_current_path}')).trim()).toBe(`/home/alice/${folder}`);
      expect(await ssh.service.createSession('box', 'nowhere' as SessionName, '~/no such folder' as SessionFolder)).toEqual({
        ok: false,
        problem: 'no-such-folder',
      });
      expect(await tmuxOnServer('list-sessions', '-F', '#{session_name}')).not.toContain('nowhere');
      await tmuxOnServer('kill-session', '-t', 'infolder');
    } finally {
      ssh.service.shutdown();
    }
  });

  it('refuses a second session with the same name', async () => {
    const ssh = await connected();
    try {
      expect(await ssh.service.createSession('box', 'dev' as SessionName)).toEqual({
        ok: false,
        problem: 'session-exists',
      });
    } finally {
      ssh.service.shutdown();
    }
  });

  it('renames a session on the server, by its id, and refuses a name another has', async () => {
    const ssh = await connected();
    try {
      const made = await ssh.service.createSession('box', 'scratch' as SessionName);
      const id = made.ok ? made.sessions.find((listed) => listed.name === 'scratch')?.id : undefined;
      expect(id).toMatch(/^\$\d+$/);
      const renamed = await ssh.service.setSessionName('box', id!, 'scratch-2' as SessionName);
      expect(renamed.ok && renamed.sessions.find((listed) => listed.id === id)?.name).toBe('scratch-2');
      expect(await tmuxOnServer('list-sessions', '-F', '#{session_name}')).toContain('scratch-2');
      expect(await ssh.service.setSessionName('box', id!, 'dev' as SessionName)).toEqual({
        ok: false,
        problem: 'session-exists',
      });
      await tmuxOnServer('kill-session', '-t', '=scratch-2');
    } finally {
      ssh.service.shutdown();
    }
  });

  it('keeps the session when belayterm disconnects, and shows it again on reconnect', async () => {
    // The promise made to the user: sessions live on the server, so closing the app loses nothing.
    const first = await connected();
    first.service.disconnect('box');
    first.service.shutdown();
    // run() rejects on a non-zero exit; tmuxOnServer would swallow it and pass regardless.
    await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'has-session', '-t', '=dev']);

    const second = await connected();
    try {
      const listed = await second.service.listSessions('box');
      expect(listed.ok && listed.sessions.map((each) => each.name)).toContain('dev');
    } finally {
      second.service.shutdown();
    }
  });

  it('shows a session started somewhere else, with its windows and its attached state', async () => {
    await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'new-session', '-d', '-s', 'elsewhere']);
    await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'new-window', '-t', 'elsewhere']);
    // A name only -u lists correctly when the ssh session has no UTF-8 locale, as here.
    await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'new-session', '-d', '-s', 'ünï']);
    const ssh = await connected();
    try {
      const listed = await ssh.service.listSessions('box');
      const sessions = listed.ok ? listed.sessions : [];
      expect(sessions.find((each) => each.name === 'elsewhere')?.windows).toBe(2);
      expect(sessions.map((each) => each.name)).toContain('ünï');
    } finally {
      ssh.service.shutdown();
    }
  });

  it('hints each window: an idle shell, a busy program, a failed one (DESIGN §5), through the real script', async () => {
    const tmux = (...args: string[]): Promise<unknown> => run('docker', ['exec', '-u', 'alice', container, 'tmux', ...args]);
    await tmux('new-session', '-d', '-s', 'agents', '-n', 'shell');
    await tmux('new-window', '-t', 'agents', '-n', 'busy', 'while :; do echo tick; sleep 1; done');
    // remain-on-exit is a window option, set on this window alone (globally it would keep the
    // windows other tests kill); the sleep gives it time to be set before the exit.
    await tmux('new-window', '-t', 'agents', '-n', 'broke', 'sleep 2; exit 4');
    await tmux('set-option', '-w', '-t', 'agents:broke', 'remain-on-exit', 'on');
    const ssh = await connected();
    try {
      await expect
        .poll(
          async () => {
            const listed = await ssh.service.listSessions('box');
            const agents = listed.ok ? listed.sessions.find((each) => each.name === 'agents') : undefined;
            return agents === undefined ? null : [agents.agentStatus, agents.windowStatuses.map((window) => window.status)];
          },
          // The shell needs a moment to print its first prompt.
          { timeout: 15_000, interval: 500 },
        )
        .toEqual(['failed', ['idle-shell', 'running', 'failed']]);
    } finally {
      ssh.service.shutdown();
      await tmux('kill-session', '-t', '=agents').catch(() => undefined);
    }
  });

  it('takes an agent at its own word, over the real connection (DESIGN §5, Asking the agent itself)', async () => {
    const sh = (script: string): Promise<unknown> => run('docker', ['exec', '-u', 'alice', '-e', 'HOME=/home/alice', container, 'sh', '-c', script]);
    // Stands in for Claude Code where its installer puts it, off the PATH. Being a script, it is
    // `sh` to tmux, as a Claude started by a wrapper script is.
    await sh(`mkdir -p ~/.local/bin && cat > ~/.local/bin/claude <<"EOF"
#!/bin/sh
if [ "$1 $2" = "agents --json" ]; then exec cat "$HOME/agents.json"; fi
echo "[{\\"pid\\":$$,\\"status\\":\\"waiting\\",\\"waitingFor\\":\\"permission prompt\\"}]" > "$HOME/agents.json"
while :; do sleep 1; done
EOF
chmod +x ~/.local/bin/claude`);
    await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'new-session', '-d', '-s', 'asks', '/home/alice/.local/bin/claude']);
    const ssh = await connected();
    try {
      await expect
        .poll(
          async () => {
            const listed = await ssh.service.listSessions('box');
            return listed.ok ? listed.sessions.find((each) => each.name === 'asks')?.windowStatuses.map(({ windowId: _id, ...rest }) => rest) : listed;
          },
          { timeout: 15_000, interval: 500 },
        )
        .toEqual([{ status: 'awaiting-you', agent: true, reported: true, asks: 'permission' }]);
    } finally {
      ssh.service.shutdown();
      await sh('tmux kill-session -t "=asks"; rm -f ~/.local/bin/claude ~/agents.json');
    }
  });

  it('says tmux is not installed when it is not — and runs nothing in its place', async () => {
    await run('docker', ['exec', container, 'mv', '/usr/bin/tmux', '/usr/bin/tmux.away']);
    const ssh = await connected();
    try {
      expect(await ssh.service.listSessions('box')).toEqual({ ok: false, problem: 'tmux-not-installed' });
      expect(await ssh.service.createSession('box', 'other' as SessionName)).toEqual({
        ok: false,
        problem: 'tmux-not-installed',
      });
    } finally {
      ssh.service.shutdown();
      await run('docker', ['exec', container, 'mv', '/usr/bin/tmux.away', '/usr/bin/tmux']);
    }
  });
});

describe('pasting a picture (owner 2026-12-26), over real sshd', () => {
  it('saves the bytes in ~/.belayterm/pastes, private to alice, and answers the path there', async () => {
    const ssh = session({ knownHosts: scanned, agent: goodAgent.socket });
    expect(await ssh.outcome('box')).toEqual({ state: 'connected', reason: null, failedHop: null });
    try {
      // Every byte value, twice: nothing on the way may treat the picture as text.
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from([...Array(256).keys()]), Buffer.from([...Array(256).keys()])]);
      const name = 'paste-20261226-090507-0a1b2c3d';
      const result = await ssh.service.savePastedImage('box', png, name);
      expect(result).toEqual({ ok: true, path: `${HOME}/.belayterm/pastes/${name}.png` });
      // Checked inside the container: an observation the app did not make.
      const sum = await run('docker', ['exec', container, 'sh', '-c', `sha256sum ${HOME}/.belayterm/pastes/${name}.png; stat -c %a ${HOME}/.belayterm/pastes ${HOME}/.belayterm/pastes/${name}.png`]);
      const [line = '', dirMode = '', fileMode = ''] = sum.stdout.trim().split('\n');
      expect(line.split(' ')[0]).toBe(createHash('sha256').update(png).digest('hex'));
      // Who may read and write: owner only. The leading setgid digit (2700) is inherited from
      // the server's home folder and gives no one access, so only the last three are compared.
      expect([dirMode.slice(-3), fileMode.slice(-3)]).toEqual(['700', '600']);
      // The same name again is refused, never written over.
      expect(await ssh.service.savePastedImage('box', Buffer.from('other'), name)).toEqual({ ok: false, problem: 'failed' });
    } finally {
      ssh.service.shutdown();
    }
  });
});

describe('approval cards (RTM F-71), through real sshd to real tmux', () => {
  /*
   * A window shows Claude Code's permission prompt exactly as recorded from Claude Code 2.1.355
   * (test/fixtures/agents/), and then reads ONE raw byte and writes it down in hex. So what
   * reached the program is observed inside the container, not taken from the app.
   */
  const SHOWN = readFileSync(new URL('../fixtures/agents/claude-code-2.1.355-bash-prompt.txt', import.meta.url), 'utf8');
  const asAlice = (...args: string[]): Promise<{ stdout: string }> => run('docker', ['exec', '-u', 'alice', container, ...args]);

  async function promptWindow(name: string): Promise<string> {
    const local = join(mkdtempSync(join(tmpdir(), 'belayterm-prompt-')), `${name}.prompt`);
    writeFileSync(local, SHOWN);
    await run('docker', ['cp', local, `${container}:/tmp/${name}.prompt`]);
    await run('docker', ['exec', container, 'chmod', '644', `/tmp/${name}.prompt`]);
    const script = `cat /tmp/${name}.prompt; stty raw -echo; dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d ' ' > /tmp/${name}.key; stty sane; sleep 600`;
    await asAlice('tmux', 'new-session', '-d', '-s', name, '-x', '100', '-y', '50', 'sh', '-c', script);
    for (let tries = 0; tries < 50; tries += 1) {
      const screen = (await asAlice('tmux', 'capture-pane', '-p', '-t', `=${name}:`)).stdout;
      if (screen.includes('esc to cancel')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return (await asAlice('tmux', 'display', '-p', '-t', `=${name}:`, '#{window_id}')).stdout.trim();
  }
  const keyReceived = async (name: string): Promise<string> => {
    for (let tries = 0; tries < 30; tries += 1) {
      const { stdout } = await asAlice('sh', '-c', `cat /tmp/${name}.key 2>/dev/null || true`);
      if (stdout.trim() !== '') return stdout.trim();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return '';
  };

  it('reads the question, presses "1" to approve and Esc to deny, and nothing for a card that no longer matches', async () => {
    const ssh = session({ knownHosts: scanned, agent: goodAgent.socket });
    expect(await ssh.outcome('box')).toEqual({ state: 'connected', reason: null, failedHop: null });
    try {
      const approvals = createApprovals({
        readWindow: (id, windowId, lines) => ssh.service.readWindow(id, windowId, lines),
        sendPromptKey: (id, windowId, key) => ssh.service.sendPromptKey(id, windowId, key),
        confirmDestructive: () => Promise.resolve(false),
      });
      const yes = await promptWindow('approve');
      const no = await promptWindow('deny');

      const card = await approvals.read('box', yes);
      if (!card.ok || card.prompt === null) throw new Error(`no card: ${JSON.stringify(card)}`);
      expect(card.prompt).toMatchObject({ agent: 'Claude Code', command: 'touch /tmp/belayterm-probe-yes', risk: 'normal' });

      // The same question in another window: its card is not valid here, and nothing is pressed.
      expect(await approvals.answer('box', no, card.prompt.fingerprint, 'approve')).toEqual({ ok: false, problem: 'changed' });
      expect(await keyReceived('deny')).toBe('');

      expect(await approvals.answer('box', yes, card.prompt.fingerprint, 'approve')).toEqual({ ok: true });
      expect(await keyReceived('approve')).toBe('31');

      const other = await approvals.read('box', no);
      if (!other.ok || other.prompt === null) throw new Error('no card');
      expect(await approvals.answer('box', no, other.prompt.fingerprint, 'deny')).toEqual({ ok: true });
      expect(await keyReceived('deny')).toBe('1b');
    } finally {
      await asAlice('tmux', 'kill-session', '-t', '=approve').catch(() => undefined);
      await asAlice('tmux', 'kill-session', '-t', '=deny').catch(() => undefined);
      ssh.service.shutdown();
    }
  });
});

describe('attaching to a session (phase 4), through real sshd to real tmux', () => {
  async function tmuxOnServer(...args: string[]): Promise<string> {
    const { stdout } = await run('docker', ['exec', '-u', 'alice', container, 'tmux', ...args]).catch(
      (error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }),
    );
    return stdout;
  }

  interface Attached {
    ssh: Session;
    registry: AttachmentRegistry;
    attachId: string;
    events: AttachEvent[];
    /** Everything the terminal of `windowId` has been given since its last reset, as text. */
    screen(windowId: string): string;
    windows(): AttachedWindow[];
    ended(): AttachEndReason | null;
  }

  async function attach(sessionName: string): Promise<Attached> {
    const ssh = session({ knownHosts: scanned, agent: goodAgent.socket });
    expect(await ssh.outcome('box')).toEqual({ state: 'connected', reason: null, failedHop: null });
    const listed = await ssh.service.listSessions('box');
    const target = listed.ok ? listed.sessions.find((each) => each.name === sessionName) : undefined;
    expect(target).toBeDefined();
    const events: AttachEvent[] = [];
    const registry = new AttachmentRegistry(ssh.service, (event) => events.push(event));
    const opened = await registry.open('box', target?.id ?? '');
    expect(opened.ok).toBe(true);
    const attachId = opened.ok ? opened.attachId : '';
    const decoder = new TextDecoder();
    return {
      ssh,
      registry,
      attachId,
      events,
      screen: (windowId) => {
        let text = '';
        for (const event of events) {
          if ((event.kind === 'output' || event.kind === 'reset') && event.windowId === windowId) {
            text = (event.kind === 'reset' ? '' : text) + decoder.decode(event.data);
          }
        }
        return text;
      },
      windows: () => {
        const last = events.filter((event) => event.kind === 'windows').at(-1);
        return last?.kind === 'windows' ? last.windows : [];
      },
      ended: () => {
        const last = events.find((event) => event.kind === 'ended');
        return last?.kind === 'ended' ? last.reason : null;
      },
    };
  }

  beforeAll(async () => {
    await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'new-session', '-d', '-s', 'work', '-x', '80', '-y', '24']);
  });

  it('shows the session as it is, carries keystrokes to it, and its output back', async () => {
    const it4 = await attach('work');
    try {
      await expect.poll(() => it4.windows().length, { timeout: 10_000 }).toBe(1);
      const window = it4.windows()[0];
      expect(window).toMatchObject({ active: true, panes: 1 });
      const windowId = window?.id ?? '';
      // The first thing a tab gets is the screen as tmux has it, so it never starts blank.
      await expect.poll(() => it4.events.some((event) => event.kind === 'reset' && event.windowId === windowId), {
        timeout: 10_000,
      }).toBe(true);

      it4.registry.get(it4.attachId)?.input(windowId, 'echo "typed-$((6*7))-here"\r');
      // The shell evaluated it, so this came back from the pane, not as an echo of our input.
      await expect.poll(() => it4.screen(windowId), { timeout: 10_000 }).toContain('typed-42-here');
    } finally {
      it4.registry.detachAll();
      it4.ssh.service.shutdown();
    }
  });

  it('opens and kills a window in the real session, and the tabs follow', async () => {
    const it4 = await attach('work');
    try {
      await expect.poll(() => it4.windows().length, { timeout: 10_000 }).toBe(1);
      it4.registry.get(it4.attachId)?.newWindow();
      await expect.poll(() => it4.windows().length, { timeout: 10_000 }).toBe(2);
      expect(await tmuxOnServer('list-windows', '-t', '=work', '-F', '#{window_id}')).toMatch(/@\d+\n@\d+/);

      const added = it4.windows().find((window) => window.active);
      expect(added).toBeDefined();
      it4.registry.get(it4.attachId)?.killWindow(added?.id ?? '');
      await expect.poll(() => it4.windows().length, { timeout: 10_000 }).toBe(1);
      expect((await tmuxOnServer('list-windows', '-t', '=work', '-F', '#{window_id}')).trim().split('\n')).toHaveLength(1);
      expect(it4.ended()).toBeNull();
    } finally {
      it4.registry.detachAll();
      it4.ssh.service.shutdown();
    }
  });

  it('renames a window in the real session — tmux has the name, and the tab follows', async () => {
    const it4 = await attach('work');
    try {
      await expect.poll(() => it4.windows().length, { timeout: 10_000 }).toBe(1);
      const windowId = it4.windows()[0]?.id ?? '';
      it4.registry.get(it4.attachId)?.renameWindow(windowId, 'api server-1.2_x');
      await expect.poll(() => it4.windows()[0]?.name, { timeout: 10_000 }).toBe('api server-1.2_x');
      expect((await tmuxOnServer('list-windows', '-t', '=work', '-F', '#{window_name}|#{automatic-rename}')).trim()).toBe(
        'api server-1.2_x|0',
      );
    } finally {
      it4.registry.detachAll();
      it4.ssh.service.shutdown();
    }
  });

  it('keeps a journal on the server when asked, which outlives the detach, and stops it (phase 7c)', async () => {
    await run('docker', ['exec', '-u', 'alice', container, 'sh', '-c', 'mkdir -p /tmp/proj']);
    await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'new-session', '-d', '-s', 'journalled', '-c', '/tmp/proj']);
    const journal = (attached: Attached): unknown => {
      const last = attached.events.filter((event) => event.kind === 'journal').at(-1);
      return last?.kind === 'journal' ? last.journal : null;
    };
    const onServer = (script: string): Promise<string> =>
      run('docker', ['exec', '-u', 'alice', container, 'sh', '-c', script]).then(
        ({ stdout }) => stdout,
        () => '',
      );
    const it7 = await attach('journalled');
    try {
      await expect.poll(() => journal(it7), { timeout: 10_000 }).toEqual({ on: false, recording: 0, panes: 1 });
      it7.registry.get(it7.attachId)?.setJournal(true);
      await expect.poll(() => journal(it7), { timeout: 10_000 }).toEqual({ on: true, recording: 1, panes: 1 });
      const windowId = it7.windows()[0]?.id ?? '';
      it7.registry.get(it7.attachId)?.input(windowId, 'echo "journal-$((6*7))-entry"\r');
      await expect
        .poll(() => onServer('cat /tmp/proj/.belayterm/journal/journalled-0.0-*.log'), { timeout: 10_000 })
        .toContain('journal-42-entry');
      expect(await onServer('stat -c %a /tmp/proj/.belayterm/journal /tmp/proj/.belayterm/journal/*.log')).toMatch(
        /^700\n600\n$/,
      );
      it7.registry.detachAll();
      // Detached: tmux still writes it.
      await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'send-keys', '-t', '=journalled:', 'echo after-detach', 'Enter']);
      await expect
        .poll(() => onServer('cat /tmp/proj/.belayterm/journal/journalled-0.0-*.log'), { timeout: 10_000 })
        .toContain('after-detach');
    } finally {
      it7.ssh.service.shutdown();
    }
    const again = await attach('journalled');
    try {
      await expect.poll(() => journal(again), { timeout: 10_000 }).toEqual({ on: true, recording: 1, panes: 1 });
      again.registry.get(again.attachId)?.setJournal(false);
      await expect.poll(() => journal(again), { timeout: 10_000 }).toEqual({ on: false, recording: 0, panes: 1 });
      expect(await tmuxOnServer('show-hooks', '-t', '=journalled')).not.toContain('pipe-pane');
    } finally {
      again.registry.detachAll();
      again.ssh.service.shutdown();
      await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'kill-session', '-t', '=journalled']);
    }
  });

  it('a small window does not shrink a session a bigger one shows, can fit it on request, and takes over when alone (RTM F-29)', async () => {
    await tmuxOnServer('new-session', '-d', '-s', 'shared', '-x', '100', '-y', '30');
    const options = async (): Promise<string> =>
      (await tmuxOnServer('show-options', '-t', 'shared')) + (await tmuxOnServer('show-options', '-w', '-t', 'shared:')) + (await tmuxOnServer('show-options', '-g')) + (await tmuxOnServer('show-options', '-gw'));
    const optionsBefore = await options();
    const seen = new Set<string>();
    const size = async (): Promise<string> => {
      const now = (await tmuxOnServer('list-windows', '-t', 'shared', '-F', '#{window_width}x#{window_height}')).trim();
      seen.add(now);
      return now;
    };
    const big = await attach('shared');
    const small = await attach('shared');
    const smallOne = small.registry.get(small.attachId);
    const biggerSeen = (): boolean | null => {
      const last = small.events.filter((event) => event.kind === 'sizing').at(-1);
      return last?.kind === 'sizing' ? last.biggerElsewhere : null;
    };
    try {
      big.registry.get(big.attachId)?.resize(200, 50);
      await expect.poll(size, { timeout: 10_000 }).toBe('200x50');

      seen.clear();
      smallOne?.resize(80, 24);
      await expect.poll(biggerSeen, { timeout: 10_000 }).toBe(true);
      await expect.poll(() => small.windows()[0]?.columns, { timeout: 10_000 }).toBe(200);
      // Working in the small window must not take the size either.
      smallOne?.input(small.windows()[0]?.id ?? '', 'echo hello\r');
      smallOne?.resize(90, 24);
      smallOne?.selectWindow(small.windows()[0]?.id ?? '');
      for (let look = 0; look < 5; look += 1) {
        await size();
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect([...seen]).toEqual(['200x50']);

      smallOne?.fitHere();
      await expect.poll(size, { timeout: 10_000 }).toBe('90x24');
      // The bigger window changes size: it is somebody's again, and the small one gives way.
      big.registry.get(big.attachId)?.resize(180, 45);
      await expect.poll(size, { timeout: 10_000 }).toBe('180x45');
      smallOne?.resize(85, 24);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await size()).toBe('180x45');

      big.registry.detachAll();
      await expect.poll(size, { timeout: 15_000 }).toBe('85x24');
      await expect.poll(biggerSeen, { timeout: 15_000 }).toBe(false);
      // Nothing was set on the server or the session to do it.
      expect(optionsBefore).toContain('window-size latest');
      expect(await options()).toBe(optionsBefore);
    } finally {
      for (const each of [big, small]) {
        each.registry.detachAll();
        each.ssh.service.shutdown();
      }
      await tmuxOnServer('kill-session', '-t', 'shared');
    }
  });

  it('detaching leaves the session running on the server', async () => {
    // The promise CLAUDE.md makes: a close affordance that defaults to detach loses nothing.
    const it4 = await attach('work');
    try {
      await expect.poll(() => it4.windows().length, { timeout: 10_000 }).toBe(1);
      expect(await tmuxOnServer('list-clients', '-t', '=work', '-F', '#{client_control_mode}')).toContain('1');
      it4.registry.detachAll();
      await expect.poll(() => it4.ended(), { timeout: 10_000 }).toBe('detached');
      await expect.poll(() => tmuxOnServer('list-clients', '-t', '=work', '-F', '#{client_control_mode}'), {
        timeout: 10_000,
      }).not.toContain('1');
      // run() rejects on a non-zero exit, so this fails if the session is gone.
      await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'has-session', '-t', '=work']);
      expect(it4.registry.get(it4.attachId)).toBeUndefined();
    } finally {
      it4.ssh.service.shutdown();
    }
  });

  it('says the session ended when someone else kills it', async () => {
    await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'new-session', '-d', '-s', 'doomed']);
    const it4 = await attach('doomed');
    try {
      await expect.poll(() => it4.windows().length, { timeout: 10_000 }).toBe(1);
      await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'kill-session', '-t', '=doomed']);
      await expect.poll(() => it4.ended(), { timeout: 10_000 }).toBe('session-ended');
    } finally {
      it4.registry.detachAll();
      it4.ssh.service.shutdown();
    }
  });

  it('kill session, asked for, ends it on the server too', async () => {
    await run('docker', ['exec', '-u', 'alice', container, 'tmux', 'new-session', '-d', '-s', 'scratch']);
    const it4 = await attach('scratch');
    try {
      await expect.poll(() => it4.windows().length, { timeout: 10_000 }).toBe(1);
      it4.registry.get(it4.attachId)?.killSession();
      await expect.poll(() => it4.ended(), { timeout: 10_000 }).toBe('killed');
      const exists = (): Promise<string> =>
        run('docker', ['exec', '-u', 'alice', container, 'tmux', 'has-session', '-t', '=scratch']).then(
          () => 'there',
          () => 'gone',
        );
      await expect.poll(exists, {
        timeout: 10_000,
      }).toBe('gone');
    } finally {
      it4.ssh.service.shutdown();
    }
  });
});

/*
 * Trust on first use, against a real sshd (DESIGN §6; approved 2026-12-23). The key belayterm
 * shows must be the one `ssh-keygen` reports for the server, nothing is written without the
 * user's yes, and what is written makes the next connection succeed — read back from disk.
 */
describe('trusting a new server, with the user saying so', () => {
  function trustSession(answer: boolean): {
    service: HostService;
    events: HostStateEvent[];
    asked: WriteConfirmation[];
    knownHostsFile: string;
  } {
    const home = mkdtempSync(join(tmpdir(), 'belayterm-trust-'));
    const knownHostsFile = join(home, '.ssh', 'known_hosts');
    const events: HostStateEvent[] = [];
    const asked: WriteConfirmation[] = [];
    const service = createHostService({
      files: configFiles(['Host box', '    HostName 127.0.0.1', `    Port ${String(port)}`, '    User alice'].join('\n')),
      environment: { ...environment, homeDir: home },
      notify: (event) => events.push(event),
      confirmWrite: (request) => {
        asked.push(request);
        return Promise.resolve(answer);
      },
      transport: {
        loadKnownHosts: () => readKnownHosts([knownHostsFile]),
        agentSocket: () => goodAgent.socket,
        readyTimeoutMs: 20_000,
      },
    });
    return { service, events, asked, knownHostsFile };
  }

  async function settled(events: HostStateEvent[], from: number): Promise<HostStateEvent> {
    let found: HostStateEvent | undefined;
    await expect
      .poll(() => (found = events.slice(from).find((event) => event.state !== 'connecting')) !== undefined, {
        timeout: 40_000,
        interval: 50,
      })
      .toBe(true);
    return found as HostStateEvent;
  }

  /** What `ssh-keygen -lf` says the server's keys are: the user's way to check. */
  const scannedFingerprints = (): string[] =>
    execFileSync('ssh-keygen', ['-lf', '-'], { input: scanned, encoding: 'utf8' })
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => line.split(' ')[1] ?? '');

  it("shows ssh-keygen's own fingerprint, records it only on yes, and then connects", async () => {
    const current = trustSession(true);
    await current.service.list();
    current.service.connect('box');
    expect((await settled(current.events, 0)).reason).toBe('host-key-unknown');

    // Connecting contacted nothing; looking the key up is the user's separate step.
    const offered = await current.service.lookUpHostKey('box');
    expect(offered).not.toBeNull();
    expect(scannedFingerprints()).toContain(offered?.fingerprint);

    const from = current.events.length;
    expect(await current.service.trustHostKey('box', offered?.fingerprint ?? '')).toBe(true);
    expect(current.asked).toEqual([
      expect.objectContaining({ kind: 'trust-key', alias: 'box', fingerprint: offered?.fingerprint }),
    ]);
    expect((await settled(current.events, from)).state).toBe('connected');

    // One line, as `ssh` writes it, which `ssh-keygen -F` finds again.
    const written = readFileSync(current.knownHostsFile, 'utf8');
    expect(written.trim().split('\n')).toHaveLength(1);
    const found = execFileSync('ssh-keygen', ['-F', `[127.0.0.1]:${String(port)}`, '-f', current.knownHostsFile], {
      encoding: 'utf8',
    });
    expect(found).toContain(`[127.0.0.1]:${String(port)}`);
    current.service.shutdown();
  });

  it('writes nothing when the user says no', async () => {
    const current = trustSession(false);
    await current.service.list();
    current.service.connect('box');
    await settled(current.events, 0);
    const offered = await current.service.lookUpHostKey('box');
    expect(await current.service.trustHostKey('box', offered?.fingerprint ?? '')).toBe(false);
    expect(current.asked).toHaveLength(1);
    expect(existsSync(current.knownHostsFile)).toBe(false);
  });

  it("refuses a fingerprint other than the one shown, without even asking", async () => {
    const current = trustSession(true);
    await current.service.list();
    current.service.connect('box');
    await settled(current.events, 0);
    await current.service.lookUpHostKey('box');
    expect(await current.service.trustHostKey('box', `SHA256:${'A'.repeat(43)}`)).toBe(false);
    expect(current.asked).toEqual([]);
    expect(existsSync(current.knownHostsFile)).toBe(false);
  });

  it('never offers a CHANGED key: there is nothing to trust, only a block', async () => {
    const current = trustSession(true);
    mkdirSync(join(current.knownHostsFile, '..'), { recursive: true });
    const changed = changedKnownHosts(scanned).replace(/^127\.0\.0\.1/gm, `[127.0.0.1]:${String(port)}`);
    writeFileSync(current.knownHostsFile, `${changed}\n`);
    await current.service.list();
    current.service.connect('box');
    expect((await settled(current.events, 0)).reason).toBe('host-key-changed');
    expect(await current.service.lookUpHostKey('box')).toBeNull();
    expect(readFileSync(current.knownHostsFile, 'utf8')).toBe(`${changed}\n`);
  });
});

describe('a host that is not there', () => {
  it('is offline, not failed, when nothing is listening', async () => {
    const hostLine = `[127.0.0.1]:${String(closedPort)} ${scanned.split('\n').find((line) => line.includes('ssh-ed25519'))?.split(' ').slice(1).join(' ') ?? ''}`;
    const current = session({ knownHosts: hostLine, agent: goodAgent.socket });
    expect(await current.outcome('nothing-listening')).toEqual({ state: 'offline', reason: 'refused', failedHop: null });
  });

  it('goes offline when an established connection is cut, and keeps trying by itself (phase 7f)', async () => {
    // LAST: this kills the container every other test depends on.
    const current = session({ knownHosts: scanned, agent: goodAgent.socket });
    expect((await current.outcome('box')).state).toBe('connected');
    const from = current.events.length;
    await run('docker', ['kill', container]);
    await expect
      .poll(() => current.events[from], { timeout: 30_000, interval: 100 })
      .toEqual({ id: 'box', state: 'offline', reason: 'reconnecting', failedHop: null });
    // The first retry is due 2 s later; with nothing there it fails and goes back to waiting.
    await expect
      .poll(() => current.events.slice(from + 1).some((event) => event.state === 'connecting'), {
        timeout: 30_000,
        interval: 100,
      })
      .toBe(true);
    await expect
      .poll(() => current.events.at(-1), { timeout: 40_000, interval: 100 })
      .toEqual({ id: 'box', state: 'offline', reason: 'reconnecting', failedHop: null });
    expect(current.events.slice(from).filter((event) => event.state === 'connected')).toEqual([]);
    // Disconnect is how the user says "stop trying".
    current.service.disconnect('box');
    expect(current.events.at(-1)?.state).toBe('idle');
  });
});
