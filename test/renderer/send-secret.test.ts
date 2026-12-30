/**
 * The Send a secret box (RTM F-92): Send stands only under a plan for what the fields say, a
 * replace needs its tick, and closing the box in any way has main forget the value.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SecretPlan, SecretPrepareResult, SecretRequest, SecretSendResult, SecretTakeResult } from '@shared/ipc';
import { PasteCheck } from '../../src/renderer/components/PasteCheck';
import { SendSecretDialog } from '../../src/renderer/components/SendSecretDialog';
import type { Host } from '../../src/renderer/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const host = (id: string, state = 'connected', folder = '~/shop'): Host =>
  ({ id, alias: id, state, sessionsStatus: 'ready', sessions: [{ id: '$1', name: 'dev', windows: [], windowStatuses: [], folder }] }) as unknown as Host;
const plan = (over: Partial<SecretPlan> = {}): SecretPlan => ({ id: 'P'.repeat(22), names: ['STRIPE_KEY'], replaces: [], file: '~/shop/.env', isNew: false, git: 'ignored', wasOpen: false, ...over });

let root: Root;
let place: HTMLElement;
const calls = {
  take: vi.fn<() => Promise<SecretTakeResult>>(),
  prepare: vi.fn<(request: SecretRequest) => Promise<SecretPrepareResult>>(),
  send: vi.fn<(planId: string, replace: boolean) => Promise<SecretSendResult>>(),
  drop: vi.fn<() => void>(),
};
const onClose = vi.fn();

const find = <T extends Element>(selector: string): T => {
  const element = place.querySelector<T>(selector);
  if (element === null) throw new Error(`no ${selector}`);
  return element;
};
/** Turns of the event loop, not a length of time: press, answer, effect, timer and answer each need one. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 6; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1)); });
};
const press = async (selector: string): Promise<void> => {
  act(() => find<HTMLElement>(selector).click());
  await settle();
};
const type = async (selector: string, text: string): Promise<void> => {
  const input = find<HTMLInputElement>(selector);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
};
const sendButton = (): HTMLButtonElement => find('.bt-secret__send');
async function show(over: { hosts?: Host[]; takeNow?: boolean } = {}): Promise<void> {
  act(() => root.render(createElement(SendSecretDialog, { hosts: [host('build-box')], currentHostId: 'build-box', currentFolder: '~/shop', calls, onClose, settleMs: 0, ...over })));
  await settle();
}

beforeEach(() => {
  place = document.createElement('div');
  document.body.append(place);
  root = createRoot(place);
  calls.take.mockReset().mockResolvedValue({ ok: true, draft: { id: 'D'.repeat(22), names: ['STRIPE_KEY'], length: null } });
  calls.prepare.mockReset().mockResolvedValue({ ok: true, plan: plan() });
  calls.send.mockReset().mockResolvedValue({ ok: true, line: 'STRIPE_KEY is in ~/shop/.env.', cleared: true });
  calls.drop.mockReset();
  onClose.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  place.remove();
});

describe('Send a secret', () => {
  it('reads nothing until Paste is pressed, then two presses do it', async () => {
    await show();
    expect(calls.take).not.toHaveBeenCalled();
    expect(sendButton().disabled).toBe(true);
    await press('.bt-secret__take');
    expect(calls.prepare).toHaveBeenLastCalledWith({ draftId: 'D'.repeat(22), hostId: 'build-box', folder: '~/shop', name: '' });
    expect(place.textContent).toContain('STRIPE_KEY → ~/shop/.env on build-box');
    expect(place.textContent).toContain('git ignores this file: checked');
    await press('.bt-secret__send');
    expect(calls.send).toHaveBeenCalledWith('P'.repeat(22), false);
    expect(place.textContent).toContain('✓ STRIPE_KEY is in ~/shop/.env on build-box');
    expect(place.textContent).toContain('off your clipboard');
  });

  it('a lone key needs a name first, and says how long it is instead of what it is', async () => {
    calls.take.mockResolvedValue({ ok: true, draft: { id: 'D'.repeat(22), names: [], length: 32 } });
    await show();
    await press('.bt-secret__take');
    expect(place.textContent).toContain('32 characters, not shown');
    expect(calls.prepare).not.toHaveBeenCalled();
    await type('.bt-secret__name', '1 BAD');
    expect(place.textContent).toContain('A name is letters, digits and _');
    expect(calls.prepare).not.toHaveBeenCalled();
    await type('.bt-secret__name', 'STRIPE_KEY');
    expect(calls.prepare).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'STRIPE_KEY' }));
    expect(sendButton().disabled).toBe(false);
  });

  it('replacing needs its tick, and another folder takes the tick away', async () => {
    calls.prepare.mockResolvedValue({ ok: true, plan: plan({ replaces: ['STRIPE_KEY'] }) });
    await show();
    await press('.bt-secret__take');
    expect(place.textContent).toContain('STRIPE_KEY is already there');
    expect(sendButton().disabled).toBe(true);
    await press('.bt-secret__replace input');
    expect(sendButton().disabled).toBe(false);
    await type('.bt-secret__folder', '~/other');
    expect(sendButton().disabled).toBe(true);
    await press('.bt-secret__replace input');
    await press('.bt-secret__send');
    expect(calls.send).toHaveBeenCalledWith('P'.repeat(22), true);
  });

  it('drops an answer for a folder that has changed since', async () => {
    await show();
    await press('.bt-secret__take');
    let late: (result: SecretPrepareResult) => void = () => undefined;
    calls.prepare.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    await type('.bt-secret__folder', '~/one');
    calls.prepare.mockResolvedValue({ ok: false, problem: 'not-ignored' });
    await type('.bt-secret__folder', '~/two');
    late({ ok: true, plan: plan({ file: '~/one/.env' }) });
    await settle();
    expect(place.textContent).not.toContain('~/one/.env');
    expect(sendButton().disabled).toBe(true);
    expect(place.textContent).toContain('.gitignore');
  });

  it('says what is wrong with what was copied, and when a send fails keeps the box ready', async () => {
    calls.take.mockResolvedValueOnce({ ok: false, problem: 'empty' });
    await show();
    await press('.bt-secret__take');
    expect(find('[role=alert]').textContent).toContain('Copy the key');
    await press('.bt-secret__take');
    calls.send.mockResolvedValue({ ok: false, problem: 'changed' });
    await press('.bt-secret__send');
    expect(find('[role=alert]').textContent).toContain('Nothing was saved');
    expect(calls.prepare).toHaveBeenCalledTimes(2);
    expect(sendButton().disabled).toBe(false);
  });

  it('pasting with the keyboard means the same, and the text lands in no field', async () => {
    await show();
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    act(() => void find('.bt-secret__folder').dispatchEvent(paste));
    await settle();
    expect(paste.defaultPrevented).toBe(true);
    expect(calls.take).toHaveBeenCalledTimes(1);
  });

  it('has main forget the value however the box closes', async () => {
    await show();
    act(() => root.render(null));
    expect(calls.drop).toHaveBeenCalled();
  });

  it('with no server connected, says to connect one', async () => {
    await show({ hosts: [host('build-box', 'offline')] });
    expect(place.textContent).toContain('none is connected');
  });

  it('opened from the paste warning, it takes what was copied at once', async () => {
    const onSendSafely = vi.fn();
    act(() => root.render(createElement(PasteCheck, { text: 'DB_PASSWORD=hunter2', toAgent: true, onPaste: vi.fn(), onCancel: vi.fn(), onSendSafely })));
    act(() => find<HTMLElement>('.bt-pastecheck__safely').click());
    expect(onSendSafely).toHaveBeenCalled();
    act(() => root.render(createElement(PasteCheck, { text: 'ordinary words', toAgent: true, onPaste: vi.fn(), onCancel: vi.fn(), onSendSafely })));
    await show({ takeNow: true });
    expect(calls.take).toHaveBeenCalledTimes(1);
  });
});
