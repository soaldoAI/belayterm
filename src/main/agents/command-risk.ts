/**
 * A risk tag for a command an agent asks to run (approval cards, RTM F-71; AI rule F-48:
 * "flag dangerous commands"). Shown on the card so the user reads the command with the right
 * amount of care, and a "destructive" one is asked about once more before it is approved.
 *
 * A HINT, and greedy on purpose: a harmless command tagged "deletes or overwrites" costs one
 * extra click; a destructive one tagged harmless costs work. It never decides anything by
 * itself, and nothing is ever approved because a command looked safe.
 */

export type CommandRisk = 'destructive' | 'caution' | 'normal';

export interface RiskTag {
  risk: CommandRisk;
  /** A few words for the tag on the card. */
  label: string;
  /** Why, in a sentence, or null when there is nothing to add. */
  reason: string | null;
}

interface Rule {
  pattern: RegExp;
  reason: string;
}

// Word boundaries are written as (^|[\s;&|(`]) so `grep -rf` or `form` does not count as rm.
const START = String.raw`(?:^|[\s;&|(\x60])`;

const DESTRUCTIVE: readonly Rule[] = [
  { pattern: new RegExp(`${START}rm\\s+(?:-[a-zA-Z]*[rRf]|--recursive|--force)`), reason: 'Deletes files, without asking each time.' },
  { pattern: new RegExp(`${START}git\\s+reset\\s+(?:.*\\s)?--hard\\b`), reason: 'Throws away uncommitted changes.' },
  { pattern: new RegExp(`${START}git\\s+clean\\s+(?:.*\\s)?-[a-zA-Z]*f`), reason: 'Deletes files git does not track.' },
  { pattern: new RegExp(`${START}git\\s+push\\s+(?:.*\\s)?(?:--force(?:-with-lease)?\\b|-f\\b|\\+\\S)`), reason: 'Rewrites history on the remote.' },
  { pattern: new RegExp(`${START}git\\s+(?:checkout|restore)\\s+(?:.*\\s)?(?:--\\s|\\.(?:\\s|$))`), reason: 'Throws away changes to files.' },
  { pattern: new RegExp(`${START}git\\s+branch\\s+(?:.*\\s)?-D\\b`), reason: 'Deletes a branch, merged or not.' },
  { pattern: new RegExp(`${START}git\\s+stash\\s+(?:drop|clear)\\b`), reason: 'Deletes stashed work.' },
  { pattern: new RegExp(`${START}dd\\s+(?:.*\\s)?of=`), reason: 'Writes straight over a file or disk.' },
  { pattern: new RegExp(`${START}(?:mkfs(?:\\.\\w+)?|shred|wipefs|fdisk|parted)\\s`), reason: 'Erases or reformats a disk.' },
  { pattern: new RegExp(`${START}truncate\\s`), reason: 'Cuts a file short.' },
  { pattern: new RegExp(`${START}(?:chmod|chown)\\s+(?:.*\\s)?-[a-zA-Z]*R`), reason: 'Changes permissions on a whole folder tree.' },
  { pattern: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/i, reason: 'Deletes data from a database.' },
  { pattern: new RegExp(`${START}kubectl\\s+(?:.*\\s)?delete\\b`), reason: 'Deletes cluster resources.' },
  { pattern: new RegExp(`${START}terraform\\s+(?:destroy|apply)\\b`), reason: 'Changes or destroys cloud resources.' },
  { pattern: new RegExp(`${START}docker\\s+(?:(?:container|image|volume|network)\\s+)?(?:rm|rmi|prune)\\b|${START}docker\\s+system\\s+prune\\b`), reason: 'Deletes containers, images or volumes.' },
  { pattern: />\s*\/dev\/(?:sd|nvme|disk)/, reason: 'Writes straight over a disk.' },
  { pattern: /:\(\)\s*\{/, reason: 'Looks like a fork bomb.' },
  // A plain `>` onto an existing file replaces it; `>>` only adds.
  { pattern: /(?:^|[^>&0-9])>\s*(?![>&]|\/dev\/null)\S/, reason: 'Replaces the contents of a file.' },
];

const CAUTION: readonly Rule[] = [
  { pattern: new RegExp(`${START}(?:sudo|doas|su)\\s`), reason: 'Runs as the administrator.' },
  { pattern: new RegExp(`${START}(?:curl|wget)\\s[^|]*\\|\\s*(?:sudo\\s+)?(?:ba|z|da)?sh\\b`), reason: 'Runs a script straight from the internet.' },
  { pattern: new RegExp(`${START}git\\s+push\\b`), reason: 'Sends commits to the remote.' },
  { pattern: new RegExp(`${START}(?:npm|pnpm|yarn)\\s+publish\\b`), reason: 'Publishes a package.' },
  { pattern: new RegExp(`${START}(?:ssh|scp|rsync|sftp)\\s`), reason: 'Connects to another machine.' },
  { pattern: new RegExp(`${START}(?:curl|wget)\\s`), reason: 'Fetches from the internet.' },
  { pattern: new RegExp(`${START}(?:npm|pnpm|yarn)\\s+(?:install|i|add)\\b|${START}pip3?\\s+install\\b|${START}(?:apt|apt-get|brew|dnf|yum)\\s+install\\b`), reason: 'Installs software.' },
  { pattern: new RegExp(`${START}(?:gh\\s+(?:pr|release|repo)\\s+(?:create|merge|delete|edit)|gh\\s+api\\b)`), reason: 'Changes something on GitHub.' },
  { pattern: new RegExp(`${START}(?:kill|pkill|killall)\\s`), reason: 'Stops running programs.' },
  { pattern: new RegExp(`${START}(?:mv|cp)\\s+(?:.*\\s)?-[a-zA-Z]*f`), reason: 'Overwrites files without asking.' },
];

export function riskOf(command: string): RiskTag {
  const destructive = DESTRUCTIVE.find((rule) => rule.pattern.test(command));
  if (destructive !== undefined) {
    return { risk: 'destructive', label: 'Deletes or overwrites', reason: destructive.reason };
  }
  const caution = CAUTION.find((rule) => rule.pattern.test(command));
  if (caution !== undefined) {
    return { risk: 'caution', label: 'Take a look', reason: caution.reason };
  }
  return { risk: 'normal', label: 'Runs a command', reason: null };
}
