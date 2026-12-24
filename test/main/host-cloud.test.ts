// RTM F-65: cloud Start/Stop through the host service, against a real config in a scratch
// home and a fake `aws` that records what it was asked. aws-instance.test.ts covers parsing.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { AwsRun } from '../../src/main/cloud/aws-instance';
import { diskConfigFiles } from '../../src/main/ssh/config-load';
import { createHostService, type WriteConfirmation } from '../../src/main/ssh/host-service';

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CONFIG = [
  'Host plain',
  '    HostName 10.0.0.5',
  '    User alice',
  '',
  'Host ec2',
  '    HostName i-12345678',
  '    User alice',
  '    ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region ap-southeast-2 --profile work',
  '',
].join('\n');

function setUp({ answer = true, cli = true, stdout = 'stopped\n', connector = (): Promise<never> => new Promise(() => undefined) } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'belayterm-cloud-'));
  homes.push(home);
  const ssh = join(home, '.ssh');
  mkdirSync(ssh, { mode: 0o700 });
  writeFileSync(join(ssh, 'config'), CONFIG, { mode: 0o600 });
  const asked: WriteConfirmation[] = [];
  const ran: string[][] = [];
  let enabled: string[] = [];
  const service = createHostService({
    files: diskConfigFiles,
    environment: { homeDir: home, localUser: 'alice', env: {}, path: posix },
    confirmWrite: (request) => {
      asked.push(request);
      return Promise.resolve(answer);
    },
    cloudHosts: { get: () => enabled, set: (next) => (enabled = next) },
    awsRunner: (args): Promise<AwsRun> => {
      ran.push([...args]);
      return Promise.resolve({ code: cli ? 0 : null, missing: !cli, timedOut: false, stdout, stderr: '' });
    },
    connector,
  });
  return { service, asked, ran, enabled: () => enabled };
}

describe('cloud servers in the host list', () => {
  it('marks only the EC2 host, off until switched on, and says whether aws is there', async () => {
    const { service, ran } = setUp();
    const list = await service.list();
    expect(list.hosts.map((host) => [host.alias, host.cloud])).toEqual([
      ['plain', null],
      ['ec2', { provider: 'aws', enabled: false, cliFound: true }],
    ]);
    // Only `aws --version` ran: listing hosts never asks AWS anything.
    expect(ran).toEqual([['--version']]);
  });

  it('says when the AWS CLI is missing', async () => {
    const { service } = setUp({ cli: false });
    expect((await service.list()).hosts[1]?.cloud).toEqual({ provider: 'aws', enabled: false, cliFound: false });
  });

  it('switches Start/Stop on and off for a cloud host, and never for another', async () => {
    const { service, enabled } = setUp();
    await service.list();
    expect((await service.setCloudEnabled('ec2', true)).hosts[1]?.cloud?.enabled).toBe(true);
    expect(enabled()).toEqual(['ec2']);
    await service.setCloudEnabled('plain', true);
    expect(enabled()).toEqual(['ec2']);
    await service.setCloudEnabled('ec2', false);
    expect(enabled()).toEqual([]);
  });
});

describe('status, start and stop', () => {
  it('refuses all three, without running aws, until the user switches the host on', async () => {
    const { service, ran } = setUp();
    await service.list();
    ran.length = 0;
    for (const result of [await service.cloudStatus('ec2'), await service.cloudStart('ec2'), await service.cloudStop('ec2'), await service.cloudStart('plain'), await service.cloudStatus('nobody')]) {
      expect(result).toEqual({ ok: false, problem: 'not-enabled' });
    }
    expect(ran).toEqual([]);
  });

  it('asks EC2 about, and starts, the instance the config names', async () => {
    const { service, ran, asked } = setUp({ stdout: 'pending\n' });
    await service.list();
    await service.setCloudEnabled('ec2', true);
    ran.length = 0;
    expect(await service.cloudStart('ec2')).toEqual({ ok: true, state: 'pending' });
    expect(ran).toEqual([
      ['ec2', 'start-instances', '--instance-ids', 'i-12345678', '--query', 'StartingInstances[0].CurrentState.Name', '--output', 'text', '--region', 'ap-southeast-2', '--profile', 'work'],
    ]);
    // Starting asks nothing: it ends nothing.
    expect(asked).toEqual([]);
  });

  it('stops only after the user says yes in main’s dialog', async () => {
    const { service, ran, asked } = setUp({ answer: false });
    await service.list();
    await service.setCloudEnabled('ec2', true);
    ran.length = 0;
    expect(await service.cloudStop('ec2')).toEqual({ ok: false, problem: 'cancelled' });
    expect(asked).toEqual([{ kind: 'stop-server', alias: 'ec2', connected: false }]);
    expect(ran).toEqual([]);
  });

  it('disconnects a connected host before stopping its server, so it does not try to reconnect', async () => {
    const { service, ran, asked } = setUp({ stdout: 'stopping\n' });
    await service.list();
    await service.setCloudEnabled('ec2', true);
    service.connect('ec2');
    ran.length = 0;
    expect(await service.cloudStop('ec2')).toEqual({ ok: true, state: 'stopping' });
    expect(asked).toEqual([{ kind: 'stop-server', alias: 'ec2', connected: true }]);
    expect((await service.list()).hosts[1]?.state).toBe('idle');
    expect(ran.filter((args) => args[0] === 'ec2').map((args) => args[1])).toEqual(['stop-instances']);
  });
});
