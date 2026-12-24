/**
 * One connection per host, and the state machine DESIGN §8 phase 2 asks the sidebar to show:
 * idle → connecting → connected, or → failed / offline.
 *
 * Knows nothing about SSH. It is handed a `connect` function and reports what became of each
 * attempt, which is what lets the transitions be tested without a network.
 *
 * Reconnecting (DESIGN §8 phase 7f): a connection that was up and DROPPED — a laptop asleep,
 * Wi-Fi gone — is tried again on its own: after RECONNECT_DELAYS_MS, at once when the computer
 * wakes, for up to RECONNECT_GIVE_UP_MS. Only while what goes wrong looks like the network
 * (offline). A refusal — a host key, a key, a ProxyCommand — stops it at once and is shown as
 * it always is: those need the user, and retrying a changed host key would be exactly the
 * quiet persistence CLAUDE.md rule 5 forbids. Every attempt is a full, verified connect.
 */
import type { HostStatus } from '../../shared/ipc.js';
import { ConnectFailure, type OpenConnection } from './transport.js';

export type Connector = (id: string, signal: AbortSignal) => Promise<OpenConnection>;

const IDLE: HostStatus = { state: 'idle', reason: null, failedHop: null };
const RECONNECTING: HostStatus = { state: 'offline', reason: 'reconnecting', failedHop: null };

/** Waits between tries: quick at first, for a blip; then once a minute. The last one repeats. */
export const RECONNECT_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000, 30_000, 60_000];
/** Then it stops and says the connection was lost, as before. A laptop shut for the night stays shut. */
export const RECONNECT_GIVE_UP_MS = 15 * 60_000;

export interface Clock {
  now(): number;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Retry {
  since: number;
  tries: number;
  timer: unknown;
}

interface Slot {
  status: HostStatus;
  /** Bumped by every connect and disconnect, so a late result can tell it is stale. */
  attempt: number;
  abort: AbortController | null;
  connection: OpenConnection | null;
  /** Set while a dropped connection is being tried again on its own. */
  retry: Retry | null;
}

export class ConnectionManager {
  private readonly slots = new Map<string, Slot>();

  constructor(
    private readonly connector: Connector,
    private readonly onChange: (id: string, status: HostStatus) => void,
    private readonly clock: Clock = realClock,
  ) {}

  status(id: string): HostStatus {
    return this.slots.get(id)?.status ?? IDLE;
  }

  /**
   * A no-op while an attempt is in flight or a connection is up: one host, one connection.
   * Asked by the user while reconnecting, it tries at once, and the retrying stops.
   */
  connect(id: string): void {
    const slot = this.slot(id);
    if (slot.status.state === 'connecting' || slot.status.state === 'connected') {
      return;
    }
    this.stopRetrying(slot);
    this.start(id, slot);
  }

  /** The computer woke: every dropped connection being retried is tried now, not at its timer. */
  wake(): void {
    for (const [id, slot] of this.slots) {
      if (slot.retry !== null && slot.status.state !== 'connecting') {
        this.clock.clearTimer(slot.retry.timer);
        slot.retry.timer = null;
        this.retryNow(id, slot);
      }
    }
  }

  private start(id: string, slot: Slot): void {
    const attempt = (slot.attempt += 1);
    const abort = new AbortController();
    slot.abort = abort;
    this.set(id, slot, { state: 'connecting', reason: null, failedHop: null });

    const isCurrent = (): boolean => this.slots.get(id) === slot && slot.attempt === attempt;

    this.connector(id, abort.signal).then(
      (connection) => {
        if (!isCurrent()) {
          // The user disconnected while this was in flight. Honour that.
          connection.close();
          return;
        }
        slot.abort = null;
        slot.connection = connection;
        slot.retry = null;
        this.set(id, slot, { state: 'connected', reason: null, failedHop: null });
        connection.onLost(() => {
          if (isCurrent()) {
            slot.connection = null;
            slot.retry = { since: this.clock.now(), tries: 0, timer: null };
            this.scheduleRetry(id, slot);
          }
        });
      },
      (error: unknown) => {
        if (!isCurrent()) {
          return;
        }
        slot.abort = null;
        // Anything that is not a ConnectFailure is a bug in the connector. It is reported
        // as a failure with no detail rather than by forwarding a message we did not write.
        const status: HostStatus =
          error instanceof ConnectFailure ? error.status : { state: 'failed', reason: 'protocol-error', failedHop: null };
        if (slot.retry !== null && (status.state === 'offline' || (status.reason === 'proxy-command-failed' || status.reason === 'proxy-aws-target-offline'))) {
          // Still looks like the network: keep at it. A ProxyCommand (an AWS SSM session, say)
          // fails this way too while the network is coming back after sleep.
          this.scheduleRetry(id, slot);
          return;
        }
        // A refusal needs the user, never another try (CLAUDE.md rule 5 for host keys).
        slot.retry = null;
        this.set(id, slot, status);
      },
    );
  }

  private scheduleRetry(id: string, slot: Slot): void {
    const retry = slot.retry;
    if (retry === null) {
      return;
    }
    const delay = RECONNECT_DELAYS_MS[Math.min(retry.tries, RECONNECT_DELAYS_MS.length - 1)] ?? 60_000;
    if (this.clock.now() + delay - retry.since > RECONNECT_GIVE_UP_MS) {
      slot.retry = null;
      this.set(id, slot, { state: 'offline', reason: 'connection-lost', failedHop: null });
      return;
    }
    this.set(id, slot, RECONNECTING);
    retry.timer = this.clock.setTimer(() => {
      retry.timer = null;
      if (this.slots.get(id) === slot && slot.retry === retry) {
        this.retryNow(id, slot);
      }
    }, delay);
  }

  private retryNow(id: string, slot: Slot): void {
    if (slot.retry === null) {
      return;
    }
    slot.retry.tries += 1;
    this.start(id, slot);
  }

  private stopRetrying(slot: Slot): void {
    if (slot.retry !== null) {
      this.clock.clearTimer(slot.retry.timer);
      slot.retry = null;
    }
  }

  disconnect(id: string): void {
    const slot = this.slots.get(id);
    if (slot === undefined) {
      return;
    }
    slot.attempt += 1;
    this.stopRetrying(slot);
    slot.abort?.abort();
    slot.abort = null;
    slot.connection?.close();
    slot.connection = null;
    if (slot.status.state !== 'idle') {
      this.set(id, slot, IDLE);
    }
  }

  /** Drops a host that is no longer in the config, without announcing a state for it. */
  forget(id: string): void {
    const slot = this.slots.get(id);
    if (slot !== undefined) {
      slot.attempt += 1;
      this.stopRetrying(slot);
      slot.abort?.abort();
      slot.connection?.close();
      this.slots.delete(id);
    }
  }

  /** The open connection to `id`, or null unless it is connected right now. */
  connection(id: string): OpenConnection | null {
    const slot = this.slots.get(id);
    return slot?.status.state === 'connected' ? slot.connection : null;
  }

  ids(): string[] {
    return [...this.slots.keys()];
  }

  disconnectAll(): void {
    for (const id of this.ids()) {
      this.disconnect(id);
    }
  }

  private slot(id: string): Slot {
    let slot = this.slots.get(id);
    if (slot === undefined) {
      slot = { status: IDLE, attempt: 0, abort: null, connection: null, retry: null };
      this.slots.set(id, slot);
    }
    return slot;
  }

  private set(id: string, slot: Slot, status: HostStatus): void {
    slot.status = status;
    this.onChange(id, status);
  }
}
