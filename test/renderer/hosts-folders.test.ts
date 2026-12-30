// RTM F-27: when sessions are grouped by folder, and how the groups are named and ordered.
import { describe, expect, it } from 'vitest';
import {
  addFolder,
  folderLabel,
  groupByFolder,
  listedFolder,
  moveSession,
  removeFolder,
  renameInLayout,
} from '../../src/renderer/hosts-folders';
import type { TmuxSession } from '../../src/renderer/types';

const at = (name: string, folder: string | null): TmuxSession => ({
  id: `$${name}`,
  name,
  attached: false,
  attachedClients: 0,
  windowCount: 1,
  agentStatus: null,
  windowStatuses: [],
  windows: [],
  folder,
});

describe('groupByFolder', () => {
  // Owner 2026-12-26: always host, folder, sessions, so a folder's "+" is always there. Before
  // 0.1.11 one folder stayed flat; now flat only when tmux named no folder at all.
  it('groups even one folder, and stays flat only when no folder is known', () => {
    expect(groupByFolder([])).toBeNull();
    expect(groupByFolder([at('a', null), at('b', null)])).toBeNull();
    expect(groupByFolder([at('a', '~/x')])?.map((group) => [group.label, group.sessions.length])).toEqual([['x', 1]]);
    expect(groupByFolder([at('a', '~/x'), at('b', '~/x')])?.map((group) => [group.label, group.sessions.length])).toEqual([['x', 2]]);
  });

  it('groups as soon as there are two folders, unknown counting as one', () => {
    expect(groupByFolder([at('a', '~/x'), at('b', null)])?.map((group) => group.label)).toEqual(['x', 'Other']);
  });

  it('keeps two folders with the same last part apart, ordered by their paths', () => {
    const groups = groupByFolder([at('a', '/srv/b/app'), at('b', '/srv/a/app')]);
    expect(groups?.map((group) => group.folder)).toEqual(['/srv/a/app', '/srv/b/app']);
  });

  it('keeps tmux\'s order inside a group', () => {
    const groups = groupByFolder([at('z', '/p'), at('m', '/q'), at('a', '/p')]);
    expect(groups?.find((group) => group.folder === '/p')?.sessions.map((session) => session.name)).toEqual(['z', 'a']);
  });
});

// RTM F-27c, F-27d: the user's own groups. Only where belayterm lists a session changes.
describe('the user\'s own folder groups', () => {
  const empty = { moved: {}, extra: [] };
  const sessions = [at('api', '~/code/api'), at('web', '~/code/web'), at('misc', null)];

  it('lists a moved session under the folder the user chose, and keeps tmux\'s folder on it', () => {
    const layout = moveSession(empty, sessions[0]!, '~/code/web');
    const groups = groupByFolder(sessions, layout);
    expect(groups?.map((group) => [group.label, group.sessions.map((session) => session.name)])).toEqual([
      ['web', ['api', 'web']],
      ['Other', ['misc']],
    ]);
    expect(listedFolder(sessions[0]!, layout)).toBe('~/code/web');
    expect(sessions[0]!.folder).toBe('~/code/api');
  });

  it('forgets the move when a session goes back to where it started', () => {
    const moved = moveSession(empty, sessions[0]!, '~/code/web');
    expect(moveSession(moved, sessions[0]!, '~/code/api').moved).toEqual({});
    expect(moveSession(moved, sessions[0]!, null).moved).toEqual({});
  });

  it('shows an empty group the user made, marked as theirs, even when tmux named no folder', () => {
    const layout = addFolder(empty, '~/code/next');
    expect(groupByFolder([at('misc', null)], layout)?.map((group) => [group.label, group.sessions.length, group.own])).toEqual([
      ['next', 0, true],
      ['Other', 1, false],
    ]);
    expect(groupByFolder([], layout)?.map((group) => group.folder)).toEqual(['~/code/next']);
    expect(addFolder(layout, '~/code/next')).toBe(layout);
  });

  it('removes a group the user made, sending its moved sessions back to where they started', () => {
    const layout = moveSession(addFolder(empty, '~/code/next'), sessions[0]!, '~/code/next');
    const after = removeFolder(layout, '~/code/next');
    expect(after).toEqual(empty);
    expect(groupByFolder(sessions, after)?.map((group) => group.folder)).toEqual(['~/code/api', '~/code/web', null]);
  });

  it('keeps a renamed session in the group it was put in', () => {
    const layout = moveSession(empty, sessions[0]!, '~/code/web');
    expect(renameInLayout(layout, 'api', 'api2').moved).toEqual({ api2: '~/code/web' });
    expect(renameInLayout(empty, 'web', 'web2')).toBe(empty);
  });

  it('is what it was without a layout', () => {
    expect(groupByFolder(sessions, empty)).toEqual(groupByFolder(sessions));
  });
});

describe('folderLabel', () => {
  it.each([
    ['~/code/belayterm', 'belayterm'],
    ['~', '~'],
    ['/', '/'],
    ['/srv/app', 'app'],
  ])('labels %j as %j', (folder, label) => {
    expect(folderLabel(folder)).toBe(label);
  });
});
