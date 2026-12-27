/**
 * Settings → AI, and the one gate every AI request goes through (DESIGN §6 "AI"; RTM F-48;
 * owner 2026-12-27, "start with AI settings").
 *
 * Off until the user picks a provider. The gate, `ask`, is the only way a feature reaches a
 * model, so the rules agreed on 2026-12-23 hold in one place rather than in each feature:
 * nothing is sent while AI is off; secret-shaped text is blanked first (redact.ts); Claude
 * requests stop at the monthly spend limit BEFORE they are sent, by their worst case; and
 * what is spent is counted from Anthropic's own usage figures.
 *
 * The Anthropic key: main reads it from the clipboard itself (`useClipboardKey`), so it never
 * passes through the page; it is checked with one free request, sealed by the OS keychain
 * (Electron safeStorage) and written only sealed, then the clipboard is cleared if it still
 * holds it. Where the keychain cannot seal (a Linux desktop with no keyring), the key lives
 * in memory until quit and Settings says so. The keychain is touched only when a key is
 * saved or first used, never at start-up: touching it at start-up can block a fresh Mac on a
 * password prompt (0.1.13's regression in the agent bridge).
 *
 * Nothing here logs a key, a prompt or an answer.
 */
import {
  AI_MODELS,
  AI_PROVIDERS,
  type AiKeyAnswer,
  type AiKeyResult,
  type AiLocalModels,
  type AiModel,
  type AiProvider,
  type AiState,
} from '../../shared/ipc.js';
import type { Keychain } from '../agent-bridge/bridge.js';
import { loadPreference, savePreference } from '../appearance.js';
import { redact } from '../redact.js';
import type { ClaudeClient } from './anthropic.js';
import { isLocalModelName, parseLocalAddress } from './local-address.js';
import { askLocalModel, listLocalModels, type LocalFetch } from './local-model.js';
import { costUsd, worstCaseUsd } from './pricing.js';

export const DEFAULT_LIMIT_USD = 5;
export const MAX_LIMIT_USD = 1000;
/** The most text one request may carry, after redaction. Features trim to fit. */
export const MAX_REQUEST_CHARACTERS = 200_000;
export const MAX_OUTPUT_TOKENS = 16_000;

/** `sk-ant-` and the rest of an Anthropic key, nothing around it. */
const ANTHROPIC_KEY = /^sk-ant-[A-Za-z0-9_-]{20,300}$/;

export function isAnthropicKeyShaped(text: string): boolean {
  return ANTHROPIC_KEY.test(text);
}

export function isAiProvider(value: unknown): value is AiProvider {
  return typeof value === 'string' && (AI_PROVIDERS as readonly string[]).includes(value);
}

export function isAiModel(value: unknown): value is AiModel {
  return typeof value === 'string' && (AI_MODELS as readonly string[]).includes(value);
}

export function isSpendLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_LIMIT_USD;
}

/** What is kept in preferences.json under `ai`. Never the key: only the keychain's seal of it. */
export interface AiPreferences {
  provider: AiProvider;
  model: AiModel;
  sealedKey: string | null;
  localAddress: string | null;
  localModel: string | null;
  limitUsd: number;
  /** The calendar month (`2026-12`, local time) the spend below belongs to. */
  month: string | null;
  spentUsd: number;
}

export function parseAiPreferences(value: unknown): AiPreferences {
  const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const sealed = record['sealedKey'];
  const month = record['month'];
  const spent = record['spentUsd'];
  const localModel = record['localModel'];
  return {
    provider: isAiProvider(record['provider']) ? record['provider'] : 'off',
    model: isAiModel(record['model']) ? record['model'] : AI_MODELS[0],
    sealedKey: typeof sealed === 'string' && /^[A-Za-z0-9+/=]{1,8192}$/.test(sealed) ? sealed : null,
    localAddress: parseLocalAddress(record['localAddress']),
    localModel: isLocalModelName(localModel) ? localModel : null,
    limitUsd: isSpendLimit(record['limitUsd']) ? record['limitUsd'] : DEFAULT_LIMIT_USD,
    month: typeof month === 'string' && /^\d{4}-\d{2}$/.test(month) ? month : null,
    spentUsd: typeof spent === 'number' && Number.isFinite(spent) && spent >= 0 ? spent : 0,
  };
}

/** One request from a feature. `text` may hold terminal output: it is redacted here. */
export interface AiRequest {
  /** Fixed by the feature; never user or server text. */
  system: string;
  text: string;
  maxTokens: number;
}

export type AiProblem =
  | 'off'
  | 'no-key'
  | 'no-local-model'
  | 'over-limit'
  | 'too-long'
  | 'rejected'
  | 'unreachable'
  | 'refused'
  | 'failed';

export type AiQuote =
  | { ok: true; provider: 'anthropic' | 'local'; model: string; maxUsd: number | null }
  | { ok: false; problem: 'off' | 'no-key' | 'no-local-model' | 'over-limit' };

export type AiAnswer = { ok: true; text: string; provider: 'anthropic' | 'local'; model: string } | { ok: false; problem: AiProblem };

export interface AiServiceOptions {
  userDataDir: string;
  keychain: Keychain;
  claude: ClaudeClient;
  localFetch: LocalFetch;
  /** The clipboard's text, read in main. */
  readClipboard(): string | Promise<string>;
  /** Empties the clipboard. */
  clearClipboard(): void;
  now?: () => Date;
}

function monthOf(date: Date): string {
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export class AiService {
  /** The key, once unsealed or saved. Null until then, whatever the file holds. */
  private key: string | null = null;
  private kept: AiState['keyKept'] | null = null;
  /** Worst-case cost of requests sent and not yet answered, so two at once cannot pass the limit together. */
  private reserved = 0;
  private readonly now: () => Date;

  constructor(private readonly options: AiServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  private load(): AiPreferences {
    return parseAiPreferences(loadPreference(this.options.userDataDir, 'ai'));
  }

  private save(preferences: AiPreferences): void {
    savePreference(this.options.userDataDir, 'ai', preferences);
  }

  /** This month's spend; a new month starts at nothing. */
  private spent(preferences: AiPreferences): number {
    return preferences.month === monthOf(this.now()) ? preferences.spentUsd : 0;
  }

  private keychainUsable(): boolean {
    try {
      return this.options.keychain.available();
    } catch {
      return false;
    }
  }

  /** The key: in memory, or unsealed from the file the first time it is needed. */
  private currentKey(): string | null {
    if (this.key !== null) {
      return this.key;
    }
    const sealed = this.load().sealedKey;
    if (sealed === null || !this.keychainUsable()) {
      return null;
    }
    let opened: string | null = null;
    try {
      opened = this.options.keychain.open(sealed);
    } catch {
      opened = null;
    }
    if (opened !== null && isAnthropicKeyShaped(opened)) {
      this.key = opened;
      this.kept = 'keychain';
    }
    return this.key;
  }

  state(): AiState {
    const saved = this.load();
    return {
      provider: saved.provider,
      keySaved: this.key !== null || saved.sealedKey !== null,
      keyKept: this.kept ?? (saved.sealedKey !== null ? 'keychain' : 'until-quit'),
      model: saved.model,
      localAddress: saved.localAddress,
      localModel: saved.localModel,
      limitUsd: saved.limitUsd,
      spentUsd: this.spent(saved),
    };
  }

  setProvider(provider: AiProvider): AiState {
    this.save({ ...this.load(), provider });
    return this.state();
  }

  setModel(model: AiModel): AiState {
    this.save({ ...this.load(), model });
    return this.state();
  }

  setSpendLimit(limitUsd: number): AiState {
    this.save({ ...this.load(), limitUsd });
    return this.state();
  }

  setLocal(address: string, model: string): AiState {
    const origin = parseLocalAddress(address);
    if (origin === null || !isLocalModelName(model)) {
      throw new Error('not a local address and model');
    }
    this.save({ ...this.load(), localAddress: origin, localModel: model });
    return this.state();
  }

  async findLocalModels(address: string): Promise<AiLocalModels> {
    const origin = parseLocalAddress(address);
    if (origin === null) {
      return { ok: false, problem: 'not-local' };
    }
    return listLocalModels(this.options.localFetch, origin);
  }

  /**
   * Reads a key from the clipboard, checks it, keeps it. Nothing is kept unless Anthropic
   * accepts it, and the clipboard is cleared only once it is kept, and only if it still
   * holds that key (the user may have copied something else meanwhile).
   */
  async useClipboardKey(): Promise<AiKeyAnswer> {
    const answer = (result: AiKeyResult): AiKeyAnswer => ({ result, state: this.state() });
    let text: string;
    try {
      text = (await this.options.readClipboard()).trim();
    } catch {
      return answer('no-key');
    }
    if (!isAnthropicKeyShaped(text)) {
      return answer('no-key');
    }
    const check = await this.options.claude.checkKey(text);
    if (check !== 'ok') {
      return answer(check);
    }
    let sealed: string | null = null;
    if (this.keychainUsable()) {
      try {
        sealed = this.options.keychain.seal(text);
      } catch {
        sealed = null;
      }
    }
    this.key = text;
    this.kept = sealed === null ? 'until-quit' : 'keychain';
    this.save({ ...this.load(), sealedKey: sealed });
    try {
      if ((await this.options.readClipboard()).trim() === text) {
        this.options.clearClipboard();
      }
    } catch {
      // A clipboard that cannot be read again is left as it is; the key is saved either way.
    }
    return answer('saved');
  }

  removeKey(): AiState {
    this.key = null;
    this.kept = null;
    this.save({ ...this.load(), sealedKey: null });
    return this.state();
  }

  /**
   * Who would answer a request of this size, and the most it could cost, without sending
   * anything: what a preview shows before the user presses Send. Same checks as `ask`.
   */
  quote(characters: number, maxTokens: number): AiQuote {
    const saved = this.load();
    if (saved.provider === 'off') {
      return { ok: false, problem: 'off' };
    }
    if (saved.provider === 'local') {
      return saved.localAddress === null || saved.localModel === null
        ? { ok: false, problem: 'no-local-model' }
        : { ok: true, provider: 'local', model: saved.localModel, maxUsd: null };
    }
    // Whether a key is held, without opening the keychain: that waits until Send.
    if (this.key === null && saved.sealedKey === null) {
      return { ok: false, problem: 'no-key' };
    }
    const worst = worstCaseUsd(saved.model, characters, Math.min(maxTokens, MAX_OUTPUT_TOKENS));
    if (this.spent(saved) + this.reserved + worst > saved.limitUsd) {
      return { ok: false, problem: 'over-limit' };
    }
    return { ok: true, provider: 'anthropic', model: saved.model, maxUsd: worst };
  }

  /** The gate. See the file comment for what it promises. */
  async ask(request: AiRequest): Promise<AiAnswer> {
    const saved = this.load();
    if (saved.provider === 'off') {
      return { ok: false, problem: 'off' };
    }
    const text = redact(request.text);
    const maxTokens = Math.min(Math.max(1, Math.floor(request.maxTokens)), MAX_OUTPUT_TOKENS);
    if (text.length + request.system.length > MAX_REQUEST_CHARACTERS) {
      return { ok: false, problem: 'too-long' };
    }

    if (saved.provider === 'local') {
      if (saved.localAddress === null || saved.localModel === null) {
        return { ok: false, problem: 'no-local-model' };
      }
      const answer = await askLocalModel(this.options.localFetch, saved.localAddress, saved.localModel, { system: request.system, text, maxTokens });
      return answer.ok ? { ok: true, text: answer.text, provider: 'local', model: saved.localModel } : answer;
    }

    const key = this.currentKey();
    if (key === null) {
      return { ok: false, problem: 'no-key' };
    }
    const worst = worstCaseUsd(saved.model, text.length + request.system.length, maxTokens);
    if (this.spent(saved) + this.reserved + worst > saved.limitUsd) {
      return { ok: false, problem: 'over-limit' };
    }
    this.reserved += worst;
    let answer;
    try {
      answer = await this.options.claude.ask(key, { model: saved.model, system: request.system, text, maxTokens });
    } finally {
      this.reserved -= worst;
    }
    const cost = answer.uses.reduce((sum, use) => sum + costUsd(use), 0);
    if (cost > 0) {
      // Read again: settings may have changed while the request was out.
      const latest = this.load();
      this.save({ ...latest, month: monthOf(this.now()), spentUsd: this.spent(latest) + cost });
    }
    return answer.ok ? { ok: true, text: answer.text, provider: 'anthropic', model: answer.model } : { ok: false, problem: answer.problem };
  }
}
