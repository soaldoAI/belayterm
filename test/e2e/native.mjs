#!/usr/bin/env node
/**
 * The UI test on macOS and Windows: the same driver and scenario as the Linux run (run.mjs),
 * against the real, built app on the real operating system.
 *
 * GitHub's macOS and Windows runners cannot run the Linux containers run.mjs uses, so this
 * builds the same test server on the runner itself:
 *   - macOS: the system's own sshd on port 2022, Homebrew's tmux, and a user `alice`;
 *   - Windows: a small Alpine Linux under WSL 1 with sshd and tmux on port 2022, because tmux
 *     does not run on Windows; WSL 1 shares Windows' network, so the app reaches it at
 *     127.0.0.1. The app itself runs on Windows, with Windows' own OpenSSH agent.
 * box.example.com and its two aliases point at 127.0.0.1 in the hosts file. As on Linux, `aws`
 * is a stand-in that logs what it was asked and never reaches AWS.
 *
 * It changes the machine (adds a user, edits the hosts file, replaces ~/.ssh and `aws`), so
 * it refuses to run anywhere but a GitHub Actions runner, which is thrown away afterwards.
 *
 *   npm run build && node test/e2e/native.mjs        (on a macOS or Windows runner)
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.GITHUB_ACTIONS !== 'true' || !['darwin', 'win32'].includes(process.platform)) {
  console.error('native.mjs runs only on a GitHub Actions macOS or Windows runner: it adds a user, edits the hosts file and replaces ~/.ssh. Use `npm run test:e2e` locally.');
  process.exit(2);
}

const mac = process.platform === 'darwin';
const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const out = join(here, 'out');
const work = mkdtempSync(join(tmpdir(), 'belayterm-ui-'));
const PORT = 2022;
const DISTRO = 'belayterm-ui';
const ALIASES = ['box.example.com', 'changed.example.com', 'unknown.example.com'];

/** Runs a program and returns its output; stderr goes to the log, so a failure says why. */
const run = (program, args, options = {}) =>
  (execFileSync(program, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], ...options }) ?? '').trim();
const step = (text) => console.log(`\n== ${text}`);
const children = [];

function waitForPort(port, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new Error(`nothing listened on port ${port}`));
        else setTimeout(attempt, 500);
      });
    };
    attempt();
  });
}

/** A fresh ed25519 key pair in the work folder: [private file, public line]. */
function keyPair(name) {
  const file = join(work, name);
  run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', file]);
  return [file, readFileSync(`${file}.pub`, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ')];
}

const FAKE_AWS_SH = `#!/bin/sh
echo "$*" >> /tmp/aws-calls
state=/tmp/fake-ec2-state
[ -f "$state" ] || echo stopped > "$state"
case "$1 $2" in
  "--version "*) echo "aws-cli/2.0.0 fake"; exit 0 ;;
  "ec2 describe-instances") cat "$state" ;;
  "ec2 start-instances") echo running > "$state"; echo pending ;;
  "ec2 stop-instances") echo stopped > "$state"; echo stopping ;;
  *) echo "fake aws: not supported: $*" >&2; exit 1 ;;
esac
`;

/** macOS: sshd, tmux and alice on this Mac. Returns the server's public host key. */
async function macServer(clientPublic) {
  step('tmux from Homebrew');
  if (!existsSync('/opt/homebrew/bin/tmux') && !existsSync('/usr/local/bin/tmux')) {
    run('brew', ['install', '--quiet', 'tmux'], { env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1' } });
  }
  step('the user alice, whose login the app uses');
  // A random password nobody keeps: alice logs in with the key only (PasswordAuthentication no).
  run('sudo', ['sysadminctl', '-addUser', 'alice', '-password', randomBytes(24).toString('base64url'), '-home', '/Users/alice']);
  run('sudo', ['createhomedir', '-c', '-u', 'alice']);
  spawnSync('sudo', ['dseditgroup', '-o', 'edit', '-a', 'alice', '-t', 'user', 'com.apple.access_ssh'], { stdio: 'ignore' });
  writeFileSync(join(work, 'authorized_keys'), `${clientPublic}\n`);
  writeFileSync(
    join(work, 'alice-setup.sh'),
    [
      'set -e',
      'install -d -m 700 -o alice -g staff /Users/alice/.ssh',
      `install -m 600 -o alice -g staff ${join(work, 'authorized_keys')} /Users/alice/.ssh/authorized_keys`,
      // tmux's shells find tmux too. A .zshrc of its own stops zsh's first-run questions, and
      // ends the prompt in "$" like the Linux and Windows test servers' shells: zsh's own ends
      // in "%", and the scenario waits for "$" to know the shell is ready.
      "printf 'export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH\\n' > /Users/alice/.zshenv",
      "printf 'PROMPT=\"%%n@box %%~ \\$ \"\\n' > /Users/alice/.zshrc",
      'chown alice:staff /Users/alice/.zshenv /Users/alice/.zshrc',
    ].join('\n'),
  );
  run('sudo', ['sh', join(work, 'alice-setup.sh')]);

  step(`sshd on port ${PORT}`);
  const [hostKey, hostPublic] = keyPair('host');
  const config = join(work, 'sshd_config');
  const lines = [
    `Port ${PORT}`,
    'ListenAddress 127.0.0.1',
    `HostKey ${hostKey}`,
    `PidFile ${join(work, 'sshd.pid')}`,
    'AuthorizedKeysFile .ssh/authorized_keys',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'UsePAM no',
    'AllowUsers alice',
    // The scenario's refused and untrusted connections must not get 127.0.0.1 penalised.
    'PerSourcePenalties no',
  ];
  writeFileSync(config, `${lines.join('\n')}\n`);
  if (spawnSync('sudo', ['/usr/sbin/sshd', '-t', '-f', config]).status !== 0) {
    // An sshd older than 9.8 has no PerSourcePenalties, and no penalties to turn off.
    writeFileSync(config, `${lines.slice(0, -1).join('\n')}\n`);
    run('sudo', ['/usr/sbin/sshd', '-t', '-f', config]);
  }
  // Its output goes to a file, not this step's: a root process this script cannot signal
  // would hold the step's output open, and GitHub waits for that until the job times out.
  const sshdLog = openSync(join(out, 'sshd.log'), 'w');
  children.push(spawn('sudo', ['/usr/sbin/sshd', '-D', '-e', '-f', config], { stdio: ['ignore', sshdLog, sshdLog] }));
  await waitForPort(PORT);

  step('box.example.com and its aliases at 127.0.0.1');
  run('sudo', ['sh', '-c', `printf '127.0.0.1 ${ALIASES.join(' ')}\\n' >> /etc/hosts`]);
  spawnSync('sudo', ['dscacheutil', '-flushcache']);
  spawnSync('sudo', ['killall', '-HUP', 'mDNSResponder']);

  step('a stand-in aws, wherever the real one is');
  writeFileSync(join(work, 'aws'), FAKE_AWS_SH);
  const found = spawnSync('zsh', ['-l', '-c', 'which -a aws'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  for (const place of new Set([...found, '/usr/local/bin/aws'])) {
    run('sudo', ['rm', '-f', place]);
    run('sudo', ['install', '-m', '755', join(work, 'aws'), place]);
  }
  rmSync('/tmp/aws-calls', { force: true });
  rmSync('/tmp/fake-ec2-state', { force: true });
  console.log(`aws is now: ${run('zsh', ['-l', '-c', 'command -v aws'])}`);
  return hostPublic;
}

/** The Alpine minirootfs for WSL, checked against the checksum Alpine publishes beside it. */
async function alpineRootfs() {
  const base = 'https://dl-cdn.alpinelinux.org/alpine/v3.22/releases/x86_64/';
  const index = await (await fetch(`${base}latest-releases.yaml`)).text();
  const entry = index.split(/\n-\s/).find((block) => /flavor:\s*alpine-minirootfs/.test(block));
  const file = entry?.match(/file:\s*(\S+)/)?.[1];
  const sha256 = entry?.match(/sha256:\s*([0-9a-f]{64})/)?.[1];
  if (file === undefined || sha256 === undefined) throw new Error('could not find the Alpine minirootfs');
  const data = Buffer.from(await (await fetch(`${base}${file}`)).arrayBuffer());
  if (createHash('sha256').update(data).digest('hex') !== sha256) throw new Error('the Alpine minirootfs checksum does not match');
  const path = join(work, file);
  writeFileSync(path, data);
  return path;
}

/** Windows: Alpine under WSL 1 with sshd and tmux. Returns the server's public host key. */
async function windowsServer(clientPublic) {
  step('Alpine Linux under WSL 1');
  run('wsl.exe', ['--import', DISTRO, join(work, 'wsl'), await alpineRootfs(), '--version', '1'], { stdio: 'inherit' });
  const root = (script) => run('wsl.exe', ['-d', DISTRO, '-u', 'root', '--', 'sh', '-c', script]);
  root(
    [
      'set -e',
      'apk add --no-cache openssh-server tmux git procps >/dev/null',
      'ssh-keygen -A >/dev/null',
      'adduser -D alice',
      "sed -i 's/^alice:!/alice:*/' /etc/shadow",
      'mkdir -p /home/alice/.ssh',
      `printf '%s\\n' '${clientPublic}' > /home/alice/.ssh/authorized_keys`,
      'chown -R alice:alice /home/alice/.ssh && chmod 700 /home/alice/.ssh && chmod 600 /home/alice/.ssh/authorized_keys',
    ].join(' && '),
  );
  const hostPublic = root('cut -d" " -f1,2 /etc/ssh/ssh_host_ed25519_key.pub');

  step(`sshd on port ${PORT}`);
  children.push(
    spawn('wsl.exe', ['-d', DISTRO, '-u', 'root', '--', '/usr/sbin/sshd', '-D', '-e', '-p', String(PORT), '-o', 'PasswordAuthentication=no', '-o', 'PerSourcePenalties=no'], {
      stdio: ['ignore', openSync(join(out, 'sshd.log'), 'w'), 'pipe'],
    }),
  );
  await waitForPort(PORT);

  step('box.example.com and its aliases at 127.0.0.1');
  appendFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts'), `\r\n127.0.0.1 ${ALIASES.join(' ')}\r\n`);
  spawnSync('ipconfig', ['/flushdns'], { stdio: 'ignore' });

  step('a stand-in aws.exe, first on PATH');
  const bin = join(work, 'bin');
  mkdirSync(bin);
  const csc = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  run(csc, ['/nologo', `/out:${join(bin, 'aws.exe')}`, join(here, 'fake-aws.cs')]);
  return hostPublic;
}

/** The agent the app will use, holding the client key; the key file is deleted after. */
function startAgent(clientKey) {
  step('an SSH agent holding the key');
  const env = { ...process.env };
  if (mac) {
    const output = run('ssh-agent', ['-s']);
    env.SSH_AUTH_SOCK = output.match(/SSH_AUTH_SOCK=([^;]+);/)[1];
    env.SSH_AGENT_PID = output.match(/SSH_AGENT_PID=(\d+);/)[1];
  } else {
    // Windows' own OpenSSH agent: the app looks for it at \\.\pipe\openssh-ssh-agent.
    run('powershell.exe', ['-NoProfile', '-Command', 'Set-Service ssh-agent -StartupType Manual; Start-Service ssh-agent']);
    delete env.SSH_AUTH_SOCK;
  }
  run('ssh-add', ['-q', clientKey], { env });
  rmSync(clientKey, { force: true });
  return env;
}

/** ~/.ssh as alice's own ssh would have it: the same hosts and known_hosts as desktop.sh. */
function writeSshFiles(hostPublic) {
  step('~/.ssh/config and known_hosts');
  const ssh = join(homedir(), '.ssh');
  mkdirSync(ssh, { recursive: true });
  const [, wrongPublic] = keyPair('wrong');
  writeFileSync(
    join(ssh, 'known_hosts'),
    [
      `[box.example.com]:${PORT} ${hostPublic}`,
      // The same key recorded for port 2222, where nothing listens: so `refused` gets as far as dialling.
      `[box.example.com]:2222 ${hostPublic}`,
      `[changed.example.com]:${PORT} ${wrongPublic}`,
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(ssh, 'config'),
    [
      'Host box',
      '    HostName box.example.com',
      `    Port ${PORT}`,
      '    User alice',
      '',
      'Host refused',
      '    HostName box.example.com',
      '    Port 2222',
      '    User alice',
      '',
      'Host changed',
      '    HostName changed.example.com',
      `    Port ${PORT}`,
      '    User alice',
      '',
      'Host never-trusted',
      '    HostName unknown.example.com',
      `    Port ${PORT}`,
      '    User alice',
      '',
      'Host cloud-box',
      '    HostName i-12345678',
      '    User alice',
      '    ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region ap-southeast-2',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
}

const electron = mac
  ? join(repo, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  : join(repo, 'node_modules', 'electron', 'dist', 'electron.exe');

let status = 1;
try {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const [clientKey, clientPublic] = keyPair('client');
  const hostPublic = mac ? await macServer(clientPublic) : await windowsServer(clientPublic);
  writeSshFiles(hostPublic);
  const env = startAgent(clientKey);
  env.BT_OUT = out;
  if (mac) {
    env.BT_AWS_LOG = '/tmp/aws-calls';
  } else {
    env.BT_AWS_LOG = join(work, 'aws-calls');
    env.BT_AWS_STATE = join(work, 'fake-ec2-state');
    // Windows keeps PATH as "Path"; set the one key it has, with the stand-in first.
    const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
    env[key] = `${join(work, 'bin')};${env[key]}`;
  }

  step('the app, and the driver');
  if (!existsSync(electron)) throw new Error(`no Electron at ${electron}: run node node_modules/electron/install.js first`);
  const log = openSync(join(out, 'electron.log'), 'w');
  // A runner has no one at its screen, so macOS reports the window as hidden and Chromium stops
  // drawing it. A style left from the "connecting" animation then lingered (the dot read amber
  // while the page said connected). These switches keep it drawing, as browser test tools do;
  // they are for this test only, not the app.
  const app = spawn(
    electron,
    [repo, '--remote-debugging-port=9222', '--remote-allow-origins=*', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'],
    { env, stdio: ['ignore', log, log] },
  );
  app.on('error', (error) => console.log(`the app did not start: ${error.message}`));
  children.push(app);
  status = spawnSync(process.execPath, [join(here, 'driver.mjs')], { env, stdio: 'inherit' }).status ?? 1;

  // As in desktop.sh: a second launch while the first runs must hand over and exit at once.
  if (status === 0) {
    const second = spawnSync(electron, [repo], { env, timeout: 20_000, stdio: 'ignore' });
    if (second.status !== 0) {
      console.log(`a second launch did not exit cleanly (${second.error ? 'still running after 20s' : `status ${second.status}`})`);
      status = 1;
    } else if (app.exitCode !== null) {
      console.log('the first copy died when a second was launched');
      status = 1;
    } else {
      console.log('  ✓ a second launch hands over and exits; the first keeps running');
    }
  }
  if (status !== 0) {
    console.log('---- electron log (last 40 lines) ----');
    console.log(readFileSync(join(out, 'electron.log'), 'utf8').split('\n').slice(-40).join('\n'));
  }
} catch (error) {
  console.error(`\nsetting up the test failed: ${error.message}`);
  status = 1;
} finally {
  for (const child of children.reverse()) child.kill();
  if (mac) {
    spawnSync('sudo', ['pkill', '-F', join(work, 'sshd.pid')], { stdio: 'ignore' });
    for (const child of children) if (child.pid !== undefined) spawnSync('sudo', ['kill', String(child.pid)], { stdio: 'ignore' });
  } else {
    spawnSync('wsl.exe', ['--unregister', DISTRO], { stdio: 'ignore' });
  }
}
console.log(status === 0 ? '\nUI test passed. Screenshots in test/e2e/out/' : '\nUI test FAILED');
// On macOS output to a pipe is written asynchronously: let it drain before exiting, or the
// end of the log (the part that says why) is lost.
process.exitCode = status;
setTimeout(() => process.exit(status), 2_000);
