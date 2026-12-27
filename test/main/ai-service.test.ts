/**
 * Settings → AI and the gate every AI request goes through (DESIGN §6 "AI", RTM F-48; owner
 * 2026-12-27). Driven with a real preferences file in a temporary folder, a fake keychain
 * and a fake Claude, so what is written, what is sent and what is counted are all visible.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Keychain } from '../../src/main/agent-bridge/bridge';
import {
  AiService,
  DEFAULT_LIMIT_USD,
  isAnthropicKeyShaped,
  MAX_REQUEST_CHARACTERS,
  parseAiPreferences,
  type AiServiceOptions,
} from '../../src/main/ai/ai-service';
import { usesOf, type ClaudeAnswer, type ClaudeClient, type ClaudeQuestion, type KeyCheck } from '../../src/main/ai/anthropic';
import { isLocalModelName, parseLocalAddress } from '../../src/main/ai/local-address';
import { askLocalModel, listLocalModels, MAX_ANSWER_CHARACTERS, type LocalFetch } from '../../src/main/ai/local-model';
import { costUsd, rateFor, worstCaseUsd } from '../../src/main/ai/pricing';
import { readSources } from '../helpers/source';

/** Shaped like an Anthropic key; not a real one. */
const KEY = `sk-ant-api03-${'A'.repeat(40)}`;

interface FakeKeychain extends Keychain {
  touched: number;
  usable: boolean;
}

function fakeKeychain(usable = true): FakeKeychain {
  const chain: FakeKeychain = {
    touched: 0,
    usable,
    available() {
      chain.touched += 1;
      return chain.usable;
    },
    seal(text) {
      chain.touched += 1;
      return Buffer.from(`sealed:${text}`).toString('base64');
    },
    open(sealed) {
      chain.touched += 1;
      const text = Buffer.from(sealed, 'base64').toString();
      return text.startsWith('sealed:') ? text.slice('sealed:'.length) : null;
    },
  };
  return chain;
}

interface FakeClaude extends ClaudeClient {
  checks: string[];
  questions: { key: string; question: ClaudeQuestion }[];
  check: KeyCheck;
  answer: ClaudeAnswer;
}

function fakeClaude(): FakeClaude {
  const claude: FakeClaude = {
    checks: [],
    questions: [],
    check: 'ok',
    answer: { ok: true, text: 'An answer.', model: 'claude-opus-5-6', uses: [{ model: 'claude-opus-5-6', inputTokens: 1000, outputTokens: 500 }] },
    checkKey(key) {
      claude.checks.push(key);
      return Promise.resolve(claude.check);
    },
    ask(key, question) {
      claude.questions.push({ key, question });
      return Promise.resolve(claude.answer);
    },
  };
  return claude;
}

let dir: string;
let clipboard: string;
let cleared: number;
let keychain: FakeKeychain;
let claude: FakeClaude;
let localCalls: { url: string; init: Parameters<LocalFetch>[1] }[];
let today: Date;

function service(extra: Partial<AiServiceOptions> = {}): AiService {
  return new AiService({
    userDataDir: dir,
    keychain,
    claude,
    localFetch: (url, init) => {
      localCalls.push({ url, init });
      return Promise.resolve({ ok: true, text: () => Promise.resolve(JSON.stringify({ data: [{ id: 'llama3.2:3b' }] })) });
    },
    readClipboard: () => clipboard,
    clearClipboard: () => {
      cleared += 1;
      clipboard = '';
    },
    now: () => today,
    ...extra,
  });
}

function preferencesFile(): string {
  try {
    return readFileSync(join(dir, 'preferences.json'), 'utf8');
  } catch {
    return '';
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'belayterm-ai-'));
  clipboard = KEY;
  cleared = 0;
  keychain = fakeKeychain();
  claude = fakeClaude();
  localCalls = [];
  today = new Date(2026, 11, 27, 12);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the AI settings start off', () => {
  it('is off, with Claude Opus 5.6 and a $5 limit, and nothing written', () => {
    expect(service().state()).toEqual({
      provider: 'off',
      keySaved: false,
      keyKept: 'until-quit',
      model: 'claude-opus-5-6',
      localAddress: null,
      localModel: null,
      limitUsd: DEFAULT_LIMIT_USD,
      spentUsd: 0,
    });
    expect(preferencesFile()).toBe('');
  });

  it('reads a hand-edited or corrupt file back as the defaults, field by field', () => {
    expect(
      parseAiPreferences({
        provider: 'openai',
        model: 'gpt-5',
        sealedKey: 'not base64 !',
        localAddress: 'http://10.0.0.5:11434',
        localModel: '$(rm -rf ~)',
        limitUsd: 1e9,
        month: 'December',
        spentUsd: -4,
      }),
    ).toEqual(parseAiPreferences(undefined));
  });

  it('never touches the keychain to start or to show Settings (a fresh Mac can block on it)', () => {
    const ai = service();
    ai.state();
    ai.setProvider('anthropic');
    ai.state();
    expect(keychain.touched).toBe(0);
  });
});

describe('the Anthropic key', () => {
  it('is read from the clipboard, checked, kept only sealed, and the clipboard cleared', async () => {
    const ai = service();
    const answer = await ai.useClipboardKey();
    expect(answer.result).toBe('saved');
    expect(answer.state).toMatchObject({ keySaved: true, keyKept: 'keychain' });
    expect(claude.checks).toEqual([KEY]);
    expect(cleared).toBe(1);
    // The file holds the keychain's seal, never the key.
    expect(preferencesFile()).not.toContain(KEY);
    expect(preferencesFile()).not.toContain('sk-ant-');
    expect(JSON.parse(preferencesFile()).ai.sealedKey).toBe(Buffer.from(`sealed:${KEY}`).toString('base64'));
  });

  it('is found again after a restart, through the keychain, only when first needed', async () => {
    await service().useClipboardKey();
    keychain.touched = 0;
    const later = service();
    later.setProvider('anthropic');
    expect(later.state()).toMatchObject({ keySaved: true, keyKept: 'keychain' });
    expect(keychain.touched).toBe(0);
    const answer = await later.ask({ system: 'Be brief.', text: 'Hello', maxTokens: 100 });
    expect(answer.ok).toBe(true);
    expect(claude.questions[0]?.key).toBe(KEY);
  });

  it('takes nothing that is not shaped like an Anthropic key, and asks Anthropic nothing then', async () => {
    for (const text of ['', 'hello', 'sk-ant-short', `sk-${'A'.repeat(40)}`, `${KEY} and more`, `sk-ant-api03-${'A'.repeat(20)}$(id)`]) {
      clipboard = text;
      expect((await service().useClipboardKey()).result, text).toBe('no-key');
    }
    expect(claude.checks).toEqual([]);
    expect(cleared).toBe(0);
    expect(preferencesFile()).toBe('');
  });

  it('accepts a key copied with spaces or a new line around it', async () => {
    clipboard = `  ${KEY}\n`;
    expect((await service().useClipboardKey()).result).toBe('saved');
    expect(claude.checks).toEqual([KEY]);
  });

  it.each(['rejected', 'unreachable', 'failed'] as const)('keeps nothing when the check says %s', async (check) => {
    claude.check = check;
    const answer = await service().useClipboardKey();
    expect(answer.result).toBe(check);
    expect(answer.state.keySaved).toBe(false);
    expect(cleared).toBe(0);
    expect(preferencesFile()).not.toContain('sealedKey":"');
  });

  it('leaves the clipboard alone if it no longer holds the key', async () => {
    let reads = 0;
    const ai = service({
      readClipboard: () => {
        reads += 1;
        return reads === 1 ? KEY : 'something the user copied since';
      },
    });
    expect((await ai.useClipboardKey()).result).toBe('saved');
    expect(cleared).toBe(0);
  });

  it('with no keychain, lives in memory until quit and is never written', async () => {
    keychain.usable = false;
    const ai = service();
    const answer = await ai.useClipboardKey();
    expect(answer.state).toMatchObject({ keySaved: true, keyKept: 'until-quit' });
    expect(preferencesFile()).not.toContain('sk-ant-');
    expect(JSON.parse(preferencesFile()).ai.sealedKey).toBeNull();
    expect(service().state().keySaved).toBe(false);
  });

  it('is gone from memory and file when removed', async () => {
    const ai = service();
    await ai.useClipboardKey();
    ai.setProvider('anthropic');
    expect(ai.removeKey().keySaved).toBe(false);
    expect(JSON.parse(preferencesFile()).ai.sealedKey).toBeNull();
    expect(await ai.ask({ system: 's', text: 't', maxTokens: 10 })).toEqual({ ok: false, problem: 'no-key' });
  });
});

describe('the gate', () => {
  it('sends nothing while AI is off, key or no key', async () => {
    const ai = service();
    await ai.useClipboardKey();
    expect(await ai.ask({ system: 's', text: 't', maxTokens: 10 })).toEqual({ ok: false, problem: 'off' });
    expect(claude.questions).toEqual([]);
    expect(localCalls).toEqual([]);
  });

  it('blanks secrets out of the text before it is sent', async () => {
    const ai = service();
    await ai.useClipboardKey();
    ai.setProvider('anthropic');
    await ai.ask({ system: 'Summarise.', text: 'export AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP\npassword=hunter22\nok', maxTokens: 100 });
    const sent = claude.questions[0]?.question.text ?? '';
    expect(sent).not.toContain('AKIAABCDEFGHIJKLMNOP');
    expect(sent).not.toContain('hunter22');
    expect(sent).toContain('ok');
  });

  it('counts what Claude cost, by Anthropic\'s own figures, and starts each month at nothing', async () => {
    const ai = service();
    await ai.useClipboardKey();
    ai.setProvider('anthropic');
    await ai.ask({ system: 's', text: 't', maxTokens: 500 });
    // 1000 in at $4/M + 500 out at $20/M.
    expect(ai.state().spentUsd).toBeCloseTo(0.014, 10);
    today = new Date(2027, 0, 2, 12);
    expect(ai.state().spentUsd).toBe(0);
  });

  it('refuses BEFORE sending when the worst case would pass the month\'s limit', async () => {
    const ai = service();
    await ai.useClipboardKey();
    ai.setProvider('anthropic');
    ai.setSpendLimit(1);
    // 16,000 output tokens at $20/M is $0.32: three fit under $1, the fourth would not.
    claude.answer = { ok: true, text: 'x', model: 'claude-opus-5-6', uses: [{ model: 'claude-opus-5-6', inputTokens: 0, outputTokens: 16_000 }] };
    const results = [];
    for (let i = 0; i < 4; i += 1) {
      results.push((await ai.ask({ system: '', text: '', maxTokens: 16_000 })).ok);
    }
    expect(results).toEqual([true, true, true, false]);
    expect(claude.questions).toHaveLength(3);
    expect(await ai.ask({ system: '', text: '', maxTokens: 16_000 })).toEqual({ ok: false, problem: 'over-limit' });
  });

  it('holds back requests sent at once, so together they cannot pass the limit', async () => {
    const waiting: (() => void)[] = [];
    const slow: ClaudeClient = {
      checkKey: () => Promise.resolve('ok'),
      ask: () =>
        new Promise((resolve) => {
          waiting.push(() => resolve({ ok: true, text: 'x', model: 'claude-opus-5-6', uses: [] }));
        }),
    };
    const ai = service({ claude: slow });
    await ai.useClipboardKey();
    ai.setProvider('anthropic');
    ai.setSpendLimit(1);
    const first = ai.ask({ system: '', text: '', maxTokens: 16_000 });
    const second = ai.ask({ system: '', text: '', maxTokens: 16_000 });
    const third = ai.ask({ system: '', text: '', maxTokens: 16_000 });
    const fourth = await ai.ask({ system: '', text: '', maxTokens: 16_000 });
    expect(fourth).toEqual({ ok: false, problem: 'over-limit' });
    expect(waiting).toHaveLength(3);
    for (const release of waiting) release();
    await Promise.all([first, second, third]);
    // Answered, and free (no usage): the room they held is given back, so the next is sent.
    const fifth = ai.ask({ system: '', text: '', maxTokens: 16_000 });
    expect(waiting).toHaveLength(4);
    waiting[3]?.();
    expect((await fifth).ok).toBe(true);
  });

  it('refuses text past the cap, and keeps output tokens within bounds', async () => {
    const ai = service();
    await ai.useClipboardKey();
    ai.setProvider('anthropic');
    ai.setSpendLimit(1000);
    expect(await ai.ask({ system: '', text: 'x'.repeat(MAX_REQUEST_CHARACTERS + 1), maxTokens: 10 })).toEqual({ ok: false, problem: 'too-long' });
    await ai.ask({ system: '', text: 'x', maxTokens: 10_000_000 });
    expect(claude.questions[0]?.question.maxTokens).toBe(16_000);
  });

  it('passes a refusal on as a refusal, still counting what it cost', async () => {
    const ai = service();
    await ai.useClipboardKey();
    ai.setProvider('anthropic');
    claude.answer = { ok: false, problem: 'refused', uses: [{ model: 'claude-opus-5-6', inputTokens: 1_000_000, outputTokens: 0 }] };
    expect(await ai.ask({ system: '', text: 'x', maxTokens: 10 })).toEqual({ ok: false, problem: 'refused' });
    expect(ai.state().spentUsd).toBeCloseTo(4, 10);
  });

  it('uses the model the user chose', async () => {
    const ai = service();
    await ai.useClipboardKey();
    ai.setProvider('anthropic');
    ai.setModel('claude-haiku-5-5');
    await ai.ask({ system: '', text: 'x', maxTokens: 10 });
    expect(claude.questions[0]?.question.model).toBe('claude-haiku-5-5');
  });
});

describe('a model on this computer', () => {
  it('lists models only at a loopback address, and never asks anywhere else', async () => {
    const ai = service();
    expect(await ai.findLocalModels('http://10.0.0.5:11434')).toEqual({ ok: false, problem: 'not-local' });
    expect(await ai.findLocalModels('https://example.com')).toEqual({ ok: false, problem: 'not-local' });
    expect(localCalls).toEqual([]);
    expect(await ai.findLocalModels('http://127.0.0.1:11434')).toEqual({ ok: true, models: ['llama3.2:3b'] });
    expect(localCalls[0]?.url).toBe('http://127.0.0.1:11434/v1/models');
    expect(localCalls[0]?.init.redirect).toBe('error');
  });

  it('is asked with the redacted text, and costs nothing against the limit', async () => {
    const answers: string[] = [];
    const ai = service({
      localFetch: (url, init) => {
        localCalls.push({ url, init });
        answers.push(init.body ?? '');
        return Promise.resolve({ ok: true, text: () => Promise.resolve(JSON.stringify({ choices: [{ message: { content: ' Fine. ' } }] })) });
      },
    });
    ai.setLocal('http://localhost:1234', 'qwen3:8b');
    ai.setProvider('local');
    expect(await ai.ask({ system: 'Be brief.', text: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 ok', maxTokens: 50 })).toEqual({
      ok: true,
      text: 'Fine.',
      provider: 'local',
      model: 'qwen3:8b',
    });
    expect(localCalls[0]?.url).toBe('http://localhost:1234/v1/chat/completions');
    expect(answers[0]).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(ai.state().spentUsd).toBe(0);
    expect(claude.questions).toEqual([]);
  });

  it('says so when no model is picked yet', async () => {
    const ai = service();
    ai.setProvider('local');
    expect(await ai.ask({ system: '', text: 'x', maxTokens: 10 })).toEqual({ ok: false, problem: 'no-local-model' });
  });

  it('refuses to save an address off this computer or a model name that is not plain', () => {
    const ai = service();
    expect(() => ai.setLocal('http://10.0.0.5:11434', 'llama3')).toThrow();
    expect(() => ai.setLocal('http://127.0.0.1:11434', 'llama3; rm -rf ~')).toThrow();
    expect(preferencesFile()).toBe('');
  });
});

describe('the local address', () => {
  it.each([
    ['http://127.0.0.1:11434', 'http://127.0.0.1:11434'],
    ['http://localhost:1234/', 'http://localhost:1234'],
    ['  http://[::1]:8080  ', 'http://[::1]:8080'],
  ])('takes %s', (text, origin) => {
    expect(parseLocalAddress(text)).toBe(origin);
  });

  it.each([
    'https://127.0.0.1:11434',
    'http://10.0.0.5:11434',
    'http://example.com:11434',
    'http://127.0.0.1.example.com:11434',
    'http://alice:secret@127.0.0.1:11434',
    'http://127.0.0.1:11434/v1/../../elsewhere',
    'http://127.0.0.1:11434/?next=http://example.com',
    'file:///etc/passwd',
    '127.0.0.1:11434',
    '',
    'x'.repeat(201),
  ])('refuses %s', (text) => {
    expect(parseLocalAddress(text)).toBeNull();
  });

  it('takes plain model names only', () => {
    for (const name of ['llama3.2:3b', 'qwen/qwen3-8b', 'gpt-oss:20b', 'hf.co/alice/model@q4']) {
      expect(isLocalModelName(name), name).toBe(true);
    }
    for (const name of ['', ' llama', 'a b', 'x;y', '$(id)', 'x'.repeat(201), '-rf']) {
      expect(isLocalModelName(name), name).toBe(false);
    }
  });
});

describe('the local server client', () => {
  const answering =
    (body: string, ok = true): LocalFetch =>
    () =>
      Promise.resolve({ ok, text: () => Promise.resolve(body) });

  it('keeps only plain model names, once each', async () => {
    const body = JSON.stringify({ data: [{ id: 'llama3.2:3b' }, { id: 'llama3.2:3b' }, { id: 'bad name' }, { id: 7 }, {}] });
    expect(await listLocalModels(answering(body), 'http://127.0.0.1:11434')).toEqual({ ok: true, models: ['llama3.2:3b'] });
  });

  it('calls anything else a bad answer, and a refused connection unreachable', async () => {
    expect(await listLocalModels(answering('<html>'), 'http://127.0.0.1:1')).toEqual({ ok: false, problem: 'bad-answer' });
    expect(await listLocalModels(answering('{}', false), 'http://127.0.0.1:1')).toEqual({ ok: false, problem: 'bad-answer' });
    expect(await listLocalModels(answering(JSON.stringify({ data: [] })), 'http://127.0.0.1:1')).toEqual({ ok: false, problem: 'bad-answer' });
    expect(await listLocalModels(answering('x'.repeat(MAX_ANSWER_CHARACTERS + 1)), 'http://127.0.0.1:1')).toEqual({ ok: false, problem: 'bad-answer' });
    expect(await listLocalModels(() => Promise.reject(new Error('ECONNREFUSED')), 'http://127.0.0.1:1')).toEqual({ ok: false, problem: 'unreachable' });
  });

  it('reads the first choice of an answer', async () => {
    const body = JSON.stringify({ choices: [{ message: { content: 'Hi' } }] });
    expect(await askLocalModel(answering(body), 'http://127.0.0.1:1', 'm', { system: '', text: '', maxTokens: 1 })).toEqual({ ok: true, text: 'Hi' });
    expect(await askLocalModel(answering('{}'), 'http://127.0.0.1:1', 'm', { system: '', text: '', maxTokens: 1 })).toEqual({ ok: false, problem: 'failed' });
  });
});

describe('pricing', () => {
  it('prices each model as Anthropic lists it, and an unknown one at the highest rate', () => {
    expect(costUsd({ model: 'claude-opus-5-6', inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(24);
    expect(costUsd({ model: 'claude-sonnet-5-6', inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(12);
    expect(costUsd({ model: 'claude-haiku-5-5', inputTokens: 100_000, outputTokens: 0 })).toBeCloseTo(0.01, 10);
    expect(rateFor('claude-haiku-5-5', 100_001)).toEqual({ input: 0.5, output: 2.5 });
    expect(rateFor('a-model-from-next-year', 10)).toEqual({ input: 10, output: 50 });
  });

  it('overestimates the worst case: two characters a token, every output token used', () => {
    expect(worstCaseUsd('claude-opus-5-6', 2_000_000, 0)).toBe(4);
    expect(worstCaseUsd('claude-opus-5-6', 0, 1_000_000)).toBe(20);
  });

  it('counts each attempt of a server-side fallback at its own model', () => {
    expect(
      usesOf({
        model: 'claude-opus-4-8',
        usage: {
          input_tokens: 412,
          output_tokens: 264,
          iterations: [
            { type: 'message', model: 'claude-opus-5-6', input_tokens: 535, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
            { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 412, output_tokens: 264, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 },
          ],
        },
      }),
    ).toEqual([
      { model: 'claude-opus-5-6', inputTokens: 535, outputTokens: 0 },
      { model: 'claude-opus-4-8', inputTokens: 422, outputTokens: 264 },
    ]);
    expect(usesOf({ model: 'claude-haiku-5-5', usage: { input_tokens: 5, output_tokens: 6 } })).toEqual([
      { model: 'claude-haiku-5-5', inputTokens: 5, outputTokens: 6 },
    ]);
  });
});

describe('source checks', () => {
  it('knows an Anthropic key when it sees one', () => {
    expect(isAnthropicKeyShaped(KEY)).toBe(true);
    expect(isAnthropicKeyShaped(`${KEY}\n`)).toBe(false);
  });

  it('logs nothing in the AI code: no key, prompt or answer reaches a console', () => {
    const sources = readSources('src/main/ai');
    for (const file of sources) {
      expect(file.code, file.rel).not.toMatch(/console\.|process\.std(out|err)/);
    }
    expect(sources.length).toBeGreaterThanOrEqual(5);
  });

  it('sends Claude requests only through the SDK, with the key passed in per call', () => {
    const text = readSources('src/main/ai').find((file) => file.rel === 'src/main/ai/anthropic.ts')?.code ?? '';
    expect(text).toContain("from '@anthropic-ai/sdk'");
    expect(text).not.toMatch(/process\.env/);
  });
});

describe('the quote a preview shows', () => {
  it('names who would answer and the most it costs, sending nothing and opening no keychain', async () => {
    const ai = service();
    expect(ai.quote(100, 4000)).toEqual({ ok: false, problem: 'off' });
    ai.setProvider('anthropic');
    expect(ai.quote(100, 4000)).toEqual({ ok: false, problem: 'no-key' });
    await ai.useClipboardKey();
    const later = service();
    keychain.touched = 0;
    const quote = later.quote(2000, 4000);
    expect(quote).toEqual({ ok: true, provider: 'anthropic', model: 'claude-opus-5-6', maxUsd: (1000 * 4 + 4000 * 20) / 1_000_000 });
    expect(keychain.touched).toBe(0);
    later.setSpendLimit(1);
    expect(later.quote(10_000_000, 4000)).toEqual({ ok: false, problem: 'over-limit' });
    expect(claude.questions).toEqual([]);
  });

  it('costs nothing for a model on this computer', () => {
    const ai = service();
    ai.setProvider('local');
    expect(ai.quote(10, 10)).toEqual({ ok: false, problem: 'no-local-model' });
    ai.setLocal('http://127.0.0.1:11434', 'qwen3:8b');
    expect(ai.quote(10, 10)).toEqual({ ok: true, provider: 'local', model: 'qwen3:8b', maxUsd: null });
  });
});
