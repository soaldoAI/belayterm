/**
 * The "Start an agent" box (RTM F-70, F-72, F-87). What is started shows on the dashboard.
 *
 * The box asks one question and fills in the rest. The commands under it are main's, made from
 * these fields and shown before Start can be pressed; any change to a field takes them away
 * until main has made new ones, so what is on screen is always what Start would run.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, JSX } from 'react';
import { TASK_AGENTS, type TaskAgent, type TaskBranch, type TaskList, type TaskPlan, type TaskPrepareResult, type TaskProblem, type TaskRecord, type TaskRequest, type TaskStartResult } from '../../shared/ipc';
import { briefProblem, MAX_TASK_TITLE, tidyBrief } from '../../shared/task-brief';
import { AGENT_NAMES, BRIEF_TEXT, INSTALL, prepareProblemText, STARTERS, startProblemText } from '../tasks';
import { secretIn } from '../secret-shapes';
import type { Host } from '../types';
import { Dialog } from './Dialog';
import { FolderBox } from './FolderBox';
import { isValidFolder } from './NewSessionForm';
import './AgentTasksPanel.css';

export interface TaskCalls {
  prepare: (request: TaskRequest) => Promise<TaskPrepareResult>;
  start: (planId: string) => Promise<TaskStartResult>;
}

/** What the box starts with: a task from To do. */
export interface StartWith {
  brief: string;
  hostId: string;
  folder: string;
  agent: TaskAgent;
}

interface StartAgentProps {
  list: TaskList;
  hosts: readonly Host[];
  /** The host whose session is open: the first guess before there are last choices. */
  currentHostId: string | null;
  /** And that session's folder: where the user is working is the likeliest project. */
  currentFolder?: string | null;
  /** A task from To do, to start now. */
  startWith?: StartWith | null;
  /** "Put in To do". Not offered for a task that came from there. */
  onPutAside?: (task: StartWith) => void;
  calls: TaskCalls;
  onStarted: (task: TaskRecord) => void;
  onClose: () => void;
  /** How long typing has to stop before the server is asked. Tests pass 0. */
  settleMs?: number;
}

/** The folders a host's sessions are in, home last: a project is the likelier choice. */
export function taskFolders(host: Host | undefined): string[] {
  const folders = new Set((host?.sessions ?? []).flatMap((session) => session.folder ?? []));
  return [...folders].sort((a, b) => (a === '~' ? 1 : b === '~' ? -1 : a.localeCompare(b)));
}

/**
 * The project the user is in, to start the next task from: the open tab's folder. After a task
 * that tab is often in the task's own copy, and a copy of a copy is nobody's wish, so there it is
 * the project the copy was made from. The home folder is not a project: null, and the last one used.
 */
export function projectAt(folder: string | null | undefined, tasks: TaskList['tasks'], hostId: string): string | null {
  if (folder === null || folder === undefined || folder === '~') return null;
  const made = tasks.find((task) => task.hostId === hostId && task.branch !== null && `${folder}/`.startsWith(`${task.folder}/`));
  // Main names the copy `<project>-tasks/<name>`.
  return made?.folder.replace(/-tasks\/[^/]+$/, '') ?? folder;
}

function branchText(branch: TaskBranch, folder: string): string {
  switch (branch) {
    case 'own':
      return `The agent gets its own branch and its own copy of the project, so ${folder} is left alone. The copy starts from your last commit: changes you have not committed are not in it.`;
    case 'off':
      return `The agent works directly in ${folder}.`;
    case 'not-git':
      return `${folder} is not a git project, so the agent works directly in it.`;
    case 'no-git':
      return `git is not installed there, so the agent works directly in ${folder}.`;
    case 'no-commits':
      return `This git project has no commit yet, so the agent works directly in ${folder}.`;
  }
}

type Check =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'ready'; plan: TaskPlan }
  | { state: 'problem'; problem: TaskProblem };

export function StartAgent(props: StartAgentProps): JSX.Element {
  const { list, calls, settleMs = 700 } = props;
  const { last } = list;
  const connected = props.hosts.filter((host) => host.state === 'connected');
  const here = props.currentHostId === null ? null : projectAt(props.currentFolder, list.tasks, props.currentHostId);
  const likelyFolder = (on: string): string =>
    (on === props.currentHostId ? here : null) ?? taskFolders(connected.find((host) => host.id === on))[0] ?? '~';
  const id = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  const [brief, setBrief] = useState(props.startWith?.brief ?? '');
  const [hostId, setHostId] = useState<string>(
    () => [props.startWith?.hostId, here === null ? last?.hostId : null, props.currentHostId, last?.hostId, connected[0]?.id].find((each) => connected.some((host) => host.id === each)) ?? '',
  );
  const [folder, setFolder] = useState<string>(() =>
    props.startWith?.hostId === hostId ? props.startWith.folder : last !== null && last.hostId === hostId && (here === null || hostId !== props.currentHostId) ? last.folder : likelyFolder(hostId),
  );
  const [agent, setAgent] = useState<TaskAgent>(props.startWith?.agent ?? last?.agent ?? 'claude-code');
  const [title, setTitle] = useState('');
  const [ownBranch, setOwnBranch] = useState(last?.ownBranch ?? true);
  const [check, setCheck] = useState<Check>({ state: 'idle' });
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  /** Raised to ask again with the same fields. */
  const [round, setRound] = useState(0);

  const host = connected.find((each) => each.id === hostId);
  const hostName = host?.alias ?? '';
  const tidied = tidyBrief(brief);
  const problem = briefProblem(tidied);
  // Trailing slashes trimmed, as the sidebar shows folders; empty is the home folder.
  const where = folder.trim().replace(/(.)\/+$/, '$1') || '~';
  const folderOk = isValidFolder(where);
  const name = title.trim();
  const ready = host !== undefined && problem === null && folderOk;

  useEffect(() => {
    box.current?.focus();
  }, []);

  useEffect(() => {
    if (!ready) {
      setCheck({ state: 'idle' });
      return;
    }
    // Taken away at once: Start must never stand under commands for other fields.
    setCheck({ state: 'checking' });
    let current = true;
    const timer = setTimeout(() => {
      void calls.prepare({ hostId, folder: where, agent, brief: tidied, title: name, ownBranch }).then((result) => {
        if (current) {
          setCheck(result.ok ? { state: 'ready', plan: result.plan } : { state: 'problem', problem: result.problem });
        }
      });
    }, settleMs);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [ready, hostId, where, agent, tidied, name, ownBranch, round, calls, settleMs]);

  if (connected.length === 0) {
    return (
      <Dialog
        title="Start an agent"
        wide
        onDismiss={props.onClose}
        footer={
          <button type="button" className="bt-button bt-button--primary" onClick={props.onClose}>
            OK
          </button>
        }
      >
        <p className="bt-tasks__empty">
          Agents run on your servers, and none is connected. Connect one in the list on the left, then come back here.
        </p>
      </Dialog>
    );
  }

  async function start(): Promise<void> {
    if (check.state !== 'ready' || starting) {
      return;
    }
    const { plan } = check;
    setStarting(true);
    setStartError(null);
    const result = await calls.start(plan.id);
    setStarting(false);
    if (result.ok) {
      props.onStarted(result.task);
      return;
    }
    setStartError(startProblemText(result.problem, hostName, plan.branch === 'own'));
    // A plan is good for one press. New commands are made, and shown, before another.
    setRound((value) => value + 1);
  }

  const edit = <T,>(set: (value: T) => void) => (value: T): void => {
    set(value);
    setStartError(null);
  };
  const status =
    brief.trim() !== '' && problem !== null
      ? BRIEF_TEXT[problem]
      : !folderOk
        ? 'Give the folder as ~/… or a full path starting with /.'
        : check.state === 'checking'
          ? `Checking ${hostName}…`
          : check.state === 'problem'
            ? prepareProblemText(check.problem, hostName, agent)
            : '';

  return (
    <Dialog
      title="Start an agent"
      wide
      onDismiss={props.onClose}
      footer={
        <>
          <button type="button" className="bt-button" onClick={props.onClose} disabled={starting}>
            Cancel
          </button>
          {props.onPutAside !== undefined && (props.startWith ?? null) === null ? (
            <button
              type="button"
              className="bt-button bt-tasks__aside"
              title="Keeps it on the dashboard, saved with its text on this computer. Nothing starts until you press Start there."
              disabled={!ready || starting}
              onClick={() => {
                // To do is kept on disk with its text, and a key or password never is (CLAUDE.md, security rule 1).
                if (secretIn(tidied) !== null) {
                  setStartError('Not put in To do: this looks like it holds a key or password, and To do is saved on this computer. Take it out first.');
                  return;
                }
                props.onPutAside?.({ brief: tidied, hostId, folder: where, agent });
              }}
            >
              Put in To do
            </button>
          ) : null}
          <button type="submit" form={`${id}-form`} className="bt-button bt-button--primary bt-tasks__start" disabled={check.state !== 'ready' || starting}>
            {starting ? 'Starting…' : 'Start'}
          </button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        className="bt-tasks__form"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void start();
        }}
      >
        <label className="bt-tasks__question" htmlFor={`${id}-brief`}>
          What should the agent do?
        </label>
        <textarea
          ref={box}
          id={`${id}-brief`}
          className="bt-tasks__brief"
          data-autofocus
          rows={4}
          value={brief}
          placeholder="For example: Add VAT to the cart total, using the rate from settings. Update the tests and run them."
          disabled={starting}
          aria-describedby={`${id}-status`}
          onChange={(event) => edit(setBrief)(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              void start();
            }
          }}
        />
        <div className="bt-tasks__choices">
          <label>
            <span>Server</span>
            <select
              className="bt-tasks__host"
              value={hostId}
              disabled={starting}
              onChange={(event) => {
                const next = event.target.value;
                edit(setHostId)(next);
                // Another server, other folders.
                setFolder(last !== null && last.hostId === next ? last.folder : likelyFolder(next));
              }}
            >
              {host === undefined ? <option value={hostId}>Choose a server</option> : null}
              {connected.map((each) => (
                <option key={each.id} value={each.id}>
                  {each.alias}
                </option>
              ))}
            </select>
          </label>
          <label className="bt-tasks__folderfield">
            <span>Folder</span>
            <FolderBox
              className="bt-tasks__folder"
              hostId={hostId}
              value={folder}
              onChange={edit(setFolder)}
              known={taskFolders(host)}
              placeholder="~"
              disabled={starting}
              invalid={!folderOk}
            />
          </label>
          <label>
            <span>Agent</span>
            <select
              className="bt-tasks__agent"
              value={agent}
              disabled={starting}
              onChange={(event) => edit(setAgent)(TASK_AGENTS.find((each) => each === event.target.value) ?? 'claude-code')}
            >
              {TASK_AGENTS.map((each) => (
                <option key={each} value={each}>
                  {AGENT_NAMES[each]}
                </option>
              ))}
            </select>
          </label>
        </div>

        <p id={`${id}-status`} role="status" className="bt-tasks__status" data-problem={status !== '' && check.state !== 'checking'}>
          {status}
        </p>
        {check.state === 'problem' ? (
          <div className="bt-tasks__fix">
            {check.problem === 'agent-not-found' ? <code>{INSTALL[agent]}</code> : null}
            <button type="button" className="bt-button" onClick={() => setRound((value) => value + 1)}>
              Check again
            </button>
          </div>
        ) : null}
        {startError !== null ? (
          <p role="alert" className="bt-tasks__error">
            {startError}
          </p>
        ) : null}

        {check.state === 'ready' ? (
          <section className="bt-tasks__plan" aria-labelledby={`${id}-plan`}>
            <h3 id={`${id}-plan`}>When you press Start, belayterm runs this on {hostName}</h3>
            <pre className="bt-tasks__commands" tabIndex={0} aria-labelledby={`${id}-plan`}>
              {check.plan.commands.join('\n')}
            </pre>
            <p className="bt-settings__note">
              {branchText(check.plan.branch, where)} The last command runs inside the new tmux session. The agent asks for permission as it always does:
              belayterm adds no option that skips it.
            </p>
          </section>
        ) : null}

        {brief.trim() === '' ? (
          <section className="bt-tasks__starters" aria-labelledby={`${id}-starters`}>
            <h3 id={`${id}-starters`}>Or begin with</h3>
            <div>
              {STARTERS.map((starter) => (
                <button
                  key={starter.title}
                  type="button"
                  className="bt-tasks__starter"
                  onClick={() => {
                    edit(setBrief)(starter.brief);
                    box.current?.focus();
                  }}
                >
                  <strong>{starter.title}</strong>
                  <span>{starter.about}</span>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        <details className="bt-tasks__more">
          <summary>More options</summary>
          <label className="bt-tasks__titlefield">
            <span>Title</span>
            <input
              value={title}
              maxLength={MAX_TASK_TITLE}
              placeholder={check.state === 'ready' ? check.plan.title : 'made from what you wrote'}
              autoComplete="off"
              disabled={starting}
              onChange={(event) => edit(setTitle)(event.target.value)}
            />
          </label>
          <label className="bt-tasks__own">
            <input type="checkbox" checked={ownBranch} disabled={starting} onChange={(event) => edit(setOwnBranch)(event.target.checked)} />
            <span>Give it its own branch and folder, when the folder is a git project (recommended)</span>
          </label>
        </details>
      </form>
    </Dialog>
  );
}
