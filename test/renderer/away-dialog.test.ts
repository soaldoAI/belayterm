/**
 * While you were away, in the window (RTM F-48): the preview is shown before anything is
 * sent, Send sends only the preview's id, Cancel forgets it in main, and the answer is shown
 * as text, never HTML, with risky commands called out.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AwayAnswer, AwayPrepare, BelaytermApi } from '@shared/ipc';

import { AwayDialog, whoText } from '../../src/renderer/components/AwayDialog';
import { SessionHeader } from '../../src/renderer/components/SessionHeader';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PREVIEW_ID = 'AbCdEfGhIjKlMnOpQrStUv';

interface Harness {
  prepared: AwayPrepare;
  answer: AwayAnswer;
  calls: { method: string; args: unknown[] }[];
}

let harness: Harness;
let container: HTMLDivElement;
let root: Root;
let closed: number;

function install(): Harness {
  const h: Harness = {
    prepared: {
      ok: true,
      previewId: PREVIEW_ID,
      preview: 'Window 1:\n<terminal-output>\nuser-1@host-1:~$ npm test\n</terminal-output>',
      windows: 1,
      provider: 'anthropic',
      model: 'claude-opus-5-6',
      maxUsd: 0.123,
    },
    answer: { ok: true, summary: 'The tests passed.\nNothing needs you.', risky: [], model: 'claude-opus-5-6' },
    calls: [],
  };
  const ai = {
    prepareAway: (...args: unknown[]) => {
      h.calls.push({ method: 'prepareAway', args });
      return Promise.resolve(structuredClone(h.prepared));
    },
    sendAway: (...args: unknown[]) => {
      h.calls.push({ method: 'sendAway', args });
      return Promise.resolve(structuredClone(h.answer));
    },
    dropAway: (...args: unknown[]) => {
      h.calls.push({ method: 'dropAway', args });
      return Promise.resolve();
    },
    get: () => new Promise<never>(() => undefined),
  } as unknown as BelaytermApi['ai'];
  (window as { belayterm?: unknown }).belayterm = { ai };
  return h;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(() => Promise.resolve());
  }
}

async function open(): Promise<void> {
  act(() =>
    root.render(
      createElement(AwayDialog, {
        hostId: 'build-box',
        sessionId: '$1',
        sessionName: 'agents',
        onClose: () => {
          closed += 1;
        },
      }),
    ),
  );
  await settle();
}

const button = (name: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((each) => each.textContent === name);

beforeEach(() => {
  harness = install();
  closed = 0;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as { belayterm?: unknown }).belayterm;
});

describe('While you were away', () => {
  it('shows exactly what would be sent, who gets it and the most it costs, and sends nothing yet', async () => {
    await open();
    expect(harness.calls).toEqual([{ method: 'prepareAway', args: ['build-box', '$1'] }]);
    expect(document.querySelector('.bt-away__preview')?.textContent).toBe(
      'Window 1:\n<terminal-output>\nuser-1@host-1:~$ npm test\n</terminal-output>',
    );
    expect(document.querySelector('.bt-away__who')?.textContent).toBe(
      'This goes to Anthropic (Claude Opus 5.6), and nowhere else. It costs at most $0.12.',
    );
    expect(button('Send')).toBeDefined();
  });

  it('sends only the id on Send, and shows the answer as text', async () => {
    harness.answer = { ok: true, summary: '<img src=x onerror=alert(1)> All done.', risky: [], model: 'claude-opus-5-6' };
    await open();
    act(() => button('Send')!.click());
    await settle();
    expect(harness.calls).toContainEqual({ method: 'sendAway', args: [PREVIEW_ID] });
    const summary = document.querySelector('.bt-away__summary')!;
    expect(summary.textContent).toBe('<img src=x onerror=alert(1)> All done.');
    expect(summary.querySelector('img')).toBeNull();
    expect(document.body.textContent).toContain('AI can be wrong');
  });

  it('calls out risky commands in the answer', async () => {
    harness.answer = {
      ok: true,
      summary: 'Clean up with rm -rf build',
      risky: [{ line: 'Clean up with rm -rf build', why: 'deletes files, possibly a whole folder, with no undo' }],
      model: 'claude-opus-5-6',
    };
    await open();
    act(() => button('Send')!.click());
    await settle();
    expect(document.querySelector('.bt-away__risky')?.textContent).toContain('could do damage');
    expect(document.querySelector('.bt-away__risky code')?.textContent).toBe('Clean up with rm -rf build');
  });

  it('forgets the preview in main on Cancel, and sends nothing', async () => {
    await open();
    act(() => button('Cancel')!.click());
    await settle();
    expect(harness.calls).toEqual([
      { method: 'prepareAway', args: ['build-box', '$1'] },
      { method: 'dropAway', args: [PREVIEW_ID] },
    ]);
    expect(closed).toBe(1);
  });

  it('says what to do when AI is off, with no Send button', async () => {
    harness.prepared = { ok: false, problem: 'off' };
    await open();
    expect(document.querySelector('.bt-away__problem')?.textContent).toContain('Settings → AI');
    expect(button('Send')).toBeUndefined();
  });

  it('says nothing was sent when the limit stops it', async () => {
    harness.answer = { ok: false, problem: 'over-limit' };
    await open();
    act(() => button('Send')!.click());
    await settle();
    expect(document.querySelector('.bt-away__problem')?.textContent).toContain('nothing was sent');
  });

  it('names a local model and no cost', () => {
    expect(
      whoText({ ok: true, previewId: PREVIEW_ID, preview: '', windows: 1, provider: 'local', model: 'qwen3:8b', maxUsd: null }),
    ).toBe('This goes to qwen3:8b on this computer. Nothing leaves this computer.');
  });
});

describe('the session header', () => {
  it('offers While you were away only where the app gives it a handler', () => {
    const host = { id: 'build-box', alias: 'build-box', sessions: [] } as unknown as Parameters<typeof SessionHeader>[0]['host'];
    const session = { id: '$1', name: 'agents' } as unknown as Parameters<typeof SessionHeader>[0]['session'];
    const base = { host, session, journal: null, onSetJournal: () => undefined, onDetachSession: () => undefined, onKillSession: () => undefined };
    let opened = 0;
    act(() => root.render(createElement(SessionHeader, { ...base, onWhileAway: () => (opened += 1) })));
    act(() => button('While you were away')!.click());
    expect(opened).toBe(1);
    act(() => root.render(createElement(SessionHeader, base)));
    expect(button('While you were away')).toBeUndefined();
  });
});
