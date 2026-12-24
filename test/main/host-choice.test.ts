// RTM F-12: which hosts belayterm shows. Stored in belayterm's own preferences, never ~/.ssh.
import { describe, expect, it } from 'vitest';
import { choiceKind, isShown, MAX_CHOSEN_HOSTS, parseHostChoice, withAddedHost } from '../../src/main/host-choice';
import { createHostService } from '../../src/main/ssh/host-service';
import type { HostChoice } from '../../src/shared/ipc';
import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';

describe('parseHostChoice', () => {
  it('takes exactly { all: true } or { aliases: [...] }', () => {
    expect(parseHostChoice({ all: true })).toEqual({ all: true });
    expect(parseHostChoice({ aliases: ['web', 'db', 'web'] })).toEqual({ aliases: ['web', 'db'] });
    expect(parseHostChoice({ aliases: [] })).toEqual({ aliases: [] });
  });

  it.each([
    ['null', null],
    ['an array', ['web']],
    ['all: false', { all: false }],
    ['both keys', { all: true, aliases: [] }],
    ['an extra key', { aliases: [], path: '/etc/passwd' }],
    ['a non-string alias', { aliases: [1] }],
    ['an empty alias', { aliases: [''] }],
    ['an alias far too long', { aliases: ['a'.repeat(256)] }],
    ['too many aliases', { aliases: Array.from({ length: MAX_CHOSEN_HOSTS + 1 }, (_, i) => `h${String(i)}`) }],
  ])('refuses %s', (_label, value) => {
    expect(parseHostChoice(value)).toBeNull();
  });
});

describe('what is shown', () => {
  it('shows everything until the user has answered, and when they chose all', () => {
    expect(choiceKind(null)).toBe('unset');
    expect(isShown(null, 'web')).toBe(true);
    expect(isShown({ all: true }, 'web')).toBe(true);
  });

  it('shows only the chosen aliases otherwise', () => {
    expect(choiceKind({ aliases: ['web'] })).toBe('chosen');
    expect(isShown({ aliases: ['web'] }, 'web')).toBe(true);
    expect(isShown({ aliases: ['web'] }, 'db')).toBe(false);
  });

  it('shows a host the user just added in belayterm', () => {
    expect(withAddedHost(null, 'new')).toEqual({ all: true });
    expect(withAddedHost({ all: true }, 'new')).toEqual({ all: true });
    expect(withAddedHost({ aliases: ['web'] }, 'new')).toEqual({ aliases: ['web', 'new'] });
  });
});

describe('the host service', () => {
  it('marks hosts shown from the stored choice, and keeps only aliases that exist', async () => {
    let stored: HostChoice | null = null;
    const service = createHostService({
      files: fixtureFiles,
      environment: fixtureEnvironment(),
      connector: () => Promise.reject(new Error('not used')),
      hostChoice: {
        get: () => stored,
        set: (choice) => {
          stored = choice;
        },
      },
    });
    const first = await service.list();
    expect(first.choice).toBe('unset');
    expect(first.hosts.length).toBeGreaterThan(1);
    expect(first.hosts.every((host) => host.shown)).toBe(true);
    const [keep] = first.hosts;
    const after = await service.setShown({ aliases: [keep!.alias, 'not-a-host'] });
    expect(stored).toEqual({ aliases: [keep!.alias] });
    expect(after.choice).toBe('chosen');
    expect(after.hosts.filter((host) => host.shown).map((host) => host.alias)).toEqual([keep!.alias]);
    const all = await service.setShown({ all: true });
    expect(all.choice).toBe('all');
    expect(all.hosts.every((host) => host.shown)).toBe(true);
  });
});
