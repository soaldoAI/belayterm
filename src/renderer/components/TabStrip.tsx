/**
 * One tab per tmux *window* in the attached session (DESIGN §4.1).
 *
 * Activation is manual — arrow keys move focus, Enter or Space switches. Automatic activation
 * is the usual advice for cheap tab panels, but switching a tmux window is not local and not
 * free: in control mode it changes the active window for *every* client attached to that
 * session. Arrowing past four tabs should not drag a colleague's view with it.
 */

import { useRef, useState } from 'react';
import type { JSX, KeyboardEvent } from 'react';
import { isValidWindowName, WINDOW_NAME_RULE } from '../hostStatus';
import type { TmuxWindow } from '../types';
import { AgentStatusHint } from './AgentStatusHint';
import './TabStrip.css';

interface TabStripProps {
  windows: TmuxWindow[];
  activeWindowId: string | null;
  panelId: string;
  onSelect: (windowId: string) => void;
  /** Never closes anything itself — it asks, and App brings up the detach/kill dialog. */
  onRequestClose: (windowId: string) => void;
  /** Asks tmux for a new window in the attached session; its tab appears when tmux says so. */
  onNewWindow: () => void;
  /**
   * Asks tmux to rename a window. The tab keeps its old name until tmux reports the new one,
   * so what it shows is always what tmux has — the same for every client attached.
   */
  onRename: (windowId: string, name: string) => void;
}

export function TabStrip({
  windows,
  activeWindowId,
  panelId,
  onSelect,
  onRequestClose,
  onNewWindow,
  onRename,
}: TabStripProps): JSX.Element {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  /** The tab being renamed, what is typed so far, and whether that was refused. */
  const [editing, setEditing] = useState<{ id: string; draft: string; refused: boolean } | null>(null);
  const tabElements = useRef(new Map<string, HTMLButtonElement>());

  const anchorId =
    (focusedId !== null && windows.some((tmuxWindow) => tmuxWindow.id === focusedId) ? focusedId : null) ??
    activeWindowId ??
    windows[0]?.id ??
    null;

  function focusTab(id: string | undefined): void {
    if (id === undefined) {
      return;
    }
    setFocusedId(id);
    tabElements.current.get(id)?.focus();
  }

  function startRename(tmuxWindow: TmuxWindow): void {
    setEditing({ id: tmuxWindow.id, draft: tmuxWindow.name, refused: false });
  }

  function endRename(id: string): void {
    setEditing(null);
    // Back to the tab, so the keyboard user is where they started.
    requestAnimationFrame(() => tabElements.current.get(id)?.focus());
  }

  /** Enter, or leaving the field. An unchanged name sends nothing; a bad one is explained. */
  function commitRename(tmuxWindow: TmuxWindow, leaving: boolean): void {
    if (editing === null) {
      return;
    }
    const name = editing.draft.trim();
    if (name === '' || name === tmuxWindow.name) {
      endRename(tmuxWindow.id);
      return;
    }
    if (!isValidWindowName(name)) {
      if (leaving) {
        // Clicking away from a bad name gives it up rather than trapping focus in the field.
        endRename(tmuxWindow.id);
      } else {
        setEditing({ ...editing, refused: true });
      }
      return;
    }
    onRename(tmuxWindow.id, name);
    endRename(tmuxWindow.id);
  }

  function renameKeyDown(event: KeyboardEvent<HTMLInputElement>, tmuxWindow: TmuxWindow): void {
    // The tab list's own keys (Delete asks to close, arrows move) must not act while typing.
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      commitRename(tmuxWindow, false);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      endRename(tmuxWindow.id);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const index = windows.findIndex((tmuxWindow) => tmuxWindow.id === anchorId);
    const current = windows[index];
    if (current === undefined) {
      return;
    }

    switch (event.key) {
      case 'ArrowRight':
        event.preventDefault();
        focusTab(windows[index + 1]?.id ?? windows[0]?.id);
        break;
      case 'ArrowLeft':
        event.preventDefault();
        focusTab(windows[index - 1]?.id ?? windows[windows.length - 1]?.id);
        break;
      case 'Home':
        event.preventDefault();
        focusTab(windows[0]?.id);
        break;
      case 'End':
        event.preventDefault();
        focusTab(windows[windows.length - 1]?.id);
        break;
      case 'F2':
        // The keyboard way to rename, as in file managers. Double-click is the mouse way.
        event.preventDefault();
        startRename(current);
        break;
      case 'Delete':
      case 'Backspace':
        // A keyboard route to the close dialog that does not require tabbing into the ✕ of
        // every tab. Still only ever *asks*.
        event.preventDefault();
        onRequestClose(current.id);
        break;
      default:
        break;
    }
  }

  return (
    <div className="bt-tabstrip">
      <div
        role="tablist"
        aria-label="tmux windows"
        className="bt-tabstrip__list"
        onKeyDown={handleKeyDown}
      >
        {windows.map((tmuxWindow) => {
          const selected = tmuxWindow.id === activeWindowId;
          if (editing?.id === tmuxWindow.id) {
            const errorId = `bt-tab-rename-error-${tmuxWindow.id}`;
            return (
              <span key={tmuxWindow.id} className="bt-tab__wrap bt-tab__wrap--editing">
                <input
                  className="bt-tab__rename"
                  aria-label={`New name for ${tmuxWindow.name}`}
                  aria-invalid={editing.refused}
                  aria-describedby={editing.refused ? errorId : undefined}
                  value={editing.draft}
                  maxLength={64}
                  spellCheck={false}
                  autoFocus
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => setEditing({ ...editing, draft: event.target.value, refused: false })}
                  onKeyDown={(event) => renameKeyDown(event, tmuxWindow)}
                  onBlur={() => commitRename(tmuxWindow, true)}
                />
                {editing.refused ? (
                  <span id={errorId} role="alert" className="bt-tab__rename-error">
                    Use {WINDOW_NAME_RULE}.
                  </span>
                ) : null}
              </span>
            );
          }
          return (
            <span key={tmuxWindow.id} className="bt-tab__wrap">
              <button
                type="button"
                role="tab"
                id={`bt-tab-${tmuxWindow.id}`}
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={anchorId === tmuxWindow.id ? 0 : -1}
                className="bt-tab bt-focus-inset"
                ref={(element) => {
                  if (element === null) {
                    tabElements.current.delete(tmuxWindow.id);
                  } else {
                    tabElements.current.set(tmuxWindow.id, element);
                  }
                }}
                onFocus={() => setFocusedId(tmuxWindow.id)}
                onClick={() => onSelect(tmuxWindow.id)}
                onDoubleClick={() => startRename(tmuxWindow)}
                onContextMenu={(event) => {
                  // Right-click is where people look for Rename; double-click and F2 still work.
                  event.preventDefault();
                  startRename(tmuxWindow);
                }}
                title={`${tmuxWindow.name}: double-click, right-click or F2 to rename`}
              >
                {tmuxWindow.agentStatus === null ? null : <AgentStatusHint status={tmuxWindow.agentStatus} compact />}
                <span className="bt-tab__name">{tmuxWindow.name}</span>
              </button>
              {/*
                The ✕ of the selected tab is in the tab order; the others are reachable by
                arrowing to the tab and pressing Delete. (Not ⌘W: that accelerator belongs to
                main's File menu, which closes the whole window via `menu:closeRequest`.) This
                is the usual
                compromise for a control nested inside a tab — putting every ✕ in the tab
                order means eight stops to cross four tabs.
              */}
              <button
                type="button"
                className="bt-tab__close bt-focus-inset"
                tabIndex={selected ? 0 : -1}
                aria-label={`Close ${tmuxWindow.name}`}
                title={`Close ${tmuxWindow.name} (Delete)`}
                onClick={() => onRequestClose(tmuxWindow.id)}
              >
                <span aria-hidden="true">✕</span>
              </button>
            </span>
          );
        })}

        <button
          type="button"
          className="bt-iconbutton bt-tabstrip__new"
          title="New tmux window"
          onClick={onNewWindow}
        >
          <span aria-hidden="true">+</span>
          <span className="bt-sr-only">New window</span>
        </button>
      </div>
    </div>
  );
}
