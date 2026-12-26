/**
 * The ONE place belayterm writes to the user's SSH files (DESIGN §4.2 and §6; approved by the
 * owner on 2026-12-23). Everything else that touches `~/.ssh` — config-load.ts, known-hosts.ts,
 * the transport — only reads, and test/main/ssh-transport-posture.test.ts holds them to it.
 *
 * Four writes, and nothing else:
 *
 *  1. Add host: APPEND a `Host` block to `~/.ssh/belayterm.conf`, belayterm's own file. The
 *     block is built here from fields checked here, by fixed templates: the renderer never
 *     sends config text, and a ProxyCommand is never typed by anyone.
 *  2. Once: put `Include belayterm.conf` at the TOP of `~/.ssh/config` (an Include below a
 *     `Host` line would only apply inside that block), after copying the file to a backup.
 *     The user's own lines are kept byte for byte below it.
 *  3. Trust on first use: APPEND one line to `~/.ssh/known_hosts` for a key that was unknown,
 *     after the user approved its fingerprint. A key that differs from one on record is
 *     "changed" and is never written here (CLAUDE.md rule 5).
 *  4. Edit or remove a host belayterm added (RTM F-12b, owner 2026-12-23): rewrite ONE block of
 *     `belayterm.conf`, belayterm's own file, after copying the file to a backup. Only a block
 *     belayterm can read back field for field (the same rules as a pasted one) is edited; the
 *     rest of the file is kept byte for byte. `~/.ssh/config` itself is never rewritten.
 *
 * Nothing else is deleted or rewritten in place; every file created is 0600, `~/.ssh` 0700.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, copyFile, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  HOST_TEMPLATES,
  type HostTemplate,
  type NewHost,
  type NewHostErrors,
  type NewHostField,
} from '../shared/ipc.js';
import { parseConfigLine, parseConfigText } from './ssh/config-syntax.js';
import { knownHostsName } from './ssh/known-hosts.js';

export const BELAYTERM_CONFIG = 'belayterm.conf';
export const INCLUDE_LINE = `Include ${BELAYTERM_CONFIG}`;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

// --- Checking fields -----------------------------------------------------------------------

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ADDRESS = /^[A-Za-z0-9][A-Za-z0-9.:_-]{0,252}$/;
const USER = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;
/** `~/…`, `/…` or `C:\…`: no spaces, quotes, `%` tokens, `$` or shell characters. */
// \x22 \x27 \x60 are the three quote characters, spelled out (see the fence pattern below).
const KEY_PATH = /^(~\/|\/|[A-Za-z]:[\\/])[^\s\x22\x27\x60$%;|&<>*?#()]{1,1024}$/;
const JUMP = /^([A-Za-z_][A-Za-z0-9._-]{0,31}@)?[A-Za-z0-9][A-Za-z0-9._-]{0,252}(:\d{1,5})?$/;
const EC2_INSTANCE = /^(i|mi)-[0-9a-f]{8,17}$/;
const AWS_REGION = /^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d{1,2}$/;
const AWS_PROFILE = /^[A-Za-z0-9._-]{1,64}$/;
const GCP_INSTANCE = /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/;
const GCP_PROJECT = /^[a-z][-a-z0-9]{4,28}[a-z0-9]$/;
const GCP_ZONE = /^[a-z]+-[a-z]+\d{1,2}-[a-z]$/;

const FIELDS: readonly NewHostField[] = [
  'alias',
  'hostName',
  'user',
  'port',
  'identityFile',
  'jumpHost',
  'region',
  'profile',
  'project',
  'zone',
];

/** Which fields each template uses; the others must be null. */
const USES: Record<HostTemplate, ReadonlySet<NewHostField>> = {
  plain: new Set(['alias', 'hostName', 'user', 'port', 'identityFile']),
  jump: new Set(['alias', 'hostName', 'user', 'port', 'identityFile', 'jumpHost']),
  'aws-ssm': new Set(['alias', 'hostName', 'user', 'identityFile', 'region', 'profile']),
  'gcp-iap': new Set(['alias', 'hostName', 'user', 'identityFile', 'project', 'zone']),
};

const nullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';

/** Narrows an untrusted IPC argument to the shape of a NewHost. Says nothing yet about values. */
export function asNewHost(value: unknown): NewHost | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(',') !== ['template', ...FIELDS].sort().join(',')) {
    return null;
  }
  if (typeof record['template'] !== 'string' || !(HOST_TEMPLATES as readonly string[]).includes(record['template'])) {
    return null;
  }
  if (typeof record['alias'] !== 'string' || typeof record['hostName'] !== 'string' || typeof record['user'] !== 'string') {
    return null;
  }
  if (record['port'] !== null && typeof record['port'] !== 'number') {
    return null;
  }
  for (const field of ['identityFile', 'jumpHost', 'region', 'profile', 'project', 'zone'] as const) {
    if (!nullableString(record[field])) {
      return null;
    }
  }
  return record as unknown as NewHost;
}

/**
 * Every field the template uses, checked; every field it does not, required to be null.
 * `taken` is the aliases already in the user's config (any case), so a new host never
 * shadows or is shadowed by an old one.
 */
export function checkNewHost(host: NewHost, taken: ReadonlySet<string>): NewHostErrors {
  const errors: NewHostErrors = {};
  const uses = USES[host.template];
  for (const field of FIELDS) {
    if (!uses.has(field) && host[field] !== null) {
      errors[field] = 'Not used by this kind of host.';
    }
  }

  if (!ALIAS.test(host.alias)) {
    errors.alias = 'Letters, digits, dot, dash and underscore; up to 64, starting with a letter or digit.';
  } else if ([...taken].some((name) => name.toLowerCase() === host.alias.toLowerCase())) {
    errors.alias = 'A host with this name is already in your SSH config.';
  }
  if (!USER.test(host.user)) {
    errors.user = 'A login name: letters, digits, dot, dash, underscore.';
  }
  if (uses.has('port') && host.port !== null && !(Number.isInteger(host.port) && host.port >= 1 && host.port <= 65535)) {
    errors.port = 'A port from 1 to 65535.';
  }
  if (host.identityFile !== null && !KEY_PATH.test(host.identityFile)) {
    errors.identityFile = 'A full path, such as ~/.ssh/id_ed25519, with no spaces.';
  }

  switch (host.template) {
    case 'plain':
    case 'jump':
      if (!ADDRESS.test(host.hostName)) {
        errors.hostName = 'An address, such as 10.0.0.42 or server.example.com.';
      }
      if (host.template === 'jump' && (host.jumpHost === null || !JUMP.test(host.jumpHost))) {
        errors.jumpHost = 'The server to go through: a host name from your config, or user@address.';
      }
      break;
    case 'aws-ssm':
      if (!EC2_INSTANCE.test(host.hostName)) {
        errors.hostName = 'An EC2 instance id, such as i-0123456789abcdef0.';
      }
      if (host.region === null || !AWS_REGION.test(host.region)) {
        errors.region = 'An AWS region, such as ap-southeast-2.';
      }
      if (host.profile !== null && !AWS_PROFILE.test(host.profile)) {
        errors.profile = 'The name of a profile in ~/.aws/config, or leave empty for the default.';
      }
      break;
    case 'gcp-iap':
      if (!GCP_INSTANCE.test(host.hostName)) {
        errors.hostName = 'The instance name, in lower case.';
      }
      if (host.project === null || !GCP_PROJECT.test(host.project)) {
        errors.project = 'The project id, such as my-project-123.';
      }
      if (host.zone === null || !GCP_ZONE.test(host.zone)) {
        errors.zone = 'A zone, such as australia-southeast1-a.';
      }
      break;
  }
  return errors;
}

// --- Writing the block ---------------------------------------------------------------------

/** The `Host` block for a host that passed `checkNewHost`. Fixed templates only. */
export function hostBlock(host: NewHost): string {
  const lines = [`Host ${host.alias}`, `    HostName ${host.hostName}`, `    User ${host.user}`];
  if (host.port !== null && host.port !== 22) {
    lines.push(`    Port ${String(host.port)}`);
  }
  if (host.identityFile !== null) {
    lines.push(`    IdentityFile ${host.identityFile}`);
  }
  if (host.template === 'jump' && host.jumpHost !== null) {
    lines.push(`    ProxyJump ${host.jumpHost}`);
  }
  if (host.template === 'aws-ssm') {
    // The form with no `sh -c`: it runs unchanged under a POSIX shell and under cmd.exe.
    const profile = host.profile === null ? '' : ` --profile ${host.profile}`;
    lines.push(
      `    ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region ${host.region ?? ''}${profile}`,
    );
  }
  if (host.template === 'gcp-iap') {
    lines.push(
      `    ProxyCommand gcloud compute start-iap-tunnel %h %p --listen-on-stdin --project=${host.project ?? ''} --zone=${host.zone ?? ''}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

// --- Reading a pasted block ----------------------------------------------------------------

/** Splits `--key value` / `--key=value` pairs. Null on anything that is not one. */
function options(tokens: readonly string[]): Map<string, string> | null {
  const found = new Map<string, string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    if (!token.startsWith('--')) {
      return null;
    }
    const equals = token.indexOf('=');
    if (equals !== -1) {
      found.set(token.slice(2, equals), token.slice(equals + 1));
    } else if (token === '--listen-on-stdin') {
      found.set('listen-on-stdin', '');
    } else {
      const value = tokens[index + 1];
      if (value === undefined) {
        return null;
      }
      found.set(token.slice(2), value);
      index += 1;
    }
  }
  return found;
}

const UNSUPPORTED_COMMAND =
  'belayterm can only add a ProxyCommand that is `aws ssm start-session …` or `gcloud compute start-iap-tunnel …`. Add other ones to ~/.ssh/config by hand.';

/** The template fields a pasted ProxyCommand stands for, or a reason it stands for none. */
function readProxyCommand(args: readonly string[]): Partial<NewHost> | string {
  const unquoted = args.map((arg) => arg.replace(/^\x27(.*)\x27$/, '$1'));
  if (unquoted.slice(0, 3).join(' ') === 'aws ssm start-session') {
    const found = options(unquoted.slice(3));
    if (
      found === null ||
      found.get('target') !== '%h' ||
      found.get('document-name') !== 'AWS-StartSSHSession' ||
      found.get('parameters') !== 'portNumber=%p' ||
      ![...found.keys()].every((key) => ['target', 'document-name', 'parameters', 'region', 'profile'].includes(key))
    ) {
      return UNSUPPORTED_COMMAND;
    }
    return { template: 'aws-ssm', region: found.get('region') ?? null, profile: found.get('profile') ?? null };
  }
  if (unquoted.slice(0, 5).join(' ') === 'gcloud compute start-iap-tunnel %h %p') {
    const found = options(unquoted.slice(5));
    if (
      found === null ||
      !found.has('listen-on-stdin') ||
      ![...found.keys()].every((key) => ['listen-on-stdin', 'project', 'zone'].includes(key))
    ) {
      return UNSUPPORTED_COMMAND;
    }
    return { template: 'gcp-iap', project: found.get('project') ?? null, zone: found.get('zone') ?? null };
  }
  return UNSUPPORTED_COMMAND;
}

/**
 * A `Host` block someone else wrote (an AI, a colleague, a README), as NewHost fields for the
 * form to show. Nothing is written: the user still sees every field and the exact text, and
 * clicks Add. Anything the templates cannot say is refused with the reason, not dropped.
 */
export function parsePastedHost(text: string): { ok: true; host: NewHost } | { ok: false; problem: string } {
  if (text.length > 16 * 1024) {
    return { ok: false, problem: 'That is far longer than one host entry.' };
  }
  // An AI's answer usually wraps the block in a ``` fence, with words around it: take the
  // first fenced block when there is one, the whole text otherwise.
  const unix = text.replace(/\r/g, '');
  // \x60 is a backtick, spelled out so the fence pattern reads as a pattern to every tool.
  const fenced = unix.match(/^\s*\x60{3}[^\n]*\n([\s\S]*?)^\s*\x60{3}/m);
  const body = fenced?.[1] ?? unix;
  const lines = parseConfigText(body);
  const hostLines = lines.filter((line) => line.keyword === 'host');
  if (hostLines.length !== 1 || lines[0]?.keyword !== 'host') {
    return { ok: false, problem: 'Paste exactly one entry, starting with a `Host` line.' };
  }
  const aliases = lines[0].args;
  if (aliases.length !== 1 || aliases[0] === undefined || !ALIAS.test(aliases[0])) {
    return { ok: false, problem: 'The `Host` line must name one host, with no wildcards.' };
  }

  const host: NewHost = {
    template: 'plain',
    alias: aliases[0],
    hostName: '',
    user: '',
    port: null,
    identityFile: null,
    jumpHost: null,
    region: null,
    profile: null,
    project: null,
    zone: null,
  };
  const seen = new Set<string>();
  for (const line of lines.slice(1)) {
    if (seen.has(line.keyword)) {
      return { ok: false, problem: `\`${line.keyword}\` appears twice.` };
    }
    seen.add(line.keyword);
    const [first] = line.args;
    const single = line.args.length === 1 && first !== undefined ? first : null;
    switch (line.keyword) {
      case 'hostname':
        host.hostName = single ?? '';
        break;
      case 'user':
        host.user = single ?? '';
        break;
      case 'port':
        host.port = single !== null && /^\d{1,5}$/.test(single) ? Number(single) : -1;
        break;
      case 'identityfile':
        host.identityFile = single ?? '';
        break;
      case 'proxyjump':
        host.template = 'jump';
        host.jumpHost = single ?? '';
        break;
      case 'proxycommand': {
        const read = readProxyCommand(line.args);
        if (typeof read === 'string') {
          return { ok: false, problem: read };
        }
        Object.assign(host, read);
        break;
      }
      default:
        return {
          ok: false,
          problem: `belayterm cannot add a \`${line.keyword}\` line yet. Add this host to ~/.ssh/config by hand instead.`,
        };
    }
  }
  if (seen.has('proxyjump') && seen.has('proxycommand')) {
    return { ok: false, problem: 'An entry has ProxyJump or ProxyCommand, not both.' };
  }
  // A proxied host's port is the server's own sshd (%p): 22 is the only one worth writing as nothing.
  if ((host.template === 'aws-ssm' || host.template === 'gcp-iap') && (host.port === 22 || host.port === null)) {
    host.port = null;
  } else if (host.template === 'aws-ssm' || host.template === 'gcp-iap') {
    return { ok: false, problem: 'belayterm adds AWS and Google Cloud hosts on port 22 only.' };
  }
  return { ok: true, host };
}

// --- The files -----------------------------------------------------------------------------

export interface SshPaths {
  dir: string;
  config: string;
  belayterm: string;
  knownHosts: string;
}

export function sshPaths(homeDir: string): SshPaths {
  const dir = join(homeDir, '.ssh');
  return {
    dir,
    config: join(dir, 'config'),
    belayterm: join(dir, BELAYTERM_CONFIG),
    knownHosts: join(dir, 'known_hosts'),
  };
}

async function readIfThere(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) {
      throw new Error('not a file belayterm will edit');
    }
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/**
 * True when `Include belayterm.conf` already applies to every host: it sits among the lines
 * before the first `Host` or `Match`. (Below one, it would only apply inside that block.)
 */
export function includesBelaytermConfig(configText: string | null): boolean {
  if (configText === null) {
    return false;
  }
  for (const line of parseConfigText(configText.replace(/\r/g, ''))) {
    if (line.keyword === 'host' || line.keyword === 'match') {
      return false;
    }
    if (
      line.keyword === 'include' &&
      line.args.some((arg) => arg === BELAYTERM_CONFIG || arg === `~/.ssh/${BELAYTERM_CONFIG}`)
    ) {
      return true;
    }
  }
  return false;
}

export async function needsInclude(paths: SshPaths): Promise<boolean> {
  return !includesBelaytermConfig(await readIfThere(paths.config));
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
}

/**
 * Puts the Include line on top of `~/.ssh/config`: a backup copy first (never over an existing
 * file), then the new file written beside it and renamed over, so a crash leaves the old file
 * or the new one, never half of either. Keeps the file's mode. Returns the backup's path, or
 * null when there was no config to back up.
 */
async function addInclude(paths: SshPaths, now: Date): Promise<string | null> {
  const existing = await readIfThere(paths.config);
  const header = `# Added by belayterm: the hosts you add in belayterm live in ${BELAYTERM_CONFIG}.\n${INCLUDE_LINE}\n\n`;
  if (existing === null) {
    await writeFile(paths.config, header, { mode: 0o600, flag: 'wx' });
    return null;
  }
  const mode = (await stat(paths.config)).mode & 0o777;
  const backup = `${paths.config}.belayterm-backup-${stamp(now)}`;
  await copyFile(paths.config, backup, constants.COPYFILE_EXCL);
  const staged = `${paths.config}.belayterm-new`;
  await writeFile(staged, header + existing, { mode, flag: 'w' });
  await rename(staged, paths.config);
  return backup;
}

/** Appends one block to belayterm.conf, creating it (0600) with a short header the first time. */
async function appendBlock(paths: SshPaths, block: string): Promise<void> {
  const existing = await readIfThere(paths.belayterm);
  if (existing === null) {
    const header = '# Hosts added in belayterm. Plain OpenSSH config: edit or remove entries freely.\n\n';
    await writeFile(paths.belayterm, header + block, { mode: 0o600, flag: 'wx' });
    return;
  }
  await appendFile(paths.belayterm, `${existing.endsWith('\n') ? '' : '\n'}\n${block}`, { mode: 0o600 });
}

/** Writes a host that passed `checkNewHost`. Returns whether a backup of ~/.ssh/config was made. */
export async function writeNewHost(paths: SshPaths, host: NewHost, now: Date = new Date()): Promise<{ backup: boolean }> {
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  // The host first: if the Include then fails, nothing points at a half-written file.
  await appendBlock(paths, hostBlock(host));
  let backup = false;
  if (await needsInclude(paths)) {
    backup = (await addInclude(paths, now)) !== null;
  }
  return { backup };
}

// --- Editing a host belayterm added -------------------------------------------------------

/** One `Host` block of belayterm.conf, as character offsets into the file's text. */
export interface ConfigBlock {
  /** The single literal alias its `Host` line names, or null for anything else. */
  alias: string | null;
  start: number;
  /** Just past the block's last non-blank line, so the blank lines after it stay put. */
  end: number;
}

/**
 * The `Host` and `Match` blocks of a config file. A block runs from its `Host` line to its last
 * setting before the next `Host` or `Match` line. Blank and comment lines after that last
 * setting are left outside it, so an edit never moves or drops them.
 */
export function configBlocks(text: string): ConfigBlock[] {
  const blocks: ConfigBlock[] = [];
  let offset = 0;
  let current: ConfigBlock | null = null;
  let lastContentEnd = 0;
  for (const raw of text.split(/(?<=\n)/)) {
    const line = parseConfigLine(raw.replace(/\r?\n$/, ''));
    const lineEnd = offset + raw.length;
    if (line !== null && (line.keyword === 'host' || line.keyword === 'match')) {
      if (current !== null) {
        current.end = lastContentEnd;
        blocks.push(current);
      }
      const [only] = line.args;
      current = {
        alias: line.keyword === 'host' && line.args.length === 1 && only !== undefined && ALIAS.test(only) ? only : null,
        start: offset,
        end: lineEnd,
      };
    }
    if (line !== null) {
      lastContentEnd = lineEnd;
    }
    offset = lineEnd;
  }
  if (current !== null) {
    current.end = lastContentEnd;
    blocks.push(current);
  }
  return blocks;
}

/**
 * The hosts in belayterm.conf that belayterm can edit: a block of its own, named once, that
 * reads back as a host the Add host templates can say. Empty when the file is missing, or when
 * `~/.ssh/config` does not include it first (then its entries do not decide anything).
 */
export async function editableHosts(paths: SshPaths): Promise<Map<string, NewHost>> {
  const found = new Map<string, NewHost>();
  const [config, own] = await Promise.all([readIfThere(paths.config), readIfThere(paths.belayterm)]);
  if (own === null || !includesBelaytermConfig(config)) {
    return found;
  }
  const blocks = configBlocks(own);
  const counts = new Map<string, number>();
  for (const block of blocks) {
    if (block.alias !== null) {
      const key = block.alias.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const block of blocks) {
    if (block.alias === null || counts.get(block.alias.toLowerCase()) !== 1) {
      continue;
    }
    const read = parsePastedHost(own.slice(block.start, block.end));
    if (read.ok) {
      found.set(block.alias, read.host);
    }
  }
  return found;
}

/**
 * The user's own hosts as seen by "Make editable": every alias with a `Host` block in
 * `~/.ssh/config` itself (`named`), and the ones whose single block reads back field for field
 * under the pasted-host rules (`copyable`). A copy of such a block says exactly what the
 * original says, so copying it into belayterm.conf, which is read first, changes nothing until
 * the user edits it. Anything the templates cannot say is not copyable, and keeps no Edit.
 */
export async function ownConfigHosts(paths: SshPaths): Promise<{ named: Set<string>; copyable: Map<string, NewHost> }> {
  const named = new Set<string>();
  const copyable = new Map<string, NewHost>();
  const config = await readIfThere(paths.config);
  if (config === null) {
    return { named, copyable };
  }
  const blocks = configBlocks(config);
  const counts = new Map<string, number>();
  for (const block of blocks) {
    if (block.alias !== null) {
      named.add(block.alias);
      counts.set(block.alias.toLowerCase(), (counts.get(block.alias.toLowerCase()) ?? 0) + 1);
    }
  }
  for (const block of blocks) {
    if (block.alias === null || counts.get(block.alias.toLowerCase()) !== 1) {
      continue;
    }
    const read = parsePastedHost(config.slice(block.start, block.end));
    if (read.ok && read.host.alias === block.alias) {
      copyable.set(block.alias, read.host);
    }
  }
  return { named, copyable };
}

/**
 * Replaces (or, with null, removes) the block for `alias` in belayterm.conf: a backup copy of
 * the file first, never over an existing one, then the new text written beside it and renamed
 * over. Throws, changing nothing, if the block is no longer one belayterm can edit.
 */
export async function rewriteHost(
  paths: SshPaths,
  alias: string,
  replacement: NewHost | null,
  now: Date = new Date(),
): Promise<{ backup: string }> {
  if (!(await editableHosts(paths)).has(alias)) {
    throw new Error('not an entry belayterm can edit');
  }
  const own = (await readIfThere(paths.belayterm)) ?? '';
  const block = configBlocks(own).find((candidate) => candidate.alias === alias);
  if (block === undefined) {
    throw new Error('not an entry belayterm can edit');
  }
  // block.end is just past a line's newline (or the end of the file), so a block's own text
  // always ends a line, as hostBlock's does.
  let after = own.slice(block.end);
  if (replacement === null) {
    // Take the blank lines that separated it from the next entry too.
    after = after.replace(/^(\r?\n)+/, '');
  }
  const text = own.slice(0, block.start) + (replacement === null ? '' : hostBlock(replacement)) + after;
  const backup = `${paths.belayterm}.belayterm-backup-${stamp(now)}`;
  await copyFile(paths.belayterm, backup, constants.COPYFILE_EXCL);
  const staged = `${paths.belayterm}.belayterm-new`;
  await writeFile(staged, text, { mode: 0o600, flag: 'w' });
  await rename(staged, paths.belayterm);
  return { backup };
}

/** The block's current text, for the confirmation dialog. */
export async function hostBlockText(paths: SshPaths, alias: string): Promise<string | null> {
  const own = await readIfThere(paths.belayterm);
  const block = own === null ? undefined : configBlocks(own).find((candidate) => candidate.alias === alias);
  return own === null || block === undefined ? null : own.slice(block.start, block.end);
}

// --- Trust on first use --------------------------------------------------------------------

/** As `ssh` prints it: SHA256 of the key blob, base64 without padding. */
export function hostKeyFingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

/** The line `ssh` itself would add for this key (unhashed, so the user can read it). */
export function knownHostsLine(hostName: string, port: number, keyType: string, key: Buffer): string {
  return `${knownHostsName(hostName, port)} ${keyType} ${key.toString('base64')}\n`;
}

/** Appends one line to known_hosts, on a line of its own, creating the file 0600 if needed. */
export async function appendKnownHost(
  paths: SshPaths,
  hostName: string,
  port: number,
  keyType: string,
  key: Buffer,
): Promise<void> {
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  let separator = '';
  try {
    const handle = await open(paths.knownHosts, 'r');
    try {
      const { size } = await handle.stat();
      if (size > 0) {
        const last = Buffer.alloc(1);
        await handle.read(last, 0, 1, size - 1);
        separator = last[0] === 0x0a ? '' : '\n';
      }
    } finally {
      await handle.close();
    }
  } catch {
    // No file yet: appendFile makes it.
  }
  await appendFile(paths.knownHosts, separator + knownHostsLine(hostName, port, keyType, key), { mode: 0o600 });
}
