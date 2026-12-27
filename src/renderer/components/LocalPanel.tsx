/**
 * The terminal panel under the session (owner 2026-12-26: "a terminal window like Cursor's,
 * and a view option to show it or have the session full screen"). Its tabs are shells on THIS
 * computer and, since 2026-12-27, on the host whose session is open ("the terminal panel
 * follows the host"); main starts them (local-terminals.ts). Each host tab carries the host's
 * name and a dot, so a shell on a server is never mistaken for one on this computer.
 *
 * The terminals themselves are the session's own TerminalPane, so copying, pasting (with the
 * paste check), keys and fonts behave exactly alike. Closing a tab ends its shell: it is local,
 * there is no tmux to keep it. Hiding the panel keeps every shell running.
 */
import { useEffect, useRef } from 'react';
import type { JSX, KeyboardEvent, PointerEvent } from 'react';
import type { ITheme } from '@xterm/xterm';

import { LOCAL_PROBLEM_TEXT, type LocalTerminals, type TerminalPlace } from '../api/useLocalTerminals';
import type { PasteCheck } from '../paste-check';
import { TerminalPane } from './TerminalPane';
import './LocalPanel.css';

export const LOCAL_PANEL_DEFAULT_PX = 240;
export const LOCAL_PANEL_MIN_PX = 120;
const STEP_PX = 24;
const HEIGHT_KEY = 'belayterm.terminalPanelHeight';
const OPEN_KEY = 'belayterm.terminalPanel';

/** Never more than most of the window: the session above always keeps some room. */
export function clampPanelHeight(px: number, windowHeight: number = window.innerHeight): number {
  const most = Math.max(LOCAL_PANEL_MIN_PX, Math.round(windowHeight * 0.75));
  return Number.isFinite(px) ? Math.min(most, Math.max(LOCAL_PANEL_MIN_PX, Math.round(px))) : LOCAL_PANEL_DEFAULT_PX;
}

/** A look, kept in this window's own storage like the Hosts column's width. Never throws. */
export function loadPanelHeight(): number | null {
  try {
    const stored = window.localStorage.getItem(HEIGHT_KEY);
    return stored === null ? null : clampPanelHeight(Number(stored));
  } catch {
    return null;
  }
}

export function savePanelHeight(px: number | null): void {
  try {
    if (px === null) window.localStorage.removeItem(HEIGHT_KEY);
    else window.localStorage.setItem(HEIGHT_KEY, String(clampPanelHeight(px)));
  } catch {
    // Not remembered; nothing to tell anyone.
  }
}

export function loadPanelOpen(): boolean {
  try {
    return window.localStorage.getItem(OPEN_KEY) === 'open';
  } catch {
    return false;
  }
}

export function savePanelOpen(open: boolean): void {
  try {
    if (open) window.localStorage.setItem(OPEN_KEY, 'open');
    else window.localStorage.removeItem(OPEN_KEY);
  } catch {
    // As above.
  }
}

interface LocalPanelProps {
  /**
   * Hidden, not taken away: the terminals keep their scrollback, and their shells keep running.
   * Shown again, the keyboard goes to the panel's terminal.
   */
  visible: boolean;
  terminals: LocalTerminals;
  /** The connected host whose session is open, where + opens a terminal; null for none. */
  place: TerminalPlace;
  theme: ITheme;
  pasteCheck: PasteCheck;
  /** The panel's height; null is the usual one. */
  height: number | null;
  onResize: (px: number | null) => void;
  onHide: () => void;
  /** The shortcut, as this platform writes it, for the Hide button's tooltip. */
  shortcut: string;
}

export function LocalPanel({ visible, terminals, place, theme, pasteCheck, height, onResize, onHide, shortcut }: LocalPanelProps): JSX.Element {
  const focusRef = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLElement | null>(null);
  const drag = useRef<{ startY: number; startHeight: number } | null>(null);
  const current = height ?? LOCAL_PANEL_DEFAULT_PX;
  const { tabs, visibleTabs, activeId, problem } = terminals;

  function onPointerDown(event: PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    drag.current = { startY: event.clientY, startHeight: panel.current?.getBoundingClientRect().height || current };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }
  function onPointerMove(event: PointerEvent<HTMLDivElement>): void {
    if (drag.current !== null) {
      // Dragging up makes the panel taller.
      onResize(clampPanelHeight(drag.current.startHeight - (event.clientY - drag.current.startY)));
    }
  }
  function onPointerUp(event: PointerEvent<HTMLDivElement>): void {
    drag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      onResize(clampPanelHeight(current + (event.key === 'ArrowUp' ? STEP_PX : -STEP_PX)));
    } else if (event.key === 'Home') {
      event.preventDefault();
      onResize(null);
    }
  }

  useEffect(() => {
    if (visible) {
      panel.current?.querySelector<HTMLElement>('.bt-xterm:not([hidden]) .xterm-helper-textarea')?.focus();
    }
  }, [visible]);

  const active = visibleTabs.find((tab) => tab.id === activeId);
  let emptyMessage: string | undefined;
  if (visibleTabs.length === 0) {
    if (terminals.starting) emptyMessage = place === null ? 'Starting your shell…' : `Opening a terminal on ${place.name}…`;
    else emptyMessage = place === null ? 'No terminal open. Press + for a new one.' : `No terminal open. Press + ${place.name} for one on that host.`;
  }
  return (
    <section
      ref={panel}
      className="bt-local"
      aria-label="Terminal panel"
      hidden={!visible}
      style={{ height: `${String(current)}px` }}
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Height of the terminal panel"
        aria-valuemin={LOCAL_PANEL_MIN_PX}
        aria-valuenow={current}
        tabIndex={0}
        title="Drag to make the terminal panel taller or shorter. Double-click for the usual height."
        className="bt-local__resizer"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={() => onResize(null)}
        onKeyDown={onKeyDown}
      />
      <div className="bt-local__bar">
        <div role="tablist" aria-label="Terminals" className="bt-local__tabs">
          {visibleTabs.map((tab) => (
            <span
              key={tab.id}
              className="bt-local__tab"
              data-active={tab.id === activeId ? 'true' : 'false'}
              data-where={tab.hostId === null ? 'here' : 'host'}
              title={tab.hostId === null ? 'A shell on this computer' : `A shell on ${tab.name.replace(/ \d+$/, '')}, not kept by tmux: closing it or disconnecting ends it`}
            >
              {tab.hostId === null ? null : <span className="bt-local__dot" aria-hidden="true" />}
              <button
                type="button"
                role="tab"
                id={`bt-local-tab-${tab.id}`}
                aria-selected={tab.id === activeId}
                aria-controls="bt-local-terminal"
                className="bt-local__tab-name"
                onClick={() => terminals.select(tab.id)}
              >
                {tab.name}
              </button>
              <button
                type="button"
                className="bt-local__tab-close"
                aria-label={`Close ${tab.name}`}
                title="Close this terminal (ends its shell)"
                onClick={() => terminals.close(tab.id)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
        {place === null ? null : (
          <button
            type="button"
            className="bt-local__new-host"
            aria-label={`New terminal on ${place.name}`}
            title={`New terminal on ${place.name}, over its connection`}
            onClick={() => void terminals.open(place)}
          >
            + {place.name}
          </button>
        )}
        <button
          type="button"
          className="bt-local__new"
          aria-label={place === null ? 'New terminal' : 'New terminal on this computer'}
          title="New terminal on this computer"
          onClick={() => void terminals.open()}
        >
          {place === null ? '+' : '+ This computer'}
        </button>
        <button type="button" className="bt-local__hide" aria-label="Hide the terminal panel" title={`Hide the terminal panel (${shortcut}); its shells keep running`} onClick={onHide}>
          ⌄
        </button>
      </div>
      {problem !== null ? (
        <p className="bt-local__problem" role="status">
          {LOCAL_PROBLEM_TEXT[problem]}
        </p>
      ) : null}
      <TerminalPane
        id="bt-local-terminal"
        focusRef={focusRef}
        labelledBy={active === undefined ? undefined : `bt-local-tab-${active.id}`}
        emptyMessage={emptyMessage}
        windows={tabs.map((tab) => ({ id: tab.id, name: tab.name, columns: tab.columns, rows: tab.rows, panes: 1 }))}
        activeWindowId={activeId}
        feed={terminals.feed}
        theme={theme}
        onInput={terminals.input}
        onFit={terminals.fit}
        pasteCheck={pasteCheck}
      />
    </section>
  );
}
