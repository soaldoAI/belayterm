/**
 * Renaming a session in place, in the session header and in the host list.
 *
 * Return or leaving the field saves; Escape puts the old name back. The name is checked
 * against the rule main enforces before anything is sent, and a refusal from tmux (a name
 * already taken) keeps the field open with the reason, so nothing typed is lost.
 *
 * Its keys stay inside it: the tree around it reads Return, Space, arrows and Delete as
 * navigation, and those must type into the field instead.
 */

import { useRef, useState } from 'react';
import type { JSX } from 'react';
import type { SessionListResult } from '../../shared/ipc';
import { isValidSessionName, SESSION_NAME_RULE, SESSION_PROBLEM_TEXT } from '../hostStatus';
import './SessionNameEditor.css';

interface SessionNameEditorProps {
  current: string;
  /** Names of the host's other sessions, so a clash is caught before the round trip. */
  otherNames: readonly string[];
  onRename: (name: string) => Promise<SessionListResult>;
  onDone: () => void;
}

export function SessionNameEditor({ current, otherNames, onRename, onDone }: SessionNameEditorProps): JSX.Element {
  const [draft, setDraft] = useState(current);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /*
   * Set once the field is finished with. Closing the field takes its focus away, and that
   * blur would otherwise save what Escape just threw away (caught by "keeps the old name on
   * Escape", 0.1.7).
   */
  const finished = useRef(false);

  function finish(): void {
    finished.current = true;
    onDone();
  }

  async function commit(): Promise<void> {
    if (busy || finished.current) {
      return;
    }
    const name = draft.trim();
    if (name === current || name === '') {
      finish();
      return;
    }
    if (!isValidSessionName(name)) {
      setError(`Use ${SESSION_NAME_RULE}.`);
      return;
    }
    if (otherNames.includes(name)) {
      setError(SESSION_PROBLEM_TEXT['session-exists']);
      return;
    }
    setBusy(true);
    const result = await onRename(name);
    setBusy(false);
    if (result.ok) {
      finish();
    } else {
      setError(SESSION_PROBLEM_TEXT[result.problem]);
    }
  }

  return (
    <span className="bt-session-rename" onClick={(event) => event.stopPropagation()}>
      <input
        className="bt-session-rename__input"
        aria-label={`New name for session ${current}`}
        aria-invalid={error !== null}
        value={draft}
        maxLength={64}
        spellCheck={false}
        autoFocus
        disabled={busy}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => {
          setDraft(event.target.value);
          setError(null);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter') {
            event.preventDefault();
            void commit();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            finish();
          }
        }}
        onBlur={() => {
          // A refused name stays open on its reason rather than vanishing on the next click.
          if (error === null) {
            void commit();
          }
        }}
      />
      {error !== null ? (
        <span role="alert" className="bt-session-rename__error">
          {error}
        </span>
      ) : null}
    </span>
  );
}

/**
 * The first free `session-N`, for "+ New session": a session is started at once and named
 * later, if at all. Only digits, letters and `-`, so it always passes parseSessionName.
 */
export function nextSessionName(taken: readonly string[]): string {
  const used = new Set(taken);
  for (let n = 1; ; n += 1) {
    const name = `session-${String(n)}`;
    if (!used.has(name)) {
      return name;
    }
  }
}
