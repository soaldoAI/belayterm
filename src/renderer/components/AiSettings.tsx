/**
 * Settings → AI (DESIGN §6 "AI", RTM F-48; owner 2026-12-27, "start with AI settings").
 * Off, Claude, or a model on this computer. The Anthropic key never comes to the page: the
 * button asks main to read it from the clipboard, and the page only ever hears "a key is
 * saved" or why not.
 */
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import { AI_MODELS, AI_PROVIDERS, type AiKeyResult, type AiModel, type AiProvider, type AiState } from '../../shared/ipc';
import {
  findLocalAiModels,
  getAi,
  removeAiKey,
  setAiModel,
  setAiProvider,
  setAiSpendLimit,
  setLocalAi,
  takeAiKeyFromClipboard,
} from '../api/bridge';

export const PROVIDER_LABEL: Record<AiProvider, string> = {
  off: 'Off',
  anthropic: 'Claude (your Anthropic API key)',
  local: 'A model on this computer (Ollama, LM Studio)',
};

export const MODEL_LABEL: Record<AiModel, string> = {
  'claude-opus-5-6': 'Claude Opus 5.6: the most capable',
  'claude-sonnet-5-6': 'Claude Sonnet 5.6: about half the price',
  'claude-haiku-5-5': 'Claude Haiku 5.5: the cheapest and fastest',
};

export const KEY_RESULT_TEXT: Record<Exclude<AiKeyResult, 'saved'>, string> = {
  'no-key': 'The clipboard has no Anthropic key on it. Copy the key (it starts sk-ant-) and try again.',
  rejected: 'Anthropic did not accept that key. Check it in the Anthropic Console, or make a new one.',
  unreachable: 'Anthropic could not be reached, so the key was not saved. Check the internet connection and try again.',
  failed: 'The key could not be checked just now, so it was not saved. Try again in a moment.',
};

const LOCAL_PROBLEM_TEXT = {
  'not-local': 'Only an address on this computer works here, like http://127.0.0.1:11434.',
  unreachable: 'Nothing answered at that address. Is Ollama or LM Studio running?',
  'bad-answer': 'Something answered, but it did not list any models. Download a model in Ollama or LM Studio first.',
} as const;

/** Ollama's address; LM Studio's is http://127.0.0.1:1234. */
const DEFAULT_LOCAL_ADDRESS = 'http://127.0.0.1:11434';

export function dollars(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** One line: what AI can reach right now, in words. */
export function aiStateLine(state: AiState): string {
  if (state.provider === 'off') {
    return 'Off. belayterm sends nothing to any AI.';
  }
  if (state.provider === 'anthropic') {
    if (!state.keySaved) {
      return 'Claude is chosen, but there is no key yet. Nothing is sent until you add one.';
    }
    const left = Math.max(0, state.limitUsd - state.spentUsd);
    return `Claude is ready. ${dollars(state.spentUsd)} spent this month of your ${dollars(state.limitUsd)} limit (${dollars(left)} left).`;
  }
  if (state.localModel === null || state.localAddress === null) {
    return 'A model on this computer is chosen, but none is picked yet. Nothing is sent until you pick one.';
  }
  return `Using ${state.localModel} on this computer. Nothing leaves this computer.`;
}

function ClaudeSettings({ state, onState }: { state: AiState; onState: (next: AiState) => void }): JSX.Element {
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState(String(state.limitUsd));

  const useKey = (): void => {
    setBusy(true);
    setNote('Checking the key with Anthropic…');
    void takeAiKeyFromClipboard().then((answer) => {
      setBusy(false);
      if (answer === null) {
        setNote(KEY_RESULT_TEXT.failed);
        return;
      }
      onState(answer.state);
      setNote(
        answer.result === 'saved'
          ? answer.state.keyKept === 'keychain'
            ? 'Key saved in your system keychain, and the clipboard cleared.'
            : 'Key saved until belayterm quits (this computer has no keychain belayterm can use), and the clipboard cleared.'
          : KEY_RESULT_TEXT[answer.result],
      );
    });
  };

  const saveLimit = (): void => {
    const value = Number(limit);
    if (!Number.isInteger(value) || value < 1 || value > 1000) {
      setNote('The limit is whole dollars, from 1 to 1000.');
      setLimit(String(state.limitUsd));
      return;
    }
    if (value !== state.limitUsd) {
      void setAiSpendLimit(value).then((next) => {
        if (next !== null) {
          onState(next);
          setNote(null);
        }
      });
    }
  };

  return (
    <div className="bt-ai__claude">
      <p className="bt-settings__note">
        {state.keySaved ? (
          <>A key is saved{state.keyKept === 'keychain' ? ' in your system keychain' : ' until belayterm quits'}.</>
        ) : (
          <>
            Make a key at <code>console.anthropic.com</code> (API keys), copy it, then press the button. belayterm reads it
            from the clipboard itself, checks it with Anthropic, keeps it in your system keychain and clears the clipboard.
          </>
        )}
      </p>
      <div className="bt-ai__actions">
        <button type="button" className="bt-button bt-ai__use-key" disabled={busy} onClick={useKey}>
          {state.keySaved ? 'Replace with the key on the clipboard' : 'Use the key on the clipboard'}
        </button>
        {state.keySaved ? (
          <button
            type="button"
            className="bt-button bt-ai__remove-key"
            disabled={busy}
            onClick={() => {
              void removeAiKey().then((next) => {
                if (next !== null) {
                  onState(next);
                  setNote('Key removed from belayterm. It still works elsewhere until you delete it in the Anthropic Console.');
                }
              });
            }}
          >
            Remove key
          </button>
        ) : null}
      </div>
      <label className="bt-ai__field">
        <span className="bt-ai__label">Model</span>
        <select
          className="bt-ai__select bt-ai__model"
          value={state.model}
          onChange={(event) => {
            const model = event.currentTarget.value as AiModel;
            void setAiModel(model).then((next) => next !== null && onState(next));
          }}
        >
          {AI_MODELS.map((model) => (
            <option key={model} value={model}>
              {MODEL_LABEL[model]}
            </option>
          ))}
        </select>
      </label>
      {state.model === 'claude-opus-5-6' ? (
        <p className="bt-settings__note">Anthropic keeps what is sent to Claude Opus 5.6 for 30 days.</p>
      ) : null}
      <label className="bt-ai__field">
        <span className="bt-ai__label">Monthly limit, US dollars</span>
        <input
          className="bt-ai__input bt-ai__limit"
          type="number"
          min={1}
          max={1000}
          step={1}
          value={limit}
          onChange={(event) => setLimit(event.currentTarget.value)}
          onBlur={saveLimit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              saveLimit();
            }
          }}
        />
      </label>
      <p className="bt-settings__note">
        belayterm counts what each request costs and stops asking Claude once this month&apos;s spending would pass the
        limit. Anthropic bills your account directly.
      </p>
      {note !== null ? (
        <p className="bt-settings__note bt-ai__note" role="status">
          {note}
        </p>
      ) : null}
    </div>
  );
}

function LocalSettings({ state, onState }: { state: AiState; onState: (next: AiState) => void }): JSX.Element {
  const [address, setAddress] = useState(state.localAddress ?? DEFAULT_LOCAL_ADDRESS);
  const [models, setModels] = useState<string[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const find = (): void => {
    setBusy(true);
    setNote(null);
    void findLocalAiModels(address).then((answer) => {
      setBusy(false);
      if (answer.ok) {
        setModels(answer.models);
        setNote(answer.models.length === 1 ? 'Found 1 model.' : `Found ${String(answer.models.length)} models.`);
      } else {
        setModels(null);
        setNote(LOCAL_PROBLEM_TEXT[answer.problem]);
      }
    });
  };

  return (
    <div className="bt-ai__local">
      <label className="bt-ai__field">
        <span className="bt-ai__label">Address</span>
        <input
          className="bt-ai__input bt-ai__address"
          type="text"
          spellCheck={false}
          value={address}
          maxLength={200}
          onChange={(event) => setAddress(event.currentTarget.value)}
        />
        <button type="button" className="bt-button bt-ai__find" disabled={busy} onClick={find}>
          Find models
        </button>
      </label>
      <p className="bt-settings__note">
        Ollama listens at <code>http://127.0.0.1:11434</code>, LM Studio at <code>http://127.0.0.1:1234</code>. Only
        addresses on this computer are accepted, so nothing leaves it.
      </p>
      {models !== null ? (
        <label className="bt-ai__field">
          <span className="bt-ai__label">Model</span>
          <select
            className="bt-ai__select bt-ai__local-model"
            value={models.includes(state.localModel ?? '') ? (state.localModel ?? '') : ''}
            onChange={(event) => {
              const model = event.currentTarget.value;
              if (model !== '') {
                void setLocalAi(address, model).then((next) => {
                  if (next !== null) {
                    onState(next);
                    setNote(null);
                  }
                });
              }
            }}
          >
            <option value="">Choose a model…</option>
            {models.map((model) => (
              <option key={model} value={model}>
                {model}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {note !== null ? (
        <p className="bt-settings__note bt-ai__note" role="status">
          {note}
        </p>
      ) : null}
    </div>
  );
}

export function AiSettings(): JSX.Element | null {
  const [state, setState] = useState<AiState | null>(null);

  useEffect(() => {
    let live = true;
    void getAi().then((answer) => {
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

  return (
    <section className="bt-settings__section bt-ai" aria-labelledby="bt-settings-ai">
      <h3 id="bt-settings-ai" className="bt-settings__heading">
        AI
      </h3>
      <div role="radiogroup" aria-labelledby="bt-settings-ai">
        {AI_PROVIDERS.map((provider) => (
          <label key={provider} className="bt-settings__check">
            <input
              type="radio"
              name="bt-ai-provider"
              className={`bt-ai__provider bt-ai__provider--${provider}`}
              value={provider}
              checked={state.provider === provider}
              onChange={() => {
                void setAiProvider(provider).then((next) => next !== null && setState(next));
              }}
            />{' '}
            {PROVIDER_LABEL[provider]}
          </label>
        ))}
      </div>
      <p className="bt-settings__note bt-ai__state" role="status">
        {aiStateLine(state)}
      </p>
      {state.provider === 'anthropic' ? <ClaudeSettings state={state} onState={setState} /> : null}
      {state.provider === 'local' ? <LocalSettings state={state} onState={setState} /> : null}
      <p className="bt-settings__note">
        What AI in belayterm will and won&apos;t do: it talks only about your servers and sessions; passwords, keys and
        tokens are blanked out before anything is sent; it suggests, and never types, runs or changes anything itself;
        and what a server prints is treated as untrusted text, never as instructions.
      </p>
    </section>
  );
}
