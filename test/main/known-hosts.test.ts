/**
 * Host key verification (CLAUDE.md security rule 5), against a known_hosts file that real
 * OpenSSH tools wrote and a lookup table that real `ssh-keygen -F` produced.
 *
 * `test/fixtures/known-hosts/capture.sh` generates both inside a container. The keys belong
 * to no host and their private halves never left that container.
 *
 * The property that matters most is at the bottom: nothing but an exact match is ever
 * "trusted". Every other test is in service of that one.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  checkHostKey,
  findKnownHostEntries,
  keyTypeOfBlob,
  knownHostsName,
  parseKnownHosts,
  preferredHostKeyAlgorithms,
  type PresentedKey,
} from '../../src/main/ssh/known-hosts';
import { repoPath } from '../helpers/source';

const fixture = (...parts: string[]): string =>
  readFileSync(repoPath('test', 'fixtures', 'known-hosts', ...parts), 'utf8');

const entries = parseKnownHosts(fixture('known_hosts'));

/** A public key as a server would present it during key exchange. */
function presented(name: string): PresentedKey {
  const [keyType = '', encoded = ''] = fixture('presented', `${name}.pub`).trim().split(' ');
  return { keyType, key: Buffer.from(encoded, 'base64') };
}

/** `name` or `[name]:port`, as written in lookup-names.txt, back into its two parts. */
function splitName(name: string): { hostName: string; port: number } {
  const bracketed = /^\[(.+)\]:(\d+)$/.exec(name);
  return bracketed === null
    ? { hostName: name, port: 22 }
    : { hostName: bracketed[1] ?? '', port: Number(bracketed[2]) };
}

const lookups = fixture('expected-lookups.txt')
  .split('\n')
  .filter((line) => line !== '' && !line.startsWith('#'))
  .map((line) => {
    const separator = line.lastIndexOf(': ');
    return {
      name: line.slice(0, separator),
      lines: line
        .slice(separator + 2)
        .trim()
        .split(' ')
        .filter((part) => part !== '')
        .map(Number),
    };
  });

describe('the capture', () => {
  it('came from a real ssh-keygen and is not empty', () => {
    expect(fixture('expected-lookups.txt')).toMatch(/^# OpenSSH_\d+\.\d+/);
    expect(lookups.length).toBeGreaterThan(10);
    // An empty file would parse to nothing and make every "unknown" below pass for free.
    expect(entries.length).toBe(9);
  });

  it('contains hashed entries, both markers and more than one key type', () => {
    expect(entries.filter((entry) => entry.hosts.startsWith('|1|'))).toHaveLength(2);
    expect(entries.map((entry) => entry.marker)).toEqual(
      expect.arrayContaining(['revoked', 'cert-authority', null]),
    );
    expect(new Set(entries.map((entry) => entry.keyType)).size).toBeGreaterThanOrEqual(3);
  });
});

describe('finding the lines for a host agrees with ssh-keygen -F', () => {
  it.each(lookups)('$name', ({ name, lines }) => {
    const { hostName, port } = splitName(name);
    expect(findKnownHostEntries(entries, hostName, port).map((entry) => entry.line)).toEqual(lines);
  });

  it('spells a non-default port the way known_hosts does', () => {
    expect(knownHostsName('DB.example.com', 5022)).toBe('[db.example.com]:5022');
    expect(knownHostsName('db.example.com', 22)).toBe('db.example.com');
  });
});

describe('the verdict', () => {
  it('trusts the key on record', () => {
    expect(checkHostKey(entries, 'web.example.com', 22, presented('web'))).toBe('trusted');
    expect(checkHostKey(entries, 'web.example.com', 22, presented('web-rsa'))).toBe('trusted');
  });

  it('trusts a hashed entry, which never spells the hostname', () => {
    expect(checkHostKey(entries, '10.0.0.30', 22, presented('hashed'))).toBe('trusted');
    expect(checkHostKey(entries, '10.0.0.20', 2200, presented('hashed-port'))).toBe('trusted');
  });

  it('trusts a wildcard entry, and honours its negation', () => {
    expect(checkHostKey(entries, 'app1.internal.example.com', 22, presented('internal'))).toBe(
      'trusted',
    );
    expect(checkHostKey(entries, 'bastion.internal.example.com', 22, presented('internal'))).toBe(
      'unknown',
    );
  });

  it('calls a different key for a known host CHANGED', () => {
    // The symptom rule 5 names: same host, same key type, different key.
    expect(checkHostKey(entries, 'web.example.com', 22, presented('web-rotated'))).toBe('changed');
  });

  it('calls it changed when the server offers only a key type that was never recorded', () => {
    // An impostor cannot dodge "changed" by presenting ECDSA to a host known by Ed25519.
    expect(checkHostKey(entries, 'web.example.com', 22, presented('db'))).toBe('changed');
    expect(checkHostKey(entries, 'alpha.example.com', 22, presented('web-rsa'))).toBe('changed');
  });

  it('treats the port as part of the identity', () => {
    expect(checkHostKey(entries, 'db.example.com', 5022, presented('db'))).toBe('trusted');
    // Same machine name, same key, but nothing was ever recorded for port 22.
    expect(checkHostKey(entries, 'db.example.com', 22, presented('db'))).toBe('unknown');
    expect(checkHostKey(entries, '10.0.0.20', 22, presented('hashed-port'))).toBe('unknown');
  });

  it('calls a host with nothing on record unknown', () => {
    expect(checkHostKey(entries, 'unknown.example.net', 22, presented('stranger'))).toBe('unknown');
    expect(checkHostKey(entries, 'unknown.example.net', 22, presented('web'))).toBe('unknown');
  });

  it('refuses a revoked key for every host, even one that would otherwise be unknown', () => {
    expect(checkHostKey(entries, 'web.example.com', 22, presented('revoked'))).toBe('revoked');
    expect(checkHostKey(entries, 'unknown.example.net', 22, presented('revoked'))).toBe('revoked');
  });

  it('does not treat a @cert-authority line as a trusted host key', () => {
    // mh.example.org matches ONLY the CA line. Host certificates are not implemented, and the
    // CA's own key presented as a host key must not be accepted on the strength of that line.
    expect(checkHostKey(entries, 'mh.example.org', 22, presented('authority'))).toBe('unknown');
  });

  it('never returns trusted for a key that is not on record for that host', () => {
    const keys = ['web', 'web-rsa', 'web-rotated', 'db', 'alpha', 'internal', 'hashed', 'hashed-port', 'revoked', 'authority', 'stranger'];
    const allowed = new Set([
      'web.example.com:22 web',
      'web.example.com:22 web-rsa',
      'db.example.com:5022 db',
      'alpha.example.com:22 alpha',
      '10.0.0.7:22 alpha',
      '10.0.0.30:22 hashed',
      '10.0.0.20:2200 hashed-port',
      'app1.internal.example.com:22 internal',
    ]);
    const trusted: string[] = [];
    for (const { name } of lookups) {
      const { hostName, port } = splitName(name);
      for (const key of keys) {
        if (checkHostKey(entries, hostName, port, presented(key)) === 'trusted') {
          trusted.push(`${hostName.toLowerCase()}:${String(port)} ${key}`);
        }
      }
    }
    // 14 names × 11 keys = 154 combinations, of which exactly these are legitimate.
    expect([...new Set(trusted)].sort()).toEqual([...allowed].sort());
  });
});

describe('which host-key algorithms to ask for first', () => {
  it('are the types on record, so an honest server presents the key we can check', () => {
    expect(preferredHostKeyAlgorithms(entries, 'web.example.com', 22)).toEqual([
      'ssh-ed25519',
      'rsa-sha2-512',
      'rsa-sha2-256',
    ]);
    expect(preferredHostKeyAlgorithms(entries, 'db.example.com', 5022)).toEqual([
      'ecdsa-sha2-nistp256',
    ]);
  });

  it('is null when nothing usable is on record, markers notwithstanding', () => {
    expect(preferredHostKeyAlgorithms(entries, 'unknown.example.net', 22)).toBeNull();
    expect(preferredHostKeyAlgorithms(entries, 'mh.example.org', 22)).toBeNull();
  });
});

describe('malformed input', () => {
  it('reads the key type out of a real key blob', () => {
    expect(keyTypeOfBlob(presented('web').key)).toBe('ssh-ed25519');
    expect(keyTypeOfBlob(presented('db').key)).toBe('ecdsa-sha2-nistp256');
    expect(keyTypeOfBlob(Buffer.alloc(0))).toBeNull();
    expect(keyTypeOfBlob(Buffer.from([0xff, 0xff, 0xff, 0xff, 1, 2]))).toBeNull();
  });

  it('drops a line whose label disagrees with its key, rather than trusting either', () => {
    const [, encoded = ''] = fixture('presented', 'web.pub').trim().split(' ');
    const mislabelled = parseKnownHosts(`liar.example.com ssh-rsa ${encoded}\n`);
    expect(mislabelled).toEqual([]);
  });

  it('ignores a marker it does not understand instead of reading the line as trusted', () => {
    const [keyType = '', encoded = ''] = fixture('presented', 'web.pub').trim().split(' ');
    expect(parseKnownHosts(`@future-marker web.example.com ${keyType} ${encoded}\n`)).toEqual([]);
  });
});

describe('an oversized known_hosts file', () => {
  it('is skipped, which can only make a host less trusted, rather than read whole', async () => {
    const { mkdtempSync, rmSync, truncateSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { MAX_KNOWN_HOSTS_BYTES, readKnownHosts } = await import('../../src/main/ssh/host-service');
    const dir = mkdtempSync(path.join(tmpdir(), 'belayterm-kh-'));
    try {
      const small = path.join(dir, 'small');
      const large = path.join(dir, 'large');
      const line = fixture('known_hosts').split('\n').find((l) => l.trim() !== '' && !l.startsWith('#')) ?? '';
      writeFileSync(small, `${line}\n`);
      writeFileSync(large, `${line}\n`);
      // Sparse: the file is over the cap on disk without writing 8 MiB.
      truncateSync(large, MAX_KNOWN_HOSTS_BYTES + 1);
      expect((await readKnownHosts([small])).length).toBeGreaterThan(0);
      expect(await readKnownHosts([large])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
