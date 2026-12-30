/**
 * The bar above the tabs: which host and session you are looking at, and what you can do to
 * it (DESIGN §4.1 — `host · session   [journal] [detach] [kill]`).
 *
 * The journal switch (DESIGN §8 phase 7c) says only what tmux reported: nothing until it has,
 * and "2 of 3" when not every pane is writing, with why in its title.
 *
 * The two buttons are deliberately asymmetric:
 *
 *  - Detach acts immediately. It is safe, it is explicitly chosen, and a confirmation for a
 *    safe explicit action just trains people to dismiss confirmations.
 *  - Kill opens the dialog. Naming the verb on a button is not the same as understanding what
 *    it ends, so the dialog states the consequence and asks a second time.
 */

import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import type { JournalState, SessionListResult } from '../../shared/ipc';
import type { Host, TmuxSession } from '../types';
import { SessionNameEditor } from './SessionNameEditor';
import './SessionHeader.css';

interface SessionHeaderProps {
  host: Host | null;
  session: TmuxSession | null;
  journal: JournalState | null;
  onSetJournal: (on: boolean) => void;
  onDetachSession: () => void;
  onKillSession: () => void;
  /** Renames the attached session; absent where renaming is not offered. */
  onRenameSession?: ((name: string) => Promise<SessionListResult>) | undefined;
  /** Goes up by one each time Session → Rename Session… is chosen: opens the name editor. */
  renameRequest?: number;
  /** Opens "While you were away" for this session (RTM F-48); absent where not offered. */
  onWhileAway?: (() => void) | undefined;
  /** Opens Send a secret (RTM F-92) for this session's project; absent where not offered. */
  onSendSecret?: (() => void) | undefined;
}

export function SessionHeader({
  host,
  session,
  journal,
  onSetJournal,
  onDetachSession,
  onKillSession,
  onRenameSession,
  renameRequest = 0,
  onWhileAway,
  onSendSecret,
}: SessionHeaderProps): JSX.Element {
  const [renaming, setRenaming] = useState(false);
  useEffect(() => {
    if (renameRequest > 0) setRenaming(true);
  }, [renameRequest]);
  return (
    <header className="bt-session-header">
      {host !== null && session !== null ? (
        <>
          <h1 className="bt-session-header__title">
            <span className="bt-session-header__host">{host.alias}</span>
            <span className="bt-session-header__sep" aria-hidden="true">
              ·
            </span>
            {/*
              The dot is decorative, and the accessible name of an inline run is concatenated
              with no separator — so without this the heading reads as one word,
              "dev-boxdev". Says what the two names are instead.
            */}
            <span className="bt-sr-only">, session </span>
            {renaming && onRenameSession !== undefined ? (
              <SessionNameEditor
                current={session.name}
                otherNames={host.sessions.filter((other) => other.id !== session.id).map((other) => other.name)}
                onRename={onRenameSession}
                onDone={() => setRenaming(false)}
              />
            ) : onRenameSession !== undefined ? (
              <button
                type="button"
                className="bt-session-header__name"
                title={`${session.name}: click to rename this session`}
                onClick={() => setRenaming(true)}
              >
                {session.name}
                <span className="bt-session-header__pencil" aria-hidden="true">
                  ✎
                </span>
                <span className="bt-sr-only"> (rename)</span>
              </button>
            ) : (
              <span>{session.name}</span>
            )}
          </h1>
          <div className="bt-session-header__actions">
            {onWhileAway === undefined ? null : (
              <button
                type="button"
                className="bt-button bt-button--quiet bt-session-header__away"
                title="Ask AI what happened in this session. You see exactly what would be sent first."
                onClick={onWhileAway}
              >
                While you were away
              </button>
            )}
            {onSendSecret === undefined ? null : (
              <button
                type="button"
                className="bt-button bt-button--quiet bt-session-header__secret"
                title="Put a copied key or password in this project's .env file, without showing it to an agent."
                onClick={onSendSecret}
              >
                Send a secret
              </button>
            )}
            {journal === null ? null : (
              <button
                type="button"
                className="bt-button bt-button--quiet bt-session-header__journal"
                aria-pressed={journal.on}
                data-partial={journal.on && journal.recording < journal.panes ? 'true' : 'false'}
                title={journalTitle(journal, host.alias)}
                onClick={() => onSetJournal(!journal.on)}
              >
                {journalLabel(journal)}
              </button>
            )}
            <button type="button" className="bt-button bt-button--quiet" onClick={onDetachSession}>
              Detach
            </button>
            <button type="button" className="bt-button bt-button--quiet" onClick={onKillSession}>
              Kill…
            </button>
          </div>
        </>
      ) : (
        /* The bar keeps its height when nothing is attached so the tab strip and terminal do
           not jump up the moment a session is detached. */
        <h1 className="bt-session-header__title bt-session-header__title--empty">
          No session attached
        </h1>
      )}
    </header>
  );
}

/** 128 MiB, as control-commands.ts JOURNAL_CAP_BYTES; the renderer cannot import from main. */
export const JOURNAL_CAP_TEXT = '128 MiB';

export function journalLabel(journal: JournalState): string {
  if (!journal.on) {
    return 'Journal off';
  }
  return journal.recording < journal.panes
    ? `Journal on · ${String(journal.recording)} of ${String(journal.panes)}`
    : 'Journal on';
}

export function journalTitle(journal: JournalState, hostAlias: string): string {
  const where = `on ${hostAlias}, in each window's folder under .belayterm/journal`;
  if (!journal.on) {
    return `Keep a record of this session's output ${where}. tmux keeps writing it after you detach or close belayterm.`;
  }
  const partial =
    journal.recording < journal.panes
      ? ` ${String(journal.panes - journal.recording)} of ${String(journal.panes)} panes are not writing: a pane reached the ${JOURNAL_CAP_TEXT} limit, its folder could not be written, or it already had an output pipe of its own.`
      : '';
  return `Recording each pane's output ${where}, up to ${JOURNAL_CAP_TEXT} a pane.${partial} Click to stop; that also closes any output pipe set up by hand.`;
}
