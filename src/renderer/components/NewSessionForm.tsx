/**
 * The inline "New session" form under a connected host (phase 3).
 *
 * Starts a DETACHED tmux session on the host — it is created there and keeps running whether
 * or not anything attaches. The name is checked against the same rule main enforces before
 * anything is sent, so the user reads why a name is refused instead of a silent no.
 *
 * Its keys stay inside it: the tree around it treats Return, Space, arrows and Delete as
 * navigation, and those must type into the field instead.
 */

import { useEffect, useRef, useState } from 'react';
import type { FormEvent, JSX } from 'react';
import type { SessionListResult } from '../../shared/ipc';
import { isValidSessionName, SESSION_NAME_RULE, SESSION_PROBLEM_TEXT } from '../hostStatus';
import './NewSessionForm.css';

interface NewSessionFormProps {
  hostAlias: string;
  /** Names already on the host, so a clash is caught before the round trip. */
  existingNames: readonly string[];
  /** Folders its sessions are in, offered as choices (owner 2026-12-26). */
  folders?: readonly string[];
  /** `folder` is left out for the home folder. */
  onCreate: (name: string, folder?: string) => Promise<SessionListResult>;
  onDone: () => void;
}

/** What main accepts as a folder: `~`, `~/…` or absolute, on one line. Checked again in main. */
export function isValidFolder(folder: string): boolean {
  if (!(folder === '~' || folder.startsWith('~/') || folder.startsWith('/')) || folder.length > 1024) {
    return false;
  }
  return [...folder].every((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code >= 0x20 && !(code >= 0x7f && code <= 0x9f) && code !== 0xfffd && code !== 0x2028 && code !== 0x2029;
  });
}

export function NewSessionForm({ hostAlias, existingNames, folders = [], onCreate, onDone }: NewSessionFormProps): JSX.Element {
  const [name, setName] = useState('');
  const [folder, setFolder] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const inputId = `bt-new-session-${hostAlias}`;

  useEffect(() => {
    input.current?.focus();
  }, []);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    const trimmed = name.trim();
    if (!isValidSessionName(trimmed)) {
      setError(`Use ${SESSION_NAME_RULE}.`);
      return;
    }
    if (existingNames.includes(trimmed)) {
      setError(SESSION_PROBLEM_TEXT['session-exists']);
      return;
    }
    // Trailing slashes trimmed, as the sidebar shows folders; empty or `~` is the home folder.
    const where = folder.trim().replace(/(.)\/+$/, '$1');
    if (where !== '' && !isValidFolder(where)) {
      setError('Give the folder as ~/… or a full path starting with /.');
      return;
    }
    setBusy(true);
    setError(null);
    const result = await (where === '' || where === '~' ? onCreate(trimmed) : onCreate(trimmed, where));
    setBusy(false);
    if (result.ok) {
      onDone();
    } else {
      setError(SESSION_PROBLEM_TEXT[result.problem]);
      input.current?.focus();
    }
  }

  return (
    <form
      className="bt-newsession"
      onSubmit={(event) => void submit(event)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          onDone();
        }
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <label className="bt-sr-only" htmlFor={inputId}>
        Name for a new tmux session on {hostAlias}
      </label>
      <input
        ref={input}
        id={inputId}
        className="bt-newsession__input"
        value={name}
        placeholder="session name"
        maxLength={64}
        autoComplete="off"
        spellCheck={false}
        disabled={busy}
        aria-invalid={error !== null}
        aria-describedby={error === null ? undefined : `${inputId}-error`}
        onChange={(event) => {
          setName(event.target.value);
          setError(null);
        }}
      />
      <label className="bt-sr-only" htmlFor={`${inputId}-folder`}>
        Folder on {hostAlias} to start it in; empty for your home folder
      </label>
      <input
        id={`${inputId}-folder`}
        className="bt-newsession__input bt-newsession__folder"
        value={folder}
        placeholder="folder (~ if empty)"
        list={folders.length > 0 ? `${inputId}-folders` : undefined}
        maxLength={1024}
        autoComplete="off"
        spellCheck={false}
        disabled={busy}
        onChange={(event) => {
          setFolder(event.target.value);
          setError(null);
        }}
      />
      {folders.length > 0 ? (
        <datalist id={`${inputId}-folders`}>
          {folders.map((known) => (
            <option key={known} value={known} />
          ))}
        </datalist>
      ) : null}
      <div className="bt-newsession__actions">
        <button type="submit" className="bt-button bt-button--primary bt-newsession__button" disabled={busy}>
          {busy ? 'Creating…' : 'Create'}
        </button>
        <button type="button" className="bt-button bt-newsession__button" onClick={onDone} disabled={busy}>
          Cancel
        </button>
      </div>
      {error !== null ? (
        <p id={`${inputId}-error`} role="alert" className="bt-newsession__error">
          {error}
        </p>
      ) : null}
    </form>
  );
}
