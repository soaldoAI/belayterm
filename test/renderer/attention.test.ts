/**
 * Needs attention in the window (owner 2026-12-27): what the list holds, in what order, and
 * how it empties again. Pure functions; the panel and the sidebar entry are tested below.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AgentStatus, ApprovalAnswerResult, ApprovalPrompt } from '@shared/ipc';

import { ago, attentionItems, dismiss, emptyAttention, nextAttention, opened, runningCount, type AttentionState } from '../../src/renderer/attention';
import { AttentionPanel, emptyText } from '../../src/renderer/components/AttentionPanel';
import { answerText, type ApprovalCalls } from '../../src/renderer/components/ApprovalCard';
import type { Host } from '../../src/renderer/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function host(id: string, statuses: (AgentStatus | null)[], state: Host['state'] = 'connected'): Host {
  return {
    id,
    alias: id,
    state,
    sessionsStatus: 'ready',
    sessions: [
      {
        id: '$1',
        name: 'agents',
        attached: false,
        attachedClients: 0,
        windowCount: statuses.length,
        agentStatus: null,
        windowStatuses: statuses.map((status, i) => ({ windowId: `@${String(i + 1)}`, status })),
        windows: [],
        folder: null,
      },
    ],
  } as unknown as Host;
}

function step(state: AttentionState, hosts: Host[], now: number): { state: AttentionState; items: ReturnType<typeof attentionItems> } {
  const next = nextAttention(state, hosts, now);
  return { state: next, items: attentionItems(next, hosts) };
}

describe('the list', () => {
  it('holds waiting and failed windows at once, and a finished one only after it ran', () => {
    let { state, items } = step(emptyAttention(), [host('a', ['awaiting-you', 'failed', 'idle-shell'])], 1000);
    expect(items.map((item) => item.kind)).toEqual(['awaiting', 'failed']);
    ({ state, items } = step(state, [host('a', ['awaiting-you', 'failed', 'running'])], 2000));
    ({ state, items } = step(state, [host('a', ['awaiting-you', 'failed', 'idle-shell'])], 3000));
    expect(items.map((item) => [item.windowNumber, item.kind])).toEqual([
      [1, 'awaiting'],
      [2, 'failed'],
      [3, 'done'],
    ]);
    expect(items[2]?.since).toBe(3000);
  });

  // Symptom: "Needs attention 14", nearly all of them agents that had simply finished.
  it('lists an agent that stopped only after it ran here, as ready to check', () => {
    let { state, items } = step(emptyAttention(), [host('a', ['stopped', 'running'])], 1000);
    expect(items).toEqual([]);
    ({ state, items } = step(state, [host('a', ['stopped', 'stopped'])], 2000));
    expect(items.map((item) => [item.windowNumber, item.kind, item.label, item.since])).toEqual([[2, 'stopped', 'Ready to check', 2000]]);
    ({ items } = step(state, [host('a', ['stopped', 'running'])], 3000));
    expect(items).toEqual([]);
  });

  it('does not list an agent that stops in the window being looked at, and drops it once looked at', () => {
    const at = (windowId: string): Parameters<typeof nextAttention>[3] => ({ hostId: 'a', sessionId: '$1', windowId });
    const running = nextAttention(emptyAttention(), [host('a', ['running', 'running'])], 1000);
    const stopped = [host('a', ['stopped', 'stopped'])];
    const state = nextAttention(running, stopped, 2000, at('@1'));
    expect(attentionItems(state, stopped).map((item) => item.windowNumber)).toEqual([2]);
    expect(attentionItems(nextAttention(state, stopped, 3000, at('@2')), stopped)).toEqual([]);
    expect(attentionItems(nextAttention(running, stopped, 2000, { ...at('@1')!, hostId: 'b' }), stopped)).toHaveLength(2);
  });

  it('says "may be" for a guess, and what the agent said otherwise', () => {
    const asking = host('a', ['awaiting-you', 'awaiting-you']);
    Object.assign(asking.sessions[0]!.windowStatuses[1]!, { reported: true, asks: 'permission' });
    const { items } = step(emptyAttention(), [asking], 1000);
    expect(items.map((item) => item.label)).toEqual(['May be waiting for you', 'Asks for your permission']);
  });

  it('puts the longest-waiting first, and drops hosts that are not connected', () => {
    const { state } = step(emptyAttention(), [host('a', ['running']), host('b', ['awaiting-you'])], 1000);
    const { items } = step(state, [host('a', ['awaiting-you']), host('b', ['awaiting-you']), host('c', ['failed'], 'offline')], 5000);
    expect(items.map((item) => item.host.id)).toEqual(['b', 'a']);
  });

  it('forgets a dismissed item until that window changes, and a finished one once opened', () => {
    let { state, items } = step(emptyAttention(), [host('a', ['running', 'failed'])], 1000);
    ({ state, items } = step(state, [host('a', ['idle-shell', 'failed'])], 2000));
    expect(items).toHaveLength(2);
    state = dismiss(state, items.find((item) => item.kind === 'failed')!);
    ({ state, items } = step(state, [host('a', ['idle-shell', 'failed'])], 3000));
    expect(items.map((item) => item.kind)).toEqual(['done']);
    state = opened(state, 'a', '$1');
    ({ state, items } = step(state, [host('a', ['idle-shell', 'failed'])], 4000));
    expect(items).toEqual([]);
    // It fails again later: back on the list.
    ({ state, items } = step(state, [host('a', ['idle-shell', 'running'])], 5000));
    ({ state, items } = step(state, [host('a', ['idle-shell', 'failed'])], 6000));
    expect(items.map((item) => item.kind)).toEqual(['failed']);
  });

  it('counts running windows, and says how long in words', () => {
    expect(runningCount([host('a', ['running', 'running', 'idle-shell']), host('b', ['running'], 'offline')])).toBe(2);
    expect(ago(0, 30_000)).toBe('just now');
    expect(ago(0, 4 * 60_000)).toBe('4 min');
    expect(ago(0, 3 * 3_600_000)).toBe('3 h');
  });
});

describe('the panel', () => {
  let container: HTMLDivElement;
  let root: Root;
  const calls: string[] = [];
  beforeEach(() => {
    calls.length = 0;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const items = (): ReturnType<typeof attentionItems> => {
    const state = nextAttention(emptyAttention(), [host('build-box', ['awaiting-you', 'failed'])], 0);
    return attentionItems(state, [host('build-box', ['awaiting-you', 'failed'])]);
  };
  const render = (summarise: boolean, list = items()): void =>
    act(() =>
      root.render(
        createElement(AttentionPanel, {
          items: list,
          running: 1,
          connectedHosts: 1,
          now: 5 * 60_000,
          onOpen: (item) => calls.push(`open ${item.windowId}`),
          onDismiss: (item) => calls.push(`dismiss ${item.windowId}`),
          onSummarise: summarise ? (item) => calls.push(`summarise ${item.session.id}`) : undefined,
          onShowSettings: () => calls.push('settings'),
          onClose: () => calls.push('close'),
        }),
      ),
    );
  const buttons = (name: string): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent === name);

  it('names each window, its host, what it is and for how long', () => {
    render(false);
    const rows = [...document.querySelectorAll('.bt-attention__item')].map((row) => row.textContent);
    expect(rows[0]).toContain('agents · window 1');
    expect(rows[0]).toContain('on build-box');
    expect(rows[0]).toContain('May be waiting for you · 5 min');
    expect(rows[1]).toContain('Failed');
  });

  it('opens, dismisses, and offers Summarise only when AI is set up', () => {
    render(false);
    expect(buttons('Summarise')).toEqual([]);
    expect(document.body.textContent).toContain('set up AI in Settings → AI');
    act(() => buttons('Open')[0]!.click());
    act(() => buttons('Dismiss')[1]!.click());
    render(true);
    act(() => buttons('Summarise')[0]!.click());
    act(() => buttons('Notification settings')[0]!.click());
    expect(calls).toEqual(['open @1', 'dismiss @2', 'summarise $1', 'settings']);
  });

  it('says what is going on when nothing needs the user', () => {
    render(false, []);
    expect(document.body.textContent).toContain('Nothing needs you right now. 1 window is running.');
    expect(emptyText(0, 0)).toContain('No host is connected');
    expect(emptyText(3, 2)).toBe('Nothing needs you right now. 3 windows are running.');
  });
});

describe('approval cards (RTM F-71)', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const PROMPT: ApprovalPrompt = {
    agent: 'Claude Code',
    title: 'Bash command',
    description: 'Create an empty probe file',
    command: 'touch /tmp/belayterm-probe-yes <b>not html</b>',
    risk: 'normal',
    riskLabel: 'Runs a command',
    riskReason: null,
    fingerprint: 'a'.repeat(64),
  };

  function fakeCalls(prompt: ApprovalPrompt | null, answer: ApprovalAnswerResult = { ok: true }) {
    const log: string[] = [];
    const calls: ApprovalCalls = {
      read: (hostId, windowId) => {
        log.push(`read ${hostId} ${windowId}`);
        return Promise.resolve({ ok: true, prompt });
      },
      answer: (hostId, windowId, fingerprint, choice) => {
        log.push(`answer ${hostId} ${windowId} ${fingerprint.slice(0, 4)} ${choice}`);
        return Promise.resolve(answer);
      },
    };
    return { calls, log };
  }

  async function render(calls: ApprovalCalls, opened: string[] = []): Promise<void> {
    const list = [host('build-box', ['awaiting-you', 'failed'])];
    const items = attentionItems(nextAttention(emptyAttention(), list, 0), list);
    await act(async () => {
      root.render(
        createElement(AttentionPanel, {
          items,
          running: 0,
          connectedHosts: 1,
          now: 60_000,
          onOpen: (item) => opened.push(item.windowId),
          onDismiss: () => undefined,
          onShowSettings: () => undefined,
          onClose: () => undefined,
          approvals: calls,
        }),
      );
      await Promise.resolve();
    });
  }
  const button = (name: string): HTMLButtonElement =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === name)!;

  it('reads only the window that may be waiting, and shows its command as plain text', async () => {
    const { calls, log } = fakeCalls(PROMPT);
    await render(calls);
    expect(log).toEqual(['read build-box @1']);
    const cards = document.querySelectorAll('.bt-approval');
    expect(cards).toHaveLength(1);
    expect(document.querySelector('.bt-approval__command')?.textContent).toBe('touch /tmp/belayterm-probe-yes <b>not html</b>');
    expect(document.querySelector('.bt-approval__command b')).toBeNull();
    expect(cards[0]?.textContent).toContain('Claude Code asks to run a command');
    expect(cards[0]?.textContent).toContain('Runs a command');
  });

  it('shows no card when no question was read, and the item keeps its Open', async () => {
    const { calls } = fakeCalls(null);
    await render(calls);
    expect(document.querySelectorAll('.bt-approval')).toHaveLength(0);
    expect(document.body.textContent).toContain('May be waiting for you');
  });

  it('approves once with the card\'s fingerprint, then says so', async () => {
    const { calls, log } = fakeCalls(PROMPT);
    await render(calls);
    await act(async () => {
      button('Approve once').click();
      await Promise.resolve();
    });
    expect(log.at(-1)).toBe('answer build-box @1 aaaa approve');
    expect(document.querySelector('.bt-approval')?.textContent).toBe('Approved once. Claude Code carries on.');
  });

  it('says nothing was sent when the screen changed', async () => {
    const { calls } = fakeCalls(PROMPT, { ok: false, problem: 'changed' });
    await render(calls);
    await act(async () => {
      button('Deny').click();
      await Promise.resolve();
    });
    expect(document.querySelector('.bt-approval')?.textContent).toContain('nothing was sent');
  });

  it('keeps the card when the user cancels the destructive check', async () => {
    const { calls } = fakeCalls({ ...PROMPT, risk: 'destructive', riskLabel: 'Deletes or overwrites', riskReason: 'Deletes files.' }, { ok: false, problem: 'cancelled' });
    await render(calls);
    expect(document.querySelector('.bt-approval')?.getAttribute('data-risk')).toBe('destructive');
    await act(async () => {
      button('Approve once').click();
      await Promise.resolve();
    });
    expect(button('Approve once').disabled).toBe(false);
  });

  it('never offers "always allow", and sends the rest to the window', async () => {
    const opened: string[] = [];
    const { calls } = fakeCalls(PROMPT);
    await render(calls, opened);
    expect(document.body.textContent?.toLowerCase()).not.toContain('always');
    act(() => button('Other answers in the window').click());
    expect(opened).toEqual(['@1']);
  });

  it('words every answer', () => {
    expect(answerText('deny', { ok: true }, 'Claude Code')).toBe('Denied. Claude Code was told no.');
    expect(answerText('approve', { ok: false, problem: 'cancelled' }, 'Claude Code')).toBeNull();
    expect(answerText('approve', { ok: false, problem: 'not-connected' }, 'Claude Code')).toContain('not connected');
    expect(answerText('approve', { ok: false, problem: 'failed' }, 'Claude Code')).toContain('answer there');
  });
});
