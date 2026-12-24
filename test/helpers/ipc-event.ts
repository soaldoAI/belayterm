/**
 * An IPC event as a real belayterm window sends it: from the window's top frame, showing
 * `app://belayterm/index.html`. The handlers refuse anything else (handlers.ts, `isOwnPage`).
 */
export const OWN_PAGE_URL = 'app://belayterm/index.html';

export function ownPageEvent(url: string = OWN_PAGE_URL): { sender: { id: number; mainFrame: { url: string } }; senderFrame: { url: string } } {
  const mainFrame = { url };
  return { sender: { id: 1, mainFrame }, senderFrame: mainFrame };
}

/** From a frame INSIDE the page — an iframe, were one ever allowed. */
export function subFrameEvent(): { sender: { id: number; mainFrame: { url: string } }; senderFrame: { url: string } } {
  return { sender: { id: 1, mainFrame: { url: OWN_PAGE_URL } }, senderFrame: { url: OWN_PAGE_URL } };
}
