// RTM F-12c: what the sidebar draws, and where Move up / Move down put a host.
import { describe, expect, it } from 'vitest';

import { clampSidebarWidth, displayOrder, movedOrder, SIDEBAR_DEFAULT_PX, SIDEBAR_MAX_PX, SIDEBAR_MIN_PX } from '../../src/renderer/host-order';

const host = (id: string, state: 'connected' | 'connecting' | 'idle' | 'failed' | 'offline' = 'idle') => ({ id, state });

describe('displayOrder', () => {
  const hosts = [host('a'), host('b', 'connected'), host('c', 'offline'), host('d', 'connecting')];
  it('is the user order as it is, when "Connected first" is off', () => {
    expect(displayOrder(hosts, false).map((each) => each.id)).toEqual(['a', 'b', 'c', 'd']);
  });
  it('lifts connected and connecting hosts above the rest, each group in the user order', () => {
    expect(displayOrder(hosts, true).map((each) => each.id)).toEqual(['b', 'd', 'a', 'c']);
  });
});

describe('movedOrder', () => {
  it('swaps a host with its neighbour on screen', () => {
    const drawn = [host('a'), host('b'), host('c')];
    expect(movedOrder(['a', 'b', 'c'], drawn, 'c', 'up', false)).toEqual(['a', 'c', 'b']);
    expect(movedOrder(['a', 'b', 'c'], drawn, 'a', 'down', false)).toEqual(['b', 'a', 'c']);
  });
  it('has nowhere to go past either end', () => {
    const drawn = [host('a'), host('b')];
    expect(movedOrder(['a', 'b'], drawn, 'a', 'up', false)).toBeNull();
    expect(movedOrder(['a', 'b'], drawn, 'b', 'down', false)).toBeNull();
  });
  it('keeps a hidden host in its place in the saved order', () => {
    // "hidden" is saved between a and b but not drawn.
    const drawn = [host('a'), host('b')];
    expect(movedOrder(['a', 'hidden', 'b'], drawn, 'b', 'up', false)).toEqual(['b', 'a', 'hidden']);
  });
  it('with "Connected first", moves only within the host\'s own group', () => {
    const drawn = [host('b', 'connected'), host('a'), host('c')];
    expect(movedOrder(['a', 'b', 'c'], drawn, 'a', 'up', true)).toBeNull();
    expect(movedOrder(['a', 'b', 'c'], drawn, 'b', 'down', true)).toBeNull();
    expect(movedOrder(['a', 'b', 'c'], drawn, 'c', 'up', true)).toEqual(['c', 'a', 'b']);
  });
});

describe('clampSidebarWidth', () => {
  it('keeps the Hosts column between its limits, whole pixels', () => {
    expect(clampSidebarWidth(10)).toBe(SIDEBAR_MIN_PX);
    expect(clampSidebarWidth(5000)).toBe(SIDEBAR_MAX_PX);
    expect(clampSidebarWidth(300.6)).toBe(301);
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_PX);
  });
});
