/**
 * Helpers for tests that assert invariants *about the source*, rather than about behaviour.
 *
 * Phase 1 has almost no behaviour to test (no SSH, no tmux — see test/README.md), but it does
 * have a security posture, and a posture is only real if something fails when it changes. These
 * helpers let a test read `src/main/**` and assert on it.
 *
 * Deliberately hand-rolled rather than pulling in a TypeScript AST walker: "dependencies are a
 * liability" (CLAUDE.md). The scanners below are string-literal aware, which is the only
 * subtlety that actually matters here — a CSP string contains `//`, and a naive comment
 * stripper would eat the rest of the line.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface SourceFile {
  /** Absolute path. */
  readonly abs: string;
  /** Path relative to the repo root, with forward slashes, for readable failure messages. */
  readonly rel: string;
  /** Raw file contents. */
  readonly text: string;
  /** Contents with comments removed, so a commented-out example cannot satisfy an assertion. */
  readonly code: string;
}

export function repoPath(...parts: readonly string[]): string {
  return join(REPO_ROOT, ...parts);
}

/** Recursively list files under a repo-relative directory. Returns [] when it does not exist. */
export function listFiles(relDir: string, extensions: readonly string[]): string[] {
  const root = repoPath(relDir);
  if (!existsSync(root)) return [];
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      const abs = join(dir, entry);
      if (statSync(abs).isDirectory()) {
        walk(abs);
        continue;
      }
      if (extensions.some((ext) => entry.endsWith(ext))) found.push(abs);
    }
  };
  walk(root);
  return found.sort();
}

export function readSources(
  relDir: string,
  extensions: readonly string[] = ['.ts', '.tsx'],
): SourceFile[] {
  return listFiles(relDir, extensions).map((abs) => {
    const text = readFileSync(abs, 'utf8');
    return {
      abs,
      rel: relative(REPO_ROOT, abs).split(sep).join('/'),
      text,
      code: stripComments(text),
    };
  });
}

/** Concatenate the comment-stripped code of several files, for whole-layer assertions. */
export function joinCode(files: readonly SourceFile[]): string {
  return files.map((file) => file.code).join('\n');
}

/** Index of the closing quote of the string starting at `start`. */
function skipString(text: string, start: number): number {
  const quote = text.charAt(start);
  let i = start + 1;
  while (i < text.length) {
    const char = text.charAt(i);
    if (char === '\\') {
      i += 2;
      continue;
    }
    if (char === quote) return i;
    i += 1;
  }
  return text.length;
}

/**
 * Remove `//` and block comments, preserving string literals and line numbering.
 *
 * Known limitation: a `//` inside a regex literal or inside a `${}` interpolation is not
 * special-cased. Neither appears in a way that changes any assertion here; if that stops being
 * true, the failure is loud (an assertion starts tripping), not silent.
 */
export function stripComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const char = text.charAt(i);
    const next = text.charAt(i + 1);
    if (char === '/' && next === '/') {
      while (i < text.length && text.charAt(i) !== '\n') i += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text.charAt(i) === '*' && text.charAt(i + 1) === '/')) {
        if (text.charAt(i) === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const end = skipString(text, i);
      out += text.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

/** Every single- or double-quoted string literal in already-comment-stripped code. */
export function stringLiterals(code: string): string[] {
  const literals: string[] = [];
  let i = 0;
  while (i < code.length) {
    const char = code.charAt(i);
    if (char === '"' || char === "'" || char === '`') {
      const end = skipString(code, i);
      literals.push(code.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return literals;
}

/**
 * The object literal that follows `key:` or `key =` at `fromIndex`, braces balanced and
 * string-aware. Returns null when the value is not an inline object literal — which is itself
 * worth asserting on, because a spread-in webPreferences hides what it actually sets.
 */
export function objectLiteralAfter(code: string, fromIndex: number): string | null {
  const open = code.indexOf('{', fromIndex);
  if (open === -1) return null;
  const between = code.slice(fromIndex, open);
  if (!/^[\s:=]*$/.test(between)) return null;

  let depth = 0;
  let i = open;
  while (i < code.length) {
    const char = code.charAt(i);
    if (char === '"' || char === "'" || char === '`') {
      i = skipString(code, i) + 1;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return code.slice(open, i + 1);
    }
    i += 1;
  }
  return null;
}

/** All object literals assigned to `key` anywhere in `code`. */
export function objectLiteralsFor(code: string, key: string): string[] {
  const literals: string[] = [];
  const needle = new RegExp(`\\b${key}\\b`, 'g');
  let match = needle.exec(code);
  while (match !== null) {
    const literal = objectLiteralAfter(code, match.index + match[0].length);
    if (literal !== null) literals.push(literal);
    match = needle.exec(code);
  }
  return literals;
}

/**
 * Does `code` set `key` to `value`? Tolerant of whitespace, intolerant of anything else —
 * `contextIsolation : true` passes, `contextIsolation: isDev` does not, and that is the point.
 */
export function setsProperty(code: string, key: string, value: 'true' | 'false'): boolean {
  return new RegExp(`\\b${key}\\s*:\\s*${value}\\b`).test(code);
}

/**
 * Top-level keys of an object literal, including shorthand properties and method shorthand.
 * Nested objects, arrays and call arguments are skipped, so `{ window: { close() {} } }`
 * yields `['window']`.
 */
export function topLevelKeys(literal: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let expectingKey = false;
  let i = 0;
  while (i < literal.length) {
    const char = literal.charAt(i);
    if (char === '"' || char === "'" || char === '`') {
      const end = skipString(literal, i);
      if (depth === 1 && expectingKey) {
        const after = literal.slice(end + 1).match(/^\s*:/);
        if (after !== null) {
          keys.push(literal.slice(i + 1, end));
          expectingKey = false;
        }
      }
      i = end + 1;
      continue;
    }
    if (char === '{' || char === '[' || char === '(') {
      depth += 1;
      if (depth === 1) expectingKey = true;
      i += 1;
      continue;
    }
    if (char === '}' || char === ']' || char === ')') {
      depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 1 && char === ',') {
      expectingKey = true;
      i += 1;
      continue;
    }
    if (depth === 1 && expectingKey && /[A-Za-z_$]/.test(char)) {
      const identifier = /^[A-Za-z0-9_$]+/.exec(literal.slice(i));
      const name = identifier?.[0] ?? '';
      const rest = literal.slice(i + name.length);
      if (/^\s*[:(,}]/.test(rest) || /^\s*$/.test(rest)) {
        keys.push(name);
        expectingKey = false;
      }
      i += name.length;
      continue;
    }
    if (depth === 1 && !/\s/.test(char)) expectingKey = false;
    i += 1;
  }
  return keys;
}

/** The arguments of the first call to `fn(` found in `code`, as raw source slices. */
export function firstCallArguments(code: string, fn: string): string | null {
  const match = new RegExp(`\\b${fn}\\s*\\(`).exec(code);
  if (match === null) return null;
  const open = match.index + match[0].length - 1;
  let depth = 0;
  let i = open;
  while (i < code.length) {
    const char = code.charAt(i);
    if (char === '"' || char === "'" || char === '`') {
      i = skipString(code, i) + 1;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return code.slice(open + 1, i);
    }
    i += 1;
  }
  return null;
}

/** Split a call-argument list on its top-level commas, ignoring commas inside nested syntax. */
export function splitTopLevelArguments(args: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < args.length) {
    const char = args.charAt(i);
    if (char === '"' || char === "'" || char === '`') {
      i = skipString(args, i) + 1;
      continue;
    }
    if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(args.slice(start, i).trim());
      start = i + 1;
    }
    i += 1;
  }
  parts.push(args.slice(start).trim());
  return parts.filter((part) => part.length > 0);
}

/**
 * The object literal a call argument refers to: either written inline, or declared as
 * `const name = { ... }` elsewhere in the same file. Returns null when it is neither — which is
 * worth failing on, because an exposed surface assembled at runtime cannot be reviewed.
 */
export function resolveObjectArgument(code: string, argument: string): string | null {
  const trimmed = argument.trim();
  if (trimmed.startsWith('{')) return objectLiteralAfter(trimmed, 0);
  const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/.exec(trimmed)?.[0];
  if (identifier === undefined) return null;
  const declaration = new RegExp(`\\b(?:const|let|var)\\s+${identifier}\\b[^=;]*=`).exec(code);
  if (declaration === null) return null;
  return objectLiteralAfter(code, declaration.index + declaration[0].length);
}
