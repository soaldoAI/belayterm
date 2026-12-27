/**
 * Claude, through Anthropic's official SDK (DESIGN §6 "AI"). Main process only: the key is
 * handed in by ai-service.ts for each call and never kept here, logged, or put in an error.
 *
 * Requests go through Electron's own `net.fetch`, passed in by index.ts, so they follow the
 * system's proxy settings like the rest of the app. The SDK's own retries are off for the key
 * check (one request, an answer at once) and kept low for questions.
 */
import Anthropic from '@anthropic-ai/sdk';

import type { AiModel } from '../../shared/ipc.js';
import type { TokenUse } from './pricing.js';

export type KeyCheck = 'ok' | 'rejected' | 'unreachable' | 'failed';

export interface ClaudeQuestion {
  model: AiModel;
  system: string;
  text: string;
  maxTokens: number;
}

export type ClaudeAnswer =
  | { ok: true; text: string; model: string; uses: TokenUse[] }
  | { ok: false; problem: 'rejected' | 'unreachable' | 'refused' | 'failed'; uses: TokenUse[] };

export interface ClaudeClient {
  checkKey(key: string): Promise<KeyCheck>;
  ask(key: string, question: ClaudeQuestion): Promise<ClaudeAnswer>;
}

type Fetch = NonNullable<ConstructorParameters<typeof Anthropic>[0]>['fetch'];

/**
 * The models that take `fallbacks: "default"` (server-side fallback, beta
 * `server-side-fallback-2026-07-01`): a request a safety classifier declines is answered by
 * the model Anthropic recommends instead, in the same call. Claude Haiku 5.5 has none.
 */
const FALLBACK_MODELS: ReadonlySet<string> = new Set(['claude-opus-5-6', 'claude-sonnet-5-6']);

function problemOf(error: unknown): 'rejected' | 'unreachable' | 'failed' {
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return 'rejected';
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return 'unreachable';
  }
  return 'failed';
}

interface UsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

function tokenUse(model: string, usage: UsageLike): TokenUse {
  return {
    model,
    inputTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
    outputTokens: usage.output_tokens ?? 0,
  };
}

/**
 * Every attempt a response was billed for: with server-side fallback, `usage.iterations` has
 * one entry per model that ran, each at its own price. Without it, the top-level usage.
 */
export function usesOf(response: { model: string; usage: UsageLike & { iterations?: unknown } }): TokenUse[] {
  const iterations = response.usage.iterations;
  if (Array.isArray(iterations) && iterations.length > 0) {
    return iterations.map((entry: unknown) => {
      const record = (typeof entry === 'object' && entry !== null ? entry : {}) as UsageLike & { model?: unknown };
      return tokenUse(typeof record.model === 'string' ? record.model : response.model, record);
    });
  }
  return [tokenUse(response.model, response.usage)];
}

export function createClaudeClient(fetch?: Fetch): ClaudeClient {
  const client = (key: string, maxRetries: number): Anthropic =>
    new Anthropic({ apiKey: key, maxRetries, timeout: 120_000, ...(fetch === undefined ? {} : { fetch }) });

  return {
    async checkKey(key) {
      try {
        // Listing models is free, and needs a valid key.
        await client(key, 0).models.list({ limit: 1 });
        return 'ok';
      } catch (error) {
        return problemOf(error);
      }
    },

    async ask(key, question) {
      try {
        const fallback = FALLBACK_MODELS.has(question.model);
        const response = await client(key, 2).beta.messages.create({
          model: question.model,
          max_tokens: question.maxTokens,
          system: question.system,
          messages: [{ role: 'user', content: question.text }],
          thinking: { type: 'adaptive' },
          // These models default to medium; set it so a change of default changes nothing here.
          output_config: { effort: 'medium' },
          ...(fallback ? { fallbacks: 'default' as const, betas: ['server-side-fallback-2026-07-01'] } : {}),
        });
        const uses = usesOf(response);
        // A refusal is a normal answer (HTTP 200) with no usable text: check before reading content.
        if (response.stop_reason === 'refusal') {
          return { ok: false, problem: 'refused', uses };
        }
        const text = response.content
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('')
          .trim();
        return text === '' ? { ok: false, problem: 'failed', uses } : { ok: true, text, model: response.model, uses };
      } catch (error) {
        return { ok: false, problem: problemOf(error), uses: [] };
      }
    },
  };
}
