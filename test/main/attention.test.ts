/**
 * Needs attention's notifications (owner 2026-12-27): only changes are reported, never the
 * state a host happens to be in when it connects, and never the same thing twice in a row.
 */
import { describe, expect, it } from 'vitest';

import type { AgentStatus, SessionListResult } from '../../src/shared/ipc';
import { AttentionWatch, kindOf, notificationText, REPEAT_AFTER_MS } from '../../src/main/attention';

function listing(...windows: (AgentStatus | null)[]): SessionListResult {
  return {
    ok: true,
    sessions: [
      {
        id: '$1',
        name: 'agents',
        windows: windows.length,
        attachedClients: 0,
        createdAt: 0,
        lastActivityAt: 0,
        folder: null,
        agentStatus: null,
        windowStatuses: windows.map((status, i) => ({ windowId: `@${String(i + 1)}`, status })),
      },
    ],
  };
}

describe('what a change means', () => {
  it.each([
    ['running', 'awaiting-you', 'awaiting'],
    [null, 'awaiting-you', 'awaiting'],
    ['running', 'failed', 'failed'],
    ['running', 'idle-shell', 'done'],
    ['running', 'finished', 'done'],
    ['running', 'stopped', 'stopped'],
    ['awaiting-you', 'stopped', null],
    ['stopped', 'awaiting-you', 'awaiting'],
    [undefined, 'stopped', null],
    ['idle-shell', 'running', null],
    ['awaiting-you', 'awaiting-you', null],
    ['idle-shell', 'finished', null],
    [undefined, 'awaiting-you', null],
  ] as const)('%s → %s is %s', (before, after, kind) => {
    expect(kindOf(before, after)).toBe(kind);
  });
});

describe('watching a host', () => {
  it('says nothing about the state a host is in when it connects', () => {
    const watch = new AttentionWatch();
    expect(watch.observe('h', listing('awaiting-you', 'failed'))).toEqual([]);
  });

  it('reports a window that starts waiting, fails or finishes, naming it', () => {
    const watch = new AttentionWatch();
    watch.observe('h', listing('running', 'running', 'running'));
    const events = watch.observe('h', listing('awaiting-you', 'failed', 'idle-shell'));
    expect(events.map((event) => [event.windowId, event.kind, event.windowNumber, event.sessionName])).toEqual([
      ['@1', 'awaiting', 1, 'agents'],
      ['@2', 'failed', 2, 'agents'],
      ['@3', 'done', 3, 'agents'],
    ]);
  });

  it('does not repeat a window flickering in and out of waiting', () => {
    let now = 0;
    const watch = new AttentionWatch(() => now);
    watch.observe('h', listing('running'));
    expect(watch.observe('h', listing('awaiting-you'))).toHaveLength(1);
    watch.observe('h', listing('running'));
    now += 60_000;
    expect(watch.observe('h', listing('awaiting-you'))).toEqual([]);
    watch.observe('h', listing('running'));
    now += REPEAT_AFTER_MS;
    expect(watch.observe('h', listing('awaiting-you'))).toHaveLength(1);
  });

  it('keeps its baseline through a failed listing, and starts again after a disconnect', () => {
    const watch = new AttentionWatch();
    watch.observe('h', listing('running'));
    expect(watch.observe('h', { ok: false, problem: 'not-connected' })).toEqual([]);
    expect(watch.observe('h', listing('failed'))).toHaveLength(1);
    watch.forget('h');
    expect(watch.observe('h', listing('awaiting-you'))).toEqual([]);
  });

  it('numbers no window in a session that has one', () => {
    const watch = new AttentionWatch();
    watch.observe('h', listing('running'));
    expect(watch.observe('h', listing('failed'))[0]?.windowNumber).toBeNull();
  });
});

describe('the notification', () => {
  const alias = (): string => 'build-box';
  it('names one window, and says "may be" for a guess', () => {
    const watch = new AttentionWatch();
    watch.observe('h', listing('running', 'running'));
    const [event] = watch.observe('h', listing('awaiting-you', 'running'));
    expect(notificationText([event!], alias)).toEqual({ title: 'A session needs you', body: 'agents · window 1 on build-box may be waiting for you.' });
  });

  it('drops "may be" only where the agent itself said it waits, and never calls a stopped one finished', () => {
    const base = { hostId: 'h', sessionId: '$1', sessionName: 'agents', windowId: '@1', windowNumber: null };
    const body = (over: object): string | undefined => notificationText([{ ...base, kind: 'awaiting', ...over } as never], alias)?.body;
    expect(body({ reported: true, asks: 'permission' })).toBe('agents on build-box asks for your permission.');
    expect(body({ reported: true, asks: 'question' })).toBe('agents on build-box asks you a question.');
    expect(body({ reported: true })).toBe('agents on build-box is waiting for you.');
    expect(body({})).toBe('agents on build-box may be waiting for you.');
    expect(body({ kind: 'stopped' })).toBe('agents on build-box has stopped and is ready to check.');
  });

  it('folds a burst into one notice, naming at most three', () => {
    const watch = new AttentionWatch();
    watch.observe('h', listing('running', 'running', 'running', 'running', 'running'));
    const events = watch.observe('h', listing('failed', 'failed', 'failed', 'failed', 'failed'));
    const text = notificationText(events, alias);
    expect(text?.title).toBe('5 sessions need a look');
    expect(text?.body).toContain('and 2 more');
    expect(notificationText([], alias)).toBeNull();
  });
});
