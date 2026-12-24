/**
 * Reads the PUBLIC half of a key the config names with `IdentityFile`, so the transport can
 * ask the agent for that key first — what `ssh` does.
 *
 * Why this exists: an agent holding many keys offers them in its own order, and a server
 * stops listening after `MaxAuthTries` (6 by default) wrong ones. With a dozen keys loaded,
 * the right key can come too late, and the host looks like it rejected you.
 *
 * Only ever `<IdentityFile>.pub`. The private key file is never opened (CLAUDE.md security
 * rules 1 and 2): this module refuses any path that does not end in `.pub`, so there is no
 * argument a caller could pass to make it read one.
 */
import { open } from 'node:fs/promises';
import { keyTypeOfBlob } from './known-hosts.js';

/** A public key line is under 1 KiB even for RSA-16384; anything bigger is not one. */
const MAX_PUBLIC_KEY_BYTES = 16 * 1024;

/** `type base64 [comment]` → the key blob, when the type inside the blob agrees with the text. */
export function parsePublicKeyLine(text: string): Buffer | null {
  for (const line of text.split(/\r?\n/)) {
    const [type, encoded] = line.trim().split(/\s+/);
    if (type === undefined || type === '' || type.startsWith('#') || encoded === undefined) {
      continue;
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      return null;
    }
    const blob = Buffer.from(encoded, 'base64');
    return keyTypeOfBlob(blob) === type ? blob : null;
  }
  return null;
}

/** The `.pub` path that goes with an IdentityFile, as `ssh` looks for it. */
export function publicKeyPath(identityFile: string): string {
  return identityFile.endsWith('.pub') ? identityFile : `${identityFile}.pub`;
}

/** The blob from `<identityFile>.pub`, or null if there is none or it is not a public key. */
export async function readPublicKeyFor(identityFile: string): Promise<Buffer | null> {
  const path = publicKeyPath(identityFile);
  if (!path.endsWith('.pub')) {
    return null;
  }
  try {
    const handle = await open(path, 'r');
    try {
      const buffer = Buffer.alloc(MAX_PUBLIC_KEY_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, MAX_PUBLIC_KEY_BYTES, 0);
      return parsePublicKeyLine(buffer.subarray(0, bytesRead).toString('utf8'));
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}
