/**
 * Send a secret (RTM F-92) against real git, real awk and real login shells, in containers:
 * mawk (Ubuntu) and busybox awk (Alpine), with bash, zsh, fish and plain sh. What this holds in
 * place: the value arrives exactly, readers of a .env get it back, the rest of the file is
 * untouched, git never sees it, and a refusal or a cut connection leaves the file as it was.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { SecretPlan, SecretProblem } from '@shared/ipc';
import { createSendSecret, type SecretControl, type SecretSource } from '../../src/main/secrets/send-secret';
import { envCheckCommand, envCheckInput, envSaveCommand, envSaveInput, parseSessionFolder } from '../../src/main/tmux/commands';
import type { RemoteResult } from '../../src/main/tmux/sessions';

const run = promisify(execFile);

const IMAGES = [
  {
    name: 'mawk (ubuntu 22.04)',
    image: 'ubuntu:22.04',
    setup: 'apt-get update -qq && apt-get install -qq -y git >/dev/null 2>&1 && useradd -m -s /bin/bash alice',
    shells: ['/bin/bash'],
  },
  {
    name: 'busybox awk (alpine 3.22)',
    image: 'alpine:3.22',
    setup: 'apk add -q git bash zsh fish && adduser -D -s /bin/bash alice',
    shells: ['/bin/bash', '/bin/zsh', '/usr/bin/fish', '/bin/sh'],
  },
  {
    name: 'gawk (alpine 3.22)',
    image: 'alpine:3.22',
    setup: 'apk add -q git bash gawk && adduser -D -s /bin/bash alice',
    shells: ['/bin/bash'],
  },
] as const;

const PREPARE = `
set -e
cd /home/alice
git config --global init.defaultBranch main
mkdir -p plain shop/web
cd shop && git init -q && echo .env > .gitignore
`;

for (const target of IMAGES) {
  describe(target.name, () => {
    let container = '';
    let shell: string = target.shells[0];
    let copied = '';

    function exec(command: string, input: Buffer | string = '', user = 'alice'): Promise<RemoteResult> {
      return new Promise((resolve, reject) => {
        const child = spawn('docker', ['exec', '-i', '-u', user, '-w', '/home/alice', '-e', 'HOME=/home/alice', '-e', 'LANG=C.UTF-8', container, shell, '-c', command]);
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text));
        child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.on('error', () => undefined);
        child.stdin.end(input);
      });
    }
    async function sh(script: string, user = 'alice', input = ''): Promise<string> {
      const was = shell;
      shell = '/bin/sh';
      const pending = exec(script, input, user);
      shell = was;
      return (await pending).stdout;
    }
    const source: SecretSource = {
      checkEnvFile: async (_id, folder, names) => ({ ok: true, result: await exec(envCheckCommand(), envCheckInput(folder, names)) }),
      saveEnvFile: async (_id, folder, lines) => ({ ok: true, result: await exec(envSaveCommand(), envSaveInput(folder, lines)) }),
    };
    const control = (): SecretControl =>
      createSendSecret(source, {
        read: () => Promise.resolve(copied),
        write: (text) => {
          copied = text;
          return Promise.resolve();
        },
      });

    async function plan(text: string, folder = '~/shop', name = '', secrets = control()): Promise<{ secrets: SecretControl; plan: SecretPlan } | { problem: SecretProblem }> {
      copied = text;
      const taken = await secrets.take();
      if (!taken.ok) throw new Error(taken.problem);
      const prepared = await secrets.prepare({ draftId: taken.draft.id, hostId: 'box', folder, name });
      return prepared.ok ? { secrets, plan: prepared.plan } : { problem: prepared.problem };
    }
    async function send(text: string, folder = '~/shop', name = ''): Promise<SecretPlan> {
      const made = await plan(text, folder, name);
      if ('problem' in made) throw new Error(made.problem);
      expect(await made.secrets.send(made.plan.id, true)).toMatchObject({ ok: true, cleared: true });
      return made.plan;
    }
    const env = (folder = 'shop'): Promise<string> => sh(`cat ${folder}/.env`);
    const write = (text: string, folder = 'shop'): Promise<string> => sh(`cat > ${folder}/.env`, 'alice', text);

    beforeAll(async () => {
      container = (await run('docker', ['run', '-d', '--rm', target.image, 'sh', '-c', `${target.setup} && touch /ready && exec sleep 3600`])).stdout.trim();
      const deadline = Date.now() + 170_000;
      while (!(await run('docker', ['exec', container, 'test', '-e', '/ready']).then(() => true, () => false))) {
        if (Date.now() > deadline) throw new Error('timed out setting up the container');
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    });
    beforeEach(async () => {
      shell = target.shells[0];
      await sh('rm -rf /home/alice/shop /home/alice/plain /home/alice/PWNED', 'root');
      await sh(PREPARE);
    });
    afterAll(async () => {
      if (container !== '') await run('docker', ['rm', '-f', container]).catch(() => undefined);
    });

    it.each(target.shells)('makes the file, for the user only, with %s as the login shell', async (loginShell) => {
      shell = loginShell;
      const shown = await send('made-up-value-1', '~/shop', 'STRIPE_KEY');
      expect(shown).toMatchObject({ names: ['STRIPE_KEY'], replaces: [], file: '~/shop/.env', isNew: true, git: 'ignored', wasOpen: false });
      expect(await env()).toBe('STRIPE_KEY=made-up-value-1\n');
      expect(await sh('ls -l shop/.env | cut -c1-10; ls -A shop; ls shop/.git | grep belayterm; git -C shop status --porcelain')).toBe('-rw-------\n.env\n.git\n.gitignore\nweb\n?? .gitignore\n');
      expect(copied).toBe('STRIPE_KEY is in ~/shop/.env. Read it from there when the code needs it; do not print it.');
    });

    it('a shell that reads the file gets every awkward value back exactly, and runs none of it', async () => {
      const values = {
        PLAIN: 'aZ09_./:@%+=,-',
        SPACES: 'two words # not a comment',
        SHELL: '$HOME `touch PWNED` $(touch PWNED); touch PWNED & | > < * ? ! ~',
        DOUBLE: 'say "hi" $x',
        SINGLE: "it's fine",
        BACK: 'a\\b\\nc',
        UNICODE: 'pässwörd\u4e2d',
        AWK: '& \\0 %s %d {print}',
      };
      for (const [name, value] of Object.entries(values)) await send(value, '~/shop', name);
      const read = await sh(`cd shop; set -a; . ./.env; ${Object.keys(values).map((name) => `printf "%s\\0" "$${name}"`).join('; ')}`);
      expect(read.split('\0').slice(0, -1)).toEqual(Object.values(values));
      expect(await sh('find /home/alice -name PWNED')).toBe('');
    });

    it('changes only the named lines, and leaves the rest as it was, byte for byte', async () => {
      await write(['# keys', 'A=1', '', 'export B="old"', '  C = spaced', "KEY='first", 'A=not an entry', "last'", '#B=comment', 'B=again', 'D="esc \\" quote"', 'é=\\n'].join('\n'));
      const made = await plan('B=new\nKEY=one line\nE=added');
      if ('problem' in made) throw new Error(made.problem);
      expect(made.plan).toMatchObject({ names: ['B', 'KEY', 'E'], replaces: ['B', 'KEY'], isNew: false });
      expect(await made.secrets.send(made.plan.id, false)).toEqual({ ok: false, problem: 'would-replace' });
      expect(await made.secrets.send(made.plan.id, true)).toMatchObject({ ok: true });
      expect(await env()).toBe(['# keys', 'A=1', '', 'export B=new', '  C = spaced', "KEY='one line'", '#B=comment', 'D="esc \\" quote"', 'é=\\n', 'E=added', ''].join('\n'));
    });

    it('never answers with a value that is in the file', async () => {
      await write('A=hidden-value\nB=other\n');
      const result = await exec(envCheckCommand(), envCheckInput(parseSessionFolder('~/shop')!, ['A']));
      expect(result.stdout).toContain('has A\n');
      expect(result.stdout + result.stderr).not.toMatch(/hidden-value|other|has B/);
    });

    it('refuses where git would take the file along, and says which case it is', async () => {
      await sh('rm shop/.gitignore');
      expect(await plan('A=1')).toEqual({ problem: 'not-ignored' });
      // In a folder of the project too, whose .env is a file of its own.
      expect(await plan('A=1', '~/shop/web')).toEqual({ problem: 'not-ignored' });
      await sh('cd shop && echo X=1 > .env && git add .env && echo .env > .gitignore');
      expect(await plan('A=1')).toEqual({ problem: 'tracked' });
      await sh('chown -R root /home/alice/shop/.git', 'root');
      expect(await plan('A=1')).toEqual({ problem: 'git-unsure' });
      expect(await env()).toBe('X=1\n');
    });

    it('outside a git project it says so, and leaves nothing else behind', async () => {
      expect(await send('A=1', '~/plain')).toMatchObject({ git: 'none', file: '~/plain/.env' });
      expect(await sh('ls -A plain')).toBe('.env\n');
    });

    it('refuses a link, a folder, a file that is not the user\'s, and a missing folder', async () => {
      await sh('cd shop && ln -s ../elsewhere .env');
      expect(await plan('A=1')).toEqual({ problem: 'not-a-file' });
      await sh('cd shop && rm .env && mkdir .env');
      expect(await plan('A=1')).toEqual({ problem: 'not-a-file' });
      await sh('cd /home/alice/shop && rmdir .env && echo X=1 > .env && chmod 666 .env', 'root');
      expect(await plan('A=1')).toEqual({ problem: 'no-access' });
      expect(await plan('A=1', '~/nowhere')).toEqual({ problem: 'no-such-folder' });
      expect(await sh('ls elsewhere 2>/dev/null')).toBe('');
    });

    it('says when others could read the file, and ends that', async () => {
      await write('A=1\n');
      await sh('chmod 644 shop/.env');
      expect(await send('B=2')).toMatchObject({ wasOpen: true });
      expect(await sh('ls -l shop/.env | cut -c1-10')).toBe('-rw-------\n');
    });

    it('refuses a file with a quote that never closes, rather than guess', async () => {
      await write("A='open\nB=2\n");
      expect(await plan('B=3')).toEqual({ problem: 'unreadable' });
      expect(await env()).toBe("A='open\nB=2\n");
    });

    it('a name that appeared after the plan was shown is not replaced', async () => {
      const made = await plan('A=mine');
      if ('problem' in made) throw new Error(made.problem);
      await write('A=theirs\n');
      expect(await made.secrets.send(made.plan.id, true)).toEqual({ ok: false, problem: 'changed' });
      expect(await env()).toBe('A=theirs\n');
      expect(await sh('ls shop/.git | grep belayterm')).toBe('');
      expect(copied).toBe('A=mine');
    });

    it('a connection that drops half way saves nothing', async () => {
      await write('A=1\n');
      const whole = envSaveInput(parseSessionFolder('~/shop')!, [{ name: 'B', written: 'long-made-up-value', mayReplace: false }]);
      for (const missing of [2, 3, 8]) {
        expect((await exec(envSaveCommand(), whole.subarray(0, whole.length - missing))).code).toBe(17);
      }
      expect(await env()).toBe('A=1\n');
      expect(await sh('ls shop/.git | grep belayterm')).toBe('');
    });

    it('a folder whose name is a command is only a folder', async () => {
      await sh('mkdir "/home/alice/plain/x; touch PWNED"');
      await send('A=1', '~/plain/x; touch PWNED');
      expect(await sh('cat "plain/x; touch PWNED/.env"; find /home/alice -type f -name PWNED')).toBe('A=1\n');
    });
  });
}
