/**
 * The shapes the UI renders.
 *
 * A host's identity and connection state come from the main process and are defined in
 * `src/shared/ipc.ts` (`HostSummary`), and so do its sessions (`TmuxSessionSummary`, phase 3)
 * and an attached session's windows (`AttachedWindow`, phase 4).
 */

import type { HostSummary, SessionProblem, WindowAgentStatus } from '../shared/ipc';

/**
 * The five states from DESIGN "The differentiator: AI agent awareness", computed in main
 * (src/main/tmux/agent-status.ts). Every one is a *hint*; `awaiting-you` is a heuristic — the
 * UI must present it as information, never as a claim. Notifications about it are the user's
 * choice (Settings → Notifications; DESIGN §5 "Needs attention").
 */
export type { AgentStatus } from '../shared/ipc';
import type { AgentStatus } from '../shared/ipc';

export type { HostConnectionState, HostStateReason } from '../shared/ipc';

/** One tmux window. Becomes one tab when its session is attached. */
export interface TmuxWindow {
  /** tmux's own id (`@5`), as the attachment reported it. */
  id: string;
  name: string;
  /** Null when main could tell none (DESIGN "AI agent awareness"): no hint beats a made-up one. */
  agentStatus: AgentStatus | null;
}

export interface TmuxSession {
  /** tmux's own id (`$3`), from main. */
  id: string;
  name: string;
  /** True when *this* client is attached. */
  attached: boolean;
  /** Clients attached from anywhere, as tmux counts them — another terminal included. */
  attachedClients: number;
  /** As tmux counts them. `windows` below is filled only for the attached session. */
  windowCount: number;
  /**
   * A roll-up of the window statuses, so the sidebar can hint without being expanded. Null
   * when main could tell none (DESIGN "AI agent awareness"): no hint is better than a made-up one.
   */
  agentStatus: AgentStatus | null;
  /** Per window, from main's last listing; what the tabs show while attached. */
  windowStatuses: WindowAgentStatus[];
  windows: TmuxWindow[];
  /** When it was made, by the server's clock. tmux uses ids again after a restart; this tells them apart. */
  createdAt?: number;
  /** The project folder it was started in, `~` for home; null when unknown (RTM F-27). */
  folder: string | null;
}

/**
 * Where a host's session list stands. Kept apart from `sessions` so the sidebar can tell
 * "has none" from "has not been asked" from "could not tell" — three different claims.
 */
export type SessionsStatus = 'not-asked' | 'loading' | 'ready' | SessionProblem;

/**
 * A row in the sidebar: what main says about the host, plus the sessions listed under it.
 *
 * Everything in `HostSummary` is main's to decide and the renderer only displays it. In
 * particular `state` is never set here optimistically — a row says "connected" because main
 * said so, after the host key was verified, and for no other reason.
 */
export interface Host extends HostSummary {
  /** Listed only while connected. Read with `sessionsStatus`: empty is not "none" unless that says 'ready'. */
  sessions: TmuxSession[];
  sessionsStatus: SessionsStatus;
  /**
   * How many connection attempts main has announced for this host since the window opened.
   * Counted where each event arrives, because React can merge a quick "connecting" and the
   * "offline" right after it into one render, and a reader of renders alone never sees the
   * attempt happen. Missing means none yet.
   */
  attempts?: number;
}

/**
 * What a close affordance is about to act on. A session-level close ends *every* window in
 * it, so the two cases are distinct and the dialog has to say which one it is holding.
 */
export type CloseTarget =
  | { kind: 'window'; host: Host; session: TmuxSession; window: TmuxWindow }
  | { kind: 'session'; host: Host; session: TmuxSession };

/** Detach keeps the work on the server. Kill ends it. Never conflate them. */
export type CloseChoice = 'detach' | 'kill';

/**
 * What main is told after a `menu:closeRequest`.
 *
 * Re-exported here so the two live side by side: `CloseChoice` is what the dialog *offers*,
 * and `CloseResolution` is that plus `'cancel'` — the answer the dialog gives when the user
 * backs out. Main blocks the window close until it hears one of the three.
 */
export type { CloseResolution } from '../shared/ipc';
