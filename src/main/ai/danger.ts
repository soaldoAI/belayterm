/**
 * Commands in an AI answer that could do real damage if run as written (RTM F-48f). The
 * answer is shown as plain text either way; a line matching one of these is also listed under
 * a red warning, so a planted or mistaken suggestion is not copied without a second look.
 * A warning, never a filter: hiding the line would hide what the model actually said.
 */
const RISKY: readonly { pattern: RegExp; why: string }[] = [
  { pattern: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)+/, why: 'deletes files, possibly a whole folder, with no undo' },
  { pattern: /\bdd\s+[^\n]*\bof=/, why: 'writes straight onto a disk or file' },
  { pattern: /\bmkfs(?:\.\w+)?\b/, why: 'formats a disk, erasing it' },
  { pattern: /\bchmod\s+(?:-R\s+)?0?777\b/, why: 'lets anyone read and change the files' },
  { pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/, why: 'runs a script from the internet without showing it first' },
  { pattern: /StrictHostKeyChecking\s*=?\s*no/i, why: "turns off the check that you are talking to the right server" },
  { pattern: /UserKnownHostsFile\s*=?\s*\/dev\/null/i, why: "turns off the check that you are talking to the right server" },
  { pattern: /\bkill\s+-9\s+-1\b|\bkillall\b|\bpkill\s+-f\b/, why: 'stops many programs at once' },
  { pattern: /\btmux\s+kill-(?:server|session)\b/, why: 'ends tmux sessions and everything running in them' },
  { pattern: /\bshutdown\b|\breboot\b|\bhalt\b|\bpoweroff\b/, why: 'turns the server off or restarts it' },
  { pattern: /\bgit\s+(?:push\s+[^\n]*--force|reset\s+--hard|clean\s+-[a-z]*f)/, why: 'throws away work in git' },
  { pattern: /:\(\)\s*\{\s*:\|:&\s*\};:/, why: 'a fork bomb: it brings the server down' },
  { pattern: />\s*\/dev\/sd[a-z]\b/, why: 'writes straight onto a disk' },
];

export interface DangerNote {
  /** The line of the answer, trimmed and at most 300 characters. */
  line: string;
  why: string;
}

export function riskyLines(answer: string): DangerNote[] {
  const notes: DangerNote[] = [];
  for (const raw of answer.split('\n')) {
    const hit = RISKY.find((risk) => risk.pattern.test(raw));
    if (hit !== undefined) {
      notes.push({ line: raw.trim().slice(0, 300), why: hit.why });
    }
  }
  return notes.slice(0, 20);
}
