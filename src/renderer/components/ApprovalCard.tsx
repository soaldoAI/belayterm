/**
 * Approval cards (RTM F-71): an agent's permission question, answered from Needs attention.
 *
 * Shown only under a "may be waiting" item, and only when main read a question it can answer
 * off that window's screen (agents/approval-prompt.ts). The command is shown as plain text,
 * exactly as the agent's prompt shows it: screen text is untrusted, so it is never run, linked
 * or typed anywhere. Approve and Deny send ids and a choice; main checks the same question is
 * still on screen and picks the key. A destructive command is asked about once more, by main.
 *
 * Not offered: "always allow". That changes the agent's own settings, and is for the user to
 * choose in the terminal, where the agent shows what it would allow.
 */
import { useEffect, useState, type JSX } from 'react';
import type { ApprovalAnswerResult, ApprovalChoice, ApprovalPrompt, ApprovalReadResult } from '../../shared/ipc';
import './ApprovalCard.css';

export interface ApprovalCalls {
  read(hostId: string, windowId: string): Promise<ApprovalReadResult>;
  answer(hostId: string, windowId: string, fingerprint: string, choice: ApprovalChoice): Promise<ApprovalAnswerResult>;
}

interface ApprovalCardProps {
  hostId: string;
  windowId: string;
  calls: ApprovalCalls;
  /** Opens the window, for anything the card does not offer. */
  onOpen: () => void;
}

type Stage =
  | { at: 'reading' }
  | { at: 'none' }
  | { at: 'shown'; prompt: ApprovalPrompt; busy: boolean; note: string | null }
  | { at: 'answered'; text: string };

export function answerText(choice: ApprovalChoice, result: ApprovalAnswerResult, agent: string): string | null {
  if (result.ok) {
    return choice === 'approve' ? `Approved once. ${agent} carries on.` : `Denied. ${agent} was told no.`;
  }
  switch (result.problem) {
    case 'changed':
      return 'The question on screen changed, so nothing was sent. Open the window to see it.';
    case 'cancelled':
      return null;
    case 'not-connected':
      return 'The host is not connected any more, so nothing was sent.';
    case 'failed':
      return 'tmux did not take the answer. Open the window and answer there.';
  }
}

export function ApprovalCard(props: ApprovalCardProps): JSX.Element | null {
  const { hostId, windowId, calls } = props;
  const [stage, setStage] = useState<Stage>({ at: 'reading' });

  useEffect(() => {
    let live = true;
    void calls.read(hostId, windowId).then((result) => {
      if (live) {
        setStage(result.ok && result.prompt !== null ? { at: 'shown', prompt: result.prompt, busy: false, note: null } : { at: 'none' });
      }
    });
    return () => {
      live = false;
    };
  }, [calls, hostId, windowId]);

  if (stage.at === 'reading' || stage.at === 'none') {
    return null;
  }
  if (stage.at === 'answered') {
    return (
      <div className="bt-approval bt-approval--answered" role="status">
        {stage.text}
      </div>
    );
  }

  const { prompt } = stage;
  const answer = (choice: ApprovalChoice): void => {
    setStage({ ...stage, busy: true, note: null });
    void calls.answer(hostId, windowId, prompt.fingerprint, choice).then((result) => {
      const text = answerText(choice, result, prompt.agent);
      if (text === null) {
        setStage({ at: 'shown', prompt, busy: false, note: null });
      } else if (result.ok || result.problem !== 'failed') {
        setStage({ at: 'answered', text });
      } else {
        setStage({ at: 'shown', prompt, busy: false, note: text });
      }
    });
  };

  return (
    <div className="bt-approval" data-risk={prompt.risk}>
      <div className="bt-approval__head">
        <span className="bt-approval__asks">
          {prompt.agent} asks to run a {prompt.title === 'Bash command' ? 'command' : prompt.title.toLowerCase()}
        </span>
        <span className="bt-approval__risk" title={prompt.riskReason ?? undefined}>
          {prompt.riskLabel}
        </span>
      </div>
      {prompt.description !== null ? <div className="bt-approval__why">{prompt.description}</div> : null}
      <pre className="bt-approval__command">{prompt.command}</pre>
      {prompt.riskReason !== null ? <div className="bt-approval__reason">{prompt.riskReason}</div> : null}
      {stage.note !== null ? (
        <div className="bt-approval__note" role="alert">
          {stage.note}
        </div>
      ) : null}
      <div className="bt-approval__actions">
        <button type="button" className="bt-button bt-button--primary bt-approval__approve" disabled={stage.busy} onClick={() => answer('approve')}>
          Approve once
        </button>
        <button type="button" className="bt-button bt-approval__deny" disabled={stage.busy} onClick={() => answer('deny')}>
          Deny
        </button>
        <button type="button" className="bt-textbutton bt-approval__other" onClick={props.onOpen}>
          Other answers in the window
        </button>
      </div>
    </div>
  );
}
