/**
 * DESIGN §4.3 — the close affordance. The most important component in the app.
 *
 * CLAUDE.md, learned the hard way: "In control mode, closing a tab kills the remote tmux
 * window. Any close affordance in our UI must distinguish *detach* from *kill*, and default
 * to detach. This is the single most likely way a user loses work with this class of app."
 *
 * So, concretely, and please keep all of it:
 *
 *  - Detach is pre-selected. Kill is never pre-selected, not even when the header's Kill
 *    button opened this dialog — that button sets the radio, and this dialog is then the
 *    second, deliberate act.
 *  - The kill option names exactly what it ends, by name, before it is chosen — the
 *    consequence is not hidden behind the selection.
 *  - The confirm button is labelled with the verb it performs ("Detach" / "Kill window"),
 *    never a neutral "Close", and only wears the destructive style once kill is chosen.
 *  - There is no form, so Return cannot submit anything the user has not focused.
 *  - Escape, the backdrop and Cancel all do nothing at all.
 */

import { useState } from 'react';
import type { JSX } from 'react';
import type { CloseChoice, CloseTarget } from '../types';
import { agentStatusLabel } from './AgentStatusHint';
import { Dialog } from './Dialog';
import './CloseSessionDialog.css';

interface CloseSessionDialogProps {
  target: CloseTarget;
  /** The header's [kill] button opens with kill pre-selected; a close request never does. */
  initialChoice: CloseChoice;
  /**
   * True when this dialog is answering main's `menu:closeRequest` — File → Close or ⌘W.
   *
   * The belayterm window goes away as soon as this is answered, which the user needs told:
   * without it the dialog reads as though it were only about the session, and "Detach" looks
   * like it leaves the app open.
   */
  windowWillClose: boolean;
  onCancel: () => void;
  onConfirm: (choice: CloseChoice, suppressDetachPrompt: boolean) => void;
}

export function CloseSessionDialog({
  target,
  initialChoice,
  windowWillClose,
  onCancel,
  onConfirm,
}: CloseSessionDialogProps): JSX.Element {
  const [choice, setChoice] = useState<CloseChoice>(initialChoice);
  const [suppressDetachPrompt, setSuppressDetachPrompt] = useState(false);

  const isWindow = target.kind === 'window';
  const subject = isWindow ? target.window.name : target.session.name;
  const endedWindows = isWindow ? [target.window] : target.session.windows;
  const status = isWindow ? target.window.agentStatus : target.session.agentStatus;
  /* Worth saying out loud only when something may actually be lost. */
  const mayBeBusy = status === 'running' || status === 'awaiting-you';

  const killLabel = isWindow ? 'Kill window' : 'Kill session';

  return (
    <Dialog
      title={`Close “${subject}”?`}
      onDismiss={onCancel}
      footer={
        <>
          <button type="button" className="bt-button" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={choice === 'kill' ? 'bt-button bt-button--danger' : 'bt-button bt-button--primary'}
            onClick={() => onConfirm(choice, suppressDetachPrompt)}
          >
            {choice === 'kill' ? killLabel : 'Detach'}
          </button>
        </>
      }
    >
      <p className="bt-close__context">
        {isWindow
          ? `This tab is a tmux window in session “${target.session.name}” on ${target.host.alias}.`
          : `This is a tmux session on ${target.host.alias} with ${String(endedWindows.length)} ${
              endedWindows.length === 1 ? 'window' : 'windows'
            }.`}
      </p>

      {windowWillClose ? (
        <p className="bt-close__context">
          The belayterm window will close unless you cancel. What you pick below is what
          happens to the work on {target.host.alias}.
        </p>
      ) : null}

      {mayBeBusy && status !== null ? (
        <p className="bt-close__hint">
          belayterm reads it as <strong>{agentStatusLabel(status)}</strong> — a hint from tmux,
          not a guarantee.
        </p>
      ) : null}

      <fieldset className="bt-close__choices">
        <legend className="bt-sr-only">What should happen to it?</legend>

        <label className="bt-close__choice">
          <input
            type="radio"
            name="bt-close-choice"
            value="detach"
            checked={choice === 'detach'}
            autoFocus
            onChange={() => setChoice('detach')}
          />
          <span className="bt-close__choice-text">
            <strong>Detach</strong>
            <span className="bt-close__choice-detail">
              Keep it running on {target.host.alias}; just close it here. Everything in it
              carries on, and you can attach again later.
            </span>
          </span>
        </label>

        <label className="bt-close__choice">
          <input
            type="radio"
            name="bt-close-choice"
            value="kill"
            checked={choice === 'kill'}
            onChange={() => setChoice('kill')}
          />
          <span className="bt-close__choice-text">
            <strong>Kill</strong>
            <span className="bt-close__choice-detail">
              {isWindow
                ? 'End the window and every process running in it. This cannot be undone, and tmux will not keep a copy.'
                : 'End the session and every process running in all of its windows. This cannot be undone, and tmux will not keep a copy.'}
            </span>
            {/* Named before the choice is made, not after: the consequence is the point. */}
            <span className="bt-close__ends">
              Ends now:{' '}
              {endedWindows.map((tmuxWindow, index) => (
                <span key={tmuxWindow.id}>
                  {index > 0 ? ', ' : ''}
                  <code>{tmuxWindow.name}</code>
                </span>
              ))}
            </span>
          </span>
        </label>
      </fieldset>

      <label className="bt-close__remember">
        <input
          type="checkbox"
          checked={suppressDetachPrompt}
          onChange={(event) => setSuppressDetachPrompt(event.target.checked)}
        />
        {/* Only ever suppresses the *safe* path. Kill always asks, every time. */}
        <span>Don’t ask again when detaching</span>
      </label>
    </Dialog>
  );
}
