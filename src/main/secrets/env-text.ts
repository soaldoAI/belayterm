/**
 * Reading what the user copied, and writing it the way a `.env` file holds it (RTM F-92).
 *
 * A `.env` has no one standard: Node's and Python's dotenv, Docker Compose and a shell's
 * `source` agree on a part of it. Only that part is written. A value outside it is refused in
 * words, never saved in a form that one program would read back differently.
 */
import type { SecretTakeProblem } from '../../shared/ipc.js';
import { ENV_NAME } from '../tmux/commands.js';

export interface EnvEntry {
  /** Null for a lone value: the user names it in the box. */
  name: string | null;
  value: string;
}

export const MAX_COPIED_LENGTH = 64 * 1024;
export const MAX_VALUE_LENGTH = 8 * 1024;
export const MAX_ENTRIES = 100;

/** Characters that do not show. One inside a key comes from copying, and makes it a wrong key. */
const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029\uFFFD]/u;

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

/*
 * On a line by itself, `abc=def` may just as well be a password with `=` in it, and showing
 * its first half as a name would put half a password on screen. So one line counts as
 * NAME=value only when the name is written the way variables are, and not when all that
 * follows is the `=` padding of a base64 key.
 */
function isNamedLine(line: string): boolean {
  const [, name = '', rest = ''] = line.match(LINE) ?? [];
  return /^(?:[A-Z][A-Z0-9_]*|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)$/.test(name) && !/^=*$/.test(rest);
}

/** The value of a NAME=value line, as the .env readers take it; null when they would disagree. */
function valueOf(rest: string): string | null {
  const text = rest.trim();
  const quote = text[0];
  if (quote === '"' || quote === "'" || quote === '`') {
    const end = text.indexOf(quote, 1);
    const after = text.slice(end + 1).trim();
    const inside = text.slice(1, end);
    if (end === -1 || (after !== '' && !after.startsWith('#')) || (quote !== "'" && inside.includes('\\'))) {
      return null;
    }
    return inside;
  }
  return text.replace(/\s#.*$/, '').trim();
}

export type Copied = { ok: true; entries: EnvEntry[] } | { ok: false; problem: SecretTakeProblem };

export function readCopied(raw: string): Copied {
  if (raw.length > MAX_COPIED_LENGTH) {
    return { ok: false, problem: 'too-big' };
  }
  const text = raw.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '').trim();
  if (text === '') {
    return { ok: false, problem: 'empty' };
  }
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  const wanted = lines.length === 1 ? lines : lines.filter((line) => !line.trimStart().startsWith('#'));
  const first = wanted[0];
  if (first === undefined) {
    return { ok: false, problem: 'empty' };
  }
  let entries: EnvEntry[];
  if (lines.length === 1 && !isNamedLine(first)) {
    entries = [{ name: null, value: first.trim() }];
  } else {
    entries = [];
    for (const line of wanted) {
      const match = line.match(LINE);
      const value = match === null ? null : valueOf(match[2] ?? '');
      if (match === null || value === null || !ENV_NAME.test(match[1] ?? '')) {
        return { ok: false, problem: 'not-a-list' };
      }
      entries.push({ name: match[1] ?? '', value });
    }
  }
  if (entries.length > MAX_ENTRIES || entries.some((entry) => entry.value.length > MAX_VALUE_LENGTH)) {
    return { ok: false, problem: 'too-big' };
  }
  if (new Set(entries.map((entry) => entry.name)).size !== entries.length) {
    return { ok: false, problem: 'repeated' };
  }
  if (entries.some((entry) => HIDDEN.test(entry.value))) {
    return { ok: false, problem: 'hidden' };
  }
  return entries.every((entry) => writeValue(entry.value) !== null) ? { ok: true, entries } : { ok: false, problem: 'quotes' };
}

/**
 * The value as it stands after `NAME=`. Bare where nothing in it means anything to a reader;
 * else in single quotes, which take everything literally; else in double quotes. Null when
 * neither is safe: both kinds of quote, or a backslash where some readers would act on it.
 */
export function writeValue(value: string): string | null {
  if (/^[A-Za-z0-9_./:@%+=,-]*$/.test(value)) {
    return value;
  }
  if (!value.includes("'") && !value.includes('\\\\') && !value.endsWith('\\')) {
    return `'${value}'`;
  }
  return /["$`\\]/.test(value) ? null : `"${value}"`;
}
