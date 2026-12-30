/**
 * Agent status per window (DESIGN §5, "AI agent awareness"), against output captured from
 * real tmux 3.1c–3.5a by test/fixtures/tmux/capture-panes.sh.
 *
 * What the captures pinned down: a busy shell loop and a script waiting at `read` both report
 * `bash`/`sh` as their command, just as an idle shell does — so "a shell" never means "idle"
 * by itself.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  AWAITING_AFTER_SECONDS,
  classifyPane,
  isShell,
  parsePaneReport,
  readPaneReport,
  rollUp,
  RUNNING_WITHIN_SECONDS,
  statusesBySession,
  withAgentStatus,
  type PaneReport,
  type PaneState,
} from '../../src/main/tmux/agent-status';
import { AGENT_STATUS_SCRIPT, agentStatusCommand, LAST_LINES, PANE_FORMAT } from '../../src/main/tmux/commands';
import type { TmuxSessionSummary } from '../../src/shared/ipc';
import { paneCaptures, section } from '../helpers/tmux-fixtures';
import { repoPath } from '../helpers/source';

const captures = paneCaptures();

function report(capture: (typeof captures)[number]): PaneReport {
  const run = section(capture, 'panes');
  expect(run.code).toBe(0);
  const parsed = readPaneReport({ code: run.code, stdout: run.output, stderr: '' });
  expect(parsed).not.toBeNull();
  return parsed as PaneReport;
}

/** The same report, read as if `seconds` had passed with nothing printed. */
const later = (from: PaneReport, seconds: number): PaneReport => ({ ...from, now: from.now + seconds });

describe('the fixtures', () => {
  it('cover four tmux versions, oldest to newest', () => {
    expect(captures.map((capture) => capture.version)).toEqual(['tmux 3.1c', 'tmux 3.2a', 'tmux 3.4', 'tmux 3.5a']);
  });

  it('were captured with exactly the script the app sends', () => {
    // If the two drift, the fixtures prove nothing about what the app reads.
    const script = readFileSync(repoPath('test', 'fixtures', 'tmux', 'capture-panes.sh'), 'utf8');
    expect(script).toContain(`script='${AGENT_STATUS_SCRIPT}'`);
    expect(AGENT_STATUS_SCRIPT).toContain(PANE_FORMAT);
    expect(agentStatusCommand()).toBe(`sh -c '${AGENT_STATUS_SCRIPT}'`);
  });
});

describe.each(captures)('the agent-status script on $version', (capture) => {
  it('reads every pane of every session, and the last line of each active pane', () => {
    const read = report(capture);
    expect(read.panes.map((pane) => `${pane.sessionId} ${pane.windowId} ${pane.paneId}`).sort()).toEqual(
      ['$0 @0 %0', '$0 @1 %1', '$0 @2 %2', '$0 @3 %3', '$0 @4 %4', '$0 @5 %5', '$0 @5 %6', '$0 @6 %7', '$1 @7 %8'].sort(),
    );
    // Only active panes are captured: %5 is the split window's inactive one.
    expect([...read.lastLines.keys()].sort()).toEqual(['%0', '%1', '%2', '%3', '%4', '%6', '%7', '%8'].sort());
    expect(read.lastLines.get('%2')).toEqual(['Continue? [y/N]']);
    // Up to four lines, oldest first, blank ones left out.
    expect(read.lastLines.get('%1')).toEqual(['tick', 'tick', 'tick', 'tick']);
    // The agent-like screen: its input line is NOT the last line, which is why four are read.
    expect(read.lastLines.get('%7')).toEqual(['────────', '❯', '────────', '  ⏵⏵ auto mode']);
  });

  it('reads exit statuses kept by remain-on-exit', () => {
    const panes = report(capture).panes;
    expect(panes.find((pane) => pane.paneId === '%3')).toMatchObject({ dead: true, deadStatus: 0 });
    expect(panes.find((pane) => pane.paneId === '%4')).toMatchObject({ dead: true, deadStatus: 3 });
    expect(panes.find((pane) => pane.paneId === '%0')).toMatchObject({ dead: false, deadStatus: null });
  });

  it('reports a shell loop and a script at `read` as a shell — the trap the captures found', () => {
    const panes = report(capture).panes;
    for (const id of ['%1', '%2']) {
      expect(isShell(panes.find((pane) => pane.paneId === id)?.command ?? '')).toBe(true);
    }
  });

  it('as captured, three seconds in: idle shells, running work, finished and failed', () => {
    const statuses = statusesBySession(report(capture));
    expect(statuses.get('$0')?.windows).toEqual([
      { windowId: '@0', status: 'idle-shell' },
      { windowId: '@1', status: 'running' },
      // Printed its question three seconds ago: too soon to call it waiting.
      { windowId: '@2', status: 'running' },
      { windowId: '@3', status: 'finished' },
      { windowId: '@4', status: 'failed' },
      // The window's ACTIVE pane decides: the busy one, not the idle one beside it.
      { windowId: '@5', status: 'running' },
      // Drew its screen three seconds ago.
      { windowId: '@6', status: 'running' },
    ]);
    expect(statuses.get('$0')?.agentStatus).toBe('failed');
    expect(statuses.get('$1')).toEqual({ agentStatus: 'idle-shell', windows: [{ windowId: '@7', status: 'idle-shell' }] });
  });

  it('two minutes on with nothing printed: the question is awaiting you, and nothing is claimed for the rest', () => {
    const statuses = statusesBySession(later(report(capture), 120));
    expect(statuses.get('$0')?.windows).toEqual([
      { windowId: '@0', status: 'idle-shell' },
      // Quiet, and "tick" is not a question: no claim at all.
      { windowId: '@1', status: null },
      { windowId: '@2', status: 'awaiting-you' },
      { windowId: '@3', status: 'finished' },
      { windowId: '@4', status: 'failed' },
      { windowId: '@5', status: null },
      // Claude Code's layout, quiet at its `❯` line above a status bar (regression, 2026-12-23:
      // reading only the last line, the status bar, gave real Claude Code windows no hint).
      { windowId: '@6', status: 'awaiting-you' },
    ]);
    expect(statuses.get('$0')?.agentStatus).toBe('awaiting-you');
  });

  it('with no tmux server: no report, so no hints', () => {
    const run = section(capture, 'no server');
    expect(run.code).toBe(1);
    expect(readPaneReport({ code: run.code, stdout: run.output, stderr: '' })).toBeNull();
  });
});

describe('reading the report', () => {
  const real = section(captures[captures.length - 1] ?? captures[0]!, 'panes').output;

  it('refuses output with no clock line, or no @@last marker', () => {
    expect(parsePaneReport(real.replace(/^@@now \d+\n/, ''))).toBeNull();
    expect(parsePaneReport(real.replace('@@last\n', ''))).toBeNull();
  });

  it('refuses a pane line it does not recognise — a shell startup file printing, say', () => {
    expect(parsePaneReport(real.replace('@@last', 'Welcome to the server!\n@@last'))).toBeNull();
    expect(parsePaneReport(real.replace(/\$0\|@0\|%0\|1\|0\|/, '$0|@0|%0|2|0|'))).toBeNull();
  });

  it('keeps a `|` in a command name, since the command is the last field', () => {
    const odd = real.replace(/(\$1\|@7\|%8\|1\|0\|\|\d+\|)\w+/, '$1a|b');
    expect(parsePaneReport(odd)?.panes.find((pane) => pane.paneId === '%8')?.command).toBe('a|b');
  });

  it('refuses a screen line without its pane id, or more lines for a pane than were asked for', () => {
    expect(parsePaneReport(real.replace('%2 Continue?', 'Continue?'))).toBeNull();
    expect(parsePaneReport(real.replace('%2 Continue?', '%2 one\n%2 two\n%2 three\n%2 four\n%2 Continue?'))).toBeNull();
  });

  it('gives no report for a failed run, whatever it printed', () => {
    expect(readPaneReport({ code: 127, stdout: '', stderr: '' })).toBeNull();
    expect(readPaneReport({ code: null, stdout: real, stderr: '' })).toBeNull();
  });
});

describe('classifying one window', () => {
  const pane = (overrides: Partial<PaneState> = {}): PaneState => ({
    sessionId: '$0',
    windowId: '@0',
    paneId: '%0',
    active: true,
    dead: false,
    deadStatus: null,
    activityAt: 1000,
    command: 'node',
    ...overrides,
  });
  const quiet = 1000 + AWAITING_AFTER_SECONDS;
  const busy = 1000 + RUNNING_WITHIN_SECONDS;

  it.each([
    ['a shell at its prompt', pane({ command: 'bash' }), ['alice@box:~$'], quiet, 'idle-shell'],
    ['a login shell, reported with a dash', pane({ command: '-zsh' }), ['~ %'], quiet, 'idle-shell'],
    ['a root shell', pane({ command: 'sh' }), ['/ #'], busy, 'idle-shell'],
    ['an agent that printed just now', pane(), ['Thinking…'], busy, 'running'],
    ['an agent quiet at its own > prompt', pane(), ['> '], quiet, 'awaiting-you'],
    ['python waiting at >>>', pane({ command: 'python3' }), ['>>> '], quiet, 'awaiting-you'],
    [
      "Claude Code at its input line, under a status bar",
      pane({ command: 'claude' }),
      ['────────', '❯\u00a0', '────────', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'],
      quiet,
      'awaiting-you',
    ],
    ['Claude Code asking permission', pane({ command: 'claude' }), ['Do you want to make this edit?', '❯ 1. Yes', '  2. No'], quiet, 'awaiting-you'],
    ['an agent asking to proceed', pane(), ['Do you want to make this edit to app.ts?'], quiet, 'awaiting-you'],
    ['a yes/no question', pane({ command: 'apt' }), ['Do you want to continue? [Y/n]'], quiet, 'awaiting-you'],
    ['a (yes/no) question', pane({ command: 'ssh' }), ['Are you sure you want to continue connecting (yes/no/[fingerprint])'], quiet, 'awaiting-you'],
    ['a long build gone quiet', pane({ command: 'make' }), ['Compiling 1214 of 3000'], quiet, null],
    ['a build that ends in brackets', pane({ command: 'make' }), ['Built in 2.3s (cached)'], quiet, null],
    ['a log line ending [OK]', pane({ command: 'node' }), ['migrations [OK]'], quiet, null],
    ['quiet, but not for long enough', pane(), ['> '], quiet - 1, null],
    ['a script waiting at read', pane({ command: 'bash' }), ['Continue? [y/N]'], quiet, 'awaiting-you'],
    ["a shell's continuation prompt is not an agent's", pane({ command: 'bash' }), ['> '], quiet, 'idle-shell'],
    ['a dead pane with no status', pane({ dead: true }), [], quiet, null],
  ] as const)('%s', (_name, state, line, now, expected) => {
    expect(classifyPane(state, line, now)).toBe(expected);
  });

  it.each(['question', 'bash-prompt', 'bash-prompt-2'])("sees Claude Code's open menu when its ❯ line is above the lines read (its card stayed under Running): %s", (name) => {
    const screen = readFileSync(repoPath(`test/fixtures/agents/claude-code-2.1.355-${name}.txt`), 'utf8');
    const read = screen.split('\n').filter((line) => line.trim() !== '').slice(-LAST_LINES);
    expect(read.some((line) => line.includes('❯'))).toBe(false);
    expect(classifyPane(pane({ command: 'claude' }), read, quiet)).toBe('awaiting-you');
    expect(classifyPane(pane({ command: 'claude' }), read, busy)).toBe('running');
  });

  it('never calls a quiet shell running a script "idle" when its last line is not a prompt', () => {
    expect(classifyPane(pane({ command: 'bash' }), ['Copying files…'], quiet)).toBeNull();
  });
});

describe('rolling up a session', () => {
  it('shows the status most worth a look', () => {
    expect(rollUp(['idle-shell', 'running', 'awaiting-you'])).toBe('awaiting-you');
    expect(rollUp(['finished', 'failed', 'running'])).toBe('failed');
    expect(rollUp(['idle-shell', 'finished'])).toBe('finished');
    expect(rollUp([null, null])).toBeNull();
    expect(rollUp([])).toBeNull();
  });
});

describe('a window tmux calls dead without saying how', () => {
  // Seen on tmux 3.2a on a busy server: `pane_dead` 1 and `pane_dead_status` empty, until
  // another program ends. Without the mark it reads as a window with nothing to report.
  it('is marked as ended; one with a status, or alive, is not', () => {
    const one = (windowId: string, dead: boolean, deadStatus: number | null): PaneState => ({
      sessionId: '$0', windowId, paneId: windowId.replace('@', '%'), active: true, dead, deadStatus, activityAt: 0, command: 'sh',
    });
    const read = { now: 100, panes: [one('@0', true, null), one('@1', true, 3), one('@2', false, null)], lastLines: new Map() };
    expect(statusesBySession(read).get('$0')?.windows).toEqual([
      { windowId: '@0', status: null, ended: true },
      { windowId: '@1', status: 'failed' },
      { windowId: '@2', status: null },
    ]);
  });
});

describe('which windows may hold an AI agent (RTM F-93, the warning before pasting a secret)', () => {
  it('goes by the program, and forgets one that has ended', () => {
    const one = (windowId: string, command: string, dead = false): PaneState => ({
      sessionId: '$0', windowId, paneId: windowId.replace('@', '%'), active: true, dead, deadStatus: dead ? 0 : null, activityAt: 0, command,
    });
    const read = { now: 100, panes: [one('@0', 'claude'), one('@1', 'node'), one('@2', 'bash'), one('@3', 'claude', true)], lastLines: new Map() };
    expect(statusesBySession(read).get('$0')?.windows.map((window) => window.agent)).toEqual([true, true, undefined, undefined]);
  });
});

describe('what reaches the renderer', () => {
  const sessions: TmuxSessionSummary[] = [
    { id: '$0', name: 'work', windows: 6, attachedClients: 0, createdAt: 1, lastActivityAt: 1, agentStatus: null, windowStatuses: [], folder: null },
    { id: '$9', name: 'gone', windows: 1, attachedClients: 0, createdAt: 1, lastActivityAt: 1, agentStatus: null, windowStatuses: [], folder: null },
  ];

  it('status words and window ids only — never the text they were guessed from (DESIGN §6)', () => {
    const read = report(captures[0]!);
    const out = JSON.stringify(withAgentStatus(sessions, read));
    for (const line of [...read.lastLines.values()].flat()) {
      if (line.trim() !== '') {
        expect(out).not.toContain(line);
      }
    }
    expect(out).not.toContain('Continue?');
  });

  it('no hints at all when there is no report, and none for a session the report does not know', () => {
    expect(withAgentStatus(sessions, null).map((session) => [session.agentStatus, session.windowStatuses])).toEqual([
      [null, []],
      [null, []],
    ]);
    expect(withAgentStatus(sessions, report(captures[0]!))[1]).toMatchObject({ agentStatus: null, windowStatuses: [], folder: null });
  });
});
