/**
 * Settings → Agent bridge (DESIGN §6, RTM F-48h). The switch, what state it is in, and Copy
 * buttons. The token never comes to the page: Copy asks main to put the command, token and
 * all, on the clipboard.
 */
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import type { BridgeCopy, BridgeState } from '../../shared/ipc';
import { copyAgentBridge, getAgentBridge, renewAgentBridgeToken, setAgentBridge } from '../api/bridge';

const COPIED_TEXT: Record<BridgeCopy, string> = {
  'claude-code': 'Copied. Paste it into a terminal on this computer to add belayterm to Claude Code.',
  config: 'Copied. Paste it into the MCP settings of your agent or editor.',
};

export function stateLine(state: BridgeState): string {
  if (!state.enabled) {
    return 'Off. No program can reach belayterm.';
  }
  if (state.problem === 'port-in-use') {
    return `On, but not running: port ${String(state.port)} is in use by another program.`;
  }
  if (!state.running) {
    return 'On, but it could not start.';
  }
  const agents =
    state.allowedAgents === 0 ? 'No agent allowed yet.' : `${String(state.allowedAgents)} agent${state.allowedAgents === 1 ? '' : 's'} allowed until you quit.`;
  return `On, at 127.0.0.1:${String(state.port)}, for programs on this computer only. ${agents}`;
}

export function AgentBridgeSettings(): JSX.Element | null {
  const [state, setState] = useState<BridgeState | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void getAgentBridge().then((answer) => {
      if (live) {
        setState(answer);
      }
    });
    return () => {
      live = false;
    };
  }, []);

  if (state === null) {
    return null;
  }

  const copy = (which: BridgeCopy): void => {
    void copyAgentBridge(which).then((ok) => setNote(ok ? COPIED_TEXT[which] : 'Could not copy.'));
  };

  return (
    <section className="bt-settings__section bt-agent-bridge" aria-labelledby="bt-settings-bridge">
      <h3 id="bt-settings-bridge" className="bt-settings__heading">
        Agent bridge
      </h3>
      <label className="bt-settings__check">
        <input
          type="checkbox"
          className="bt-agent-bridge__switch"
          checked={state.enabled}
          onChange={(event) => {
            const on = event.currentTarget.checked;
            setNote(null);
            void setAgentBridge(on).then((answer) => setState(answer ?? state));
          }}
        />{' '}
        Let my own AI agents (Claude Code and others) see my sessions
      </label>
      <p className="bt-settings__note bt-agent-bridge__state" role="status">
        {stateLine(state)}
      </p>
      <p className="bt-settings__note">
        An agent on this computer can then list the sessions on your <strong>connected</strong> hosts and read
        the last lines of a window, with secrets blanked out. It can never type, connect, start, stop or change
        anything. belayterm asks you before each new agent reads anything. Web pages can never use it.
      </p>
      {state.enabled ? (
        <div className="bt-agent-bridge__actions">
          <button type="button" className="bt-button bt-agent-bridge__copy" onClick={() => copy('claude-code')}>
            Copy the Claude Code command
          </button>
          <button type="button" className="bt-button bt-agent-bridge__copy-config" onClick={() => copy('config')}>
            Copy MCP config
          </button>
          <button
            type="button"
            className="bt-button bt-agent-bridge__new-token"
            title="Agents holding the old token are cut off. Copy the command again for each of them."
            onClick={() => {
              void renewAgentBridgeToken().then((answer) => {
                setState(answer ?? state);
                setNote('New token made. Agents with the old one are cut off: copy the command again for them.');
              });
            }}
          >
            New token
          </button>
        </div>
      ) : null}
      {state.enabled ? (
        <p className="bt-settings__note">
          {state.tokenKept === 'keychain'
            ? 'The token is kept in your system keychain, so the command keeps working after a restart.'
            : 'This computer has no keychain belayterm can use, so the token lasts until belayterm quits. Copy the command again after a restart.'}
        </p>
      ) : null}
      {note !== null ? (
        <p className="bt-settings__note bt-agent-bridge__note" role="status">
          {note}
        </p>
      ) : null}
    </section>
  );
}
