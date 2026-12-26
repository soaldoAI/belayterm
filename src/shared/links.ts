/**
 * Finding web links in terminal text (owner 2026-12-26: links in a session open on this
 * computer). Shared, so the renderer underlines exactly what main later agrees it saw.
 *
 * Only http and https. Main's parseExternalUrl decides what may really be opened; this only
 * finds candidates.
 */

/** A link and where it is in the text. `end` is exclusive. */
export interface FoundLink {
  url: string;
  start: number;
  end: number;
}

/*
 * Up to the first character a URL never holds unescaped: white space, quotes, angle
 * brackets, backtick, control characters. The rest is trimmed below.
 */
// eslint-disable-next-line no-control-regex -- control characters end a link
const CANDIDATE = /https?:\/\/[^\s"'`<>\u0000-\u001f\u007f-\u009f]+/g;

/** Longer than any link worth opening; matches main's limit. */
export const MAX_LINK_LENGTH = 2048;

/**
 * Trailing punctuation that ends a sentence rather than the link ("see https://x.io/a."),
 * and a closing bracket only when the link did not open one (Wikipedia-style "(x)" stays).
 */
function trimEnd(url: string): string {
  let end = url.length;
  for (;;) {
    const last = url[end - 1];
    if (last === undefined) break;
    if ('.,;:!?'.includes(last)) {
      end -= 1;
      continue;
    }
    const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
    const opener = pairs[last];
    if (opener !== undefined) {
      const body = url.slice(0, end);
      if (body.split(opener).length - 1 < body.split(last).length - 1) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return url.slice(0, end);
}

export function findLinks(text: string): FoundLink[] {
  const found: FoundLink[] = [];
  for (const match of text.matchAll(CANDIDATE)) {
    const url = trimEnd(match[0]);
    // A bare scheme ("https://") is no link.
    if (url.length <= 'https://'.length || url.length > MAX_LINK_LENGTH) continue;
    found.push({ url, start: match.index, end: match.index + url.length });
  }
  return found;
}
