/**
 * Whether a text looks like a password or key, asked before it is pasted to an AI agent (RTM
 * F-93). Worked out in the window: the text goes nowhere for it. The shapes are those of main's
 * redact.ts, kept in step by test/renderer/secret-shapes.test.ts; they are not shared because
 * src/shared may name nothing that could carry a credential. It cannot know every password, so
 * nothing in the app may say that it does.
 */

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;

const TOKEN_SHAPES: readonly RegExp[] = [
  // AWS access key ids.
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[A-Z0-9]{16}\b/,
  // GitHub tokens (classic, fine-grained, app, OAuth, refresh).
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/,
  // GitLab personal access tokens.
  /\bglpat-[A-Za-z0-9_-]{20,}\b/,
  // Slack tokens and webhooks.
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/,
  /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/,
  // OpenAI, Anthropic and similar `sk-…` keys.
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  // Google API keys.
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  // Stripe live and test keys.
  /\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  // JSON Web Tokens: three base64url parts, the first a JSON header.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  // npm tokens.
  /\bnpm_[A-Za-z0-9]{36}\b/,
];

const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(@)/i;

export type SecretKind = 'private-key' | 'token' | 'password';

/** `DB_PASSWORD=…`, written as in a .env file: a variable's name, `=`, and a plain value. */
const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(["']?)([^\s"'$()<>{}]{4,})\2\s*$/gm;
/** `password: …`, as in notes and settings files. */
const LABELLED = /\b([A-Za-z0-9_.-]+)["']?\s*[:=]\s*["']?([^\s"',;$()<>{}[\]]{8,})/g;
const SECRET_NAME = /pass(?:word|wd|phrase)|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential/i;

/**
 * What a text the user is about to paste looks like, for a warning (RTM F-93). Pickier than
 * main's `redact`, which may blank too much at no cost: a warning on "fix the token: refresh bug" or
 * on code would teach people to click it away. So a name alone is not enough; in prose the
 * value must also mix letters and digits, as made-up passwords do and words do not.
 */
export function secretIn(text: string): SecretKind | null {
  if (PRIVATE_KEY.test(text)) return 'private-key';
  if ([...TOKEN_SHAPES, /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/].some((shape) => shape.test(text))) return 'token';
  if (URL_PASSWORD.test(text)) return 'password';
  for (const [, name = ''] of text.matchAll(ENV_LINE)) {
    if (SECRET_NAME.test(name)) return 'password';
  }
  for (const [, name = '', value = ''] of text.matchAll(LABELLED)) {
    if (SECRET_NAME.test(name) && /[A-Za-z]/.test(value) && /\d/.test(value)) return 'password';
  }
  return null;
}
