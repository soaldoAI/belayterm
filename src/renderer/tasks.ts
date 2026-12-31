/**
 * Where each agent task stands (RTM F-70), worked out from the sessions belayterm already
 * lists: a card moves by itself, and nothing is asked of the server for it.
 *
 * Honest before tidy (DESIGN §5): a window that is gone is "closed", not finished, and a task
 * on a server that is not connected is in no column, because nobody can tell from here.
 *
 * Pure: AgentTasksPanel.tsx draws it.
 */
import type { TaskAgent, TaskProblem, TaskRecord } from '../shared/ipc';
import type { BriefProblem } from '../shared/task-brief';
import type { Host, TmuxSession } from './types';

export type TaskState = 'running' | 'quiet' | 'awaiting' | 'stopped' | 'failed' | 'finished' | 'ended' | 'closed' | 'unknown';
export type TaskColumn = 'running' | 'needs-you' | 'done';

export interface TaskCard {
  task: TaskRecord;
  state: TaskState;
  /** Null when it cannot be told now: its server is not connected, or has not answered yet. */
  column: TaskColumn | null;
  /** The state in words, for the card. */
  text: string;
  /** What a click opens; null when there is no window to open. */
  target: { host: Host; session: TmuxSession } | null;
}

export const AGENT_NAMES: Readonly<Record<TaskAgent, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini',
};

const COLUMN: Readonly<Record<TaskState, TaskColumn | null>> = {
  running: 'running',
  quiet: 'running',
  awaiting: 'needs-you',
  // Not "done": the agent ended its turn, and only the user can say the work is.
  stopped: 'needs-you',
  failed: 'needs-you',
  finished: 'done',
  ended: 'done',
  closed: 'done',
  unknown: null,
};

const WORDS: Readonly<Record<Exclude<TaskState, 'unknown'>, string>> = {
  running: 'running',
  quiet: 'open, no new output',
  awaiting: 'may be waiting for you',
  stopped: 'has stopped; ready to check',
  failed: 'failed',
  finished: 'finished',
  ended: 'ended; the server has not said how yet',
  closed: 'window closed; how it ended is not known',
};

export function taskCard(task: TaskRecord, hosts: readonly Host[]): TaskCard {
  const card = (state: TaskState, text: string, target: TaskCard['target'] = null): TaskCard => ({ task, state, column: COLUMN[state], text, target });
  const host = hosts.find((each) => each.id === task.hostId);
  if (host === undefined) {
    return card('unknown', 'its server is not in your list of hosts');
  }
  if (host.state !== 'connected') {
    return card('unknown', `${host.alias} is not connected, so belayterm cannot tell`);
  }
  // While a new listing is on its way the last one still stands; cards must not jump about.
  if (host.sessionsStatus !== 'ready' && host.sessions.length === 0) {
    return host.sessionsStatus === 'loading' || host.sessionsStatus === 'not-asked'
      ? card('unknown', `asking ${host.alias}…`)
      : card('unknown', `${host.alias} did not list its sessions`);
  }
  // The id alone is not enough: after a restart tmux gives the same ids to other sessions.
  const session = host.sessions.find((each) => each.id === task.sessionId && each.createdAt === task.sessionCreatedAt);
  const window = session?.windowStatuses.find((each) => each.windowId === task.windowId);
  if (session === undefined || window === undefined) {
    return card('closed', WORDS.closed);
  }
  if (window.ended === true) {
    return card('ended', WORDS.ended, { host, session });
  }
  const state = (
    { running: 'running', 'awaiting-you': 'awaiting', stopped: 'stopped', failed: 'failed', finished: 'finished', 'idle-shell': 'finished' } as const
  )[window.status ?? 'running'];
  return window.status === null ? card('quiet', WORDS.quiet, { host, session }) : card(state, WORDS[state], { host, session });
}

export function taskCards(tasks: readonly TaskRecord[], hosts: readonly Host[]): TaskCard[] {
  return tasks.map((task) => taskCard(task, hosts));
}

export const COLUMNS: readonly { id: TaskColumn; title: string; empty: string }[] = [
  { id: 'running', title: 'Running', empty: 'No agent is running.' },
  { id: 'needs-you', title: 'Needs you', empty: 'Nothing needs you.' },
  { id: 'done', title: 'Done', empty: 'Nothing here yet.' },
];

/** Starter ideas: a click fills the box, and nothing starts. */
export const STARTERS: readonly { title: string; about: string; brief: string }[] = [
  {
    title: 'Fix a failing test',
    about: 'Find out why it fails, fix it, run it again.',
    brief: 'Run the tests. If one fails, find out why, fix the cause, and run them again. Tell me what was wrong.',
  },
  {
    title: 'Explain this project',
    about: 'A short tour of the code. Changes nothing.',
    brief: 'Give me a short tour of this project: what it does, how it is laid out, and how to run it. Do not change any files.',
  },
  {
    title: 'Update dependencies',
    about: 'One at a time, with the tests run after each.',
    brief: 'Update the dependencies of this project one at a time, and run the tests after each. Stop and tell me if one breaks something.',
  },
];

export const BRIEF_TEXT: Readonly<Record<BriefProblem, string>> = {
  empty: 'Say what the agent should do.',
  'one-word': 'Say it in a sentence: agents read a single word as a command.',
  dash: 'Start with a word, not a dash: agents read a dash as an option.',
  'too-long': 'That is too long. Put the details in a file in the project, and tell the agent to read it.',
  hidden: 'This text holds characters that cannot be seen. Type that part again rather than pasting it.',
};

/** Typed by the user, on their server, if they want to: belayterm installs nothing. */
export const INSTALL: Readonly<Record<TaskAgent, string>> = {
  'claude-code': 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  gemini: 'npm install -g @google/gemini-cli',
};

/** Why the commands could not be made. Nothing has been started or changed. */
export function prepareProblemText(problem: TaskProblem, host: string, agent: TaskAgent): string {
  switch (problem) {
    case 'not-connected':
      return `${host} is not connected. Connect it in the list on the left, then try again.`;
    case 'connection-lost':
      return `The connection to ${host} dropped. It reconnects by itself; then check again.`;
    case 'no-such-folder':
      return `There is no such folder on ${host}, or it cannot be opened. Pick another, or make it first.`;
    case 'tmux-not-installed':
      return `tmux is not installed on ${host}. Agents run inside it, so install tmux there first.`;
    case 'agent-not-found':
      return `${AGENT_NAMES[agent]} was not found on ${host}. Install it there, run it once to sign in, then check again.`;
    case 'name-taken':
      return 'There are already several tasks with this title. Give this one another title under More options.';
    default:
      return `${host} answered with something belayterm could not read, often because a shell startup file prints text. Nothing was started.`;
  }
}

/** Why Start did not end in a running agent, and what is there now. */
export function startProblemText(problem: TaskProblem, host: string, ownBranch: boolean): string {
  switch (problem) {
    case 'changed':
      return `Something with that name appeared on ${host} in the meantime. Nothing was started. Check the new commands, then press Start again.`;
    case 'expired':
      return 'These commands were made a while ago, so belayterm checked again. Nothing was started. Read them, then press Start again.';
    case 'not-connected':
      return `${host} is not connected. Nothing was started.`;
    case 'no-such-folder':
      return `The folder is no longer there on ${host}. Nothing was started.`;
    case 'git-failed':
      return 'git could not make the branch and folder. No agent was started. Try again without its own branch, under More options.';
    case 'start-failed':
      return ownBranch
        ? 'tmux would not start the session. The new branch and folder were made and are still there; no agent is running.'
        : 'tmux would not start the session. No agent is running.';
    case 'tmux-not-installed':
      return `tmux is not installed on ${host}. Nothing was started.`;
    default:
      return `belayterm could not tell whether the agent started. Look at the sessions on ${host} before you try again.`;
  }
}
