/**
 * `app:openExternal` hands a string to the operating system. This is the one Phase 1 code path
 * where a bad input has consequences beyond the window, so it gets behavioural tests against the
 * real validator rather than assertions about its source.
 *
 * The validator is *discovered* rather than imported by path: the main workstream owns where it
 * lives and what it is called. If no function in `src/main/**` implements the policy, these
 * tests fail and name what they looked for. They cannot pass by not finding anything.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { ACCEPTED_EXTERNAL_URLS, REJECTED_EXTERNAL_URLS } from '../fixtures/external-urls';
import {
  callSafely,
  exportedFunctions,
  loadMainModules,
  type MainExport,
} from '../helpers/main-modules';
import { readSources } from '../helpers/source';

vi.mock('electron', async () => (await import('../helpers/electron-mock')).electronMock());

/** Names a URL validator plausibly has. Widened only if the main workstream renames it. */
const VALIDATOR_NAME = /(external|url|link)/i;

/** `assert*`/`ensure*` signal "throws on reject"; anything else is read as a predicate. */
const isThrowingStyle = (name: string): boolean => /^(assert|ensure|require)/i.test(name);

function accepts(candidate: MainExport, url: string): boolean {
  const result = callSafely(candidate.fn, [url]);
  if (!result.ok) return false;
  if (isThrowingStyle(candidate.name)) return true;
  return Boolean(result.value);
}

let validator: MainExport | undefined;
let considered: string[] = [];
let importFailures: string[] = [];

beforeAll(async () => {
  const { modules, failed } = await loadMainModules();
  importFailures = failed.map((entry) => `${entry.rel}: ${entry.reason}`);
  const candidates = exportedFunctions(modules).filter(
    (candidate) => VALIDATOR_NAME.test(candidate.name) && candidate.fn.length >= 1,
  );
  considered = candidates.map((candidate) => `${candidate.rel}#${candidate.name}`);
  // A loose probe, so that a validator with one wrong case is still found and reported case by
  // case below, rather than disappearing into "no validator found".
  validator = candidates.find(
    (candidate) =>
      accepts(candidate, 'https://example.com/') &&
      !accepts(candidate, 'javascript:alert(1)') &&
      !accepts(candidate, ''),
  );
});

describe('the external-URL validator', () => {
  it('exists in src/main', () => {
    expect(
      validator?.name,
      [
        'No function in src/main/** behaves like an http(s) allowlist.',
        `Exported functions whose name looked relevant: ${considered.join(', ') || '(none)'}.`,
        importFailures.length > 0 ? `Modules that failed to import: ${importFailures.join('; ')}.` : '',
        'src/shared/ipc.ts says of app:openExternal: "Main validates the scheme is http(s)."',
      ]
        .filter(Boolean)
        .join(' '),
    ).toBeDefined();
  });

  it.each(ACCEPTED_EXTERNAL_URLS)('accepts %j', (url) => {
    expect(validator).toBeDefined();
    if (validator === undefined) return;
    expect(accepts(validator, url), `${validator.name} rejected a legitimate http(s) URL`).toBe(
      true,
    );
  });

  it.each(REJECTED_EXTERNAL_URLS)('rejects %j', (url) => {
    expect(validator).toBeDefined();
    if (validator === undefined) return;
    expect(
      accepts(validator, url),
      `${validator.name} accepted a URL that is not http(s) — shell.openExternal hands this to the OS handler`,
    ).toBe(false);
  });

  it.each([
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: 'the number 42', value: 42 },
    { label: 'an empty object', value: {} },
    { label: 'an empty array', value: [] },
    { label: 'the boolean true', value: true },
    { label: 'an object with a URL-shaped toString', value: { toString: () => 'https://example.com/' } },
  ])('rejects $label', ({ value }) => {
    expect(validator).toBeDefined();
    if (validator === undefined) return;
    const result = callSafely(validator.fn, [value]);
    const accepted = result.ok && !isThrowingStyle(validator.name) ? Boolean(result.value) : false;
    expect(accepted, 'IPC arguments are attacker-controlled and are not necessarily strings').toBe(
      false,
    );
  });
});

describe('every openExternal call site', () => {
  it('goes through the validator', () => {
    const callers = readSources('src/main').filter((file) =>
      /shell\s*\.\s*openExternal/.test(file.code),
    );
    expect(
      callers.length,
      'nothing in src/main calls shell.openExternal, so app:openExternal cannot be implemented yet',
    ).toBeGreaterThan(0);

    for (const file of callers) {
      const guarded =
        (validator !== undefined && file.code.includes(validator.name)) ||
        (file.code.includes("'https:'") && file.code.includes("'http:'"));
      expect(
        guarded,
        `${file.rel} calls shell.openExternal without going through the shared validator. One allowlist, one place (CLAUDE.md security rule 3: "Every IPC handler validates its input").`,
      ).toBe(true);
    }
  });
});

describe('the window cannot open links (security review, 2026-12-22)', () => {
  it('has no channel for it, and its window-open handler opens nothing', () => {
    const sources = readSources('src');
    expect(sources.some((file) => file.code.includes("'app:openExternal'"))).toBe(false);
    const security = sources.find((file) => file.rel === 'src/main/security.ts');
    expect(security?.code).toContain('setWindowOpenHandler');
    expect(/openExternal/.test(security?.code ?? '')).toBe(false);
  });
});
