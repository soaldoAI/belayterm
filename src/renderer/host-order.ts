/**
 * The sidebar's order (RTM F-12c, owner 2026-12-26): the user's own, kept by main, and
 * optionally "Connected first", which only changes what is drawn, never what is saved.
 */
import type { Host } from './types';

/** On top with "Connected first": a host in use, or on its way to being. */
export function isLive(host: Pick<Host, 'state'>): boolean {
  return host.state === 'connected' || host.state === 'connecting';
}

/** The hosts as drawn: the user's order, with live ones lifted above the rest when asked. */
export function displayOrder<T extends Pick<Host, 'state'>>(hosts: readonly T[], connectedFirst: boolean): T[] {
  return connectedFirst ? [...hosts.filter(isLive), ...hosts.filter((host) => !isLive(host))] : [...hosts];
}

/**
 * The new saved order after moving `id` one place up or down the list as drawn: it changes
 * places with its neighbour there. With "Connected first" on, a host moves only within its
 * own group, so the move does what the user saw. Null when there is nowhere to go.
 */
export function movedOrder(
  saved: readonly string[],
  drawn: readonly Pick<Host, 'id' | 'state'>[],
  id: string,
  direction: 'up' | 'down',
  connectedFirst: boolean,
): string[] | null {
  const index = drawn.findIndex((host) => host.id === id);
  const neighbour = drawn[direction === 'up' ? index - 1 : index + 1];
  const moving = drawn[index];
  if (index < 0 || moving === undefined || neighbour === undefined) {
    return null;
  }
  if (connectedFirst && isLive(moving) !== isLive(neighbour)) {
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
