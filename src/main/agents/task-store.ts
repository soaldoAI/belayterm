/**
 * What belayterm remembers about agent tasks, in its own preferences file on this computer
 * (0600, like the rest of it): the title, the host's alias, the agent, where it works, tmux's
 * ids and when it started. Never the brief: it can hold anything the user pastes, the agent
 * keeps its own copy, and nothing here needs it.
 *
 * Read back field by field, so a hand-edited or damaged file loses entries, not the app.
 */
import { TASK_AGENTS, type TaskAgent, type TaskChoices, type TaskList, type TaskRecord } from '../../shared/ipc.js';
import { loadPreference, savePreference } from '../appearance.js';
import { parseSessionFolder } from '../tmux/commands.js';
import { MAX_TASKS, type TaskStore } from './tasks.js';

export function isTaskAgent(value: unknown): value is TaskAgent {
  return typeof value === 'string' && (TASK_AGENTS as readonly string[]).includes(value);
}

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/\p{Cc}/u.test(value);
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const matches = (value: unknown, shape: RegExp): value is string => typeof value === 'string' && shape.test(value);

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseTask(value: unknown): TaskRecord | null {
  const { id, title, hostId, agent, folder, branch, sessionName, sessionId, sessionCreatedAt, windowId, startedAt } = record(value);
  const place = parseSessionFolder(folder);
  if (
    !matches(id, /^[A-Za-z0-9_-]{22}$/) ||
    !isText(title, 400) ||
    !isText(hostId, 255) ||
    !isTaskAgent(agent) ||
    place === null ||
    !(branch === null || matches(branch, /^task\/[A-Za-z0-9_-]{1,64}$/)) ||
    !matches(sessionName, /^[A-Za-z0-9_-]{1,64}$/) ||
    !matches(sessionId, /^\$\d{1,9}$/) ||
    !matches(windowId, /^@\d{1,9}$/) ||
    !isTime(sessionCreatedAt) ||
    !isTime(startedAt)
  ) {
    return null;
  }
  return { id, title, hostId, agent, folder: place, branch, sessionName, sessionId, sessionCreatedAt, windowId, startedAt };
}

function parseChoices(value: unknown): TaskChoices | null {
  const { hostId, folder, agent, ownBranch } = record(value);
  const place = parseSessionFolder(folder);
  return isText(hostId, 255) && place !== null && isTaskAgent(agent) && typeof ownBranch === 'boolean'
    ? { hostId, folder: place, agent, ownBranch }
    : null;
}

export function parseTaskList(value: unknown): TaskList {
  const { tasks, last } = record(value);
  return {
    tasks: Array.isArray(tasks) ? tasks.slice(0, MAX_TASKS).flatMap((each) => parseTask(each) ?? []) : [],
    last: parseChoices(last),
  };
}

const KEY = 'agentTasks';

export function taskStore(userDataDir: () => string): TaskStore {
  return {
    load: () => parseTaskList(loadPreference(userDataDir(), KEY)),
    save: (list) => {
      savePreference(userDataDir(), KEY, list);
    },
  };
}
