/**
 * The Folder box (owner 2026-12-31, testing 0.1.25: only folders that had a session could be
 * found): it drops down folders on the server, completes on Tab, and still takes any text.
 */
import { act, createElement, useState, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { besideText, completeFolder, FolderBox } from '../../src/renderer/components/FolderBox';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let place: HTMLElement;
let root: Root;
const find = vi.fn<(hostId: string, text: string) => Promise<string[] | null>>();
let outside: string[];

function Form({ start }: { start: string }): JSX.Element {
  const [folder, setFolder] = useState(start);
  return createElement('div', { onKeyDown: (event: { key: string }) => outside.push(event.key) },
    createElement(FolderBox, { hostId: 'box', value: folder, onChange: setFolder, known: ['~/belayterm', '~/work/api'], find, settleMs: 0 }));
}
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1)); });
};
const box = (): HTMLInputElement => place.querySelector('input')!;
const options = (): (string | null)[] => [...place.querySelectorAll('[role="option"]')].map((each) => each.textContent);
const note = (): string | null | undefined => place.querySelector('.bt-folderlist__note')?.textContent;
async function show(start = '~/belayterm'): Promise<void> {
  act(() => root.render(createElement(Form, { start })));
  await settle();
}
async function type(text: string): Promise<void> {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(box(), text);
    box().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
}
async function key(name: string, more: KeyboardEventInit = {}): Promise<boolean> {
  let kept = false;
  act(() => { kept = !box().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...more })); });
  await settle();
  return kept;
}

beforeEach(() => {
  place = document.createElement('div');
  document.body.append(place);
  root = createRoot(place);
  outside = [];
  find.mockReset().mockResolvedValue([]);
});
afterEach(() => {
  act(() => root.unmount());
  place.remove();
});

describe('the Folder box', () => {
  it('asks the server nothing until it is used, then shows what is beside the folder it starts with', async () => {
    await show('~/code/shop');
    expect(find).not.toHaveBeenCalled();
    find.mockResolvedValue(['~/code/api', '~/code/shop']);
    act(() => box().click());
    await settle();
    expect(find).toHaveBeenLastCalledWith('box', '~/code/');
    expect(options()).toEqual(['~/belayterm', '~/work/api', '~/code/api', '~/code/shop']);
    expect(box().value).toBe('~/code/shop');
  });

  it('finds a folder that has no session, as it is typed', async () => {
    await show();
    find.mockResolvedValue(['~/belay-test', '~/belayterm']);
    await type('~/belay');
    expect(find).toHaveBeenLastCalledWith('box', '~/belay');
    expect(options()).toEqual(['~/belayterm', '~/belay-test']);
    act(() => place.querySelectorAll<HTMLElement>('[role="option"]')[1]?.click());
    await settle();
    expect(box().value).toBe('~/belay-test');
    expect(options()).toEqual([]);
  });

  it('completes on Tab as a shell does, and leaves the box when there is nothing to complete', async () => {
    await show();
    find.mockResolvedValue(['~/belay-test']);
    await type('~/belay-');
    expect(await key('Tab')).toBe(true);
    expect(box().value).toBe('~/belay-test/');
    find.mockResolvedValue([]);
    await type('~/belay-test/');
    expect(await key('Tab')).toBe(false);
    expect(await key('Tab', { shiftKey: true })).toBe(false);
  });

  it('chooses with the arrows and Enter; Enter with nothing marked is the form\'s', async () => {
    await show();
    find.mockResolvedValue(['~/srv-a', '~/srv-b']);
    await type('~/srv');
    expect(await key('Enter')).toBe(false);
    await key('ArrowDown');
    await key('ArrowDown');
    expect(box().getAttribute('aria-activedescendant')).toBe(place.querySelector('[aria-selected="true"]')?.id);
    expect(await key('Enter')).toBe(true);
    expect(box().value).toBe('~/srv-b');
  });

  it('closes only itself on Escape, not the dialog around it', async () => {
    await show();
    await type('~/x');
    outside = [];
    expect(await key('Escape')).toBe(true);
    expect(outside).toEqual([]);
    expect(place.querySelector('[role="listbox"]')).toBeNull();
    expect(await key('Escape')).toBe(false);
    expect(outside).toEqual(['Escape']);
  });

  it('never shows the answer to an earlier text under a later one', async () => {
    await show();
    let late: (folders: string[]) => void = () => undefined;
    find.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    await type('~/a');
    find.mockResolvedValue(['~/bee']);
    await type('~/b');
    late(['~/ant']);
    await settle();
    expect(options()).toEqual(['~/belayterm', '~/bee']);
  });

  it('says so when nothing is found or the server does not answer, and keeps what was typed', async () => {
    await show();
    await type('~/new-one');
    expect(note()).toContain('No folder found');
    find.mockResolvedValue(null);
    await type('~/new-one2');
    expect(note()).toContain('did not answer');
    expect(box().value).toBe('~/new-one2');
  });
});

it('completes to what all the matches share', () => {
  expect(completeFolder('~/D', ['~/Documents', '~/Downloads'])).toBe('~/Do');
  expect(completeFolder('~/do', ['~/Documents'])).toBe('~/Documents/');
  expect(completeFolder('~/Do', ['~/Documents', '~/Downloads'])).toBe('~/Do');
  expect(completeFolder('shop', ['~/shop'])).toBe('shop');
  expect(besideText('~/a/b')).toBe('~/a/');
  expect(besideText('/srv')).toBe('/');
  expect(besideText('')).toBe('~/');
});
