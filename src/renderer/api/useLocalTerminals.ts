/**
 * The terminal panel's tabs (owner 2026-12-26): shells on this computer and, since 2026-12-27,
 * on connected hosts ("the terminal panel follows the host"). Main starts each one and hands
 * back an id; this keeps the ids, their names, sizes and hosts, and routes what they print to
 * their terminals through a feed of their own, as the session's tabs do (feed.ts).
 *
 * The panel shows one PLACE at a time: the host the user is looking at, whose terminals sit
 * beside this computer's. Tabs on other hosts are not shown but keep running, and are there
 * again when the user comes back to that host. Moving between hosts never opens anything.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { LocalOpenResult } from '../../shared/ipc';
import { TerminalFeed } from '../terminal/feed';
import { localClose, localInput, localOpen, localOpenOnHost, localResize, onLocalEvent } from './bridge';

export interface LocalTab {
  id: string;
  name: string;
  columns: number;
  rows: number;
  /** The host this shell runs on; null for this computer. */
  hostId: string | null;
}

export type LocalProblem = Extract<LocalOpenResult, { ok: false }>['problem'];

export const LOCAL_PROBLEM_TEXT: Record<LocalProblem, string> = {
  'too-many': 'Eight terminals are open, which is as many as belayterm runs. Close one first.',
  unavailable: 'The terminal panel cannot run on this computer: its terminal part did not load.',
  failed: 'Your shell would not start.',
  'not-connected': 'Connect to the host first: its terminal opens over that connection.',
  'connection-lost': 'The host would not open a terminal, or the connection dropped.',
};

/** Where a new terminal opens: this computer, or a connected host by id and name. */
export type TerminalPlace = { hostId: string; name: string } | null;

/** A first size: the terminal measures its space and sends the real one at once. */
const FIRST = { columns: 80, rows: 24 };

/** Main refuses anything else (isTerminalSize); a hidden panel measures zero, which is not a size. */
const isSize = (columns: number, rows: number): boolean =>
  Number.isInteger(columns) && Number.isInteger(rows) && columns >= 2 && columns <= 1000 && rows >= 2 && rows <= 500;

/** The key a place's last-used tab is remembered under. */
const placeKey = (hostId: string | null): string => hostId ?? '';

export interface LocalTerminals {
  /** Every tab, wherever it runs: each keeps its terminal while it is not shown. */
  tabs: readonly LocalTab[];
  /** The tabs the panel shows now: this computer's and the current host's. */
  visibleTabs: readonly LocalTab[];
  /** The tab shown, always one of `visibleTabs`, or null. */
  activeId: string | null;
  /** The host the panel follows, or null for none. */
  hostId: string | null;
  feed: TerminalFeed;
  problem: LocalProblem | null;
  /** A shell is being started. */
  starting: boolean;
  /** Opens a terminal on this computer (no argument, or null) or on a connected host. */
  open: (where?: TerminalPlace) => Promise<void>;
  select: (id: string) => void;
  close: (id: string) => void;
  input: (id: string, data: string) => void;
  /** The active terminal's space, in cells. */
  fit: (columns: number, rows: number) => void;
  /** Follows the host the user is looking at. Opens nothing. */
  follow: (hostId: string | null) => void;
}

/** The tab to show in a place: the one last used there, else the host's own newest, else any. */
export function chooseShown(
  visible: readonly LocalTab[],
  hostId: string | null,
  wanted: readonly (string | null | undefined)[],
): string | null {
  for (const id of wanted) {
    if (id !== null && id !== undefined && visible.some((tab) => tab.id === id)) return id;
  }
  const own = hostId === null ? [] : visible.filter((tab) => tab.hostId === hostId);
  return (own[own.length - 1] ?? visible[visible.length - 1] ?? null)?.id ?? null;
}

export function useLocalTerminals(): LocalTerminals {
  const feed = useMemo(() => new TerminalFeed(), []);
  const [tabs, setTabs] = useState<readonly LocalTab[]>([]);
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [hostId, setHostId] = useState<string | null>(null);
  const [problem, setProblem] = useState<LocalProblem | null>(null);
  const opening = useRef(false);
  const [starting, setStarting] = useState(false);
  /** Per place, the tab last used there. */
  const lastUsed = useRef(new Map<string, string>());

  const visibleTabs = useMemo(() => tabs.filter((tab) => tab.hostId === null || tab.hostId === hostId), [tabs, hostId]);
  const activeId = chooseShown(visibleTabs, hostId, [chosenId, lastUsed.current.get(placeKey(hostId))]);

  const remove = useCallback(
    (id: string): void => {
      setTabs((current) => {
        const next = current.filter((tab) => tab.id !== id);
        feed.retain(new Set(next.map((tab) => tab.id)));
        return next;
      });
      setChosenId((chosen) => (chosen === id ? null : chosen));
    },
    [feed],
  );

  // A shell that exits (`exit`, Ctrl+D, a host that disconnected) closes its tab, as in VS Code.
  useEffect(
    () =>
      onLocalEvent((event) => {
        if (event.kind === 'output') {
          feed.write(event.termId, event.data);
        } else {
          remove(event.termId);
        }
      }),
    [feed, remove],
  );

  const select = useCallback(
    (id: string): void => {
      setChosenId(id);
      lastUsed.current.set(placeKey(hostId), id);
    },
    [hostId],
  );

  const hostIdRef = useRef(hostId);
  hostIdRef.current = hostId;

  const open = useCallback(
    async (where: TerminalPlace = null): Promise<void> => {
      if (opening.current) return;
      opening.current = true;
      setStarting(true);
      try {
        const result =
          where === null
            ? await localOpen(FIRST.columns, FIRST.rows)
            : await localOpenOnHost(where.hostId, FIRST.columns, FIRST.rows);
        if (!result.ok) {
          setProblem(result.problem);
          return;
        }
        setProblem(null);
        // A host's terminals are named after the host, so it is always clear where one runs.
        const base = where === null ? result.name : where.name;
        const onHost = where === null ? null : where.hostId;
        setTabs((current) => {
          const same = current.filter((tab) => tab.hostId === onHost && (tab.name === base || tab.name.startsWith(`${base} `))).length;
          const name = same === 0 ? base : `${base} ${String(same + 1)}`;
          return [...current, { id: result.termId, name, ...FIRST, hostId: onHost }];
        });
        setChosenId(result.termId);
        // Remembered for the place it was opened in, which is where the user is.
        lastUsed.current.set(placeKey(where === null ? hostIdRef.current : where.hostId), result.termId);
      } finally {
        opening.current = false;
        setStarting(false);
      }
    },
    [],
  );

  const follow = useCallback((next: string | null): void => {
    setHostId((current) => {
      if (current !== next) {
        // The new place shows what was last used there; nothing is opened.
        setChosenId(lastUsed.current.get(placeKey(next)) ?? null);
      }
      return next;
    });
  }, []);

  const close = useCallback(
    (id: string): void => {
      localClose(id);
      remove(id);
    },
    [remove],
  );

  const fit = useCallback(
    (columns: number, rows: number): void => {
      if (activeId === null || !isSize(columns, rows)) return;
      setTabs((current) =>
        current.map((tab) => (tab.id === activeId && (tab.columns !== columns || tab.rows !== rows) ? { ...tab, columns, rows } : tab)),
      );
      const tab = tabs.find((each) => each.id === activeId);
      if (tab !== undefined && (tab.columns !== columns || tab.rows !== rows)) {
        localResize(activeId, columns, rows);
      }
    },
    [activeId, tabs],
  );

  return { tabs, visibleTabs, activeId, hostId, feed, problem, starting, open, select, close, input: localInput, fit, follow };
}
