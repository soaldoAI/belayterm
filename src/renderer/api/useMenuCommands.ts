/**
 * The single subscription to main-process menu commands.
 *
 * One subscription for the whole app, mounted once: `onMenuCommand` returns an unsubscriber
 * and nothing else, so a second subscriber in a second component would be a second thing to
 * remember to tear down, and a missed teardown here means a menu command running against a
 * dead closure.
 */

import { useEffect, useRef } from 'react';
import type { MainEvent } from '../../shared/ipc';
import { subscribeToMenuCommands } from './bridge';

export function useMenuCommands(handler: (command: MainEvent) => void): void {
  /*
   * The handler closes over current state and so changes on every render, but the
   * subscription must not: tearing it down and rebuilding it on each render leaves a gap in
   * which a pushed command lands on nobody, and a dropped `menu:closeRequest` is a window
   * that will not close. A ref keeps the subscription stable and the handler fresh.
   */
  const handlerRef = useRef(handler);
  useEffect(() => {
    handlerRef.current = handler;
  });

  useEffect(() => {
    const unsubscribe = subscribeToMenuCommands((command) => {
      handlerRef.current(command);
    });
    // The contract returns the unsubscriber precisely so this can be the cleanup directly.
    // `undefined` means this build has no menu route at all, which is a no-op, not an error.
    return unsubscribe;
  }, []);
}
