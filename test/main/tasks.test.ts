/**
 * Agent tasks (RTM F-70): the plan, and what is kept. The scripts themselves run for real in
 * test/integration/agent-tasks.itest.ts.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { TaskList, TaskRequest } from '@shared/ipc';
import { parseTaskList, taskStore } from '../../src/main/agents/task-store';
import { createTasks, MAX_TASKS, parseStarted, parseTaskCheck, PLAN_LIFETIME_MS, shellWord, tilde, type TaskSource } from '../../src/main/agents/tasks';
import { agentLine, taskCheckCommand, taskStartCommand, taskStartInput, type SessionName, type TaskStart } from '../../src/main/tmux/commands';
import type { TaskCommandOutcome } from '../../src/main/ssh/host-service';

const checked = (over: Record<string, string> = {}): string => {
  const lines = { agent: 'yes', git: 'repo', name: 'add-vat', home: '/home/alice', here: '/home/alice/shop', top: '/home/alice/shop', sub: '', ...over };
  return `@@task\n${Object.entries(lines).map(([key, value]) => `${key} ${value}\n`).join('')}`;
};
const answer = (stdout: string, code: number | null = 0): TaskCommandOutcome => ({ ok: true, result: { code, stdout, stderr: '' } });
const request: TaskRequest = { hostId: 'box', folder: '~/shop', agent: 'claude-code', brief: 'Add VAT', title: '', ownBranch: true };

let check: TaskCommandOutcome;
let start: TaskCommandOutcome;
let started: TaskStart[];
let list: TaskList;
let clock: number;
const source: TaskSource = {
  checkTask: () => Promise.resolve(check),
  startTask: (_id, plan) => {
    started.push(plan);
    return Promise.resolve(start);
  },
};
const make = () => createTasks(source, { load: () => list, save: (next) => { list = next; } }, () => clock);

beforeEach(() => {
  check = answer(checked());
  start = answer('$3|1735550000|@7\n');
  started = [];
  list = { tasks: [], last: null };
  clock = 1_000;
});

describe('prepare, then start', () => {
  it('starts nothing by itself, and starts exactly the plan it showed', async () => {
    const tasks = make();
    const prepared = await tasks.prepare(request);
    if (!prepared.ok) throw new Error(prepared.problem);
    expect(started).toEqual([]);
    expect(prepared.plan.commands).toEqual([
      'cd ~/shop',
      'git worktree add -b task/add-vat ~/shop-tasks/add-vat HEAD',
      'cd ~/shop-tasks/add-vat',
      'tmux new-session -d -s add-vat',
      "claude 'Add VAT'",
    ]);
    expect(await tasks.start(prepared.plan.id)).toMatchObject({ ok: true });
    expect(started).toEqual([
      { name: 'add-vat', agent: 'claude-code', folder: '/home/alice/shop', worktree: '/home/alice/shop-tasks/add-vat', sub: '', brief: 'Add VAT' },
    ]);
  });

  it('a double click starts one agent, not two', async () => {
    const tasks = make();
    const prepared = await tasks.prepare(request);
    const id = prepared.ok ? prepared.plan.id : '';
    const results = await Promise.all([tasks.start(id), tasks.start(id)]);
    expect(results.map((result) => result.ok)).toEqual([true, false]);
    expect(started).toHaveLength(1);
  });

  it('a plan left on screen for too long is not run', async () => {
    const tasks = make();
    const prepared = await tasks.prepare(request);
    clock += PLAN_LIFETIME_MS + 1;
    expect(await tasks.start(prepared.ok ? prepared.plan.id : '')).toEqual({ ok: false, problem: 'expired' });
    expect(started).toEqual([]);
  });

  it('remembers the task and the choices, never the brief, and no secret in the title', async () => {
    const tasks = make();
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const prepared = await tasks.prepare({ ...request, brief: `Use ${secret} to push the branch` });
    const result = await tasks.start(prepared.ok ? prepared.plan.id : '');
    expect(result).toMatchObject({ ok: true, task: { sessionId: '$3', sessionCreatedAt: 1735550000, windowId: '@7', branch: 'task/add-vat', startedAt: 1_000 } });
    expect(JSON.stringify(list)).not.toContain(secret);
    expect(JSON.stringify(list)).not.toContain('"brief"');
    expect(list.last).toEqual({ hostId: 'box', folder: '~/shop', agent: 'claude-code', ownBranch: true });
  });

  it.each([
    [answer('', 5), 'no-such-folder'],
    [answer('', 127), 'tmux-not-installed'],
    [answer('', null), 'connection-lost'],
    [answer('Welcome!\n'), 'failed'],
    [answer(checked({ agent: 'no' })), 'agent-not-found'],
    [answer(checked({ name: '' })), 'name-taken'],
    [{ ok: false, problem: 'not-connected' } as const, 'not-connected'],
  ])('says what is wrong while checking (%#)', async (outcome, problem) => {
    check = outcome;
    expect(await make().prepare(request)).toEqual({ ok: false, problem });
  });

  it.each([
    [answer('', 6), 'changed'],
    [answer('', 7), 'git-failed'],
    [answer('', 8), 'start-failed'],
  ])('says what is wrong while starting, and remembers no task (%#)', async (outcome, problem) => {
    const tasks = make();
    const prepared = await tasks.prepare(request);
    start = outcome;
    expect(await tasks.start(prepared.ok ? prepared.plan.id : '')).toEqual({ ok: false, problem });
    expect(list.tasks).toEqual([]);
  });

  it.each([
    [{ git: 'none', top: '' }, 'not-git'],
    [{ git: 'missing', top: '' }, 'no-git'],
    [{ git: 'empty' }, 'no-commits'],
  ])('works in the folder itself when there can be no own branch: %j', async (over, branch) => {
    check = answer(checked(over));
    const prepared = await make().prepare(request);
    expect(prepared).toMatchObject({ ok: true, plan: { branch, commands: ['cd ~/shop', 'tmux new-session -d -s add-vat', "claude 'Add VAT'"] } });
  });

  it('forget takes a task off the list and runs nothing', async () => {
    const tasks = make();
    const prepared = await tasks.prepare(request);
    await tasks.start(prepared.ok ? prepared.plan.id : '');
    started = [];
    expect(tasks.forget(list.tasks[0]?.id ?? '').tasks).toEqual([]);
    expect(started).toEqual([]);
  });
});

describe('the server is not trusted', () => {
  it.each([
    checked({ here: 'shop' }),
    checked({ here: '/home/alice/\u202Egnp.shop' }),
    checked({ top: '/home/alice/\u001b[2Jshop' }),
    checked({ name: 'x; rm -rf ~' }),
    checked({ sub: 'web\u200Bsite' }),
    checked({ git: 'yes' }),
    checked({ top: '' }),
    `${checked()}extra\n`,
    checked().replace('@@task\n', ''),
  ])('refuses an answer that is not the script\'s (%#)', (stdout) => {
    expect(parseTaskCheck(stdout)).toBeNull();
  });

  it('takes only ids from the start', () => {
    expect(parseStarted('$3|1735550000|@7\n')).toEqual({ sessionId: '$3', sessionCreatedAt: 1735550000, windowId: '@7' });
    expect(parseStarted('$3|1735550000|@7; ls')).toBeNull();
    expect(parseStarted('hello\n$3|1735550000|@7')).toBeNull();
  });
});

describe('the commands', () => {
  it('no agent is ever started with an option that skips its permission questions', () => {
    expect([agentLine('claude-code'), agentLine('codex'), agentLine('gemini')]).toEqual([
      'exec env -u BELAYTERM_BRIEF claude "$BELAYTERM_BRIEF"',
      'exec env -u BELAYTERM_BRIEF codex "$BELAYTERM_BRIEF"',
      'exec env -u BELAYTERM_BRIEF gemini --prompt-interactive "$BELAYTERM_BRIEF"',
    ]);
  });

  it('hold nothing the user typed: folder and brief travel on stdin', () => {
    const plan: TaskStart = { name: 'x' as SessionName, agent: 'codex', folder: '/srv/PLACE' as TaskStart['folder'], worktree: null, sub: '', brief: 'SAY this' };
    expect(taskStartCommand(plan.name)).not.toMatch(/PLACE|SAY/);
    expect(taskStartInput(plan).toString('utf8')).toMatch(/\n\/srv\/PLACE\n\n\nSAY this$/);
    expect(() => taskStartInput({ ...plan, brief: '--yolo now' })).toThrow('refusing');
    expect(() => taskStartInput({ ...plan, sub: 'a\nb' })).toThrow('refusing');
    expect(() => taskCheckCommand("a'; ls" as SessionName, 'codex')).toThrow('refusing');
    expect(() => taskStartCommand('$(ls)' as SessionName)).toThrow('refusing');
  });

  it('are shown as they would be typed', () => {
    expect(shellWord('~/shop')).toBe('~/shop');
    expect(shellWord('~/my shop')).toBe("~/'my shop'");
    expect(shellWord("it's")).toBe("'it'\\''s'");
    expect(shellWord('~bob')).toBe("'~bob'");
    expect(tilde('/home/alicex', '/home/alice')).toBe('/home/alicex');
    expect(tilde('/srv/x', '/')).toBe('/srv/x');
  });
});

describe('the list on disk', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'belayterm-tasks-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const task = {
    id: 'AbCdEfGhIjKlMnOpQrStUv', title: 'Add VAT', hostId: 'box', agent: 'codex', folder: '~/shop', branch: 'task/add-vat',
    sessionName: 'add-vat', sessionId: '$3', sessionCreatedAt: 5, windowId: '@7', startedAt: 9,
  } as const;

  it('comes back as it was saved, beside the other preferences', () => {
    writeFileSync(join(dir, 'preferences.json'), '{"theme":"dark"}');
    const store = taskStore(() => dir);
    const saved: TaskList = { tasks: [task], last: { hostId: 'box', folder: '~/shop', agent: 'codex', ownBranch: false } };
    store.save(saved);
    expect(store.load()).toEqual(saved);
    expect(JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8'))).toMatchObject({ theme: 'dark' });
  });

  it('drops damaged entries, not the rest', () => {
    const bad = [null, 'x', { ...task, sessionId: '$3; ls' }, { ...task, agent: 'sh' }, { ...task, folder: 'x\ny' }, { ...task, branch: '-D main' }];
    expect(parseTaskList({ tasks: [...bad, task], last: { hostId: 'box' } })).toEqual({ tasks: [task], last: null });
    expect(parseTaskList('nonsense')).toEqual({ tasks: [], last: null });
    expect(parseTaskList({ tasks: Array.from({ length: MAX_TASKS + 5 }, () => task) }).tasks).toHaveLength(MAX_TASKS);
  });
});
