/**
 * Send a secret (RTM F-92): a copied key, into a project's .env on the user's server.
 *
 * The value is never here. Paste asks main to read the clipboard, and this box is told the
 * names in it, or how long it is. As with an agent task, what Send would do is main's plan,
 * and it goes away the moment a field changes.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, JSX } from 'react';
import type { SecretDraft, SecretPlan, SecretPrepareResult, SecretProblem, SecretRequest, SecretSendResult, SecretTakeProblem, SecretTakeResult } from '../../shared/ipc';
import type { Host } from '../types';
import { taskFolders } from './AgentTasksPanel';
import { Dialog } from './Dialog';
import { isValidFolder } from './NewSessionForm';
import './SendSecretDialog.css';

export interface SecretCalls {
  take: () => Promise<SecretTakeResult>;
  prepare: (request: SecretRequest) => Promise<SecretPrepareResult>;
  send: (planId: string, replace: boolean) => Promise<SecretSendResult>;
  /** Main forgets what it took. */
  drop: () => void;
}

interface SendSecretDialogProps {
  hosts: readonly Host[];
  currentHostId: string | null;
  currentFolder: string | null;
  /** Opened from the warning on a paste: that press was the ask to use what was copied. */
  takeNow?: boolean;
  calls: SecretCalls;
  onClose: () => void;
  settleMs?: number;
}

const TAKE_TEXT: Readonly<Record<SecretTakeProblem, string>> = {
  empty: 'There is no text on the clipboard. Copy the key or password first, then press Paste.',
  'too-big': 'That is too much text for a .env file.',
  'not-a-list': 'That is several lines, and not all of them are NAME=value. A private key or a certificate does not belong in a .env file.',
  repeated: 'The same name is in that list twice. Copy it again with each name once.',
  hidden: 'That holds characters that do not show, which would make it a wrong key. Copy it again, from its first to its last character.',
  quotes: 'That mixes quotes or backslashes in a way programs read differently from a .env file, so belayterm will not guess. If you can, make a new password without them.',
};

export function secretProblemText(problem: SecretProblem, server: string): string {
  switch (problem) {
    case 'not-connected':
      return `${server} is not connected.`;
    case 'connection-lost':
      return `${server} stopped answering. If you had pressed Send, check the file before you send again.`;
    case 'expired':
      return 'belayterm no longer holds what you pasted. Press Paste again.';
    case 'no-such-folder':
      return `There is no such folder on ${server}, or you cannot open it.`;
    case 'not-ignored':
      return 'git would include this .env file in your next commit. Add a line that says .env to the project’s .gitignore file, then check again.';
    case 'tracked':
      return 'This .env file is already in the project’s git history, so a key put there would be committed. Take it out of git first (git rm --cached .env, and .env in .gitignore), then check again.';
    case 'git-unsure':
      return `This is a git project, but git on ${server} would not say whether it ignores .env, so belayterm stops here.`;
    case 'not-a-file':
      return 'The .env there is a link or a folder, not an ordinary file. Choose the folder that holds the real file.';
    case 'no-access':
      return 'You cannot write a .env file there: it, or the folder, belongs to someone else, or the disk is full. Nothing was changed.';
    case 'unreadable':
      return 'A quote in that .env file is never closed, so belayterm cannot tell where one entry ends. Nothing was changed.';
    case 'changed':
      return 'The file changed while you were reading this. Nothing was saved. Look again, then press Send.';
    case 'would-replace':
      return 'Tick the box to replace what is there.';
    case 'failed':
      return 'That did not work. Nothing was shown to have been saved.';
  }
}

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function list(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
}

type Check = { state: 'idle' } | { state: 'checking' } | { state: 'ready'; plan: SecretPlan } | { state: 'problem'; problem: SecretProblem };

export function SendSecretDialog({ hosts, currentHostId, currentFolder, takeNow = false, calls, onClose, settleMs = 500 }: SendSecretDialogProps): JSX.Element {
  const connected = hosts.filter((host) => host.state === 'connected');
  const id = useId();
  const nameBox = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<SecretDraft | null>(null);
  const [takeError, setTakeError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [hostId, setHostId] = useState(() => (connected.find((host) => host.id === currentHostId) ?? connected[0])?.id ?? '');
  const host = connected.find((each) => each.id === hostId);
  const likelyFolder = (on: string): string =>
    (on === currentHostId ? currentFolder : null) ?? taskFolders(connected.find((each) => each.id === on))[0] ?? '~';
  const [folder, setFolder] = useState(() => likelyFolder(hostId));
  const [check, setCheck] = useState<Check>({ state: 'idle' });
  const [replace, setReplace] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [sent, setSent] = useState<{ names: readonly string[]; file: string; line: string; cleared: boolean } | null>(null);

  const server = host?.alias ?? '';
  const lone = draft !== null && draft.names.length === 0;
  const named = draft !== null && (!lone || VARIABLE.test(name.trim()));
  const where = folder.trim().replace(/(.)\/+$/, '$1') || '~';
  const folderOk = isValidFolder(where);
  const ready = named && host !== undefined && folderOk && sent === null;
  const sentName = lone ? name.trim() : '';
  const draftId = draft?.id ?? '';

  async function take(): Promise<void> {
    setSent(null);
    setSendError(null);
    setReplace(false);
    const result = await calls.take();
    setDraft(result.ok ? result.draft : null);
    setTakeError(result.ok ? null : TAKE_TEXT[result.problem]);
    if (result.ok && result.draft.names.length === 0) setTimeout(() => nameBox.current?.focus(), 0);
  }

  useEffect(() => {
    if (takeNow) void take();
    // Whichever way the box closes, main lets go of the value.
    return () => calls.drop();
  }, []);

  useEffect(() => {
    setReplace(false);
    if (!ready) {
      setCheck({ state: 'idle' });
      return;
    }
    setCheck({ state: 'checking' });
    let current = true;
    const timer = setTimeout(() => {
      void calls.prepare({ draftId, hostId, folder: where, name: sentName }).then((result) => {
        if (!current) return;
        if (!result.ok && result.problem === 'expired') setDraft(null);
        setCheck(result.ok ? { state: 'ready', plan: result.plan } : { state: 'problem', problem: result.problem });
      });
    }, settleMs);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [ready, draftId, hostId, where, sentName, round, calls, settleMs]);

  const plan = check.state === 'ready' ? check.plan : null;
  const canSend = plan !== null && !sending && (plan.replaces.length === 0 || replace);

  async function send(): Promise<void> {
    if (plan === null || !canSend) return;
    setSending(true);
    setSendError(null);
    const result = await calls.send(plan.id, replace);
    setSending(false);
    if (result.ok) {
      setSent({ names: plan.names, file: plan.file, line: result.line, cleared: result.cleared });
      setDraft(null);
      setName('');
      return;
    }
    setSendError(secretProblemText(result.problem, server));
    if (result.problem === 'expired') setDraft(null);
    setRound((value) => value + 1);
  }

  if (sent !== null) {
    return (
      <Dialog
        title="Send a secret"
        wide
        onDismiss={onClose}
        footer={
          <>
            <button type="button" className="bt-button" onClick={() => setSent(null)}>
              Send another
            </button>
            <button type="button" className="bt-button bt-button--primary" data-autofocus autoFocus onClick={onClose}>
              Done
            </button>
          </>
        }
      >
        <div className="bt-secret__done" role="status">
          <p>
            <strong>
              ✓ {list(sent.names)} {sent.names.length === 1 ? 'is' : 'are'} in {sent.file} on {server}
            </strong>
          </p>
          <p>
            {sent.cleared
              ? 'The secret is off your clipboard. In its place is this line, ready to paste to your agent:'
              : 'You have copied something else since, so your clipboard was left alone. You can tell your agent:'}
          </p>
          <p className="bt-secret__line">{sent.line}</p>
        </div>
      </Dialog>
    );
  }

  const status =
    lone && name.trim() !== '' && !named
      ? 'A name is letters, digits and _, and does not start with a digit: STRIPE_KEY, for example.'
      : !folderOk
        ? 'Give the folder as ~/… or a full path starting with /.'
        : check.state === 'checking'
          ? `Checking ${server}…`
          : check.state === 'problem'
            ? secretProblemText(check.problem, server)
            : '';

  return (
    <Dialog
      title="Send a secret"
      wide
      onDismiss={onClose}
      footer={
        <>
          <button type="button" className="bt-button" onClick={onClose} disabled={sending}>
            Cancel
          </button>
          <button type="submit" form={`${id}-form`} className="bt-button bt-button--primary bt-secret__send" disabled={!canSend}>
            {sending ? 'Sending…' : 'Send'}
          </button>
        </>
      }
    >
      {connected.length === 0 ? (
        <p>A secret goes to one of your servers, and none is connected. Connect one in the list on the left, then come back here.</p>
      ) : (
        <form
          id={`${id}-form`}
          className="bt-secret"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void send();
          }}
          onPaste={(event) => {
            // Ctrl+V means the same as the button, and the text must not land in a field.
            if (draft === null) {
              event.preventDefault();
              void take();
            }
          }}
        >
          <p className="bt-secret__intro">
            Puts a key or password in your project’s .env file without it passing through an agent’s chat. Copy it, then press Paste.
          </p>
          <div className="bt-secret__value">
            <button
              type="button"
              className={draft === null ? 'bt-button bt-button--primary bt-secret__take' : 'bt-button bt-secret__take'}
              data-autofocus
              disabled={sending}
              onClick={() => void take()}
            >
              {draft === null ? 'Paste' : 'Paste again'}
            </button>
            <span className="bt-secret__got" role="status">
              {draft === null
                ? 'One key, or a list of NAME=value lines.'
                : lone
                  ? `•••••••• Got it: ${String(draft.length ?? 0)} characters, not shown.`
                  : `Got ${list(draft.names)}. The ${draft.names.length === 1 ? 'value is' : 'values are'} not shown.`}
            </span>
          </div>
          {takeError !== null ? (
            <p role="alert" className="bt-secret__error">
              {takeError}
            </p>
          ) : null}
          {lone ? (
            <label>
              <span>Name</span>
              <input
                ref={nameBox}
                className="bt-secret__name"
                value={name}
                placeholder="STRIPE_KEY"
                maxLength={128}
                autoComplete="off"
                spellCheck={false}
                disabled={sending}
                aria-describedby={`${id}-status`}
                onChange={(event) => {
                  setName(event.target.value);
                  setSendError(null);
                }}
              />
            </label>
          ) : null}
          <div className="bt-secret__place">
            <label>
              <span>Server</span>
              <select
                className="bt-secret__host"
                value={hostId}
                disabled={sending}
                onChange={(event) => {
                  setHostId(event.target.value);
                  setFolder(likelyFolder(event.target.value));
                  setSendError(null);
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
            <label>
              <span>Project folder</span>
              <input
                className="bt-secret__folder"
                value={folder}
                list={`${id}-folders`}
                maxLength={1024}
                autoComplete="off"
                spellCheck={false}
                disabled={sending}
                aria-invalid={!folderOk}
                onChange={(event) => {
                  setFolder(event.target.value);
                  setSendError(null);
                }}
              />
              <datalist id={`${id}-folders`}>
                {taskFolders(host).map((known) => (
                  <option key={known} value={known} />
                ))}
              </datalist>
            </label>
          </div>
          <p id={`${id}-status`} role="status" className="bt-secret__status" data-problem={status !== '' && check.state !== 'checking'}>
            {status}
          </p>
          {check.state === 'problem' && check.problem !== 'expired' ? (
            <button type="button" className="bt-button bt-secret__again" onClick={() => setRound((value) => value + 1)}>
              Check again
            </button>
          ) : null}
          {sendError !== null ? (
            <p role="alert" className="bt-secret__error">
              {sendError}
            </p>
          ) : null}
          {plan !== null ? (
            <section className="bt-secret__plan" aria-label="What Send does">
              <p>
                <strong>
                  {list(plan.names)} → {plan.file} on {server}
                </strong>
              </p>
              <ul>
                <li>
                  {plan.isNew ? 'The file is new.' : 'The rest of the file stays as it is.'} Only your login on {server} can read it
                  {plan.wasOpen ? '; others can now, and Send ends that. A service that runs as another user could no longer read it' : ''}.
                </li>
                <li>{plan.git === 'ignored' ? 'git ignores this file: checked.' : 'This folder is not in a git project.'}</li>
                <li>It goes over your SSH connection. belayterm does not save it, log it or show it to an agent.</li>
              </ul>
              {plan.replaces.length > 0 ? (
                <label className="bt-secret__replace">
                  <input type="checkbox" checked={replace} disabled={sending} onChange={(event) => setReplace(event.target.checked)} />
                  <span>
                    {list(plan.replaces)} {plan.replaces.length === 1 ? 'is' : 'are'} already there. Replace {plan.replaces.length === 1 ? 'it' : 'them'}; the old{' '}
                    {plan.replaces.length === 1 ? 'value is' : 'values are'} lost.
                  </span>
                </label>
              ) : null}
            </section>
          ) : null}
          <p className="bt-secret__note">
            An agent running as you on that server can still read what you can read. Use test keys while developing, and keep live ones where no agent runs.
          </p>
        </form>
      )}
    </Dialog>
  );
}
