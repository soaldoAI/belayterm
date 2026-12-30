/**
 * Agent tasks (RTM F-70, F-72, F-87): starting a coding agent on one of the user's servers.
 *
 * The rules, each with its test (test/main/tasks.test.ts):
 *  - Two steps. `prepare` looks at the server and changes nothing; it answers with the exact
 *    commands. `start` takes only that plan's id. The page cannot send a command, a path to
 *    run in or a brief to `start`, so what runs is what the user was shown.
 *  - A plan is used once, and only for a while. Only the user's click on Start uses one.
 *  - The agent asks its own permissions, as always: no option that changes that is ever added.
 *  - Nothing on the server is replaced, moved or deleted.
 *  - What is remembered is on this computer only, and never holds the brief (task-store.ts).
 */
import { randomBytes } from 'node:crypto';
import type {
  TaskBranch,
  TaskChoices,
  TaskList,
  TaskPrepareResult,
  TaskProblem,
  TaskRecord,
  TaskRequest,
  TaskStartResult,
} from '../../shared/ipc.js';
import { nameFrom, titleFrom } from '../../shared/task-brief.js';
import { redact } from '../redact.js';
import type { TaskCommandOutcome } from '../ssh/host-service.js';
import {
  AGENT_PROGRAMS,
  AGENT_PROMPT_FLAG,
  NO_SUCH_FOLDER_EXIT,
  parseSessionFolder,
  parseSessionName,
  TASK_GIT_EXIT,
  TASK_START_EXIT,
  TASK_TAKEN_EXIT,
  TMUX_NOT_FOUND_EXIT,
  type SessionFolder,
  type SessionName,
  type TaskStart,
} from '../tmux/commands.js';
import type { RemoteResult } from '../tmux/sessions.js';

export interface TaskStore {
  load(): TaskList;
  save(list: TaskList): void;
}

export interface TaskSource {
  checkTask(hostId: string, name: SessionName, agent: TaskRequest['agent'], folder: SessionFolder): Promise<TaskCommandOutcome>;
  startTask(hostId: string, start: TaskStart): Promise<TaskCommandOutcome>;
}

export interface TaskControl {
  get(): TaskList;
  /** `request.brief` is already tidied and checked (ipc/handlers.ts, shared/task-brief.ts). */
  prepare(request: TaskRequest): Promise<TaskPrepareResult>;
  start(planId: string): Promise<TaskStartResult>;
  forget(taskId: string): TaskList;
}

/** What the check found, read from its output. */
export interface TaskCheck {
  agentFound: boolean;
  git: 'repo' | 'empty' | 'none' | 'missing';
  name: SessionName | null;
  home: string;
  here: SessionFolder;
  /** The project's top folder; null when it is not a git project. */
  top: SessionFolder | null;
  sub: string;
}

/*
 * A path the server named and main is about to show, then send back. One with characters that
 * do not show, or that change how the rest reads, is refused: the user could not check it.
 */
export function plainPath(value: string): SessionFolder | null {
  return value.startsWith('/') && !/\p{Cf}/u.test(value) ? parseSessionFolder(value) : null;
}

const GIT_WORDS: readonly TaskCheck['git'][] = ['repo', 'empty', 'none', 'missing'];

/** The check's lines, or null if any is not what the script prints. */
export function parseTaskCheck(stdout: string): TaskCheck | null {
  const lines = stdout.split('\n');
  const field = (index: number, label: string): string | null => {
    const line = lines[index];
    return line?.startsWith(`${label} `) === true ? line.slice(label.length + 1) : null;
  };
  const agent = field(1, 'agent');
  const git = GIT_WORDS.find((word) => word === field(2, 'git'));
  const name = field(3, 'name');
  const home = field(4, 'home');
  const here = plainPath(field(5, 'here') ?? '');
  const topText = field(6, 'top');
  const sub = field(7, 'sub');
  if (lines.length !== 9 || lines[0] !== '@@task' || lines[8] !== '' || (agent !== 'yes' && agent !== 'no') || git === undefined) {
    return null;
  }
  if (name === null || home === null || here === null || topText === null || sub === null) {
    return null;
  }
  const top = topText === '' ? null : plainPath(topText);
  const free = name === '' ? null : parseSessionName(name);
  if ((topText !== '' && top === null) || (name !== '' && free === null) || (git === 'repo' && top === null)) {
    return null;
  }
  if (sub !== '' && plainPath(`/${sub}`) === null) {
    return null;
  }
  return { agentFound: agent === 'yes', git, name: free, home, here, top, sub };
}

/** `/home/alice/shop` as `~/shop`, when it is under the user's home. */
export function tilde(path: string, home: string): string {
  if (!home.startsWith('/') || home === '/') {
    return path;
  }
  return path === home ? '~' : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** One argument as it would be typed in a shell: bare when that is safe, else in single quotes. */
export function shellWord(value: string): string {
  if (/^(~|(~\/)?[A-Za-z0-9_./:@%+=,-]+)$/.test(value)) {
    return value;
  }
  // `~` only means home outside quotes.
  const [lead, rest] = value.startsWith('~/') ? ['~/', value.slice(2)] : ['', value];
  return `${lead}'${rest.replace(/'/g, "'\\''")}'`;
}

function branchOf(request: TaskRequest, check: TaskCheck): TaskBranch {
  if (!request.ownBranch) {
    return 'off';
  }
  return ({ repo: 'own', empty: 'no-commits', none: 'not-git', missing: 'no-git' } as const)[check.git];
}

/** What to run, and the same thing as commands to read. Built together, from the same values. */
export function planTask(
  request: TaskRequest,
  check: TaskCheck,
  name: SessionName,
): { start: TaskStart; branch: TaskBranch; commands: string[]; folder: string } | null {
  const branch = branchOf(request, check);
  const { top } = check;
  const own = branch === 'own' && top !== null;
  const worktree = own ? plainPath(`${top}-tasks/${name}`) : null;
  if (own && worktree === null) {
    return null;
  }
  const start: TaskStart = {
    name,
    agent: request.agent,
    folder: own ? top : check.here,
    worktree,
    sub: own ? check.sub.replace(/\/+$/, '') : '',
    brief: request.brief,
  };
  const show = (path: string): string => tilde(path, check.home);
  const works = worktree === null ? start.folder : `${worktree}${start.sub === '' ? '' : `/${start.sub}`}`;
  const flag = AGENT_PROMPT_FLAG[request.agent];
  const commands = [
    `cd ${shellWord(show(start.folder))}`,
    ...(worktree === null
      ? []
      : [`git worktree add -b task/${name} ${shellWord(show(worktree))} HEAD`, `cd ${shellWord(show(works))}`]),
    `tmux new-session -d -s ${name}`,
    `${AGENT_PROGRAMS[request.agent]}${flag === null ? '' : ` ${flag}`} ${shellWord(request.brief)}`,
  ];
  return { start, branch, commands, folder: show(works) };
}

/** `$3|1735550000|@7`, as new-session's `-P -F` prints it. */
export function parseStarted(stdout: string): { sessionId: string; sessionCreatedAt: number; windowId: string } | null {
  const match = /^(\$\d{1,9})\|(\d{1,12})\|(@\d{1,9})$/.exec(stdout.trim());
  return match === null ? null : { sessionId: match[1] ?? '', sessionCreatedAt: Number(match[2]), windowId: match[3] ?? '' };
}

function problemOfCode(result: RemoteResult): TaskProblem {
  switch (result.code) {
    case null:
      return 'connection-lost';
    case NO_SUCH_FOLDER_EXIT:
      return 'no-such-folder';
    case TMUX_NOT_FOUND_EXIT:
      return 'tmux-not-installed';
    case TASK_TAKEN_EXIT:
      return 'changed';
    case TASK_GIT_EXIT:
      return 'git-failed';
    case TASK_START_EXIT:
      return 'start-failed';
    default:
      return 'failed';
  }
}

function problemOfOutcome(outcome: Exclude<TaskCommandOutcome, { ok: true }>): TaskProblem {
  return outcome.problem === 'not-connected' || outcome.problem === 'connection-lost' ? outcome.problem : 'failed';
}

/** Long enough to read the commands; not so long that they describe another day's server. */
export const PLAN_LIFETIME_MS = 10 * 60_000;
const MAX_PLANS = 20;
/** Oldest go first past this. A list longer than this is not read by anyone. */
export const MAX_TASKS = 200;

interface Held {
  hostId: string;
  title: string;
  folder: string;
  branch: TaskBranch;
  start: TaskStart;
  choices: TaskChoices;
  madeAt: number;
}

export function createTasks(source: TaskSource, store: TaskStore, now: () => number = Date.now): TaskControl {
  const plans = new Map<string, Held>();
  const newId = (): string => randomBytes(16).toString('base64url');

  return {
    get: () => store.load(),
    async prepare(request) {
      // The title is shown again later and kept on disk, so nothing secret-shaped stays in it.
      const title = redact(request.title === '' ? titleFrom(request.brief) : request.title);
      const wanted = parseSessionName(nameFrom(title));
      const folder = parseSessionFolder(request.folder);
      if (wanted === null || folder === null) {
        return { ok: false, problem: 'failed' };
      }
      const outcome = await source.checkTask(request.hostId, wanted, request.agent, folder);
      if (!outcome.ok) {
        return { ok: false, problem: problemOfOutcome(outcome) };
      }
      if (outcome.result.code !== 0) {
        return { ok: false, problem: problemOfCode(outcome.result) };
      }
      const check = parseTaskCheck(outcome.result.stdout);
      if (check === null) {
        return { ok: false, problem: 'failed' };
      }
      if (!check.agentFound) {
        return { ok: false, problem: 'agent-not-found' };
      }
      if (check.name === null) {
        return { ok: false, problem: 'name-taken' };
      }
      const planned = planTask(request, check, check.name);
      if (planned === null) {
        return { ok: false, problem: 'failed' };
      }
      const madeAt = now();
      for (const [id, held] of plans) {
        if (plans.size >= MAX_PLANS || madeAt - held.madeAt > PLAN_LIFETIME_MS) {
          plans.delete(id);
        }
      }
      const id = newId();
      plans.set(id, {
        hostId: request.hostId,
        title,
        folder: planned.folder,
        branch: planned.branch,
        start: planned.start,
        choices: { hostId: request.hostId, folder: request.folder, agent: request.agent, ownBranch: request.ownBranch },
        madeAt,
      });
      return { ok: true, plan: { id, title, branch: planned.branch, commands: planned.commands } };
    },
    async start(planId) {
      const held = plans.get(planId);
      // Taken before anything runs: a double click must not start two agents.
      plans.delete(planId);
      if (held === undefined || now() - held.madeAt > PLAN_LIFETIME_MS) {
        return { ok: false, problem: 'expired' };
      }
      const outcome = await source.startTask(held.hostId, held.start);
      if (!outcome.ok) {
        return { ok: false, problem: problemOfOutcome(outcome) };
      }
      // Read before the exit code: a session tmux named was started, whatever came after it.
      const started = parseStarted(outcome.result.stdout);
      if (started === null) {
        return { ok: false, problem: problemOfCode(outcome.result) };
      }
      const task: TaskRecord = {
        id: newId(),
        title: held.title,
        hostId: held.hostId,
        agent: held.start.agent,
        folder: held.folder,
        branch: held.branch === 'own' ? `task/${held.start.name}` : null,
        sessionName: held.start.name,
        ...started,
        startedAt: now(),
      };
      store.save({ tasks: [task, ...store.load().tasks].slice(0, MAX_TASKS), last: held.choices });
      return { ok: true, task };
    },
    forget(taskId) {
      const list = store.load();
      const next = { ...list, tasks: list.tasks.filter((task) => task.id !== taskId) };
      store.save(next);
      return next;
    },
  };
}

/** Until main wires in the real one: no tasks, and none can be started. */
export function noTasks(): TaskControl {
  return {
    get: () => ({ tasks: [], last: null }),
    prepare: () => Promise.resolve({ ok: false, problem: 'failed' }),
    start: () => Promise.resolve({ ok: false, problem: 'expired' }),
    forget: () => ({ tasks: [], last: null }),
  };
}
