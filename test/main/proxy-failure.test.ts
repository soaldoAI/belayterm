/**
 * Why a ProxyCommand stopped, read from what it printed. Every case is real output from the
 * AWS CLI v2 and from shells (test/fixtures/proxy/aws-errors.txt). Regression for the first
 * tester (2026-12-23): an `aws ssm start-session` host failed in belayterm with only
 * "its ProxyCommand stopped before connecting", while the cause was on screen in Terminal.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { classifyProxyFailure, proxyCommandInvocation, startProxyCommand } from '../../src/main/ssh/proxy-command';

interface Case {
  name: string;
  exit: number;
  expect: string;
  stderr: string;
}

function cases(): Case[] {
  const text = readFileSync(path.join(__dirname, '..', 'fixtures', 'proxy', 'aws-errors.txt'), 'utf8');
  const out: Case[] = [];
  for (const block of text.split(/^=== /m).slice(1)) {
    const [header = '', ...rest] = block.split('\n');
    const match = /^(\S+) exit=(\d+) expect=(\S+)$/.exec(header);
    if (match === null) {
      throw new Error(`bad fixture header: ${header}`);
    }
    out.push({ name: match[1] ?? '', exit: Number(match[2]), expect: match[3] ?? '', stderr: rest.join('\n') });
  }
  return out;
}

describe('classifying a ProxyCommand that stopped', () => {
  it('has a capture for every reason it can give', () => {
    const reasons = new Set(cases().map((c) => c.expect));
    for (const reason of [
      'proxy-command-failed',
      'proxy-command-not-found',
      'proxy-aws-plugin-missing',
      'proxy-aws-profile-missing',
      'proxy-aws-no-credentials',
      'proxy-aws-denied',
      'proxy-aws-target-offline',
      'proxy-tls-failed',
    ]) {
      expect(reasons, reason).toContain(reason);
    }
  });

  it.each(cases().map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(classifyProxyFailure(c.stderr, c.exit)).toBe(c.expect);
  });

  it('calls exit 127 "not found" even when the shell printed nothing', () => {
    expect(classifyProxyFailure('', 127)).toBe('proxy-command-not-found');
  });
});

describe.skipIf(process.platform === 'win32')('a real ProxyCommand process', () => {
  it('reports what it printed before exiting, once it has closed', async () => {
    const proxy = startProxyCommand(`sh -c 'printf "zsh:1: command not found: aws\\n" >&2; exit 127'`, {
      ...process.env,
      SHELL: '/bin/sh',
    });
    proxy.stream.resume();
    await proxy.closed();
    expect(proxy.ended()).toBe(true);
    expect(proxy.problem()).toBe('proxy-command-not-found');
  });

  it("reads a failure printed on stdout before the SSH greeting, as Session Manager's plugin does", async () => {
    const proxy = startProxyCommand(
      `sh -c 'printf "\\nStarting session with SessionId: x\\nUnable to establish session connection: tls: failed to verify certificate: x509: certificate signed by unknown authority\\n"'`,
      { ...process.env, SHELL: '/bin/sh' },
    );
    proxy.stream.resume();
    await proxy.closed();
    expect(proxy.problem()).toBe('proxy-tls-failed');
  });

  it('passes every byte through untouched, the greeting included', async () => {
    const proxy = startProxyCommand(`sh -c 'printf "\\nStarting session\\nSSH-2.0-OpenSSH_9.6\\r\\n"'`, {
      ...process.env,
      SHELL: '/bin/sh',
    });
    let text = '';
    proxy.stream.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    await proxy.closed();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(text).toBe('\nStarting session\nSSH-2.0-OpenSSH_9.6\r\n');
  });

  it('does not wait long for a command that keeps running', async () => {
    const proxy = startProxyCommand('sleep 30', { ...process.env, SHELL: '/bin/sh' });
    const started = Date.now();
    await proxy.closed();
    expect(Date.now() - started).toBeLessThan(3_000);
    proxy.kill();
  });
});

describe('how a ProxyCommand is started', () => {
  it('uses the POSIX shell, as ssh does', () => {
    expect(proxyCommandInvocation('aws ssm start-session', { SHELL: '/bin/zsh' }, 'darwin')).toEqual({
      file: '/bin/zsh',
      args: ['-c', 'exec aws ssm start-session'],
      verbatim: false,
    });
  });

  it("uses cmd.exe on Windows, as Win32-OpenSSH does, keeping the command's own quoting", () => {
    expect(
      proxyCommandInvocation('aws ssm start-session --parameters "portNumber=22"', { ComSpec: 'C:\\Windows\\system32\\cmd.exe' }, 'win32'),
    ).toEqual({
      file: 'C:\\Windows\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', '"aws ssm start-session --parameters "portNumber=22""'],
      verbatim: true,
    });
  });
});

/*
 * On a real Windows (CI's windows-latest): until 0.1.4 belayterm refused every ProxyCommand
 * there, and a tester's Windows friend could not reach an aws ssm host at all (2026-12-23).
 */
describe.runIf(process.platform === 'win32')('a real ProxyCommand on Windows', () => {
  it('carries the bytes the command prints, as the SSH stream', async () => {
    const proxy = startProxyCommand('echo SSH-2.0-from-cmd', process.env);
    let text = '';
    proxy.stream.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    await proxy.closed();
    expect(text).toContain('SSH-2.0-from-cmd');
  });

  it("says 'not found' for a command cmd.exe cannot find, from cmd.exe's own words", async () => {
    const proxy = startProxyCommand('belayterm-no-such-command ssm start-session --target i-0123456789abcdef0', process.env);
    proxy.stream.resume();
    await proxy.closed();
    expect(proxy.problem()).toBe('proxy-command-not-found');
  });
});
