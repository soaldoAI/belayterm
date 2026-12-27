/**
 * Settings → Advanced → Agent bridge (DESIGN §6, RTM F-48h). One Connect button per agent
 * (owner 2026-12-27: "one click ... the system does everything for them"): main switches the
 * bridge on and adds belayterm to the agent itself. Copy stays, for an agent installed somewhere
 * belayterm cannot find, or any other MCP tool. The token never comes to the page.
 */
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import type { BridgeAgent, BridgeConnectResult, BridgeCopy, BridgeState } from '../../shared/ipc';
import { connectAgentBridge, copyAgentBridge, getAgentBridge, renewAgentBridgeToken, setAgentBridge } from '../api/bridge';

/**
 * One entry per agent (owner 2026-12-27: "well organised and easy to set up"): what Copy puts on
 * the clipboard, where to paste it, and how to ask for a summary once it is added. The steps
 * follow each agent's own documentation as of 2026-12-27.
 */
export const AGENTS: readonly { id: BridgeCopy; name: string; copyLabel: string; paste: string; ask: string; file?: string }[] = [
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
    file: '~/.codex/config.toml',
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
    file: '~/.cursor/mcp.json',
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

const connectable = (id: BridgeCopy): id is BridgeAgent => id !== 'config';

/** What Connect's outcome means, in words, for `name`. */
export function connectText(result: BridgeConnectResult | null, agent: (typeof AGENTS)[number]): string {
  if (result === null) {
    return 'Could not connect. Copy the setup instead.';
  }
  if (result.ok) {
    return `Connected. If ${agent.name} is open, start it again so it sees belayterm. Then: ${agent.ask}`;
  }
  switch (result.problem) {
    case 'not-found':
      return `belayterm could not find ${agent.name} on this computer. If it is installed, copy the setup and add it yourself.`;
    case 'cannot-edit':
      return `${agent.file ?? 'Its settings file'} already has a belayterm entry in a form belayterm will not rewrite. Copy the setup and edit the file yourself.`;
    case 'failed':
      return `${agent.name} did not accept the setup. Copy it and add it yourself.`;
  }
}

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
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState<BridgeConnectResult | null | undefined>(undefined);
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
  const connect = (which: BridgeAgent): void => {
    setBusy(true);
    setNote(null);
    void connectAgentBridge(which).then(async (result) => {
      setBusy(false);
      setConnected(result);
      setState((await getAgentBridge()) ?? state);
    });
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
      <div className="bt-agent-bridge__setup">
        <label className="bt-agent-bridge__pick">
          Your agent{' '}
          <select
            className="bt-ai__select bt-agent-bridge__agent"
            value={agentId}
            onChange={(event) => {
              setAgentId(event.currentTarget.value as BridgeCopy);
              setNote(null);
              setConnected(undefined);
            }}
          >
            {AGENTS.map((each) => (
              <option key={each.id} value={each.id}>
                {each.name}
              </option>
            ))}
          </select>
        </label>{' '}
        {connectable(agent.id) ? (
          <button
            type="button"
            className="bt-button bt-button--primary bt-agent-bridge__connect"
            disabled={busy}
            onClick={() => connect(agent.id as BridgeAgent)}
          >
            {busy ? 'Connecting…' : `Connect ${agent.name}`}
          </button>
        ) : (
          <button type="button" className="bt-button bt-agent-bridge__copy" onClick={() => copy(agent.id)}>
            {agent.copyLabel}
          </button>
        )}
        {connected !== undefined ? (
          <p className={`bt-settings__note bt-agent-bridge__result${connected?.ok === true ? '' : ' bt-agent-bridge__result--problem'}`} role="status">
            {connectText(connected, agent)}
          </p>
        ) : null}
        {connectable(agent.id) ? (
          <p className="bt-settings__note">
            Connect switches this on and adds belayterm to {agent.name} for you, for every folder. Press it again
            after a new token.{' '}
            <button type="button" className="bt-textbutton bt-agent-bridge__copy" onClick={() => copy(agent.id)}>
              Copy the setup instead
            </button>
          </p>
        ) : (
          <p className="bt-settings__note bt-agent-bridge__ask">{agent.ask}</p>
        )}
        {state.enabled ? (
          <>
            <p className="bt-settings__note">
              The first time it reads, belayterm asks you to allow it. What the agent sends to its AI is up to that
              agent and its plan, not belayterm; secrets are blanked out before it sees anything.
            </p>
            <div className="bt-agent-bridge__actions">
              <button
                type="button"
                className="bt-button bt-agent-bridge__new-token"
                title="Agents holding the old token are cut off. Connect them again."
                onClick={() => {
                  void renewAgentBridgeToken().then((answer) => {
                    setState(answer ?? state);
                    setConnected(undefined);
                    setNote('New token made. Agents with the old one are cut off: press Connect again for each.');
                  });
                }}
              >
                New token
              </button>
            </div>
          </>
        ) : null}
      </div>
      {state.enabled ? (
        <p className="bt-settings__note">
          {state.tokenKept === 'keychain'
            ? 'The token is kept in your system keychain, so the setup keeps working after a restart.'
            : 'This computer has no keychain belayterm can use, so the token lasts until belayterm quits. Press Connect again after a restart.'}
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
