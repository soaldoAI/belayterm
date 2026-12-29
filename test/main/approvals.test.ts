/**
 * Approval cards (RTM F-71): when a key may be pressed, and which. Screens are the real
 * Claude Code 2.1.355 recordings (test/fixtures/agents/).
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { PromptKey } from '../../src/main/agents/approval-prompt';
import { createApprovals, type ApprovalSource } from '../../src/main/agents/approvals';
import type { ApprovalPrompt } from '../../src/shared/ipc';
import { repoPath } from '../helpers/source';

const lines = (name: string): string[] =>
  readFileSync(repoPath(`test/fixtures/agents/${name}`), 'utf8')
    .split('\n')
    .map((line) => line.trimEnd());
const PROMPT = lines('claude-code-2.1.355-bash-prompt.txt');
const OTHER = lines('claude-code-2.1.355-bash-prompt-2.txt');
const ANSWERED = lines('claude-code-2.1.355-after-esc.txt');

function withCommand(screen: string[], command: string): string[] {
  return screen.map((line) => (line === ' touch /tmp/belayterm-probe-yes' ? ` ${command}` : line));
}

function harness(screens: string[][], options: { confirm?: boolean; keyTaken?: boolean } = {}) {
  const pressed: { hostId: string; windowId: string; key: PromptKey }[] = [];
  const asked: ApprovalPrompt[] = [];
  let read = 0;
  const source: ApprovalSource = {
    readWindow: () => {
      const screen = screens[Math.min(read, screens.length - 1)] ?? [];
      read += 1;
      return Promise.resolve({ ok: true, lines: screen });
    },
    sendPromptKey: (hostId, windowId, key) => {
      pressed.push({ hostId, windowId, key });
      return Promise.resolve(options.keyTaken ?? true);
    },
    confirmDestructive: (prompt) => {
      asked.push(prompt);
      return Promise.resolve(options.confirm ?? false);
    },
  };
  return { approvals: createApprovals(source), pressed, asked, reads: () => read };
}

async function cardFor(screen: string[]): Promise<ApprovalPrompt> {
  const result = await harness([screen]).approvals.read('h1', '@1');
  if (!result.ok || result.prompt === null) throw new Error('no card');
  return result.prompt;
}

describe('reading a card', () => {
  it('gives the command, what it is for and its risk tag', async () => {
    expect(await cardFor(PROMPT)).toMatchObject({
      agent: 'Claude Code',
      title: 'Bash command',
      description: 'Create an empty probe file',
      command: 'touch /tmp/belayterm-probe-yes',
      risk: 'normal',
      riskLabel: 'Runs a command',
    });
  });

  it('gives no card for a window with no question on it', async () => {
    expect(await harness([ANSWERED]).approvals.read('h1', '@1')).toEqual({ ok: true, prompt: null });
  });

  it('says so when the host is not connected, and reads nothing else', async () => {
    const approvals = createApprovals({
      readWindow: () => Promise.resolve({ ok: false, problem: 'not-connected' }),
      sendPromptKey: () => Promise.reject(new Error('must not press')),
      confirmDestructive: () => Promise.reject(new Error('must not ask')),
    });
    expect(await approvals.read('h1', '@1')).toEqual({ ok: false, problem: 'not-connected' });
    expect(await approvals.answer('h1', '@1', 'f'.repeat(64), 'approve')).toEqual({ ok: false, problem: 'not-connected' });
  });
});

describe('answering', () => {
  it('approve presses the plain "Yes" key, once, in that window', async () => {
    const card = await cardFor(PROMPT);
    const h = harness([PROMPT]);
    expect(await h.approvals.answer('h1', '@1', card.fingerprint, 'approve')).toEqual({ ok: true });
    expect(h.pressed).toEqual([{ hostId: 'h1', windowId: '@1', key: '1' }]);
  });

  it('deny presses Esc', async () => {
    const card = await cardFor(PROMPT);
    const h = harness([PROMPT]);
    expect(await h.approvals.answer('h1', '@1', card.fingerprint, 'deny')).toEqual({ ok: true });
    expect(h.pressed.map((p) => p.key)).toEqual(['escape']);
  });

  it('reads the screen again before pressing anything', async () => {
    const card = await cardFor(PROMPT);
    const h = harness([PROMPT]);
    await h.approvals.answer('h1', '@1', card.fingerprint, 'approve');
    expect(h.reads()).toBe(1);
  });

  it('presses nothing when a different question is on screen now', async () => {
    const card = await cardFor(PROMPT);
    const h = harness([OTHER]);
    expect(await h.approvals.answer('h1', '@1', card.fingerprint, 'approve')).toEqual({ ok: false, problem: 'changed' });
    expect(h.pressed).toEqual([]);
  });

  it('presses nothing when the question was answered in the terminal meanwhile', async () => {
    const card = await cardFor(PROMPT);
    const h = harness([ANSWERED]);
    expect(await h.approvals.answer('h1', '@1', card.fingerprint, 'deny')).toEqual({ ok: false, problem: 'changed' });
    expect(h.pressed).toEqual([]);
  });

  it('presses nothing for a card from another window or host', async () => {
    const card = await cardFor(PROMPT);
    const h = harness([PROMPT]);
    expect(await h.approvals.answer('h1', '@2', card.fingerprint, 'approve')).toEqual({ ok: false, problem: 'changed' });
    expect(await h.approvals.answer('h2', '@1', card.fingerprint, 'approve')).toEqual({ ok: false, problem: 'changed' });
    expect(h.pressed).toEqual([]);
  });

  it('says when tmux did not take the key', async () => {
    const card = await cardFor(PROMPT);
    const h = harness([PROMPT], { keyTaken: false });
    expect(await h.approvals.answer('h1', '@1', card.fingerprint, 'approve')).toEqual({ ok: false, problem: 'failed' });
  });
});

describe('a destructive command', () => {
  const RESET = withCommand(PROMPT, 'git reset --hard origin/main');

  it('is tagged so on the card', async () => {
    expect(await cardFor(RESET)).toMatchObject({ risk: 'destructive', riskLabel: 'Deletes or overwrites' });
  });

  it('is asked about once more, and nothing is pressed if the user says no', async () => {
    const card = await cardFor(RESET);
    const h = harness([RESET], { confirm: false });
    expect(await h.approvals.answer('h1', '@1', card.fingerprint, 'approve')).toEqual({ ok: false, problem: 'cancelled' });
    expect(h.asked.map((p) => p.command)).toEqual(['git reset --hard origin/main']);
    expect(h.pressed).toEqual([]);
  });

  it('is approved once the user confirms', async () => {
    const card = await cardFor(RESET);
    const h = harness([RESET], { confirm: true });
    expect(await h.approvals.answer('h1', '@1', card.fingerprint, 'approve')).toEqual({ ok: true });
    expect(h.pressed.map((p) => p.key)).toEqual(['1']);
  });

  it('can be denied without the extra question', async () => {
    const card = await cardFor(RESET);
    const h = harness([RESET]);
    expect(await h.approvals.answer('h1', '@1', card.fingerprint, 'deny')).toEqual({ ok: true });
    expect(h.asked).toEqual([]);
  });
});
