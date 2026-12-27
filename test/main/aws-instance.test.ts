/**
 * RTM F-65: which EC2 instance a host is, the exact `aws` argument lists, and what the CLI's
 * errors mean. The errors are the AWS CLI's own words, captured by
 * test/fixtures/proxy/capture-ec2-errors.sh into ec2-errors.txt.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  awsArguments,
  awsCliCheck,
  awsTargetOf,
  parseServerState,
  problemOf,
  runAws,
  type AwsRun,
  type AwsRunner,
} from '../../src/main/cloud/aws-instance';
import { repoPath } from '../helpers/source';

/** The line Add host writes (host-files.ts hostBlock). */
const TEMPLATE =
  'aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region ap-southeast-2 --profile work';

describe('awsTargetOf', () => {
  it("reads the instance from %h, and the region and profile, from Add host's own line", () => {
    expect(awsTargetOf(TEMPLATE, 'i-0123456789abcdef0')).toEqual({
      instanceId: 'i-0123456789abcdef0',
      region: 'ap-southeast-2',
      profile: 'work',
    });
  });

  it('reads a literal --target, --name=value options, and quoted arguments', () => {
    expect(
      awsTargetOf("aws ssm start-session --target=i-12345678 --document-name 'AWS-StartSSHSession' --region=eu-west-1", 'box'),
    ).toEqual({ instanceId: 'i-12345678', region: 'eu-west-1', profile: null });
  });

  it('leaves region and profile to the CLI when the line does not name them', () => {
    expect(awsTargetOf('aws ssm start-session --target %h', 'i-12345678')).toEqual({
      instanceId: 'i-12345678',
      region: null,
      profile: null,
    });
  });

  // Regression (owner 2026-12-27, "I don't see it"): his hosts use AWS's own guide's form,
  // inside `sh -c "…"` with AWS_PROFILE in front, and were not recognised as AWS servers.
  it('reads the command inside sh -c "…", as AWS\'s own guide writes it, with AWS_PROFILE in front', () => {
    expect(
      awsTargetOf(
        `sh -c "AWS_PROFILE=work aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters 'portNumber=%p' --region ap-southeast-2"`,
        'i-0123456789abcdef0',
      ),
    ).toEqual({ instanceId: 'i-0123456789abcdef0', region: 'ap-southeast-2', profile: 'work' });
    expect(
      awsTargetOf(`sh -c "aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters 'portNumber=%p'"`, 'i-12345678'),
    ).toEqual({ instanceId: 'i-12345678', region: null, profile: null });
    expect(awsTargetOf('/bin/bash -c "env AWS_REGION=eu-west-1 aws ssm start-session --target %h"', 'i-12345678')).toEqual({
      instanceId: 'i-12345678',
      region: 'eu-west-1',
      profile: null,
    });
  });

  it('lets options win over variables, as the CLI does', () => {
    expect(
      awsTargetOf('AWS_PROFILE=a AWS_DEFAULT_REGION=us-east-1 AWS_REGION=eu-west-1 aws ssm start-session --target %h --profile b', 'i-12345678'),
    ).toEqual({ instanceId: 'i-12345678', region: 'eu-west-1', profile: 'b' });
    expect(awsTargetOf('AWS_DEFAULT_REGION=us-east-1 aws ssm start-session --target %h', 'i-12345678')?.region).toBe('us-east-1');
  });

  it('is null for a wrapped line it cannot read the same way', () => {
    for (const command of [
      // Any other variable changes what aws would do, in a way not read here.
      'sh -c "AWS_CONFIG_FILE=/tmp/x aws ssm start-session --target %h"',
      'sh -c "AWS_ENDPOINT_URL=https://example.com aws ssm start-session --target %h"',
      // More than one command, or a shell that is not a plain -c.
      'sh -c "true; aws ssm start-session --target %h"',
      'sh -c "aws ssm start-session --target %h" extra',
      'sh -x "aws ssm start-session --target %h"',
      'python -c "aws ssm start-session --target %h"',
      // Wrapped twice.
      `sh -c "sh -c 'aws ssm start-session --target %h'"`,
      // A bad profile or region from a variable is refused like a bad option.
      'sh -c "AWS_PROFILE=--endpoint-url aws ssm start-session --target %h"',
      'sh -c "AWS_REGION=\\$(id) aws ssm start-session --target %h"',
      'sh -c "AWS_PROFILE= aws ssm start-session --target %h"',
    ]) {
      expect(awsTargetOf(command, 'i-12345678'), command).toBeNull();
    }
  });

  it('is null for anything that is not an EC2 instance behind aws ssm', () => {
    for (const [command, hostName] of [
      [null, 'i-12345678'],
      ['gcloud compute start-iap-tunnel %h %p --listen-on-stdin --project=p --zone=z', 'vm'],
      ['ssh -W %h:%p bastion', 'i-12345678'],
      // A managed on-premises node: Session Manager reaches it, EC2 cannot start it.
      ['aws ssm start-session --target %h', 'mi-0123456789abcdef0'],
      ['aws ssm start-session --target %h', '10.0.0.5'],
      ['aws ssm start-session --document-name AWS-StartSSHSession', 'i-12345678'],
      ["aws ssm start-session --target %h --region 'us-east-1", 'i-12345678'],
    ] as const) {
      expect(awsTargetOf(command, hostName), String(command)).toBeNull();
    }
  });

  it('refuses a region or profile that could be read as anything but a name', () => {
    for (const command of [
      'aws ssm start-session --target %h --region us-east-1;rm',
      'aws ssm start-session --target %h --region --profile',
      'aws ssm start-session --target %h --profile --endpoint-url=https://example.com',
      'aws ssm start-session --target %h --profile "a b"',
      'aws ssm start-session --target %h --region "$(id)"',
    ]) {
      expect(awsTargetOf(command, 'i-12345678'), command).toBeNull();
    }
  });
});

describe('awsArguments', () => {
  const target = { instanceId: 'i-12345678', region: 'ap-southeast-2', profile: 'work' };

  it('builds exactly three commands: describe, start, stop', () => {
    expect(awsArguments('status', target)).toEqual([
      'ec2', 'describe-instances', '--instance-ids', 'i-12345678',
      '--query', 'Reservations[0].Instances[0].State.Name', '--output', 'text',
      '--region', 'ap-southeast-2', '--profile', 'work',
    ]);
    expect(awsArguments('start', target).slice(0, 6)).toEqual([
      'ec2', 'start-instances', '--instance-ids', 'i-12345678', '--query', 'StartingInstances[0].CurrentState.Name',
    ]);
    expect(awsArguments('stop', target).slice(0, 6)).toEqual([
      'ec2', 'stop-instances', '--instance-ids', 'i-12345678', '--query', 'StoppingInstances[0].CurrentState.Name',
    ]);
  });

  it('adds --region and --profile only when the host names them', () => {
    expect(awsArguments('status', { instanceId: 'i-12345678', region: null, profile: null })).not.toContain('--region');
    expect(awsArguments('status', { instanceId: 'i-12345678', region: null, profile: null })).not.toContain('--profile');
  });
});

describe('parseServerState', () => {
  it("takes EC2's state names and nothing else", () => {
    expect(parseServerState('stopped\n')).toBe('stopped');
    expect(parseServerState('running')).toBe('running');
    expect(parseServerState('None\n')).toBeNull();
    expect(parseServerState('')).toBeNull();
    expect(parseServerState('running\nstopped')).toBeNull();
  });
});

/** ec2-errors.txt as `case name → stderr`. */
function capturedErrors(): Map<string, string> {
  const text = readFileSync(repoPath('test/fixtures/proxy/ec2-errors.txt'), 'utf8');
  const cases = new Map<string, string>();
  for (const block of text.split(/^=== /m).slice(1)) {
    const [header = '', ...body] = block.split('\n');
    cases.set(header.split(' ')[0] ?? '', body.join('\n'));
  }
  return cases;
}

describe('problemOf, against the AWS CLI\'s own messages', () => {
  const captured = capturedErrors();

  it.each([
    ['no-profile', 'profile-missing'],
    ['no-credentials', 'no-credentials'],
    ['no-region', 'no-region'],
    ['bad-keys', 'denied'],
    ['malformed', 'not-found'],
    ['not-found', 'not-found'],
    ['start-not-found', 'not-found'],
    ['stop-not-found', 'not-found'],
    ['no-endpoint', 'network'],
  ])('%s → %s', (name, problem) => {
    expect(captured.has(name), `${name} is in ec2-errors.txt`).toBe(true);
    expect(problemOf(captured.get(name) ?? '')).toBe(problem);
  });

  it('names what nobody could capture safely, from AWS documentation, and falls back to failed', () => {
    // A real UnauthorizedOperation needs a sign-in that lacks ec2:StartInstances.
    expect(problemOf('An error occurred (UnauthorizedOperation) when calling the StartInstances operation: You are not authorized to perform this operation.')).toBe('denied');
    expect(problemOf('An error occurred (IncorrectInstanceState) when calling the StopInstances operation')).toBe('wrong-state');
    expect(problemOf('Error when retrieving token from sso: Token has expired and refresh failed')).toBe('expired');
    expect(problemOf('something else entirely')).toBe('failed');
  });
});

function runner(result: Partial<AwsRun>, calls: string[][] = []): AwsRunner {
  return (args) => {
    calls.push([...args]);
    return Promise.resolve({ code: 0, missing: false, timedOut: false, stdout: '', stderr: '', ...result });
  };
}

describe('runAws', () => {
  const target = { instanceId: 'i-12345678', region: null, profile: null };

  it("returns EC2's answer", async () => {
    const calls: string[][] = [];
    expect(await runAws(runner({ stdout: 'pending\n' }, calls), 'start', target)).toEqual({ ok: true, state: 'pending' });
    expect(calls).toEqual([awsArguments('start', target)]);
  });

  it('says why not: no CLI, no answer in time, an error, or an answer it cannot read', async () => {
    expect(await runAws(runner({ missing: true, code: null }), 'status', target)).toEqual({ ok: false, problem: 'cli-missing' });
    expect(await runAws(runner({ timedOut: true, code: null }), 'status', target)).toEqual({ ok: false, problem: 'timeout' });
    expect(await runAws(runner({ code: 254, stderr: capturedErrors().get('bad-keys') ?? '' }), 'stop', target)).toEqual({
      ok: false,
      problem: 'denied',
    });
    expect(await runAws(runner({ stdout: 'None\n' }), 'status', target)).toEqual({ ok: false, problem: 'failed' });
  });
});

describe('awsCliCheck', () => {
  it('keeps a yes, and asks again after a no so a CLI installed meanwhile is noticed', async () => {
    const calls: string[][] = [];
    let installed = false;
    const check = awsCliCheck((args) => {
      calls.push([...args]);
      return Promise.resolve({ code: installed ? 0 : null, missing: !installed, timedOut: false, stdout: '', stderr: '' });
    });
    expect(await check()).toBe(false);
    installed = true;
    expect(await check()).toBe(true);
    expect(await check()).toBe(true);
    expect(calls).toEqual([['--version'], ['--version']]);
  });
});
