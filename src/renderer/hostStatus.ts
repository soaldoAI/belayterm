/**
 * Words and glyphs for a host's connection state.
 *
 * Main sends an enumerated reason and never a message (src/shared/ipc.ts, HostStateReason),
 * so every sentence the user reads about a failed connection is written here, where it can
 * be reviewed. None of them contains a detail main did not deliberately send.
 */

import type { HostConnectionState, HostStateReason, HostStatus, SessionProblem } from '../shared/ipc';

/** Shape as well as colour: the state must survive a monochrome screen and a colour-blind eye. */
export const HOST_STATE_GLYPH: Readonly<Record<HostConnectionState, string>> = {
  idle: '○',
  connecting: '◌',
  connected: '●',
  failed: '✕',
  offline: '⊘',
};

export const HOST_STATE_LABEL: Readonly<Record<HostConnectionState, string>> = {
  /* Not "offline": nothing has been asked of this host, so nothing is known about it. */
  idle: 'not connected',
  connecting: 'connecting',
  connected: 'connected',
  failed: 'failed',
  offline: 'offline',
};

const REASON_TEXT: Readonly<Record<HostStateReason, string>> = {
  'host-key-changed': 'HOST KEY HAS CHANGED — refused',
  'host-key-revoked': 'host key is revoked in known_hosts — refused',
  'host-key-unknown': 'belayterm has not seen this server before — check its identity to trust it',
  'agent-unavailable': 'no SSH agent to authenticate with',
  'auth-rejected': 'the host accepted none of the keys in your SSH agent',
  'key-not-in-agent':
    'the key set for this host is not loaded in your SSH agent — add it with ssh-add',
  'default-key-not-in-agent':
    'your default SSH key is not loaded in your SSH agent. ssh in a terminal reads it from ~/.ssh itself; belayterm signs in only through the agent',
  'proxy-command-failed': 'its ProxyCommand stopped before connecting — is the server running?',
  'proxy-command-unsupported': 'its ProxyCommand uses something belayterm cannot run yet',
  'proxy-command-not-found':
    'its ProxyCommand could not find the program it runs (such as aws) — is it installed, and on your PATH?',
  'proxy-aws-plugin-missing':
    "its ProxyCommand needs Amazon's Session Manager plugin, which is not installed (brew install --cask session-manager-plugin)",
  'proxy-aws-profile-missing': 'its ProxyCommand names an AWS profile that is not in your ~/.aws settings',
  'proxy-aws-no-credentials': 'its ProxyCommand found no AWS credentials — set them up with aws configure',
  'proxy-aws-denied': 'AWS refused the credentials its ProxyCommand used — they may be wrong or expired',
  'proxy-aws-target-offline':
    'AWS says the server is not connected to Session Manager — it may be stopped or still starting',
  'proxy-tls-failed':
    "its ProxyCommand could not verify AWS's security certificate — a network proxy or missing certificates?",
  'proxy-jump-invalid': 'its ProxyJump could not be understood',
  'host-key-lookup-unsupported':
    'your config checks this host\'s key under HostKeyAlias or another known_hosts file, which belayterm does not read yet — refused rather than checked in the wrong place',
  'match-exec-unsupported':
    'a "Match exec" block in your config may change how to reach this host, and belayterm never runs commands from a config file — refused rather than guessed',
  'proxy-jump-loop': 'its ProxyJump chain leads back to itself',
  'protocol-error': 'the SSH handshake failed',
  'name-not-found': 'the name could not be resolved',
  unreachable: 'could not be reached',
  refused: 'nothing is accepting SSH connections there',
  'timed-out': 'timed out',
  'connection-lost': 'the connection was lost',
  reconnecting: 'the connection was lost — trying again by itself',
};

/** The two verdicts that mean "this may not be the machine you think it is". */
export function isHostKeyAlarm(reason: HostStateReason | null): boolean {
  return reason === 'host-key-changed' || reason === 'host-key-revoked';
}

/** Why a host is failed or offline, or null when it is neither. */
export function describeReason(status: HostStatus): string | null {
  if (status.reason === null) {
    return null;
  }
  const text = REASON_TEXT[status.reason];
  return status.failedHop === null ? text : `jump host ${status.failedHop}: ${text}`;
}

/** Why a connected host shows no session list. Every word here is ours; main sends only the code. */
export const SESSION_PROBLEM_TEXT: Readonly<Record<SessionProblem, string>> = {
  'not-connected': 'not connected',
  'tmux-not-installed': 'tmux is not installed on this host',
  'unreadable-output':
    'tmux answered with something belayterm cannot read — often a shell startup file that prints',
  'tmux-failed': 'tmux reported an error',
  'session-exists': 'a session with that name already exists',
  'no-such-folder': 'there is no such folder on this host, or it cannot be opened',
  'timed-out': 'tmux did not answer in time',
  'connection-lost': 'the connection dropped while asking tmux',
};

/**
 * The rule main enforces on a new session's name (src/main/tmux/commands.ts,
 * `parseSessionName`), checked here first so the user is told why before anything is sent.
 * Main checks again; this copy only decides what the form says.
 */
export const SESSION_NAME_RULE = 'letters, digits, _ and - only (up to 64)';

export function isValidSessionName(name: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(name);
}

/** What the rename field says when a name is refused. */
export const WINDOW_NAME_RULE = 'letters, digits, spaces, . _ and - (up to 64)';

/**
 * Main's `isWindowName` (src/main/tmux/control-commands.ts), repeated so the field can say why
 * before main refuses. Held to main's by test/main/tmux-control.test.ts.
 */
export function isValidWindowName(name: string): boolean {
  return name.length <= 64 && /^[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?$/.test(name);
}
