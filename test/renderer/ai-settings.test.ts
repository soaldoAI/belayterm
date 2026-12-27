/**
 * Settings → AI (RTM F-48; owner 2026-12-27, "start with AI settings"). Rendered on its own
 * against a recorded stand-in for `window.belayterm.ai`. The point most worth pinning: the
 * page never holds an Anthropic key, so the button sends main nothing at all.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AiKeyResult, AiLocalModels, AiState, BelaytermApi } from '@shared/ipc';

import { AiSettings, aiStateLine } from '../../src/renderer/components/AiSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OFF: AiState = {
  provider: 'off',
  keySaved: false,
  keyKept: 'until-quit',
  model: 'claude-opus-5-6',
  localAddress: null,
  localModel: null,
  limitUsd: 5,
  spentUsd: 0,
};

interface Harness {
  state: AiState;
  keyResult: AiKeyResult;
  local: AiLocalModels;
  calls: { method: string; args: unknown[] }[];
}

let harness: Harness;
let container: HTMLDivElement;
let root: Root;

function install(): Harness {
  const h: Harness = { state: structuredClone(OFF), keyResult: 'saved', local: { ok: true, models: ['llama3.2:3b', 'qwen3:8b'] }, calls: [] };
  const record = (method: string, args: unknown[]): void => {
    h.calls.push({ method, args });
  };
  const answer = (): Promise<AiState> => Promise.resolve(structuredClone(h.state));
  const ai: BelaytermApi['ai'] = {
    get: (...args: unknown[]) => {
      record('get', args);
      return answer();
    },
    setProvider: (...args: unknown[]) => {
      record('setProvider', args);
      h.state = { ...h.state, provider: args[0] as AiState['provider'] };
      return answer();
    },
    useClipboardKey: (...args: unknown[]) => {
      record('useClipboardKey', args);
      if (h.keyResult === 'saved') {
        h.state = { ...h.state, keySaved: true, keyKept: 'keychain' };
      }
      return Promise.resolve({ result: h.keyResult, state: structuredClone(h.state) });
    },
    removeKey: (...args: unknown[]) => {
      record('removeKey', args);
      h.state = { ...h.state, keySaved: false };
      return answer();
    },
    setModel: (...args: unknown[]) => {
      record('setModel', args);
      h.state = { ...h.state, model: args[0] as AiState['model'] };
      return answer();
    },
    findLocalModels: (...args: unknown[]) => {
      record('findLocalModels', args);
      return Promise.resolve(structuredClone(h.local));
    },
    setLocal: (...args: unknown[]) => {
      record('setLocal', args);
      h.state = { ...h.state, localAddress: args[0] as string, localModel: args[1] as string };
      return answer();
    },
    setSpendLimit: (...args: unknown[]) => {
      record('setSpendLimit', args);
      h.state = { ...h.state, limitUsd: args[0] as number };
      return answer();
    },
    prepareAway: () => new Promise<never>(() => undefined),
    sendAway: () => new Promise<never>(() => undefined),
    dropAway: () => Promise.resolve(),
  };
  (window as { belayterm?: unknown }).belayterm = { ai };
  return h;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(() => Promise.resolve());
  }
}

async function render(): Promise<void> {
  act(() => root.render(createElement(AiSettings)));
  await settle();
}

const section = (): HTMLElement => container.querySelector<HTMLElement>('.bt-ai')!;
const button = (name: string): HTMLButtonElement | undefined =>
  [...section().querySelectorAll('button')].find((each) => each.textContent === name);
const radio = (provider: string): HTMLInputElement => section().querySelector<HTMLInputElement>(`.bt-ai__provider--${provider}`)!;

/** Sets an input's value the way React notices, then fires `input`. */
function type(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  act(() => {
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function choose(select: HTMLSelectElement, value: string): void {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

beforeEach(() => {
  harness = install();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as { belayterm?: unknown }).belayterm;
});

describe('Settings → AI', () => {
  it('is off at first, says nothing is sent, and offers no key or model controls', async () => {
    await render();
    expect(radio('off').checked).toBe(true);
    expect(section().textContent).toContain('Off. belayterm sends nothing to any AI.');
    expect(button('Use the key on the clipboard')).toBeUndefined();
    expect(section().querySelector('.bt-ai__model')).toBeNull();
    // The rules are on screen whatever is chosen.
    expect(section().textContent).toContain('never types, runs or changes anything itself');
  });

  it('takes the key from the clipboard in main: the page sends nothing, and never shows the key', async () => {
    await render();
    act(() => radio('anthropic').click());
    await settle();
    expect(harness.calls).toContainEqual({ method: 'setProvider', args: ['anthropic'] });
    expect(section().textContent).toContain('there is no key yet');
    act(() => button('Use the key on the clipboard')!.click());
    await settle();
    // No argument at all: there is no way for a key to leave the page.
    expect(harness.calls).toContainEqual({ method: 'useClipboardKey', args: [] });
    expect(section().textContent).toContain('Key saved in your system keychain, and the clipboard cleared.');
    expect(section().textContent).toContain('Claude is ready.');
    expect(section().textContent).not.toMatch(/sk-ant-[A-Za-z0-9]/);
    expect(section().querySelector('input[type="password"]')).toBeNull();
  });

  it('says why a key was not saved, in words', async () => {
    harness.state = { ...OFF, provider: 'anthropic' };
    for (const [result, words] of [
      ['no-key', 'The clipboard has no Anthropic key on it'],
      ['rejected', 'Anthropic did not accept that key'],
      ['unreachable', 'Anthropic could not be reached'],
    ] as const) {
      harness.keyResult = result;
      await render();
      act(() => button('Use the key on the clipboard')!.click());
      await settle();
      expect(section().textContent).toContain(words);
    }
  });

  it('removes a key, and changes model and limit through main', async () => {
    harness.state = { ...OFF, provider: 'anthropic', keySaved: true, keyKept: 'keychain' };
    await render();
    expect(section().textContent).toContain('A key is saved in your system keychain.');
    expect(section().textContent).toContain('Anthropic keeps what is sent to Claude Opus 5.6 for 30 days.');
    choose(section().querySelector<HTMLSelectElement>('.bt-ai__model')!, 'claude-haiku-5-5');
    await settle();
    expect(harness.calls).toContainEqual({ method: 'setModel', args: ['claude-haiku-5-5'] });
    expect(section().textContent).not.toContain('for 30 days');

    const limit = section().querySelector<HTMLInputElement>('.bt-ai__limit')!;
    type(limit, '20');
    act(() => {
      limit.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    await settle();
    expect(harness.calls).toContainEqual({ method: 'setSpendLimit', args: [20] });

    act(() => button('Remove key')!.click());
    await settle();
    expect(harness.calls).toContainEqual({ method: 'removeKey', args: [] });
    expect(section().textContent).toContain('Key removed from belayterm');
  });

  it('refuses a limit that is not whole dollars from 1 to 1000, without asking main', async () => {
    harness.state = { ...OFF, provider: 'anthropic', keySaved: true, keyKept: 'keychain' };
    await render();
    for (const bad of ['0', '1001', '2.5', '']) {
      const limit = section().querySelector<HTMLInputElement>('.bt-ai__limit')!;
      type(limit, bad);
      act(() => {
        limit.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      });
      await settle();
    }
    expect(harness.calls.filter((call) => call.method === 'setSpendLimit')).toEqual([]);
    expect(section().textContent).toContain('whole dollars, from 1 to 1000');
  });

  it('finds the models on this computer and saves the one picked', async () => {
    harness.state = { ...OFF, provider: 'local' };
    await render();
    expect(section().querySelector<HTMLInputElement>('.bt-ai__address')!.value).toBe('http://127.0.0.1:11434');
    act(() => button('Find models')!.click());
    await settle();
    expect(harness.calls).toContainEqual({ method: 'findLocalModels', args: ['http://127.0.0.1:11434'] });
    expect(section().textContent).toContain('Found 2 models.');
    choose(section().querySelector<HTMLSelectElement>('.bt-ai__local-model')!, 'qwen3:8b');
    await settle();
    expect(harness.calls).toContainEqual({ method: 'setLocal', args: ['http://127.0.0.1:11434', 'qwen3:8b'] });
    expect(section().textContent).toContain('Using qwen3:8b on this computer. Nothing leaves this computer.');
  });

  it('says plainly when nothing local answers, or the address is off this computer', async () => {
    harness.state = { ...OFF, provider: 'local' };
    harness.local = { ok: false, problem: 'unreachable' };
    await render();
    act(() => button('Find models')!.click());
    await settle();
    expect(section().textContent).toContain('Is Ollama or LM Studio running?');
    harness.local = { ok: false, problem: 'not-local' };
    act(() => button('Find models')!.click());
    await settle();
    expect(section().textContent).toContain('Only an address on this computer works here');
  });
});

describe('the state line', () => {
  it('counts what is left of the month', () => {
    expect(aiStateLine({ ...OFF, provider: 'anthropic', keySaved: true, limitUsd: 5, spentUsd: 1.234 })).toBe(
      'Claude is ready. $1.23 spent this month of your $5.00 limit ($3.77 left).',
    );
    expect(aiStateLine({ ...OFF, provider: 'anthropic', keySaved: true, limitUsd: 5, spentUsd: 7 })).toContain('($0.00 left)');
  });
});
