/**
 * The app icon's badge: how many windows, across connected hosts, look as if they are waiting
 * for the user (DESIGN §5, phase 7b). A hint like the rest — so the count must never outlive
 * the evidence for it: a host that disconnects, fails to list, or leaves the config takes its
 * share with it.
 *
 * The pane report is real tmux 3.5a output (capture-panes.sh), read two minutes after it was
 * taken, when its "Continue? [y/N]" and agent-like `❯` windows have been quiet long enough to count.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { HostStateEvent } from '@shared/ipc';

import { createHostService, type HostService } from '../../src/main/ssh/host-service';
import type { OpenConnection } from '../../src/main/ssh/transport';
import type { ConfigFiles } from '../../src/main/ssh/config-load';
import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';
import { paneCaptures, section, tmuxCaptures } from '../helpers/tmux-fixtures';

const LISTED = section(tmuxCaptures().find((capture) => capture.version === 'tmux 3.5a')!, 'list-sessions');
const CAPTURED = section(paneCaptures().find((capture) => capture.version === 'tmux 3.5a')!, 'panes');
/** The same report, two minutes on: two windows ("Continue? [y/N]" and the `❯` one) awaiting the user. */
const QUIET = CAPTURED.output.replace(/^@@now (\d+)/, (_match, now: string) => `@@now ${String(Number(now) + 120)}`);

let counts: number[];
let events: HostStateEvent[];
/** What the next status script run answers; null makes it fail. */
let paneAnswer: string | null;
let lose: Map<string, () => void>;
let service: HostService;
/** Stands in for the user editing `Host web` out of their config. */
let hideWeb: boolean;
const files: ConfigFiles = {
  ...fixtureFiles,
  read: async (path) => {
    const result = await fixtureFiles.read(path);
    return result.ok && hideWeb ? { ok: true, text: result.text.replace(/^Host web\b/m, 'Host renamed') } : result;
  },
};

function connection(id: string): OpenConnection {
  return {
    close: () => undefined,
    onLost: (listener) => lose.set(id, listener),
    run: (command) => {
      if (command.includes('list-panes')) {
        return paneAnswer === null
          ? Promise.reject(new Error('channel closed'))
          : Promise.resolve({ code: 0, stdout: paneAnswer, stderr: '' });
      }
      return Promise.resolve({ code: LISTED.code, stdout: LISTED.output, stderr: '' });
    },
    openChannel: () => Promise.reject(new Error('not used here')),
    openShell: () => Promise.reject(new Error('not used here')),
    runWithInput: () => Promise.reject(new Error('not used here')),
  };
}

async function connected(id: string): Promise<void> {
  service.connect(id);
  await vi.waitFor(() => expect(events.filter((event) => event.id === id).at(-1)?.state).toBe('connected'));
}

beforeEach(async () => {
  counts = [];
  events = [];
  paneAnswer = QUIET;
  hideWeb = false;
  lose = new Map();
  service = createHostService({
    files,
    environment: fixtureEnvironment(),
    notify: (event) => events.push(event),
    onAwaiting: (count) => counts.push(count),
    connector: (id) => Promise.resolve(connection(id)),
  });
  await service.list();
});

describe('the awaiting count', () => {
  it('counts the windows awaiting the user, summed across hosts', async () => {
    await connected('web');
    await connected('db');
    await service.listSessions('web');
    expect(counts).toEqual([2]);
    await service.listSessions('db');
    expect(counts).toEqual([2, 4]);
  });

  it('is told only when it changes', async () => {
    await connected('web');
    await service.listSessions('web');
    await service.listSessions('web');
    await service.listSessions('web');
    expect(counts).toEqual([2]);
  });

  it('is nothing at all while nothing waits — the capture as taken, three seconds in', async () => {
    paneAnswer = CAPTURED.output;
    await connected('web');
    await service.listSessions('web');
    expect(counts).toEqual([]);
  });

  it("drops a host's share when it disconnects", async () => {
    await connected('web');
    await service.listSessions('web');
    service.disconnect('web');
    expect(counts).toEqual([2, 0]);
  });

  it("drops a host's share when its connection is lost", async () => {
    await connected('web');
    await service.listSessions('web');
    lose.get('web')?.();
    await vi.waitFor(() => expect(counts).toEqual([2, 0]));
  });

  it("drops a host's share when the status script fails — no evidence is not old evidence", async () => {
    await connected('web');
    await service.listSessions('web');
    paneAnswer = null;
    await service.listSessions('web');
    expect(counts).toEqual([2, 0]);
  });

  it("drops a host's share when the host leaves the config", async () => {
    await connected('web');
    await service.listSessions('web');
    // The user renames the host in ~/.ssh/config; the next list() no longer has `web`.
    hideWeb = true;
    await service.list();
    expect(counts).toEqual([2, 0]);
  });
});
