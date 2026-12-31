/**
 * The bar between the agents and the terminal under them (DESIGN §5, "The dashboard"): drag it to
 * share the space, or give all of it to one of the two.
 */
import { useRef, type JSX, type KeyboardEvent, type PointerEvent } from 'react';
import type { BoardLayout } from '../board';

export const LOW_DEFAULT_PX = 260;
const LOW_MIN_PX = 120;
const STEP_PX = 24;
const STORAGE_KEY = 'belayterm.lowHeight';

/** The agents always keep some room. */
export function clampLowHeight(px: number, windowHeight: number = window.innerHeight): number {
  const most = Math.max(LOW_MIN_PX, Math.round(windowHeight * 0.65));
  return Number.isFinite(px) ? Math.min(most, Math.max(LOW_MIN_PX, Math.round(px))) : LOW_DEFAULT_PX;
}

export function loadLowHeight(): number | null {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored === null ? null : clampLowHeight(Number(stored));
  } catch {
    return null;
  }
}

export function saveLowHeight(px: number | null): void {
  try {
    if (px === null) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, String(clampLowHeight(px)));
  } catch {
    // Not remembered; nothing to tell anyone.
  }
}

interface SplitBarProps {
  layout: BoardLayout;
  height: number | null;
  onResize: (px: number | null) => void;
  onLayout: (layout: BoardLayout) => void;
}

export function SplitBar({ layout, height, onResize, onLayout }: SplitBarProps): JSX.Element {
  const drag = useRef<{ y: number; height: number } | null>(null);
  const current = height ?? LOW_DEFAULT_PX;
  if (layout === 'agents') {
    return (
      <div className="bt-split">
        <span className="bt-split__space" />
        <button type="button" onClick={() => onLayout('both')}>
          Show terminal
        </button>
      </div>
    );
  }
  const stop = (event: PointerEvent<HTMLDivElement>): void => {
    drag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  };
  return (
    <div className="bt-split">
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Height of the terminal"
        aria-valuemin={LOW_MIN_PX}
        aria-valuenow={current}
        tabIndex={0}
        className="bt-split__grip"
        title="Drag to make the terminal taller or shorter. Double-click for the usual height."
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          drag.current = { y: event.clientY, height: current };
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (drag.current !== null) onResize(clampLowHeight(drag.current.height - (event.clientY - drag.current.y)));
        }}
        onPointerUp={stop}
        onPointerCancel={stop}
        onDoubleClick={() => onResize(null)}
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            onResize(clampLowHeight(current + (event.key === 'ArrowUp' ? STEP_PX : -STEP_PX)));
          } else if (event.key === 'Home') {
            event.preventDefault();
            onResize(null);
          }
        }}
      />
      <button type="button" title="Give the terminal the whole window" onClick={() => onLayout('terminal')}>
        Full size
      </button>
      <button type="button" title="Give the agents the whole window. The session stays open." onClick={() => onLayout('agents')}>
        Hide
      </button>
    </div>
  );
}
