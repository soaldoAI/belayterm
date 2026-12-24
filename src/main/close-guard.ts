/**
 * The close round-trip — the plumbing behind DESIGN.md §4.3.
 *
 * A menu accelerator is handled in the MAIN process and never reaches the renderer's keydown
 * handler. So File → Close with `role: 'close'` would close the window with the session still
 * attached, which is precisely the reflex the detach-vs-kill dialog exists to catch. The
 * safeguard would have looked present and been bypassable.
 *
 * So closing is a question, not a command:
 *
 *   ⌘W / File → Close / the titlebar X / `window.belayterm.window.close()`
 *        └─► requestClose()  ──  'menu:closeRequest' ──►  renderer shows the dialog
 *                                                              │
 *            window.close()  ◄──  'window:resolveClose'  ◄─────┘
 *
 * Every route funnels through here, including the native X button, because a safeguard that
 * only covers the menu is not a safeguard.
 *
 * There is no session yet, so 'detach' and 'kill' both simply close. The route is what is
 * built; the phase that attaches sessions (DESIGN.md §8, phases 4–5) gives the two answers
 * different meanings.
 */
import type { BrowserWindow } from 'electron';
import type { CloseResolution } from '../shared/ipc.js';
import { sendMenuCommand } from './main-events.js';

interface CloseState {
  /** When the in-flight `menu:closeRequest` went out, or null when none is pending. */
  requestedAt: number | null;
  /** Once true, the next 'close' is allowed straight through. */
  allowClose: boolean;
}

const states = new WeakMap<BrowserWindow, CloseState>();

/** Set once the app is quitting; see `markQuitting`. */
let quitting = false;

/**
 * How long a close request has to go unanswered before a second attempt is read as the user
 * insisting rather than as a stray double-tap of ⌘W.
 */
const INSIST_AFTER_MS = 1000;

/**
 * Stop guarding, because the app is going away.
 *
 * Without this, intercepting 'close' makes ⌘Q hang: `app.quit()` closes each window, every
 * one of them asks a renderer that is also being torn down, and the quit never finishes.
 * Quit goes through unchallenged while there is nothing attached to lose. Once sessions
 * exist it should confirm *once*, at quit time, rather than once per window.
 */
export function markQuitting(): void {
  quitting = true;
}

export function installCloseGuard(window: BrowserWindow): void {
  const state: CloseState = { requestedAt: null, allowClose: false };
  states.set(window, state);

  window.on('close', (event) => {
    if (quitting || state.allowClose) {
      return;
    }
    if (hasGoneUnanswered(state)) {
      // The user clicked the X a second time and nothing has answered. Let it close.
      state.allowClose = true;
      return;
    }
    event.preventDefault();
    sendCloseRequest(window, state);
  });

  /*
   * A dead renderer can never answer, and leaving the guard armed would make the window
   * unclosable. This is the one case we can detect positively rather than infer.
   */
  window.webContents.on('render-process-gone', () => {
    state.allowClose = true;
  });
}

/**
 * Ask the renderer whether this window may close. Called by the menu and by the titlebar X.
 */
export function requestClose(window: BrowserWindow): void {
  const state = states.get(window);
  if (state === undefined || window.isDestroyed()) {
    return;
  }
  if (state.allowClose || hasGoneUnanswered(state)) {
    state.allowClose = true;
    window.close();
    return;
  }
  sendCloseRequest(window, state);
}

/** The renderer's answer. Resolved from the sending window, never from a renderer-supplied id. */
export function resolveClose(window: BrowserWindow, resolution: CloseResolution): void {
  const state = states.get(window);
  if (state === undefined || window.isDestroyed()) {
    return;
  }
  if (resolution === 'cancel') {
    // Back to idle: the next ⌘W is a fresh question, not an insistent second attempt.
    state.requestedAt = null;
    return;
  }
  state.allowClose = true;
  state.requestedAt = null;
  window.close();
}

function sendCloseRequest(window: BrowserWindow, state: CloseState): void {
  state.requestedAt ??= Date.now();
  sendMenuCommand(window, 'menu:closeRequest');
}

/**
 * The fallback for a renderer that never answers — a crashed one, or one whose handler never
 * mounted because the preload failed.
 *
 * It is a second close attempt, NOT a timer, and the distinction matters. A timer cannot tell
 * "no dialog ever appeared" from "the dialog is on screen and the user is still reading it",
 * so any timer long enough to be polite is also long enough to yank the window away from
 * someone mid-decision — turning a safeguard against losing work into a way to lose it.
 *
 * A second attempt has no such ambiguity. If nothing appeared, the user presses ⌘W again and
 * it closes: one extra keystroke, never stuck. If the dialog *is* up, the user answers it.
 * The 1 s floor keeps a double-tap of ⌘W from skipping the question by accident.
 *
 * Constraint on the phase that attaches sessions: this path must resolve as *detach*, never
 * kill. Giving up on an
 * unanswered question must not be able to destroy anything.
 */
function hasGoneUnanswered(state: CloseState): boolean {
  return state.requestedAt !== null && Date.now() - state.requestedAt >= INSIST_AFTER_MS;
}
