/**
 * The user's own folder groups (RTM F-27c, F-27d): which group a session is listed under when
 * the user moved it, and the empty groups they made. Per host, kept on this computer only.
 *
 * Why a layout and not a change on the server: tmux records where a session started and has
 * no way to change it afterwards, and nothing about grouping is worth a command on the host.
 * So moving a session changes only where belayterm lists it; the session itself is untouched.
 *
 * Shared so that main checks every value before it reaches the preferences file and the
 * renderer checks what it reads back, with the same rules.
 */

export interface FolderLayout {
  /** Session NAME → the folder it is listed under. By name, because tmux reuses `$N` ids. */
  moved: Record<string, string>;
  /** Groups the user made that may hold no session yet, in the order they were made. */
  extra: string[];
}

/** Per host id. */
export type FolderLayouts = Record<string, FolderLayout>;

/** The same limit main puts on a folder to start a session in. */
export const MAX_LAYOUT_FOLDER_LENGTH = 1024;
/** Longer than any name tmux will list in a sidebar a person reads. */
export const MAX_LAYOUT_SESSION_NAME_LENGTH = 256;
/** More moved sessions than one host has ever held; past it a list is not one a person made. */
export const MAX_MOVED_SESSIONS = 500;
export const MAX_EXTRA_FOLDERS = 100;
/** Hosts, as for the host order. */
export const MAX_LAYOUT_HOSTS = 1000;

/** C0 and C1 controls, the replacement character and the two line separators. */
function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0xfffd || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

/**
 * A folder as the sidebar shows them: `~`, `~/…` or absolute, on one line, with no trailing
 * `/` (so `~/app/` and `~/app` are one group). Null for anything else.
 */
export function normalizeLayoutFolder(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  let folder = value.trim();
  while (folder.length > 1 && folder.endsWith('/')) {
    folder = folder.slice(0, -1);
  }
  if (folder.length === 0 || folder.length > MAX_LAYOUT_FOLDER_LENGTH || hasControl(folder)) {
    return null;
  }
  if (!(folder === '~' || folder.startsWith('~/') || folder.startsWith('/'))) {
    return null;
  }
  return folder;
}

export function isLayoutSessionName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_LAYOUT_SESSION_NAME_LENGTH &&
    !hasControl(value) &&
    // Not a name that would reach into Object.prototype when used as a key.
    value !== '__proto__'
  );
}

export function emptyLayout(): FolderLayout {
  return { moved: {}, extra: [] };
}

export function isEmptyLayout(layout: FolderLayout): boolean {
  return Object.keys(layout.moved).length === 0 && layout.extra.length === 0;
}

/**
 * Exactly `{ moved, extra }` with every key and folder checked, or null. Strict: main refuses
 * the whole value rather than storing part of it.
 */
export function parseFolderLayout(value: unknown): FolderLayout | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes('moved') || !keys.includes('extra')) {
    return null;
  }
  const moved = record['moved'];
  const extra = record['extra'];
  if (typeof moved !== 'object' || moved === null || Array.isArray(moved) || !Array.isArray(extra)) {
    return null;
  }
  const movedEntries = Object.entries(moved as Record<string, unknown>);
  if (movedEntries.length > MAX_MOVED_SESSIONS || extra.length > MAX_EXTRA_FOLDERS) {
    return null;
  }
  const result: FolderLayout = { moved: Object.create(null) as Record<string, string>, extra: [] };
  for (const [name, folder] of movedEntries) {
    const clean = normalizeLayoutFolder(folder);
    if (!isLayoutSessionName(name) || clean === null) {
      return null;
    }
    result.moved[name] = clean;
  }
  for (const folder of extra) {
    const clean = normalizeLayoutFolder(folder);
    if (clean === null) {
      return null;
    }
    if (!result.extra.includes(clean)) {
      result.extra.push(clean);
    }
  }
  // A plain object again, so it serialises and compares like any other.
  return { moved: { ...result.moved }, extra: result.extra };
}

/**
 * Every host's layout, read back from the preferences file. Lenient where `parseFolderLayout`
 * is strict: a host whose entry is damaged is dropped, the others are kept.
 */
export function parseFolderLayouts(value: unknown): FolderLayouts {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_LAYOUT_HOSTS) {
    return {};
  }
  const layouts: FolderLayouts = {};
  for (const [hostId, layout] of entries) {
    const parsed = parseFolderLayout(layout);
    if (hostId.length > 0 && hostId.length <= 255 && hostId !== '__proto__' && parsed !== null && !isEmptyLayout(parsed)) {
      layouts[hostId] = parsed;
    }
  }
  return layouts;
}
