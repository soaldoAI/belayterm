/**
 * Sessions grouped by the folder they were started in (RTM F-27): host, then project folder,
 * then its sessions. Pure, so the rule for when to group is tested on its own.
 */
import type { FolderLayout } from '../shared/folder-layout';
import type { TmuxSession } from './types';

export interface FolderGroup {
  /** As main gave it (`~/code/app`), or null for the sessions whose folder is unknown. */
  folder: string | null;
  /** What the row says: the folder's last part, which is what tells projects apart. */
  label: string;
  sessions: TmuxSession[];
  /** A group the user made (F-27d). Offered for removal while it holds no session. */
  own: boolean;
}

/** Shown for sessions tmux gave no usable folder for. */
export const UNKNOWN_FOLDER_LABEL = 'Other';

/** The last part of a folder, so `~/code/belayterm` reads as `belayterm`. */
export function folderLabel(folder: string): string {
  if (folder === '~' || folder === '/') {
    return folder;
  }
  return folder.slice(folder.lastIndexOf('/') + 1) || folder;
}

/**
 * Where belayterm lists a session: the folder the user moved it to (F-27c), else the one tmux
 * says it started in. Only the listing changes; tmux keeps its own.
 */
export function listedFolder(session: TmuxSession, layout?: FolderLayout): string | null {
  return layout?.moved[session.name] ?? session.folder;
}

/**
 * Null only when no session has a known folder and the user made no group. Otherwise the
 * groups, by label then path, with the unknown folder last, and each group's sessions in the
 * order tmux listed them. `layout` is the user's own: moved sessions and empty groups.
 */
export function groupByFolder(sessions: readonly TmuxSession[], layout?: FolderLayout): FolderGroup[] | null {
  const byFolder = new Map<string | null, TmuxSession[]>();
  for (const session of sessions) {
    const folder = listedFolder(session, layout);
    const list = byFolder.get(folder) ?? [];
    list.push(session);
    byFolder.set(folder, list);
  }
  const own = new Set(layout?.extra ?? []);
  for (const folder of own) {
    if (!byFolder.has(folder)) byFolder.set(folder, []);
  }
  // Owner 2026-12-26: always host, then folder, then sessions, so the tree looks the same on
  // every host and a folder's "+" is always there. Flat only when tmux named no folder at all.
  if (byFolder.size === 0 || (byFolder.size === 1 && byFolder.has(null))) {
    return null;
  }
  const groups = [...byFolder.entries()].map(([folder, list]) => ({
    folder,
    label: folder === null ? UNKNOWN_FOLDER_LABEL : folderLabel(folder),
    sessions: list,
    own: folder !== null && own.has(folder),
  }));
  return groups.sort((a, b) => {
    if (a.folder === null || b.folder === null) {
      return a.folder === null ? 1 : -1;
    }
    return a.label.localeCompare(b.label) || a.folder.localeCompare(b.folder);
  });
}

/**
 * The layout after listing `session` under `folder`. Back to where it started (or null)
 * forgets the move, so a session the user put back follows tmux again.
 */
export function moveSession(layout: FolderLayout, session: TmuxSession, folder: string | null): FolderLayout {
  const moved = { ...layout.moved };
  if (folder === null || folder === session.folder) {
    delete moved[session.name];
  } else {
    moved[session.name] = folder;
  }
  return { moved, extra: layout.extra };
}

/** The layout with one more group of the user's own; unchanged if it is already there. */
export function addFolder(layout: FolderLayout, folder: string): FolderLayout {
  return layout.extra.includes(folder) ? layout : { moved: layout.moved, extra: [...layout.extra, folder] };
}

/** Removes a group the user made. Sessions moved into it go back to where they started. */
export function removeFolder(layout: FolderLayout, folder: string): FolderLayout {
  const moved = Object.fromEntries(Object.entries(layout.moved).filter(([, to]) => to !== folder));
  return { moved, extra: layout.extra.filter((each) => each !== folder) };
}

/** A renamed session keeps the group the user put it in. */
export function renameInLayout(layout: FolderLayout, from: string, to: string): FolderLayout {
  const folder = layout.moved[from];
  if (folder === undefined || from === to) {
    return layout;
  }
  const moved = { ...layout.moved };
  delete moved[from];
  moved[to] = folder;
  return { moved, extra: layout.extra };
}
