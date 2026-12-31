/**
 * The left column from DESIGN §4.1 — "the thing that does not exist elsewhere: sessions from
 * several hosts in one list".
 *
 * Two rules shape this file:
 *
 *  1. The list holds still. Hosts stay in the user's order (their config's, until they move
 *     one: RTM F-12c) whatever their state, and an offline host keeps its row rather than
 *     vanishing, because a list that re-sorts when a host drops moves rows out from under the
 *     cursor mid-keystroke. "Connected first", when the user asks for it, regroups only while
 *     the pointer and the keyboard are elsewhere: a host that connects or drops under the
 *     cursor keeps its place until the user moves away from the list.
 *  2. It is a real tree, not a list of buttons: arrow keys move, Left/Right collapse and
 *     expand, Enter connects a host or attaches a session, and exactly one row is in the tab
 *     order at a time (the roving tabindex pattern) so Tab still steps *past* the sidebar
 *     into the terminal.
 *
 * The connection state on each row is main's, shown as received. Nothing here sets a host to
 * "connected": that word on screen means the main process verified the host key.
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import type { FocusEvent, JSX, KeyboardEvent } from 'react';
import { HOST_SORTS, type HostSort, type SessionListResult } from '../../shared/ipc';

/** The Sort menu's words (owner 2026-12-27). */
const SORT_LABELS: Record<HostSort, string> = {
  own: 'Your order',
  connected: 'Connected first',
  name: 'Name A–Z',
};
import { describeReason, HOST_STATE_GLYPH, HOST_STATE_LABEL, isHostKeyAlarm, SESSION_PROBLEM_TEXT } from '../hostStatus';
import type { Host, TmuxSession } from '../types';
import { addFolder, groupByFolder, listedFolder, moveSession, removeFolder, renameInLayout } from '../hosts-folders';
import type { FolderLayout } from '../../shared/folder-layout';
import { FolderDialog } from './FolderDialog';
import { canMove, displayOrder, isHostSort, isLive, movedOrder } from '../host-order';
import { AgentStatusHint } from './AgentStatusHint';
import { HostContextMenu } from './HostContextMenu';
import { CLOUD_PROBLEM_TEXT, cloudStateText, mayBeStopped, type CloudControls } from '../api/useCloud';
import { NewSessionForm } from './NewSessionForm';
import { SessionNameEditor } from './SessionNameEditor';
import { SystemMeter } from './SystemMeter';
import './Sidebar.css';

interface SidebarProps {
  hosts: Host[];
  /**
   * The open session, by host AND session: tmux session ids (`$3`) are only unique within one
   * tmux server, and two config entries for the same machine list the same ids.
   */
  selected: { hostId: string; sessionId: string } | null;
  onSelectSession: (session: TmuxSession, host: Host) => void;
  /** Asks main to connect. The row does not change until main says the attempt has begun. */
  onConnectHost: (host: Host) => void;
  onDisconnectHost: (host: Host) => void;
  /** Ask a connected host for its tmux sessions again. */
  onRefreshSessions: (host: Host) => void;
  /** Start a detached tmux session on a connected host (phase 3). */
  /** `folder`: where on the host to start it (owner 2026-12-26); home when left out. */
  onCreateSession: (host: Host, name: string, folder?: string) => Promise<SessionListResult>;
  /** "+ New session": start one at once with a free name, and open it. Named later, if at all. */
  onQuickSession: (host: Host, folder?: string) => void;
  onRenameSession: (host: Host, session: TmuxSession, name: string) => Promise<SessionListResult>;
  /** Shown in place of the tree when there is nothing to list, saying why. */
  emptyNote: string | null;
  onShowAbout: () => void;
  /** Help → belayterm Guide (RTM F-57). Optional so older test harnesses need not pass it. */
  onShowGuide?: () => void;
  /** Shows this computer's CPU and memory in the footer (RTM F-27g). */
  systemMeter?: boolean;
  /** The Settings page: appearance, and every connection's details. */
  onShowSettings: () => void;
  /** Opens the Add host dialog. */
  onAddHost: () => void;
  /** Whether this window can add hosts at all (a bridge that has Add host). */
  canAdd: boolean;
  /** For a server not seen before: main looks up its key and asks the user. */
  onTrustHost: (host: Host) => void;
  /** Per host id, what came of the last "Check identity" or "Use my default key", when there is news. */
  trustNotes: ReadonlyMap<string, string>;
  /** RTM F-06a: main asks the user in its own dialog. Optional so older harnesses need not pass it. */
  onUseDefaultKey?: (host: Host) => void;
  /** RTM F-65: cloud servers' state and Start/Stop. Optional so older harnesses need not pass it. */
  cloud?: CloudControls;
  /**
   * Switches Start/Stop on for one cloud host from its row or menu (owner 2026-12-26), as the
   * Settings switch does. Optional so older harnesses need not pass it.
   */
  onAllowCloud?: (host: Host) => void;
  /** Shows or hides the terminal panel (owner 2026-12-26). Optional so older harnesses need not pass it. */
  onToggleTerminalPanel?: () => void;
  terminalPanelOpen?: boolean;
  /** RTM F-12c: the Sort menu (owner 2026-12-27). Optional so older harnesses need not pass it. */
  sort?: HostSort;
  onSetSort?: (sort: HostSort) => void;
  /**
   * Saves the user's own order. Called with every host id, hidden ones too (`allHostIds`), so
   * moving a shown host never loses a hidden one's place.
   */
  onSaveOrder?: (ids: string[]) => void;
  allHostIds?: readonly string[];
  /** Needs attention (owner 2026-12-27): how many items, and opening the panel. */
  attentionCount?: number;
  onShowAttention?: () => void;
  /**
   * RTM F-27c, F-27d: the user's own folder groups per host id, and saving one host's. Only
   * the listing changes; nothing reaches tmux. Optional so older harnesses need not pass it.
   */
  folderLayouts?: ReadonlyMap<string, FolderLayout>;
  onSaveFolderLayout?: (host: Host, layout: FolderLayout) => void;
  /** Said when a folder change could not be saved for next time. */
  folderNotice?: string | null;
  /** Agent tasks (RTM F-70): how many are running, and opening the board. */
  tasksRunning?: number;
  onShowTasks?: () => void;
}

/** What a dragged session row carries. Only within this window, and only ids. */
const SESSION_DRAG_TYPE = 'application/x-belayterm-session';

/** A switched-on cloud host whose server EC2 last called stopped. */
function canStartServer(cloud: CloudControls | undefined, host: Host): boolean {
  const view = cloud?.views.get(host.id);
  return host.cloud?.enabled === true && view !== undefined && view.busy === null && view.state === 'stopped';
}

/** Start/Stop could be switched on here: an AWS host, off, and the `aws` program present. */
function canAllowCloud(host: Host): boolean {
  return host.cloud !== null && !host.cloud.enabled && host.cloud.cliFound;
}

function canStopServer(cloud: CloudControls | undefined, host: Host): boolean {
  const view = cloud?.views.get(host.id);
  return (
    host.cloud?.enabled === true &&
    view !== undefined &&
    view.busy === null &&
    (view.state === 'running' || view.state === 'pending')
  );
}

/** A host with no live or pending connection: activating its row starts one. */
function canConnect(host: Host): boolean {
  return host.state === 'idle' || host.state === 'failed' || host.state === 'offline';
}

function canDisconnect(host: Host): boolean {
  // While it reconnects by itself, Disconnect is how the user says "stop trying".
  return host.state === 'connecting' || host.state === 'connected' || host.reason === 'reconnecting';
}

/** The count beside a host. A number only when it is one tmux gave us; otherwise not a claim. */
function sessionCount(host: Host): string {
  if (host.state !== 'connected') {
    return '—';
  }
  if (host.sessionsStatus === 'ready') {
    return String(host.sessions.length);
  }
  return host.sessionsStatus === 'loading' || host.sessionsStatus === 'not-asked' ? '…' : '!';
}

/** Why a connected host has no session list, in words; null when there is nothing to explain. */
function sessionProblem(host: Host): string | null {
  const status = host.sessionsStatus;
  if (host.state !== 'connected' || status === 'ready' || status === 'loading' || status === 'not-asked') {
    return null;
  }
  return SESSION_PROBLEM_TEXT[status];
}

/** The row's tooltip: everything the 17rem column has no room to print. */
function hostTitle(host: Host): string {
  const reason = describeReason(host);
  return [
    `${host.alias} — ${host.address}`,
    reason === null ? HOST_STATE_LABEL[host.state] : `${HOST_STATE_LABEL[host.state]}: ${reason}`,
    host.skippedMatch
      ? 'Your config has a "Match exec" block that may apply here. belayterm never runs commands from a config file, so it will not connect to this host.'
      : null,
  ]
    .filter((part) => part !== null)
    .join('\n');
}

/** A session row's id: tmux ids end in `$<digits>`, so the split is never ambiguous. */
function sessionRowId(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

/** The folders a host's sessions were started in, home first, for the New session form. */
function knownFolders(host: Host): string[] {
  const folders = new Set<string>();
  for (const session of host.sessions) {
    if (session.folder !== null) folders.add(session.folder);
  }
  return [...folders].sort((a, b) => (a === '~' ? -1 : b === '~' ? 1 : a.localeCompare(b)));
}

/** A folder row's id. The NUL cannot occur in a host id or a path, so it never collides. */
function folderRowId(hostId: string, folder: string | null): string {
  return `${hostId}\u0000folder\u0000${folder ?? ''}`;
}

/** One visible row, flattened, so arrow keys can walk the tree as the eye sees it. */
interface Row {
  id: string;
  kind: 'host' | 'folder' | 'session';
  hostId: string;
  /** For a session row: its tmux id. The row id adds the host, so it is unique in the tree. */
  sessionId?: string;
  /** The row Left goes back to: the host, or the folder a session is grouped under. */
  parentId?: string;
  /** Hosts with no listed sessions are leaves; only branches answer Left/Right. */
  hasChildren: boolean;
}

export function Sidebar({
  hosts,
  selected,
  onSelectSession,
  onConnectHost,
  onDisconnectHost,
  onRefreshSessions,
  onCreateSession,
  onQuickSession,
  onRenameSession,
  emptyNote,
  onAddHost,
  canAdd,
  onTrustHost,
  trustNotes,
  onUseDefaultKey,
  onShowAbout,
  onShowGuide,
  systemMeter = false,
  onShowSettings,
  cloud,
  onAllowCloud,
  onToggleTerminalPanel,
  terminalPanelOpen = false,
  sort = 'own',
  onSetSort,
  onSaveOrder,
  allHostIds,
  attentionCount,
  onShowAttention,
  folderLayouts,
  onSaveFolderLayout,
  folderNotice = null,
  tasksRunning,
  onShowTasks,
}: SidebarProps): JSX.Element {
  /** The user's groups apply while the host is connected: they only arrange listed sessions. */
  const layoutOf = useCallback(
    (host: Host): FolderLayout | undefined => (host.state === 'connected' ? folderLayouts?.get(host.id) : undefined),
    [folderLayouts],
  );
  const groupsOf = useCallback((host: Host) => groupByFolder(host.sessions, layoutOf(host)), [layoutOf]);
  const branches = useCallback(
    (host: Host): boolean => host.sessions.length > 0 || (groupsOf(host)?.length ?? 0) > 0,
    [groupsOf],
  );
  const [folderDialog, setFolderDialog] = useState<
    { kind: 'move'; hostId: string; sessionId: string } | { kind: 'new'; hostId: string } | null
  >(null);
  const [folderMenu, setFolderMenu] = useState<{ hostId: string; folder: string; x: number; y: number } | null>(null);
  const closeFolderMenu = useCallback(() => setFolderMenu(null), []);
  /** The session being dragged, so a folder row knows during dragover whether it may take it. */
  const dragging = useRef<{ hostId: string; sessionId: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  function saveLayout(host: Host, change: (layout: FolderLayout) => FolderLayout): void {
    if (onSaveFolderLayout === undefined) return;
    onSaveFolderLayout(host, change(folderLayouts?.get(host.id) ?? { moved: {}, extra: [] }));
  }
  /*
   * Sorted "Connected first" without rows jumping: while the pointer is over the sidebar or focus is
   * in it, each host stays in the group it was in when the user arrived. Moves still show at
   * once, since they change the order within a group, not the groups.
   */
  const [holding, setHolding] = useState(false);
  const heldGroups = useRef(new Map<string, boolean>());
  const connectedFirst = sort === 'connected';
  const drawn = useMemo(() => {
    if (!connectedFirst) {
      // A name never changes while the list is in use, so A to Z cannot jump under the pointer.
      return displayOrder(hosts, sort);
    }
    if (!holding) {
      heldGroups.current = new Map(hosts.map((host) => [host.id, isLive(host)]));
      return displayOrder(hosts, 'connected');
    }
    // A host first seen while holding (or "Connected first" just switched on) is held as it is now.
    for (const host of hosts) {
      if (!heldGroups.current.has(host.id)) {
        heldGroups.current.set(host.id, isLive(host));
      }
    }
    const live = (host: Host): boolean => heldGroups.current.get(host.id) ?? isLive(host);
    return [...hosts.filter(live), ...hosts.filter((host) => !live(host))];
  }, [hosts, sort, connectedFirst, holding]);
  /** Which group each drawn host is in, as drawn: what Move up and Move down respect. */
  const drawnGroups = useMemo(
    () => drawn.map((host) => ({ id: host.id, state: (heldGroups.current.get(host.id) ?? isLive(host)) ? ('connected' as const) : ('idle' as const) })),
    [drawn],
  );
  const firstNotLive = connectedFirst ? drawnGroups.findIndex((host) => host.state === 'idle') : -1;

  function moveTarget(id: string, direction: 'up' | 'down'): string[] | null {
    if (onSaveOrder === undefined || !canMove(sort)) {
      return null;
    }
    // The saved order holds every host; the drawn list only the shown ones, in their groups.
    const saved = [...(allHostIds ?? hosts.map((host) => host.id))];
    return movedOrder(saved, drawnGroups, id, direction, connectedFirst);
  }

  function moveHost(id: string, direction: 'up' | 'down'): boolean {
    const next = moveTarget(id, direction);
    if (next === null || onSaveOrder === undefined) {
      return false;
    }
    onSaveOrder(next);
    return true;
  }
  /** The host whose "New session" form is open; one at a time. */
  const [newSessionHostId, setNewSessionHostId] = useState<string | null>(null);
  /** The session whose name is being edited in the list, as "hostId/sessionId". */
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [sessionMenu, setSessionMenu] = useState<{ hostId: string; sessionId: string; x: number; y: number } | null>(null);
  const closeSessionMenu = useCallback(() => setSessionMenu(null), []);
  // Hosts open by default: the sessions are the reason the sidebar exists.
  const [collapsedHosts, setCollapsedHosts] = useState<ReadonlySet<string>>(new Set());
  // Folders open by default too, for the same reason. Keyed by folder row id.
  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlySet<string>>(new Set());
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const selectedRowId = selected === null ? null : sessionRowId(selected.hostId, selected.sessionId);
  const rowElements = useRef(new Map<string, HTMLLIElement>());
  const [menu, setMenu] = useState<{ hostId: string; x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);

  function openMenuAtRow(hostId: string): void {
    const box = rowElements.current.get(hostId)?.getBoundingClientRect();
    setMenu({ hostId, x: (box?.left ?? 0) + 24, y: (box?.top ?? 0) + 24 });
  }

  const rows = useMemo<Row[]>(() => {
    const flattened: Row[] = [];
    for (const host of drawn) {
      const hasChildren = branches(host);
      flattened.push({ id: host.id, kind: 'host', hostId: host.id, hasChildren });
      if (hasChildren && !collapsedHosts.has(host.id)) {
        const groups = groupsOf(host);
        const sections = groups ?? [{ folder: null, label: '', sessions: host.sessions }];
        for (const group of sections) {
          const folderId = groups === null ? null : folderRowId(host.id, group.folder);
          if (folderId !== null) {
            flattened.push({ id: folderId, kind: 'folder', hostId: host.id, parentId: host.id, hasChildren: true });
            if (collapsedFolders.has(folderId)) {
              continue;
            }
          }
          for (const session of group.sessions) {
            flattened.push({
              id: sessionRowId(host.id, session.id),
              kind: 'session',
              hostId: host.id,
              sessionId: session.id,
              parentId: folderId ?? host.id,
              hasChildren: false,
            });
          }
        }
      }
    }
    return flattened;
  }, [drawn, collapsedHosts, collapsedFolders, branches, groupsOf]);

  /*
   * The row that holds the single tab stop. Falls back to the attached session, then to the
   * first row — never to "nothing", or Tab would skip the tree entirely.
   */
  const activeRowId =
    (focusedId !== null && rows.some((row) => row.id === focusedId) ? focusedId : null) ??
    (selectedRowId !== null && rows.some((row) => row.id === selectedRowId) ? selectedRowId : null) ??
    rows[0]?.id ??
    null;

  function focusRow(id: string | undefined): void {
    if (id === undefined) {
      return;
    }
    setFocusedId(id);
    // Programmatic focus works on tabindex="-1", so we can move before React re-renders the
    // roving tabindex — doing it the other way round loses a keypress on fast repeats.
    rowElements.current.get(id)?.focus();
  }

  function setCollapsed(hostId: string, collapsed: boolean): void {
    setCollapsedHosts((previous) => {
      const next = new Set(previous);
      if (collapsed) {
        next.add(hostId);
      } else {
        next.delete(hostId);
      }
      return next;
    });
  }

  /*
   * Rows nest (a session's element sits inside its folder's, inside its host's), and React's
   * focus event bubbles. Without the target check, focusing a session also "focused" every
   * row around it, and the outermost won, so the arrow keys acted on the host.
   */
  function ownFocus(id: string): (event: FocusEvent<HTMLLIElement>) => void {
    return (event) => {
      if (event.target === event.currentTarget) {
        setFocusedId(id);
      }
    };
  }

  function setFolderCollapsed(id: string, collapsed: boolean): void {
    setCollapsedFolders((previous) => {
      const next = new Set(previous);
      if (collapsed) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }

  function activateHost(host: Host, hasChildren: boolean): void {
    if (hasChildren) {
      setCollapsed(host.id, !collapsedHosts.has(host.id));
    } else if (canConnect(host)) {
      /*
       * Return on a host with nothing listed under it connects. Deliberately NOT a toggle: a
       * second Return on a connected host does nothing, so a double-press or a key repeat
       * cannot drop a connection. Disconnecting has its own key (Delete) and its own button.
       */
      onConnectHost(host);
    }
  }

  function activate(row: Row): void {
    const host = hosts.find((candidate) => candidate.id === row.hostId);
    if (row.kind === 'folder') {
      setFolderCollapsed(row.id, !collapsedFolders.has(row.id));
      return;
    }
    if (row.kind === 'host') {
      if (host !== undefined) {
        activateHost(host, row.hasChildren);
      }
      return;
    }
    const session = host?.sessions.find((candidate) => candidate.id === row.sessionId);
    if (host !== undefined && session !== undefined) {
      onSelectSession(session, host);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLUListElement>): void {
    const index = rows.findIndex((row) => row.id === activeRowId);
    const row = rows[index];
    if (row === undefined) {
      return;
    }

    // Alt+Up / Alt+Down on a host moves it (RTM F-12c); focus stays on it as it moves.
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && event.altKey) {
      if (row.kind === 'host') {
        event.preventDefault();
        if (moveHost(row.hostId, event.key === 'ArrowUp' ? 'up' : 'down')) {
          window.requestAnimationFrame(() => rowElements.current.get(row.hostId)?.focus());
        }
      }
      return;
    }

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusRow(rows[index + 1]?.id);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusRow(rows[index - 1]?.id);
        break;
      case 'Home':
        event.preventDefault();
        focusRow(rows[0]?.id);
        break;
      case 'End':
        event.preventDefault();
        focusRow(rows[rows.length - 1]?.id);
        break;
      case 'ArrowRight':
        event.preventDefault();
        if (row.kind === 'host' && row.hasChildren) {
          if (collapsedHosts.has(row.hostId)) {
            setCollapsed(row.hostId, false);
          } else {
            focusRow(rows[index + 1]?.id);
          }
        } else if (row.kind === 'folder') {
          if (collapsedFolders.has(row.id)) {
            setFolderCollapsed(row.id, false);
          } else {
            focusRow(rows[index + 1]?.id);
          }
        }
        break;
      case 'ArrowLeft':
        event.preventDefault();
        if (row.kind === 'session') {
          focusRow(row.parentId ?? row.hostId);
        } else if (row.kind === 'folder') {
          if (collapsedFolders.has(row.id)) {
            focusRow(row.hostId);
          } else {
            setFolderCollapsed(row.id, true);
          }
        } else if (row.hasChildren && !collapsedHosts.has(row.hostId)) {
          setCollapsed(row.hostId, true);
        }
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        activate(row);
        break;
      case 'ContextMenu':
      case 'F10': {
        if (event.key === 'F10' && !event.shiftKey) {
          break;
        }
        if (row.kind === 'host') {
          event.preventDefault();
          openMenuAtRow(row.hostId);
        }
        break;
      }
      case 'Delete':
      case 'Backspace': {
        const host = hosts.find((candidate) => candidate.id === row.hostId);
        // Only ever the SSH connection from this app. Nothing on the server is ended by it.
        if (row.kind === 'host' && host !== undefined && canDisconnect(host)) {
          event.preventDefault();
          onDisconnectHost(host);
        }
        break;
      }
      default:
        break;
    }
  }

  /** One session row; `level` is 2 under a host, 3 under a folder. */
  function renderSession(host: Host, session: TmuxSession, level: number): JSX.Element {
    return (
      <li
        key={session.id}
        role="treeitem"
        aria-level={level}
        aria-selected={sessionRowId(host.id, session.id) === selectedRowId}
        tabIndex={activeRowId === sessionRowId(host.id, session.id) ? 0 : -1}
        ref={(element) => {
          if (element === null) {
            rowElements.current.delete(sessionRowId(host.id, session.id));
          } else {
            rowElements.current.set(sessionRowId(host.id, session.id), element);
          }
        }}
        className="bt-tree__session bt-focus-inset"
        data-selected={sessionRowId(host.id, session.id) === selectedRowId}
        draggable={onSaveFolderLayout !== undefined && host.state === 'connected'}
        onDragStart={(event) => {
          event.stopPropagation();
          dragging.current = { hostId: host.id, sessionId: session.id };
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData(SESSION_DRAG_TYPE, JSON.stringify(dragging.current));
        }}
        onDragEnd={() => {
          dragging.current = null;
          setDropTarget(null);
        }}
        onFocus={ownFocus(sessionRowId(host.id, session.id))}
        onClick={(event) => {
          event.stopPropagation();
          onSelectSession(session, host);
        }}
        onKeyDown={(event) => {
          // F2 renames, as it does for a tab.
          if (event.key === 'F2') {
            event.preventDefault();
            event.stopPropagation();
            setRenamingKey(`${host.id}/${session.id}`);
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setFocusedId(sessionRowId(host.id, session.id));
          setSessionMenu({ hostId: host.id, sessionId: session.id, x: event.clientX, y: event.clientY });
        }}
      >
        <span className="bt-tree__row">
          {renamingKey === `${host.id}/${session.id}` ? (
            <SessionNameEditor
              current={session.name}
              otherNames={host.sessions.filter((other) => other.id !== session.id).map((other) => other.name)}
              onRename={(name) =>
                onRenameSession(host, session, name).then((result) => {
                  // A renamed session stays in the group the user put it in.
                  if (result.ok && folderLayouts?.get(host.id)?.moved[session.name] !== undefined) {
                    saveLayout(host, (layout) => renameInLayout(layout, session.name, name));
                  }
                  return result;
                })
              }
              onDone={() => {
                setRenamingKey(null);
                rowElements.current.get(sessionRowId(host.id, session.id))?.focus();
              }}
            />
          ) : (
            <span
              className="bt-tree__name"
              title={
                listedFolder(session, layoutOf(host)) !== session.folder
                  ? `${session.name}: listed here by you; tmux says it started in ${session.folder ?? 'a folder it did not report'}. Right-click to move it back.`
                  : `${session.name}: right-click or F2 to rename`
              }
            >
              {session.name}
            </span>
          )}
          {session.agentStatus === null ? null : <AgentStatusHint status={session.agentStatus} />}
          {session.attachedClients > 0 ? (
            // Someone is in it right now — this Mac's terminal, or another machine.
            <span className="bt-tree__attached" aria-hidden="true" title="A client is attached to this session">
              attached
            </span>
          ) : null}
          <span className="bt-tree__count" aria-hidden="true" title="windows">
            {session.windowCount}
          </span>
          <span className="bt-sr-only">
            {session.windowCount === 1 ? ', 1 window' : `, ${String(session.windowCount)} windows`}
            {session.attachedClients > 0 ? ', attached elsewhere' : ''}
          </span>
        </span>
      </li>
    );
  }

  return (
    <div
      className="bt-sidebar"
      onPointerEnter={() => setHolding(true)}
      onPointerLeave={() => setHolding(false)}
      onFocus={() => setHolding(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setHolding(false);
        }
      }}
    >
      <div className="bt-sidebar__header">
        <h2 className="bt-sidebar__title" id="bt-hosts-heading">
          Hosts
        </h2>
        {onSetSort !== undefined ? (
          <label className="bt-host-sort" title="How the hosts are listed. Your order is the one Move up and Move down set.">
            <span className="bt-host-sort__label">Sort</span>
            <select
              className="bt-host-sort__select"
              value={sort}
              onChange={(event) => {
                if (isHostSort(event.target.value)) onSetSort(event.target.value);
              }}
            >
              {HOST_SORTS.map((each) => (
                <option key={each} value={each}>
                  {SORT_LABELS[each]}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <button type="button" className="bt-iconbutton bt-add-host" title="Add host" onClick={onAddHost}>
          <span aria-hidden="true">+</span>
          <span className="bt-sr-only">Add host</span>
        </button>
      </div>

      {onShowAttention !== undefined ? (
        <button
          type="button"
          className="bt-attention-entry"
          data-count={String(attentionCount ?? 0)}
          onClick={onShowAttention}
          title="Windows on your connected hosts that may be waiting for you, failed, or just finished"
        >
          <span>{(attentionCount ?? 0) === 0 ? 'Nothing needs you' : 'Needs attention'}</span>
          {(attentionCount ?? 0) > 0 ? <span className="bt-attention-entry__count">{String(attentionCount)}</span> : null}
        </button>
      ) : null}

      {folderNotice !== null ? (
        <p className="bt-tree__reason bt-folder-notice" role="status">
          {folderNotice}
        </p>
      ) : null}
      {onShowTasks !== undefined ? (
        <button
          type="button"
          className="bt-attention-entry bt-tasks-entry"
          onClick={onShowTasks}
          title="Start a coding agent on one of your servers, and see how each one is doing"
        >
          <span>Agent tasks</span>
          {(tasksRunning ?? 0) > 0 ? <span className="bt-tasks-entry__count">{String(tasksRunning)} running</span> : null}
        </button>
      ) : null}

      <ul
        role="tree"
        aria-labelledby="bt-hosts-heading"
        className="bt-tree"
        onKeyDown={handleKeyDown}
      >
        {drawn.map((host, drawnIndex) => {
          const hasChildren = branches(host);
          const expanded = hasChildren && !collapsedHosts.has(host.id);
          return (
            <li
              key={host.id}
              role="treeitem"
              aria-expanded={hasChildren ? expanded : undefined}
              aria-level={1}
              tabIndex={activeRowId === host.id ? 0 : -1}
              ref={(element) => {
                if (element === null) {
                  rowElements.current.delete(host.id);
                } else {
                  rowElements.current.set(host.id, element);
                }
              }}
              className="bt-tree__host bt-focus-inset"
              data-group-start={drawnIndex === firstNotLive && drawnIndex > 0 ? 'not-connected' : undefined}
              data-state={host.state}
              data-alarm={isHostKeyAlarm(host.reason)}
              title={hostTitle(host)}
              onFocus={ownFocus(host.id)}
              onClick={(event) => {
                // Sessions sit inside this element in the ARIA tree, so their clicks arrive
                // here too unless the child stops them.
                event.stopPropagation();
                activateHost(host, hasChildren);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setFocusedId(host.id);
                setMenu({ hostId: host.id, x: event.clientX, y: event.clientY });
              }}
            >
              <span className="bt-tree__row">
                <span className="bt-tree__state" aria-hidden="true">
                  {HOST_STATE_GLYPH[host.state]}
                </span>
                <span className="bt-sr-only">{HOST_STATE_LABEL[host.state]}, </span>
                <span className="bt-tree__name">{host.alias}</span>
                {/* The address is in the row's `title`, not on screen: at 17rem a hostname
                    either truncates every alias or pushes the count off the edge. */}
                {host.state === 'connected' && host.sessionsStatus === 'ready' ? (
                  <>
                    <span className="bt-tree__count" aria-hidden="true">
                      {host.sessions.length}
                    </span>
                    {/* Leading comma: an accessible name concatenates its parts with no
                        separator, so "dev-box" + "2 sessions" would read as "dev-box2". */}
                    <span className="bt-sr-only">
                      {host.sessions.length === 1
                        ? ', 1 session'
                        : `, ${String(host.sessions.length)} sessions`}
                    </span>
                  </>
                ) : (
                  /* Not "0" unless tmux said so: a zero for a host nobody asked is a claim. */
                  <span className="bt-tree__count bt-tree__count--none" aria-hidden="true">
                    {sessionCount(host)}
                  </span>
                )}
                {canConnect(host) ? (
                  // Out of the tab order for the same reason as the disconnect button below:
                  // Return on the row does the same thing from the keyboard.
                  <button
                    type="button"
                    tabIndex={-1}
                    className="bt-tree__action bt-tree__connect"
                    title={`Connect to ${host.alias}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onConnectHost(host);
                    }}
                  >
                    <span aria-hidden="true">▶</span>
                    <span className="bt-sr-only">Connect to {host.alias}</span>
                  </button>
                ) : null}
                {canDisconnect(host) ? (
                  /*
                   * Out of the tab order on purpose: the tree is one tab stop (roving
                   * tabindex), and Delete on the row does the same thing from the keyboard.
                   */
                  <button
                    type="button"
                    tabIndex={-1}
                    className="bt-tree__action bt-tree__disconnect"
                    title={`Disconnect from ${host.alias}. Nothing running on the host is affected.`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onDisconnectHost(host);
                    }}
                  >
                    <span aria-hidden="true">⏏</span>
                    <span className="bt-sr-only">Disconnect from {host.alias}</span>
                  </button>
                ) : null}
              </span>
              {host.state === 'connecting' ? (
                // In words, not only a glyph: a hollow circle reads as "nothing happened".
                <span className="bt-tree__reason bt-tree__reason--progress" aria-hidden="true">
                  connecting…
                </span>
              ) : null}
              {describeReason(host) !== null ? (
                /* On screen, not only in the tooltip: "failed" with no reason is a dead end. */
                <span className="bt-tree__reason">
                  <span className="bt-sr-only">, </span>
                  {describeReason(host)}
                </span>
              ) : null}
              {host.reason === 'host-key-unknown' && host.state === 'failed' ? (
                // The way on from "not seen before": main looks the key up and asks, in its own dialog.
                <span className="bt-tree__trust">
                  <button type="button" className="bt-button bt-trust-host" onClick={() => onTrustHost(host)}>
                    Check identity and trust…
                  </button>
                  {trustNotes.get(host.id) !== undefined ? (
                    <span className="bt-tree__reason" role="status">
                      {trustNotes.get(host.id)}
                    </span>
                  ) : null}
                </span>
              ) : null}
              {host.reason === 'default-key-not-in-agent' && host.state === 'failed' && onUseDefaultKey !== undefined ? (
                // RTM F-06a: the way on, where the failure is. Main says which key, in its own dialog.
                <span className="bt-tree__trust">
                  <button
                    type="button"
                    className="bt-button bt-use-default-key"
                    onClick={(event) => {
                      event.stopPropagation();
                      onUseDefaultKey(host);
                    }}
                  >
                    Use my default key…
                  </button>
                  {trustNotes.get(host.id) !== undefined ? (
                    <span className="bt-tree__reason" role="status">
                      {trustNotes.get(host.id)}
                    </span>
                  ) : null}
                </span>
              ) : null}
              {onAllowCloud !== undefined && canAllowCloud(host) && mayBeStopped(host) ? (
                // Owner 2026-12-26: the offer where the failure is, not only in Settings.
                <span className="bt-tree__cloud">
                  <span className="bt-tree__reason">If this server is stopped, belayterm can start it.</span>
                  <button
                    type="button"
                    className="bt-button bt-allow-cloud"
                    onClick={(event) => {
                      event.stopPropagation();
                      onAllowCloud(host);
                    }}
                  >
                    Allow Start/Stop
                  </button>
                </span>
              ) : null}
              {host.cloud?.enabled === true && cloud !== undefined ? (
                // RTM F-65. Said only while it is news: a connected host's server is plainly running.
                <span className="bt-tree__cloud">
                  {host.state !== 'connected' && cloudStateText(cloud.views.get(host.id)) !== null ? (
                    <span className="bt-tree__reason" role="status">
                      {cloudStateText(cloud.views.get(host.id))}
                    </span>
                  ) : null}
                  {canStartServer(cloud, host) ? (
                    <button
                      type="button"
                      className="bt-button bt-start-server"
                      onClick={(event) => {
                        event.stopPropagation();
                        cloud.start(host);
                      }}
                    >
                      Start server
                    </button>
                  ) : null}
                  {cloud.views.get(host.id)?.problem != null && cloud.views.get(host.id)?.problem !== 'cancelled' ? (
                    <span className="bt-tree__reason">
                      {CLOUD_PROBLEM_TEXT[cloud.views.get(host.id)?.problem ?? 'failed']}
                    </span>
                  ) : null}
                </span>
              ) : null}
              {host.skippedMatch ? (
                <span className="bt-sr-only">
                  , a Match exec block in your config was not evaluated for this host
                </span>
              ) : null}

              {hasChildren && expanded ? (
                <ul role="group" className="bt-tree__group">
                  {(() => {
                    const groups = groupsOf(host);
                    if (groups === null) {
                      return host.sessions.map((session) => renderSession(host, session, 2));
                    }
                    return groups.map((group) => {
                      const id = folderRowId(host.id, group.folder);
                      const open = !collapsedFolders.has(id);
                      return (
                        <li
                          key={id}
                          role="treeitem"
                          aria-level={2}
                          aria-expanded={open}
                          tabIndex={activeRowId === id ? 0 : -1}
                          ref={(element) => {
                            if (element === null) {
                              rowElements.current.delete(id);
                            } else {
                              rowElements.current.set(id, element);
                            }
                          }}
                          className="bt-tree__folder bt-focus-inset"
                          title={
                            group.folder === null
                              ? 'Sessions whose folder tmux did not report'
                              : group.own && group.sessions.length === 0
                                ? `${group.folder}: a group you made. Drag a session here, or right-click to remove it.`
                                : group.folder
                          }
                          data-drop-target={dropTarget === id}
                          data-own={group.own}
                          onFocus={ownFocus(id)}
                          onDragOver={(event) => {
                            const from = dragging.current;
                            if (group.folder === null || from === null || from.hostId !== host.id) return;
                            event.preventDefault();
                            event.stopPropagation();
                            event.dataTransfer.dropEffect = 'move';
                            setDropTarget(id);
                          }}
                          onDragLeave={(event) => {
                            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                              setDropTarget((current) => (current === id ? null : current));
                            }
                          }}
                          onDrop={(event) => {
                            const from = dragging.current;
                            dragging.current = null;
                            setDropTarget(null);
                            if (group.folder === null || from === null || from.hostId !== host.id) return;
                            event.preventDefault();
                            event.stopPropagation();
                            const session = host.sessions.find((candidate) => candidate.id === from.sessionId);
                            const folder = group.folder;
                            if (session !== undefined) {
                              saveLayout(host, (layout) => moveSession(layout, session, folder));
                            }
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            setFocusedId(id);
                            if (group.folder !== null && onSaveFolderLayout !== undefined) {
                              setFolderMenu({ hostId: host.id, folder: group.folder, x: event.clientX, y: event.clientY });
                            }
                          }}
                          onClick={(event) => {
                            event.stopPropagation();
                            setFocusedId(id);
                            setFolderCollapsed(id, open);
                          }}
                        >
                          <span className="bt-tree__row">
                            <span className="bt-tree__twisty" aria-hidden="true">
                              {open ? '▾' : '▸'}
                            </span>
                            <span className="bt-tree__name">{group.label}</span>
                            <span className="bt-tree__count" aria-hidden="true">
                              {group.sessions.length}
                            </span>
                            {group.folder !== null && host.state === 'connected' ? (
                              /* Owner 2026-12-26: a new session in THIS folder, at once, as the
                                 host's "+ New session" does in the home folder. */
                              <button
                                type="button"
                                tabIndex={-1}
                                className="bt-tree__folder-new"
                                title={`Start a new tmux session in ${group.folder} and open it`}
                                aria-label={`New session in ${group.label}`}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onQuickSession(host, group.folder ?? undefined);
                                }}
                              >
                                +
                              </button>
                            ) : null}
                            <span className="bt-sr-only">
                              {group.folder === null ? '' : `, folder ${group.folder}`}
                              {group.sessions.length === 1 ? ', 1 session' : `, ${String(group.sessions.length)} sessions`}
                            </span>
                          </span>
                          {open ? (
                            <ul role="group" className="bt-tree__group">
                              {group.sessions.map((session) => renderSession(host, session, 3))}
                            </ul>
                          ) : null}
                        </li>
                      );
                    });
                  })()}
                </ul>
              ) : null}

              {sessionProblem(host) !== null ? (
                <span className="bt-tree__reason">
                  <span className="bt-sr-only">, </span>
                  {sessionProblem(host)}
                </span>
              ) : null}
              {host.state === 'connected' && host.sessionsStatus === 'ready' && host.sessions.length === 0 ? (
                <span className="bt-tree__reason bt-tree__reason--quiet">no tmux sessions yet</span>
              ) : null}
              {host.state === 'connected' ? (
                newSessionHostId === host.id ? (
                  <NewSessionForm
                    hostId={host.id}
                    hostAlias={host.alias}
                    existingNames={host.sessions.map((session) => session.name)}
                    folders={knownFolders(host)}
                    onCreate={(name, folder) => onCreateSession(host, name, folder)}
                    onDone={() => {
                      setNewSessionHostId(null);
                      focusRow(host.id);
                    }}
                  />
                ) : (
                  /* Out of the tab order like the row's other buttons: from the keyboard it is
                     "New session" in the host's menu (Shift+F10). Starts one at once: a name
                     can be given afterwards, from the header or the session's own menu. */
                  <button
                    type="button"
                    tabIndex={-1}
                    className="bt-tree__newsession"
                    title="Start a new tmux session on this host and open it. Rename it any time."
                    onClick={(event) => {
                      event.stopPropagation();
                      onQuickSession(host);
                    }}
                  >
                    <span aria-hidden="true">+</span> New session
                  </button>
                )
              ) : null}
            </li>
          );
        })}
        {emptyNote !== null && hosts.length === 0 ? (
          <li role="none" className="bt-tree__empty">
            <p role="status">{emptyNote}</p>
            {canAdd ? (
              <button type="button" className="bt-button bt-button--primary bt-add-first-host" onClick={onAddHost}>
                Add your first host
              </button>
            ) : null}
          </li>
        ) : null}
      </ul>

      <div className="bt-sidebar__footer">
        <p className="bt-legend">
          {(['connected', 'connecting', 'idle', 'failed', 'offline'] as const).map((state) => (
            <span key={state} className="bt-legend__item" data-state={state}>
              <span aria-hidden="true" className="bt-legend__glyph">
                {HOST_STATE_GLYPH[state]}
              </span>{' '}
              {HOST_STATE_LABEL[state]}
            </span>
          ))}
        </p>
        <p className="bt-legend__note">
          Click a host or press ▶ to connect through your SSH agent; right-click for more.
          Disconnecting leaves everything on the host running.
        </p>
        {systemMeter ? <SystemMeter /> : null}
        <div className="bt-sidebar__links">
          {onToggleTerminalPanel !== undefined ? (
            <button
              type="button"
              className="bt-textbutton bt-terminal-panel-button"
              aria-pressed={terminalPanelOpen}
              title="Show or hide terminals on this computer, under the session (Ctrl+`)"
              onClick={onToggleTerminalPanel}
            >
              Terminal
            </button>
          ) : null}
          <button type="button" className="bt-textbutton bt-settings-button" onClick={onShowSettings}>
            <span aria-hidden="true">⚙</span> Settings
          </button>
          {onShowGuide !== undefined ? (
            <button type="button" className="bt-textbutton bt-guide-button" onClick={onShowGuide}>
              Guide
            </button>
          ) : null}
          <button type="button" className="bt-textbutton" onClick={onShowAbout}>
            About belayterm
          </button>
        </div>
      </div>
      {(() => {
        const host = menu === null ? undefined : hosts.find((candidate) => candidate.id === menu.hostId);
        if (menu === null || host === undefined) {
          return null;
        }
        return (
          <HostContextMenu
            title={`Actions for ${host.alias}`}
            x={menu.x}
            y={menu.y}
            onClose={closeMenu}
            items={[
              { label: 'Connect', enabled: canConnect(host), onSelect: () => onConnectHost(host) },
              {
                label: 'New session',
                enabled: host.state === 'connected',
                onSelect: () => onQuickSession(host),
              },
              {
                label: 'New session with a name…',
                enabled: host.state === 'connected',
                onSelect: () => setNewSessionHostId(host.id),
              },
              {
                label: 'Refresh sessions',
                enabled: host.state === 'connected',
                onSelect: () => onRefreshSessions(host),
              },
              ...(onSaveFolderLayout !== undefined
                ? [
                    {
                      label: 'New folder group…',
                      enabled: host.state === 'connected',
                      onSelect: () => setFolderDialog({ kind: 'new', hostId: host.id }),
                    },
                  ]
                : []),
              { label: 'Disconnect', enabled: canDisconnect(host), onSelect: () => onDisconnectHost(host) },
              ...(onSaveOrder !== undefined
                ? [
                    { label: 'Move up', enabled: moveTarget(host.id, 'up') !== null, onSelect: () => void moveHost(host.id, 'up') },
                    {
                      label: 'Move down',
                      enabled: moveTarget(host.id, 'down') !== null,
                      onSelect: () => void moveHost(host.id, 'down'),
                    },
                  ]
                : []),
              ...(host.cloud?.enabled === true && cloud !== undefined
                ? [
                    { label: 'Start server', enabled: canStartServer(cloud, host), onSelect: () => cloud.start(host) },
                    { label: 'Stop server…', enabled: canStopServer(cloud, host), onSelect: () => cloud.stop(host) },
                    {
                      label: 'Check server status',
                      enabled: cloud.views.get(host.id)?.busy == null,
                      onSelect: () => cloud.check(host),
                    },
                  ]
                : []),
              ...(onAllowCloud !== undefined && canAllowCloud(host)
                ? [{ label: 'Allow Start/Stop for this server', enabled: true, onSelect: () => onAllowCloud(host) }]
                : []),
            ]}
          />
        );
      })()}
      {(() => {
        const host = sessionMenu === null ? undefined : hosts.find((candidate) => candidate.id === sessionMenu.hostId);
        const session = host?.sessions.find((candidate) => candidate.id === sessionMenu?.sessionId);
        if (sessionMenu === null || host === undefined || session === undefined) {
          return null;
        }
        return (
          <HostContextMenu
            title={`Actions for session ${session.name}`}
            x={sessionMenu.x}
            y={sessionMenu.y}
            onClose={closeSessionMenu}
            items={[
              { label: 'Open', enabled: true, onSelect: () => onSelectSession(session, host) },
              { label: 'Rename…', enabled: true, onSelect: () => setRenamingKey(`${host.id}/${session.id}`) },
              ...(onSaveFolderLayout !== undefined
                ? [
                    {
                      label: 'Move to folder group…',
                      enabled: host.state === 'connected',
                      onSelect: () => setFolderDialog({ kind: 'move', hostId: host.id, sessionId: session.id }),
                    },
                  ]
                : []),
            ]}
          />
        );
      })()}
      {(() => {
        const host = folderMenu === null ? undefined : hosts.find((candidate) => candidate.id === folderMenu.hostId);
        if (folderMenu === null || host === undefined) {
          return null;
        }
        const group = groupsOf(host)?.find((candidate) => candidate.folder === folderMenu.folder);
        if (group === undefined) {
          return null;
        }
        return (
          <HostContextMenu
            title={`Actions for folder group ${group.label}`}
            x={folderMenu.x}
            y={folderMenu.y}
            onClose={closeFolderMenu}
            items={[
              {
                label: 'New session here',
                enabled: host.state === 'connected',
                onSelect: () => onQuickSession(host, folderMenu.folder),
              },
              {
                // Only an empty group the user made: one tmux reported goes when its sessions do.
                label: 'Remove folder group',
                enabled: group.own && group.sessions.length === 0,
                onSelect: () => saveLayout(host, (layout) => removeFolder(layout, folderMenu.folder)),
              },
            ]}
          />
        );
      })()}
      {(() => {
        const host = folderDialog === null ? undefined : hosts.find((candidate) => candidate.id === folderDialog.hostId);
        if (folderDialog === null || host === undefined) {
          return null;
        }
        const close = (): void => {
          setFolderDialog(null);
        };
        if (folderDialog.kind === 'new') {
          return (
            <FolderDialog
              mode="new"
              hostAlias={host.alias}
              onCancel={close}
              onAdd={(folder) => {
                saveLayout(host, (layout) => addFolder(layout, folder));
                setCollapsed(host.id, false);
                close();
              }}
            />
          );
        }
        const session = host.sessions.find((candidate) => candidate.id === folderDialog.sessionId);
        if (session === undefined) {
          return null;
        }
        const folders = (groupsOf(host) ?? []).flatMap((group) => (group.folder === null ? [] : [group.folder]));
        return (
          <FolderDialog
            mode="move"
            hostAlias={host.alias}
            sessionName={session.name}
            startedIn={session.folder}
            current={listedFolder(session, layoutOf(host))}
            folders={folders}
            onCancel={close}
            onMove={(folder) => {
              saveLayout(host, (layout) => moveSession(layout, session, folder));
              close();
            }}
          />
        );
      })()}
    </div>
  );
}
