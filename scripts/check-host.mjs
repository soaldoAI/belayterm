#!/usr/bin/env node
/**
 * npm run check-host -- <alias> [<alias> ...]
 *
 * Connects to hosts from your ~/.ssh/config with the app's OWN connection code — the same
 * config reader, known_hosts check, agent and ProxyCommand handling — but without a window,
 * and prints the outcome. For telling apart "the connection fails" from "the window does not
 * show it", which no amount of looking at the window can do.
 *
 * Prints only what you typed and the result code: never an address, a user or a key
 * (CLAUDE.md: never log a hostname, username or IP). For a host that connects it also asks
 * tmux how many sessions there are — the count, not the names — with the same read-only
 * `list-sessions` the sidebar uses. Nothing is created, and nothing is written anywhere.
 */
import { execFileSync } from 'node:child_process';

import { createHostService } from '../dist/main/ssh/host-service.js';

const HINTS = {
  'auth-rejected': 'the host accepted none of the keys in your agent (run: ssh-add -l)',
  'key-not-in-agent': 'the key your config names for this host is not in your agent — ssh-add it',
  'agent-unavailable': 'no SSH agent: SSH_AUTH_SOCK is not set in this terminal',
  'host-key-unknown': 'never accepted: run  ssh <host>  once in a terminal first',
  'host-key-changed': 'the server key CHANGED since you last accepted it — check before trusting it',
  'proxy-command-failed': 'the ProxyCommand stopped before connecting — is the server running?',
};

const aliases = process.argv.slice(2);
if (aliases.length === 0) {
  console.error('usage: npm run check-host -- <alias> [<alias> ...]');
  process.exit(2);
}

// Whether there is an agent, and how many keys it holds — the count only, never the keys.
let agentLine = 'SSH agent: none (SSH_AUTH_SOCK is not set)';
if (process.env.SSH_AUTH_SOCK) {
  try {
    const listed = execFileSync('ssh-add', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    agentLine = `SSH agent: ${listed.trim().split('\n').length} key(s) loaded`;
  } catch (error) {
    agentLine = error.status === 1 ? 'SSH agent: running, but NO keys loaded (ssh-add them)' : 'SSH agent: not answering';
  }
}
console.log(agentLine);

const results = new Map();
const service = createHostService({
  notify: (event) => {
    if (event.state !== 'connecting' && event.state !== 'idle' && !results.has(event.id)) {
      results.set(event.id, event);
    }
  },
});
const list = await service.list();
console.log(`hosts in your config: ${list.hosts.length}${list.configProblem ? ` (config problem: ${list.configProblem})` : ''}`);

const wanted = aliases.filter((alias) => {
  if (!service.knows(alias)) {
    console.log(`${alias}: not in the list belayterm reads from ~/.ssh/config`);
    return false;
  }
  service.connect(alias);
  return true;
});

const deadline = Date.now() + 45_000;
while (wanted.some((alias) => !results.has(alias)) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 200));
}
for (const alias of wanted) {
  const event = results.get(alias);
  if (event === undefined) {
    console.log(`${alias}: still connecting after 45 s — this is a bug, please report it`);
  } else if (event.state === 'connected') {
    const listed = await service.listSessions(alias);
    const tmux = listed.ok
      ? `${listed.sessions.length} tmux session(s)`
      : `tmux sessions not listed: ${listed.problem}`;
    console.log(`${alias}: CONNECTED — ${tmux}`);
  } else {
    const hop = event.failedHop ? ` (at jump host ${event.failedHop})` : '';
    console.log(`${alias}: ${event.state} — ${event.reason}${hop}${HINTS[event.reason] ? `: ${HINTS[event.reason]}` : ''}`);
  }
}
service.shutdown();
setTimeout(() => process.exit(0), 300);
