/**
 * "While you were away" (RTM F-48; owner 2026-12-23). Opens on the session header's button.
 * Shows exactly what would be sent (main prepared it, secrets blanked and names replaced),
 * sends it only on Send, and shows the answer as plain text — never HTML (RTM F-48i) — with
 * any risky command listed under a warning (F-48f).
 */
import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { AwayAnswer, AwayPrepare } from '../../shared/ipc';
import { dropAway, prepareAway, sendAway } from '../api/bridge';
import { Dialog } from './Dialog';
import './AwayDialog.css';

type Phase =
  | { step: 'reading' }
  | { step: 'preview'; prepared: Extract<AwayPrepare, { ok: true }> }
  | { step: 'sending'; prepared: Extract<AwayPrepare, { ok: true }> }
  | { step: 'answer'; answer: Extract<AwayAnswer, { ok: true }> }
  | { step: 'problem'; text: string };

export const PREPARE_PROBLEM_TEXT: Record<Extract<AwayPrepare, { ok: false }>['problem'], string> = {
  off: 'AI is off. Choose Claude or a model on this computer in Settings → AI, then try again.',
  'no-key': 'Claude is chosen, but there is no key yet. Add one in Settings → AI.',
  'no-local-model': 'No model on this computer is picked yet. Pick one in Settings → AI.',
  'over-limit': "This would pass this month's spending limit. Raise it in Settings → AI, or wait for next month.",
  'not-connected': 'The host is not connected, so its session cannot be read.',
  'no-session': 'That session is no longer on the server.',
  'nothing-to-read': 'Every window in this session is blank, so there is nothing to summarise.',
  failed: 'The session could not be read just now. Try again in a moment.',
};

export const ANSWER_PROBLEM_TEXT: Record<Extract<AwayAnswer, { ok: false }>['problem'], string> = {
  expired: 'That preview has expired. Open While you were away again.',
  off: 'AI was switched off. Nothing was sent.',
  'no-key': 'There is no Anthropic key. Nothing was sent.',
  'no-local-model': 'No model on this computer is picked. Nothing was sent.',
  'over-limit': "This would pass this month's spending limit, so nothing was sent.",
  'too-long': 'The session is too long to send in one go. Nothing was sent.',
  rejected: 'Anthropic did not accept the key. Check it in Settings → AI.',
  unreachable: 'The AI could not be reached. Check the connection, or that the model on this computer is running.',
  refused: 'The AI declined to answer this one.',
  failed: 'The AI did not give a usable answer. Try again.',
};

const MODEL_NAME: Record<string, string> = {
  'claude-opus-5-6': 'Claude Opus 5.6',
  'claude-sonnet-5-6': 'Claude Sonnet 5.6',
  'claude-haiku-5-5': 'Claude Haiku 5.5',
};

export function whoText(prepared: Extract<AwayPrepare, { ok: true }>): string {
  if (prepared.provider === 'local') {
    return `This goes to ${prepared.model} on this computer. Nothing leaves this computer.`;
  }
  const cost = prepared.maxUsd === null ? '' : ` It costs at most $${prepared.maxUsd < 0.01 ? '0.01' : prepared.maxUsd.toFixed(2)}.`;
  return `This goes to Anthropic (${MODEL_NAME[prepared.model] ?? prepared.model}), and nowhere else.${cost}`;
}

interface AwayDialogProps {
  hostId: string;
  sessionId: string;
  sessionName: string;
  onClose: () => void;
}

export function AwayDialog({ hostId, sessionId, sessionName, onClose }: AwayDialogProps): JSX.Element {
  const [phase, setPhase] = useState<Phase>({ step: 'reading' });
  const previewId = useRef<string | null>(null);

  useEffect(() => {
    let live = true;
    void prepareAway(hostId, sessionId).then((prepared) => {
      if (!live) {
        if (prepared.ok) dropAway(prepared.previewId);
        return;
      }
      if (prepared.ok) {
        previewId.current = prepared.previewId;
        setPhase({ step: 'preview', prepared });
      } else {
        setPhase({ step: 'problem', text: PREPARE_PROBLEM_TEXT[prepared.problem] });
      }
    });
    return () => {
      live = false;
    };
  }, [hostId, sessionId]);

  const close = (): void => {
    // A preview never sent is forgotten in main at once, not left to expire.
    if (previewId.current !== null) {
      dropAway(previewId.current);
      previewId.current = null;
    }
    onClose();
  };

  const send = (prepared: Extract<AwayPrepare, { ok: true }>): void => {
    previewId.current = null;
    setPhase({ step: 'sending', prepared });
    void sendAway(prepared.previewId).then((answer) => {
      setPhase(answer.ok ? { step: 'answer', answer } : { step: 'problem', text: ANSWER_PROBLEM_TEXT[answer.problem] });
    });
  };

  const footer =
    phase.step === 'preview' ? (
      <>
        <button type="button" className="bt-button" onClick={close}>
          Cancel
        </button>
        <button type="button" className="bt-button bt-button--primary bt-away__send" onClick={() => send(phase.prepared)} autoFocus>
          Send
        </button>
      </>
    ) : (
      <button type="button" className="bt-button bt-button--primary" onClick={close} autoFocus={phase.step !== 'sending'}>
        {phase.step === 'sending' ? 'Cancel' : 'Done'}
      </button>
    );

  return (
    <Dialog title={`While you were away: ${sessionName}`} onDismiss={close} footer={footer} wide>
      <div className="bt-away" data-step={phase.step}>
        {phase.step === 'reading' ? <p className="bt-settings__note">Reading the session…</p> : null}
        {phase.step === 'preview' ? (
          <>
            <p className="bt-away__who">{whoText(phase.prepared)}</p>
            <p className="bt-settings__note">
              Below is exactly what will be sent: the last lines of {String(phase.prepared.windows)} window
              {phase.prepared.windows === 1 ? '' : 's'}, with passwords, keys and tokens blanked out and server names,
              addresses and user names replaced. Nothing is sent until you press Send.
            </p>
            <pre className="bt-away__preview" tabIndex={0}>
              {phase.prepared.preview}
            </pre>
          </>
        ) : null}
        {phase.step === 'sending' ? <p className="bt-settings__note">{`Asking ${phase.prepared.provider === 'local' ? phase.prepared.model : 'Claude'}…`}</p> : null}
        {phase.step === 'answer' ? (
          <>
            {phase.answer.risky.length > 0 ? (
              <div className="bt-away__risky" role="alert">
                <strong>Careful: the summary suggests commands that could do damage.</strong> Read them before you run
                anything:
                <ul>
                  {phase.answer.risky.map((note, index) => (
                    <li key={index}>
                      <code>{note.line}</code> — {note.why}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {/* Text, never HTML: a planted answer cannot run script or hide a link. */}
            <div className="bt-away__summary">{phase.answer.summary}</div>
            <p className="bt-settings__note bt-away__from">
              From {MODEL_NAME[phase.answer.model] ?? phase.answer.model}. AI can be wrong: check before acting on it.
            </p>
          </>
        ) : null}
        {phase.step === 'problem' ? (
          <p className="bt-away__problem" role="status">
            {phase.text}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
