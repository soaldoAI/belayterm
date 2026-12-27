/**
 * What a Claude request costs, for the spend limit (RTM F-48g: "off by default, with a spend
 * cap"). belayterm counts its own spending because it is the only thing that can stop
 * before a request is sent; the bill itself is Anthropic's.
 *
 * US dollars per million tokens, as Anthropic lists them (checked 2026-12-27). A model not
 * listed here (one a server-side fallback answered with) is priced at the highest listed
 * rate, so an unknown model can only make the count too high, never too low.
 */
export interface Rate {
  input: number;
  output: number;
}

const RATES: Record<string, Rate> = {
  'claude-opus-5-6': { input: 4, output: 20 },
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-sonnet-5-6': { input: 2, output: 10 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
};

/** Claude Haiku 5.5 costs more once a prompt passes 100K tokens. */
const HAIKU_LONG: Rate = { input: 0.5, output: 2.5 };
const HAIKU_LONG_AFTER = 100_000;

const HIGHEST: Rate = { input: 10, output: 50 };

export function rateFor(model: string, inputTokens: number): Rate {
  if (model === 'claude-haiku-5-5' && inputTokens > HAIKU_LONG_AFTER) {
    return HAIKU_LONG;
  }
  return RATES[model] ?? HIGHEST;
}

export interface TokenUse {
  model: string;
  /** Every input token, cache reads and writes included: counted at the full input rate. */
  inputTokens: number;
  outputTokens: number;
}

export function costUsd(use: TokenUse): number {
  const rate = rateFor(use.model, use.inputTokens);
  return (use.inputTokens * rate.input + use.outputTokens * rate.output) / 1_000_000;
}

/**
 * The most a request can cost before it is sent: about one token per two characters (an
 * overestimate for English and for terminal text) plus every output token it may use.
 */
export function worstCaseUsd(model: string, characters: number, maxOutputTokens: number): number {
  return costUsd({ model, inputTokens: Math.ceil(characters / 2), outputTokens: maxOutputTokens });
}
