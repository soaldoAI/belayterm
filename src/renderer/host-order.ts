/**
 * The sidebar's order (RTM F-12c, owner 2026-12-26): the user's own, kept by main, and the
 * Sort menu (owner 2026-12-27), which only changes what is drawn, never what is saved.
 */
import { HOST_SORTS, type HostSort } from '../shared/ipc';
import type { Host } from './types';

/** On top when sorted "Connected first": a host in use, or on its way to being. */
export function isLive(host: Pick<Host, 'state'>): boolean {
  return host.state === 'connected' || host.state === 'connecting';
}

/** One of the Sort menu's words: anything else from main or the menu is treated as 'own'. */
export function isHostSort(value: unknown): value is HostSort {
  return typeof value === 'string' && (HOST_SORTS as readonly string[]).includes(value);
}

/** Name order as people read it: case ignored, and web2 before web10. */
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** The hosts as drawn: the user's order, live ones lifted above the rest, or A to Z by name. */
export function displayOrder<T extends Pick<Host, 'state' | 'alias'>>(hosts: readonly T[], sort: HostSort): T[] {
  if (sort === 'connected') {
    return [...hosts.filter(isLive), ...hosts.filter((host) => !isLive(host))];
  }
  if (sort === 'name') {
    // Array.prototype.sort is stable, so equal names keep the user's order.
    return [...hosts].sort((a, b) => byName.compare(a.alias, b.alias));
  }
  return [...hosts];
}

/** Move up / Move down change the user's own order; sorted by name, they have nothing to do. */
export function canMove(sort: HostSort): boolean {
  return sort !== 'name';
}

/**
 * The new saved order after moving `id` one place up or down the list as drawn: it changes
 * places with its neighbour there. Sorted "Connected first", a host moves only within its
 * own group, so the move does what the user saw. Null when there is nowhere to go.
 */
export function movedOrder(
  saved: readonly string[],
  drawn: readonly Pick<Host, 'id' | 'state'>[],
  id: string,
  direction: 'up' | 'down',
  grouped: boolean,
): string[] | null {
  const index = drawn.findIndex((host) => host.id === id);
  const neighbour = drawn[direction === 'up' ? index - 1 : index + 1];
  const moving = drawn[index];
  if (index < 0 || moving === undefined || neighbour === undefined) {
    return null;
  }
  if (grouped && isLive(moving) !== isLive(neighbour)) {
    return null;
  }
  const rest = saved.filter((each) => each !== id);
  const at = rest.indexOf(neighbour.id);
  if (at < 0) {
    return null;
  }
  rest.splice(direction === 'up' ? at : at + 1, 0, id);
  return rest;
}

/** The Hosts column's width, in CSS pixels: wide enough for a name, never the whole window. */
export const SIDEBAR_MIN_PX = 200;
export const SIDEBAR_MAX_PX = 640;
export const SIDEBAR_DEFAULT_PX = 272;

export function clampSidebarWidth(px: number): number {
  if (!Number.isFinite(px)) {
    return SIDEBAR_DEFAULT_PX;
  }
  return Math.round(Math.min(SIDEBAR_MAX_PX, Math.max(SIDEBAR_MIN_PX, px)));
}
