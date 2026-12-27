/**
 * Replaces the names that say WHICH machine and WHO, before text is shown in a preview or
 * sent to a model (RTM F-48c: "Hostnames, IPs and usernames are replaced with placeholders").
 * The host's own alias, address and login name become `host-1` and `user-1`; every IPv4
 * address becomes `<ip-1>`, `<ip-2>`… in order of first appearance, the same address always
 * getting the same placeholder so the text still reads sensibly. 127.0.0.1 and 0.0.0.0 say
 * nothing about anyone and are left alone. A shell prompt's `user@machine` names the server
 * by its OWN name, which need not be the config's alias or address, so the machine after the
 * user's name becomes `host-1` too. Runs after redact.ts, never instead of it. Not a promise:
 * a server's name printed some other way stays, which is why the user sees the text first.
 */

export interface Identity {
  alias: string;
  address: string;
  user: string;
}

const IPV4 = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g;
const HARMLESS_IPS = new Set(['127.0.0.1', '0.0.0.0']);

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whole words only, so user `al` does not eat the middle of `install`. */
function replaceWord(text: string, word: string, by: string): string {
  if (word.length < 2) {
    return text;
  }
  return text.replace(new RegExp(`(?<![A-Za-z0-9_.-])${escape(word)}(?![A-Za-z0-9_-])`, 'g'), by);
}

export function withPlaceholders(text: string, identity: Identity): string {
  let out = text;
  // Longest first, so `db.example.com` is not half-replaced as `db`.
  const names: [string, string][] = [
    [identity.address, 'host-1'],
    [identity.alias, 'host-1'],
    [identity.user, 'user-1'],
  ];
  names.sort((a, b) => b[0].length - a[0].length);
  if (identity.user.length >= 2) {
    // Prompts only, at the start of a line (after a `(venv) ` if any): `alice@machine:~$`
    // (bash, zsh) and `[alice@machine ~]$` (Red Hat). Not `ssh alice@10.0.0.7` or
    // `scp f alice@10.0.0.7:/tmp`, which name ANOTHER machine.
    const user = escape(identity.user);
    out = out
      .replace(new RegExp(`^((?:\\([^)\\n]*\\) ?)?)${user}@[A-Za-z0-9][A-Za-z0-9.-]*(?=:)`, 'gm'), '$1user-1@host-1')
      .replace(new RegExp(`^((?:\\([^)\\n]*\\) ?)?)\\[${user}@[A-Za-z0-9][A-Za-z0-9.-]*(?= )`, 'gm'), '$1[user-1@host-1');
  }
  for (const [name, by] of names) {
    if (!HARMLESS_IPS.has(name)) {
      out = replaceWord(out, name, by);
    }
  }
  const seen = new Map<string, string>();
  return out.replace(IPV4, (ip) => {
    if (HARMLESS_IPS.has(ip)) {
      return ip;
    }
    let placeholder = seen.get(ip);
    if (placeholder === undefined) {
      placeholder = `<ip-${String(seen.size + 1)}>`;
      seen.set(ip, placeholder);
    }
    return placeholder;
  });
}
