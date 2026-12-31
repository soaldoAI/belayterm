/**
 * Claude Code's own status (DESIGN §5, "Asking the agent itself"), against the script's output
 * from a real tmux with four real Claude Code 2.1.355 sessions: %0 idle, %1 at a permission
 * prompt, %2 at a question, %3 a plain shell, %4 idle inside a wrapper script. The folders,
 * titles and session ids in the recording were replaced, and other programs' lines left out.
 */
import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AWAITING_AFTER_SECONDS, statusesBySession, type PaneReport, type PaneState } from '../../src/main/tmux/agent-status';
import { mayRunClaude, readClaudeAgents, type AgentReport } from '../../src/main/tmux/claude-agents';
import { CLAUDE_AGENTS_SCRIPT, claudeAgentsCommand, type RemoteCommand } from '../../src/main/tmux/commands';
import { ASK_CLAUDE_AGAIN_MS, ASK_CLAUDE_RETRY_MS, createHostService } from '../../src/main/ssh/host-service';
import type { OpenConnection } from '../../src/main/ssh/transport';
import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';
import { repoPath } from '../helpers/source';
import { section, tmuxCaptures } from '../helpers/tmux-fixtures';

const RECORDED = readFileSync(repoPath('test', 'fixtures', 'agents', 'claude-agents-2.1.355.txt'), 'utf8');
const ok = (stdout: string): { code: number; stdout: string; stderr: string } => ({ code: 0, stdout, stderr: '' });
const read = (stdout: string): Map<string, AgentReport> => {
  const reports = readClaudeAgents(ok(stdout));
  expect(reports).not.toBeNull();
  return reports as Map<string, AgentReport>;
};
/** What an idle Claude and a waiting one both show: the input line above a status bar. */
const INPUT_SCREEN = ['────────', '❯\u00a0', '────────', '  ⏵⏵ auto mode'];

const pane = (n: number, over: Partial<PaneState> = {}): PaneState => ({
  sessionId: '$0',
  windowId: `@${String(n)}`,
  paneId: `%${String(n)}`,
  active: true,
  dead: false,
  deadStatus: null,
  activityAt: 1000,
  command: 'claude',
  ...over,
});
const report = (panes: PaneState[]): PaneReport => ({
  now: 1000 + AWAITING_AFTER_SECONDS,
  panes,
  lastLines: new Map(panes.map((each) => [each.paneId, INPUT_SCREEN])),
});

describe('reading what Claude Code says', () => {
  it('matches each real session to its pane, through a wrapper script too', () => {
    expect([...read(RECORDED)]).toEqual([
      ['%0', { status: 'stopped' }],
      ['%1', { status: 'awaiting-you', asks: 'permission' }],
      ['%2', { status: 'awaiting-you', asks: 'question' }],
      ['%4', { status: 'stopped' }],
    ]);
  });

  it('an idle Claude is stopped, not "awaiting you" (Needs attention listed nearly every finished agent)', () => {
    const panes = report([pane(0), pane(1)]);
    expect(statusesBySession(panes).get('$0')?.windows[0]?.status).toBe('awaiting-you');
    expect(statusesBySession(panes, read(RECORDED)).get('$0')).toEqual({
      agentStatus: 'awaiting-you',
      windows: [
        { windowId: '@0', status: 'stopped', agent: true, reported: true },
        { windowId: '@1', status: 'awaiting-you', agent: true, reported: true, asks: 'permission' },
      ],
    });
  });

  it('a question counts in a pane beside the active one, and a dead pane borrows nothing', () => {
    const beside = report([pane(3, { command: 'bash' }), pane(1, { windowId: '@3', active: false })]);
    expect(statusesBySession(beside, read(RECORDED)).get('$0')?.windows).toEqual([
      { windowId: '@3', status: 'awaiting-you', agent: true, reported: true, asks: 'permission' },
    ]);
    const dead = report([pane(0, { dead: true, deadStatus: 3 })]);
    expect(statusesBySession(dead, read(RECORDED)).get('$0')?.windows).toEqual([{ windowId: '@0', status: 'failed' }]);
  });

  it('busy is running, however long it has been quiet', () => {
    const busy = read(RECORDED.replaceAll('"status": "idle"', '"status": "busy"'));
    expect(statusesBySession(report([pane(0)]), busy).get('$0')?.windows[0]).toMatchObject({ status: 'running', reported: true });
  });

  it('a status it does not know is no report', () => {
    expect([...read(RECORDED.replaceAll('"status": "idle"', '"status": "dreaming"')).keys()]).toEqual(['%1', '%2']);
  });

  it('a Claude put aside with Ctrl+Z, or without a terminal here, matches no pane', () => {
    expect(read(RECORDED.replaceAll('Ssl+', 'Tsl')).has('%0')).toBe(false);
    expect(read(RECORDED.replace(/@@ps\n[\s\S]*@@claude/, '@@ps\n@@claude')).size).toBe(0);
  });

  it('reads macOS terminal names', () => {
    const mac = '@@tty\n%7 /dev/ttys003\n@@ps\nttys003   411 S+  \n@@claude\n[{"pid":411,"status":"idle"}]\n';
    expect(read(mac).get('%7')).toEqual({ status: 'stopped' });
  });

  it('text from a startup file before the answer does no harm; anything else wrong is no answer', () => {
    expect(read(`Welcome!\n${RECORDED}`).size).toBe(4);
    expect(readClaudeAgents({ code: 1, stdout: RECORDED, stderr: "error: unknown option '--json'" })).toBeNull();
    for (const bad of ['', '@@claude\n[]', RECORDED.slice(0, -20), RECORDED.replace(/@@claude\n[\s\S]*/, '@@claude\n{}')]) {
      expect(readClaudeAgents(ok(bad))).toBeNull();
    }
    expect(read(RECORDED.replace(/@@claude\n[\s\S]*/, '@@claude\n[null, 3, {"pid":"1"}]')).size).toBe(0);
  });

  it('keeps no title, folder or session id (DESIGN §6)', () => {
    expect(RECORDED).toContain('A private title');
    expect(JSON.stringify([...read(RECORDED)])).not.toMatch(/private|alice|0000/);
  });

  it('asks only where a pane may be running Claude; some systems show its version as its name', () => {
    const idle = report([pane(0, { command: 'bash' }), pane(1, { command: 'vim' })]);
    idle.lastLines.set('%0', ['alice@web:~$ ']);
    expect(mayRunClaude(idle)).toBe(false);
    // Symptom: a Claude started by a script is `sh` to tmux, and was never asked.
    expect(mayRunClaude(report([pane(0, { command: 'sh' })]))).toBe(true);
    expect(mayRunClaude(report([pane(0, { dead: true })]))).toBe(false);
    for (const command of ['claude', 'node', '2.1.355']) {
      expect(mayRunClaude(report([pane(0, { command })]))).toBe(true);
    }
  });

  it('is a fixed text that only lists', () => {
    expect(claudeAgentsCommand()).toBe(`sh -c '${CLAUDE_AGENTS_SCRIPT}'`);
    expect(CLAUDE_AGENTS_SCRIPT.split('; ').filter((part) => part.startsWith('"$C"'))).toEqual(['"$C" agents --json </dev/null 2>/dev/null']);
  });
});

describe('asking a host', () => {
  const LISTED = section(tmuxCaptures().find((capture) => capture.version === 'tmux 3.5a')!, 'list-sessions').output;
  const PANES = '@@now 2000\n$0|@0|%0|1|0||1000|claude\n@@last\n%0 ❯ \n';

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a Claude too old to answer is left alone for a while, one that is slow for less, and the guess stands', async () => {
    let asked = 0;
    let answer: { code: number; stdout: string; stderr: string } | null = { code: 1, stdout: '', stderr: '' };
    const connection: OpenConnection = {
      close: () => undefined,
      onLost: () => undefined,
      run: (command: RemoteCommand) => Promise.resolve(ok(command.includes('capture-pane') ? PANES : LISTED)),
      runWithInput: (command: RemoteCommand) => {
        expect(command).toBe(claudeAgentsCommand());
        asked += 1;
        return answer === null ? Promise.reject(new Error('timed out')) : Promise.resolve(answer);
      },
      openChannel: () => Promise.reject(new Error('not used here')),
      openShell: () => Promise.reject(new Error('not used here')),
    };
    const states: string[] = [];
    const service = createHostService({
      files: fixtureFiles,
      environment: fixtureEnvironment(),
      notify: (event) => states.push(event.state),
      connector: () => Promise.resolve(connection),
    });
    await service.list();
    service.connect('web');
    await vi.waitFor(() => expect(states.at(-1)).toBe('connected'));
    vi.useFakeTimers({ toFake: ['Date'] });
    const window = async (): Promise<unknown> => {
      const listed = await service.listSessions('web');
      return listed.ok ? listed.sessions.find((each) => each.id === '$0')?.windowStatuses[0] : listed;
    };
    expect(await window()).toEqual({ windowId: '@0', status: 'awaiting-you', agent: true });
    await window();
    expect(asked).toBe(1);
    vi.setSystemTime(Date.now() + ASK_CLAUDE_AGAIN_MS + 1);
    answer = ok('@@tty\n%0 /dev/pts/1\n@@ps\npts/1 5 S+\n@@claude\n[{"pid":5,"status":"idle"}]\n');
    expect(await window()).toEqual({ windowId: '@0', status: 'stopped', agent: true, reported: true });
    await window();
    expect(asked).toBe(3);
    answer = null;
    expect(await window()).toMatchObject({ status: 'awaiting-you' });
    await window();
    expect(asked).toBe(4);
    vi.setSystemTime(Date.now() + ASK_CLAUDE_RETRY_MS + 1);
    await window();
    expect(asked).toBe(5);
    service.shutdown();
  });
});
