/**
 * The host list, kept in step with the main process.
 *
 * Main owns the truth: which hosts exist (from `~/.ssh/config`) and what state each
 * connection is in. This hook mirrors it and never guesses ahead — clicking a host does not
 * mark it "connecting" here; the row changes when main says the attempt has started. That
 * keeps the one claim that matters honest: "connected" on screen always means main verified
 * the host key and authenticated.
 *
 * Sessions (phase 3) are asked for when a host becomes connected, and dropped when it stops
 * being connected: they live on the server, so they are still there, but a list we can no
 * longer refresh would be shown as current when it is not.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { HostChoice, HostChoiceKind, HostConfigProblem, HostList, HostSort, HostStateEvent, SessionListResult, TmuxSessionSummary } from '../../shared/ipc';
import { isHostSort } from '../host-order';
import type { Host, SessionsStatus, TmuxSession } from '../types';
import {
  createSession as createSessionOnHost,
  listHosts,
  setHostsShown,
  setCloudEnabled,
  setHostOrder,
  setHostSort,
  listSessions,
  renameSession as renameSessionOnHost,
  subscribeToHostState,
} from './bridge';

export type HostListStatus =
  | { status: 'loading' }
  /** No preload bridge — `vite dev` in a plain browser. */
  | { status: 'unavailable' }
  | { status: 'error' }
  | { status: 'ready'; configProblem: HostConfigProblem | null; choice: HostChoiceKind };

interface UseHosts {
  hosts: Host[];
  setHosts: Dispatch<SetStateAction<Host[]>>;
  listStatus: HostListStatus;
  /** Ask a connected host for its sessions again. */
  refreshSessions: (hostId: string) => void;
  /** The same, resolving once the answer is in the list (or there is nobody to ask). */
  listSessionsNow: (hostId: string) => Promise<void>;
  /** Start a session; resolves with the outcome so the form can say what happened. */
  createSession: (hostId: string, name: string, folder?: string) => Promise<SessionListResult>;
  renameSession: (hostId: string, sessionId: string, name: string) => Promise<SessionListResult>;
  /** Read ~/.ssh/config again now: after Add host, the new host appears at once. */
  reload: () => void;
  /** Which hosts to show (RTM F-12). Resolves false when main could not take it. */
  chooseHosts: (choice: HostChoice) => Promise<boolean>;
  /** RTM F-65: Start/Stop on or off for one cloud host. Resolves false when main could not take it. */
  chooseCloud: (id: string, enabled: boolean) => Promise<boolean>;
  /** RTM F-12c: list connected hosts above the others. As main last said. */
  sort: HostSort;
  /** Save the user's own order: every listed host id. Resolves false when main could not take it. */
  chooseOrder: (ids: string[]) => Promise<boolean>;
  chooseSort: (sort: HostSort) => Promise<boolean>;
}

function toSession(summary: TmuxSessionSummary): TmuxSession {
  return {
    id: summary.id,
    name: summary.name,
    attached: false,
    attachedClients: summary.attachedClients,
    windowCount: summary.windows,
    agentStatus: summary.agentStatus,
    windowStatuses: summary.windowStatuses,
    windows: [],
    folder: summary.folder,
    createdAt: summary.createdAt,
  };
}

function merge(list: HostList, previous: readonly Host[]): Host[] {
  // Config order, always (DESIGN §4.1: the list holds still). Sessions already listed under
  // a host survive a reload of the config; a host that left the config takes its row with it.
  return list.hosts.map((summary) => {
    const before = previous.find((host) => host.id === summary.id);
    const keep = summary.state === 'connected' && before !== undefined;
    return {
      ...summary,
      sessions: keep ? before.sessions : [],
      sessionsStatus: keep ? before.sessionsStatus : 'not-asked',
      attempts: before?.attempts ?? 0,
    };
  });
}

/**
 * How often connected hosts are asked again while the window is on screen: what keeps the
 * agent hints (DESIGN §5) and sessions started elsewhere current. One short command per
 * host; nothing at all while the window is hidden.
 */
export const SESSION_REFRESH_MS = 15_000;

export function useHosts(onHostState: (event: HostStateEvent) => void): UseHosts {
  const [hosts, setHosts] = useState<Host[]>([]);
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const [listStatus, setListStatus] = useState<HostListStatus>({ status: 'loading' });
  const [sort, setSortState] = useState<HostSort>('own');

  // Fresh handler, stable subscription — the same reasoning as useMenuCommands.
  const handlerRef = useRef(onHostState);
  useEffect(() => {
    handlerRef.current = onHostState;
  });

  const mounted = useRef(true);
  /** Guards against an older, slower `hosts:list` reply overwriting a newer one. */
  const latestRequest = useRef(0);

  /** Per host, so a slow answer for one host cannot overwrite a newer one. */
  const latestSessionRequest = useRef(new Map<string, number>());

  const applySessions = useCallback((hostId: string, request: number, result: SessionListResult): void => {
    if (!mounted.current || latestSessionRequest.current.get(hostId) !== request) {
      return;
    }
    setHosts((previous) =>
      previous.map((host) => {
        // Only a host still connected gets a list: one that dropped meanwhile keeps its 'not-asked'.
        if (host.id !== hostId || host.state !== 'connected') {
          return host;
        }
        return result.ok
          ? { ...host, sessions: result.sessions.map(toSession), sessionsStatus: 'ready' satisfies SessionsStatus }
          : { ...host, sessions: [], sessionsStatus: result.problem };
      }),
    );
  }, []);

  const listSessionsNow = useCallback(
    (hostId: string): Promise<void> => {
      const pending = listSessions(hostId);
      if (pending === undefined) {
        return Promise.resolve();
      }
      const request = (latestSessionRequest.current.get(hostId) ?? 0) + 1;
      latestSessionRequest.current.set(hostId, request);
      setHosts((previous) =>
        previous.map((host) =>
          host.id === hostId && host.sessionsStatus !== 'ready' ? { ...host, sessionsStatus: 'loading' } : host,
        ),
      );
      return pending.then((result) => applySessions(hostId, request, result));
    },
    [applySessions],
  );
  const refreshSessions = useCallback((hostId: string): void => void listSessionsNow(hostId), [listSessionsNow]);

  const createSession = useCallback(
    async (hostId: string, name: string, folder?: string): Promise<SessionListResult> => {
      const pending = createSessionOnHost(hostId, name, folder);
      if (pending === undefined) {
        return { ok: false, problem: 'not-connected' };
      }
      const request = (latestSessionRequest.current.get(hostId) ?? 0) + 1;
      latestSessionRequest.current.set(hostId, request);
      const result = await pending;
      // A refused name leaves the list as it was; anything else is the fresh truth.
      if (result.ok || result.problem !== 'session-exists') {
        applySessions(hostId, request, result);
      }
      return result;
    },
    [applySessions],
  );

  const renameSession = useCallback(
    async (hostId: string, sessionId: string, name: string): Promise<SessionListResult> => {
      const pending = renameSessionOnHost(hostId, sessionId, name);
      if (pending === undefined) {
        return { ok: false, problem: 'not-connected' };
      }
      const request = (latestSessionRequest.current.get(hostId) ?? 0) + 1;
      latestSessionRequest.current.set(hostId, request);
      const result = await pending;
      if (result.ok || result.problem !== 'session-exists') {
        applySessions(hostId, request, result);
      }
      return result;
    },
    [applySessions],
  );

  const reload = useCallback((): void => {
    const pending = listHosts();
    if (pending === undefined) {
      setListStatus({ status: 'unavailable' });
      return;
    }
    const request = (latestRequest.current += 1);
    pending.then(
      (list) => {
        if (mounted.current && request === latestRequest.current) {
          setHosts((previous) => merge(list, previous));
          setSortState(isHostSort(list.sort) ? list.sort : 'own');
          setListStatus({ status: 'ready', configProblem: list.configProblem, choice: list.choice });
          // Hosts already up: on first load (a reloaded window), and on every return to the
          // window, which is when sessions started from a terminal elsewhere should show up.
          for (const host of list.hosts) {
            if (host.state === 'connected') {
              refreshSessions(host.id);
            }
          }
        }
      },
      () => {
        if (mounted.current && request === latestRequest.current) {
          setListStatus({ status: 'error' });
        }
      },
    );
  }, [refreshSessions]);

  useEffect(() => {
    mounted.current = true;
    // Subscribe BEFORE asking for the list, so a state change cannot fall in the gap.
    const unsubscribe = subscribeToHostState((event) => {
      setHosts((previous) =>
        previous.map((host) => {
          if (host.id !== event.id) {
            return host;
          }
          const attempts = (host.attempts ?? 0) + (event.state === 'connecting' ? 1 : 0);
          const status = { state: event.state, reason: event.reason, failedHop: event.failedHop, attempts };
          return event.state === 'connected'
            ? { ...host, ...status }
            : { ...host, ...status, sessions: [], sessionsStatus: 'not-asked' satisfies SessionsStatus };
        }),
      );
      if (event.state === 'connected') {
        refreshSessions(event.id);
      }
      handlerRef.current(event);
    });
    reload();

    // Coming back to the window is when the user has just edited ~/.ssh/config in an editor.
    window.addEventListener('focus', reload);
    return () => {
      mounted.current = false;
      window.removeEventListener('focus', reload);
      unsubscribe?.();
    };
  }, [reload, refreshSessions]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') {
        return;
      }
      for (const host of hostsRef.current) {
        if (host.state === 'connected') {
          refreshSessions(host.id);
        }
      }
    }, SESSION_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refreshSessions]);

  const chooseHosts = useCallback(async (choice: HostChoice): Promise<boolean> => {
    const pending = setHostsShown(choice);
    if (pending === undefined) {
      return false;
    }
    // Counts as the newest list request, so a reload already in flight cannot put back the
    // choice as it was before.
    const request = (latestRequest.current += 1);
    try {
      const list = await pending;
      if (mounted.current && request === latestRequest.current) {
        setHosts((previous) => merge(list, previous));
          setSortState(isHostSort(list.sort) ? list.sort : 'own');
        setListStatus({ status: 'ready', configProblem: list.configProblem, choice: list.choice });
      }
      return true;
    } catch {
      return false;
    }
  }, []);

  const chooseCloud = useCallback(async (id: string, enabled: boolean): Promise<boolean> => {
    const request = (latestRequest.current += 1);
    const list = await setCloudEnabled(id, enabled);
    if (list === undefined) {
      return false;
    }
    if (mounted.current && request === latestRequest.current) {
      setHosts((previous) => merge(list, previous));
          setSortState(isHostSort(list.sort) ? list.sort : 'own');
    }
    return true;
  }, []);

  /** Applies a list main sent back after a change, as the newest list. */
  const applyChange = useCallback(async (pending: Promise<HostList | undefined>): Promise<boolean> => {
    const request = (latestRequest.current += 1);
    const list = await pending;
    if (list === undefined) {
      return false;
    }
    if (mounted.current && request === latestRequest.current) {
      setHosts((previous) => merge(list, previous));
      setSortState(isHostSort(list.sort) ? list.sort : 'own');
    }
    return true;
  }, []);

  const chooseOrder = useCallback((ids: string[]) => {
    // Drawn at once in the new order, so the row moves under the key press; main's answer
    // (the same order, or the old one if it refused) then settles it.
    setHosts((previous) => {
      const place = new Map(ids.map((id, index) => [id, index]));
      return [...previous].sort((a, b) => (place.get(a.id) ?? ids.length) - (place.get(b.id) ?? ids.length));
    });
    return applyChange(setHostOrder(ids));
  }, [applyChange]);

  const chooseSort = useCallback((next: HostSort) => {
    setSortState(next);
    return applyChange(setHostSort(next));
  }, [applyChange]);

  return {
    hosts,
    setHosts,
    listStatus,
    refreshSessions,
    listSessionsNow,
    createSession,
    renameSession,
    reload,
    chooseHosts,
    chooseCloud,
    sort,
    chooseOrder,
    chooseSort,
  };
}
