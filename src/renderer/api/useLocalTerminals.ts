/**
 * The terminal panel's tabs: shells on this computer (owner 2026-12-26). Main starts each one
 * and hands back an id; this keeps the ids, their names and sizes, and routes what they print
 * to their terminals through a feed of their own, as the session's tabs do (feed.ts).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { LocalOpenResult } from '../../shared/ipc';
import { TerminalFeed } from '../terminal/feed';
import { localClose, localInput, localOpen, localResize, onLocalEvent } from './bridge';

export interface LocalTab {
  id: string;
  name: string;
  columns: number;
  rows: number;
}

export type LocalProblem = Extract<LocalOpenResult, { ok: false }>['problem'];

export const LOCAL_PROBLEM_TEXT: Record<LocalProblem, string> = {
  'too-many': 'Eight terminals are open, which is as many as belayterm runs. Close one first.',
  unavailable: 'The terminal panel cannot run on this computer: its terminal part did not load.',
  failed: 'Your shell would not start.',
};

/** A first size: the terminal measures its space and sends the real one at once. */
const FIRST = { columns: 80, rows: 24 };

/** Main refuses anything else (isTerminalSize); a hidden panel measures zero, which is not a size. */
const isSize = (columns: number, rows: number): boolean =>
  Number.isInteger(columns) && Number.isInteger(rows) && columns >= 2 && columns <= 1000 && rows >= 2 && rows <= 500;

export interface LocalTerminals {
  tabs: readonly LocalTab[];
  activeId: string | null;
  feed: TerminalFeed;
  problem: LocalProblem | null;
  /** A shell is being started. */
  starting: boolean;
  open: () => Promise<void>;
  select: (id: string) => void;
  close: (id: string) => void;
  input: (id: string, data: string) => void;
  /** The active terminal's space, in cells. */
  fit: (columns: number, rows: number) => void;
}

export function useLocalTerminals(): LocalTerminals {
  const feed = useMemo(() => new TerminalFeed(), []);
  const [tabs, setTabs] = useState<readonly LocalTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [problem, setProblem] = useState<LocalProblem | null>(null);
  const opening = useRef(false);
  const [starting, setStarting] = useState(false);

  const remove = useCallback(
    (id: string): void => {
      setTabs((current) => {
        const next = current.filter((tab) => tab.id !== id);
        feed.retain(new Set(next.map((tab) => tab.id)));
        setActiveId((active) => {
          if (active !== id) return active;
          const at = current.findIndex((tab) => tab.id === id);
          return (next[Math.min(at, next.length - 1)] ?? null)?.id ?? null;
        });
        return next;
      });
    },
    [feed],
  );

  // A shell that exits (`exit`, Ctrl+D) closes its tab, as in VS Code and Cursor.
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

  const open = useCallback(async (): Promise<void> => {
    if (opening.current) return;
    opening.current = true;
    setStarting(true);
    try {
      const result = await localOpen(FIRST.columns, FIRST.rows);
      if (!result.ok) {
        setProblem(result.problem);
        return;
      }
      setProblem(null);
      setTabs((current) => {
        const same = current.filter((tab) => tab.name === result.name || tab.name.startsWith(`${result.name} `)).length;
        const name = same === 0 ? result.name : `${result.name} ${String(same + 1)}`;
        return [...current, { id: result.termId, name, ...FIRST }];
      });
      setActiveId(result.termId);
    } finally {
      opening.current = false;
      setStarting(false);
    }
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

  return { tabs, activeId, feed, problem, starting, open, select: setActiveId, close, input: localInput, fit };
}
