/**
 * The per-host state machine: idle → connecting → connected, or → failed / offline.
 *
 * No SSH here on purpose. The connector is a stand-in the test resolves by hand, because the
 * subject is the ORDER of things — in particular what happens when the user changes their
 * mind while an attempt is still in flight. The real transport is exercised against a real
 * sshd in test/integration/.
 */
import { describe, expect, it } from 'vitest';

import type { HostStatus } from '@shared/ipc';

import {
  ConnectionManager,
  RECONNECT_DELAYS_MS,
  RECONNECT_GIVE_UP_MS,
  type Clock,
} from '../../src/main/ssh/connection-manager';
import { ConnectFailure, type OpenConnection } from '../../src/main/ssh/transport';

interface Attempt {
  id: string;
  signal: AbortSignal;
  succeed(): FakeConnection;
  fail(error: unknown): void;
}

interface FakeConnection extends OpenConnection {
  closed: boolean;
  drop(): void;
}

/** Time that moves only when a test says so. */
interface FakeClock extends Clock {
  /** Timers still waiting, soonest first. */
  pending(): number[];
  /** Moves time on, running every timer that falls due. */
  advance(ms: number): void;
}

function fakeClock(): FakeClock {
  let time = 1_000_000;
  let next = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => time,
    setTimer(run, ms) {
      const id = next++;
      timers.set(id, { at: time + ms, run });
      return id;
    },
    clearTimer(handle) {
      timers.delete(handle as number);
    },
    pending: () => [...timers.values()].map((timer) => timer.at - time).sort((a, b) => a - b),
    advance(ms) {
      const until = time + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        time = due[1].at;
        due[1].run();
      }
      time = until;
    },
  };
}

function harness(clock: Clock = fakeClock()): {
  manager: ConnectionManager;
  attempts: Attempt[];
  seen: string[];
  settle: () => Promise<void>;
} {
  const attempts: Attempt[] = [];
  const seen: string[] = [];
  const manager = new ConnectionManager(
    (id, signal) =>
      new Promise<OpenConnection>((resolve, reject) => {
        attempts.push({
          id,
          signal,
          succeed() {
            let lost: (() => void) | undefined;
            const connection: FakeConnection = {
              closed: false,
              close() {
                connection.closed = true;
              },
              onLost(listener) {
                lost = listener;
              },
              drop() {
                lost?.();
              },
              run: () => Promise.reject(new Error('not used here')),
              openChannel: () => Promise.reject(new Error('not used here')),
              openShell: () => Promise.reject(new Error('not used here')),
              runWithInput: () => Promise.reject(new Error('not used here')),
            };
            resolve(connection);
            return connection;
          },
          fail: reject,
        });
      }),
    (id: string, status: HostStatus) => {
      seen.push(`${id}:${status.state}${status.reason === null ? '' : `(${status.reason})`}`);
    },
    clock,
  );
  // Two turns: one for the connector's promise, one for the manager's reaction to it.
  const settle = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };
  return { manager, attempts, seen, settle };
}

describe('connecting', () => {
  it('starts idle, without announcing it', () => {
    const { manager, seen } = harness();
    expect(manager.status('web')).toEqual({ state: 'idle', reason: null, failedHop: null });
    expect(seen).toEqual([]);
  });

  it('goes connecting, then connected', async () => {
    const { manager, attempts, seen, settle } = harness();
    manager.connect('web');
    expect(seen).toEqual(['web:connecting']);
    attempts[0]?.succeed();
    await settle();
    expect(seen).toEqual(['web:connecting', 'web:connected']);
  });

  it('opens one connection per host however many times it is asked', async () => {
    const { manager, attempts, settle } = harness();
    manager.connect('web');
    manager.connect('web');
    expect(attempts).toHaveLength(1);
    attempts[0]?.succeed();
    await settle();
    manager.connect('web');
    expect(attempts).toHaveLength(1);
  });

  it('keeps hosts independent', async () => {
    const { manager, attempts, settle } = harness();
    manager.connect('web');
    manager.connect('db');
    attempts[1]?.succeed();
    await settle();
    expect(manager.status('web').state).toBe('connecting');
    expect(manager.status('db').state).toBe('connected');
  });
});

describe('an attempt that does not succeed', () => {
  it('reports the failure it was given, hop included', async () => {
    const { manager, attempts, settle } = harness();
    manager.connect('inner');
    attempts[0]?.fail(new ConnectFailure('failed', 'host-key-changed', 'bastion'));
    await settle();
    expect(manager.status('inner')).toEqual({
      state: 'failed',
      reason: 'host-key-changed',
      failedHop: 'bastion',
    });
  });

  it('reports offline as offline, not as failed', async () => {
    const { manager, attempts, settle } = harness();
    manager.connect('web');
    attempts[0]?.fail(new ConnectFailure('offline', 'refused', null));
    await settle();
    expect(manager.status('web').state).toBe('offline');
  });

  it('reduces an unexpected error to a code, and forwards none of its text', async () => {
    const { manager, attempts, seen, settle } = harness();
    manager.connect('web');
    // What a library error looks like: an address and a username in the message.
    attempts[0]?.fail(new Error('connect ECONNREFUSED 10.0.0.11:22 as alice'));
    await settle();
    expect(manager.status('web')).toEqual({ state: 'failed', reason: 'protocol-error', failedHop: null });
    expect(JSON.stringify([manager.status('web'), seen])).not.toMatch(/10\.0\.0\.11|alice|ECONNREFUSED/);
  });

  it('can be retried', async () => {
    const { manager, attempts, settle } = harness();
    manager.connect('web');
    attempts[0]?.fail(new ConnectFailure('offline', 'timed-out', null));
    await settle();
    manager.connect('web');
    expect(attempts).toHaveLength(2);
    expect(manager.status('web').state).toBe('connecting');
  });
});

describe('disconnecting', () => {
  it('closes the connection and returns to idle', async () => {
    const { manager, attempts, settle } = harness();
    manager.connect('web');
    const connection = attempts[0]?.succeed();
    await settle();
    manager.disconnect('web');
    expect(connection?.closed).toBe(true);
    expect(manager.status('web').state).toBe('idle');
  });

  it('aborts an attempt that is still in flight', () => {
    const { manager, attempts } = harness();
    manager.connect('web');
    manager.disconnect('web');
    expect(attempts[0]?.signal.aborted).toBe(true);
    expect(manager.status('web').state).toBe('idle');
  });

  it('closes a connection that arrives after the user gave up on it', async () => {
    // The race that leaks a live, authenticated connection nobody can see: disconnect lands
    // first, the handshake completes second. The late connection must be shut, not adopted.
    const { manager, attempts, seen, settle } = harness();
    manager.connect('web');
    manager.disconnect('web');
    const late = attempts[0]?.succeed();
    await settle();
    expect(late?.closed).toBe(true);
    expect(manager.status('web').state).toBe('idle');
    expect(seen).toEqual(['web:connecting', 'web:idle']);
  });

  it('ignores a failure that arrives after the user gave up on it', async () => {
    const { manager, attempts, settle } = harness();
    manager.connect('web');
    manager.disconnect('web');
    attempts[0]?.fail(new ConnectFailure('failed', 'auth-rejected', null));
    await settle();
    expect(manager.status('web').state).toBe('idle');
  });

  it('does not let a stale attempt overwrite the one that replaced it', async () => {
    const { manager, attempts, settle } = harness();
    manager.connect('web');
    manager.disconnect('web');
    manager.connect('web');
    attempts[0]?.fail(new ConnectFailure('failed', 'auth-rejected', null));
    await settle();
    expect(manager.status('web').state).toBe('connecting');
    attempts[1]?.succeed();
    await settle();
    expect(manager.status('web').state).toBe('connected');
  });

  it('closes everything on shutdown', async () => {
    const { manager, attempts, settle } = harness();
    manager.connect('web');
    manager.connect('db');
    const first = attempts[0]?.succeed();
    await settle();
    manager.disconnectAll();
    expect(first?.closed).toBe(true);
    expect(attempts[1]?.signal.aborted).toBe(true);
    expect(manager.status('web').state).toBe('idle');
    expect(manager.status('db').state).toBe('idle');
  });
});

describe('a connection that drops', () => {
  it('becomes offline, not idle — the user did not ask for it — and says it is reconnecting', async () => {
    const { manager, attempts, settle } = harness();
    manager.connect('web');
    const connection = attempts[0]?.succeed();
    await settle();
    connection?.drop();
    expect(manager.status('web')).toEqual({ state: 'offline', reason: 'reconnecting', failedHop: null });
  });

  it('says nothing if the user had already disconnected', async () => {
    const { manager, attempts, seen, settle } = harness();
    manager.connect('web');
    const connection = attempts[0]?.succeed();
    await settle();
    manager.disconnect('web');
    connection?.drop();
    expect(seen.at(-1)).toBe('web:idle');
  });
});

describe('a host that leaves the config', () => {
  it('has its connection closed without a state being announced for it', async () => {
    const { manager, attempts, seen, settle } = harness();
    manager.connect('web');
    const connection = attempts[0]?.succeed();
    await settle();
    const before = seen.length;
    manager.forget('web');
    expect(connection?.closed).toBe(true);
    expect(seen).toHaveLength(before);
    expect(manager.ids()).toEqual([]);
  });
});

describe('reconnecting by itself (DESIGN §8 phase 7f)', () => {
  async function droppedHost(): Promise<{ clock: FakeClock } & ReturnType<typeof harness>> {
    const clock = fakeClock();
    const h = harness(clock);
    h.manager.connect('web');
    const connection = h.attempts[0]?.succeed();
    await h.settle();
    connection?.drop();
    return { clock, ...h };
  }
  const offline = (): ConnectFailure => new ConnectFailure('offline', 'timed-out', null);

  it('tries again after a short wait, and is connected again', async () => {
    const { clock, manager, attempts, seen, settle } = await droppedHost();
    expect(clock.pending()).toEqual([RECONNECT_DELAYS_MS[0]]);
    clock.advance(RECONNECT_DELAYS_MS[0] ?? 0);
    expect(attempts).toHaveLength(2);
    attempts[1]?.succeed();
    await settle();
    expect(seen).toEqual(['web:connecting', 'web:connected', 'web:offline(reconnecting)', 'web:connecting', 'web:connected']);
    expect(manager.connection('web')).not.toBeNull();
    expect(clock.pending()).toEqual([]);
  });

  it('waits longer each time the network is still not there, then once a minute', async () => {
    const { clock, attempts, settle } = await droppedHost();
    const waits: number[] = [];
    for (let tries = 1; tries <= 7; tries += 1) {
      waits.push(clock.pending()[0] ?? -1);
      clock.advance(clock.pending()[0] ?? 0);
      attempts[tries]?.fail(offline());
      await settle();
    }
    expect(waits).toEqual([2_000, 5_000, 10_000, 30_000, 60_000, 60_000, 60_000]);
  });

  it('stops at once on a refusal — a changed host key is never retried (CLAUDE.md rule 5)', async () => {
    const { clock, manager, attempts, settle } = await droppedHost();
    clock.advance(clock.pending()[0] ?? 0);
    attempts[1]?.fail(new ConnectFailure('failed', 'host-key-changed', null));
    await settle();
    expect(manager.status('web')).toEqual({ state: 'failed', reason: 'host-key-changed', failedHop: null });
    expect(clock.pending()).toEqual([]);
    clock.advance(RECONNECT_GIVE_UP_MS);
    expect(attempts).toHaveLength(2);
  });

  it('stops on a rejected key too', async () => {
    const { clock, manager, attempts, settle } = await droppedHost();
    clock.advance(clock.pending()[0] ?? 0);
    attempts[1]?.fail(new ConnectFailure('failed', 'auth-rejected', null));
    await settle();
    expect(manager.status('web').reason).toBe('auth-rejected');
    expect(clock.pending()).toEqual([]);
  });

  it('keeps at it through a ProxyCommand that fails while the network comes back (an SSM host)', async () => {
    const { clock, manager, attempts, settle } = await droppedHost();
    clock.advance(clock.pending()[0] ?? 0);
    attempts[1]?.fail(new ConnectFailure('failed', 'proxy-command-failed', null));
    await settle();
    expect(manager.status('web').reason).toBe('reconnecting');
    expect(clock.pending()).toHaveLength(1);
  });

  it('gives up after RECONNECT_GIVE_UP_MS and says the connection was lost', async () => {
    const { clock, manager, attempts, settle } = await droppedHost();
    for (let tries = 1; clock.pending().length > 0 && tries < 100; tries += 1) {
      clock.advance(clock.pending()[0] ?? 0);
      attempts[tries]?.fail(offline());
      await settle();
    }
    expect(manager.status('web')).toEqual({ state: 'offline', reason: 'connection-lost', failedHop: null });
    expect(clock.pending()).toEqual([]);
    // 2 + 5 + 10 + 30 s, then one a minute while the next would still be inside 15 minutes:
    // 4 + 14 tries.
    expect(attempts.length - 1).toBe(18);
  });

  it('tries at once when the computer wakes, not at its timer', async () => {
    const { clock, manager, attempts } = await droppedHost();
    clock.advance(1_000);
    manager.wake();
    expect(attempts).toHaveLength(2);
    expect(manager.status('web').state).toBe('connecting');
    expect(clock.pending()).toEqual([]);
  });

  it('waking touches nothing that is not reconnecting', async () => {
    const { manager, attempts, settle } = harness();
    manager.connect('web');
    attempts[0]?.succeed();
    manager.connect('db');
    attempts[1]?.fail(offline());
    await settle();
    manager.wake();
    expect(attempts).toHaveLength(2);
  });

  it('Disconnect stops it trying', async () => {
    const { clock, manager, attempts, seen } = await droppedHost();
    manager.disconnect('web');
    expect(seen.at(-1)).toBe('web:idle');
    expect(clock.pending()).toEqual([]);
    clock.advance(RECONNECT_GIVE_UP_MS);
    expect(attempts).toHaveLength(1);
  });

  it('Connect tries now, and the timer goes', async () => {
    const { clock, manager, attempts } = await droppedHost();
    manager.connect('web');
    expect(attempts).toHaveLength(2);
    expect(clock.pending()).toEqual([]);
  });

  it('a host that leaves the config stops being tried', async () => {
    const { clock, manager, attempts } = await droppedHost();
    manager.forget('web');
    clock.advance(RECONNECT_GIVE_UP_MS);
    expect(attempts).toHaveLength(1);
  });

  it('never retries a host that was not connected to begin with', async () => {
    const clock = fakeClock();
    const { manager, attempts, settle } = harness(clock);
    manager.connect('web');
    attempts[0]?.fail(offline());
    await settle();
    expect(manager.status('web').reason).toBe('timed-out');
    expect(clock.pending()).toEqual([]);
  });
});
