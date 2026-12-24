/**
 * Renaming the attached session from its header, and a tab from its right-click (0.1.7).
 * The sidebar's rename and "+ New session" are in hosts.test.ts, against the whole app.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SessionListResult } from '@shared/ipc';

import { SessionHeader } from '../../src/renderer/components/SessionHeader';
import { nextSessionName } from '../../src/renderer/components/SessionNameEditor';
import { TabStrip } from '../../src/renderer/components/TabStrip';
import type { Host, TmuxSession } from '../../src/renderer/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const session = (id: string, name: string): TmuxSession => ({
  id,
  name,
  attached: true,
  attachedClients: 1,
  windowCount: 1,
  agentStatus: null,
  windowStatuses: [],
  windows: [],
  folder: null,
});

const host = {
  id: 'web',
  alias: 'web',
  state: 'connected',
  sessions: [session('$3', 'session-1'), session('$4', 'build')],
  sessionsStatus: 'ready',
} as unknown as Host; // Only the fields the header reads; the full shape is hosts.test.ts's.

function type(value: string): void {
  const input = container.querySelector<HTMLInputElement>('.bt-session-rename__input');
  if (input === null) throw new Error('no rename field');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('the session header', () => {
  function render(onRename: (name: string) => Promise<SessionListResult>): void {
    act(() =>
      root.render(
        createElement(SessionHeader, {
          host,
          session: host.sessions[0] ?? null,
          journal: null,
          onSetJournal: () => undefined,
          onDetachSession: () => undefined,
          onKillSession: () => undefined,
          onRenameSession: onRename,
        }),
      ),
    );
  }

  it('renames the session when its name is clicked, edited and Return pressed', async () => {
    const asked: string[] = [];
    render((name) => {
      asked.push(name);
      return Promise.resolve({ ok: true, sessions: [] });
    });
    act(() => container.querySelector<HTMLButtonElement>('.bt-session-header__name')?.click());
    type('api');
    await act(async () => {
      container
        .querySelector('.bt-session-rename__input')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
    });
    expect(asked).toEqual(['api']);
    expect(container.querySelector('.bt-session-rename__input')).toBeNull();
  });

  it('stays open with tmux\'s reason when the name is taken there', async () => {
    render(() => Promise.resolve({ ok: false, problem: 'session-exists' }));
    act(() => container.querySelector<HTMLButtonElement>('.bt-session-header__name')?.click());
    type('elsewhere');
    await act(async () => {
      container
        .querySelector('.bt-session-rename__input')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
    });
    expect(container.querySelector('.bt-session-rename__input')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('shows the name as plain text where renaming is not offered', () => {
    act(() =>
      root.render(
        createElement(SessionHeader, {
          host,
          session: host.sessions[0] ?? null,
          journal: null,
          onSetJournal: () => undefined,
          onDetachSession: () => undefined,
          onKillSession: () => undefined,
        }),
      ),
    );
    expect(container.querySelector('.bt-session-header__name')).toBeNull();
    expect(container.textContent).toContain('session-1');
  });
});

describe('a tab', () => {
  it('opens its rename field on right-click, as well as double-click and F2', () => {
    act(() =>
      root.render(
        createElement(TabStrip, {
          windows: [{ id: '@1', name: 'bash', agentStatus: null }],
          activeWindowId: '@1',
          panelId: 'panel',
          onSelect: () => undefined,
          onRequestClose: () => undefined,
          onNewWindow: () => undefined,
          onRename: () => undefined,
        }),
      ),
    );
    act(() => {
      container.querySelector('.bt-tab')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    });
    expect(container.querySelector('.bt-tab__rename')).not.toBeNull();
  });
});

describe('the automatic name', () => {
  it('is the first free session-N', () => {
    expect(nextSessionName([])).toBe('session-1');
    expect(nextSessionName(['session-1', 'session-3'])).toBe('session-2');
    expect(nextSessionName(['session-1', 'session-2'])).toBe('session-3');
  });
});
