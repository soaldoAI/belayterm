// The box a paste waits in until the user sends it (owner 2026-12-26). It shows exactly what
// will be pasted and lets it be edited first; nothing reaches the program until Paste.
import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';

import { endsWithNewLine, pasteSize } from '../paste-check';
import './PasteCheck.css';

interface PasteCheckProps {
  text: string;
  onPaste: (text: string) => void;
  onCancel: () => void;
}

export function PasteCheck({ text, onPaste, onCancel }: PasteCheckProps): JSX.Element {
  const [value, setValue] = useState(text);
  // A password is pasted where nothing echoes; whoever is beside the screen need not see it.
  const [hidden, setHidden] = useState(false);
  const box = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    box.current?.focus();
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
        } else if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
          // Enter pastes; Shift+Enter is a new line in the text.
          event.preventDefault();
          event.stopPropagation();
          onPaste(value);
        }
      }}
    >
      <p id="bt-pastecheck-title" className="bt-pastecheck__title">
        Paste {pasteSize(value)}?
      </p>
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
          <input type="checkbox" checked={hidden} onChange={(event) => setHidden(event.currentTarget.checked)} /> Hide
          the text
        </label>
        <span className="bt-pastecheck__hint">Enter pastes · Shift+Enter new line · Esc cancels</span>
        <button type="button" className="bt-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="bt-button bt-button--primary" onClick={() => onPaste(value)} disabled={value === ''}>
          Paste
        </button>
      </div>
    </div>
  );
}
