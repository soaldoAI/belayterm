/**
 * Which hosts from `~/.ssh/config` belayterm shows (RTM F-12, owner 2026-12-23): all of
 * them, or the ones the user picked. Asked once on first start, changeable in Settings.
 *
 * Nothing is written to `~/.ssh` for this. The choice is a list of aliases in belayterm's own
 * preferences, so taking a host out of belayterm never touches the user's own config, and
 * `ssh <alias>` keeps working as before.
 */
import type { HostChoice, HostChoiceKind } from '../shared/ipc.js';

export type { HostChoice, HostChoiceKind };

/** More than anyone keeps in an ssh config. A longer list is not one this app wrote. */
export const MAX_CHOSEN_HOSTS = 1000;
/** Longer than any alias `listHosts` produces; the same bound `parseHostId` uses. */
const MAX_ALIAS_LENGTH = 255;

/** The stored and the sent form alike: exactly `{ all: true }` or `{ aliases: [...] }`. */
export function parseHostChoice(value: unknown): HostChoice | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const keys = Object.keys(value);
  const record = value as Record<string, unknown>;
  if (keys.length === 1 && keys[0] === 'all' && record['all'] === true) {
    return { all: true };
  }
  if (keys.length !== 1 || keys[0] !== 'aliases') {
    return null;
  }
  const aliases = record['aliases'];
  if (
    !Array.isArray(aliases) ||
    aliases.length > MAX_CHOSEN_HOSTS ||
    !aliases.every((alias) => typeof alias === 'string' && alias.length > 0 && alias.length <= MAX_ALIAS_LENGTH)
  ) {
    return null;
  }
  return { aliases: [...new Set(aliases as string[])] };
}

export function choiceKind(choice: HostChoice | null): HostChoiceKind {
  if (choice === null) {
    return 'unset';
  }
  return 'all' in choice ? 'all' : 'chosen';
}

/**
 * Whether a host is shown. Before the user has answered, everything is: nothing should
 * vanish from the sidebar of someone upgrading, before they were asked.
 */
export function isShown(choice: HostChoice | null, alias: string): boolean {
  return choice === null || 'all' in choice || choice.aliases.includes(alias);
}

/**
 * After the user adds a host in belayterm, it is shown: they just asked for it. An unanswered
 * choice becomes "all", since nothing was hidden yet.
 */
export function withAddedHost(choice: HostChoice | null, alias: string): HostChoice {
  if (choice === null || 'all' in choice) {
    return { all: true };
  }
  return choice.aliases.includes(alias) ? choice : { aliases: [...choice.aliases, alias] };
}
