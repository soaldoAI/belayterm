/**
 * A model server on THIS computer: Ollama, LM Studio, llama.cpp's server and others all
 * answer the same two plain requests, `GET /v1/models` and `POST /v1/chat/completions`, so
 * one small client covers them without a library. The address has already passed
 * `parseLocalAddress` (loopback http only); redirects are refused so it cannot be bounced
 * off this computer, and answers are capped, since the server is a program, not a promise.
 */
import { isLocalModelName } from './local-address.js';

export type LocalFetch = (url: string, init: { method: string; headers?: Record<string, string>; body?: string; redirect: 'error'; signal: AbortSignal }) => Promise<{
  ok: boolean;
  text(): Promise<string>;
}>;

export const MAX_ANSWER_CHARACTERS = 1_000_000;
const LIST_TIMEOUT_MS = 5_000;
/** A local model on a laptop can be slow; a question gets longer than a list. */
const ASK_TIMEOUT_MS = 180_000;

export type LocalModelList = { ok: true; models: string[] } | { ok: false; problem: 'unreachable' | 'bad-answer' };

export type LocalAnswer = { ok: true; text: string } | { ok: false; problem: 'unreachable' | 'failed' };

async function readJson(response: { text(): Promise<string> }): Promise<unknown> {
  const text = await response.text();
  if (text.length > MAX_ANSWER_CHARACTERS) {
    throw new Error('too long');
  }
  return JSON.parse(text) as unknown;
}

export async function listLocalModels(fetch: LocalFetch, origin: string): Promise<LocalModelList> {
  let response;
  try {
    response = await fetch(`${origin}/v1/models`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  } catch {
    return { ok: false, problem: 'unreachable' };
  }
  try {
    if (!response.ok) {
      return { ok: false, problem: 'bad-answer' };
    }
    const body = await readJson(response);
    const data = (body as { data?: unknown }).data;
    if (!Array.isArray(data)) {
      return { ok: false, problem: 'bad-answer' };
    }
    const models = data
      .map((entry: unknown) => (typeof entry === 'object' && entry !== null ? (entry as { id?: unknown }).id : undefined))
      .filter(isLocalModelName);
    return models.length === 0 ? { ok: false, problem: 'bad-answer' } : { ok: true, models: [...new Set(models)].slice(0, 200) };
  } catch {
    return { ok: false, problem: 'bad-answer' };
  }
}

export async function askLocalModel(
  fetch: LocalFetch,
  origin: string,
  model: string,
  question: { system: string; text: string; maxTokens: number },
): Promise<LocalAnswer> {
  let response;
  try {
    response = await fetch(`${origin}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        max_tokens: question.maxTokens,
        stream: false,
        messages: [
          { role: 'system', content: question.system },
          { role: 'user', content: question.text },
        ],
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, problem: 'unreachable' };
  }
  try {
    if (!response.ok) {
      return { ok: false, problem: 'failed' };
    }
    const body = (await readJson(response)) as { choices?: { message?: { content?: unknown } }[] };
    const content = body.choices?.[0]?.message?.content;
    return typeof content === 'string' && content.trim() !== '' ? { ok: true, text: content.trim() } : { ok: false, problem: 'failed' };
  } catch {
    return { ok: false, problem: 'failed' };
  }
}
