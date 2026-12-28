/**
 * From a host to the list of machines to dial, using the same captured fixture config as the
 * parser tests. The chains here are the part of ProxyJump that `ssh -G` cannot show — it
 * prints the option and stops — so the expected routes are stated by hand, from what
 * `ssh -J` does: the first hop brings its own jumps, later hops are reached through the one
 * before them.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { loadUserConfig, type ConfigFiles, type ConfigTree } from '../../src/main/ssh/config-load';
import { resolveHost } from '../../src/main/ssh/config-resolve';
import { defaultKeysWithPub, planRoute, withDefaultKeys, type RoutePlan } from '../../src/main/ssh/route';
import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';

const environment = fixtureEnvironment();
let tree: ConfigTree;

beforeAll(async () => {
  tree = (await loadUserConfig(fixtureFiles, environment)).tree;
});

const plan = (alias: string): RoutePlan =>
  planRoute(alias, (name) => resolveHost(tree, name, environment));

/** `user@host:port` per hop — compact enough to read a four-hop chain at a glance. */
function dialled(alias: string): string[] {
  const route = plan(alias);
  if (!route.ok) {
    throw new Error(`no route: ${route.reason}`);
  }
  return route.hops.map((hop) => `${hop.user}@${hop.hostName}:${String(hop.port)}`);
}

describe('a route', () => {
  it('is the host alone when nothing says otherwise', () => {
    expect(dialled('web')).toEqual(['alice@web.example.com:9999']);
  });

  it('puts the jump host first and the destination last', () => {
    expect(dialled('app1.internal.example.com')).toEqual([
      'alice@bastion.example.com:2022',
      'ops@app1.internal.example.com:22',
    ]);
  });

  it('is direct for the host that opted out with ProxyJump none', () => {
    expect(dialled('direct.internal.example.com')).toEqual(['ops@direct.internal.example.com:22']);
  });

  it('follows a list in order, applying the user and port written in it', () => {
    expect(dialled('deep')).toEqual([
      'alice@bastion.example.com:2022',
      // "alice@10.0.0.20:2200" in the list; no Host block of its own, so "Match localuser …
      // host 10.0.0.5?" does not apply and the rest comes from "Host *".
      'alice@10.0.0.20:2200',
      'alice@10.0.0.30:22',
    ]);
  });

  it('expands a jump host that is itself behind jump hosts', () => {
    expect(dialled('inner')).toEqual([
      'alice@bastion.example.com:2022',
      'alice@10.0.0.20:2200',
      'alice@10.0.0.30:22',
      'alice@10.0.0.40:22',
    ]);
  });

  it('takes each hop\'s agent from that hop\'s own config', () => {
    const route = plan('app1.internal.example.com');
    expect(route.ok && route.hops.map((hop) => hop.agent.kind)).toEqual(['default', 'default']);
    const custom = plan('agent-custom');
    expect(custom.ok && custom.hops[0]?.agent).toEqual({
      kind: 'socket',
      path: '/home/alice/.agent/custom.sock',
    });
  });

  it('names every hop as the config spells it, so a failure can say where', () => {
    const route = plan('inner');
    expect(route.ok && route.hops.map((hop) => hop.name)).toEqual([
      'bastion',
      '10.0.0.20',
      'deep',
      'inner',
    ]);
  });
});

describe('ProxyCommand', () => {
  it('reaches a host with one THROUGH its command — one hop, carrying the raw command', () => {
    const route = plan('legacy');
    expect(route.ok && route.hops).toMatchObject([
      { name: 'legacy', hostName: 'legacy.example.com', proxyCommand: 'ssh -W %h:%p "bastion"   # not a comment: part of the command' },
    ]);
  });

  it('never routes around the command: no other hop is added, and none is dialled directly', () => {
    // The dangerous failure: dropping the proxy and dialling the destination anyway would
    // send the connection somewhere the user's config says it must not go directly. The
    // command is on the only hop, so the transport cannot reach the host without it.
    for (const alias of ['legacy', 'both']) {
      const route = plan(alias);
      expect(route.ok && route.hops.length).toBe(1);
      expect(route.ok && route.hops[0]?.proxyCommand).not.toBeNull();
    }
  });

  it('lets the first one of ProxyCommand and ProxyJump win, as ssh does', () => {
    // `both` names the command first, so its ProxyJump is never consulted.
    const route = plan('both');
    expect(route.ok && route.hops.map((hop) => [hop.name, hop.proxyCommand])).toEqual([['both', 'nc %h %p']]);
  });

  it('honours the FIRST jump hop\'s own command, and only on that hop', () => {
    const route = plan('via-legacy');
    expect(route.ok && route.hops.map((hop) => [hop.name, hop.proxyCommand !== null])).toEqual([
      ['legacy', true],
      ['via-legacy', false],
    ]);
  });
});

describe('a route that is refused before anything is dialled', () => {
  it('ignores a LATER hop\'s own proxy, exactly as ssh -J does', () => {
    expect(dialled('second-hop')).toEqual([
      'alice@bastion.example.com:2022',
      'alice@legacy.example.com:22',
      'alice@10.0.0.63:22',
    ]);
  });

  it('refuses a loop instead of following it', () => {
    expect(plan('loop-a')).toMatchObject({ ok: false, reason: 'proxy-jump-loop' });
    expect(plan('loop-b')).toMatchObject({ ok: false, reason: 'proxy-jump-loop' });
  });

  it('refuses a ProxyJump it cannot parse rather than connecting directly', () => {
    const broken = planRoute('target', (name) => ({
      ...resolveHost(tree, name, environment),
      proxyJump: null,
      proxyJumpInvalid: name === 'target',
    }));
    expect(broken).toEqual({ ok: false, reason: 'proxy-jump-invalid', failedHop: null });
  });
});

describe('a host a Match exec block may apply to', () => {
  // Regression, security review 2026-12-22: these used to connect with the settings the
  // unevaluated block might have overridden — possibly skipping a bastion.
  it.each(['exec-host', 'exec-port'])('%s is refused, not connected on a guess', (alias) => {
    expect(plan(alias)).toEqual({ ok: false, reason: 'match-exec-unsupported', failedHop: null });
  });

  it('is not refused when no Match exec could apply', () => {
    expect(plan('web').ok).toBe(true);
  });
});

describe('a host whose config moves where its key is checked (security review, 2026-12-22)', () => {
  const text = [
    'Host aliased',
    '    HostName 10.0.0.40',
    '    HostKeyAlias other-name',
    '',
    'Host elsewhere',
    '    HostName 10.0.0.41',
    '    UserKnownHostsFile ~/.ssh/known_hosts.d/elsewhere',
    '',
    'Host global-elsewhere',
    '    HostName 10.0.0.42',
    '    GlobalKnownHostsFile /opt/fleet/known_hosts',
    '',
    'Host spelled-default',
    '    HostName 10.0.0.43',
    '    UserKnownHostsFile ~/.ssh/known_hosts ~/.ssh/known_hosts2',
    '    GlobalKnownHostsFile /etc/ssh/ssh_known_hosts',
    '',
    'Host behind-aliased',
    '    HostName 10.0.0.44',
    '    ProxyJump aliased',
  ].join('\n');
  const files: ConfigFiles = {
    read: (path) =>
      Promise.resolve(
        path === `${environment.homeDir}/.ssh/config` ? { ok: true, text } : { ok: false, reason: 'missing' },
      ),
    list: () => Promise.resolve([]),
  };
  let inline: ConfigTree;
  beforeAll(async () => {
    inline = (await loadUserConfig(files, environment)).tree;
  });
  const route = (alias: string): RoutePlan => planRoute(alias, (name) => resolveHost(inline, name, environment));

  it.each(['aliased', 'elsewhere', 'global-elsewhere'])('refuses %s rather than checking the key in the wrong place', (alias) => {
    expect(route(alias)).toEqual({ ok: false, reason: 'host-key-lookup-unsupported', failedHop: null });
  });

  it('names the jump host when it is the hop that moves the lookup', () => {
    expect(route('behind-aliased')).toEqual({ ok: false, reason: 'host-key-lookup-unsupported', failedHop: 'aliased' });
  });

  it('does not refuse a config that only spells out the defaults', () => {
    expect(route('spelled-default').ok).toBe(true);
  });
});

describe('default keys for a host that names none (RTM F-06a)', () => {
  it('offers only the default files that have a .pub, in ssh order', async () => {
    const withPub = new Set(['/home/alice/.ssh/id_rsa', '/home/alice/.ssh/id_ed25519']);
    const found = await defaultKeysWithPub('/home/alice', (file) => Promise.resolve(withPub.has(file) ? Buffer.from('k') : null));
    expect(found).toEqual(['/home/alice/.ssh/id_rsa', '/home/alice/.ssh/id_ed25519']);
  });

  it('fills in the defaults only where the config names no key, and never replaces a named one', () => {
    const base = resolveHost(tree, 'web', environment);
    const unnamed = { ...base, identityFiles: [] };
    const named = { ...base, identityFiles: ['/home/alice/.ssh/work_key'] };
    expect(withDefaultKeys(unnamed, ['/home/alice/.ssh/id_ed25519']).identityFiles).toEqual(['/home/alice/.ssh/id_ed25519']);
    expect(withDefaultKeys(named, ['/home/alice/.ssh/id_ed25519'])).toBe(named);
  });
});
