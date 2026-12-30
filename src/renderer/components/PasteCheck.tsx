// The box a paste waits in until the user sends it (owner 2026-12-26). It shows exactly what
// will be pasted and lets it be edited first; nothing reaches the program until Paste.
import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';

import { endsWithNewLine, pasteSize, SECRET_TITLE, secretForAgent } from '../paste-check';
import './PasteCheck.css';

interface PasteCheckProps {
  text: string;
  /** An AI agent is, or may be, running in the window this goes to. */
  toAgent?: boolean;
  onPaste: (text: string) => void;
  onCancel: () => void;
  /** Send a secret (RTM F-92) instead; absent where it is not offered. */
  onSendSafely?: (() => void) | undefined;
}

export function PasteCheck({ text, toAgent = false, onPaste, onCancel, onSendSafely }: PasteCheckProps): JSX.Element {
  const [value, setValue] = useState(text);
  // A password is pasted where nothing echoes; whoever is beside the screen need not see it.
  // Null until the user chooses. A secret hides by itself, also when belayterm notices only
  // with the box already open that an agent runs here.
  const [hide, setHide] = useState<boolean | null>(null);
  const secret = secretForAgent(value, toAgent);
  const hidden = hide ?? secret !== null;
  const box = useRef<HTMLTextAreaElement | null>(null);
  const cancel = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    // With a secret, Enter out of habit must not send it: the keyboard starts on Cancel.
    if (secretForAgent(text, toAgent) !== null) cancel.current?.focus();
    else box.current?.focus();
  }, []);

  return (
    <div
      className="bt-pastecheck"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bt-pastecheck-title"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        } else if (event.key === 'Enter' && secret !== null) {
          // Only a press on Paste anyway sends a secret; in the text, Enter does nothing.
          if (event.target === box.current && !event.shiftKey) event.preventDefault();
          event.stopPropagation();
        } else if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
          // Enter pastes; Shift+Enter is a new line in the text.
          event.preventDefault();
          event.stopPropagation();
          onPaste(value);
        }
      }}
    >
      <p id="bt-pastecheck-title" className="bt-pastecheck__title">
        {secret === null ? `Paste ${pasteSize(value)}?` : SECRET_TITLE[secret]}
      </p>
      {secret !== null ? (
        <p className="bt-pastecheck__secret" role="alert">
          Nothing has been pasted yet. In an AI agent’s chat it stays in the agent’s history on the server and is sent to
          the company behind it.{' '}
          {onSendSafely === undefined
            ? 'Safer: put it in the project’s .env file yourself, from an ordinary terminal, and tell the agent only its name.'
            : 'Safer: put it in the project’s .env file, and tell the agent only its name.'}
        </p>
      ) : null}
      <textarea
        ref={box}
        className="bt-pastecheck__text"
        data-hidden={hidden}
        aria-label="What will be pasted"
        spellCheck={false}
        autoComplete="off"
        rows={Math.min(8, Math.max(2, value.split('\n').length))}
        value={value}
        onChange={(event) => setValue(event.currentTarget.value)}
      />
      {endsWithNewLine(value) ? (
        <p className="bt-pastecheck__warn">Ends with a new line, so a shell runs it as soon as it is pasted.</p>
      ) : null}
      <div className="bt-pastecheck__row">
        <label className="bt-pastecheck__hide">
          <input type="checkbox" checked={hidden} onChange={(event) => setHide(event.currentTarget.checked)} /> Hide
          the text
        </label>
        <span className="bt-pastecheck__hint">{secret === null ? 'Enter pastes · Shift+Enter new line · Esc cancels' : 'Esc cancels'}</span>
        <button ref={cancel} type="button" className="bt-button" onClick={onCancel}>
          Cancel
        </button>
        {secret !== null && onSendSafely !== undefined ? (
          <button type="button" className="bt-button bt-button--primary bt-pastecheck__safely" onClick={onSendSafely}>
            Send it safely instead…
          </button>
        ) : null}
        <button type="button" className={secret === null ? 'bt-button bt-button--primary' : 'bt-button'} onClick={() => onPaste(value)} disabled={value === ''}>
          {secret === null ? 'Paste' : 'Paste anyway'}
        </button>
      </div>
    </div>
  );
}
