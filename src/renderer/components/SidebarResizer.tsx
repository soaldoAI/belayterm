/**
 * The Hosts column's right edge, dragged to make it wider or narrower (RTM F-12c, owner
 * 2026-12-26: long names and reasons were cut off). Also a keyboard control: Left and Right
 * step it, Home puts the usual width back, as does a double-click.
 *
 * The width is a look, not a setting worth an IPC channel: it is kept in this window's own
 * storage, like a browser keeps a panel's size, and read back through a clamp.
 */
import { useRef } from 'react';
import type { JSX, KeyboardEvent, PointerEvent } from 'react';
import { clampSidebarWidth, SIDEBAR_DEFAULT_PX, SIDEBAR_MAX_PX, SIDEBAR_MIN_PX } from '../host-order';
import './SidebarResizer.css';

const STORAGE_KEY = 'belayterm.sidebarWidth';
const STEP_PX = 16;

/** The remembered width, or null for the usual one. Never throws: storage may be off. */
export function loadSidebarWidth(): number | null {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored === null ? null : clampSidebarWidth(Number(stored));
  } catch {
    return null;
  }
}

export function saveSidebarWidth(px: number | null): void {
  try {
    if (px === null) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, String(clampSidebarWidth(px)));
    }
  } catch {
    // A width not remembered is not worth interrupting anyone for.
  }
}

interface SidebarResizerProps {
  /** The current width; null is the usual one. */
  width: number | null;
  onResize: (px: number | null) => void;
}

export function SidebarResizer({ width, onResize }: SidebarResizerProps): JSX.Element {
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const current = width ?? SIDEBAR_DEFAULT_PX;

  function onPointerDown(event: PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    const column = event.currentTarget.parentElement?.querySelector('.bt-sidebar');
    drag.current = { startX: event.clientX, startWidth: column?.getBoundingClientRect().width || current };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>): void {
    if (drag.current !== null) {
      onResize(clampSidebarWidth(drag.current.startWidth + event.clientX - drag.current.startX));
    }
  }

  function onPointerUp(event: PointerEvent<HTMLDivElement>): void {
    drag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      onResize(clampSidebarWidth(current + (event.key === 'ArrowRight' ? STEP_PX : -STEP_PX)));
    } else if (event.key === 'Home') {
      event.preventDefault();
      onResize(null);
    }
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Width of the Hosts column"
      aria-valuemin={SIDEBAR_MIN_PX}
      aria-valuemax={SIDEBAR_MAX_PX}
      aria-valuenow={current}
      tabIndex={0}
      title="Drag to widen or narrow the Hosts column. Double-click for the usual width."
      className="bt-sidebar-resizer"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={() => onResize(null)}
      onKeyDown={onKeyDown}
    />
  );
}
