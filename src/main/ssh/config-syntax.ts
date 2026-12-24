/**
 * The lexical half of reading an OpenSSH client config: lines into keywords and arguments, and
 * the wildcard patterns `Host` and `Match` are written in. No I/O and no meaning — which
 * option wins is decided in `config-resolve.ts`.
 *
 * Everything here follows OpenSSH's own `readconf.c` and `misc.c` rather than the man page,
 * because the man page is silent on exactly the cases that bite (DESIGN §7: parsers are
 * "the places bugs hide"). `test/main/ssh-config.test.ts` checks the result against what a
 * real `ssh -G` printed for the same file.
 */

export interface ConfigLine {
  /** Lower-cased: OpenSSH keywords are case-insensitive. */
  keyword: string;
  /** Quote-aware arguments, with a trailing `# comment` dropped. */
  args: string[];
  /**
   * Everything after the keyword, untouched. `ProxyCommand` takes this rather than `args`:
   * OpenSSH hands the whole remainder to a shell, so quotes and even a `#` belong to it.
   */
  rest: string;
}

const WHITESPACE = new Set([' ', '\t', '\r', '\n', '\f']);

/**
 * `argv_split()` from OpenSSH's misc.c, with `terminate_on_comment` set.
 *
 * Returns null for an unbalanced quote. OpenSSH treats that as fatal; we skip the line, since
 * refusing to list every host because one line is malformed helps nobody.
 */
export function splitArguments(text: string): string[] | null {
  const args: string[] = [];
  let index = 0;
  for (;;) {
    while (index < text.length && (text[index] === ' ' || text[index] === '\t')) {
      index += 1;
    }
    if (index >= text.length || text[index] === '#') {
      return args;
    }

    let current = '';
    let quote: string | null = null;
    for (; index < text.length; index += 1) {
      const char = text[index] ?? '';
      const next = text[index + 1];
      if (
        char === '\\' &&
        (next === "'" || next === '"' || next === '\\' || (quote === null && next === ' '))
      ) {
        current += next;
        index += 1;
      } else if (quote === null && (char === ' ' || char === '\t')) {
        break;
      } else if (quote === null && (char === '"' || char === "'")) {
        quote = char;
      } else if (quote !== null && char === quote) {
        quote = null;
      } else {
        current += char;
      }
    }
    if (quote !== null) {
      return null;
    }
    args.push(current);
  }
}

/** One line of a config file, or null for a blank line, a comment or an unparseable line. */
export function parseConfigLine(rawLine: string): ConfigLine | null {
  let end = rawLine.length;
  while (end > 0 && WHITESPACE.has(rawLine[end - 1] ?? '')) {
    end -= 1;
  }
  let start = 0;
  while (start < end && WHITESPACE.has(rawLine[start] ?? '')) {
    start += 1;
  }
  const line = rawLine.slice(start, end);
  if (line === '' || line.startsWith('#')) {
    return null;
  }

  // The keyword ends at whitespace or '='; then optional whitespace, at most one '=', and
  // optional whitespace again. That is what makes `Port 22`, `Port=22` and `Port = 22` equal.
  let cursor = 0;
  while (cursor < line.length && !WHITESPACE.has(line[cursor] ?? '') && line[cursor] !== '=') {
    cursor += 1;
  }
  const keyword = line.slice(0, cursor).toLowerCase();
  while (cursor < line.length && WHITESPACE.has(line[cursor] ?? '')) {
    cursor += 1;
  }
  if (line[cursor] === '=') {
    cursor += 1;
    while (cursor < line.length && WHITESPACE.has(line[cursor] ?? '')) {
      cursor += 1;
    }
  }
  const rest = line.slice(cursor);

  const args = splitArguments(rest);
  if (keyword === '' || args === null) {
    return null;
  }
  return { keyword, args, rest };
}

export function parseConfigText(text: string): ConfigLine[] {
  const lines: ConfigLine[] = [];
  for (const rawLine of text.split('\n')) {
    const parsed = parseConfigLine(rawLine);
    if (parsed !== null) {
      lines.push(parsed);
    }
  }
  return lines;
}

/** `match_pattern()`: `*` is any run of characters, `?` is exactly one. Nothing else is special. */
export function matchesPattern(value: string, pattern: string): boolean {
  // Iterative with single-star backtracking, so a hostile `*a*a*a*…` cannot go exponential.
  let v = 0;
  let p = 0;
  let starP = -1;
  let starV = 0;
  while (v < value.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === value[v])) {
      v += 1;
      p += 1;
    } else if (p < pattern.length && pattern[p] === '*') {
      starP = p;
      starV = v;
      p += 1;
    } else if (starP !== -1) {
      p = starP + 1;
      starV += 1;
      v = starV;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') {
    p += 1;
  }
  return p === pattern.length;
}

/**
 * `match_pattern_list()`: one negated pattern that matches vetoes the whole list, whatever
 * else matched; otherwise any positive match is enough. A list of only negations never
 * matches — the sharp edge behind every "why doesn't `Host !foo` work" question.
 */
export function matchesPatternList(value: string, patterns: readonly string[]): boolean {
  let matched = false;
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (matchesPattern(value, pattern.slice(1))) {
        return false;
      }
    } else if (matchesPattern(value, pattern)) {
      matched = true;
    }
  }
  return matched;
}

/** True for a `Host` argument that names one host, rather than describing a set of them. */
export function isLiteralHostPattern(pattern: string): boolean {
  return pattern !== '' && !pattern.startsWith('!') && !/[*?]/.test(pattern);
}
