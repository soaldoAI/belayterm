/**
 * Blanks out anything secret-shaped in text that is about to leave belayterm's main process
 * for an agent or an AI (RTM F-48b: "never sees secrets"). Terminal output is full of them:
 * a `cat .env`, an `export AWS_SECRET_ACCESS_KEY=…`, a pasted token, a private key printed by
 * mistake.
 *
 * Deliberately greedy: a false positive costs the agent a few characters, a miss leaks a
 * credential. Each pattern replaces only the secret, so the line still says what it was
 * ("password=[redacted]"). Not a guarantee, and nothing claims it is: the bridge is still
 * off by default and approved per agent.
 */

export const REDACTED = '[redacted]';

/** A whole PEM/OpenSSH private key block, or the start of one cut off by the window's edge. */
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;

/** Tokens recognisable by their own shape, wherever they stand. */
const TOKEN_SHAPES: readonly RegExp[] = [
  // AWS access key ids.
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[A-Z0-9]{16}\b/g,
  // GitHub tokens (classic, fine-grained, app, OAuth, refresh).
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
  // GitLab personal access tokens.
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  // Slack tokens and webhooks.
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g,
  // OpenAI, Anthropic and similar `sk-…` keys.
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  // Google API keys.
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  // Stripe live and test keys.
  /\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  // JSON Web Tokens: three base64url parts, the first a JSON header.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  // npm tokens.
  /\bnpm_[A-Za-z0-9]{36}\b/g,
];

/** `Authorization: Bearer …`, `Basic …`, and a bare `Bearer …`: the credential after the word. */
const AUTH_SCHEME = /\b(Bearer|Basic|Token)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

/** A password or secret in a URL: `scheme://user:SECRET@host`. */
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(@)/gi;

/**
 * `NAME=value`, `NAME: value`, `"name": "value"` where the name says it is secret. The value
 * runs to whitespace, a quote, a comma or the end of the line.
 */
const SECRET_ASSIGNMENT =
  /(\b[A-Za-z0-9_.-]*(?:pass(?:word|wd|phrase)|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|authorization)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)([^\s"',]+)/gi;

export function redact(text: string): string {
  let out = text.replace(PRIVATE_KEY_BLOCK, REDACTED);
  for (const shape of TOKEN_SHAPES) {
    out = out.replace(shape, REDACTED);
  }
  out = out.replace(AUTH_SCHEME, `$1$2${REDACTED}`);
  out = out.replace(URL_PASSWORD, `$1${REDACTED}$2`);
  out = out.replace(SECRET_ASSIGNMENT, (whole: string, name: string, value: string) =>
    value === REDACTED || value.startsWith('[redacted') ? whole : `${name}${REDACTED}`,
  );
  return out;
}
