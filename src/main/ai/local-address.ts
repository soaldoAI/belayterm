/**
 * The address of an AI model server on THIS computer (Ollama, LM Studio and the like).
 *
 * "A model on this computer" must mean exactly that (owner 2026-12-23: "own local LLM";
 * RTM F-48: nothing leaves the machine), so the address is held to plain http on a loopback
 * name. A LAN address, https to somewhere else, a user name in the URL, or a path that could
 * point a request elsewhere are all refused rather than trusted to the user's typing.
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Ollama's own default. LM Studio's is http://127.0.0.1:1234. */
export const DEFAULT_LOCAL_ADDRESS = 'http://127.0.0.1:11434';

/** `http://<loopback>:<port>`, normalised, or null for anything else. */
export function parseLocalAddress(text: unknown): string | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > 200) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname) || url.username !== '' || url.password !== '') {
    return null;
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') {
    return null;
  }
  // An empty port means 80; a model server never listens there, but it is still this computer.
  return url.origin;
}

/** A model name as local servers list them: `llama3.2:3b`, `qwen/qwen3-8b`, `gpt-oss:20b`. */
export function isLocalModelName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/.test(value);
}
