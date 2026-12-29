/**
 * Approval cards (RTM F-71): answering an agent's permission question from Needs attention.
 *
 * The rules, each with its test (test/main/approvals.test.ts):
 *  - The screen is read in main, only when a card asks (`PROMPT_LINES` of one window), and
 *    only the question leaves: never the rest of the screen.
 *  - An answer re-reads the screen first. It presses a key only if the SAME question, by
 *    fingerprint, is still the last thing on it; otherwise nothing is sent and the card says
 *    the screen changed. This is what keeps a late click from answering a different question.
 *  - Approve presses the key of the prompt's own plain "Yes" (approve once). Deny presses
 *    Esc, which the prompt's footer offers to cancel. Never "always allow": that changes the
 *    agent's settings, and is the user's to choose in the terminal.
 *  - A command tagged destructive is asked about once more, in a native dialog main shows.
 *  - The page never chooses a key or any text. Nothing is decided without the user's click.
 */
import type { ApprovalAnswerResult, ApprovalChoice, ApprovalPrompt, ApprovalReadResult } from '../../shared/ipc.js';
import type { WindowTextOutcome } from '../tmux/sessions.js';
import { parseApprovalPrompt, promptFingerprint, PROMPT_LINES, type ParsedPrompt, type PromptKey } from './approval-prompt.js';
import { riskOf } from './command-risk.js';

export interface ApprovalSource {
  readWindow(hostId: string, windowId: string, lines: number): Promise<WindowTextOutcome>;
  sendPromptKey(hostId: string, windowId: string, key: PromptKey): Promise<boolean>;
  /** The native "approve this destructive command?" dialog. True only if the user said yes. */
  confirmDestructive(prompt: ApprovalPrompt): Promise<boolean>;
}

export interface ApprovalControl {
  read(hostId: string, windowId: string): Promise<ApprovalReadResult>;
  answer(hostId: string, windowId: string, fingerprint: string, choice: ApprovalChoice): Promise<ApprovalAnswerResult>;
}

function cardOf(hostId: string, windowId: string, parsed: ParsedPrompt): ApprovalPrompt {
  const tag = riskOf(parsed.command);
  return {
    agent: parsed.agent,
    title: parsed.title,
    description: parsed.description,
    command: parsed.command,
    risk: tag.risk,
    riskLabel: tag.label,
    riskReason: tag.reason,
    fingerprint: promptFingerprint(hostId, windowId, parsed),
  };
}

type Current = { ok: true; parsed: ParsedPrompt | null } | { ok: false; problem: 'not-connected' | 'failed' };

async function current(source: ApprovalSource, hostId: string, windowId: string): Promise<Current> {
  const read = await source.readWindow(hostId, windowId, PROMPT_LINES);
  if (!read.ok) {
    return { ok: false, problem: read.problem === 'not-connected' ? 'not-connected' : 'failed' };
  }
  return { ok: true, parsed: parseApprovalPrompt(read.lines) };
}

export function createApprovals(source: ApprovalSource): ApprovalControl {
  return {
    async read(hostId, windowId) {
      const now = await current(source, hostId, windowId);
      if (!now.ok) {
        return now;
      }
      return { ok: true, prompt: now.parsed === null ? null : cardOf(hostId, windowId, now.parsed) };
    },
    async answer(hostId, windowId, fingerprint, choice) {
      const now = await current(source, hostId, windowId);
      if (!now.ok) {
        return now;
      }
      if (now.parsed === null) {
        return { ok: false, problem: 'changed' };
      }
      const card = cardOf(hostId, windowId, now.parsed);
      if (card.fingerprint !== fingerprint) {
        return { ok: false, problem: 'changed' };
      }
      if (choice === 'approve' && card.risk === 'destructive' && !(await source.confirmDestructive(card))) {
        return { ok: false, problem: 'cancelled' };
      }
      const key = choice === 'approve' ? now.parsed.approveKey : now.parsed.denyKey;
      return (await source.sendPromptKey(hostId, windowId, key)) ? { ok: true } : { ok: false, problem: 'failed' };
    },
  };
}

/** Until main wires in the real one: reads nothing, presses nothing. */
export function noApprovals(): ApprovalControl {
  return {
    read: () => Promise.resolve({ ok: true, prompt: null }),
    answer: () => Promise.resolve({ ok: false, problem: 'changed' }),
  };
}
