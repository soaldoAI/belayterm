/**
 * Pushing from main to the renderer: menu commands, and host connection state.
 *
 * One module so every push goes through a channel name the compiler has checked against
 * the contract, rather than through a bare string at a dozen call sites — and so that "what
 * can main send to the renderer" is answered by reading this file.
 *
 * The electron import is type-only, which keeps this module loadable outside Electron.
 */
import type { BrowserWindow } from 'electron';
import type { AttachEvent, AttachEventChannel, HostEvent, HostStateEvent, LocalEvent, LocalEventChannel, MainEvent } from '../shared/ipc.js';

const HOST_STATE: HostEvent = 'hosts:state';
const ATTACH_EVENT: AttachEventChannel = 'attach:event';
const LOCAL_EVENT: LocalEventChannel = 'local:event';

export function sendMenuCommand(window: BrowserWindow, command: MainEvent): void {
  // A menu accelerator can fire in the gap between a window starting to close and its
  // webContents going away; sending to a destroyed window throws.
  if (window.isDestroyed()) {
    return;
  }
  window.webContents.send(command);
}

/**
 * Tells a renderer that a host's connection state changed.
 *
 * The payload is rebuilt field by field rather than passed through. `HostStateEvent` is the
 * whole of what may cross, and spreading a wider object here is how an address or an error
 * message would start crossing without anyone having decided it should.
 */
export function sendHostState(window: BrowserWindow, event: HostStateEvent): void {
  if (window.isDestroyed()) {
    return;
  }
  const payload: HostStateEvent = {
    id: event.id,
    state: event.state,
    reason: event.reason,
    failedHop: event.failedHop,
  };
  window.webContents.send(HOST_STATE, payload);
}

/**
 * Tells a renderer what an attached session did. Rebuilt per kind, like `sendHostState`, so
 * only the fields the contract names can cross.
 */
export function sendAttachEvent(window: BrowserWindow, event: AttachEvent): void {
  if (window.isDestroyed()) {
    return;
  }
  let payload: AttachEvent;
  switch (event.kind) {
    case 'windows':
      payload = {
        attachId: event.attachId,
        kind: 'windows',
        windows: event.windows.map((window) => ({
          id: window.id,
          index: window.index,
          name: window.name,
          active: window.active,
          panes: window.panes,
          columns: window.columns,
          rows: window.rows,
        })),
      };
      break;
    case 'output':
    case 'reset':
      payload = { attachId: event.attachId, kind: event.kind, windowId: event.windowId, data: event.data };
      break;
    case 'journal':
      payload = {
        attachId: event.attachId,
        kind: 'journal',
        journal: { on: event.journal.on, recording: event.journal.recording, panes: event.journal.panes },
      };
      break;
    case 'sizing':
      payload = { attachId: event.attachId, kind: 'sizing', biggerElsewhere: event.biggerElsewhere };
      break;
    case 'ended':
      payload = { attachId: event.attachId, kind: 'ended', reason: event.reason };
      break;
  }
  window.webContents.send(ATTACH_EVENT, payload);
}

/** The terminal panel's shells. Rebuilt field by field, like the others, so nothing extra crosses. */
export function sendLocalEvent(window: BrowserWindow, event: LocalEvent): void {
  if (window.isDestroyed()) {
    return;
  }
  const payload: LocalEvent =
    event.kind === 'output'
      ? { termId: event.termId, kind: 'output', data: event.data }
      : { termId: event.termId, kind: 'exit', code: event.code };
  window.webContents.send(LOCAL_EVENT, payload);
}
