/**
 * Approval cards (RTM F-71): finding an agent's permission question on a window's screen.
 *
 * Built from real captures (test/fixtures/agents/claude-code-*.txt, recorded by
 * capture-claude-prompt.sh through the same `capture-pane -J` belayterm uses). Claude Code
 * 2.1.355 draws its Bash prompt as:
 *
 *   ────────────────  (a solid rule)
 *    Bash command
 *    <what it is for>            (optional)
 *   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌  (a dashed rule)
 *    <the command, one or more lines>
 *   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 *    Do you want to proceed?
 *    ❯ 1. Yes
 *      2. Yes, and always allow …
 *      3. …
 *      4. No
 *    … · esc to cancel
 *
 * Only that exact shape counts, and only at the very bottom of the screen: a prompt the agent
 * has already moved past is history, not a question. Anything else gives null and the window
 * stays an ordinary "may be waiting" item, opened by hand. Strict on purpose: a card that
 * misreads the screen would send a key to the wrong question.
 *
 * The screen text is read in main. What leaves this file is the command (shown to the user on
 * the card, as the terminal itself would show it), its description and the keys to press.
 */
import { createHash } from 'node:crypto';

/** Lines read from the window: the prompt is about 16 tall; the rest is margin. */
export const PROMPT_LINES = 60;
/** A command longer than this is shown in the terminal, not on a card. */
export const MAX_COMMAND_LENGTH = 4000;

export type PromptKey = '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'escape';

export interface ParsedPrompt {
  agent: 'Claude Code';
  /** "Bash command". */
  title: string;
  description: string | null;
  command: string;
  /** The key of the option labelled exactly "Yes": approve this once, nothing more. */
  approveKey: PromptKey;
  /** What the prompt's own footer offers to cancel. */
  denyKey: PromptKey;
  /** The prompt's lines, title to footer, for the fingerprint. */
  block: readonly string[];
}

const SOLID_RULE = /^─{10,}$/u;
const DASHED_RULE = /^╌{10,}$/u;
const QUESTION = /^Do you want to proceed\?$/;
const OPTION = /^(?:❯\s*)?([1-9])\.\s+(\S.*)$/u;
const FOOTER = /(?:^|·\s*)esc to cancel$/;
const TITLES = new Set(['Bash command']);

const DIGITS: readonly PromptKey[] = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

export function parseApprovalPrompt(lines: readonly string[]): ParsedPrompt | null {
  const shown = lines.map((line) => line.trimEnd()).filter((line) => line.trim() !== '');
  const footerAt = shown.length - 1;
  const footer = shown[footerAt]?.trim() ?? '';
  if (!FOOTER.test(footer)) {
    return null;
  }

  // The options, read upwards from the footer to the question.
  let at = footerAt - 1;
  const options: { key: PromptKey; label: string }[] = [];
  while (at >= 0 && !QUESTION.test(shown[at]?.trim() ?? '')) {
    const line = shown[at] ?? '';
    const option = line.trim().match(OPTION);
    if (option !== null) {
      options.unshift({ key: DIGITS[Number(option[1]) - 1] ?? '1', label: (option[2] ?? '').trim() });
    } else if (!/^\s{4,}\S/.test(line)) {
      // Not an option and not the wrapped rest of one: not this prompt.
      return null;
    }
    at -= 1;
  }
  if (at < 0) {
    return null;
  }
  const questionAt = at;
  const keys = options.map((option) => option.key);
  if (keys.length < 2 || keys.some((key, index) => key !== DIGITS[index])) {
    return null;
  }
  const yes = options.find((option) => option.label === 'Yes');
  if (yes === undefined || !options.some((option) => option.label === 'No')) {
    return null;
  }

  // The command, between the two dashed rules just above the question.
  if (!DASHED_RULE.test(shown[questionAt - 1]?.trim() ?? '')) {
    return null;
  }
  let open = questionAt - 2;
  while (open >= 0 && !DASHED_RULE.test(shown[open]?.trim() ?? '')) {
    open -= 1;
  }
  if (open < 0 || open === questionAt - 2) {
    return null;
  }
  const command = shown
    .slice(open + 1, questionAt - 1)
    .map((line) => line.replace(/^ /, ''))
    .join('\n');
  if (command.trim() === '' || command.length > MAX_COMMAND_LENGTH) {
    return null;
  }

  // The title (and what it is for) between the solid rule and the first dashed one.
  let rule = open - 1;
  while (rule >= 0 && !SOLID_RULE.test(shown[rule]?.trim() ?? '')) {
    rule -= 1;
  }
  if (rule < 0) {
    return null;
  }
  const head = shown.slice(rule + 1, open).map((line) => line.trim());
  const title = head[0] ?? '';
  if (!TITLES.has(title)) {
    return null;
  }
  const description = head.slice(1).join(' ').trim();

  return {
    agent: 'Claude Code',
    title,
    description: description === '' ? null : description,
    command,
    approveKey: yes.key,
    denyKey: 'escape',
    block: shown.slice(rule + 1),
  };
}

/**
 * What a card was built from, so an answer can be refused if the screen moved on. Covers the
 * host and window too: a fingerprint is never valid for another window's identical prompt.
 */
export function promptFingerprint(hostId: string, windowId: string, prompt: ParsedPrompt): string {
  return createHash('sha256').update([hostId, windowId, ...prompt.block].join('\n')).digest('hex');
}
