// RTM F-12c: what the sidebar draws, and where Move up / Move down put a host.
import { describe, expect, it } from 'vitest';

import { canMove, clampSidebarWidth, displayOrder, movedOrder, SIDEBAR_DEFAULT_PX, SIDEBAR_MAX_PX, SIDEBAR_MIN_PX } from '../../src/renderer/host-order';

const host = (id: string, state: 'connected' | 'connecting' | 'idle' | 'failed' | 'offline' = 'idle') => ({ id, alias: id, state });

describe('displayOrder', () => {
  const hosts = [host('a'), host('b', 'connected'), host('c', 'offline'), host('d', 'connecting')];
  it('is the user order as it is, sorted "Your order"', () => {
    expect(displayOrder(hosts, 'own').map((each) => each.id)).toEqual(['a', 'b', 'c', 'd']);
  });
  it('lifts connected and connecting hosts above the rest, each group in the user order', () => {
    expect(displayOrder(hosts, 'connected').map((each) => each.id)).toEqual(['b', 'd', 'a', 'c']);
  });
  it('sorts by name as people read it: case ignored, web2 before web10, ties in the user order', () => {
    const named = ['web10', 'Db', 'web2', 'api', 'db'].map((id, index) => ({ id: `${index}`, alias: id, state: 'idle' as const }));
    expect(displayOrder(named, 'name').map((each) => each.alias)).toEqual(['api', 'Db', 'db', 'web2', 'web10']);
  });
  it('does not change the list it is given', () => {
    const given = [host('b'), host('a')];
    displayOrder(given, 'name');
    expect(given.map((each) => each.id)).toEqual(['b', 'a']);
  });
  it('lets Move up / Move down work except when sorted by name', () => {
    expect([canMove('own'), canMove('connected'), canMove('name')]).toEqual([true, true, false]);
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
  it('sorted "Connected first", moves only within the host\'s own group', () => {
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
