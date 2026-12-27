/**
 * Start and stop a host's EC2 instance with the AWS CLI the user already has (RTM F-65).
 *
 * What it runs, so an auditor can answer "what does this app execute": `aws` itself, never
 * a shell, with one of exactly three argument lists built here:
 *
 *   aws ec2 describe-instances --instance-ids <id> …   (status)
 *   aws ec2 start-instances    --instance-ids <id> …
 *   aws ec2 stop-instances     --instance-ids <id> …
 *
 * plus `--region` and `--profile` when the host's own ProxyCommand names them, and
 * `aws --version` to find out whether the CLI is there at all. Never create, terminate,
 * resize or anything else. The instance id, region and profile come from the host's
 * `ProxyCommand aws ssm start-session --target …` line in the user's own SSH config (also
 * as AWS's own guide writes it, inside `sh -c "…"`, with `AWS_PROFILE=` or `AWS_REGION=` in
 * front), and each is checked against its own pattern before it goes anywhere near an
 * argument list. The ProxyCommand itself is never run from here: it is only read.
 *
 * belayterm holds no cloud credentials: the CLI finds them where it always does (its config,
 * SSO cache, environment). Its stderr is read for a problem to name and then dropped, never
 * logged: it holds account ids, instance ids and region names.
 */
import { execFile } from 'node:child_process';

import type { CloudProblem, CloudServerState } from '../../shared/ipc.js';
import { splitArguments } from '../ssh/config-syntax.js';

export interface AwsTarget {
  instanceId: string;
  region: string | null;
  profile: string | null;
}

/** EC2 instance ids: `i-` and 8 or 17 hex digits. Managed on-premises nodes (`mi-`) cannot be started. */
const INSTANCE_ID = /^i-(?:[0-9a-f]{8}|[0-9a-f]{17})$/;
/** `ap-southeast-2`, `us-gov-west-1`, `eu-central-2`. */
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;
/** What `aws configure --profile` accepts in practice; nothing that could read as an option. */
const PROFILE = /^[A-Za-z0-9_][A-Za-z0-9_.@+-]{0,63}$/;

/** `--name value` and `--name=value`, as the AWS CLI reads them. Null for anything else. */
function readOptions(args: readonly string[]): Map<string, string> | null {
  const found = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (!arg.startsWith('--')) {
      return null;
    }
    const equals = arg.indexOf('=');
    if (equals !== -1) {
      found.set(arg.slice(2, equals), arg.slice(equals + 1));
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) {
      return null;
    }
    found.set(arg.slice(2), value);
    index += 1;
  }
  return found;
}

/** The shells AWS's guide and people wrap the command in: `sh -c "aws ssm start-session …"`. */
const SHELLS = new Set(['sh', 'bash', 'zsh', '/bin/sh', '/bin/bash', '/bin/zsh']);
/** Any other assignment changes what `aws` would do in a way not read here, so it is not one of ours. */
const ANY_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * The command's words and the AWS variables set in front of it. Unwraps one `sh -c "…"` (the
 * form in AWS's Session Manager guide; owner 2026-12-27: "I don't see it", because his hosts
 * use it) and an `env` in front. Null when the line cannot be read that way.
 */
function awsCommandWords(proxyCommand: string): { args: string[]; variables: Map<string, string> } | null {
  let args = splitArguments(proxyCommand);
  if (args === null) {
    return null;
  }
  if (args.length === 3 && SHELLS.has(args[0] ?? '') && args[1] === '-c') {
    args = splitArguments(args[2] ?? '');
    if (args === null) {
      return null;
    }
  }
  if (args[0] === 'env') {
    args = args.slice(1);
  }
  const variables = new Map<string, string>();
  for (;;) {
    const word = args[0] ?? '';
    // The only variables read in front of `aws`, as the CLI reads them. A literal, so the
    // posture test's search for remote `.exec(` calls does not mistake it for one.
    const known = /^(AWS_PROFILE|AWS_REGION|AWS_DEFAULT_REGION)=(.*)$/.exec(word);
    if (known !== null) {
      variables.set(known[1] ?? '', known[2] ?? '');
      args = args.slice(1);
    } else if (ANY_VARIABLE.test(word)) {
      return null;
    } else {
      return { args, variables };
    }
  }
}

/**
 * The EC2 instance a host's ProxyCommand reaches, or null when it is not an
 * `aws ssm start-session` to one. `%h` in `--target` is the host's HostName, as ssh fills it in.
 * Options win over variables, as in the CLI: `--profile` over AWS_PROFILE, `--region` over
 * AWS_REGION over AWS_DEFAULT_REGION.
 */
export function awsTargetOf(proxyCommand: string | null, hostName: string): AwsTarget | null {
  if (proxyCommand === null) {
    return null;
  }
  const command = awsCommandWords(proxyCommand);
  if (command === null || command.args.slice(0, 3).join(' ') !== 'aws ssm start-session') {
    return null;
  }
  const options = readOptions(command.args.slice(3));
  if (options === null) {
    return null;
  }
  const { variables } = command;
  const target = options.get('target');
  const instanceId = target === '%h' ? hostName : target;
  const region = options.get('region') ?? variables.get('AWS_REGION') ?? variables.get('AWS_DEFAULT_REGION') ?? null;
  const profile = options.get('profile') ?? variables.get('AWS_PROFILE') ?? null;
  if (
    instanceId === undefined ||
    !INSTANCE_ID.test(instanceId) ||
    (region !== null && !REGION.test(region)) ||
    (profile !== null && !PROFILE.test(profile))
  ) {
    return null;
  }
  return { instanceId, region, profile };
}

export type AwsAction = 'status' | 'start' | 'stop';

/** The argument list for one action. The only place one is built. */
export function awsArguments(action: AwsAction, target: AwsTarget): string[] {
  const commands = {
    status: ['describe-instances', 'Reservations[0].Instances[0].State.Name'],
    start: ['start-instances', 'StartingInstances[0].CurrentState.Name'],
    stop: ['stop-instances', 'StoppingInstances[0].CurrentState.Name'],
  } as const;
  const [command, query] = commands[action];
  return [
    'ec2',
    command,
    '--instance-ids',
    target.instanceId,
    '--query',
    query,
    '--output',
    'text',
    ...(target.region === null ? [] : ['--region', target.region]),
    ...(target.profile === null ? [] : ['--profile', target.profile]),
  ];
}

const STATES: readonly CloudServerState[] = ['pending', 'running', 'stopping', 'stopped', 'shutting-down', 'terminated'];

export function parseServerState(stdout: string): CloudServerState | null {
  const word = stdout.trim();
  return (STATES as readonly string[]).includes(word) ? (word as CloudServerState) : null;
}

/** First match wins. Patterns are the CLI's own error codes and messages. */
const PROBLEMS: ReadonlyArray<[RegExp, CloudProblem]> = [
  [/The config profile \(.*\) could not be found/, 'profile-missing'],
  [/ExpiredToken|Token has expired|token.*expired|SSO session.*(?:expired|invalid)|Error loading SSO Token/i, 'expired'],
  [/\(NoRegion\)|You must specify a region/, 'no-region'],
  [/Unable to locate credentials|NoCredentials/, 'no-credentials'],
  [/UnauthorizedOperation|AccessDenied|not authorized to perform|AuthFailure|InvalidClientTokenId|UnrecognizedClient/, 'denied'],
  [/InvalidInstanceID/, 'not-found'],
  [/IncorrectInstanceState|IncorrectState/, 'wrong-state'],
  [/Could not connect to the endpoint URL|EndpointConnectionError|Connection was closed|timed out/i, 'network'],
];

export function problemOf(stderr: string): CloudProblem {
  return PROBLEMS.find(([pattern]) => pattern.test(stderr))?.[1] ?? 'failed';
}

export interface AwsRun {
  /** Null: the `aws` program was not found. */
  code: number | null;
  missing: boolean;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

export type AwsRunner = (args: readonly string[]) => Promise<AwsRun>;

/** Long enough for an SSO refresh; short enough that a hung CLI does not hang a button. */
const TIMEOUT_MS = 30_000;

/**
 * Runs `aws` with an argument array: no shell, so nothing in the config can become a command.
 * `AWS_PAGER=` stops the CLI from opening `less` on its output, which would never return.
 */
export function awsRunner(environment: () => Promise<NodeJS.ProcessEnv>): AwsRunner {
  return async (args) => {
    const env = { ...(await environment()), AWS_PAGER: '' };
    return new Promise((resolve) => {
      execFile(
        'aws',
        [...args],
        { env, timeout: TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true, encoding: 'utf8' },
        (error, stdout, stderr) => {
          const failure = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
          resolve({
            code: failure === null ? 0 : typeof failure.code === 'number' ? failure.code : null,
            missing: failure?.code === 'ENOENT',
            timedOut: failure?.killed === true,
            stdout,
            stderr,
          });
        },
      );
    });
  };
}

export type AwsResult = { ok: true; state: CloudServerState } | { ok: false; problem: CloudProblem };

export async function runAws(run: AwsRunner, action: AwsAction, target: AwsTarget): Promise<AwsResult> {
  const result = await run(awsArguments(action, target));
  if (result.missing) {
    return { ok: false, problem: 'cli-missing' };
  }
  if (result.timedOut) {
    return { ok: false, problem: 'timeout' };
  }
  if (result.code !== 0) {
    return { ok: false, problem: problemOf(result.stderr) };
  }
  const state = parseServerState(result.stdout);
  return state === null ? { ok: false, problem: 'failed' } : { ok: true, state };
}

/**
 * Whether `aws` runs at all. A yes is kept until the app restarts; a no is asked again next
 * time, so installing the CLI while belayterm is open is noticed without a restart.
 */
export function awsCliCheck(run: AwsRunner): () => Promise<boolean> {
  let found = false;
  return async () => {
    if (!found) {
      const result = await run(['--version']);
      found = !result.missing && result.code === 0;
    }
    return found;
  };
}
