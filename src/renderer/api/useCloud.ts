/**
 * RTM F-65: what the sidebar knows about each cloud server it may start and stop.
 *
 * Asked only for hosts the user switched on in Settings, once when they appear and then only
 * while a start or stop is under way (every few seconds, until EC2 says it has finished). No
 * polling otherwise: every question runs the user's `aws` CLI, which costs an API call.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { CloudProblem, CloudResult, CloudServerState, HostStateReason } from '../../shared/ipc';
import type { Host } from '../types';
import { cloudStart, cloudStatus, cloudStop } from './bridge';

export interface CloudView {
  /** EC2's last answer; null until it has given one. */
  state: CloudServerState | null;
  /** A question or a start/stop in flight. */
  busy: 'checking' | 'starting' | 'stopping' | null;
  /** Why the last question did not get an answer. Cleared by the next answer. */
  problem: CloudProblem | null;
}

export interface CloudControls {
  views: ReadonlyMap<string, CloudView>;
  start: (host: Host) => void;
  stop: (host: Host) => void;
  check: (host: Host) => void;
}

/**
 * How a connection to a stopped cloud server fails: SSM says its agent is offline, the
 * ProxyCommand gives up, or the address does not answer. Owner 2026-12-26: offer Start there,
 * not only in Settings. A host-key or sign-in failure is never one of these.
 */
const STOPPED_LOOKING: ReadonlySet<HostStateReason> = new Set<HostStateReason>([
  'proxy-aws-target-offline',
  'proxy-command-failed',
  'unreachable',
  'timed-out',
  'connection-lost',
]);

/** A cloud host whose last connection failed the way a stopped server makes it fail. */
export function mayBeStopped(host: Host): boolean {
  return (
    host.cloud !== null &&
    (host.state === 'failed' || host.state === 'offline') &&
    host.reason !== null &&
    STOPPED_LOOKING.has(host.reason)
  );
}

/** How often to ask while a server starts or stops, and for how long at most (10 minutes). */
export const CLOUD_POLL_MS = 5_000;
const MAX_POLLS = 120;

export function useCloud(hosts: readonly Host[]): CloudControls {
  const [views, setViews] = useState<ReadonlyMap<string, CloudView>>(new Map());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const pending = timers.current;
    return () => {
      mounted.current = false;
      for (const timer of pending.values()) {
        clearTimeout(timer);
      }
      pending.clear();
    };
  }, []);

  const update = useCallback((id: string, change: Partial<CloudView>): void => {
    if (!mounted.current) {
      return;
    }
    setViews((previous) => {
      const next = new Map(previous);
      next.set(id, { state: null, busy: null, problem: null, ...previous.get(id), ...change });
      return next;
    });
  }, []);

  const answer = useCallback(
    (id: string, result: CloudResult, busy: CloudView['busy'] = null): void => {
      update(id, result.ok ? { state: result.state, problem: null, busy } : { problem: result.problem, busy: null });
    },
    [update],
  );

  /** Asks until EC2 reports `until`, a problem, or the time is up. */
  const follow = useCallback(
    (id: string, until: CloudServerState, busy: 'starting' | 'stopping', polls = 0): void => {
      clearTimeout(timers.current.get(id));
      timers.current.set(
        id,
        setTimeout(() => {
          void cloudStatus(id).then((result) => {
            const done = !result.ok || result.state === until || polls + 1 >= MAX_POLLS;
            answer(id, result, done ? null : busy);
            if (!done) {
              follow(id, until, busy, polls + 1);
            } else {
              timers.current.delete(id);
            }
          });
        }, CLOUD_POLL_MS),
      );
    },
    [answer],
  );

  const check = useCallback(
    (host: Host): void => {
      update(host.id, { busy: 'checking' });
      void cloudStatus(host.id).then((result) => answer(host.id, result));
    },
    [answer, update],
  );

  // A host switched on is asked once; one switched off is forgotten, with any question for it.
  const enabledIds = hosts.filter((host) => host.cloud?.enabled === true).map((host) => host.id).join('\n');
  useEffect(() => {
    const enabled = new Set(enabledIds === '' ? [] : enabledIds.split('\n'));
    for (const [id, timer] of timers.current) {
      if (!enabled.has(id)) {
        clearTimeout(timer);
        timers.current.delete(id);
      }
    }
    setViews((previous) => new Map([...previous].filter(([id]) => enabled.has(id))));
    for (const id of enabled) {
      if (!views.has(id)) {
        update(id, { busy: 'checking' });
        void cloudStatus(id).then((result) => answer(id, result));
      }
    }
    // `views` is read for "asked before?" only; listing it would ask again on every answer.
  }, [enabledIds, answer, update]);

  // A switched-on host whose connection just failed as a stopped server's does is asked again,
  // so Start server shows where the user is looking. Once per failure, not on every render.
  const failedIds = hosts.filter((host) => host.cloud?.enabled === true && mayBeStopped(host)).map((host) => host.id).join('\n');
  const askedForFailure = useRef(new Set<string>());
  useEffect(() => {
    const failed = new Set(failedIds === '' ? [] : failedIds.split('\n'));
    for (const id of askedForFailure.current) {
      if (!failed.has(id)) askedForFailure.current.delete(id);
    }
    for (const id of failed) {
      if (!askedForFailure.current.has(id) && views.has(id) && views.get(id)?.busy === null) {
        askedForFailure.current.add(id);
        update(id, { busy: 'checking' });
        void cloudStatus(id).then((result) => answer(id, result));
      }
    }
    // As above: `views` is read, not followed.
  }, [failedIds, answer, update]);

  const start = useCallback(
    (host: Host): void => {
      update(host.id, { busy: 'starting', problem: null });
      void cloudStart(host.id).then((result) => {
        answer(host.id, result, result.ok && result.state !== 'running' ? 'starting' : null);
        if (result.ok && result.state !== 'running') {
          follow(host.id, 'running', 'starting');
        }
      });
    },
    [answer, follow, update],
  );

  const stop = useCallback(
    (host: Host): void => {
      update(host.id, { busy: 'stopping', problem: null });
      void cloudStop(host.id).then((result) => {
        if (!result.ok && result.problem === 'cancelled') {
          update(host.id, { busy: null });
          return;
        }
        answer(host.id, result, result.ok && result.state !== 'stopped' ? 'stopping' : null);
        if (result.ok && result.state !== 'stopped') {
          follow(host.id, 'stopped', 'stopping');
        }
      });
    },
    [answer, follow, update],
  );

  return { views, start, stop, check };
}

/** In words, for the sidebar. */
export const CLOUD_PROBLEM_TEXT: Readonly<Record<CloudProblem, string>> = {
  'cli-missing': 'The AWS CLI is not installed on this computer.',
  'profile-missing': 'The AWS profile this host names is not set up on this computer (aws configure).',
  'no-credentials': 'The AWS CLI has no sign-in on this computer. Run aws configure, or aws sso login.',
  'no-region': 'This host names no AWS region, and the AWS CLI has none set. Add --region to its ProxyCommand, or run aws configure.',
  expired: 'Your AWS sign-in has expired. Run aws sso login, then try again.',
  denied: 'AWS refused: your sign-in may not start, stop or see this server.',
  'not-found': 'AWS has no server with this instance id in that region.',
  'wrong-state': 'The server cannot do that right now. Wait a moment and try again.',
  network: 'Could not reach AWS. Check your internet connection.',
  timeout: 'The AWS CLI did not answer in time.',
  failed: 'The AWS CLI could not do it.',
  'not-enabled': 'Start/Stop is off for this host. Switch it on in Settings.',
  cancelled: '',
};

/** The server's state in words: "stopped", "starting…". Null when there is nothing to say. */
export function cloudStateText(view: CloudView | undefined): string | null {
  if (view === undefined) {
    return null;
  }
  if (view.busy === 'starting') {
    return 'server starting…';
  }
  if (view.busy === 'stopping') {
    return 'server stopping…';
  }
  switch (view.state) {
    case 'pending':
      return 'server starting…';
    case 'running':
      return 'server running';
    case 'stopping':
    case 'shutting-down':
      return 'server stopping…';
    case 'stopped':
      return 'server stopped';
    case 'terminated':
      return 'server terminated';
    case null:
      return view.busy === 'checking' ? 'checking server…' : null;
  }
}
