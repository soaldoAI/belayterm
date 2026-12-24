import type { HostChoice, HostList } from '../../src/shared/ipc';

/** What main does with a host choice, for the renderer's fake bridges: marks each host shown or not. */
export function applyChoice(list: HostList, choice: HostChoice): HostList {
  const all = 'all' in choice;
  return {
    ...list,
    choice: all ? 'all' : 'chosen',
    hosts: list.hosts.map((host) => ({ ...host, shown: all || choice.aliases.includes(host.alias) })),
  };
}
