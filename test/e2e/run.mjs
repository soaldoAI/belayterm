#!/usr/bin/env node
/**
 * The UI test: the real, built app in a real window, driven like a user would drive it.
 *
 *   npm run test:e2e            (needs docker; run `npm run build` first)
 *
 * Two containers on a private network:
 *   - `box.example.com`: OpenSSH sshd and tmux, the server the app connects to;
 *   - the desktop: Electron under a virtual display (Xvfb), run as an ordinary user with
 *     Chromium's own sandbox helper set up as a packaged install would have it. Nothing is
 *     run with --no-sandbox.
 *
 * The app reads a ~/.ssh/config, known_hosts and ssh-agent made for the run, and the driver
 * (driver.mjs) talks to the window over the DevTools protocol: it clicks, types, reads the
 * DOM and takes screenshots into test/e2e/out/. Any console error in the window fails the run.
 *
 * Why not Playwright: one more dependency (CLAUDE.md: dependencies are a liability) for what
 * forty lines of DevTools protocol over Node's built-in WebSocket already do.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import ssh2 from 'ssh2';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const out = join(here, 'out');
const suffix = `${process.pid}`;
const network = `belayterm-e2e-${suffix}`;
const server = `belayterm-e2e-server-${suffix}`;

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

function cleanup() {
  spawnSync('docker', ['rm', '-f', server], { stdio: 'ignore' });
  spawnSync('docker', ['network', 'rm', network], { stdio: 'ignore' });
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// A key for this run only. The private half goes to the desktop's agent over stdin-like env
// and is never written to the host's disk.
const pair = ssh2.utils.generateKeyPairSync('ed25519');
const publicKey = pair.public.trim().split(/\s+/).slice(0, 2).join(' ');

let status = 1;
try {
  docker('build', '-q', '-t', 'belayterm-e2e', here);
  docker('network', 'create', network);
  docker(
    'run', '-d', '--rm', '--name', server, '--network', network, '--network-alias', 'box.example.com',
    // The same server under two more names: one whose key on record is WRONG, one with none.
    '--network-alias', 'changed.example.com', '--network-alias', 'unknown.example.com',
    '-e', `AUTHORIZED_KEY=${publicKey}`,
    'alpine:3.22', 'sh', '-c', [
      'apk add --no-cache openssh-server tmux >/dev/null',
      'ssh-keygen -A >/dev/null',
      'adduser -D alice',
      "sed -i 's/^alice:!/alice:*/' /etc/shadow",
      'mkdir -p /home/alice/.ssh',
      'printf "%s\\n" "$AUTHORIZED_KEY" > /home/alice/.ssh/authorized_keys',
      'chown -R alice:alice /home/alice/.ssh && chmod 700 /home/alice/.ssh && chmod 600 /home/alice/.ssh/authorized_keys',
      'exec /usr/sbin/sshd -D -e -o PasswordAuthentication=no -o PerSourcePenalties=no',
    ].join(' && '),
  );

  const run = spawnSync(
    'docker',
    [
      'run', '--rm', '-i', '--network', network,
      '-v', `${repo}:/src:ro`,
      '-v', `${out}:/out`,
      '-e', 'PRIVATE_KEY',
      '--shm-size', '512m',
      // Chromium's sandbox puts each renderer in fresh PID and network namespaces, which
      // Docker's default profile forbids. This lets the sandbox run as it does on a desktop,
      // instead of turning it off with --no-sandbox.
      '--cap-add', 'SYS_ADMIN',
      'belayterm-e2e', 'bash', '/src/test/e2e/desktop.sh',
    ],
    { stdio: 'inherit', env: { ...process.env, PRIVATE_KEY: pair.private } },
  );
  status = run.status ?? 1;
} finally {
  cleanup();
}
console.log(status === 0 ? '\nUI test passed. Screenshots in test/e2e/out/' : '\nUI test FAILED');
process.exit(status);
