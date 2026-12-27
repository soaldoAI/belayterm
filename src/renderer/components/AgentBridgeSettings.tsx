/**
 * Settings → Agent bridge (DESIGN §6, RTM F-48h). The switch, what state it is in, and Copy
 * buttons. The token never comes to the page: Copy asks main to put the command, token and
 * all, on the clipboard.
 */
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import type { BridgeCopy, BridgeState } from '../../shared/ipc';
import { copyAgentBridge, getAgentBridge, renewAgentBridgeToken, setAgentBridge } from '../api/bridge';

/**
 * One entry per agent (owner 2026-12-27: "well organised and easy to set up"): what Copy puts on
 * the clipboard, where to paste it, and how to ask for a summary once it is added. The steps
 * follow each agent's own documentation as of 2026-12-27.
 */
export const AGENTS: readonly { id: BridgeCopy; name: string; copyLabel: string; paste: string; ask: string }[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    copyLabel: 'Copy the Claude Code command',
    paste: 'Paste it into a terminal on this computer and press Enter. Once is enough.',
    ask: 'In Claude Code, type /mcp__belayterm__while_away, or just ask "what happened in my belayterm sessions while I was away?". It runs on your Claude plan.',
  },
  {
    id: 'codex',
    name: 'Codex (OpenAI)',
    copyLabel: 'Copy the Codex settings',
    paste: 'Open the file .codex/config.toml in your home folder (make it if it is not there), paste at the end and save. Codex in the terminal, the IDE extension and the ChatGPT app all read it.',
    ask: 'In Codex, ask "use belayterm: what happened in my sessions while I was away?". It runs on your ChatGPT plan.',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI (Google)',
    copyLabel: 'Copy the Gemini CLI command',
    paste: 'Paste it into a terminal on this computer and press Enter. Once is enough.',
    ask: 'In Gemini CLI, type /while_away, or ask "what happened in my belayterm sessions while I was away?".',
  },
  {
    id: 'grok',
    name: 'Grok Build (xAI)',
    copyLabel: 'Copy the Grok Build command',
    paste: 'Paste it into a terminal on this computer and press Enter. Once is enough.',
    ask: 'In Grok Build, ask "use belayterm: what happened in my sessions while I was away?".',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    copyLabel: 'Copy the Cursor settings',
    paste: 'Open the file .cursor/mcp.json in your home folder (make it if it is not there) and paste it in. If the file already lists servers, add the belayterm entry inside its "mcpServers".',
    ask: 'In Cursor\'s chat, ask "use belayterm: what happened in my sessions while I was away?".',
  },
  {
    id: 'config',
    name: 'Another MCP tool',
    copyLabel: 'Copy MCP config',
    paste: 'Paste it into your tool\'s MCP settings. It is the common "mcpServers" form: an HTTP server at 127.0.0.1 with an Authorization header.',
    ask: 'If your tool lists MCP prompts, pick while_away. Otherwise ask "use belayterm: what happened in my sessions while I was away?".',
  },
];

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
  const [agentId, setAgentId] = useState<BridgeCopy>('claude-code');
  const agent = AGENTS.find((each) => each.id === agentId) ?? AGENTS[0]!;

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
    void copyAgentBridge(which).then((ok) => setNote(ok ? `Copied. ${agent.paste}` : 'Could not copy.'));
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
        Let my own AI agents (Claude Code, Codex, Gemini, Grok, Cursor…) see my sessions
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
        <div className="bt-agent-bridge__setup">
          <label className="bt-agent-bridge__pick">
            Your agent{' '}
            <select
              className="bt-ai__select bt-agent-bridge__agent"
              value={agentId}
              onChange={(event) => {
                setAgentId(event.currentTarget.value as BridgeCopy);
                setNote(null);
              }}
            >
              {AGENTS.map((each) => (
                <option key={each.id} value={each.id}>
                  {each.name}
                </option>
              ))}
            </select>
          </label>
          <ol className="bt-agent-bridge__steps">
            <li>
              <button type="button" className="bt-button bt-agent-bridge__copy" onClick={() => copy(agent.id)}>
                {agent.copyLabel}
              </button>
            </li>
            <li className="bt-agent-bridge__paste">{agent.paste}</li>
            <li className="bt-agent-bridge__ask">{agent.ask}</li>
          </ol>
          <p className="bt-settings__note">
            The first time it reads, belayterm asks you to allow it. What the agent sends to its AI is up to that
            agent and its plan, not belayterm; secrets are blanked out before it sees anything.
          </p>
          <div className="bt-agent-bridge__actions">
            <button
              type="button"
              className="bt-button bt-agent-bridge__new-token"
              title="Agents holding the old token are cut off. Copy the setup again for each of them."
              onClick={() => {
                void renewAgentBridgeToken().then((answer) => {
                  setState(answer ?? state);
                  setNote('New token made. Agents with the old one are cut off: copy the setup again for them.');
                });
              }}
            >
              New token
            </button>
          </div>
        </div>
      ) : null}
      {state.enabled ? (
        <p className="bt-settings__note">
          {state.tokenKept === 'keychain'
            ? 'The token is kept in your system keychain, so the setup keeps working after a restart.'
            : 'This computer has no keychain belayterm can use, so the token lasts until belayterm quits. Copy the setup again after a restart.'}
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
