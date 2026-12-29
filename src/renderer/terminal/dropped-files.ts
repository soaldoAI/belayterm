/**
 * Which dropped files go to the server (RTM F-22g). Pictures only, by the type the system
 * gives them; main checks the bytes again and is the one that decides. A few at a time:
 * each becomes a file on the server and a path typed into the session.
 */

/** The part of a dropped File this looks at, so it can be tested without a DOM. */
export interface DroppedFileLike {
  type: string;
  size: number;
}

/** More at once is more likely a mis-drop of a folder's worth than pictures for an agent. */
export const MAX_DROPPED_PICTURES = 5;

/** The same limit main holds pasted and dropped pictures to. */
export const MAX_DROPPED_BYTES = 25 * 1024 * 1024;

export interface DropPlan<T> {
  /** Sent to main, in the order dropped. */
  send: T[];
  /** Why some were left out, for the note under the terminal, or null when none were. */
  note: string | null;
}

export function planDrop<T extends DroppedFileLike>(files: readonly T[]): DropPlan<T> {
  const pictures = files.filter((file) => file.type === 'image/png' || file.type === 'image/jpeg');
  const fitting = pictures.filter((file) => file.size > 0 && file.size <= MAX_DROPPED_BYTES);
  const send = fitting.slice(0, MAX_DROPPED_PICTURES);
  if (pictures.length === 0) {
    return { send, note: 'Only pictures (PNG or JPEG) can be dropped into a session.' };
  }
  const notes: string[] = [];
  if (pictures.length < files.length) notes.push('only the pictures were used');
  if (fitting.length < pictures.length) notes.push('a picture over 25 MB was left out');
  if (fitting.length > send.length) notes.push(`only the first ${String(MAX_DROPPED_PICTURES)} were used`);
  return { send, note: notes.length === 0 ? null : `Dropped: ${notes.join(', ')}.` };
}

/** A drag is worth taking over only when it carries files; dragged text is left alone. */
export function carriesFiles(types: readonly string[] | null | undefined): boolean {
  return types?.includes('Files') === true;
}
