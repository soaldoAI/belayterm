/**
 * A box for a folder on the server that finds folders as it is typed in (owner 2026-12-31:
 * "search like we do in linux or free text with drop downs"). A path drops down what is in it,
 * and Tab completes it as a shell does; anything else is looked for by name below the home
 * folder. The list only fills the box in: any text can be typed, found or not.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX, type KeyboardEvent } from 'react';

import { findFolders } from '../api/bridge';
import './FolderBox.css';

export type FindFolders = (hostId: string, text: string) => Promise<string[] | null>;

interface FolderBoxProps {
  hostId: string;
  value: string;
  onChange: (folder: string) => void;
  /** Folders that already have sessions: offered first, and without asking the server. */
  known: readonly string[];
  id?: string;
  className?: string;
  placeholder?: string;
  disabled?: boolean;
  invalid?: boolean;
  find?: FindFolders;
  settleMs?: number;
}

const isPath = (text: string): boolean => text === '~' || text.startsWith('~/') || text.startsWith('/');

/** What is in the folder that holds this one: what a box opened without typing shows. */
export function besideText(folder: string): string {
  return isPath(folder) && folder !== '~' ? folder.slice(0, folder.lastIndexOf('/') + 1) : '~/';
}

/** What Tab makes of the text: the one folder it can be, or as much as all of them share. */
export function completeFolder(text: string, folders: readonly string[]): string {
  if (!isPath(text)) return text;
  const lower = text.toLowerCase();
  const fits = folders.filter((folder) => folder.toLowerCase().startsWith(lower));
  const first = fits[0];
  if (first === undefined) return text;
  if (fits.length === 1) return `${first}/`;
  let shared = first.length;
  for (const folder of fits) {
    while (!folder.toLowerCase().startsWith(first.slice(0, shared).toLowerCase())) shared -= 1;
  }
  return shared > text.length ? first.slice(0, shared) : text;
}

export function FolderBox({
  hostId, value, onChange, known, id, className = '', placeholder, disabled = false, invalid = false, find = findFolders, settleMs = 150,
}: FolderBoxProps): JSX.Element {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  /** `asked`: the text looked for. Not always the box's: opened without typing, it is what is beside it. */
  const [asked, setAsked] = useState<string | null>(null);
  const [typed, setTyped] = useState(false);
  const [found, setFound] = useState<{ text: string; folders: string[] | null } | null>(null);
  const [marked, setMarked] = useState(-1);
  const open = asked !== null && !disabled;

  useEffect(() => {
    setMarked(-1);
    if (asked === null) return;
    let current = true;
    // Typing settles first: one question for a word, not one for each letter.
    const timer = setTimeout(() => {
      void find(hostId, asked).then((folders) => {
        // An answer to an earlier text must not stand under this one.
        if (current) setFound({ text: asked, folders });
      });
    }, settleMs);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [asked, hostId, find, settleMs]);

  const answer = found !== null && found.text === asked ? found : null;
  const fromServer = answer?.folders ?? [];
  const wanted = value.trim().toLowerCase();
  const options = open
    ? [...new Set([...known.filter((folder) => !typed || folder.toLowerCase().includes(wanted)), ...fromServer])]
    : [];
  const note =
    answer === null
      ? 'Looking…'
      : answer.folders === null
        ? 'The server did not answer. You can still type the folder.'
        : options.length === 0
          ? 'No folder found. You can still type one.'
          : 'Tab completes, ↑ ↓ and Enter choose';

  // In the top layer, so that neither the dialog nor the sidebar cuts it off.
  useLayoutEffect(() => {
    const element = list.current;
    const box = input.current;
    if (!open || element === null || box === null) return;
    if (typeof element.showPopover === 'function' && !element.matches(':popover-open')) element.showPopover();
    const place = (): void => {
      const at = box.getBoundingClientRect();
      const below = window.innerHeight - at.bottom - 8;
      const above = at.top - 8;
      const up = below < Math.min(element.scrollHeight, 160) && above > below;
      element.style.left = `${String(at.left)}px`;
      element.style.width = `${String(at.width)}px`;
      element.style.maxHeight = `${String(Math.min(260, up ? above : below))}px`;
      element.style.top = up ? 'auto' : `${String(at.bottom + 2)}px`;
      element.style.bottom = up ? `${String(window.innerHeight - at.top + 2)}px` : 'auto';
    };
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
  }, [open, options.length, note]);

  useEffect(() => {
    if (marked >= 0) document.getElementById(`${listId}-${String(marked)}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [marked, listId]);

  function look(text: string, byTyping: boolean): void {
    setTyped(byTyping);
    setAsked(text);
  }
  function close(): void {
    setAsked(null);
    setMarked(-1);
  }
  function write(text: string): void {
    onChange(text);
    look(text, true);
  }
  function choose(folder: string): void {
    onChange(folder);
    close();
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    // Part of writing a letter in some languages, not a choice from the list.
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        look(besideText(value), false);
      } else if (options.length > 0) {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setMarked((at) => (at < 0 ? (step === 1 ? 0 : options.length - 1) : (at + step + options.length) % options.length));
      }
      return;
    }
    if (!open) return;
    const chosen = options[marked];
    if (event.key === 'Escape') {
      // Closes the list only; the next Escape is the dialog's.
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Enter' && chosen !== undefined) {
      event.preventDefault();
      choose(chosen);
    } else if (event.key === 'Tab' && !event.shiftKey) {
      const next = chosen !== undefined ? `${chosen}/` : typed ? completeFolder(value, options) : value;
      // With nothing to complete, Tab goes to the next box, as everywhere else.
      if (next !== value) {
        event.preventDefault();
        write(next);
      }
    }
  }

  return (
    <>
      <input
        ref={input}
        id={id}
        className={className}
        value={value}
        placeholder={placeholder}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={`${listId}-list`}
        aria-activedescendant={open && marked >= 0 ? `${listId}-${String(marked)}` : undefined}
        aria-invalid={invalid}
        maxLength={1024}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        onChange={(event) => {
          write(event.target.value);
        }}
        onClick={() => {
          if (!open) look(besideText(value), false);
        }}
        onBlur={close}
        onKeyDown={onKeyDown}
      />
      {open ? (
        <ul
          ref={list}
          id={`${listId}-list`}
          className="bt-folderlist"
          role="listbox"
          aria-label="Folders"
          popover="manual"
          // The box keeps the keyboard, and a press on the scroll bar does not close the list.
          onMouseDown={(event) => {
            event.preventDefault();
          }}
        >
          {options.map((folder, at) => (
            <li
              key={folder}
              id={`${listId}-${String(at)}`}
              role="option"
              aria-selected={at === marked}
              className="bt-folderlist__option"
              title={folder}
              onClick={(event) => {
                event.preventDefault();
                choose(folder);
              }}
            >
              <bdi>{folder}</bdi>
            </li>
          ))}
          <li role="presentation" className="bt-folderlist__note">
            {note}
          </li>
        </ul>
      ) : null}
    </>
  );
}
