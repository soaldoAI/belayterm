/**
 * Turns a resolved host into the ordered list of machines to dial: its ProxyJump hops first,
 * the host itself last. Pure — no sockets — so the chain logic is testable against the same
 * fixture config as the parser.
 *
 * Follows what `ssh -J` actually does. For `ProxyJump a,b` OpenSSH runs the equivalent of
 * `ssh -J a b` to reach b, so:
 *   - the FIRST hop in a list is looked up in the config and may bring a jump chain of its own;
 *   - every LATER hop is reached through the one before it, and any ProxyJump or ProxyCommand
 *     in its own config block is ignored, because the command line already said how.
 */
import type { HostStateReason } from '../../shared/ipc.js';
import type { AgentChoice, ResolvedHost } from './config-resolve.js';

export interface RouteHop {
  /** The name as the config spells it. Shown to the user when this hop is where it failed. */
  name: string;
  hostName: string;
  port: number;
  user: string;
  agent: AgentChoice;
  /** Key files the config names for this hop; only their `.pub` halves are ever read. */
  identityFiles: string[];
  identitiesOnly: boolean;
  /**
   * The raw ProxyCommand, when this hop is reached through one. Only ever set on the FIRST
   * hop: ProxyCommand and ProxyJump share one slot, so a host reached by command has no
   * jumps before it.
   */
  proxyCommand: string | null;
}

/** OpenSSH's default identities, in the order `ssh` tries them (ssh_config(5), IdentityFile). */
export function defaultIdentityFiles(homeDir: string): string[] {
  return ['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk'].map((name) => `${homeDir}/.ssh/${name}`);
}

/**
 * RTM F-06a. The default key files that have a `.pub` beside them: only those can be matched to
 * the agent's keys, so only those are offered for loading. `readPublicKey` reads the `.pub` alone.
 */
export async function defaultKeysWithPub(
  homeDir: string,
  readPublicKey: (file: string) => Promise<Buffer | null>,
): Promise<string[]> {
  const found: string[] = [];
  for (const file of defaultIdentityFiles(homeDir)) {
    if ((await readPublicKey(file)) !== null) {
      found.push(file);
    }
  }
  return found;
}

/** True when the host's config names no key of its own, so `ssh` would fall back to the defaults. */
export function namesNoKey(host: Pick<ResolvedHost, 'identityFiles'>): boolean {
  return host.identityFiles.length === 0;
}

/**
 * RTM F-06a: a host the user said may use its default keys, while its config names none, gets
 * those as if named, so the key loader puts them in the agent as it would a named key. Any host
 * that names a key of its own is left exactly as its config says.
 */
export function withDefaultKeys(host: ResolvedHost, defaults: readonly string[]): ResolvedHost {
  return namesNoKey(host) ? { ...host, identityFiles: [...defaults] } : host;
}

export type RoutePlan =
  | { ok: true; hops: RouteHop[] }
  | {
      ok: false;
      reason: Extract<HostStateReason, 'proxy-jump-invalid' | 'proxy-jump-loop' | 'match-exec-unsupported' | 'host-key-lookup-unsupported'>;
      /** Null when the problem is the target's own config rather than a hop's. */
      failedHop: string | null;
    };

/** Far beyond any real chain; a config that needs more is a loop that renames itself. */
const MAX_CHAIN_LENGTH = 16;

export function planRoute(alias: string, resolve: (name: string) => ResolvedHost): RoutePlan {
  const expand = (host: ResolvedHost, honourProxy: boolean, trail: readonly string[]): RoutePlan => {
    const failedHop = trail.length === 0 ? null : host.alias;
    if (trail.includes(host.alias) || trail.length >= MAX_CHAIN_LENGTH) {
      return { ok: false, reason: 'proxy-jump-loop', failedHop };
    }
    /*
     * A `Match exec` block this app never runs might have changed how to reach this host —
     * typically "not on the VPN → go through the bastion". Connecting with the settings it
     * would have overridden could dial a production host directly from the wrong network, as
     * the wrong user. Fail closed: refuse, and say why. (Security review, 2026-12-22.)
     */
    if (host.skippedMatch) {
      return { ok: false, reason: 'match-exec-unsupported', failedHop };
    }
    // The config says to check this host's key somewhere this app does not look. Refused
    // rather than checked in the wrong place, which could accept a key ssh would reject.
    if (host.hostKeyLookupChanged) {
      return { ok: false, reason: 'host-key-lookup-unsupported', failedHop };
    }

    const hops: RouteHop[] = [];
    // Carried, not run: the transport runs it, and only for this hop (proxy-command.ts).
    const proxyCommand = honourProxy ? host.proxyCommand : null;
    if (honourProxy && proxyCommand === null) {
      if (host.proxyJumpInvalid) {
        return { ok: false, reason: 'proxy-jump-invalid', failedHop };
      }
      const jumps = host.proxyJump ?? [];
      for (const [index, jump] of jumps.entries()) {
        const configured = resolve(jump.host);
        const overridden: ResolvedHost = {
          ...configured,
          user: jump.user ?? configured.user,
          port: jump.port ?? configured.port,
        };
        const sub = expand(overridden, index === 0, [...trail, host.alias]);
        if (!sub.ok) {
          return sub;
        }
        hops.push(...sub.hops);
      }
    }

    hops.push({
      name: host.alias,
      hostName: host.hostName,
      port: host.port,
      user: host.user,
      agent: host.identityAgent,
      identityFiles: host.identityFiles,
      identitiesOnly: host.identitiesOnly,
      proxyCommand,
    });
    return hops.length > MAX_CHAIN_LENGTH
      ? { ok: false, reason: 'proxy-jump-loop', failedHop }
      : { ok: true, hops };
  };

  return expand(resolve(alias), true, []);
}
