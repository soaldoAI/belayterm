/**
 * Routes terminal bytes to the terminal of the tab they belong to.
 *
 * Kept out of React state on purpose: output arrives many times a second, and a re-render per
 * chunk would redraw the whole window to append a few characters. A tab's terminal registers
 * a sink here; bytes that arrive before it exists (the first screen of a new tab usually does)
 * wait, up to a bound, and are replayed the moment it does.
 */

export interface TerminalSink {
  write(data: Uint8Array): void;
  /** Clear everything, then write `data`: the screen as it is now. */
  reset(data: Uint8Array): void;
}

type Pending = { kind: 'write' | 'reset'; data: Uint8Array };

/** More than any screenful; past it, the oldest bytes are dropped — a reset will follow anyway. */
export const MAX_PENDING_BYTES = 4 * 1024 * 1024;

export class TerminalFeed {
  private readonly sinks = new Map<string, TerminalSink>();
  private readonly pending = new Map<string, { items: Pending[]; bytes: number }>();

  /** Attaches a tab's terminal and replays what it missed. Returns the detach function. */
  connect(windowId: string, sink: TerminalSink): () => void {
    this.sinks.set(windowId, sink);
    const waiting = this.pending.get(windowId);
    this.pending.delete(windowId);
    for (const item of waiting?.items ?? []) {
      if (item.kind === 'reset') {
        sink.reset(item.data);
      } else {
        sink.write(item.data);
      }
    }
    return () => {
      if (this.sinks.get(windowId) === sink) {
        this.sinks.delete(windowId);
      }
    };
  }

  write(windowId: string, data: Uint8Array): void {
    this.deliver(windowId, { kind: 'write', data });
  }

  reset(windowId: string, data: Uint8Array): void {
    this.deliver(windowId, { kind: 'reset', data });
  }

  /** Drops everything held for windows not in `keep` — closed tabs, or a finished attachment. */
  retain(keep: ReadonlySet<string>): void {
    for (const windowId of [...this.pending.keys()]) {
      if (!keep.has(windowId)) {
        this.pending.delete(windowId);
      }
    }
  }

  clear(): void {
    this.pending.clear();
  }

  private deliver(windowId: string, item: Pending): void {
    const sink = this.sinks.get(windowId);
    if (sink !== undefined) {
      if (item.kind === 'reset') {
        sink.reset(item.data);
      } else {
        sink.write(item.data);
      }
      return;
    }
    let queue = this.pending.get(windowId);
    if (queue === undefined || item.kind === 'reset') {
      // A reset makes everything before it irrelevant.
      queue = { items: [], bytes: 0 };
      this.pending.set(windowId, queue);
    }
    queue.items.push(item);
    queue.bytes += item.data.length;
    while (queue.bytes > MAX_PENDING_BYTES && queue.items.length > 1) {
      const dropped = queue.items.shift();
      queue.bytes -= dropped?.data.length ?? 0;
    }
  }
}
