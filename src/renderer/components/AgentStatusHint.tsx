/**
 * The agent states from DESIGN "The differentiator: AI agent awareness".
 *
 * Read the honesty constraint in that section before changing anything here. Most of
 * these are inferred from tmux pane metadata, and `awaiting you` can be an outright guess. So:
 *
 *  - no `aria-live`, no `role="alert"`, no toast, no badge count, no colour-filled pill;
 *  - the glyph carries the colour, the label carries the meaning, and the meaning is always
 *    spelled out in words so colour is never the only channel;
 *  - nothing here animates or pulses. A hint that demands attention is a lie about certainty.
 */

import type { JSX } from 'react';
import type { AgentStatus } from '../types';
import './AgentStatusHint.css';

interface StatusPresentation {
  /** From the design doc verbatim, so the UI and the doc stay legible against each other. */
  glyph: string;
  label: string;
  /** Mouse tooltip. The sidebar legend states the "these are hints" caveat once, in text. */
  hint: string;
}

const PRESENTATION: Record<AgentStatus, StatusPresentation> = {
  running: {
    glyph: '●',
    label: 'running',
    hint: 'Output seen in the last 30 seconds.',
  },
  'awaiting-you': {
    glyph: '◆',
    label: 'awaiting you',
    hint: 'No output for several minutes and the last line looks like a prompt. A guess, not a fact.',
  },
  stopped: {
    glyph: '■',
    label: 'stopped',
    hint: 'The agent says it has ended its turn and asks nothing.',
  },
  finished: {
    glyph: '✓',
    label: 'finished',
    hint: 'The process exited 0.',
  },
  failed: {
    glyph: '✕',
    label: 'failed',
    hint: 'The process exited non-zero.',
  },
  'idle-shell': {
    glyph: '○',
    label: 'idle shell',
    hint: 'A shell with nothing running in it.',
  },
};

export function agentStatusLabel(status: AgentStatus): string {
  return PRESENTATION[status].label;
}

interface AgentStatusHintProps {
  status: AgentStatus;
  /** Tab strips are tight; the glyph alone carries there, with the label for assistive tech. */
  compact?: boolean;
}

export function AgentStatusHint({ status, compact = false }: AgentStatusHintProps): JSX.Element {
  const { glyph, label, hint } = PRESENTATION[status];
  return (
    <span className="bt-status" data-status={status} title={hint}>
      <span className="bt-status__glyph" aria-hidden="true">
        {glyph}
      </span>
      <span className={compact ? 'bt-sr-only' : 'bt-status__label'}>{label}</span>
    </span>
  );
}
