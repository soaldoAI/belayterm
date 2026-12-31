/**
 * Agent tasks (RTM F-70, F-72, F-87) against real tmux, real git and real login shells, in
 * containers: an older tmux and a current one, with the user's shell being bash, zsh, fish and
 * plain sh. (Debian 11's 3.1c, the oldest supported, was checked by hand on 2026-12-30: its
 * package mirrors no longer install reliably enough for a test that must pass.)
 *
 * The agents are fakes that write down exactly what they were given: no real agent runs, and
 * no account is used. What this holds in place is that the brief reaches the agent byte for
 * byte and never runs as anything, that what ran is what was shown, and that nothing already
 * on the server is replaced.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { TaskList, TaskRequest } from '@shared/ipc';
import { createTasks, type TaskControl, type TaskSource } from '../../src/main/agents/tasks';
import { taskCheckCommand, taskStartCommand, taskStartInput, sessionFolderInput, agentStatusCommand, claudeAgentsCommand } from '../../src/main/tmux/commands';
import { readPaneReport, statusesBySession } from '../../src/main/tmux/agent-status';
import { readClaudeAgents } from '../../src/main/tmux/claude-agents';
import type { RemoteResult } from '../../src/main/tmux/sessions';

const run = promisify(execFile);

/** Installs what each image needs, and makes alice. */
const IMAGES = [
  {
    name: 'tmux 3.2a (ubuntu 22.04)',
    image: 'ubuntu:22.04',
    setup: 'apt-get update -qq && apt-get install -qq -y tmux git >/dev/null 2>&1 && useradd -m -s /bin/bash alice',
    shells: ['/bin/bash'],
    psNamesTerminals: true,
  },
  {
    name: 'tmux 3.5a (alpine 3.22)',
    image: 'alpine:3.22',
    setup: 'apk add -q tmux git bash zsh fish coreutils && adduser -D -s /bin/bash alice',
    shells: ['/bin/bash', '/bin/zsh', '/usr/bin/fish', '/bin/sh'],
    psNamesTerminals: false,
  },
] as const;

/** Writes its arguments and folder, NUL separated, and then waits as an agent does. */
const FAKE_AGENT = `#!/bin/sh
{ printf "%s\\0" "$(basename "$0")" "$PWD" "$#" "$@"; } > "$HOME/ran-$(basename "$PWD").bin"
env > "$HOME/env.txt"
case "$*" in *"exit badly"*) exit 3;; *"exit well"*) exit 0;; esac
echo "Shall I go on?"
exec sleep 600
`;

/** Lists itself as idle, the way `claude agents --json` lists a session. */
const LISTER = `#!/bin/sh
if [ "$1 $2" = "agents --json" ]; then exec cat "$HOME/agents.json"; fi
echo "[{\\"pid\\":$$,\\"status\\":\\"idle\\"}]" > "$HOME/agents.json"
while :; do sleep 1; done
`;

const PREPARE = `
set -e
cd /home/alice
mkdir -p tools shop/web plain empty "odd name; touch PWNED" locked
printf '%s' "$FAKE" > tools/claude
cp tools/claude tools/codex
cp tools/claude tools/gemini
chmod +x tools/*
# Only the login shell knows where the agents are, as with ~/.local/bin or nvm.
echo 'export PATH="$HOME/tools:$PATH"; echo "welcome from a startup file"' > .profile
cp .profile .bash_profile; cp .profile .zprofile
mkdir -p .config/fish
echo 'if status is-login; set -gx PATH $HOME/tools $PATH; echo "welcome from a startup file"; end' > .config/fish/config.fish
git config --global user.email alice@example.com
git config --global user.name alice
git config --global init.defaultBranch main
for r in shop "odd name; touch PWNED"; do
  ( cd "$r" && git init -q && mkdir -p web && echo one > web/a.txt && git add . && git commit -qm first )
done
mkdir shop/untracked
git init -q empty
`;

for (const target of IMAGES) {
  describe(target.name, () => {
    let container = '';
    let shell: string = target.shells[0];

    /** Runs a command the way sshd does: through the user's own shell, not a terminal. */
    function exec(command: string, input: Buffer | string = ''): Promise<RemoteResult> {
      return new Promise((resolve, reject) => {
        const child = spawn('docker', [
          'exec', '-i', '-u', 'alice', '-w', '/home/alice', '-e', 'HOME=/home/alice', '-e', `SHELL=${shell}`, '-e', 'LANG=C.UTF-8',
          container, shell, '-c', command,
        ]);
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
    const sh = async (script: string): Promise<string> => {
      const was = shell;
      shell = '/bin/sh';
      const pending = exec(script);
      shell = was;
      return (await pending).stdout;
    };

    const source: TaskSource = {
      checkTask: async (_id, name, agent, folder) => ({ ok: true, result: await exec(taskCheckCommand(name, agent), sessionFolderInput(folder)) }),
      startTask: async (_id, start) => ({ ok: true, result: await exec(taskStartCommand(start.name), taskStartInput(start)) }),
    };
    function control(): TaskControl {
      let list: TaskList = { tasks: [], last: null };
      return createTasks(source, { load: () => list, save: (next) => { list = next; } });
    }
    const request = (over: Partial<TaskRequest>): TaskRequest => ({
      hostId: 'box', folder: '~/shop', agent: 'claude-code', brief: 'Add VAT to the cart', title: '', ownBranch: true, ...over,
    });
    /** What the fake agent was given: its name, folder, argument count and arguments. */
    async function given(folderName: string): Promise<string[]> {
      let text = '';
      await expect.poll(async () => (text = await sh(`cat "ran-${folderName}.bin" 2>/dev/null | base64`)), { timeout: 20_000 }).not.toBe('');
      return Buffer.from(text, 'base64').toString('utf8').split('\0').slice(0, -1);
    }

    beforeAll(async () => {
      container = (await run('docker', ['run', '-d', '--rm', '-e', `FAKE=${FAKE_AGENT}`, target.image, 'sh', '-c', `${target.setup} && touch /ready && exec sleep 3600`])).stdout.trim();
      const deadline = Date.now() + 170_000;
      while (!(await run('docker', ['exec', container, 'test', '-e', '/ready']).then(() => true, () => false))) {
        if (Date.now() > deadline) throw new Error('timed out setting up the container');
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      await run('docker', ['exec', '-u', 'alice', '-e', 'HOME=/home/alice', container, 'sh', '-c', PREPARE]);
    });
    afterAll(async () => {
      if (container !== '') await run('docker', ['rm', '-f', container]).catch(() => undefined);
    });

    it.each(target.shells)('starts the agent on its own branch, with %s as the login shell', async (loginShell) => {
      shell = loginShell;
      const tasks = control();
      const label = loginShell.split('/').pop() ?? '';
      const prepared = await tasks.prepare(request({ title: `Cart ${label}` }));
      expect(prepared).toMatchObject({
        ok: true,
        plan: {
          branch: 'own',
          commands: [
            'cd ~/shop',
            `git worktree add -b task/cart-${label} ~/shop-tasks/cart-${label} HEAD`,
            `cd ~/shop-tasks/cart-${label}`,
            `tmux new-session -d -s cart-${label}`,
            "claude 'Add VAT to the cart'",
          ],
        },
      });
      // Looking changed nothing.
      expect(await sh(`ls -d shop-tasks/cart-${label}; git -C shop branch --list "task/cart-${label}"`)).toBe('');

      const started = await tasks.start(prepared.ok ? prepared.plan.id : '');
      expect(started).toMatchObject({ ok: true, task: { branch: `task/cart-${label}`, folder: `~/shop-tasks/cart-${label}` } });
      expect(await given(`cart-${label}`)).toEqual(['claude', `/home/alice/shop-tasks/cart-${label}`, '1', 'Add VAT to the cart']);
      expect((await sh(`git -C shop-tasks/cart-${label} branch --show-current`)).trim()).toBe(`task/cart-${label}`);
      expect((await sh('git -C shop branch --show-current')).trim()).toBe('main');
      expect(await sh('cat env.txt')).not.toContain('BELAYTERM_BRIEF');
    });

    it('hands over a hostile brief byte for byte, and runs none of it', async () => {
      const brief = [
        'Say "hi" it\'s $HOME `touch PWNED` $(touch PWNED) ${IFS} \\ \\n !! !$ %s ~ * ?',
        "'; touch PWNED; '",
        '#{session_name} #(touch PWNED) #[fg=red]',
        '  indented \u00e9\u4e2d\u6587 \ud83d\udc69\u200d\ud83d\udcbb',
        'kill-server ; touch PWNED ;',
      ].join('\n');
      for (const [agent, args] of [
        ['claude-code', [brief]],
        ['codex', [brief]],
        ['gemini', ['--prompt-interactive', brief]],
      ] as const) {
        const tasks = control();
        const prepared = await tasks.prepare(request({ agent, brief, title: `Hostile ${agent}` }));
        expect(prepared.ok).toBe(true);
        expect((await tasks.start(prepared.ok ? prepared.plan.id : '')).ok).toBe(true);
        const program = { 'claude-code': 'claude', codex: 'codex', gemini: 'gemini' }[agent];
        const name = `hostile-${agent}`;
        expect(await given(name)).toEqual([program, `/home/alice/shop-tasks/${name}`, String(args.length), ...args]);
      }
      expect(await sh('find / -name PWNED 2>/dev/null')).toBe('');
      expect(await sh('tmux list-sessions -F "#{session_name}"')).toContain('hostile-codex');
    });

    it('runs what it showed: the shown commands, typed into a shell, give the agent the same thing', async () => {
      const brief = 'It\'s "quoted" and $HOME\nsecond line;';
      const tasks = control();
      const prepared = await tasks.prepare(request({ folder: '~/shop/web', brief, title: 'Shown' }));
      if (!prepared.ok) throw new Error(prepared.problem);
      expect(prepared.plan.commands[2]).toBe('cd ~/shop-tasks/shown/web');
      await tasks.start(prepared.plan.id);
      const ran = await given('web');
      const [first, worktree, second, , agent] = prepared.plan.commands;
      await sh(`tmux kill-session -t =shown; ${first ?? ''} && git worktree remove --force ~/shop-tasks/shown && git branch -D task/shown; rm ~/ran-web.bin; ${worktree ?? ''} && ${second ?? ''} && (PATH=~/tools:$PATH; timeout 2 ${agent ?? ''})`);
      expect(await given('web')).toEqual(ran);
      expect(ran).toEqual(['claude', '/home/alice/shop-tasks/shown/web', '1', brief]);
    });

    it('a folder whose name is a command is only a folder', async () => {
      const tasks = control();
      const prepared = await tasks.prepare(request({ folder: '~/odd name; touch PWNED', title: 'Odd place' }));
      if (!prepared.ok) throw new Error(prepared.problem);
      expect(prepared.plan.commands[0]).toBe("cd ~/'odd name; touch PWNED'");
      expect((await tasks.start(prepared.plan.id)).ok).toBe(true);
      expect((await given('odd-place'))[1]).toBe('/home/alice/odd name; touch PWNED-tasks/odd-place');
      expect(await sh('ls -d PWNED */PWNED 2>/dev/null')).toBe('');
    });

    it('never replaces a branch, a folder or a session: it picks another name', async () => {
      await sh('git -C shop branch task/busy; mkdir -p shop-tasks/busy-2; echo mine > shop-tasks/busy-2/keep; tmux new-session -d -s busy-3 "sleep 600"');
      const tasks = control();
      const prepared = await tasks.prepare(request({ title: 'Busy' }));
      expect(prepared).toMatchObject({ ok: true, plan: { commands: expect.arrayContaining(['tmux new-session -d -s busy-4']) as string[] } });
      // And when one appears between looking and starting, nothing is started or touched.
      await sh('mkdir -p shop-tasks/busy-4; echo mine > shop-tasks/busy-4/keep');
      expect(await tasks.start(prepared.ok ? prepared.plan.id : '')).toEqual({ ok: false, problem: 'changed' });
      expect(await sh('cat shop-tasks/busy-2/keep shop-tasks/busy-4/keep; git -C shop branch --list task/busy-4; tmux has-session -t =busy-4 && echo there')).toBe('mine\nmine\n');
      expect(tasks.get().tasks).toEqual([]);
    });

    it('says in which cases there is no own branch, and works in the folder itself', async () => {
      const tasks = control();
      expect(await tasks.prepare(request({ folder: '~/plain' }))).toMatchObject({ ok: true, plan: { branch: 'not-git' } });
      expect(await tasks.prepare(request({ folder: '~/empty' }))).toMatchObject({ ok: true, plan: { branch: 'no-commits' } });
      const off = await tasks.prepare(request({ ownBranch: false, folder: '~/shop/untracked', title: 'In place' }));
      expect(off).toMatchObject({ ok: true, plan: { branch: 'off', commands: ['cd ~/shop/untracked', 'tmux new-session -d -s in-place', "claude 'Add VAT to the cart'"] } });
      expect(await tasks.start(off.ok ? off.plan.id : '')).toMatchObject({ ok: true, task: { branch: null, folder: '~/shop/untracked' } });
      expect((await given('untracked'))[1]).toBe('/home/alice/shop/untracked');
      // Not committed, so not on the new branch: the agent starts at the project's top.
      const own = await tasks.prepare(request({ folder: '~/shop/untracked', title: 'From untracked' }));
      expect(own).toMatchObject({ ok: true, plan: { commands: expect.arrayContaining(['cd ~/shop-tasks/from-untracked']) as string[] } });
    });

    it('names what is missing: the folder, the agent', async () => {
      const tasks = control();
      expect(await tasks.prepare(request({ folder: '~/nowhere' }))).toEqual({ ok: false, problem: 'no-such-folder' });
      await sh('mv tools/codex tools/codex-away');
      expect(await tasks.prepare(request({ agent: 'codex' }))).toEqual({ ok: false, problem: 'agent-not-found' });
      await sh('mv tools/codex-away tools/codex');
    });

    // A stand-in for Claude's listing; the real one is recorded in test/fixtures/agents. What is
    // real here is tmux, ps and the script, run as sshd runs it.
    it('finds which pane a Claude is in (busybox ps cannot say, and then nothing is claimed)', async () => {
      await sh(`mkdir -p .local/bin; printf '%s' '${LISTER}' > .local/bin/claude; chmod +x .local/bin/claude`);
      const pane = (await sh('tmux new-session -d -P -F "#{pane_id}" -s lister "$HOME/.local/bin/claude"')).trim();
      await expect.poll(() => sh('cat agents.json 2>/dev/null'), { timeout: 20_000 }).toContain('idle');
      for (const each of target.shells) {
        shell = each;
        const reports = readClaudeAgents(await exec(claudeAgentsCommand()));
        shell = target.shells[0];
        expect(reports === null ? null : [...reports], each).toEqual(target.psNamesTerminals ? [[pane, { status: 'stopped' }]] : []);
      }
      await sh('tmux kill-session -t "=lister"; rm -f .local/bin/claude agents.json');
    });

    it('keeps the window when the agent ends, so tmux can say finished or failed', async () => {
      const tasks = control();
      const ids: Record<string, string> = {};
      for (const ending of ['well', 'badly']) {
        const prepared = await tasks.prepare(request({ brief: `Please exit ${ending}`, title: `Ends ${ending}` }));
        const started = await tasks.start(prepared.ok ? prepared.plan.id : '');
        if (!started.ok) throw new Error(started.problem);
        ids[ending] = started.task.sessionId;
      }
      await expect
        .poll(async () => {
          // tmux 3.2a collects the last program to end only when another one does (shared/ipc.ts, `ended`).
          await sh('tmux run-shell true');
          const report = readPaneReport(await exec(agentStatusCommand()));
          const statuses = report === null ? new Map<string, never>() : statusesBySession(report);
          return [statuses.get(ids['well'] ?? '')?.agentStatus, statuses.get(ids['badly'] ?? '')?.agentStatus];
        }, { timeout: 20_000 })
        .toEqual(['finished', 'failed']);
    });
  });
}
