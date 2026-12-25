/**
 * RTM F-65 against REAL AWS: stop, start and reconnect to a real EC2 test server, through the
 * same host service the app uses, its real `aws` runner and its real SSH-over-Session-Manager
 * transport. Nothing is mocked.
 *
 * Never runs in CI and never by `npm test`: it needs an AWS sign-in, which is never stored in
 * GitHub. Run it by hand with `npm run test:real-aws`, under a throwaway agent holding the test
 * server's key, with:
 *
 *   BELAYTERM_REAL_AWS_INSTANCE  the test server's id (tagged belayterm=yes)
 *   BELAYTERM_REAL_AWS_REGION    its region
 *   BELAYTERM_REAL_AWS_PROFILE   an AWS CLI profile that may start and stop it
 *   BELAYTERM_REAL_AWS_KEY       the private key its ec2-user accepts (the .pub beside it)
 *
 * It leaves the server STOPPED, as it found it or not, so it costs almost nothing between runs.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { diskConfigFiles } from '../../src/main/ssh/config-load';
import { createHostService, type HostService } from '../../src/main/ssh/host-service';
import { parseSessionName } from '../../src/main/tmux/commands';
import type { CloudResult, HostStateEvent } from '../../src/shared/ipc';

const instance = process.env['BELAYTERM_REAL_AWS_INSTANCE'];
const region = process.env['BELAYTERM_REAL_AWS_REGION'];
const profile = process.env['BELAYTERM_REAL_AWS_PROFILE'];
const key = process.env['BELAYTERM_REAL_AWS_KEY'];
const configured = [instance, region, profile, key].every((value) => value !== undefined && value !== '');

const ID = 'aws-test';
const SESSION = 'belayterm-real';
const SESSION_NAME = parseSessionName(SESSION);
const MINUTE = 60_000;

describe.skipIf(!configured)('a real EC2 server, started and stopped from belayterm', () => {
  const home = mkdtempSync(join(tmpdir(), 'belayterm-real-aws-'));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.ssh'), { mode: 0o700 });
  writeFileSync(
    join(home, '.ssh', 'config'),
    [
      `Host ${ID}`,
      `    HostName ${instance ?? ''}`,
      '    User ec2-user',
      `    IdentityFile ${key ?? ''}`,
      `    ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region ${region ?? ''} --profile ${profile ?? ''}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );

  const events: HostStateEvent[] = [];
  let enabled: string[] = [];
  const service: HostService = createHostService({
    files: diskConfigFiles,
    environment: { homeDir: home, localUser: 'tester', env: { ...process.env }, path: posix },
    notify: (event) => events.push(event),
    // The test answers the dialogs the user would: trust this one server's key, and stop it.
    confirmWrite: () => Promise.resolve(true),
    cloudHosts: { get: () => enabled, set: (next) => (enabled = next) },
    transport: { readyTimeoutMs: 60_000 },
  });

  const status = (): Promise<CloudResult> => service.cloudStatus(ID);
  const until = async (state: string, timeout: number): Promise<void> => {
    await expect.poll(async () => {
      const result = await status();
      return result.ok ? result.state : result.problem;
    }, { timeout, interval: 5_000 }).toBe(state);
  };
  const state = (): string | undefined => events.filter((event) => event.id === ID).at(-1)?.state;
  /** A server that has just started needs a minute before Session Manager reaches it. */
  const connect = async (timeout: number): Promise<void> => {
    const deadline = Date.now() + timeout;
    for (;;) {
      service.connect(ID);
      await expect.poll(state, { timeout: 90_000, interval: 1_000 }).not.toBe('connecting');
      if (state() === 'connected' || Date.now() > deadline) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
    expect(state(), JSON.stringify(events.at(-1))).toBe('connected');
  };

  afterAll(async () => {
    // Leave it stopped whatever happened above: a running test server is a bill.
    const now = await status();
    if (now.ok && (now.state === 'running' || now.state === 'pending')) {
      await service.cloudStop(ID);
    }
    service.shutdown();
  }, 5 * MINUTE);

  it('is offered as a cloud server, and answers once switched on', async () => {
    const list = await service.list();
    expect(list.hosts[0]?.cloud).toEqual({ provider: 'aws', enabled: false, cliFound: true });
    expect(await status()).toEqual({ ok: false, problem: 'not-enabled' });
    await service.setCloudEnabled(ID, true);
    const now = await status();
    expect(now.ok, JSON.stringify(now)).toBe(true);
  });

  it('starts it if it is stopped, and connects over Session Manager once it runs', async () => {
    const now = await status();
    if (now.ok && now.state === 'stopped') {
      expect(await service.cloudStart(ID)).toEqual({ ok: true, state: 'pending' });
    }
    await until('running', 5 * MINUTE);
    // First contact: look the server's key up and trust it, as the user would.
    let fingerprint: string | undefined;
    await expect.poll(async () => {
      fingerprint = (await service.lookUpHostKey(ID))?.fingerprint;
      return fingerprint;
    }, { timeout: 4 * MINUTE, interval: 15_000 }).toMatch(/^SHA256:/);
    expect(await service.trustHostKey(ID, fingerprint ?? '')).toBe(true);
    await connect(4 * MINUTE);
    // A first boot installs tmux from its user data; give it a few minutes to finish.
    let created: unknown;
    await expect
      .poll(async () => {
        created = SESSION_NAME === null ? null : await service.createSession(ID, SESSION_NAME);
        return (created as { ok?: boolean } | null)?.ok === true;
      }, { timeout: 5 * MINUTE, interval: 15_000 })
      .toBe(true);
    expect(created).toMatchObject({ ok: true });
  }, 20 * MINUTE);

  it('stops it after the yes, disconnecting first, and EC2 reports it stopped', async () => {
    const result = await service.cloudStop(ID);
    expect(result, JSON.stringify(result)).toEqual({ ok: true, state: 'stopping' });
    expect(state()).toBe('idle');
    await until('stopped', 6 * MINUTE);
  }, 8 * MINUTE);

  it('starts it again; the tmux session did not survive, as the Guide says', async () => {
    expect(await service.cloudStart(ID)).toEqual({ ok: true, state: 'pending' });
    await until('running', 5 * MINUTE);
    await connect(5 * MINUTE);
    const sessions = await service.listSessions(ID);
    // tmux answered (no sessions is an answer), so the missing session is evidence, not silence.
    expect(sessions.ok, JSON.stringify(sessions)).toBe(true);
    const names = sessions.ok ? sessions.sessions.map((session) => session.name) : [];
    expect(names).not.toContain(SESSION);
    service.disconnect(ID);
    expect((await service.cloudStop(ID)).ok).toBe(true);
    await until('stopped', 6 * MINUTE);
  }, 20 * MINUTE);
});
