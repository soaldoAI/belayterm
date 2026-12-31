/**
 * The shell from DESIGN §4.1: sidebar, tab strip, terminal area.
 *
 * The hosts in the sidebar are real: they come from the user's `~/.ssh/config` by way of the
 * main process, and so does each one's connection state (DESIGN §8, phase 2). This file never
 * decides that a host is connected — it shows what main reports.
 *
 * Sessions are real too (phase 3): listed when a host connects, and startable with
 * "New session". Picking one ATTACHES it (phase 4): main runs a tmux control-mode client over
 * the host's connection and reports the session's windows, which become the tabs, and each
 * window's bytes, which go to that tab's terminal. Detaching and killing are not the same
 * operation and do not share a code path: detach only ever stops listening (or hides a tab),
 * and only the two kill paths send anything that ends work on a server — each only after the
 * close dialog, where Detach is the default.
 *
 * This file also owns the renderer's end of `menu:closeRequest` (src/shared/ipc.ts,
 * MAIN_EVENTS). Main asks before closing the window and BLOCKS until the answer comes back,
 * so the one invariant that matters here is: every exit from the close dialog answers exactly
 * once. An unanswered request is a window the user cannot close.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, JSX } from 'react';
import type { Appearance, AttachedWindow, AttachEndReason, AttachEvent, JournalState, NewHost, SessionListResult, TaskList, TaskRecord, UpdateState } from '../shared/ipc';
import {
  attachCalls,
  openLink,
  pasteImage,
  windowFolder,
  dropImage,
  connectHost,
  disconnectHost,
  getAppearance,
  canAddHosts,
  getSystemMeter,
  getUpdates,
  setSystemMeter,
  lookUpHostKey,
  askToUseDefaultKey,
  openAttachment,
  openUpdate,
  checkUpdates,
  resolveCloseRequest,
  setSessionMenu,
  setAppearance,
  setUpdateCheck,
  subscribeToAttachEvents,
  trustHostKey,
  getEditableHost,
  adoptHost,
  getAi,
  answerApproval, canSendSecrets, dropSecret, forgetTask, getTasks, prepareSecret, prepareTask, sendSecret, startTask, takeSecret,
  readApproval,
} from './api/bridge';
import { useAppInfo } from './api/useAppInfo';
import { useHosts, type HostListStatus } from './api/useHosts';
import { useCloud } from './api/useCloud';
import { useFolderLayouts } from './api/useFolderLayouts';
import { useMenuCommands } from './api/useMenuCommands';
import { AboutDialog } from './components/AboutDialog';
import { AddHostDialog } from './components/AddHostDialog';
import { GuideDialog } from './components/GuideDialog';
import { SHORTCUTS_SECTION } from './guide/guide-content';
import { nextSessionName } from './components/SessionNameEditor';
import { CloseSessionDialog } from './components/CloseSessionDialog';
import { HostKeyAlertDialog } from './components/HostKeyAlertDialog';
import { SessionHeader } from './components/SessionHeader';
import { AwayDialog } from './components/AwayDialog';
import { AttentionPanel } from './components/AttentionPanel';
import type { ApprovalCalls } from './components/ApprovalCard';
import { StartAgent, type TaskCalls } from './components/AgentTasksPanel';
import { SendSecretDialog, type SecretCalls } from './components/SendSecretDialog';
import {
  buildBoard,
  loadBoardLayout,
  loadMarks,
  loadTodos,
  nextMarks,
  saveBoardLayout,
  saveMarks,
  saveTodos,
  setDone,
  type AgentCard,
  type BoardLayout,
  type Marks,
  type Todo,
} from './board';

/** One object for the app's life, so a card does not read its window again on every render. */
const APPROVAL_CALLS: ApprovalCalls = { read: readApproval, answer: answerApproval };
const SECRET_CALLS: SecretCalls = { take: takeSecret, prepare: prepareSecret, send: sendSecret, drop: dropSecret };
/** What an agent's screen needs to be usable; under the dashboard the terminal shows a part of it. */
const LEAST_ROWS = 24;
const TASK_CALLS: TaskCalls = { prepare: prepareTask, start: startTask };
import { attentionItems, dismiss as dismissAttention, emptyAttention, nextAttention, opened as openedAttention, runningCount, type AttentionItem, type Watched } from './attention';
import { Dashboard } from './components/Dashboard';
import { LOW_DEFAULT_PX, loadLowHeight, saveLowHeight, SplitBar } from './components/SplitBar';
import { HostChoiceDialog } from './components/HostChoiceDialog';
import { SettingsDialog, type AppearanceState } from './components/SettingsDialog';
import { Sidebar } from './components/Sidebar';
import { TabStrip } from './components/TabStrip';
import { TerminalPane } from './components/TerminalPane';
import { UpdateNotice } from './components/UpdateNotice';
import { isHostKeyAlarm } from './hostStatus';
import { TerminalFeed } from './terminal/feed';
import { documentTokenReader, terminalTheme } from './terminal/theme';
import type { CloseChoice, CloseResolution, CloseTarget, Host, TmuxSession, TmuxWindow } from './types';
import { loadSidebarWidth, saveSidebarWidth, SidebarResizer } from './components/SidebarResizer';
import { LocalPanel, loadPanelHeight, loadPanelOpen, savePanelHeight, savePanelOpen } from './components/LocalPanel';
import { useLocalTerminals } from './api/useLocalTerminals';
import './App.css';
import { loadPasteCheck, savePasteCheck, type PasteCheck } from './paste-check';

/** The skip link's target, and the tab strip's `aria-controls`. */
const TERMINAL_PANEL_ID = 'bt-terminal';

/**
 * Dialogs are addressed by id rather than by object reference: `hosts` is replaced on every
 * edit, and a dialog holding a stale `TmuxWindow` would describe a window that no longer
 * exists while asking whether to kill it.
 */
type DialogState =
  | null
  | { kind: 'about' }
  | { kind: 'settings' }
  | { kind: 'add-host' }
  /** Needs attention (owner 2026-12-27): the sidebar entry, View → Needs Attention, or a notification. */
  | { kind: 'attention' }
  /** Start an agent (RTM F-70); `todo` when it is one from To do. */
  /** `folder`: where the open tab was when the box was asked for; null when no session is open. */
  | { kind: 'tasks'; folder: string | null; todo: Todo | null }
  /** Send a secret (RTM F-92); `takeNow` when it opened from the warning on a paste. */
  | { kind: 'secret'; takeNow: boolean; folder: string | null }
  /** RTM F-57: Help → belayterm Guide, at a section when Help → Keyboard Shortcuts opened it. */
  | { kind: 'guide'; section?: string }
  /** RTM F-12b: from Settings; back to Settings when done. */
  | { kind: 'edit-host'; id: string; host: NewHost }
  | {
      kind: 'close';
      hostId: string;
      sessionId: string;
      /** null closes the whole session. */
      windowId: string | null;
      initialChoice: CloseChoice;
      /**
       * True when a `menu:closeRequest` is waiting on this dialog's answer. Carried on the
       * dialog rather than in a separate flag so the two cannot drift: if this dialog is on
       * screen, this field says whether anything is owed.
       */
      answersCloseRequest: boolean;
    };

interface AttachmentState {
  hostId: string;
  sessionId: string;
  /** As it was when picked: the host's list is gone while it is disconnected, the name is not. */
  sessionName: string;
  attachId: string | null;
  /** The session journal as tmux last reported it; null until it has (phase 7c). */
  journal: JournalState | null;
  /** A bigger window shows this session too, so tmux may size it for that one (RTM F-29). */
  biggerElsewhere: boolean;
  windows: AttachedWindow[];
  ended: AttachProblem | null;
}

/** What to say where the host list would be, when there is no list. Null once there is one. */
/** Every host is hidden by the user's choice: say where to change it, not "no hosts". */
const ALL_HIDDEN_NOTE = 'Every host in ~/.ssh/config is hidden. Choose which to show in Settings → Connections.';

function emptyNote(listStatus: HostListStatus): string | null {
  switch (listStatus.status) {
    case 'loading':
      return 'Reading ~/.ssh/config…';
    case 'unavailable':
      return 'No hosts: this window is running outside Electron, so there is no main process to read ~/.ssh/config.';
    case 'error':
      return 'The host list could not be read.';
    case 'ready':
      if (listStatus.configProblem === 'unsafe-permissions') {
        return '~/.ssh/config is writable by other users, so it was not used — ssh refuses it for the same reason. Fix it with: chmod go-w ~/.ssh/config';
      }
      if (listStatus.configProblem === 'unreadable') {
        return '~/.ssh/config exists but could not be read.';
      }
      return 'No hosts yet. Add one here, or add a Host block to ~/.ssh/config and it appears too.';
  }
}

/** Main is retrying the host by itself (phase 7f): between tries, or during one. */
function isReconnecting(host: { state: string; reason: string | null }): boolean {
  return (host.state === 'offline' && host.reason === 'reconnecting') || host.state === 'connecting';
}

/**
 * Why the terminal area is empty, or what it is waiting for. Every ending says what became of
 * the work on the server, because "is my build still running?" is the question.
 */
type AttachProblem = AttachEndReason | 'not-connected' | 'too-many' | 'unavailable';

function endedMessage(problem: AttachProblem, sessionName: string, hostAlias: string, reopening: boolean): string {
  switch (problem) {
    case 'detached':
      return `Detached from ${sessionName}. It is still running on ${hostAlias}; pick it in the sidebar to open it again.`;
    case 'killed':
      return `${sessionName} was ended on ${hostAlias}.`;
    case 'session-ended':
      return `${sessionName} has ended on ${hostAlias}: it was killed elsewhere, or its last window closed.`;
    case 'session-not-found':
      return `${sessionName} is no longer on ${hostAlias}. Refresh the host's sessions to see what is there now.`;
    case 'tmux-not-installed':
      return `tmux was not found on ${hostAlias}.`;
    case 'connection-lost':
      return reopening
        ? `The connection to ${hostAlias} dropped. ${sessionName} is most likely still running there; belayterm is reconnecting and will open it here again.`
        : `The connection to ${hostAlias} dropped. ${sessionName} is most likely still running there; reconnect and pick it again.`;
    case 'not-connected':
      return `${hostAlias} is not connected. Connect it (▶ in the sidebar), then pick the session again.`;
    case 'too-many':
      return 'Too many sessions are open in belayterm at once. Detach one first.';
    case 'protocol-error':
      return `tmux on ${hostAlias} said something belayterm could not follow, so it stopped listening. ${sessionName} is still running there.`;
    case 'unavailable':
      return 'Opening sessions needs the belayterm app; this window is running without it.';
  }
}

const NOTHING_OPEN =
  'No session open. Connect to a host (▶ in the sidebar) to see its tmux sessions, then pick one to open it here — or start one with + New session.';

/**
 * A session by host AND id. tmux ids (`$3`) are unique only within one tmux server: two
 * config entries for the same machine (on the LAN and over a VPN) list the same ids, and
 * looking by id alone found the session under the wrong one — the header then said "No
 * session attached" over a session that was open.
 */
function findSession(
  hosts: readonly Host[],
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
): { host: Host; session: TmuxSession } | null {
  const host = hosts.find((candidate) => candidate.id === hostId);
  const session = host?.sessions.find((candidate) => candidate.id === sessionId);
  return host === undefined || session === undefined ? null : { host, session };
}

/** Which notice "Later" hid: a new version, or a download that moved on, shows it again. */
function noticeKey(updates: UpdateState): string {
  const phase = updates.download.phase === 'downloading' ? 'downloading' : updates.download.phase;
  return `${updates.available ?? ''} ${phase}`;
}

export function App(): JSX.Element {
  /**
   * The host whose changed or revoked key the user has not yet acknowledged. Separate from
   * `dialog` on purpose: that slot may be holding a close request that main is blocked on,
   * and an alert that replaced it would leave the window unable to close.
   */
  const [hostKeyAlertId, setHostKeyAlertId] = useState<string | null>(null);
  const { hosts, listStatus, refreshSessions, listSessionsNow, createSession, renameSession, reload, chooseHosts, chooseCloud, sort, chooseOrder, chooseSort } = useHosts((event) => {
    if (isHostKeyAlarm(event.reason)) {
      setHostKeyAlertId(event.id);
    }
    if (event.id !== attachmentRef.current?.hostId) {
      return;
    }
    if (isReconnecting(event)) {
      setReopen((current) => (current === 'after-drop' ? 'when-back' : current));
    } else if (event.state !== 'connected') {
      // Disconnected by the user, or main gave up or was refused: not reopened behind their back.
      setReopen('off');
    }
  });
  /** The hosts the user chose to show (RTM F-12); Settings still lists them all. */
  const shownHosts = useMemo(() => hosts.filter((host) => host.shown), [hosts]);
  const allHostIds = useMemo(() => hosts.map((host) => host.id), [hosts]);
  // RTM F-27c, F-27d: the user's own folder groups, on this computer only.
  const folderLayouts = useFolderLayouts();
  // RTM F-65: switched-on cloud servers, shown or not, so Settings and the sidebar agree.
  const cloud = useCloud(hosts);
  /**
   * Phase 7f: the open session was lost with its connection, and is to be opened again once
   * the host is back. 'after-drop' until the host is seen to be away (its state can arrive
   * after the session's end, and until then it still reads connected), then 'when-back'.
   * Once per drop: a reopen that fails stays failed and says why.
   */
  const [reopen, setReopen] = useState<'off' | 'after-drop' | 'when-back'>('off');
  /**
   * The session open in this window, from the moment it was picked. `attachId` is null while
   * main is still attaching; `ended` is set once it is over, and says why.
   */
  const [attachment, setAttachment] = useState<AttachmentState | null>(null);
  /** The session last detached here, for Session → Attach. Cleared when it is opened again. */
  const [lastDetached, setLastDetached] = useState<{ hostId: string; sessionId: string } | null>(null);
  /** Goes up each time Session → Rename Session… is chosen; the header opens its editor. */
  const [renameRequest, setRenameRequest] = useState(0);
  /** While you were away is open for this session (RTM F-48). */
  const [away, setAway] = useState<{ hostId: string; sessionId: string; sessionName: string } | null>(null);
  const [attention, setAttention] = useState(emptyAttention);
  /** The window on screen, for the attention effect, which runs on listings and not on tab changes. */
  const watchedRef = useRef<Watched | null>(null);
  /** Whether Settings → AI has someone to ask: Summarise is offered only then. */
  const [aiReady, setAiReady] = useState(false);
  /** The same, for the event handler, which must not see a stale render's value. */
  const attachmentRef = useRef<AttachmentState | null>(null);
  attachmentRef.current = attachment;
  /** Bytes for each tab's terminal. Not state: see terminal/feed.ts. */
  const feed = useMemo(() => new TerminalFeed(), []);
  /** Events for an attachment whose id `open` has not handed back yet. */
  const earlyEvents = useRef<AttachEvent[]>([]);
  /** Counts picks, so a slow `open` for a session the user has since left is detached, not shown. */
  const openRequest = useRef(0);
  /**
   * Windows detached in this client. The window is still alive on the server — this is
   * exactly the distinction the close dialog is about, so the two paths must not share a
   * code path: detaching adds an id here, killing asks tmux to end the window.
   */
  const [detachedWindowIds, setDetachedWindowIds] = useState<ReadonlySet<string>>(new Set());
  /**
   * The tab just clicked, shown until tmux confirms the switch. tmux's current window is
   * otherwise what the active tab is: it is shared by every client on the session.
   */
  const [preferredWindowId, setPreferredWindowId] = useState<string | null>(null);
  /** Re-read when the appearance changes, so the terminal flips with the chrome. */
  const [themeReads, setThemeReads] = useState(0);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [taskList, setTaskList] = useState<TaskList>({ tasks: [], last: null });
  useEffect(() => {
    void getTasks().then(setTaskList);
  }, []);
  /** Set by "Don't ask again when detaching". Kill always asks, whatever this says. */
  const [askBeforeDetach, setAskBeforeDetach] = useState(true);
  /** View → Toggle Sidebar. Only ever changed by that command; nothing collapses on its own. */
  const [sidebarVisible, setSidebarVisible] = useState(true);
  /** RTM F-12c: the Hosts column's width as the user dragged it; null is the usual width. */
  const [sidebarWidth, setSidebarWidth] = useState<number | null>(loadSidebarWidth);
  // The terminal panel (owner 2026-12-26): hidden means the session has the whole height.
  const local = useLocalTerminals();
  const [panelOpen, setPanelOpen] = useState<boolean>(loadPanelOpen);
  const [panelHeight, setPanelHeight] = useState<number | null>(loadPanelHeight);
  /*
   * Owner 2026-12-27, "the terminal panel follows the host": the panel shows the terminals of
   * the host whose session is open, beside this computer's. Moving between hosts only changes
   * which are shown; it never opens a connection or a shell.
   */
  const panelHostId = attachment?.hostId ?? null;
  const panelHost = hosts.find((host) => host.id === panelHostId);
  /** Where a new terminal opens by default: the host, if it is connected, else this computer. */
  const panelPlace = useMemo(
    () => (panelHost !== undefined && panelHost.state === 'connected' ? { hostId: panelHost.id, name: panelHost.alias } : null),
    [panelHost],
  );
  const { follow } = local;
  useEffect(() => {
    follow(panelHostId);
  }, [follow, panelHostId]);
  const togglePanel = useCallback((): void => {
    setPanelOpen((open) => {
      savePanelOpen(!open);
      if (open) {
        // Focus would otherwise be left in a terminal that is about to be hidden.
        terminalRef.current?.focus();
      }
      return !open;
    });
  }, []);
  /*
   * Shown with nothing of its place in it: start a terminal there, as Cursor does: on the host
   * being looked at when it is connected, else on this computer. Only when the panel is SHOWN
   * (Ctrl+`, the menu, the Terminal button, or at start), never because the user moved to
   * another host, and not again after its last terminal closes while it stays shown.
   */
  const placeRef = useRef(panelPlace);
  placeRef.current = panelPlace;
  const localRef = useRef(local);
  localRef.current = local;
  useEffect(() => {
    if (!panelOpen) return;
    const place = placeRef.current;
    const tabs = localRef.current.tabs;
    const empty = place === null ? tabs.length === 0 : !tabs.some((tab) => tab.hostId === place.hostId);
    if (empty) {
      void localRef.current.open(place);
    }
  }, [panelOpen]);
  const [pasteCheck, setPasteCheck] = useState<PasteCheck>(loadPasteCheck);
  /** Whether to show the CPU and memory meter (RTM F-27g); null until main has said. */
  const [systemMeter, setSystemMeterShown] = useState<boolean | null>(null);
  useEffect(() => {
    let current = true;
    void getSystemMeter().then((shown) => {
      if (current) setSystemMeterShown(shown);
    });
    return () => {
      current = false;
    };
  }, []);
  const resizeSidebar = useCallback((px: number | null): void => {
    setSidebarWidth(px);
    saveSidebarWidth(px);
  }, []);

  /**
   * Guards the "answer exactly once" invariant. A ref, not state: the answer must go out on
   * the same tick as the user's click, and it must be impossible for two renders to each
   * think they still owe one.
   */
  const closeRequestOutstanding = useRef(false);
  /** Focus has to land somewhere when the sidebar it was in disappears. */
  const terminalRef = useRef<HTMLElement | null>(null);

  const appInfo = useAppInfo();

  /**
   * What main has in force. Read when Settings opens and again whenever main says it changed
   * (View → Appearance), so the page's switch and the menu cannot disagree.
   */
  const [appearance, setAppearanceState] = useState<AppearanceState>({ status: 'loading' });
  const [appearanceReads, setAppearanceReads] = useState(0);
  const settingsOpen = dialog?.kind === 'settings';
  useEffect(() => {
    if (!settingsOpen) {
      return;
    }
    let current = true;
    const pending = getAppearance();
    if (pending === undefined) {
      setAppearanceState({ status: 'unavailable' });
      return;
    }
    pending.then(
      (value) => {
        if (current) {
          setAppearanceState({ status: 'ready', appearance: value });
        }
      },
      () => {
        if (current) {
          setAppearanceState({ status: 'unavailable' });
        }
      },
    );
    return () => {
      current = false;
    };
  }, [settingsOpen, appearanceReads]);

  // The update notice: asked of main at start, and again whenever main says it changed.
  const [updates, setUpdates] = useState<UpdateState | null>(null);
  const [updateReads, setUpdateReads] = useState(0);
  /**
   * What the user said "Later" to: a version and how far its download had got. Hidden until
   * a newer version, the download moving on (saved, or failed), or the next start.
   */
  const [updateDismissed, setUpdateDismissed] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    getUpdates()?.then(
      (value) => {
        if (current) {
          setUpdates(value);
        }
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [updateReads]);

  // "Check identity and trust…": main contacts the server for its key alone, then asks the
  // user in its own dialog. Only when it could not ask is there anything to say here.
  const [trustNotes, setTrustNotes] = useState<ReadonlyMap<string, string>>(new Map());
  function trustHost(host: Host): void {
    const note = (text: string | null): void =>
      setTrustNotes((previous) => {
        const next = new Map(previous);
        if (text === null) {
          next.delete(host.id);
        } else {
          next.set(host.id, text);
        }
        return next;
      });
    note('reading the server’s identity…');
    void lookUpHostKey(host.id).then((key) => {
      if (key === null) {
        note('could not read its identity: is the server reachable? Try connecting again.');
        return;
      }
      note(null);
      void trustHostKey(host.id, key.fingerprint);
    });
  }

  // RTM F-06a. Main says which key and asks; only what it could not do is said here.
  function useDefaultKeyFor(host: Host): void {
    const note = (text: string | null): void =>
      setTrustNotes((previous) => {
        const next = new Map(previous);
        if (text === null) {
          next.delete(host.id);
        } else {
          next.set(host.id, text);
        }
        return next;
      });
    void askToUseDefaultKey(host.id).then((result) => {
      if (result === null || result.ok || result.problem === 'cancelled') {
        note(null);
      } else if (result.problem === 'cannot-load') {
        note('belayterm can load keys only on a Mac for now. In a terminal, run: ssh-add ~/.ssh/id_ed25519 (or your key), then connect again.');
      } else if (result.problem === 'no-default-key') {
        note('no default key with a .pub file was found in ~/.ssh. Name this host’s key in its settings, or add it with ssh-add.');
      } else {
        note('this host names a key of its own: add that one with ssh-add.');
      }
    });
  }

  function chooseUpdateCheck(enabled: boolean): void {
    void setUpdateCheck(enabled).then(() => setUpdateReads((count) => count + 1));
  }

  function chooseAppearance(choice: Appearance): void {
    void setAppearance(choice).then(() => {
      setAppearanceReads((count) => count + 1);
      setThemeReads((count) => count + 1);
    });
  }

  // The OS (or main's nativeTheme) flipping light/dark changes the tokens under the terminal.
  useEffect(() => {
    if (typeof matchMedia !== 'function') {
      return;
    }
    const query = matchMedia('(prefers-color-scheme: dark)');
    const changed = (): void => setThemeReads((count) => count + 1);
    query.addEventListener('change', changed);
    return () => query.removeEventListener('change', changed);
  }, []);
  // themeReads is the trigger to read the tokens again; the reader takes no input.
  const theme = useMemo(() => terminalTheme(documentTokenReader()), [themeReads]);

  /** Applies one event to the open attachment. Events for any other attachment are dropped. */
  function applyAttachEvent(event: AttachEvent): void {
    const current = attachmentRef.current;
    if (current === null || current.attachId !== event.attachId || current.ended !== null) {
      return;
    }
    switch (event.kind) {
      case 'output':
        feed.write(event.windowId, event.data);
        return;
      case 'reset':
        feed.reset(event.windowId, event.data);
        return;
      case 'windows': {
        feed.retain(new Set(event.windows.map((window) => window.id)));
        const next = { ...current, windows: event.windows };
        attachmentRef.current = next;
        setAttachment(next);
        // tmux has spoken: its current window is the active tab again.
        setPreferredWindowId(null);
        return;
      }
      case 'journal': {
        const next = { ...current, journal: event.journal };
        attachmentRef.current = next;
        setAttachment(next);
        return;
      }
      case 'sizing': {
        const next = { ...current, biggerElsewhere: event.biggerElsewhere };
        attachmentRef.current = next;
        setAttachment(next);
        return;
      }
      case 'ended': {
        feed.clear();
        const next = { ...current, ended: event.reason };
        attachmentRef.current = next;
        setAttachment(next);
        setReopen(event.reason === 'connection-lost' ? 'after-drop' : 'off');
        refreshSessions(current.hostId);
        return;
      }
    }
  }

  useEffect(() => {
    return subscribeToAttachEvents((event) => {
      const current = attachmentRef.current;
      if (current !== null && current.attachId === null && current.ended === null) {
        // `open` has not answered yet; the event may well be for the attachment it is making.
        if (earlyEvents.current.length < 10_000) {
          earlyEvents.current.push(event);
        }
        return;
      }
      applyAttachEvent(event);
    });
    // Subscribed once; the handler reads everything through refs.
  }, []);

  /**
   * "+ New session": starts one with the first free `session-N` and opens it. A name taken in
   * the moment between listing and creating (another terminal, another machine) just moves
   * on to the next number.
   */
  async function quickSession(host: Host, folder?: string): Promise<void> {
    const taken = host.sessions.map((session) => session.name);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const name = nextSessionName(taken);
      const result = await createSession(host.id, name, folder);
      if (result.ok) {
        const created = result.sessions.find((session) => session.name === name);
        if (created !== undefined) {
          openSession(host, {
            id: created.id,
            name: created.name,
            attached: false,
            attachedClients: created.attachedClients,
            windowCount: created.windows,
            agentStatus: null,
            windowStatuses: [],
            windows: [],
            folder: created.folder,
          });
        }
        return;
      }
      if (result.problem !== 'session-exists') {
        return;
      }
      taken.push(name);
    }
  }

  /** Renames on the server; the list, and so the header, follow tmux's answer. */
  async function renameSessionOn(host: Host, session: TmuxSession, name: string): Promise<SessionListResult> {
    const result = await renameSession(host.id, session.id, name);
    const current = attachmentRef.current;
    if (result.ok && current !== null && current.hostId === host.id && current.sessionId === session.id) {
      // The messages shown after a detach or a drop use this name.
      const renamed = { ...current, sessionName: name };
      attachmentRef.current = renamed;
      setAttachment(renamed);
    }
    return result;
  }

  /** Opens a session here, leaving whatever was open before running on its server. */
  function openSession(host: Host, session: TmuxSession): void {
    // Opening it is reading it: its "finished" notes have done their job.
    setAttention((state) => openedAttention(state, host.id, session.id));
    const current = attachmentRef.current;
    if (current !== null && current.sessionId === session.id && current.hostId === host.id && current.ended === null) {
      terminalRef.current?.focus();
      return;
    }
    if (current?.attachId !== null && current?.attachId !== undefined && current.ended === null) {
      attachCalls.detach(current.attachId);
    }
    feed.clear();
    earlyEvents.current = [];
    setDetachedWindowIds(new Set());
    setPreferredWindowId(null);
    const request = (openRequest.current += 1);
    setReopen('off');
    const opening: AttachmentState = {
      hostId: host.id,
      sessionId: session.id,
      sessionName: session.name,
      attachId: null,
      windows: [],
      journal: null,
      biggerElsewhere: false,
      ended: null,
    };
    attachmentRef.current = opening;
    setAttachment(opening);

    const pending = openAttachment(host.id, session.id);
    if (pending === undefined) {
      const failed = { ...opening, ended: 'unavailable' as const };
      attachmentRef.current = failed;
      setAttachment(failed);
      return;
    }
    void pending.then((result) => {
      if (openRequest.current !== request) {
        // Another session was picked meanwhile. Leave this one running, just not here.
        if (result.ok) {
          attachCalls.detach(result.attachId);
        }
        return;
      }
      const next: AttachmentState = result.ok
        ? { ...opening, attachId: result.attachId }
        : { ...opening, ended: result.problem };
      attachmentRef.current = next;
      setAttachment(next);
      const early = earlyEvents.current;
      earlyEvents.current = [];
      for (const event of early) {
        applyAttachEvent(event);
      }
      refreshSessions(host.id);
    });
  }

  const live = attachment !== null && attachment.ended === null ? attachment : null;

  // Needs attention: recomputed from every host listing (attention.ts). No AI involved.
  useEffect(() => {
    setAttention((state) => nextAttention(state, hosts, Date.now(), document.hasFocus() ? watchedRef.current : null));
  }, [hosts]);
  const attentionList = useMemo(() => attentionItems(attention, hosts), [attention, hosts]);
  // Summarise is offered only when Settings → AI has someone to ask; checked as the panel opens.
  useEffect(() => {
    if (dialog?.kind !== 'attention') return;
    let live = true;
    void getAi().then((state) => {
      if (live) setAiReady(state !== null && state.provider !== 'off');
    });
    return () => {
      live = false;
    };
  }, [dialog?.kind]);

  /** Opens the item's session at its window; if that session is already open, just the window. */
  function openAttentionItem(item: AttentionItem): void {
    setDialog(null);
    const current = attachmentRef.current;
    if (current !== null && current.hostId === item.host.id && current.sessionId === item.session.id && current.ended === null) {
      setAttention((state) => openedAttention(state, item.host.id, item.session.id));
      selectWindow(item.windowId);
      terminalRef.current?.focus();
      return;
    }
    openSession(item.host, item.session);
    setPreferredWindowId(item.windowId);
  }

  /* The dashboard (DESIGN §5, board.ts): built from the same listings, and remembered here. */
  const [marks, setMarks] = useState<Marks>(loadMarks);
  const seenWindows = useRef(new Set<string>());
  const [todos, setTodos] = useState<readonly Todo[]>(loadTodos);
  const [layout, setLayout] = useState<BoardLayout>(loadBoardLayout);
  const [lowHeight, setLowHeight] = useState<number | null>(loadLowHeight);
  useEffect(() => {
    setMarks((old) => nextMarks(old, hosts, taskList.tasks, seenWindows.current, Date.now()));
  }, [hosts, taskList]);
  useEffect(() => saveMarks(marks), [marks]);
  useEffect(() => saveTodos(todos), [todos]);
  const board = useMemo(() => buildBoard(hosts, taskList.tasks, marks, Date.now()), [hosts, taskList, marks]);
  const agentsWorking = board.cards.filter((card) => card.column === 'working' && !card.silent).length;
  /** Someone with no agents gets the terminal and nothing else. */
  const hasBoard = board.cards.length + board.idle.length + todos.length > 0;
  function chooseLayout(next: BoardLayout): void {
    setLayout(next);
    saveBoardLayout(next);
  }
  function showAgents(): void {
    if (!hasBoard) {
      void openWithFolder({ kind: 'tasks', todo: null });
      return;
    }
    if (layout === 'terminal') chooseLayout('both');
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.bt-dash__open:not(:disabled), .bt-dash__new')?.focus());
  }

  function openCard(card: AgentCard): void {
    if (card.target === null) return;
    if (layout === 'agents') chooseLayout('both');
    const { host, session, windowId } = card.target;
    const current = attachmentRef.current;
    if (current !== null && current.hostId === host.id && current.sessionId === session.id && current.ended === null) {
      setAttention((state) => openedAttention(state, host.id, session.id));
      selectWindow(windowId);
      terminalRef.current?.focus();
      return;
    }
    openSession(host, session);
    setPreferredWindowId(windowId);
  }

  /** The agent is running: show it, so the user sees its first question. */
  async function taskStarted(task: TaskRecord): Promise<void> {
    setDialog(null);
    void getTasks().then(setTaskList);
    const host = hosts.find((each) => each.id === task.hostId);
    if (host === undefined) return;
    // Listed first: the header names the open session from the list, and until its session is
    // there it says "No session attached" above a running agent (Windows CI, 2026-12-30).
    const picked = openRequest.current;
    await listSessionsNow(host.id);
    if (openRequest.current !== picked) return; // The user opened something else meanwhile.
    openSession(host, {
      id: task.sessionId,
      name: task.sessionName,
      attached: false,
      attachedClients: 0,
      windowCount: 1,
      agentStatus: null,
      windowStatuses: [],
      windows: [],
      folder: task.folder,
      createdAt: task.sessionCreatedAt,
    });
  }
  /** The session the header, the tabs and the close dialog act on: open and not ended. */
  const attachedFound = live === null ? null : findSession(hosts, live.hostId, live.sessionId);
  // From the last session listing: a window too new to have been listed has no hint yet.
  const windowStatuses = attachedFound?.host.id === live?.hostId ? (attachedFound?.session.windowStatuses ?? []) : [];
  const tabs: TmuxWindow[] = (live?.windows ?? []).map((window) => ({
    id: window.id,
    name: window.name,
    agentStatus: windowStatuses.find((entry) => entry.windowId === window.id)?.status ?? null,
  }));
  const attached =
    attachedFound === null || attachedFound.host.id !== live?.hostId
      ? null
      : { host: attachedFound.host, session: { ...attachedFound.session, attached: true, windows: tabs } };
  const openWindows = tabs.filter((window) => !detachedWindowIds.has(window.id));
  const tmuxActive = live?.windows.find((window) => window.active)?.id ?? null;
  const activeWindow =
    openWindows.find((window) => window.id === preferredWindowId) ??
    openWindows.find((window) => window.id === tmuxActive) ??
    openWindows[0] ??
    null;
  watchedRef.current = live === null || activeWindow === null ? null : { hostId: live.hostId, sessionId: live.sessionId, windowId: activeWindow.id };
  const openCardKey =
    board.cards.find(
      ({ target }) => target !== null && target.host.id === live?.hostId && target.session.id === live.sessionId && target.windowId === activeWindow?.id,
    )?.key ?? null;
  const terminalWindows = (live?.windows ?? []).filter((window) => !detachedWindowIds.has(window.id));

  /**
   * Opens a box that starts from a folder, with the one the open TAB is in now. The session's own
   * folder is only where it was started, and a key sent there could land in another project; it is
   * the fallback for when tmux does not say.
   */
  async function openWithFolder(box: { kind: 'tasks'; todo: Todo | null } | { kind: 'secret'; takeNow: boolean }): Promise<void> {
    const attachId = live?.attachId ?? null;
    const started = attached?.session.folder ?? null;
    const now = attachId === null || activeWindow === null ? null : await windowFolder(attachId, activeWindow.id);
    // Another session was opened meanwhile: this folder is not its folder.
    if ((attachmentRef.current?.attachId ?? null) !== attachId) return;
    setDialog({ ...box, folder: now ?? started });
  }

  /** Hides a tab here. The window keeps running on the server; nothing is sent to tmux. */
  function detachWindow(windowId: string): void {
    setDetachedWindowIds((previous) => new Set(previous).add(windowId));
  }

  /** Ends the window on the server. Reached only from the close dialog's Kill. */
  function killWindow(windowId: string): void {
    if (live?.attachId !== null && live?.attachId !== undefined) {
      attachCalls.killWindow(live.attachId, windowId);
    }
  }

  /** Stops listening. Everything keeps running on the server. */
  function detachSession(): void {
    const current = attachmentRef.current;
    if (current?.attachId !== null && current?.attachId !== undefined && current.ended === null) {
      setLastDetached({ hostId: current.hostId, sessionId: current.sessionId });
      attachCalls.detach(current.attachId);
    }
  }

  /** Session → Attach: the session last detached, if its host is connected and it still exists. */
  const reopenTarget =
    live !== null || lastDetached === null ? null : findSession(hosts, lastDetached.hostId, lastDetached.sessionId);
  const canReopen = reopenTarget !== null && reopenTarget.host.state === 'connected';

  /** Session → Kill Window…: the same confirming dialog a tab's close offers, opened on kill. */
  function requestKillWindow(): void {
    if (attached === null || activeWindow === null) {
      return;
    }
    setDialog({
      kind: 'close',
      hostId: attached.host.id,
      sessionId: attached.session.id,
      windowId: activeWindow.id,
      initialChoice: 'kill',
      answersCloseRequest: false,
    });
  }

  // The Session menu is built in main; tell it what applies whenever that changes.
  const menuOpen = live !== null && attached !== null;
  const menuHasWindow = menuOpen && activeWindow !== null;
  useEffect(() => {
    setSessionMenu({ open: menuOpen, hasWindow: menuHasWindow, canReopen });
  }, [menuOpen, menuHasWindow, canReopen]);

  /** Ends the session on the server. Reached only from the close dialog's Kill. */
  function killSession(): void {
    const current = attachmentRef.current;
    if (current?.attachId !== null && current?.attachId !== undefined && current.ended === null) {
      attachCalls.killSession(current.attachId);
    }
  }

  function selectWindow(windowId: string): void {
    setPreferredWindowId(windowId);
    if (live?.attachId !== null && live?.attachId !== undefined) {
      attachCalls.selectWindow(live.attachId, windowId);
    }
  }

  /**
   * The one place that answers main. Idempotent by design: the first call for a given request
   * delivers, every later call is a no-op, so an extra code path that tries to be helpful
   * cannot double-answer.
   */
  function answerCloseRequest(resolution: CloseResolution): void {
    if (!closeRequestOutstanding.current) {
      return;
    }
    closeRequestOutstanding.current = false;
    resolveCloseRequest(resolution);
  }

  /**
   * The reflex path for one tab: the tab's ✕ and Delete on a focused tab. Defaults to detach.
   * Only the "don't ask again" checkbox can skip the dialog, and only for detach.
   *
   * Note this is NOT ⌘W any more. That accelerator belongs to the File menu in the main
   * process, which now asks via `menu:closeRequest` instead of closing the window itself.
   */
  function requestCloseWindow(windowId: string): void {
    if (attached === null) {
      return;
    }
    if (!askBeforeDetach) {
      detachWindow(windowId);
      return;
    }
    setDialog({
      kind: 'close',
      hostId: attached.host.id,
      sessionId: attached.session.id,
      windowId,
      initialChoice: 'detach',
      answersCloseRequest: false,
    });
  }

  /**
   * File → Close / ⌘W, arriving from main. The window is about to go, so the question is
   * scoped to the whole attached session rather than one tab: closing the window ends this
   * client's attachment to all of it.
   */
  function handleCloseRequest(): void {
    if (closeRequestOutstanding.current) {
      // Main asks once and waits. A second request before the first is answered would mean
      // we owe two answers and can only give one, so the outstanding dialog keeps the floor.
      return;
    }
    closeRequestOutstanding.current = true;

    if (attached === null) {
      // Nothing attached, so nothing can be lost. 'detach' is "go ahead, I left nothing
      // running" — 'cancel' here would make the window unclosable whenever no session is up.
      answerCloseRequest('detach');
      return;
    }
    if (!askBeforeDetach) {
      // The user asked not to be prompted for the safe path, and the safe path is all this
      // does: everything carries on running on the server.
      detachSession();
      answerCloseRequest('detach');
      return;
    }
    setDialog({
      kind: 'close',
      hostId: attached.host.id,
      sessionId: attached.session.id,
      windowId: null,
      initialChoice: 'detach',
      answersCloseRequest: true,
    });
  }

  useMenuCommands((command) => {
    switch (command) {
      case 'menu:showAbout':
        setDialog({ kind: 'about' });
        break;
      case 'menu:showSettings':
        // Never over a close dialog: that one may be holding an answer main is waiting for.
        setDialog((current) => (current?.kind === 'close' ? current : { kind: 'settings' }));
        break;
      // RTM F-57, and File → New Host…. Never over a close dialog, for the same reason.
      case 'menu:showGuide':
        setDialog((current) => (current?.kind === 'close' ? current : { kind: 'guide' }));
        break;
      case 'menu:showShortcuts':
        setDialog((current) => (current?.kind === 'close' ? current : { kind: 'guide', section: SHORTCUTS_SECTION }));
        break;
      case 'menu:showAttention':
        setDialog((current) => (current?.kind === 'close' ? current : { kind: 'attention' }));
        break;
      case 'menu:addHost':
        setDialog((current) => (current?.kind === 'close' ? current : { kind: 'add-host' }));
        break;
      case 'menu:appearanceChanged':
        setAppearanceReads((count) => count + 1);
        break;
      case 'menu:updatesChanged':
        // Not undone here: main says this on every percent of a download, and "Later" holds
        // until the notice has something new to say (noticeKey).
        setUpdateReads((count) => count + 1);
        break;
      case 'menu:closeRequest':
        handleCloseRequest();
        break;
      case 'menu:toggleTerminalPanel':
        togglePanel();
        break;
      case 'menu:toggleSidebar':
        setSidebarVisible((visible) => {
          if (visible) {
            // Focus would otherwise be stranded on an element that is about to be display:none,
            // which drops the user out of the tab order entirely.
            terminalRef.current?.focus();
          }
          return !visible;
        });
        break;
      case 'menu:find':
        /*
         * Deliberate no-op. Find searches scrollback, and there is no scrollback until
         * xterm.js and control-mode attach land in phase 4 (DESIGN §8; "search across
         * scrollback" is listed under the second release). Main already ships this item
         * `enabled: false`, so this branch should never run — it exists so that enabling the
         * item before the feature exists is a no-op rather than a crash.
         */
        break;
      // The Session menu (0.1.8+). Main enables each item only when it applies, and each
      // branch checks again: a menu state one step behind must do nothing, not the wrong thing.
      case 'menu:attach':
        if (reopenTarget !== null && canReopen) {
          setLastDetached(null);
          openSession(reopenTarget.host, reopenTarget.session);
        }
        break;
      case 'menu:detach':
        detachSession();
        break;
      case 'menu:newWindow':
        if (live?.attachId !== null && live?.attachId !== undefined) {
          attachCalls.newWindow(live.attachId);
        }
        break;
      case 'menu:renameSession':
        if (attached !== null) {
          setRenameRequest((count) => count + 1);
        }
        break;
      case 'menu:killWindow':
        requestKillWindow();
        break;
      default:
        /*
         * Detach All (never enabled: one session is open at a time), and any command a newer
         * main process might send to an older renderer bundle — a version skew must not throw
         * inside a bridge callback, because the throw would surface in main's event dispatch.
         */
        break;
    }
  });

  function closeTarget(): CloseTarget | null {
    if (dialog === null || dialog.kind !== 'close') {
      return null;
    }
    const found = findSession(hosts, dialog.hostId, dialog.sessionId);
    if (found === null || found.host.id !== dialog.hostId) {
      return null;
    }
    if (attached === null || attached.session.id !== found.session.id) {
      return null;
    }
    if (dialog.windowId === null) {
      return { kind: 'session', host: attached.host, session: attached.session };
    }
    const tmuxWindow = attached.session.windows.find((candidate) => candidate.id === dialog.windowId);
    return tmuxWindow === undefined
      ? null
      : { kind: 'window', host: attached.host, session: attached.session, window: tmuxWindow };
  }

  function confirmClose(choice: CloseChoice, suppressDetachPrompt: boolean): void {
    if (dialog === null || dialog.kind !== 'close') {
      return;
    }
    if (suppressDetachPrompt) {
      setAskBeforeDetach(false);
    }
    const { windowId, answersCloseRequest } = dialog;
    if (windowId === null) {
      if (choice === 'kill') {
        killSession();
      } else {
        detachSession();
      }
    } else if (choice === 'kill') {
      killWindow(windowId);
    } else {
      detachWindow(windowId);
    }
    setDialog(null);
    if (answersCloseRequest) {
      // The choice IS the answer: detach and kill both let the window close, and main is
      // told which one happened.
      answerCloseRequest(choice);
    }
  }

  function cancelDialog(): void {
    const answers = dialog?.kind === 'close' && dialog.answersCloseRequest;
    setDialog(null);
    if (answers) {
      // Escape, the backdrop and Cancel all arrive here, and all three mean "keep the window".
      answerCloseRequest('cancel');
    }
  }

  // Phase 7f: the host is back and has listed its sessions; open the lost one again, if it is
  // still there. If it is not, the "dropped" message stays and the list shows what is.
  useEffect(() => {
    if (reopen === 'off' || attachment === null || attachment.ended !== 'connection-lost') {
      return;
    }
    const host = hosts.find((candidate) => candidate.id === attachment.hostId);
    if (host === undefined) {
      return;
    }
    if (reopen === 'after-drop') {
      if (isReconnecting(host)) {
        setReopen('when-back');
      }
      return;
    }
    if (host.state !== 'connected' || host.sessionsStatus !== 'ready') {
      return;
    }
    setReopen('off');
    const session = host.sessions.find((candidate) => candidate.id === attachment.sessionId);
    if (session !== undefined) {
      openSession(host, session);
    }
  }, [hosts, attachment, reopen]);

  /** What the terminal area says instead of a terminal, or undefined when it shows one. */
  function terminalMessage(): string | undefined {
    if (attachment === null) {
      return NOTHING_OPEN;
    }
    const host = hosts.find((candidate) => candidate.id === attachment.hostId);
    const sessionName = attachment.sessionName;
    const hostAlias = host?.alias ?? 'the host';
    if (attachment.ended !== null) {
      return endedMessage(attachment.ended, sessionName, hostAlias, reopen !== 'off' && host !== undefined && isReconnecting(host));
    }
    if (attachment.attachId === null || attachment.windows.length === 0) {
      return `Opening ${sessionName} on ${hostAlias}…`;
    }
    if (activeWindow === null) {
      return `Every window of ${sessionName} is closed here, and still running on ${hostAlias}. Pick the session in the sidebar to show them again.`;
    }
    return undefined;
  }

  const target = closeTarget();
  const alertHost = hosts.find((host) => host.id === hostKeyAlertId && isHostKeyAlarm(host.reason));

  /** First start: there are hosts, and the user has not said which to show. Asked once. */
  const askHostChoice = listStatus.status === 'ready' && listStatus.choice === 'unset' && hosts.length > 0 && dialog === null;

  return (
    <div
      className="bt-app"
      data-sidebar={sidebarVisible ? 'visible' : 'hidden'}
      data-sidebar-width={sidebarWidth === null ? 'usual' : 'custom'}
      style={sidebarWidth === null ? undefined : ({ '--bt-sidebar-width': `${String(sidebarWidth)}px` } as CSSProperties)}
    >
      <a className="bt-skip-link" href={`#${TERMINAL_PANEL_ID}`}>
        Skip to terminal
      </a>

      <Sidebar
        hosts={shownHosts}
        selected={attachment === null ? null : { hostId: attachment.hostId, sessionId: attachment.sessionId }}
        onSelectSession={(session, host) => {
          // The host the row is under — never "the first host listing that id": tmux ids
          // repeat across two config entries for the same machine.
          openSession(host, session);
        }}
        onConnectHost={(host) => connectHost(host.id)}
        onDisconnectHost={(host) => disconnectHost(host.id)}
        onRefreshSessions={(host) => refreshSessions(host.id)}
        onCreateSession={(host, name, folder) => createSession(host.id, name, folder)}
        onQuickSession={(host, folder) => void quickSession(host, folder)}
        onRenameSession={renameSessionOn}
        emptyNote={hosts.length > 0 && shownHosts.length === 0 ? ALL_HIDDEN_NOTE : emptyNote(listStatus)}
        onShowAbout={() => setDialog({ kind: 'about' })}
        onShowGuide={() => setDialog({ kind: 'guide' })}
        systemMeter={systemMeter === true}
        onShowSettings={() => setDialog({ kind: 'settings' })}
        onAddHost={() => setDialog({ kind: 'add-host' })}
        canAdd={canAddHosts()}
        onTrustHost={trustHost}
        trustNotes={trustNotes}
        onUseDefaultKey={useDefaultKeyFor}
        cloud={cloud}
        onToggleTerminalPanel={togglePanel}
        terminalPanelOpen={panelOpen}
        onAllowCloud={(host) => void chooseCloud(host.id, true)}
        sort={sort}
        onSetSort={(next) => void chooseSort(next)}
        onSaveOrder={(ids) => void chooseOrder(ids)}
        allHostIds={allHostIds}
        attentionCount={attentionList.length}
        onShowAttention={() => setDialog({ kind: 'attention' })}
        folderLayouts={folderLayouts.layouts}
        onSaveFolderLayout={(host, layout) => folderLayouts.save(host.id, layout)}
        folderNotice={folderLayouts.notice}
        tasksRunning={agentsWorking}
        onShowTasks={showAgents}
      />
      <SidebarResizer width={sidebarWidth} onResize={resizeSidebar} />

      <main className="bt-main" data-layout={hasBoard ? layout : 'none'} style={{ '--bt-low-height': `${String(lowHeight ?? LOW_DEFAULT_PX)}px` } as CSSProperties}>
        {hasBoard ? (
          <Dashboard
            board={board}
            todos={todos}
            openKey={openCardKey}
            layout={layout}
            now={Date.now()}
            onOpen={openCard}
            onDone={(card, done) => setMarks((old) => setDone(old, card.key, done))}
            onForget={(card) => {
              if (card.task === null) return;
              void forgetTask(card.task.id).then((next) => {
                if (next !== null) setTaskList(next);
              });
            }}
            onNewTask={() => void openWithFolder({ kind: 'tasks', todo: null })}
            onStartTodo={(todo) => void openWithFolder({ kind: 'tasks', todo })}
            onRemoveTodo={(todo) => setTodos((old) => old.filter((each) => each.id !== todo.id))}
            onLayout={chooseLayout}
          />
        ) : null}
        {hasBoard && layout !== 'terminal' ? (
          <SplitBar
            layout={layout}
            height={lowHeight}
            onResize={(px) => {
              setLowHeight(px);
              saveLowHeight(px);
            }}
            onLayout={chooseLayout}
          />
        ) : null}
        <SessionHeader
          host={attached?.host ?? null}
          session={attached?.session ?? null}
          journal={attachment?.ended === null ? attachment.journal : null}
          onSetJournal={(on) => {
            if (attachment?.attachId != null && attachment.ended === null) {
              attachCalls.setJournal(attachment.attachId, on);
            }
          }}
          onDetachSession={detachSession}
          onWhileAway={
            attached === null || attached.host.state !== 'connected'
              ? undefined
              : () => setAway({ hostId: attached.host.id, sessionId: attached.session.id, sessionName: attached.session.name })
          }
          onSendSecret={
            attached === null || attached.host.state !== 'connected' || !canSendSecrets()
              ? undefined
              : () => void openWithFolder({ kind: 'secret', takeNow: false })
          }
          renameRequest={renameRequest}
          onRenameSession={
            attached === null ? undefined : (name) => renameSessionOn(attached.host, attached.session, name)
          }
          onKillSession={() => {
            if (attached !== null) {
              setDialog({
                kind: 'close',
                hostId: attached.host.id,
                sessionId: attached.session.id,
                windowId: null,
                // The button said "Kill…", so the dialog opens on kill — but it still opens,
                // and it still names every window it is about to end.
                initialChoice: 'kill',
                answersCloseRequest: false,
              });
            }
          }}
        />

        {openWindows.length > 0 ? (
          <TabStrip
            windows={openWindows}
            activeWindowId={activeWindow?.id ?? null}
            panelId={TERMINAL_PANEL_ID}
            onSelect={selectWindow}
            onRequestClose={requestCloseWindow}
            onNewWindow={() => {
              if (live?.attachId !== null && live?.attachId !== undefined) {
                attachCalls.newWindow(live.attachId);
              }
            }}
            onRename={(windowId, name) => {
              if (live?.attachId !== null && live?.attachId !== undefined) {
                attachCalls.renameWindow(live.attachId, windowId, name);
              }
            }}
          />
        ) : null}

        <TerminalPane
          id={TERMINAL_PANEL_ID}
          focusRef={terminalRef}
          labelledBy={activeWindow === null ? undefined : `bt-tab-${activeWindow.id}`}
          emptyMessage={terminalMessage()}
          windows={terminalWindows}
          activeWindowId={activeWindow?.id ?? null}
          feed={feed}
          theme={theme}
          onInput={(windowId, data) => {
            if (live?.attachId !== null && live?.attachId !== undefined) {
              attachCalls.input(live.attachId, windowId, data);
            }
          }}
          pasteCheck={pasteCheck}
          toAgent={windowStatuses.some((entry) => entry.windowId === activeWindow?.id && entry.agent === true)}
          onSendSafely={canSendSecrets() ? () => void openWithFolder({ kind: 'secret', takeNow: true }) : undefined}
          onOpenLink={(url) =>
            live?.attachId !== null && live?.attachId !== undefined ? openLink(live.attachId, url) : Promise.resolve('refused' as const)
          }
          onPasteImage={() =>
            live?.attachId !== null && live?.attachId !== undefined
              ? pasteImage(live.attachId)
              : Promise.resolve({ ok: false as const, problem: 'not-connected' as const })
          }
          onDropImage={(bytes) =>
            live?.attachId !== null && live?.attachId !== undefined
              ? dropImage(live.attachId, bytes)
              : Promise.resolve({ ok: false as const, problem: 'not-connected' as const })
          }
          onFit={(columns, rows) => {
            if (live?.attachId !== null && live?.attachId !== undefined) {
              attachCalls.resize(live.attachId, columns, rows);
            }
          }}
          leastRows={hasBoard && layout !== 'terminal' ? LEAST_ROWS : 0}
          biggerElsewhere={live?.biggerElsewhere ?? false}
          onFitHere={() => {
            if (live?.attachId !== null && live?.attachId !== undefined) {
              attachCalls.fitHere(live.attachId);
            }
          }}
        />

        {panelOpen || local.tabs.length > 0 ? (
          <LocalPanel
            visible={panelOpen}
            terminals={local}
            place={panelPlace}
            theme={theme}
            pasteCheck={pasteCheck}
            height={panelHeight}
            onResize={(px) => {
              setPanelHeight(px);
              savePanelHeight(px);
            }}
            onHide={togglePanel}
            shortcut="Ctrl+`"
          />
        ) : null}
      </main>

      {updates?.available != null && noticeKey(updates) !== updateDismissed ? (
        <UpdateNotice
          version={updates.available}
          download={updates.download}
          onOpen={openUpdate}
          onLater={() => setUpdateDismissed(noticeKey(updates))}
        />
      ) : null}

      {dialog?.kind === 'tasks' ? (
        <StartAgent
          list={taskList}
          hosts={hosts}
          currentHostId={attachment?.hostId ?? null}
          currentFolder={dialog.folder}
          startWith={dialog.todo}
          calls={TASK_CALLS}
          onPutAside={(task) => {
            setTodos((old) => [...old, { ...task, id: crypto.randomUUID() }]);
            setDialog(null);
          }}
          onStarted={(task) => {
            const { todo } = dialog;
            if (todo !== null) setTodos((old) => old.filter((each) => each.id !== todo.id));
            void taskStarted(task);
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'secret' ? (
        <SendSecretDialog
          hosts={hosts}
          currentHostId={attachment?.hostId ?? null}
          currentFolder={dialog.folder}
          takeNow={dialog.takeNow}
          calls={SECRET_CALLS}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'attention' ? (
        <AttentionPanel
          items={attentionList}
          running={runningCount(hosts)}
          connectedHosts={hosts.filter((host) => host.state === 'connected').length}
          now={Date.now()}
          onOpen={openAttentionItem}
          onDismiss={(item) => setAttention((state) => dismissAttention(state, item))}
          onSummarise={
            aiReady
              ? (item) => {
                  setDialog(null);
                  setAway({ hostId: item.host.id, sessionId: item.session.id, sessionName: item.session.name });
                }
              : undefined
          }
          onShowSettings={() => setDialog({ kind: 'settings' })}
          onClose={() => setDialog(null)}
          approvals={APPROVAL_CALLS}
        />
      ) : null}
      {away !== null ? (
        <AwayDialog hostId={away.hostId} sessionId={away.sessionId} sessionName={away.sessionName} onClose={() => setAway(null)} />
      ) : null}
      {dialog?.kind === 'about' ? (
        <AboutDialog
          state={appInfo}
          onClose={() => setDialog(null)}
          updates={updates}
          onCheckUpdates={checkUpdates}
          onOpenUpdate={openUpdate}
        />
      ) : null}

      {dialog?.kind === 'add-host' ? (
        <AddHostDialog
          onAdded={() => {
            setDialog(null);
            reload();
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {dialog?.kind === 'guide' ? (
        <GuideDialog
          {...(dialog.section === undefined ? {} : { initialSection: dialog.section })}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {dialog?.kind === 'edit-host' ? (
        <AddHostDialog
          edit={{ id: dialog.id, host: dialog.host }}
          onAdded={() => {
            setDialog({ kind: 'settings' });
            reload();
          }}
          onClose={() => setDialog({ kind: 'settings' })}
        />
      ) : null}

      {askHostChoice ? <HostChoiceDialog hosts={hosts} onChoose={(choice) => void chooseHosts(choice)} /> : null}

      {dialog?.kind === 'settings' ? (
        <SettingsDialog
          hosts={hosts}
          onChooseHosts={(choice) => void chooseHosts(choice)}
          onSetCloudEnabled={(host, enabled) => void chooseCloud(host.id, enabled)}
          onConnectHost={(host) => connectHost(host.id)}
          onDisconnectHost={(host) => disconnectHost(host.id)}
          onEditHost={(host) => {
            void getEditableHost(host.id).then((fields) => {
              if (fields !== null) {
                setDialog({ kind: 'edit-host', id: host.id, host: fields });
              }
            });
          }}
          onAdoptHost={async (host) => {
            const result = await adoptHost(host.id);
            // Copied: read the config again, so the row is an editable one at once.
            if (result?.ok === true) {
              reload();
            }
            return result;
          }}
          systemMeter={systemMeter}
          onSetSystemMeter={(on) => {
            void setSystemMeter(on).then((shown) => {
              if (shown !== null) setSystemMeterShown(shown);
            });
          }}
          pasteCheck={pasteCheck}
          onSetPasteCheck={(check) => {
            setPasteCheck(check);
            savePasteCheck(check);
          }}
          appearance={appearance}
          onSetAppearance={chooseAppearance}
          updates={updates}
          onSetUpdateCheck={chooseUpdateCheck}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {alertHost !== undefined ? (
        <HostKeyAlertDialog host={alertHost} onAcknowledge={() => setHostKeyAlertId(null)} />
      ) : null}

      {target !== null && dialog?.kind === 'close' ? (
        <CloseSessionDialog
          target={target}
          initialChoice={dialog.initialChoice}
          windowWillClose={dialog.answersCloseRequest}
          onCancel={cancelDialog}
          onConfirm={confirmClose}
        />
      ) : null}
    </div>
  );
}
