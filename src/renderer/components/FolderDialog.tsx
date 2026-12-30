/**
 * Move to folder… and New folder… (RTM F-27c, F-27d).
 *
 * Both say the same plain thing, because it is the part most likely to be misread: this
 * changes only where belayterm lists sessions, on this computer. tmux cannot change where a
 * session started, so the session, its programs and the folders on the host are untouched.
 */
import { useId, useState } from 'react';
import type { JSX } from 'react';

import { normalizeLayoutFolder } from '../../shared/folder-layout';
import { Dialog } from './Dialog';
import './FolderDialog.css';

const BAD_FOLDER = 'Type a folder that starts with ~ or /, such as ~/code/app.';

interface MoveProps {
  mode: 'move';
  hostAlias: string;
  sessionName: string;
  /** Where tmux says it started; null when tmux did not say. */
  startedIn: string | null;
  /** Where it is listed now. */
  current: string | null;
  /** The host's groups, to pick from. */
  folders: readonly string[];
  onMove: (folder: string | null) => void;
  onCancel: () => void;
}

interface NewProps {
  mode: 'new';
  hostAlias: string;
  onAdd: (folder: string) => void;
  onCancel: () => void;
}

export function FolderDialog(props: MoveProps | NewProps): JSX.Element {
  const inputId = useId();
  const [typed, setTyped] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const choices = props.mode === 'move' ? [...new Set(props.folders)].sort((a, b) => a.localeCompare(b)) : [];
  const [choice, setChoice] = useState<string>(
    props.mode === 'move' && props.current !== null && props.current !== props.startedIn ? props.current : '',
  );
  const other = '\u0000other';

  function submit(): void {
    if (props.mode === 'new') {
      const folder = normalizeLayoutFolder(typed);
      if (folder === null) {
        setProblem(BAD_FOLDER);
        return;
      }
      props.onAdd(folder);
      return;
    }
    if (choice === other) {
      const folder = normalizeLayoutFolder(typed);
      if (folder === null) {
        setProblem(BAD_FOLDER);
        return;
      }
      props.onMove(folder);
      return;
    }
    props.onMove(choice === '' ? null : choice);
  }

  const note =
    props.mode === 'move'
      ? `This changes only where belayterm lists “${props.sessionName}” on this computer. tmux cannot change where a session started, so the session and everything running in it stay as they are.`
      : `An empty group in the list for ${props.hostAlias}, on this computer only. Nothing is created on the server. Start a session in it with its + button once the folder exists there.`;

  return (
    <Dialog
      title={props.mode === 'move' ? `Move “${props.sessionName}” to a folder group` : `New folder group on ${props.hostAlias}`}
      onDismiss={props.onCancel}
      footer={
        <>
          <button type="button" className="bt-button" onClick={props.onCancel}>
            Cancel
          </button>
          <button type="button" className="bt-button bt-button--primary bt-folder-dialog__confirm" onClick={submit}>
            {props.mode === 'move' ? 'Move' : 'Add folder group'}
          </button>
        </>
      }
    >
      <form
        className="bt-folder-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <p className="bt-folder-dialog__note">{note}</p>
        {props.mode === 'move' ? (
          <fieldset className="bt-folder-dialog__choices">
            <legend className="bt-sr-only">List it under</legend>
            <label className="bt-folder-dialog__choice">
              <input type="radio" name="folder" checked={choice === ''} onChange={() => setChoice('')} />
              <span>
                Where it started{props.startedIn === null ? ' (tmux did not say)' : `: ${props.startedIn}`}
              </span>
            </label>
            {choices
              .filter((folder) => folder !== props.startedIn)
              .map((folder) => (
                <label key={folder} className="bt-folder-dialog__choice">
                  <input type="radio" name="folder" checked={choice === folder} onChange={() => setChoice(folder)} />
                  <span>{folder}</span>
                </label>
              ))}
            <label className="bt-folder-dialog__choice">
              <input type="radio" name="folder" checked={choice === other} onChange={() => setChoice(other)} />
              <span>Another folder…</span>
            </label>
          </fieldset>
        ) : null}
        {props.mode === 'new' || choice === other ? (
          <label className="bt-folder-dialog__field" htmlFor={inputId}>
            <span>Folder on {props.hostAlias}</span>
            <input
              id={inputId}
              className="bt-folder-dialog__input"
              type="text"
              spellCheck={false}
              autoFocus
              placeholder="~/code/app"
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value);
                setProblem(null);
              }}
            />
          </label>
        ) : null}
        {problem !== null ? (
          <p className="bt-folder-dialog__problem" role="alert">
            {problem}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
