/**
 * What may be sent to an agent as its first instructions (RTM F-87), and the title made from
 * it. Shared so the page can say what is wrong while the user types; main checks again, with
 * the same rules, before anything is built.
 */

/** tmux takes at most about 16 KB in one command, and this is a brief, not a document. */
export const MAX_BRIEF_BYTES = 8000;
export const MAX_TASK_TITLE = 80;

export type BriefProblem = 'empty' | 'one-word' | 'dash' | 'too-long' | 'hidden';

/*
 * Characters that show as nothing, or change the order text is shown in. What the user reads
 * before Start has to be what the agent gets, and pasted text can carry instructions nobody
 * can see. The two joiners (U+200C, U+200D) are part of ordinary words and emoji.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029\uFFFD]/u;
const ORDINARY = /[\n\u200C\u200D]/g;

/** Line endings as `\n`, tabs as spaces, and the invisible leftovers of copying from a page dropped. */
export function tidyBrief(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\u00AD\u200B\u2060\uFEFF]/g, '')
    .trim();
}

/** What is wrong with a tidied brief, or null. */
export function briefProblem(brief: string): BriefProblem | null {
  if (brief === '') {
    return 'empty';
  }
  // Agents read a first argument that starts with `-` as an option, some of which switch
  // their permission questions off; and a single word (`update`, `mcp`) as a command. Only a
  // word of plain ASCII: a sentence in Japanese or Chinese has no spaces to look for.
  if (brief.startsWith('-')) {
    return 'dash';
  }
  if (/^[\x21-\x7e]+$/.test(brief)) {
    return 'one-word';
  }
  if (new TextEncoder().encode(brief).length > MAX_BRIEF_BYTES) {
    return 'too-long';
  }
  return HIDDEN.test(brief.replace(ORDINARY, '')) ? 'hidden' : null;
}

export function isTaskBrief(value: unknown): value is string {
  return typeof value === 'string' && value === tidyBrief(value) && briefProblem(value) === null;
}

/** The brief's first sentence or line, cut to a title. */
export function titleFrom(brief: string): string {
  const line = brief.split('\n')[0] ?? '';
  const sentence = /^(.{8,}?)[.!?](\s|$)/.exec(line)?.[1] ?? line;
  const characters = [...sentence.trim()];
  if (characters.length <= 60) {
    return characters.join('');
  }
  const cut = characters.slice(0, 59).join('');
  return `${cut.replace(/\s+\S*$/, '')}…`;
}

/** `Add VAT to the cart total` → `add-vat-to-the-cart`: the session's, branch's and folder's name. */
export function nameFrom(title: string): string {
  const words = title
    .normalize('NFKD')
    .replace(/[\p{M}'\u2019]/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');
  let name = '';
  for (const word of words) {
    const next = name === '' ? word : `${name}-${word}`;
    if (next.length > 32) {
      break;
    }
    name = next;
  }
  return name === '' ? (words[0]?.slice(0, 32) ?? 'task') : name;
}
