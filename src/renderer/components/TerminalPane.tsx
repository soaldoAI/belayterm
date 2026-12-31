/**
 * The terminal area: one xterm.js terminal per open tab, of which the active one is shown.
 *
 * Every tab keeps its terminal while it is open, hidden when it is not the active one, so its
 * scrollback survives switching tabs. Bytes reach a terminal through `TerminalFeed`, never
 * through React state (feed.ts says why). Each terminal is drawn at exactly the size tmux
 * has for the pane it shows; the space the window offers is measured separately and sent to
 * tmux as this client's size, and tmux answers with the size it settled on.
 *
 * What a terminal can do is what xterm.js does with the bytes it is given. No addon that
 * opens links, touches the clipboard by itself or runs anything is loaded: only `fit`, which
 * measures.
 */

import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import { useEffect, useRef, useState } from 'react';
import type { JSX, RefObject } from 'react';
import { MINIMUM_CONTRAST_RATIO } from '../terminal/theme';
import { clipboardKey, isAppShortcut, keepsSelection, rightClickAction, runningOnMac } from '../terminal/clipboard-keys';
import { carriesFiles, planDrop } from '../terminal/dropped-files';
import type { TerminalFeed } from '../terminal/feed';
import { pasteClipboard } from '../api/bridge';
import type { OpenLinkResult, PasteImageProblem, PasteImageResult } from '../../shared/ipc';
import { findLinks } from '../../shared/links';
import { needsCheck, pasteSize, secretForAgent, type PasteCheck as PasteCheckSetting } from '../paste-check';
import { PasteCheck } from './PasteCheck';
import './TerminalPane.css';

export interface TerminalWindow {
  id: string;
  name: string;
  columns: number;
  rows: number;
  panes: number;
}

interface TerminalPaneProps {
  id: string;
  /**
   * Somewhere for focus to go when the sidebar holding it is hidden (View → Toggle Sidebar).
   * Required rather than optional: a pane nothing can focus is how keyboard users get
   * stranded, and `exactOptionalPropertyTypes` makes an absent ref an explicit decision.
   */
  focusRef: RefObject<HTMLElement | null>;
  /** The tab this panel belongs to, for `aria-labelledby`. */
  labelledBy: string | undefined;
  /** Shown instead of a terminal when nothing is attached, or the attachment ended. */
  emptyMessage: string | undefined;
  windows: readonly TerminalWindow[];
  activeWindowId: string | null;
  feed: TerminalFeed;
  theme: ITheme;
  onInput: (windowId: string, data: string) => void;
  /**
   * The fewest rows to ask tmux for. In a small space (under the dashboard) the session keeps this
   * many and is scrolled to its cursor: an agent's screen is unusable in ten rows, and a session
   * shared with a colleague must not shrink because a card was clicked here.
   */
  leastRows?: number;
  /** The size, in cells, that fits the space the active terminal has. */
  onFit: (columns: number, rows: number) => void;
  /**
   * A bigger window shows this session too, and tmux sizes it for that one (RTM F-29). The
   * terminal is then drawn at that size and scrolled, rather than cut off at the edge.
   */
  biggerElsewhere?: boolean;
  /** The user wants the session at this window's size after all. */
  onFitHere?: () => void;
  /**
   * A picture was pasted (owner 2026-12-26): main saves the clipboard's picture on the host
   * and answers its path there, which is then pasted as text. Optional for older harnesses.
   */
  onPasteImage?: () => Promise<PasteImageResult>;
  /**
   * A picture dropped onto the terminal (RTM F-22g): its bytes go to main, which checks them,
   * saves a PNG on the host, and answers the path, pasted as text like a pasted picture's.
   * Optional for older harnesses: without it, a drop does nothing.
   */
  onDropImage?: (bytes: Uint8Array) => Promise<PasteImageResult>;
  /**
   * A link ⌘/Ctrl-clicked in the terminal (owner 2026-12-26): main opens it in the browser,
   * after its own checks. Optional for older harnesses: without it, links are plain text.
   */
  onOpenLink?: (url: string) => Promise<OpenLinkResult>;
  /** Which text pastes wait in the check box first (owner 2026-12-26). Default: every one. */
  pasteCheck?: PasteCheckSetting;
  /** An AI agent is, or may be, running in the window shown (RTM F-93): a secret is not pasted unasked. */
  toAgent?: boolean;
  /** Opens Send a secret in place of a paste (RTM F-92); absent where it is not offered. */
  onSendSafely?: (() => void) | undefined;
}

/** What the terminal says when a pasted picture did not arrive. */
export const PASTE_PROBLEM_TEXT: Record<PasteImageProblem, string> = {
  'no-image': 'There was no picture on the clipboard to paste.',
  'not-image': 'That file is not a picture belayterm can send (PNG or JPEG, up to 16,384 pixels a side).',
  'too-large': 'That picture is over 25 MB, too large to paste.',
  'not-connected': 'The picture was not pasted: this session is no longer connected.',
  failed: 'The picture could not be saved on the server.',
};

/**
 * A paste that is a picture and nothing else. Text wins when both are there: copying from a
 * web page often carries an image too, and the user meant the words.
 */
export function isPictureOnly(data: DataTransfer | null): boolean {
  if (data === null) {
    return false;
  }
  const hasImage = [...data.items].some((item) => item.kind === 'file' && item.type.startsWith('image/'));
  return hasImage && !data.types.includes('text/plain');
}

/** Read once from the token, so the terminal and the rest of the UI name the same faces. */
function monoFontFamily(): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue('--bt-font-mono').trim();
  return value === '' ? 'monospace' : value;
}

const FONT_SIZE = 13;

/**
 * Waits for the bundled mono face, so the terminal measures its cells against the real font
 * rather than a fallback (a wrong measurement means every row is the wrong width). Gives up
 * after a moment: an unstyled terminal beats none.
 */
function fontReady(): Promise<void> {
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
  if (fonts === undefined) {
    return Promise.resolve();
  }
  return Promise.race([
    fonts.load(`${String(FONT_SIZE)}px "JetBrains Mono Variable"`).then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => setTimeout(resolve, 1500)),
  ]);
}

interface XtermViewProps {
  window: TerminalWindow;
  active: boolean;
  /** Drawn larger than the space, so the space scrolls (F-29). */
  scrolls: boolean;
  feed: TerminalFeed;
  theme: ITheme;
  onInput: (windowId: string, data: string) => void;
  onFit: (columns: number, rows: number) => void;
  onPicture: ((paste: (text: string) => void) => void) | undefined;
  /** Files dropped onto the terminal; `paste` types text into it as a paste. */
  onDropFiles: ((files: File[], paste: (text: string) => void) => void) | undefined;
  /**
   * A text paste. Answers whether it was taken over, to be pasted later (or never) through
   * `paste`; false lets xterm paste it now, as before.
   */
  onText: (text: string, paste: (text: string) => void, refocus: () => void) => boolean;
  /** A link was clicked: `open` is false without ⌘ (macOS) or Ctrl, so a plain click only selects. */
  onLink: ((url: string, open: boolean) => void) | undefined;
  /** Keep the cursor in view from the start, not only once the user types. */
  follows: boolean;
  leastRows: number;
}

/** ⌘ on a Mac, Ctrl elsewhere: a plain click in a terminal selects text, it never opens anything. */
export function opensLink(event: MouseEvent, onMac: boolean): boolean {
  return onMac ? event.metaKey : event.ctrlKey;
}

/**
 * The text of the logical line that buffer row `row` (0-based) is part of: a long line the
 * terminal wrapped is one line here, so a wrapped link is found whole. Returns the first row
 * and the text; each row is assumed to hold `columns` characters, which is true of the ASCII
 * a link is made of.
 */
function logicalLine(term: Terminal, row: number): { first: number; text: string } {
  const buffer = term.buffer.active;
  let first = row;
  while (first > 0 && buffer.getLine(first)?.isWrapped === true) first -= 1;
  let text = '';
  for (let at = first; ; at += 1) {
    const line = buffer.getLine(at);
    if (line === undefined) break;
    const next = buffer.getLine(at + 1);
    const continues = next?.isWrapped === true;
    text += line.translateToString(!continues);
    if (!continues) break;
  }
  return { first, text };
}

/**
 * Where to scroll so one cell is in view, moving no further than needed. Exported for its test:
 * jsdom lays nothing out.
 */
export function scrollToCell(
  view: { scrollLeft: number; scrollTop: number; clientWidth: number; clientHeight: number },
  cell: { width: number; height: number },
  column: number,
  row: number,
): { left: number; top: number } {
  const along = (from: number, space: number, start: number, size: number): number =>
    start < from ? start : start + size > from + space ? start + size - space : from;
  return {
    left: along(view.scrollLeft, view.clientWidth, column * cell.width, cell.width),
    top: along(view.scrollTop, view.clientHeight, row * cell.height, cell.height),
  };
}

function XtermView({ window: tmuxWindow, active, scrolls, follows, leastRows, feed, theme, onInput, onFit, onPicture, onDropFiles, onText, onLink }: XtermViewProps): JSX.Element {
  const host = useRef<HTMLDivElement | null>(null);
  const terminal = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const [ready, setReady] = useState(false);
  // Latest callbacks, without re-creating the terminal when the parent re-renders.
  const handlers = useRef({ onInput, onFit, onPicture, onDropFiles, onText, onLink });
  handlers.current = { onInput, onFit, onPicture, onDropFiles, onText, onLink };
  const initial = useRef({ columns: tmuxWindow.columns, rows: tmuxWindow.rows, theme });

  const windowId = tmuxWindow.id;
  useEffect(() => {
    let disposed = false;
    let cleanup = (): void => undefined;
    void fontReady().then(() => {
      const element = host.current;
      if (disposed || element === null) {
        return;
      }
      const created = new Terminal({
        cols: initial.current.columns,
        rows: initial.current.rows,
        theme: initial.current.theme,
        fontFamily: monoFontFamily(),
        fontSize: FONT_SIZE,
        minimumContrastRatio: MINIMUM_CONTRAST_RATIO,
        scrollback: 5000,
        cursorBlink: false,
        // Bytes from the pane go to the screen as they are; tmux already did the line
        // discipline.
        convertEol: false,
        allowProposedApi: false,
        // A program that takes the mouse (full-screen Claude Code, vim) gets plain drags, so
        // text there is selected with Shift+drag; on a Mac xterm wants Option+drag, and only
        // with this on (request #8: no way to select text in full-screen Claude Code).
        macOptionClickForcesSelection: true,
        // OSC 8 hyperlinks a program prints (ls --hyperlink, some agents): the same rule as a
        // plain link. Non-http(s) targets are not even offered; main refuses them anyway.
        linkHandler: {
          allowNonHttpProtocols: false,
          activate: (event, uri) => handlers.current.onLink?.(uri, opensLink(event, runningOnMac(navigator.userAgent))),
        },
      });
      const fitter = new FitAddon();
      created.loadAddon(fitter);
      created.open(element);
      // Copy and paste keys on Windows and Linux (clipboard-keys.ts says which and why). A key
      // taken here never reaches the program. Copy goes through the same copy event Edit → Copy
      // uses, then clears the selection as Windows Terminal does, so the next Ctrl+C stops the
      // program again; paste is left to the browser, whose paste event is checked below.
      const onMac = runningOnMac(navigator.userAgent);
      created.attachCustomKeyEventHandler((event) => {
        const which = clipboardKey(event, onMac, created.hasSelection());
        if (which === null) return !isAppShortcut(event, onMac);
        if (which === 'copy' && event.type === 'keydown' && created.hasSelection()) {
          document.execCommand('copy');
          created.clearSelection();
        }
        return false;
      });
      // Plain http(s) links in the output, found the same way main records them (shared/links.ts).
      const links = created.registerLinkProvider({
        provideLinks: (lineNumber, callback) => {
          if (handlers.current.onLink === undefined) {
            callback(undefined);
            return;
          }
          const row = lineNumber - 1;
          const { first, text } = logicalLine(created, row);
          const columns = created.cols;
          const at = (offset: number): { x: number; y: number } => ({
            x: (offset % columns) + 1,
            y: first + Math.floor(offset / columns) + 1,
          });
          const found = findLinks(text)
            .map((link) => ({ link, start: at(link.start), end: at(link.end - 1) }))
            .filter(({ start, end }) => start.y <= lineNumber && end.y >= lineNumber);
          callback(
            found.length === 0
              ? undefined
              : found.map(({ link, start, end }) => ({
                  range: { start, end },
                  text: link.url,
                  decorations: { underline: true, pointerCursor: true },
                  activate: (event: MouseEvent) => handlers.current.onLink?.(link.url, opensLink(event, onMac)),
                })),
          );
        },
      });
      const input = created.onData((data) => {
        handlers.current.onInput(windowId, data);
      });
      // Before xterm sees it (capture): a picture-only paste would otherwise paste nothing.
      const onPaste = (event: ClipboardEvent): void => {
        const picture = handlers.current.onPicture;
        if (picture === undefined || !isPictureOnly(event.clipboardData)) {
          // Text: shown for checking first, or pasted now with a note that it was.
          const data = event.clipboardData;
          const text = data !== null && typeof data.getData === 'function' ? data.getData('text/plain') : '';
          const pasteNow = (checked: string): void => {
            created.paste(checked);
            created.focus();
          };
          if (handlers.current.onText(text, pasteNow, () => created.focus())) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        // Pasted, not typed: with bracketed paste on, the program (an AI agent most of all)
        // sees a pasted path and can attach the picture it names.
        picture((text) => created.paste(text));
      };
      element.addEventListener('paste', onPaste, true);
      // Right-click copies the selection, or pastes (rightClickAction says when). The paste is
      // main's Edit → Paste, so it arrives as the paste event above and is checked like any
      // other; the page never reads the clipboard itself.
      const onContextMenu = (event: MouseEvent): void => {
        const action = rightClickAction(created.hasSelection(), onMac);
        if (action === null) return;
        event.preventDefault();
        created.focus();
        if (action === 'copy') {
          document.execCommand('copy');
          created.clearSelection();
        } else {
          pasteClipboard();
        }
      };
      element.addEventListener('contextmenu', onContextMenu);
      // Before xterm sees them (capture): see keepsSelection.
      const onMouse = (event: MouseEvent): void => {
        const programHasMouse = created.modes.mouseTrackingMode !== 'none';
        if (keepsSelection(event, { hasSelection: created.hasSelection(), programHasMouse, isMac: onMac })) {
          event.preventDefault();
          event.stopPropagation();
        }
      };
      element.addEventListener('mousemove', onMouse, true);
      element.addEventListener('mousedown', onMouse, true);
      // Files dragged over the terminal (RTM F-22g). Taken only when the drag carries files and
      // there is somewhere to send them; dragged text is left to the browser, as before. Taking
      // `dragover` is what lets a drop happen here at all.
      const onDragOver = (event: DragEvent): void => {
        if (handlers.current.onDropFiles === undefined || !carriesFiles(event.dataTransfer?.types)) return;
        event.preventDefault();
        if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy';
      };
      const onDrop = (event: DragEvent): void => {
        const dropFiles = handlers.current.onDropFiles;
        if (dropFiles === undefined || !carriesFiles(event.dataTransfer?.types)) return;
        event.preventDefault();
        event.stopPropagation();
        created.focus();
        // Pasted, not typed, as a pasted picture's path is: the agent sees a pasted path.
        dropFiles([...(event.dataTransfer?.files ?? [])], (text) => created.paste(text));
      };
      element.addEventListener('dragover', onDragOver);
      element.addEventListener('drop', onDrop);
      const disconnect = feed.connect(windowId, {
        write: (data) => {
          created.write(data);
        },
        reset: (data) => {
          created.reset();
          created.write(data);
        },
      });
      terminal.current = created;
      fit.current = fitter;
      setReady(true);
      cleanup = () => {
        element.removeEventListener('paste', onPaste, true);
        element.removeEventListener('contextmenu', onContextMenu);
        element.removeEventListener('mousemove', onMouse, true);
        element.removeEventListener('mousedown', onMouse, true);
        element.removeEventListener('dragover', onDragOver);
        element.removeEventListener('drop', onDrop);
        links.dispose();
        disconnect();
        input.dispose();
        created.dispose();
        terminal.current = null;
        fit.current = null;
      };
    });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [windowId, feed]);

  // Drawn at the size tmux has for the pane: what the server thinks the screen is.
  useEffect(() => {
    const current = terminal.current;
    if (ready && current !== null && (current.cols !== tmuxWindow.columns || current.rows !== tmuxWindow.rows)) {
      current.resize(tmuxWindow.columns, tmuxWindow.rows);
    }
  }, [ready, tmuxWindow.columns, tmuxWindow.rows]);

  // Larger than the space: start where the prompt is, and bring the cursor back into view when
  // the user types, but never while they are only reading.
  useEffect(() => {
    const element = host.current;
    const current = terminal.current;
    if (!ready || !scrolls || element === null || current === null) {
      return;
    }
    const showCursor = (): void => {
      const screen = element.querySelector<HTMLElement>('.xterm-screen');
      if (screen === null) return;
      const { cursorX, cursorY } = current.buffer.active;
      const to = scrollToCell(element, { width: screen.offsetWidth / current.cols, height: screen.offsetHeight / current.rows }, cursorX, cursorY);
      element.scrollLeft = to.left;
      element.scrollTop = to.top;
    };
    showCursor();
    // Under the dashboard the user watches it work, so the view goes with the cursor until they scroll.
    let typed = follows;
    const typing = current.onData(() => {
      typed = true;
      showCursor();
    });
    const moved = current.onCursorMove(() => {
      if (typed) showCursor();
    });
    const reading = (): void => {
      typed = false;
    };
    element.addEventListener('wheel', reading, { passive: true });
    element.addEventListener('pointerdown', reading);
    return () => {
      typing.dispose();
      moved.dispose();
      element.removeEventListener('wheel', reading);
      element.removeEventListener('pointerdown', reading);
      element.scrollLeft = 0;
      element.scrollTop = 0;
    };
  }, [ready, scrolls, follows, tmuxWindow.columns, tmuxWindow.rows]);

  useEffect(() => {
    if (ready && terminal.current !== null) {
      terminal.current.options.theme = theme;
    }
  }, [ready, theme]);

  // Only the shown terminal measures the space, and it takes the keyboard when it is shown.
  useEffect(() => {
    const element = host.current;
    if (!ready || !active || element === null) {
      return;
    }
    // Not from someone typing elsewhere: a session name clicked for renaming while this
    // terminal was still loading lost its field the moment the terminal became ready
    // (e2e, 2026-12-23). Another terminal's own input is fair to take over: that is a tab switch.
    const focused = document.activeElement;
    const typingElsewhere =
      (focused instanceof HTMLInputElement ||
        focused instanceof HTMLSelectElement ||
        (focused instanceof HTMLTextAreaElement && !focused.classList.contains('xterm-helper-textarea'))) &&
      !element.contains(focused);
    if (!typingElsewhere) {
      terminal.current?.focus();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const measure = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const proposed = fit.current?.proposeDimensions();
        if (proposed !== undefined && Number.isFinite(proposed.cols) && Number.isFinite(proposed.rows)) {
          handlers.current.onFit(proposed.cols, proposed.rows);
        }
      }, 60);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return () => clearTimeout(timer);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
    // Measured again when the least changes: the space may be the same and the answer is not.
  }, [ready, active, leastRows]);

  return (
    <div
      ref={host}
      className={scrolls ? 'bt-xterm bt-xterm--scrolls' : 'bt-xterm'}
      data-window={windowId}
      data-ready={ready ? 'true' : 'false'}
      hidden={!active}
    />
  );
}

export function TerminalPane({
  id,
  focusRef,
  labelledBy,
  emptyMessage,
  windows,
  activeWindowId,
  feed,
  theme,
  onInput,
  onFit,
  leastRows = 0,
  biggerElsewhere = false,
  onFitHere,
  onPasteImage,
  onDropImage,
  onOpenLink,
  pasteCheck = 'always',
  toAgent = false,
  onSendSafely,
}: TerminalPaneProps): JSX.Element {
  const [space, setSpace] = useState<{ columns: number; rows: number } | null>(null);
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<{ text: string; paste: (text: string) => void; refocus: () => void } | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(noteTimer.current), []);
  const say = (text: string | null, forMs = 0): void => {
    clearTimeout(noteTimer.current);
    setPasteNote(text);
    if (text !== null && forMs > 0) {
      noteTimer.current = setTimeout(() => setPasteNote(null), forMs);
    }
  };
  const onPicture =
    onPasteImage === undefined
      ? undefined
      : (paste: (text: string) => void): void => {
          say('Saving the picture on the server…');
          void onPasteImage().then((result) => {
            if (result.ok) {
              say(null);
              paste(`${result.path} `);
            } else {
              say(PASTE_PROBLEM_TEXT[result.problem], 6000);
            }
          });
        };
  const onDropFiles =
    onDropImage === undefined
      ? undefined
      : (files: File[], paste: (text: string) => void): void => {
          const plan = planDrop(files);
          if (plan.send.length === 0) {
            say(plan.note, 6000);
            return;
          }
          say(plan.send.length === 1 ? 'Saving the picture on the server…' : `Saving ${String(plan.send.length)} pictures on the server…`);
          // One after another, so the paths arrive in the order the pictures were dropped.
          void (async () => {
            let problem: string | null = null;
            for (const file of plan.send) {
              const result = await file
                .arrayBuffer()
                .then((buffer) => onDropImage(new Uint8Array(buffer)))
                .catch((): PasteImageResult => ({ ok: false, problem: 'failed' }));
              if (result.ok) {
                paste(`${result.path} `);
              } else {
                problem ??= PASTE_PROBLEM_TEXT[result.problem];
              }
            }
            say(problem ?? plan.note, problem === null && plan.note === null ? 0 : 6000);
          })();
        };
  const onText = (text: string, paste: (text: string) => void, refocus: () => void): boolean => {
    // Said after every paste, as a size and never the text: a password prompt shows nothing.
    const send = (checked: string): void => {
      paste(checked);
      say(`Pasted ${pasteSize(checked)}`, 2500);
    };
    if (!needsCheck(pasteCheck, text) && secretForAgent(text, toAgent) === null) {
      if (text !== '') say(`Pasted ${pasteSize(text)}`, 2500);
      return false;
    }
    setWaiting({ text, paste: send, refocus });
    return true;
  };
  const onLink =
    onOpenLink === undefined
      ? undefined
      : (url: string, open: boolean): void => {
          if (!open) {
            say(runningOnMac(navigator.userAgent) ? '⌘-click a link to open it in your browser' : 'Ctrl-click a link to open it in your browser', 3000);
            return;
          }
          void onOpenLink(url).then((result) => {
            if (result === 'refused') say('belayterm opens only web links (http and https), without a user name or password in them', 5000);
          });
        };
  if (emptyMessage !== undefined || windows.length === 0) {
    return (
      <section
        id={id}
        ref={focusRef}
        tabIndex={0}
        className="bt-terminal bt-terminal--empty bt-focus-inset"
        aria-label="Terminal"
      >
        <p className="bt-terminal__empty-text">{emptyMessage ?? 'Opening…'}</p>
      </section>
    );
  }

  const active = windows.find((candidate) => candidate.id === activeWindowId);
  const oversize =
    biggerElsewhere && active !== undefined && space !== null && (active.columns > space.columns || active.rows > space.rows);
  const kept = !oversize && active !== undefined && space !== null && space.rows < leastRows && active.rows > space.rows;
  return (
    <section
      id={id}
      ref={focusRef}
      role="tabpanel"
      {...(labelledBy === undefined ? { 'aria-label': 'Terminal' } : { 'aria-labelledby': labelledBy })}
      /* The skip link lands here; the terminal inside takes focus when its tab is shown. */
      tabIndex={-1}
      className="bt-terminal bt-terminal--live"
    >
      {active !== undefined && active.panes > 1 ? (
        <p className="bt-terminal__note">
          This window is split into {active.panes} panes. belayterm shows the active one; switch panes with your
          tmux prefix and an arrow key.
        </p>
      ) : null}
      {oversize ? (
        <div className="bt-terminal__note bt-terminal__note--size">
          <span role="status">
            This session is also open in a bigger window, so it keeps that size here. Scroll to see all of it.
          </span>
          {onFitHere !== undefined ? (
            <button
              type="button"
              className="bt-terminal__fit bt-focus-inset"
              title="Makes the session smaller in the other window too"
              onClick={onFitHere}
            >
              Fit to this window
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="bt-terminal__screens">
        {windows.map((tmuxWindow) => (
          <XtermView
            key={tmuxWindow.id}
            window={tmuxWindow}
            active={tmuxWindow.id === activeWindowId}
            scrolls={(oversize || kept) && tmuxWindow.id === activeWindowId}
            follows={kept}
            leastRows={leastRows}
            feed={feed}
            theme={theme}
            onInput={onInput}
            onFit={(columns, rows) => {
              setSpace((old) => (old?.columns === columns && old.rows === rows ? old : { columns, rows }));
              onFit(columns, Math.max(rows, leastRows));
            }}
            onPicture={onPicture}
            onDropFiles={onDropFiles}
            onText={onText}
            onLink={onLink}
          />
        ))}
      </div>
      {waiting !== null ? (
        <PasteCheck
          key={waiting.text}
          text={waiting.text}
          toAgent={toAgent}
          onSendSafely={
            onSendSafely === undefined
              ? undefined
              : () => {
                  setWaiting(null);
                  onSendSafely();
                }
          }
          onPaste={(checked) => {
            setWaiting(null);
            if (checked === '') waiting.refocus();
            else waiting.paste(checked);
          }}
          onCancel={() => {
            setWaiting(null);
            waiting.refocus();
            say('Paste cancelled', 2000);
          }}
        />
      ) : null}
      {pasteNote !== null ? (
        <p className="bt-terminal__paste" role="status">
          {pasteNote}
        </p>
      ) : null}
    </section>
  );
}
