/**
 * Needs attention (owner 2026-12-27): one list of the windows, across every connected host,
 * that may be waiting for the user, have failed, or have just stopped or finished, each one click from
 * being open. Works with no AI at all; where AI is set up, each item can also be summarised
 * through While you were away, with its preview before anything is sent.
 *
 * The statuses are hints (DESIGN §5, "AI agent awareness"): "may be waiting" says so in words,
 * and nothing here flashes or pulses.
 */
import type { JSX } from 'react';
import { ago, type AttentionItem } from '../attention';
import { Dialog } from './Dialog';
import { ApprovalCard, type ApprovalCalls } from './ApprovalCard';
import './AttentionPanel.css';

const GLYPH = { awaiting: '◆', failed: '✕', stopped: '■', done: '✓' } as const;

interface AttentionPanelProps {
  items: readonly AttentionItem[];
  /** Windows running now, across connected hosts, for the empty panel. */
  running: number;
  connectedHosts: number;
  now: number;
  onOpen: (item: AttentionItem) => void;
  onDismiss: (item: AttentionItem) => void;
  /** Present only when AI is set up in Settings → AI. */
  onSummarise?: ((item: AttentionItem) => void) | undefined;
  onShowSettings: () => void;
  onClose: () => void;
  /** Approval cards (RTM F-71): read and answer an agent's permission question. */
  approvals?: ApprovalCalls | undefined;
}

export function placeText(item: AttentionItem): string {
  return item.windowNumber === null ? item.session.name : `${item.session.name} · window ${String(item.windowNumber)}`;
}

export function emptyText(running: number, connectedHosts: number): string {
  if (connectedHosts === 0) {
    return 'No host is connected. Connect one and its sessions show up here when they need you.';
  }
  const busy = running === 0 ? '' : ` ${String(running)} window${running === 1 ? ' is' : 's are'} running.`;
  return `Nothing needs you right now.${busy}`;
}

export function AttentionPanel(props: AttentionPanelProps): JSX.Element {
  const { items, now } = props;
  return (
    <Dialog
      title="Needs attention"
      onDismiss={props.onClose}
      wide
      footer={
        <button type="button" className="bt-button bt-button--primary" onClick={props.onClose}>
          Done
        </button>
      }
    >
      <div className="bt-attention">
        {items.length === 0 ? (
          <p className="bt-attention__empty">{emptyText(props.running, props.connectedHosts)}</p>
        ) : (
          <ul className="bt-attention__list">
            {items.map((item) => (
              <li key={`${item.key} ${item.kind}`} className="bt-attention__item" data-kind={item.kind}>
                <span className="bt-attention__glyph" aria-hidden="true">
                  {GLYPH[item.kind]}
                </span>
                <div className="bt-attention__what">
                  <div className="bt-attention__place">
                    <strong>{placeText(item)}</strong> <span className="bt-attention__host">on {item.host.alias}</span>
                  </div>
                  <div className="bt-attention__kind">
                    {item.label}
                    {item.kind === 'done' ? `, ${ago(item.since, now)}${ago(item.since, now) === 'just now' ? '' : ' ago'}` : ` · ${ago(item.since, now)}`}
                  </div>
                </div>
                <div className="bt-attention__actions">
                  <button type="button" className="bt-button bt-button--primary bt-attention__open" onClick={() => props.onOpen(item)}>
                    Open
                  </button>
                  {props.onSummarise !== undefined ? (
                    <button type="button" className="bt-button bt-attention__summarise" onClick={() => props.onSummarise?.(item)}>
                      Summarise
                    </button>
                  ) : null}
                  <button type="button" className="bt-button bt-attention__dismiss" onClick={() => props.onDismiss(item)}>
                    Dismiss
                  </button>
                </div>
                {item.kind === 'awaiting' && props.approvals !== undefined ? (
                  <ApprovalCard hostId={item.host.id} windowId={item.windowId} calls={props.approvals} onOpen={() => props.onOpen(item)} />
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <p className="bt-settings__note bt-attention__note">
          belayterm reads this from what each window shows, every 15 to 20 seconds, on this computer only.
          &ldquo;May be waiting&rdquo; is a guess; Claude Code says itself what it is waiting for.
          {props.onSummarise === undefined ? ' To get a short AI summary of a session, set up AI in Settings → AI.' : ''}{' '}
          <button type="button" className="bt-textbutton bt-attention__settings" onClick={props.onShowSettings}>
            Notification settings
          </button>
        </p>
      </div>
    </Dialog>
  );
}
