/**
 * main/host-files.ts: the one module that writes to ~/.ssh (approved 2026-12-23). What it
 * accepts, the exact text it writes, and what that text means to the REAL `ssh` and
 * `ssh-keygen`: a block that our own parser likes but OpenSSH reads differently would be
 * worse than no Add host at all.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import { utils } from 'ssh2';
import { afterEach, describe, expect, it } from 'vitest';

import type { NewHost } from '@shared/ipc';

import {
  appendKnownHost,
  asNewHost,
  checkNewHost,
  configBlocks,
  editableHosts,
  hostBlock,
  hostKeyFingerprint,
  includesBelaytermConfig,
  INCLUDE_LINE,
  parsePastedHost,
  rewriteHost,
  sshPaths,
  writeNewHost,
} from '../../src/main/host-files';
import { listHosts, resolveHost } from '../../src/main/ssh/config-resolve';
import { diskConfigFiles, loadUserConfig } from '../../src/main/ssh/config-load';
import { checkHostKey, parseKnownHosts } from '../../src/main/ssh/known-hosts';

const base: NewHost = {
  template: 'plain',
  alias: 'web1',
  hostName: '10.0.0.42',
  user: 'alice',
  port: null,
  identityFile: null,
  jumpHost: null,
  region: null,
  profile: null,
  project: null,
  zone: null,
};

const EXAMPLES: Record<string, NewHost> = {
  plain: { ...base, port: 2222, identityFile: '~/.ssh/id_ed25519' },
  jump: { ...base, template: 'jump', alias: 'db1', hostName: '10.0.0.50', jumpHost: 'bastion' },
  'aws-ssm': {
    ...base,
    template: 'aws-ssm',
    alias: 'my-ec2',
    hostName: 'i-0123456789abcdef0',
    user: 'ubuntu',
    region: 'ap-southeast-2',
    profile: 'my-profile',
  },
  'gcp-iap': {
    ...base,
    template: 'gcp-iap',
    alias: 'my-gce',
    hostName: 'my-instance',
    project: 'my-project-123',
    zone: 'australia-southeast1-a',
  },
};

const homes: string[] = [];
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'belayterm-home-'));
  homes.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of homes.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});


/**
 * Windows has no POSIX mode bits: Node reports every file as 0o666 there (first Windows CI
 * run, 0.1.6), and ~/.ssh is guarded by the user profile's ACL instead. Everything else these
 * tests check, they check on Windows too.
 */
function expectMode(path: string, mode: number): void {
  if (process.platform !== 'win32') {
    expect(statSync(path).mode & 0o777).toBe(mode);
  }
}

describe('checking a new host', () => {
  it.each(Object.entries(EXAMPLES))('accepts a good %s host', (_name, host) => {
    expect(checkNewHost(host, new Set())).toEqual({});
  });

  it('refuses a name already in the config, in any case', () => {
    expect(checkNewHost(base, new Set(['WEB1'])).alias).toMatch(/already/);
  });

  it.each([
    ['alias', { alias: 'web 1' }],
    ['alias', { alias: '*' }],
    ['alias', { alias: '-oProxyCommand=x' }],
    ['hostName', { hostName: '-oProxyCommand=touch /tmp/x' }],
    ['hostName', { hostName: '10.0.0.1 evil' }],
    ['hostName', { hostName: '10.0.0.1\n    ProxyCommand touch /tmp/x' }],
    ['user', { user: 'alice\nProxyCommand x' }],
    ['user', { user: '-l' }],
    ['port', { port: 0 }],
    ['port', { port: 70000 }],
    ['port', { port: 22.5 }],
    ['identityFile', { identityFile: 'id_ed25519' }],
    ['identityFile', { identityFile: '~/.ssh/my key' }],
    ['identityFile', { identityFile: '~/.ssh/%u' }],
    ['identityFile', { identityFile: '~/.ssh/$(touch x)' }],
    ['jumpHost', { jumpHost: 'bastion' }],
  ] as const)('refuses a bad %s: %j', (field, change) => {
    expect(checkNewHost({ ...base, ...change }, new Set())[field]).toBeDefined();
  });

  it("refuses a field the template does not use, so nothing unchecked can ride along", () => {
    expect(checkNewHost({ ...base, region: 'ap-southeast-2' }, new Set()).region).toBeDefined();
    expect(checkNewHost({ ...EXAMPLES['aws-ssm']!, port: 2222 }, new Set()).port).toBeDefined();
  });

  it('checks each cloud field', () => {
    const aws = EXAMPLES['aws-ssm']!;
    expect(checkNewHost({ ...aws, hostName: 'web1' }, new Set()).hostName).toBeDefined();
    expect(checkNewHost({ ...aws, region: 'Sydney' }, new Set()).region).toBeDefined();
    expect(checkNewHost({ ...aws, profile: 'a b' }, new Set()).profile).toBeDefined();
    expect(checkNewHost({ ...aws, profile: null }, new Set())).toEqual({});
    const gcp = EXAMPLES['gcp-iap']!;
    expect(checkNewHost({ ...gcp, project: 'X' }, new Set()).project).toBeDefined();
    expect(checkNewHost({ ...gcp, zone: 'sydney' }, new Set()).zone).toBeDefined();
  });

  it('takes the shape of a NewHost from IPC and nothing else', () => {
    expect(asNewHost(base)).toEqual(base);
    expect(asNewHost({ ...base, extra: 1 })).toBeNull();
    expect(asNewHost({ ...base, template: 'shell' })).toBeNull();
    expect(asNewHost({ ...base, port: '22' })).toBeNull();
    expect(asNewHost({ ...base, proxyCommand: 'touch /tmp/x' })).toBeNull();
    expect(asNewHost(null)).toBeNull();
    expect(asNewHost([base])).toBeNull();
  });
});

describe('the block it writes', () => {
  it('is exactly the documented template', () => {
    expect(hostBlock(EXAMPLES['aws-ssm']!)).toBe(
      [
        'Host my-ec2',
        '    HostName i-0123456789abcdef0',
        '    User ubuntu',
        '    ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region ap-southeast-2 --profile my-profile',
        '',
      ].join('\n'),
    );
    expect(hostBlock(base)).toBe('Host web1\n    HostName 10.0.0.42\n    User alice\n');
  });

  /*
   * The real OpenSSH reads each block: what `ssh -G` resolves is what belayterm's own
   * resolver resolves. (ssh -G only parses; it connects to nothing and runs nothing.)
   */
  it.each(Object.entries(EXAMPLES))('means to the real ssh what it means to belayterm: %s', (_name, host) => {
    const dir = home();
    const file = join(dir, 'config');
    writeFileSync(file, hostBlock(host), { mode: 0o600 });
    const resolved = execFileSync('ssh', ['-F', file, '-G', host.alias], { encoding: 'utf8' });
    const value = (key: string): string | undefined =>
      resolved
        // Windows' OpenSSH prints CRLF (first Windows CI run, 0.1.6).
        .split(/\r?\n/)
        .find((line) => line.startsWith(`${key} `))
        ?.slice(key.length + 1);
    expect(value('hostname')).toBe(host.hostName);
    expect(value('user')).toBe(host.user);
    expect(value('port')).toBe(String(host.port ?? 22));
    if (host.jumpHost !== null) {
      expect(value('proxyjump')).toBe(host.jumpHost);
    }
    if (host.template === 'aws-ssm') {
      expect(value('proxycommand')).toContain('aws ssm start-session --target %h');
    }
    if (host.identityFile !== null) {
      expect(resolved).toContain(`identityfile ${host.identityFile}`);
    }
  });

  it.each(Object.entries(EXAMPLES))('reads back through a paste as the same fields: %s', (_name, host) => {
    expect(parsePastedHost(hostBlock(host))).toEqual({ ok: true, host });
  });
});

describe('reading a pasted block', () => {
  it("takes the block out of an AI's answer, words around the code fence and all", () => {
    const pasted = ['Here you go:', '', '```ssh-config', hostBlock(EXAMPLES['jump']!), '```', '', 'Then run ssh db1.'].join('\r\n');
    expect(parsePastedHost(pasted)).toEqual({ ok: true, host: EXAMPLES['jump'] });
    // Without a fence, words are not config: refused with a reason, not guessed at.
    expect(parsePastedHost(`Here you go:\n${hostBlock(EXAMPLES['jump']!)}`).ok).toBe(false);
  });

  it.each([
    ['an arbitrary ProxyCommand', 'Host x\n  HostName 10.0.0.1\n  User alice\n  ProxyCommand nc %h %p'],
    ['a ProxyCommand that runs more', 'Host x\n  HostName i-0123456789abcdef0\n  User a\n  ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region ap-southeast-2; touch /tmp/x'],
    ['a shell wrapper', 'Host x\n  HostName i-0123456789abcdef0\n  User a\n  ProxyCommand sh -c "aws ssm start-session --target %h"'],
    ['LocalCommand', 'Host x\n  HostName 10.0.0.1\n  User alice\n  LocalCommand touch /tmp/x'],
    ['PermitLocalCommand', 'Host x\n  HostName 10.0.0.1\n  PermitLocalCommand yes'],
    ['two hosts', 'Host a\n  HostName 10.0.0.1\nHost b\n  HostName 10.0.0.2'],
    ['a wildcard', 'Host *\n  User alice'],
    ['Match', 'Match exec "touch /tmp/x"\n  User alice'],
    ['Include', 'Host x\n  Include /etc/passwd'],
    ['a repeated keyword', 'Host x\n  HostName 10.0.0.1\n  HostName 10.0.0.2'],
  ])('refuses %s, saying why', (_label, text) => {
    const result = parsePastedHost(text);
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.problem).not.toBe('');
  });

  it('turns ProxyJump into the jump template', () => {
    const result = parsePastedHost('Host db1\n  HostName 10.0.0.50\n  User alice\n  ProxyJump alice@10.0.0.1:2222');
    expect(result.ok && result.host.template).toBe('jump');
    expect(result.ok && result.host.jumpHost).toBe('alice@10.0.0.1:2222');
  });
});

describe('writing to ~/.ssh', () => {
  const now = new Date('2026-12-23T09:30:00Z');

  it('on a machine with no ~/.ssh, makes it 0700 and both files 0600, with the Include on top', async () => {
    const paths = sshPaths(home());
    expect(await writeNewHost(paths, base, now)).toEqual({ backup: false });
    expectMode(paths.dir, 0o700);
    expectMode(paths.config, 0o600);
    expectMode(paths.belayterm, 0o600);
    expect(readFileSync(paths.config, 'utf8')).toContain(INCLUDE_LINE);
    expect(readFileSync(paths.belayterm, 'utf8')).toContain(hostBlock(base));
  });

  it("keeps the user's config byte for byte under the Include, with a backup of the original", async () => {
    const dir = home();
    const paths = sshPaths(dir);
    mkdirSync(paths.dir, { mode: 0o700 });
    const original = '# mine\r\nHost box\n    HostName 10.0.0.10\n\tUser bob   # trailing\n\nHost *\n  ServerAliveInterval 30\n';
    writeFileSync(paths.config, original, { mode: 0o640 });
    chmodSync(paths.config, 0o640);
    expect(await writeNewHost(paths, base, now)).toEqual({ backup: true });

    const after = readFileSync(paths.config, 'utf8');
    expect(after.endsWith(original)).toBe(true);
    expect(after.slice(0, after.length - original.length)).toContain(`${INCLUDE_LINE}\n`);
    expectMode(paths.config, 0o640);
    const backups = readdirSync(paths.dir).filter((name) => name.startsWith('config.belayterm-backup-'));
    expect(backups).toEqual(['config.belayterm-backup-20261223-093000']);
    expect(readFileSync(join(paths.dir, backups[0]!), 'utf8')).toBe(original);
    expect(existsSync(`${paths.config}.belayterm-new`)).toBe(false);
  });

  it('adds the Include once, and appends each later host', async () => {
    const paths = sshPaths(home());
    await writeNewHost(paths, base, now);
    const config = readFileSync(paths.config, 'utf8');
    await writeNewHost(paths, EXAMPLES['jump']!, now);
    expect(readFileSync(paths.config, 'utf8')).toBe(config);
    const ours = readFileSync(paths.belayterm, 'utf8');
    expect(ours).toContain(hostBlock(base));
    expect(ours).toContain(hostBlock(EXAMPLES['jump']!));
  });

  it('does not count an Include below a Host line, where it would apply to that host only', () => {
    expect(includesBelaytermConfig(`${INCLUDE_LINE}\nHost a\n`)).toBe(true);
    expect(includesBelaytermConfig(`Host a\n  User x\n${INCLUDE_LINE}\n`)).toBe(false);
    expect(includesBelaytermConfig('Include ~/.ssh/belayterm.conf\n')).toBe(true);
    expect(includesBelaytermConfig(null)).toBe(false);
  });

  it("is read back by belayterm's own loader: the new host is listed and resolved", async () => {
    const dir = home();
    const paths = sshPaths(dir);
    mkdirSync(paths.dir, { mode: 0o700 });
    writeFileSync(paths.config, 'Host box\n    HostName 10.0.0.10\n', { mode: 0o600 });
    await writeNewHost(paths, EXAMPLES['aws-ssm']!, now);
    const environment = { homeDir: dir, localUser: 'alice', env: {}, path: posix };
    const loaded = await loadUserConfig(diskConfigFiles, environment);
    expect(loaded.problem).toBeNull();
    expect(listHosts(loaded.tree, environment).map((host) => host.alias)).toEqual(['my-ec2', 'box']);
    expect(resolveHost(loaded.tree, 'my-ec2', environment).proxyCommand).toContain('aws ssm start-session');
  });
});

// RTM F-12b: editing and removing a host belayterm added. One block of belayterm.conf, with a
// backup; everything else in the file kept byte for byte; ~/.ssh/config never rewritten.
describe('editing a host belayterm added', () => {
  const now = new Date('2026-12-24T10:00:00Z');
  const handWritten =
    '# Hosts added in belayterm.\n\nHost web1\n    HostName 10.0.0.42\n    User alice\n\n# my note about db\nHost db1\n    HostName 10.0.0.50\n    User alice\n    LocalForward 5432 localhost:5432\n\nHost a b\n    User alice\n\nHost last\n    HostName 10.0.0.9\n    User bob';
  function setUp(own = handWritten): ReturnType<typeof sshPaths> {
    const paths = sshPaths(home());
    mkdirSync(paths.dir, { mode: 0o700 });
    writeFileSync(paths.config, `${INCLUDE_LINE}\n\nHost mine\n    HostName 10.0.0.1\n`, { mode: 0o600 });
    writeFileSync(paths.belayterm, own, { mode: 0o600 });
    return paths;
  }

  it('finds each block, and leaves blank and comment lines between them outside', () => {
    const blocks = configBlocks(handWritten);
    expect(blocks.map((block) => block.alias)).toEqual(['web1', 'db1', null, 'last']);
    expect(handWritten.slice(blocks[0]!.start, blocks[0]!.end)).toBe('Host web1\n    HostName 10.0.0.42\n    User alice\n');
    expect(handWritten.slice(blocks[3]!.start, blocks[3]!.end)).toBe('Host last\n    HostName 10.0.0.9\n    User bob');
  });

  it('offers only blocks it can read back field for field, named once', async () => {
    const paths = setUp(`${handWritten}\n\nHost web1\n    HostName 10.0.0.43\n    User alice\n`);
    // web1 twice, db1 has a line the form cannot show, "a b" names two hosts.
    expect([...(await editableHosts(paths)).keys()]).toEqual(['last']);
    const clean = setUp();
    expect(await editableHosts(clean)).toEqual(
      new Map([
        ['web1', { ...base, alias: 'web1', hostName: '10.0.0.42', user: 'alice' }],
        ['last', { ...base, alias: 'last', hostName: '10.0.0.9', user: 'bob' }],
      ]),
    );
  });

  it('offers nothing when ~/.ssh/config does not include belayterm.conf first', async () => {
    const paths = setUp();
    writeFileSync(paths.config, `Host mine\n    HostName 10.0.0.1\n${INCLUDE_LINE}\n`);
    expect((await editableHosts(paths)).size).toBe(0);
    await expect(rewriteHost(paths, 'web1', null, now)).rejects.toThrow();
    expect(readFileSync(paths.belayterm, 'utf8')).toBe(handWritten);
  });

  it('replaces one block, keeps every other byte, and backs the file up first', async () => {
    const paths = setUp();
    const config = readFileSync(paths.config, 'utf8');
    const edited: NewHost = { ...base, alias: 'web1', hostName: '10.0.0.99', user: 'alice', port: 2200 };
    expect(await rewriteHost(paths, 'web1', edited, now)).toEqual({ backup: `${paths.belayterm}.belayterm-backup-20261224-100000` });
    const after = readFileSync(paths.belayterm, 'utf8');
    expect(after).toBe(handWritten.replace('Host web1\n    HostName 10.0.0.42\n    User alice\n', hostBlock(edited)));
    expect(readFileSync(`${paths.belayterm}.belayterm-backup-20261224-100000`, 'utf8')).toBe(handWritten);
    expect(readFileSync(paths.config, 'utf8')).toBe(config);
    expectMode(paths.belayterm, 0o600);
    expect(existsSync(`${paths.belayterm}.belayterm-new`)).toBe(false);
  });

  it('edits the last block of a file with no final newline, and can rename the host', async () => {
    const paths = setUp();
    await rewriteHost(paths, 'last', { ...base, alias: 'renamed', hostName: '10.0.0.9', user: 'bob' }, now);
    const after = readFileSync(paths.belayterm, 'utf8');
    expect(after.endsWith('\n\nHost renamed\n    HostName 10.0.0.9\n    User bob\n')).toBe(true);
    expect([...(await editableHosts(paths)).keys()]).toEqual(['web1', 'renamed']);
  });

  it('removes one block and the blank lines after it, and nothing else', async () => {
    const paths = setUp();
    await rewriteHost(paths, 'web1', null, now);
    expect(readFileSync(paths.belayterm, 'utf8')).toBe(handWritten.replace('Host web1\n    HostName 10.0.0.42\n    User alice\n\n', ''));
  });

  it('refuses, changing nothing, a block it cannot edit', async () => {
    const paths = setUp();
    await expect(rewriteHost(paths, 'db1', null, now)).rejects.toThrow();
    await expect(rewriteHost(paths, 'nope', null, now)).rejects.toThrow();
    expect(readFileSync(paths.belayterm, 'utf8')).toBe(handWritten);
    expect(readdirSync(paths.dir).some((name) => name.includes('backup'))).toBe(false);
  });

  it('never writes over an earlier backup', async () => {
    const paths = setUp();
    writeFileSync(`${paths.belayterm}.belayterm-backup-20261224-100000`, 'older');
    await expect(rewriteHost(paths, 'web1', null, now)).rejects.toThrow();
    expect(readFileSync(paths.belayterm, 'utf8')).toBe(handWritten);
    expect(readFileSync(`${paths.belayterm}.belayterm-backup-20261224-100000`, 'utf8')).toBe('older');
  });
});

describe('trusting a key', () => {
  const pair = utils.generateKeyPairSync('ed25519');
  const blob = Buffer.from(pair.public.trim().split(/\s+/)[1] ?? '', 'base64');

  it("prints the fingerprint exactly as ssh-keygen does", () => {
    const fromKeygen = execFileSync('ssh-keygen', ['-lf', '-'], { input: `${pair.public}\n`, encoding: 'utf8' }).split(' ')[1];
    expect(hostKeyFingerprint(blob)).toBe(fromKeygen);
  });

  it('appends one line that makes the key trusted, on its own line, and keeps what was there', async () => {
    const paths = sshPaths(home());
    mkdirSync(paths.dir, { mode: 0o700 });
    // Another key, generated here; no key text is committed (repo-hygiene.test.ts).
    const otherLine = `10.0.0.1 ${utils.generateKeyPairSync('ed25519').public.trim().split(/\s+/).slice(0, 2).join(' ')}`;
    writeFileSync(paths.knownHosts, otherLine, { mode: 0o600 });
    await appendKnownHost(paths, '10.0.0.42', 2222, 'ssh-ed25519', blob);
    const text = readFileSync(paths.knownHosts, 'utf8');
    expect(text.split('\n').filter((line) => line !== '')).toHaveLength(2);
    expect(text.startsWith(`${otherLine}\n`)).toBe(true);
    expect(checkHostKey(parseKnownHosts(text), '10.0.0.42', 2222, { keyType: 'ssh-ed25519', key: blob })).toBe('trusted');
    // And the real ssh-keygen finds it under the name ssh uses for a non-22 port.
    expect(execFileSync('ssh-keygen', ['-F', '[10.0.0.42]:2222', '-f', paths.knownHosts], { encoding: 'utf8' })).toContain(
      '[10.0.0.42]:2222',
    );
  });

  it('creates known_hosts 0600 when there is none', async () => {
    const paths = sshPaths(home());
    await appendKnownHost(paths, '10.0.0.42', 22, 'ssh-ed25519', blob);
    expectMode(paths.knownHosts, 0o600);
    expect(readFileSync(paths.knownHosts, 'utf8').startsWith('10.0.0.42 ssh-ed25519 ')).toBe(true);
  });
});
