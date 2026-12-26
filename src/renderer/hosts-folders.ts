/**
 * Sessions grouped by the folder they were started in (RTM F-27): host, then project folder,
 * then its sessions. Pure, so the rule for when to group is tested on its own.
 */
import type { TmuxSession } from './types';

export interface FolderGroup {
  /** As main gave it (`~/code/app`), or null for the sessions whose folder is unknown. */
  folder: string | null;
  /** What the row says: the folder's last part, which is what tells projects apart. */
  label: string;
  sessions: TmuxSession[];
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
 * Null only when no session has a known folder. Otherwise the groups, by label then path,
 * with the unknown folder last, and each group's sessions in the order tmux listed them.
 */
export function groupByFolder(sessions: readonly TmuxSession[]): FolderGroup[] | null {
  const byFolder = new Map<string | null, TmuxSession[]>();
  for (const session of sessions) {
    const list = byFolder.get(session.folder) ?? [];
    list.push(session);
    byFolder.set(session.folder, list);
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
  }));
  return groups.sort((a, b) => {
    if (a.folder === null || b.folder === null) {
      return a.folder === null ? 1 : -1;
    }
    return a.label.localeCompare(b.label) || a.folder.localeCompare(b.folder);
  });
}
