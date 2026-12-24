/**
 * The ssh-config reader, checked against a real OpenSSH.
 *
 * `test/fixtures/ssh-home/expected/` holds what `ssh -G <alias>` printed for the fixture
 * config, captured by `capture.sh` and never edited by hand. Every assertion below that says
 * "agrees with OpenSSH" compares against those files — not against what the man page says, and
 * not against what the author of the parser believed. Three of the cases in the fixture were
 * written with the wrong expectation and corrected by the capture; that is the point of it.
 *
 * CLAUDE.md: "tmux output parsing must be tested against real fixtures … not hand-written
 * strings." The same standard is applied here, for the same reason.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { loadUserConfig, type ConfigTree } from '../../src/main/ssh/config-load';
import {
  listHosts,
  parseProxyJump,
  resolveHost,
  type ResolvedHost,
} from '../../src/main/ssh/config-resolve';
import { matchesPattern, matchesPatternList } from '../../src/main/ssh/config-syntax';
import {
  FIXTURE_HOME,
  FIXTURE_ROOT,
  capturedAliases,
  capturedOutput,
  fixtureEnvironment,
  fixtureFiles,
} from '../helpers/ssh-home';

const environment = fixtureEnvironment();
let tree: ConfigTree;

beforeAll(async () => {
  const loaded = await loadUserConfig(fixtureFiles, environment);
  expect(loaded.problem).toBeNull();
  tree = loaded.tree;
});

const resolve = (alias: string): ResolvedHost => resolveHost(tree, alias, environment);

/** `ssh -G` prints IdentityFile with its tilde intact; the resolver expands it. */
const expandTilde = (path: string): string =>
  path.startsWith('~/') ? `${FIXTURE_HOME}/${path.slice(2)}` : path;

function agentAsPrinted(host: ResolvedHost): string | undefined {
  switch (host.identityAgent.kind) {
    case 'none':
      return 'none';
    case 'socket':
      return host.identityAgent.path;
    default:
      return undefined;
  }
}

/**
 * Where belayterm is MEANT to disagree with OpenSSH. Each entry is a decision, not a bug:
 * `Match exec` runs a shell command and this app never runs one out of a config file
 * (CLAUDE.md, security rules). The price is stated rather than hidden — the host is flagged.
 */
const DELIBERATE_DIVERGENCES: Readonly<Record<string, readonly string[]>> = {
  'exec-host': ['user'],
  'exec-port': ['user'],
};

describe('the capture', () => {
  it('came from a real OpenSSH', () => {
    const version = readFileSync(join(FIXTURE_ROOT, 'expected', 'OPENSSH_VERSION'), 'utf8');
    expect(version).toMatch(/^OpenSSH_\d+\.\d+/);
  });

  it('covers every alias it was asked about', () => {
    const aliases = capturedAliases();
    expect(aliases.length).toBeGreaterThan(25);
    for (const alias of aliases) {
      const output = capturedOutput(alias);
      // An empty capture would make every comparison below pass against nothing.
      expect(output.get('hostname'), `${alias}: no hostname captured`).toHaveLength(1);
      expect(output.get('user'), `${alias}: no user captured`).toHaveLength(1);
      expect(output.get('port'), `${alias}: no port captured`).toHaveLength(1);
    }
  });

  it('names no host outside the documented placeholders', () => {
    // CLAUDE.md: example.com, 10.0.0.x, alice. repo-hygiene.test.ts scans .ts and .md; the
    // fixture config and its captured output are neither, so they are held to it here.
    const allowed = /^(?:[a-z0-9-]+\.)*example\.(?:com|org|net)$|^10\.0\.0\.\d{1,3}$|^[a-z0-9-]+$/;
    for (const alias of capturedAliases()) {
      const hostname = capturedOutput(alias).get('hostname')?.[0] ?? '';
      expect(allowed.test(hostname), `${alias} resolves to "${hostname}"`).toBe(true);
    }
  });
});

describe('resolving a host agrees with OpenSSH', () => {
  const aliases = capturedAliases();

  it.each(aliases)('%s: HostName, User and Port', (alias) => {
    const expected = capturedOutput(alias);
    const actual = resolve(alias);
    const skip = DELIBERATE_DIVERGENCES[alias] ?? [];

    expect(actual.hostName).toBe(expected.get('hostname')?.[0]);
    expect(String(actual.port)).toBe(expected.get('port')?.[0]);
    if (!skip.includes('user')) {
      expect(actual.user).toBe(expected.get('user')?.[0]);
    }
  });

  it.each(aliases)('%s: IdentityFile, in order', (alias) => {
    const expected = (capturedOutput(alias).get('identityfile') ?? []).map(expandTilde);
    expect(resolve(alias).identityFiles).toEqual(expected);
  });

  it.each(aliases)('%s: IdentitiesOnly', (alias) => {
    expect(resolve(alias).identitiesOnly ? 'yes' : 'no').toBe(capturedOutput(alias).get('identitiesonly')?.[0]);
  });

  it('has a host where IdentitiesOnly is yes, so the check above is not all "no"', () => {
    expect(aliases.filter((alias) => capturedOutput(alias).get('identitiesonly')?.[0] === 'yes')).not.toEqual([]);
  });

  it.each(aliases)('%s: IdentityAgent', (alias) => {
    const printed = capturedOutput(alias).get('identityagent')?.[0];
    // OpenSSH prints the literal SSH_AUTH_SOCK for "use the environment", which is also what
    // it does when the option is absent.
    const expected = printed === 'SSH_AUTH_SOCK' ? undefined : printed;
    expect(agentAsPrinted(resolve(alias))).toBe(expected);
  });

  it.each(aliases)('%s: ProxyJump and ProxyCommand', (alias) => {
    const expected = capturedOutput(alias);
    const actual = resolve(alias);

    const printedJump = expected.get('proxyjump')?.[0];
    // OpenSSH re-prints the last hop as user@[host]:port, so the two are compared as parsed
    // hops rather than as strings.
    expect(actual.proxyJump).toEqual(printedJump === undefined ? null : parseProxyJump(printedJump));
    expect(actual.proxyJumpInvalid).toBe(false);
    expect(actual.proxyCommand).toBe(expected.get('proxycommand')?.[0] ?? null);
  });
});

describe('the sharp edges the fixture was built to cut on', () => {
  it('lets an Include at the top of the file beat the block written below it', () => {
    // conf.d/20-second.conf says "Host web / Port 9999" and is read first. The main file's
    // own "Port 2222" loses. Reading includes last would get this exactly backwards.
    expect(capturedOutput('web').get('port')).toEqual(['9999']);
    expect(resolve('web').port).toBe(9999);
  });

  it('takes the first value from duplicate Host blocks and fills the rest from the second', () => {
    const dup = resolve('dup');
    expect(dup.hostName).toBe('first.example.com');
    expect(dup.user).toBe('deploy');
    expect(dup.port).toBe(2200);
  });

  it('restores the including block after an Include inside a Host block', () => {
    // extra/staged.conf opens "Host other-in-include" and then sets HostName. That line must
    // not leak into `staged`, and the Port written AFTER the Include must still apply to it.
    const staged = resolve('staged');
    expect(staged.hostName).toBe('staged');
    expect(staged.user).toBe('deploy');
    expect(staged.port).toBe(2400);
  });

  it('honours a negated pattern as a veto', () => {
    expect(resolve('app1.internal.example.com').proxyJump).toEqual([
      { host: 'bastion', user: null, port: null },
    ]);
    // Matches *.internal.example.com, and is vetoed by !bastion.internal.example.com.
    expect(resolve('bastion.internal.example.com').proxyJump).toBeNull();
  });

  it('keeps a ProxyJump chain in dialling order', () => {
    expect(resolve('deep').proxyJump).toEqual([
      { host: 'bastion', user: null, port: null },
      { host: '10.0.0.20', user: 'alice', port: 2200 },
    ]);
  });

  it('lets whichever of ProxyJump and ProxyCommand comes first shut out the other', () => {
    expect(resolve('both').proxyJump).toBeNull();
    expect(resolve('both').proxyCommand).toBe('nc %h %p');
    expect(resolve('jump-then-command').proxyCommand).toBeNull();
    expect(resolve('jump-then-command').proxyJump).not.toBeNull();
  });

  it('keeps the whole rest of the line as a ProxyCommand, quotes and # included', () => {
    expect(resolve('legacy').proxyCommand).toBe(
      'ssh -W %h:%p "bastion"   # not a comment: part of the command',
    );
  });

  it('runs the second pass that Match final asks for, without overriding the first', () => {
    const late = resolve('late');
    expect(late.proxyJump).toEqual([{ host: 'bastion', user: null, port: null }]);
    expect(late.user).toBe('alice');
  });
});

describe('Match exec is never evaluated', () => {
  it.each(Object.keys(DELIBERATE_DIVERGENCES))('%s is flagged rather than guessed at', (alias) => {
    const actual = resolve(alias);
    // OpenSSH ran `true`, matched, and took User from the block.
    expect(capturedOutput(alias).get('user')).toEqual(['execuser']);
    // belayterm did not run it, so the block did not apply — and it says so.
    expect(actual.user).toBe('alice');
    expect(actual.skippedMatch).toBe(true);
  });

  it('flags nothing when the rest of the Match line rules the host out anyway', () => {
    // "Match host exec.example.com exec …" cannot apply to web, with or without the exec.
    for (const alias of ['web', 'db', 'bastion', 'deep']) {
      expect(resolve(alias).skippedMatch, alias).toBe(false);
    }
  });

  it('is the only divergence', () => {
    expect(Object.keys(DELIBERATE_DIVERGENCES).sort()).toEqual(['exec-host', 'exec-port']);
  });
});

describe('the host list', () => {
  it('is every literal Host name, in file order, once each', () => {
    expect(listHosts(tree, environment).map((host) => host.alias)).toEqual([
      // conf.d/*.conf is included at the top of the file, so its hosts come first.
      'included',
      'web',
      'db',
      'alpha',
      'beta',
      'dup',
      'direct.internal.example.com',
      'bastion',
      'app1.internal.example.com',
      'app2.internal.example.com',
      'bastion.internal.example.com',
      'deep',
      'inner',
      'uri-jump',
      'loop-a',
      'loop-b',
      'via-legacy',
      'second-hop',
      'keys-only',
      'keys-default',
      'legacy',
      'both',
      'jump-then-command',
      'agent-custom',
      'agent-none',
      'agent-env',
      'staged',
      'mh',
      'exec-host',
      'exec-port',
      'late',
    ]);
  });

  it('leaves out patterns, which describe a set of hosts rather than one', () => {
    const aliases = listHosts(tree, environment).map((host) => host.alias);
    expect(aliases.some((alias) => /[*?!]/.test(alias))).toBe(false);
  });

  it('leaves out a name whose only Host line OpenSSH would never match', () => {
    // "Host other-in-include" lives in a file included from inside "Host staged". For any
    // other alias that Include is inert, so the row would carry none of its settings.
    expect(capturedOutput('other-in-include').get('hostname')).toEqual(['other-in-include']);
    expect(listHosts(tree, environment).map((host) => host.alias)).not.toContain('other-in-include');
  });

  it('leaves out a host stranded by an Include written under another Host block', () => {
    // conf.d/10-first.conf ends with an Include, but the line sits under "Host included", so
    // it is conditional on THAT host. OpenSSH gives `nested` none of nested/deep.conf — the
    // capture shows the bare alias and not nested.example.com. A classic way to lose a host;
    // listing it anyway would offer a row that connects somewhere the user did not write.
    expect(capturedOutput('nested').get('hostname')).toEqual(['nested']);
    expect(resolve('nested').hostName).toBe('nested');
    expect(listHosts(tree, environment).map((host) => host.alias)).not.toContain('nested');
  });

  it('resolves each listed host exactly as it resolves the alias alone', () => {
    for (const host of listHosts(tree, environment)) {
      expect(host).toEqual(resolve(host.alias));
    }
  });
});

describe('a config that is not there', () => {
  it('is an empty list, not a problem', async () => {
    const elsewhere = { ...environment, homeDir: '/home/nobody' };
    const loaded = await loadUserConfig(fixtureFiles, elsewhere);
    expect(loaded.problem).toBeNull();
    expect(listHosts(loaded.tree, elsewhere)).toEqual([]);
  });

  it('is reported when it exists but must not be trusted', async () => {
    const loaded = await loadUserConfig(
      { ...fixtureFiles, read: () => Promise.resolve({ ok: false, reason: 'unsafe-permissions' }) },
      environment,
    );
    expect(loaded.problem).toBe('unsafe-permissions');
    expect(loaded.tree.entries).toEqual([]);
  });
});

/*
 * Hand-written inputs, deliberately: the subject here is the wildcard matcher itself, and its
 * worst case is not something a captured config would ever contain.
 */
describe('wildcard patterns', () => {
  it('treat * and ? as OpenSSH does and nothing else as special', () => {
    expect(matchesPattern('web.example.com', '*.example.com')).toBe(true);
    expect(matchesPattern('example.com', '*.example.com')).toBe(false);
    expect(matchesPattern('10.0.0.51', '10.0.0.5?')).toBe(true);
    expect(matchesPattern('10.0.0.5', '10.0.0.5?')).toBe(false);
    expect(matchesPattern('a.b', 'a[.]b')).toBe(false);
    expect(matchesPattern('', '*')).toBe(true);
  });

  it('never match on negations alone', () => {
    expect(matchesPatternList('web', ['!db'])).toBe(false);
    expect(matchesPatternList('web', ['*', '!db'])).toBe(true);
    expect(matchesPatternList('db', ['*', '!db'])).toBe(false);
  });

  it('stay fast on a pattern built to backtrack', () => {
    const started = performance.now();
    expect(matchesPattern('a'.repeat(5000), `${'*a'.repeat(200)}b`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
