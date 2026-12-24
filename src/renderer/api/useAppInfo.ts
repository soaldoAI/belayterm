/** Fetches `app:getInfo` once, and reports *why* it has nothing when it has nothing. */

import { useEffect, useState } from 'react';
import type { AppInfo } from '../../shared/ipc';
import { getBelaytermApi } from './bridge';

export type AppInfoState =
  | { status: 'loading' }
  /** No preload bridge at all — almost always `vite dev` in a plain browser. */
  | { status: 'unavailable' }
  | { status: 'error'; message: string }
  | { status: 'ready'; info: AppInfo };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useAppInfo(): AppInfoState {
  const [state, setState] = useState<AppInfoState>(() =>
    getBelaytermApi() === undefined ? { status: 'unavailable' } : { status: 'loading' },
  );

  useEffect(() => {
    const api = getBelaytermApi();
    if (api === undefined) {
      return;
    }
    // StrictMode runs effects twice in development; the flag keeps the second mount from
    // resolving into an unmounted tree.
    let cancelled = false;
    api.getInfo().then(
      (info) => {
        if (!cancelled) {
          setState({ status: 'ready', info });
        }
      },
      (error: unknown) => {
        if (!cancelled) {
          setState({ status: 'error', message: describe(error) });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  return state;
}
