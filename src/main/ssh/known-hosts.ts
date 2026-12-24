/**
 * Host key verification against the user's existing `known_hosts` (CLAUDE.md security rule 5).
 *
 * READ-ONLY, and fail-closed. This module never writes a known_hosts file and has no "accept
 * this key" path:
 *
 *   - the presented key is on record for this host        → trusted
 *   - a DIFFERENT key is on record for this host           → changed  (loud, blocking)
 *   - the presented key is on a `@revoked` line            → revoked  (loud, blocking)
 *   - nothing is on record for this host                   → unknown  (blocking)
 *
 * "Unknown" blocks too. Trusting such a key is a separate step the user takes (DESIGN §6):
 * main shows its fingerprint in a native dialog and, on yes, host-files.ts appends the line.
 * A changed or revoked key is never offered for that.
 *
 * Not implemented, and each fails closed (the host reads as unknown, never as trusted):
 * `@cert-authority` (host certificates), HostKeyAlias, UserKnownHostsFile and CheckHostIP.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { matchesPatternList } from './config-syntax.js';

export interface KnownHostEntry {
  /** 1-based, as `ssh-keygen -F` reports it. */
  line: number;
  marker: 'revoked' | 'cert-authority' | null;
  /** The first field verbatim: a pattern list, or `|1|salt|hash`. */
  hosts: string;
  keyType: string;
  key: Buffer;
}

export type HostKeyVerdict = 'trusted' | 'unknown' | 'changed' | 'revoked';

export interface PresentedKey {
  keyType: string;
  key: Buffer;
}

export function parseKnownHosts(text: string): KnownHostEntry[] {
  const entries: KnownHostEntry[] = [];
  text.split('\n').forEach((rawLine, index) => {
    const fields = rawLine.trim().split(/[ \t]+/);
    if (fields[0] === undefined || fields[0] === '' || fields[0].startsWith('#')) {
      return;
    }

    let marker: KnownHostEntry['marker'] = null;
    if (fields[0].startsWith('@')) {
      if (fields[0] !== '@revoked' && fields[0] !== '@cert-authority') {
        // An unknown marker changes what the line means. Not understanding it is a reason to
        // ignore the line, never to read it as a plain trusted key.
        return;
      }
      marker = fields[0] === '@revoked' ? 'revoked' : 'cert-authority';
      fields.shift();
    }

    const [hosts, keyType, encoded] = fields;
    if (hosts === undefined || keyType === undefined || encoded === undefined) {
      return;
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      return;
    }
    const key = Buffer.from(encoded, 'base64');
    // The blob names its own type. A line whose label disagrees with its key is corrupt.
    if (keyTypeOfBlob(key) !== keyType) {
      return;
    }
    entries.push({ line: index + 1, marker, hosts, keyType, key });
  });
  return entries;
}

/** The algorithm name at the front of an SSH wire-format public key, or null if malformed. */
export function keyTypeOfBlob(blob: Buffer): string | null {
  if (blob.length < 4) {
    return null;
  }
  const length = blob.readUInt32BE(0);
  if (length === 0 || length > 64 || blob.length < 4 + length) {
    return null;
  }
  const name = blob.subarray(4, 4 + length).toString('latin1');
  return /^[\x21-\x7e]+$/.test(name) ? name : null;
}

/** How known_hosts spells a host: the bare name on port 22, `[name]:port` otherwise. */
export function knownHostsName(hostName: string, port: number): string {
  const lowered = hostName.toLowerCase();
  return port === 22 ? lowered : `[${lowered}]:${String(port)}`;
}

function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function entryNamesHost(entry: KnownHostEntry, name: string): boolean {
  if (entry.hosts.startsWith('|')) {
    // HashKnownHosts: |1|base64(salt)|base64(HMAC-SHA1(salt, name))
    const [, version, salt, hash] = entry.hosts.split('|');
    if (version !== '1' || salt === undefined || hash === undefined) {
      return false;
    }
    const expected = createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest();
    return sameBytes(expected, Buffer.from(hash, 'base64'));
  }
  return matchesPatternList(name, entry.hosts.toLowerCase().split(','));
}

/** Every line that applies to this host, markers included — the set `ssh-keygen -F` prints. */
export function findKnownHostEntries(
  entries: readonly KnownHostEntry[],
  hostName: string,
  port: number,
): KnownHostEntry[] {
  const name = knownHostsName(hostName, port);
  return entries.filter((entry) => entryNamesHost(entry, name));
}

export function checkHostKey(
  entries: readonly KnownHostEntry[],
  hostName: string,
  port: number,
  presented: PresentedKey,
): HostKeyVerdict {
  const applicable = findKnownHostEntries(entries, hostName, port);
  const isPresented = (entry: KnownHostEntry): boolean =>
    entry.keyType === presented.keyType && sameBytes(entry.key, presented.key);

  // Checked first: a revoked key stays revoked even if another line still lists it.
  if (applicable.some((entry) => entry.marker === 'revoked' && isPresented(entry))) {
    return 'revoked';
  }

  const plain = applicable.filter((entry) => entry.marker === null);
  if (plain.some(isPresented)) {
    return 'trusted';
  }
  /*
   * Something is on record for this host and it is not what the server just presented.
   *
   * OpenSSH calls it "changed" only when the record has a key of the SAME type, and treats a
   * key of a new type as a new host to be asked about. With no way to ask, the distinction
   * buys nothing and costs a hole: an impostor that offers only a key type the user never
   * recorded would be reported as merely "unknown". So any mismatch is "changed".
   * `preferredHostKeyAlgorithms` keeps honest servers out of this branch by asking them for
   * the type that is on record.
   */
  return plain.length > 0 ? 'changed' : 'unknown';
}

/** Host-key signature algorithms that go with a known_hosts key type. */
const ALGORITHMS_FOR_KEY_TYPE: Readonly<Record<string, readonly string[]>> = {
  'ssh-ed25519': ['ssh-ed25519'],
  'ecdsa-sha2-nistp256': ['ecdsa-sha2-nistp256'],
  'ecdsa-sha2-nistp384': ['ecdsa-sha2-nistp384'],
  'ecdsa-sha2-nistp521': ['ecdsa-sha2-nistp521'],
  // One RSA key, three signature schemes. SHA-1 `ssh-rsa` is deliberately absent.
  'ssh-rsa': ['rsa-sha2-512', 'rsa-sha2-256'],
};

/**
 * The host-key algorithms that go with the key types on record for this host, to be offered
 * FIRST.
 *
 * A server holds several host keys and presents whichever the client lists first. Leading
 * with a type that is not on record would make an honest server look changed. Null when
 * nothing usable is on record — the caller should not connect at all, since the answer is
 * already "unknown".
 */
export function preferredHostKeyAlgorithms(
  entries: readonly KnownHostEntry[],
  hostName: string,
  port: number,
): string[] | null {
  const algorithms: string[] = [];
  for (const entry of findKnownHostEntries(entries, hostName, port)) {
    if (entry.marker !== null) {
      continue;
    }
    for (const algorithm of ALGORITHMS_FOR_KEY_TYPE[entry.keyType] ?? []) {
      if (!algorithms.includes(algorithm)) {
        algorithms.push(algorithm);
      }
    }
  }
  return algorithms.length === 0 ? null : algorithms;
}
