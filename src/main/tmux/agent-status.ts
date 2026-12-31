/**
 * Agent status per window, from what tmux says about its panes (DESIGN §5, "AI agent
 * awareness"). Tested against output captured from real tmux 3.1c–3.5a
 * (test/fixtures/tmux/panes-*.txt).
 *
 * Every status here is a HINT, and "awaiting you" is a guess. Where the evidence does not
 * support one of the five, the answer is null — no hint — never the nearest-sounding one.
 *
 * What a real tmux taught us (the captures): a program started from a shell script, or a
 * script waiting at a shell `read`, reports `bash`/`sh` as its command, exactly as an idle
 * shell does. So a shell is only "idle" when its last line looks like a shell prompt.
 *
 * The last line of each window is read here and nowhere else: it is the user's screen. Only
 * the derived status leaves this file (DESIGN §6).
 */
import type { AgentReport } from './claude-agents.js';
import type { AgentStatus, TmuxSessionSummary, WindowAgentStatus } from '../../shared/ipc.js';
import { LAST_LINES } from './commands.js';
import type { RemoteResult } from './sessions.js';

/** "running": printed something this recently. The design doc's number. */
export const RUNNING_WITHIN_SECONDS = 30;
/** "awaiting you": quiet at least this long, with a question on screen. */
export const AWAITING_AFTER_SECONDS = 60;
/** Far more than anyone runs; beyond it the output is not trusted. */
export const MAX_PANES = 5000;

export interface PaneState {
  sessionId: string;
  windowId: string;
  paneId: string;
  active: boolean;
  dead: boolean;
  /** Null unless dead (and not always then). */
  deadStatus: number | null;
  /** Unix seconds by the server's clock: when the window last printed anything. */
  activityAt: number;
  command: string;
}

export interface PaneReport {
  /** The server's clock when the report was made. */
  now: number;
  panes: PaneState[];
  /**
   * The last non-blank lines of each window's active pane (up to LAST_LINES, oldest first),
   * by pane id, trailing space trimmed.
   */
  lastLines: Map<string, string[]>;
}

const SESSION_ID = /^\$\d+$/;
const WINDOW_ID = /^@\d+$/;
const PANE_ID = /^%\d+$/;
const COUNT = /^\d+$/;
const FIELDS_BEFORE_COMMAND = 7;

function parsePane(line: string): PaneState | null {
  const parts = line.split('|');
  if (parts.length <= FIELDS_BEFORE_COMMAND) {
    return null;
  }
  const [sessionId = '', windowId = '', paneId = '', active = '', dead = '', deadStatus = '', activity = ''] = parts;
  if (
    !SESSION_ID.test(sessionId) ||
    !WINDOW_ID.test(windowId) ||
    !PANE_ID.test(paneId) ||
    !/^[01]$/.test(active) ||
    !/^[01]$/.test(dead) ||
    !(deadStatus === '' || COUNT.test(deadStatus)) ||
    !COUNT.test(activity)
  ) {
    return null;
  }
  return {
    sessionId,
    windowId,
    paneId,
    active: active === '1',
    dead: dead === '1',
    deadStatus: deadStatus === '' ? null : Number(deadStatus),
    activityAt: Number(activity),
    command: parts.slice(FIELDS_BEFORE_COMMAND).join('|'),
  };
}

/**
 * The script's output, or null if any of it is not what the script prints. As with the
 * session list, a partial reading is not shown as a whole one.
 */
export function parsePaneReport(stdout: string): PaneReport | null {
  const lines = stdout.split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  const clock = /^@@now (\d+)$/.exec(lines[0] ?? '');
  if (clock === null) {
    return null;
  }
  const marker = lines.indexOf('@@last');
  if (marker === -1) {
    return null;
  }
  const panes: PaneState[] = [];
  for (const line of lines.slice(1, marker)) {
    const pane = parsePane(line);
    if (pane === null || panes.length >= MAX_PANES) {
      return null;
    }
    panes.push(pane);
  }
  const lastLines = new Map<string, string[]>();
  for (const line of lines.slice(marker + 1)) {
    // sed put the pane id before every line, so every line must start with one.
    const match = /^(%\d+) (.*)$/.exec(line);
    if (match === null || lastLines.size >= MAX_PANES) {
      return null;
    }
    const pane = match[1] ?? '';
    const kept = lastLines.get(pane) ?? [];
    if (kept.length >= LAST_LINES) {
      return null;
    }
    kept.push((match[2] ?? '').trimEnd());
    lastLines.set(pane, kept);
  }
  return { now: Number(clock[1]), panes, lastLines };
}

/** No tmux server is "no panes", like the session list's "no sessions". Anything odd is "no hints". */
export function readPaneReport(result: RemoteResult): PaneReport | null {
  if (result.code === 0) {
    return parsePaneReport(result.stdout);
  }
  return null;
}

/** Coding agents, by the name tmux reports. Codex and Gemini can be plain `node`, so that counts. */
const AGENTS = new Set(['claude', 'codex', 'gemini', 'grok', 'aider', 'cursor-agent', 'opencode', 'node']);

/** Shells, by the name tmux reports. A login shell may be reported with a leading `-`. */
export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'fish', 'ksh', 'mksh', 'tcsh', 'csh', 'nu', 'busybox']);

export function isShell(command: string): boolean {
  return SHELLS.has(command.replace(/^-/, ''));
}

/** What an interactive shell's prompt ends with: `$`, `#`, `%`, `>`, and the popular `❯ ➜ λ`. */
const SHELL_PROMPT = /[$#%>❯➜λ]$/u;

/*
 * The LAST line asking the user something. Deliberately narrow: a false "awaiting you" costs
 * the user a look at a window that did not need one, and the design forbids claiming certainty.
 */
// Brackets only when they offer a choice (`[y/N]`, `(yes/no)`): "Built (cached)", "[OK]" and
// Claude Code's own "(shift+tab to cycle)" status bar end in brackets too.
const QUESTION_END = /(\?|:|\[[^\]]*\/[^\]]*\]|\([^)]*\/[^)]*\))$/;
const QUESTION_WORDS = /(\by\/n\b|\byes\/no\b|press enter|\? for shortcuts|do you want|proceed\?)/i;
/*
 * An agent's (or a REPL's) input line, anywhere in the last few lines: a prompt mark at the
 * start, perhaps inside a box border, then a space (Claude Code uses a no-break space) or
 * nothing. Claude Code `❯ `, its menus `❯ 1. Yes`, Codex `›`, aider and node `> `, python `>>> `.
 */
const INPUT_LINE = /^[\s│┃|]*(>{1,3}|[❯›»▌])(\s|$)/u;

/*
 * The keys line under an agent's open menu. A menu can be taller than LAST_LINES, which leaves
 * its `❯` line out of what is read: Claude Code's multiple-choice questions and its permission
 * prompts with four choices got no hint while they waited (2.1.355, seen 2026-12-30). A working agent says "esc to interrupt".
 */
const MENU_KEYS = /\besc to cancel\b/i;

function looksLikeQuestion(lines: readonly string[], shell: boolean): boolean {
  const last = lines.at(-1) ?? '';
  if (last !== '' && (QUESTION_END.test(last) || QUESTION_WORDS.test(last))) {
    return true;
  }
  if (!shell && MENU_KEYS.test(last)) {
    return true;
  }
  // For a shell, a `>` line is its own prompt (or a continuation), which is idle, not a question.
  return !shell && lines.some((line) => INPUT_LINE.test(line));
}

/** The status of one window, from its active pane. */
export function classifyPane(pane: PaneState, lastLines: readonly string[] | undefined, now: number): AgentStatus | null {
  if (pane.dead) {
    if (pane.deadStatus === null) {
      return null;
    }
    return pane.deadStatus === 0 ? 'finished' : 'failed';
  }
  const lines = (lastLines ?? []).map((line) => line.trimEnd());
  const shell = isShell(pane.command);
  if (shell && SHELL_PROMPT.test(lines.at(-1) ?? '')) {
    return 'idle-shell';
  }
  const quiet = now - pane.activityAt;
  if (quiet <= RUNNING_WITHIN_SECONDS) {
    return 'running';
  }
  if (quiet >= AWAITING_AFTER_SECONDS && looksLikeQuestion(lines, shell)) {
    return 'awaiting-you';
  }
  return null;
}

/** Which status the sidebar shows for a session: the one most worth a look. */
const ROLL_UP_ORDER: readonly AgentStatus[] = ['awaiting-you', 'failed', 'running', 'stopped', 'finished', 'idle-shell'];

export function rollUp(statuses: readonly (AgentStatus | null)[]): AgentStatus | null {
  return ROLL_UP_ORDER.find((status) => statuses.includes(status)) ?? null;
}

/** Each session's windows and roll-up, by session id, from a report. */
export interface SessionStatuses {
  agentStatus: AgentStatus | null;
  windows: WindowAgentStatus[];
}

/**
 * What the agents in a window say of themselves. One in a pane beside the active one counts too:
 * a question there is still a question. The active pane's word wins only when none is waiting.
 */
function reportedFor(pane: PaneState, panes: readonly PaneState[], reports: ReadonlyMap<string, AgentReport>): AgentReport | undefined {
  const waiting = panes
    .filter((each) => each.windowId === pane.windowId && !each.dead)
    .map((each) => reports.get(each.paneId))
    .find((each) => each?.status === 'awaiting-you');
  return waiting ?? (pane.dead ? undefined : reports.get(pane.paneId));
}

const NO_REPORTS: ReadonlyMap<string, AgentReport> = new Map();

export function statusesBySession(report: PaneReport, reports: ReadonlyMap<string, AgentReport> = NO_REPORTS): Map<string, SessionStatuses> {
  const result = new Map<string, SessionStatuses>();
  for (const pane of report.panes) {
    if (!pane.active) {
      continue;
    }
    const entry = result.get(pane.sessionId) ?? { agentStatus: null, windows: [] };
    const reported = reports.size === 0 ? undefined : reportedFor(pane, report.panes, reports);
    entry.windows.push({
      windowId: pane.windowId,
      status: reported?.status ?? classifyPane(pane, report.lastLines.get(pane.paneId), report.now),
      ...(pane.dead && pane.deadStatus === null ? { ended: true as const } : {}),
      ...(!pane.dead && (AGENTS.has(pane.command) || reported !== undefined) ? { agent: true as const } : {}),
      ...(reported === undefined ? {} : { reported: true as const }),
      ...(reported?.asks === undefined ? {} : { asks: reported.asks }),
    });
    result.set(pane.sessionId, entry);
  }
  for (const entry of result.values()) {
    entry.agentStatus = rollUp(entry.windows.map((window) => window.status));
  }
  return result;
}

/** The session list with statuses filled in; with none (all null) when there is no report. */
export function withAgentStatus(
  sessions: readonly TmuxSessionSummary[],
  report: PaneReport | null,
  reports: ReadonlyMap<string, AgentReport> = NO_REPORTS,
): TmuxSessionSummary[] {
  const statuses = report === null ? new Map<string, SessionStatuses>() : statusesBySession(report, reports);
  return sessions.map((session) => {
    const found = statuses.get(session.id);
    return { ...session, agentStatus: found?.agentStatus ?? null, windowStatuses: found?.windows ?? [] };
  });
}
