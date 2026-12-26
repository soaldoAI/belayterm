/**
 * The web links each attached session has printed (owner 2026-12-26: links open on this
 * computer).
 *
 * Why main keeps this: the security review of 2026-12-22 gave the window no way to open links,
 * because a compromised page could otherwise send data out in a URL of its choosing. Main now
 * opens a link straight away only if this record shows the pane printed it. A link the window
 * names that no pane printed is not refused outright (a program may split one across lines),
 * but main asks the user first, in its own dialog, showing the address.
 *
 * Bounded: the most recent links per attachment, and a short tail of each window's output so
 * a link split between two chunks is still seen. Nothing here is written anywhere or logged.
 */
import { StringDecoder } from 'node:string_decoder';

import { findLinks } from '../shared/links.js';

/** Links remembered per attachment, most recent kept. */
export const MAX_SEEN_LINKS = 512;
/** Characters of a window's output kept to join with its next chunk. */
const TAIL = 4096;

/** OSC 8 hyperlinks: ESC ] 8 ; params ; URI ST, ST being BEL or ESC \. */
// eslint-disable-next-line no-control-regex -- escape sequences are made of control characters
const OSC8 = /\u001b\]8;[^;\u0007\u001b]*;([^\u0007\u001b]*)(?:\u0007|\u001b\\)/g;
/** Any OSC string, CSI sequence or two-byte escape, removed before looking for plain links. */
// eslint-disable-next-line no-control-regex -- escape sequences are made of control characters
const ESCAPES = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;

interface Window {
  decoder: StringDecoder;
  tail: string;
}

interface Seen {
  windows: Map<string, Window>;
  /** Insertion-ordered, so the oldest is dropped first. */
  links: Map<string, true>;
}

export class SeenLinks {
  private readonly byAttachment = new Map<string, Seen>();

  record(attachId: string, windowId: string, data: Buffer): void {
    let seen = this.byAttachment.get(attachId);
    if (seen === undefined) {
      seen = { windows: new Map(), links: new Map() };
      this.byAttachment.set(attachId, seen);
    }
    let window = seen.windows.get(windowId);
    if (window === undefined) {
      window = { decoder: new StringDecoder('utf8'), tail: '' };
      seen.windows.set(windowId, window);
    }
    const text = window.tail + window.decoder.write(data);
    window.tail = text.slice(-TAIL);
    for (const match of text.matchAll(OSC8)) {
      for (const link of findLinks(match[1] ?? '')) this.add(seen, link.url);
    }
    for (const link of findLinks(text.replace(ESCAPES, ''))) this.add(seen, link.url);
  }

  /** Whether that attachment's panes printed exactly this link. */
  saw(attachId: string, url: string): boolean {
    return this.byAttachment.get(attachId)?.links.has(url) ?? false;
  }

  forget(attachId: string): void {
    this.byAttachment.delete(attachId);
  }

  private add(seen: Seen, url: string): void {
    seen.links.delete(url);
    seen.links.set(url, true);
    if (seen.links.size > MAX_SEEN_LINKS) {
      const oldest = seen.links.keys().next().value;
      if (oldest !== undefined) seen.links.delete(oldest);
    }
  }
}
