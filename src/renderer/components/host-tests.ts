/**
 * Settings → Connections: Test (RTM F-12a). A test connects through the same path the sidebar
 * uses, reads the outcome from the host's state, and disconnects again if the host was not
 * connected before. Nothing new crosses to main: it is connect and disconnect, by id.
 *
 * Pure, so the rules for "when is the answer in" are tested without a window.
 */
import { describeReason, HOST_STATE_LABEL } from '../hostStatus';
import type { Host } from '../types';

export type HostTest =
  | {
      phase: 'running';
      /** The host as it was when the test started: an answer must come from a later state. */
      before: Host;
      sawConnecting: boolean;
      startedAt: number;
    }
  | { phase: 'done'; ok: boolean; text: string };

/** Hosts tested at once by Test all, so an agent that asks per key is not asked twelve times at once. */
export const TEST_CONCURRENCY = 3;
/** Longer than the connection's own timeouts; past it, whatever the state says is the answer. */
export const TEST_GIVE_UP_MS = 45_000;

export const OK_TEXT = 'Works: logged in, and out again';
export const ALREADY_TEXT = 'Works: connected now';

export function startTest(host: Host, now: number): HostTest {
  return host.state === 'connected'
    ? { phase: 'done', ok: true, text: ALREADY_TEXT }
    : { phase: 'running', before: host, sawConnecting: false, startedAt: now };
}

/**
 * The test after the host changed: still running, or done with the outcome in words. A
 * failure counts only once the attempt was seen under way, so the reason left over from an
 * earlier attempt is never reported as this one's.
 */
export function advanceTest(test: HostTest, host: Host, now: number): HostTest {
  if (test.phase === 'done') {
    return test;
  }
  if (host.state === 'connecting') {
    // The same object when nothing changed: the caller re-renders on a new one, and a new one
    // on every pass would never stop.
    return test.sawConnecting ? test : { ...test, sawConnecting: true };
  }
  if (host.state === 'connected' && host !== test.before) {
    return { phase: 'done', ok: true, text: OK_TEXT };
  }
  const settled = host.state === 'failed' || host.state === 'offline';
  // A refusal on the same machine can start and end between two renders: the count says an
  // attempt happened even when "connecting" was never on screen.
  const attempted = test.sawConnecting || (host.attempts ?? 0) > (test.before.attempts ?? 0);
  if ((settled && attempted) || now - test.startedAt > TEST_GIVE_UP_MS) {
    return { phase: 'done', ok: false, text: describeReason(host) ?? HOST_STATE_LABEL[host.state] };
  }
  return test;
}
