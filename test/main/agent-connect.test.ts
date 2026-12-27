/**
 * One-click Connect (owner 2026-12-27): belayterm adds itself to the user's agent, finding a
 * CLI a GUI app's short PATH misses, running it with no shell, and changing an agent's settings
 * file only where it can tell exactly what is there.
 */
import { describe, expect, it } from 'vitest';

import { cliSteps, connectAgent, findCli, mergeCodexConfig, mergeCursorConfig, type ConnectDeps } from '../../src/main/agent-bridge/connect';

const TOKEN = 'tok_example_123';

function fakeComputer(files: Record<string, string>, options: { pathEnv?: string; platform?: NodeJS.Platform; exit?: number; nvm?: string[] } = {}) {
  const runs: { file: string; args: readonly string[]; pathValue: string }[] = [];
  const written: Record<string, string> = {};
  const deps: ConnectDeps = {
    home: '/home/alice',
    platform: options.platform ?? 'darwin',
    pathEnv: options.pathEnv ?? '/usr/bin:/bin',
    exists: (file) => Promise.resolve(file in files),
    list: (dir) => Promise.resolve(dir === '/home/alice/.nvm/versions/node' ? (options.nvm ?? []) : []),
    readFile: (file) => Promise.resolve(files[file] ?? null),
    writeFile: (file, text) => {
      written[file] = text;
      return Promise.resolve();
    },
    run: (file, args, pathValue) => {
      runs.push({ file, args, pathValue });
      return Promise.resolve(args[1] === 'remove' ? 1 : (options.exit ?? 0));
    },
  };
  return { deps, runs, written };
}

describe('finding the agent', () => {
  it('finds claude in ~/.local/bin, which a Dock-started app has no PATH to', async () => {
    const { deps } = fakeComputer({ '/home/alice/.local/bin/claude': '' });
    expect((await findCli('claude', deps))?.file).toBe('/home/alice/.local/bin/claude');
  });

  it('prefers PATH, then the newest nvm Node', async () => {
    const { deps } = fakeComputer({ '/custom/bin/gemini': '', '/home/alice/.nvm/versions/node/v22.1.0/bin/gemini': '' }, { pathEnv: '/custom/bin' });
    expect((await findCli('gemini', deps))?.file).toBe('/custom/bin/gemini');
    const nvm = fakeComputer({ '/home/alice/.nvm/versions/node/v22.1.0/bin/gemini': '', '/home/alice/.nvm/versions/node/v20.0.0/bin/gemini': '' }, { nvm: ['v20.0.0', 'v22.1.0'] });
    expect((await findCli('gemini', nvm.deps))?.file).toBe('/home/alice/.nvm/versions/node/v22.1.0/bin/gemini');
  });

  it('on Windows, only a real .exe: an npm .cmd needs a shell, and belayterm uses none', async () => {
    const { deps } = fakeComputer({ 'C:\\tools/gemini.cmd': '' }, { platform: 'win32', pathEnv: 'C:\\tools' });
    expect(await findCli('gemini', deps)).toBeNull();
  });
});

describe('agents with a CLI', () => {
  it('removes any old entry, then adds belayterm at user scope, with no shell', async () => {
    const { deps, runs } = fakeComputer({ '/opt/homebrew/bin/claude': '' });
    expect(await connectAgent('claude-code', 41923, TOKEN, deps)).toEqual({ ok: true });
    expect(runs.map((run) => [run.file, ...run.args])).toEqual([
      ['/opt/homebrew/bin/claude', 'mcp', 'remove', '--scope', 'user', 'belayterm'],
      ['/opt/homebrew/bin/claude', 'mcp', 'add', '--scope', 'user', '--transport', 'http', 'belayterm', 'http://127.0.0.1:41923/mcp', '--header', `Authorization: Bearer ${TOKEN}`],
    ]);
    // The CLI's own folder first, so `#!/usr/bin/env node` finds the node beside it.
    expect(runs[0]!.pathValue.split(':')[0]).toBe('/opt/homebrew/bin');
  });

  it('passes the header as one argument, never through a shell that could split or expand it', () => {
    for (const which of ['claude-code', 'gemini', 'grok'] as const) {
      const { add } = cliSteps(which, 41923, '$(touch /tmp/x) ; rm -rf ~');
      expect(add).toContain('Authorization: Bearer $(touch /tmp/x) ; rm -rf ~');
    }
  });

  it('says not-found, and runs nothing, when the agent is not installed', async () => {
    const { deps, runs } = fakeComputer({});
    expect(await connectAgent('grok', 41923, TOKEN, deps)).toEqual({ ok: false, problem: 'not-found' });
    expect(runs).toEqual([]);
  });

  it('says failed when the agent refuses', async () => {
    const { deps } = fakeComputer({ '/usr/local/bin/gemini': '' }, { exit: 2 });
    expect(await connectAgent('gemini', 41923, TOKEN, deps)).toEqual({ ok: false, problem: 'failed' });
  });
});

describe('Codex: ~/.codex/config.toml', () => {
  it('makes the file when there is none', async () => {
    const { deps, written } = fakeComputer({});
    expect(await connectAgent('codex', 41923, TOKEN, deps)).toEqual({ ok: true });
    expect(written['/home/alice/.codex/config.toml']).toBe(
      `[mcp_servers.belayterm]\nurl = "http://127.0.0.1:41923/mcp"\nhttp_headers = { "Authorization" = "Bearer ${TOKEN}" }\n`,
    );
  });

  it('keeps everything else byte for byte, and replaces an old belayterm table and its sub-tables', () => {
    const before = [
      'model = "o4"',
      '',
      '[mcp_servers.other]',
      'command = "other-mcp"',
      '',
      '[mcp_servers.belayterm]',
      'url = "http://127.0.0.1:41923/mcp"',
      'http_headers = { "Authorization" = "Bearer old" }',
      '',
      '[mcp_servers.belayterm.env]',
      'X = "1"',
      '',
      '[profiles.fast]',
      'model = "o4-mini"',
      '',
    ].join('\n');
    const after = mergeCodexConfig(before, 41923, TOKEN)!;
    expect(after).not.toContain('Bearer old');
    expect(after).not.toContain('X = "1"');
    expect(after.startsWith('model = "o4"\n\n[mcp_servers.other]\ncommand = "other-mcp"\n\n[profiles.fast]\nmodel = "o4-mini"\n\n[mcp_servers.belayterm]')).toBe(true);
    expect(after.match(/\[mcp_servers\.belayterm\]/g)).toHaveLength(1);
  });

  it('leaves the file alone when belayterm is in it some other way', async () => {
    for (const text of ['[mcp_servers]\nbelayterm = { url = "x" }\n', 'mcp_servers.belayterm.url = "x"\n']) {
      expect(mergeCodexConfig(text, 41923, TOKEN)).toBeNull();
    }
    const { deps, written } = fakeComputer({ '/home/alice/.codex/config.toml': 'mcp_servers.belayterm.url = "x"\n' });
    expect(await connectAgent('codex', 41923, TOKEN, deps)).toEqual({ ok: false, problem: 'cannot-edit' });
    expect(written).toEqual({});
  });
});

describe('Cursor: ~/.cursor/mcp.json', () => {
  it('adds belayterm beside the servers already there', () => {
    const after = JSON.parse(mergeCursorConfig('{"mcpServers":{"other":{"command":"x"}},"keep":1}', 41923, TOKEN)!) as Record<string, unknown>;
    expect(after).toEqual({
      mcpServers: { other: { command: 'x' }, belayterm: { url: 'http://127.0.0.1:41923/mcp', headers: { Authorization: `Bearer ${TOKEN}` } } },
      keep: 1,
    });
    expect(JSON.parse(mergeCursorConfig(null, 41923, TOKEN)!)).toHaveProperty('mcpServers.belayterm');
  });

  it('leaves a file it cannot read exactly alone: comments, or not an object', async () => {
    for (const text of ['{ // mine\n "mcpServers": {} }', '[]', '{"mcpServers": []}']) {
      expect(mergeCursorConfig(text, 41923, TOKEN)).toBeNull();
    }
    const { deps, written } = fakeComputer({ '/home/alice/.cursor/mcp.json': '{ // mine\n}' });
    expect(await connectAgent('cursor', 41923, TOKEN, deps)).toEqual({ ok: false, problem: 'cannot-edit' });
    expect(written).toEqual({});
  });
});
