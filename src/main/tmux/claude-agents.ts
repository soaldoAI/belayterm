/**
 * Claude Code's own word on what it is doing (DESIGN §5, "Asking the agent itself"), read with
 * `claude agents --json` and matched to tmux panes.
 *
 * Why: a Claude that has finished and one that waits for an answer draw the same input line, so
 * the guess from the screen called nearly every finished agent "awaiting you". Claude knows.
 * Checked on 2.1.355 with a real permission prompt and a real question (2026-12-31).
 *
 * The listing also holds folders and conversation titles. Only the process id, the status and
 * what it waits for are read; the rest is dropped here, never kept, logged or passed on.
 */
import type { AgentAsks, AgentStatus } from '../../shared/ipc.js';
import { classifyPane, SHELLS, type PaneReport } from './agent-status.js';
import type { RemoteResult } from './sessions.js';

export interface AgentReport {
  status: Extract<AgentStatus, 'running' | 'awaiting-you' | 'stopped'>;
  asks?: AgentAsks;
}

/** Far more than anyone runs; beyond it the listing is not trusted. */
const MAX_AGENTS = 1000;

/** Programs Claude Code can show up as in tmux. Some systems show its version as its name. */
const MAY_BE_CLAUDE = /^(claude|node|bun|\d+\.\d+\.\d+)$/;

/**
 * Whether asking is worth a command at all: where nothing can be Claude, nothing is asked. A
 * shell that is not at its prompt counts, since tmux names a Claude started by a script `sh`.
 * Only an active pane's last lines are known, so a shell in another pane does not count.
 */
export function mayRunClaude(report: PaneReport): boolean {
  return report.panes.some(
    (pane) =>
      !pane.dead &&
      (MAY_BE_CLAUDE.test(pane.command) ||
        (pane.active && SHELLS.has(pane.command) && classifyPane(pane, report.lastLines.get(pane.paneId), report.now) !== 'idle-shell')),
  );
}

/** A status this version of belayterm does not know is no report, not the nearest-sounding one. */
function reportOf(entry: Record<string, unknown>): AgentReport | null {
  switch (entry['status']) {
    case 'busy':
      return { status: 'running' };
    case 'idle':
      return { status: 'stopped' };
    case 'waiting':
      return entry['waitingFor'] === 'permission prompt'
        ? { status: 'awaiting-you', asks: 'permission' }
        : entry['waitingFor'] === 'input needed'
          ? { status: 'awaiting-you', asks: 'question' }
          : { status: 'awaiting-you' };
    default:
      return null;
  }
}

/** With two on one terminal, the one most worth a look. */
const ORDER = ['awaiting-you', 'running', 'stopped'] as const;

/** Reports by pane id, or null when the answer is not what the script prints. */
export function readClaudeAgents(result: RemoteResult): Map<string, AgentReport> | null {
  if (result.code !== 0) {
    return null;
  }
  const lines = result.stdout.split('\n');
  const ttyAt = lines.indexOf('@@tty');
  const psAt = lines.indexOf('@@ps', ttyAt);
  const claudeAt = lines.indexOf('@@claude', psAt);
  // Text a shell startup file prints comes first, and does no harm there.
  if (ttyAt === -1 || psAt === -1 || claudeAt === -1) {
    return null;
  }
  let listing: unknown;
  try {
    listing = JSON.parse(lines.slice(claudeAt + 1).join('\n'));
  } catch {
    return null;
  }
  if (!Array.isArray(listing) || listing.length > MAX_AGENTS) {
    return null;
  }

  const ttyOf = new Map<number, string>();
  for (const line of lines.slice(psAt + 1, claudeAt)) {
    // `+`: in the terminal's foreground. A Claude put aside with Ctrl+Z is not what the pane shows.
    const match = /^(\S+)\s+(\d+)\s+\S*\+\S*\s*$/.exec(line);
    if (match !== null) {
      ttyOf.set(Number(match[2]), match[1] ?? '');
    }
  }
  const onTty = new Map<string, AgentReport>();
  for (const entry of listing as unknown[]) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const fields = entry as Record<string, unknown>;
    const tty = typeof fields['pid'] === 'number' ? ttyOf.get(fields['pid']) : undefined;
    const report = reportOf(fields);
    if (tty === undefined || report === null) {
      continue;
    }
    const other = onTty.get(tty);
    if (other === undefined || ORDER.indexOf(report.status) < ORDER.indexOf(other.status)) {
      onTty.set(tty, report);
    }
  }
  const byPane = new Map<string, AgentReport>();
  for (const line of lines.slice(ttyAt + 1, psAt)) {
    const match = /^(%\d+) \/dev\/(\S+)$/.exec(line);
    const report = match === null ? undefined : onTty.get(match[2] ?? '');
    if (match !== null && report !== undefined) {
      byPane.set(match[1] ?? '', report);
    }
  }
  return byPane;
}
