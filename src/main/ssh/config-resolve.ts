/**
 * Decides what a loaded config means for one host: the same answer `ssh -G <alias>` gives.
 *
 * The rules that matter, all from OpenSSH's readconf.c and all checked against a real `ssh`
 * by `test/main/ssh-config.test.ts`:
 *
 *  - The FIRST value obtained for an option wins. Later blocks only fill what is still unset.
 *    `IdentityFile` is the exception: it accumulates.
 *  - `Host` is matched against the name the user typed; `Match host` against the HostName
 *    resolved so far. They diverge the moment a block sets HostName.
 *  - An `Include` inside a `Host`/`Match` block is conditional on that block, and whatever the
 *    included file does to the active block is undone when it returns.
 *  - `Match final` asks for a second pass over the whole file, with the first pass's values
 *    still winning.
 *
 * One deliberate divergence: `Match exec` runs a shell command, and this app never runs a
 * command out of a config file. Such a block is treated as not matching and the host is
 * flagged, so the UI can say the answer may differ from `ssh` instead of being quietly wrong.
 */
import {
  expandEnvironment,
  expandHome,
  type ConfigEnvironment,
  type ConfigTree,
} from './config-load.js';
import { isLiteralHostPattern, matchesPatternList, type ConfigLine } from './config-syntax.js';

/** One `[user@]host[:port]` from a ProxyJump list. Null fields defer to the hop's own config. */
export interface JumpHop {
  host: string;
  user: string | null;
  port: number | null;
}

export type AgentChoice =
  /** `$SSH_AUTH_SOCK`, or the platform's well-known agent. */
  | { kind: 'default' }
  /** `IdentityAgent none`, or an environment variable that is not set. */
  | { kind: 'none' }
  | { kind: 'socket'; path: string };

export interface ResolvedHost {
  alias: string;
  hostName: string;
  user: string;
  port: number;
  /**
   * Paths only. The private key files are never opened; the transport reads the matching
   * `.pub` to ask the agent for the right key first (public-keys.ts).
   */
  identityFiles: string[];
  /** `IdentitiesOnly yes`: offer only the agent keys that match `identityFiles`. */
  identitiesOnly: boolean;
  identityAgent: AgentChoice;
  /** Hops in connection order — the first is dialled first. Null means connect directly. */
  proxyJump: JumpHop[] | null;
  /** True when a ProxyJump is configured but could not be understood. Never "connect direct". */
  proxyJumpInvalid: boolean;
  /** Raw shell command, or null. Run only when connecting, by proxy-command.ts. */
  proxyCommand: string | null;
  /** True when a `Match` block this app cannot evaluate might have applied to this host. */
  skippedMatch: boolean;
  /**
   * True when the config changes WHICH known_hosts entry `ssh` would check — `HostKeyAlias`,
   * or a `UserKnownHostsFile`/`GlobalKnownHostsFile` other than the defaults. This app checks
   * the defaults under the real name and port, so it could accept a key `ssh` would not.
   * The route refuses such a host (security review, 2026-12-22).
   */
  hostKeyLookupChanged: boolean;
  /** True when some reachable `Host` line names this alias literally. */
  declared: boolean;
}

interface Accumulator {
  hostName: string | undefined;
  user: string | undefined;
  port: number | undefined;
  identityFiles: string[];
  identitiesOnly: boolean | undefined;
  identityAgent: string | undefined;
  proxyJump: string | undefined;
  proxyCommand: string | undefined;
  skippedMatch: boolean;
  hostKeyAlias: string | undefined;
  userKnownHostsFiles: string[] | undefined;
  globalKnownHostsFiles: string[] | undefined;
  declared: boolean;
  wantsFinalPass: boolean;
}

interface Pass {
  alias: string;
  environment: ConfigEnvironment;
  options: Accumulator;
  finalPass: boolean;
}

/** Criteria that need something this app will not do (run a command) or does not know. */
const UNEVALUATED_CRITERIA = new Set([
  'exec',
  'localnetwork',
  'tagged',
  'command',
  'version',
  'sessiontype',
]);

function expandHostName(hostName: string, alias: string): string {
  return hostName.replace(/%([h%])/g, (_whole, token: string) => (token === 'h' ? alias : '%'));
}

function parsePort(text: string | undefined): number | null {
  if (text === undefined || !/^\d{1,5}$/.test(text)) {
    return null;
  }
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

function evaluateMatch(args: readonly string[], pass: Pass): boolean {
  const { options, alias, environment } = pass;
  let result = true;
  let unevaluated = false;

  for (let index = 0; index < args.length; index += 1) {
    let criterion = (args[index] ?? '').toLowerCase();
    const negated = criterion.startsWith('!');
    if (negated) {
      criterion = criterion.slice(1);
    }

    if (criterion === 'all') {
      continue;
    }
    if (criterion === 'canonical' || criterion === 'final') {
      // Only `final` asks for the second pass; `canonical` merely matches during one.
      if (criterion === 'final') {
        options.wantsFinalPass = true;
      }
      if (pass.finalPass === negated) {
        result = false;
      }
      continue;
    }

    index += 1;
    const argument = args[index];
    if (argument === undefined) {
      // A criterion with its argument missing is a fatal error to OpenSSH. Not matching is
      // the conservative reading: the block's options are simply not applied.
      return false;
    }

    let matched: boolean;
    switch (criterion) {
      case 'host': {
        const current =
          options.hostName === undefined ? alias : expandHostName(options.hostName, alias);
        matched = matchesPatternList(current.toLowerCase(), argument.toLowerCase().split(','));
        break;
      }
      case 'originalhost':
        matched = matchesPatternList(alias.toLowerCase(), argument.toLowerCase().split(','));
        break;
      case 'user':
        matched = matchesPatternList(options.user ?? environment.localUser, argument.split(','));
        break;
      case 'localuser':
        matched = matchesPatternList(environment.localUser, argument.split(','));
        break;
      default:
        if (!UNEVALUATED_CRITERIA.has(criterion)) {
          return false;
        }
        unevaluated = true;
        continue;
    }
    if (matched === negated) {
      result = false;
    }
  }

  if (unevaluated) {
    // Flag only when everything we COULD evaluate agreed: that is the case where `ssh` goes on
    // to ask the question we refuse to ask, and so the only case where we might differ.
    if (result) {
      options.skippedMatch = true;
    }
    return false;
  }
  return result;
}

function applyOption(line: ConfigLine, options: Accumulator): void {
  const first = line.args[0];
  switch (line.keyword) {
    case 'hostname':
      if (options.hostName === undefined && first !== undefined) {
        options.hostName = first;
      }
      break;
    case 'user':
      if (options.user === undefined && first !== undefined) {
        options.user = first;
      }
      break;
    case 'port': {
      const port = parsePort(first);
      if (options.port === undefined && port !== null) {
        options.port = port;
      }
      break;
    }
    case 'identityfile':
      if (first !== undefined && !options.identityFiles.includes(first)) {
        options.identityFiles.push(first);
      }
      break;
    case 'identitiesonly': {
      const value = first?.toLowerCase();
      if (options.identitiesOnly === undefined && (value === 'yes' || value === 'no')) {
        options.identitiesOnly = value === 'yes';
      }
      break;
    }
    case 'identityagent':
      if (options.identityAgent === undefined && first !== undefined) {
        options.identityAgent = first;
      }
      break;
    // ProxyJump and ProxyCommand share one slot: whichever is obtained first shuts out the
    // other. Getting this backwards would route a host around its bastion.
    case 'proxyjump':
      if (options.proxyJump === undefined && options.proxyCommand === undefined && first !== undefined) {
        options.proxyJump = line.rest;
      }
      break;
    case 'proxycommand':
      if (options.proxyJump === undefined && options.proxyCommand === undefined && line.rest !== '') {
        options.proxyCommand = line.rest;
      }
      break;
    // Recorded only to notice that they are set: see `hostKeyLookupChanged`. First value wins,
    // as for every keyword.
    case 'hostkeyalias':
      if (options.hostKeyAlias === undefined && first !== undefined) {
        options.hostKeyAlias = first;
      }
      break;
    case 'userknownhostsfile':
      if (options.userKnownHostsFiles === undefined && first !== undefined) {
        options.userKnownHostsFiles = line.args;
      }
      break;
    case 'globalknownhostsfile':
      if (options.globalKnownHostsFiles === undefined && first !== undefined) {
        options.globalKnownHostsFiles = line.args;
      }
      break;
    default:
      // Every other keyword is OpenSSH's business. Ignoring it is correct: this is a reader
      // of the user's config, not a validator of it.
      break;
  }
}

/**
 * Walks one file. An included file STARTS in its includer's state but cannot change it:
 * `active` is passed by value, so whatever `Host` lines the included file contains, the
 * including block is still the active one when it returns. `neverMatch` is OpenSSH's
 * SSHCONF_NEVERMATCH — inside an Include whose own block did not match, no `Host` or `Match`
 * can turn options back on.
 */
function walk(tree: ConfigTree, pass: Pass, startActive: boolean, neverMatch: boolean): void {
  let active = startActive;
  for (const entry of tree.entries) {
    if (entry.kind === 'include') {
      for (const file of entry.files) {
        walk(file, pass, active, neverMatch || !active);
      }
      continue;
    }

    const { line } = entry;
    if (line.keyword === 'host') {
      active = !neverMatch && matchesPatternList(pass.alias, line.args);
      if (active && line.args.includes(pass.alias) && isLiteralHostPattern(pass.alias)) {
        pass.options.declared = true;
      }
    } else if (line.keyword === 'match') {
      const matched = evaluateMatch(line.args, pass);
      active = !neverMatch && matched;
    } else if (active) {
      applyOption(line, pass.options);
    }
  }
}

function expandPathTokens(
  value: string,
  host: { alias: string; hostName: string; user: string; port: number },
  environment: ConfigEnvironment,
): string {
  const tokens: Readonly<Record<string, string>> = {
    '%': '%',
    h: host.hostName,
    n: host.alias,
    p: String(host.port),
    r: host.user,
    u: environment.localUser,
    d: environment.homeDir,
  };
  // Tokens we do not implement (%C, %i, %k, %L, %l …) are left in place: a path that visibly
  // contains "%C" fails to open, which is better than one silently missing a component.
  return value.replace(/%(.)/g, (whole, token: string) => tokens[token] ?? whole);
}

function resolveAgent(
  raw: string | undefined,
  host: { alias: string; hostName: string; user: string; port: number },
  environment: ConfigEnvironment,
): AgentChoice {
  if (raw === undefined || raw === 'SSH_AUTH_SOCK') {
    return { kind: 'default' };
  }
  if (raw.toLowerCase() === 'none') {
    return { kind: 'none' };
  }
  if (raw.startsWith('$')) {
    const name = raw.startsWith('${') && raw.endsWith('}') ? raw.slice(2, -1) : raw.slice(1);
    const fromEnvironment = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? environment.env[name] : undefined;
    return fromEnvironment === undefined || fromEnvironment === ''
      ? { kind: 'none' }
      : { kind: 'socket', path: fromEnvironment };
  }
  const withEnvironment = expandEnvironment(raw, environment);
  if (withEnvironment === null) {
    return { kind: 'none' };
  }
  return {
    kind: 'socket',
    path: expandHome(expandPathTokens(withEnvironment, host, environment), environment),
  };
}

/** Splits `[user@]host[:port]`, `[user@][v6]:port` or `ssh://…` into its parts. */
function parseJumpHop(text: string): JumpHop | null {
  let rest = text.trim();
  if (/^ssh:\/\//i.test(rest)) {
    rest = rest.slice('ssh://'.length).replace(/\/$/, '');
  }
  let user: string | null = null;
  const at = rest.lastIndexOf('@');
  if (at !== -1) {
    user = rest.slice(0, at);
    rest = rest.slice(at + 1);
    if (user === '') {
      return null;
    }
  }

  let host: string;
  let portText: string | undefined;
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close === -1) {
      return null;
    }
    host = rest.slice(1, close);
    const after = rest.slice(close + 1);
    if (after !== '') {
      if (!after.startsWith(':')) {
        return null;
      }
      portText = after.slice(1);
    }
  } else if ((rest.match(/:/g) ?? []).length === 1) {
    [host = '', portText] = rest.split(':');
  } else {
    // No colon, or several: a bare name or an unbracketed IPv6 address. Neither has a port.
    host = rest;
  }

  const port = portText === undefined ? null : parsePort(portText);
  if (host === '' || /[\s,]/.test(host) || (portText !== undefined && port === null)) {
    return null;
  }
  return { host, user, port };
}

/** Null for `none`; `'invalid'` when any hop cannot be parsed. */
export function parseProxyJump(raw: string): JumpHop[] | null | 'invalid' {
  const text = raw.trim();
  if (text.toLowerCase() === 'none') {
    return null;
  }
  const hops: JumpHop[] = [];
  for (const part of text.split(',')) {
    const hop = parseJumpHop(part);
    if (hop === null) {
      return 'invalid';
    }
    hops.push(hop);
  }
  return hops.length === 0 ? 'invalid' : hops;
}

export function resolveHost(
  tree: ConfigTree,
  alias: string,
  environment: ConfigEnvironment,
): ResolvedHost {
  const options: Accumulator = {
    hostName: undefined,
    user: undefined,
    port: undefined,
    identityFiles: [],
    identitiesOnly: undefined,
    identityAgent: undefined,
    proxyJump: undefined,
    proxyCommand: undefined,
    skippedMatch: false,
    hostKeyAlias: undefined,
    userKnownHostsFiles: undefined,
    globalKnownHostsFiles: undefined,
    declared: false,
    wantsFinalPass: false,
  };

  walk(tree, { alias, environment, options, finalPass: false }, true, false);
  if (options.wantsFinalPass) {
    // ssh.c settles HostName between the passes, so `Match host` in the second one sees the
    // real name even for a block that appears before the `Host` line that sets it.
    if (options.hostName !== undefined) {
      options.hostName = expandHostName(options.hostName, alias);
    }
    walk(tree, { alias, environment, options, finalPass: true }, true, false);
  }

  const host = {
    alias,
    hostName: options.hostName === undefined ? alias : expandHostName(options.hostName, alias),
    user: options.user ?? environment.localUser,
    port: options.port ?? 22,
  };

  const jump = options.proxyJump === undefined ? null : parseProxyJump(options.proxyJump);
  const command = options.proxyCommand;

  return {
    ...host,
    identityFiles: options.identityFiles.map((file) =>
      expandHome(expandPathTokens(file, host, environment), environment),
    ),
    identitiesOnly: options.identitiesOnly ?? false,
    identityAgent: resolveAgent(options.identityAgent, host, environment),
    proxyJump: jump === 'invalid' ? null : jump,
    proxyJumpInvalid: jump === 'invalid',
    proxyCommand: command === undefined || command.toLowerCase() === 'none' ? null : command,
    skippedMatch: options.skippedMatch,
    hostKeyLookupChanged:
      options.hostKeyAlias !== undefined ||
      !onlyDefaults(options.userKnownHostsFiles, DEFAULT_USER_KNOWN_HOSTS) ||
      !onlyDefaults(options.globalKnownHostsFiles, DEFAULT_GLOBAL_KNOWN_HOSTS),
    declared: options.declared,
  };
}

/**
 * The key files a host names, as file names only (`id_ed25519`), for the Settings page. Here,
 * beside the other code that handles these paths, so the set of files that touch them stays
 * the one the transport posture test pins. A path would show the local home directory for
 * nothing; the file is never opened.
 */
export function keyFileNames(host: Pick<ResolvedHost, 'identityFiles'>): string[] {
  return host.identityFiles.map((file) => file.split(/[\\/]/).pop() ?? file);
}

/** OpenSSH's defaults, spelled as a config would spell them. Naming these changes nothing. */
const DEFAULT_USER_KNOWN_HOSTS = ['~/.ssh/known_hosts', '~/.ssh/known_hosts2'];
const DEFAULT_GLOBAL_KNOWN_HOSTS = ['/etc/ssh/ssh_known_hosts', '/etc/ssh/ssh_known_hosts2'];

function onlyDefaults(files: readonly string[] | undefined, defaults: readonly string[]): boolean {
  return files === undefined || files.every((file) => defaults.includes(file));
}

/**
 * The hosts worth a row in the sidebar: every name a `Host` line spells out literally, in
 * file order, once each.
 *
 * `Host *` and `Host *.example.com` describe sets and are not listed — there is nothing to
 * connect to. A name that only appears inside an Include whose enclosing block can never
 * match it is not listed either: OpenSSH would ignore that block for it, so the row would
 * be an alias with none of its settings.
 */
export function listHosts(tree: ConfigTree, environment: ConfigEnvironment): ResolvedHost[] {
  const candidates: string[] = [];
  const collect = (node: ConfigTree): void => {
    for (const entry of node.entries) {
      if (entry.kind === 'include') {
        entry.files.forEach(collect);
      } else if (entry.line.keyword === 'host') {
        for (const pattern of entry.line.args) {
          if (isLiteralHostPattern(pattern) && !candidates.includes(pattern)) {
            candidates.push(pattern);
          }
        }
      }
    }
  };
  collect(tree);

  return candidates
    .map((alias) => resolveHost(tree, alias, environment))
    .filter((host) => host.declared);
}
