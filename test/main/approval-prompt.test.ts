/**
 * Approval cards (RTM F-71): reading Claude Code's permission prompt off a window, against the
 * screens recorded from real Claude Code 2.1.355 by test/fixtures/agents/capture-claude-prompt.sh,
 * read through the same readWindowText belayterm uses.
 *
 * What the recording pinned down: "1" approves once and runs the command; Esc cancels and the
 * command does not run ("Interrupted · What should Claude do instead?").
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { parseApprovalPrompt, promptFingerprint, PROMPT_LINES } from '../../src/main/agents/approval-prompt';
import { readWindowText } from '../../src/main/tmux/sessions';
import { repoPath } from '../helpers/source';

function screen(name: string): string[] {
  const stdout = readFileSync(repoPath(`test/fixtures/agents/${name}`), 'utf8');
  const read = readWindowText({ code: 0, stdout, stderr: '' }, PROMPT_LINES);
  if (!read.ok) throw new Error('fixture did not read');
  return read.lines;
}

const PROMPT = 'claude-code-2.1.355-bash-prompt.txt';

describe('Claude Code\'s Bash permission prompt, as recorded', () => {
  it('reads the command, what it is for, and the keys', () => {
    expect(parseApprovalPrompt(screen(PROMPT))).toMatchObject({
      agent: 'Claude Code',
      title: 'Bash command',
      description: 'Create an empty probe file',
      command: 'touch /tmp/belayterm-probe-yes',
      approveKey: '1',
      denyKey: 'escape',
    });
  });

  it('reads the second recording the same way', () => {
    expect(parseApprovalPrompt(screen('claude-code-2.1.355-bash-prompt-2.txt'))?.command).toBe('touch /tmp/belayterm-probe-no');
  });

  it('finds nothing once the prompt was answered', () => {
    expect(parseApprovalPrompt(screen('claude-code-2.1.355-after-esc.txt'))).toBeNull();
  });

  it('finds nothing when the prompt is not the last thing on screen', () => {
    expect(parseApprovalPrompt([...screen(PROMPT), '● Bash(touch /tmp/belayterm-probe-yes)', '  ⎿  (No output)'])).toBeNull();
  });

  it('finds nothing in a window too short to show the whole prompt', () => {
    expect(parseApprovalPrompt(screen(PROMPT).slice(-6))).toBeNull();
  });

  it('keeps a command that runs over several lines whole', () => {
    const lines = screen(PROMPT);
    const at = lines.findIndex((line) => line.includes('touch /tmp/belayterm-probe-yes') && !line.includes('Bash('));
    const twoLines = [...lines.slice(0, at), ' cd /tmp &&', ' touch /tmp/belayterm-probe-yes', ...lines.slice(at + 1)];
    expect(parseApprovalPrompt(twoLines)?.command).toBe('cd /tmp &&\ntouch /tmp/belayterm-probe-yes');
  });

  it('refuses a prompt whose options are not 1, 2, 3… in order, or that has no plain "Yes"', () => {
    const lines = screen(PROMPT);
    expect(parseApprovalPrompt(lines.map((line) => line.replace('1. Yes', '1. Yes, always')))).toBeNull();
    expect(parseApprovalPrompt(lines.map((line) => line.replace('2. Yes, and', '5. Yes, and')))).toBeNull();
  });

  it('refuses a prompt for anything but a Bash command', () => {
    expect(parseApprovalPrompt(screen(PROMPT).map((line) => line.replace(' Bash command', ' Edit file')))).toBeNull();
  });

  it('never mistakes a password prompt or a shell for one', () => {
    expect(parseApprovalPrompt(['[sudo] password for alice:'])).toBeNull();
    expect(parseApprovalPrompt(['alice@example.com:~$'])).toBeNull();
    expect(parseApprovalPrompt([])).toBeNull();
  });

  it('gives a fingerprint that changes with the screen, the host and the window', () => {
    const prompt = parseApprovalPrompt(screen(PROMPT));
    const other = parseApprovalPrompt(screen('claude-code-2.1.355-bash-prompt-2.txt'));
    if (prompt === null || other === null) throw new Error('fixtures did not parse');
    const print = promptFingerprint('h1', '@1', prompt);
    expect(print).toMatch(/^[0-9a-f]{64}$/);
    expect(promptFingerprint('h1', '@1', prompt)).toBe(print);
    expect(promptFingerprint('h1', '@1', other)).not.toBe(print);
    expect(promptFingerprint('h2', '@1', prompt)).not.toBe(print);
    expect(promptFingerprint('h1', '@2', prompt)).not.toBe(print);
  });
});
