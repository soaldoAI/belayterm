// RTM F-12a: when a Test has its answer.
import { describe, expect, it } from 'vitest';
import { advanceTest, ALREADY_TEXT, OK_TEXT, startTest, TEST_GIVE_UP_MS } from '../../src/renderer/components/host-tests';
import type { Host } from '../../src/renderer/types';

const host = (state: Host['state'], reason: Host['reason'] = null): Host => ({
  id: 'web',
  alias: 'web',
  address: 'web.example.com',
  skippedMatch: false,
  user: 'alice',
  port: 22,
  jumpHosts: [],
  usesProxyCommand: false,
  keyFiles: [],
  shown: true,
  editable: false,
  adoptable: false,
  alsoInOwnConfig: false,
  cloud: null,
  state,
  reason,
  failedHop: null,
  sessions: [],
  sessionsStatus: 'not-asked',
});

describe('a host test', () => {
  it('is done at once for a host already connected', () => {
    expect(startTest(host('connected'), 0)).toEqual({ phase: 'done', ok: true, text: ALREADY_TEXT });
  });

  it('works when the host gets connected', () => {
    const test = startTest(host('idle'), 0);
    expect(advanceTest(test, host('connected'), 10)).toEqual({ phase: 'done', ok: true, text: OK_TEXT });
  });

  it('does not report the reason left over from an earlier attempt', () => {
    const before = host('failed', 'auth-rejected');
    const test = startTest(before, 0);
    expect(advanceTest(test, before, 10).phase).toBe('running');
    // Even a fresh copy of the same old state is not this attempt's answer.
    expect(advanceTest(test, host('failed', 'auth-rejected'), 10).phase).toBe('running');
  });

  it('reports this attempt\'s failure, in words, once it was seen under way', () => {
    let test = startTest(host('idle'), 0);
    test = advanceTest(test, host('connecting'), 5);
    const done = advanceTest(test, host('offline', 'refused'), 10);
    expect(done.phase).toBe('done');
    expect(done.phase === 'done' && done.ok).toBe(false);
    expect(done.phase === 'done' ? done.text : '').not.toBe('');
  });

  // Regression: Test on a host refused at once (nothing listening on its port) said nothing
  // for 45 seconds, because "connecting" and "offline" arrived in the same render and the
  // test waited to see the first. Failed the UI test on Linux, run 51601905128.
  it('answers at once when the attempt started and ended between two renders', () => {
    const before = { ...host('offline', 'refused'), attempts: 1 };
    const test = startTest(before, 0);
    const done = advanceTest(test, { ...host('offline', 'refused'), attempts: 2 }, 10);
    expect(done.phase).toBe('done');
    expect(done.phase === 'done' && done.ok).toBe(false);
    // The count still guards the old answer: no new attempt, no answer.
    expect(advanceTest(test, { ...host('offline', 'refused'), attempts: 1 }, 10).phase).toBe('running');
  });

  // Regression: a new object on every pass while connecting re-rendered Settings forever.
  it('stays the same object while nothing changes', () => {
    const seen = advanceTest(startTest(host('idle'), 0), host('connecting'), 5);
    expect(advanceTest(seen, host('connecting'), 6)).toBe(seen);
    expect(advanceTest(seen, host('idle'), 7)).toBe(seen);
  });

  it('gives an answer after the give-up time, whatever the state', () => {
    const test = startTest(host('idle'), 0);
    expect(advanceTest(test, host('idle'), TEST_GIVE_UP_MS - 1).phase).toBe('running');
    expect(advanceTest(test, host('idle'), TEST_GIVE_UP_MS + 1).phase).toBe('done');
  });
});
