/**
 * Right-click on a host: the same two actions as the row's button and its keys, where a
 * mouse user looks for them. Rendered by the renderer rather than as a native menu so it needs
 * no new IPC channel — Connect and Disconnect already have one each.
 *
 * Closes on Escape, on a click anywhere else, and when the window loses focus, so it can never
 * be left floating over a host it no longer describes.
 */

import { useEffect, useRef } from 'react';
import type { JSX } from 'react';
import './HostContextMenu.css';

export interface HostContextMenuItem {
  label: string;
  enabled: boolean;
  onSelect: () => void;
}

interface HostContextMenuProps {
  /** Names the host, for a screen reader: "Actions for web". */
  title: string;
  x: number;
  y: number;
  items: HostContextMenuItem[];
  onClose: () => void;
}

export function HostContextMenu({ title, x, y, items, onClose }: HostContextMenuProps): JSX.Element {
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // First enabled item takes focus, so the keyboard can act at once.
    menu.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus();

    const onPointer = (event: MouseEvent): void => {
      if (menu.current !== null && !menu.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('mousedown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('mousedown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);

  return (
    <div
      ref={menu}
      role="menu"
      aria-label={title}
      className="bt-contextmenu"
      // Kept inside the window: a menu opened near the bottom edge opens upwards instead.
      style={{ left: Math.min(x, window.innerWidth - 180), top: Math.min(y, window.innerHeight - (items.length * 30 + 12)) }}
    >
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          className="bt-contextmenu__item"
          disabled={!item.enabled}
          onClick={() => {
            onClose();
            item.onSelect();
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
