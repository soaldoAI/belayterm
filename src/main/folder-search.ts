/**
 * What a Folder box's text asks the server for, and the answer put in order (owner 2026-12-31).
 *
 * A path is completed as a shell's Tab does: `~/Doc` looks inside `~` for names with "Doc" in
 * them. Anything else is a name to look for, a few levels below home. Whatever is found is only
 * offered: the box still sends its text through the same checks as text typed by hand.
 */
import {
  findFoldersCommand,
  findFoldersInput,
  parseSessionFolder,
  type FolderSearchKind,
  type RemoteCommand,
  type SessionFolder,
} from './tmux/commands.js';

/** The most folders a box is given. More than fit on screen; typing more narrows it. */
export const MAX_FOLDERS_SHOWN = 50;

export interface FolderSearch {
  kind: FolderSearchKind;
  /** Where to look, as the user would write it: `~`, `~/x` or `/x`. */
  folder: SessionFolder;
  /** The typed part of the name; may be empty. */
  name: string;
}

/** The search a text stands for, or null when it is nothing that can be looked for. */
export function planFolderSearch(text: unknown): FolderSearch | null {
  if (typeof text !== 'string') {
    return null;
  }
  const typed = text === '~' ? '~/' : text;
  if (typed.startsWith('~/') || typed.startsWith('/')) {
    // The whole text passes the folder rules, so both halves do.
    if (parseSessionFolder(typed) === null) {
      return null;
    }
    const slash = typed.lastIndexOf('/');
    const folder = parseSessionFolder(slash === 0 ? '/' : typed.slice(0, slash));
    const name = typed.slice(slash + 1);
    return folder === null ? null : { kind: name.startsWith('.') ? 'inside-hidden' : 'inside', folder, name };
  }
  // A name is part of a path as well: what could not be one is not looked for. One letter is
  // in half of all names, and `~alice` is a home folder this does not know.
  const name = typed.trim();
  if ([...name].length < 2 || name.includes('/') || name.startsWith('~') || parseSessionFolder(`~/${name}`) === null) {
    return null;
  }
  return { kind: 'below', folder: '~' as SessionFolder, name };
}

export function folderSearchCommand(search: FolderSearch): { command: RemoteCommand; input: Buffer } {
  // `*`, `?`, `[` and `\\` in a typed name are those characters, not a pattern.
  const name = search.name.replace(/[*?[\\]/g, '\\$&');
  return { command: findFoldersCommand(search.kind), input: findFoldersInput(search.folder, `${search.kind === 'inside-hidden' ? '' : '*'}${name}*`) };
}

/** The folders in `find`'s answer, as the user would write them, likeliest first. */
export function parseFoundFolders(search: FolderSearch, stdout: string): string[] {
  const base = search.folder === '/' ? '/' : `${search.folder}/`;
  const wanted = search.name.toLowerCase();
  const rank = (path: string): number => {
    const last = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
    return last === wanted ? 0 : last.startsWith(wanted) ? 1 : 2;
  };
  return stdout
    .split('\n')
    .filter((line) => line.startsWith('./'))
    .map((line) => line.slice(2))
    // A name with a character the box could not send back is not offered.
    .filter((path) => path !== '' && parseSessionFolder(`${base}${path}`) !== null)
    .sort((a, b) => rank(a) - rank(b) || a.split('/').length - b.split('/').length || a.localeCompare(b))
    .slice(0, MAX_FOLDERS_SHOWN)
    .map((path) => `${base}${path}`);
}
