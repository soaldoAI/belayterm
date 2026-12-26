// RTM F-27: when sessions are grouped by folder, and how the groups are named and ordered.
import { describe, expect, it } from 'vitest';
import { folderLabel, groupByFolder } from '../../src/renderer/hosts-folders';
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
