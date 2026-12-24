/**
 * The security posture, as executable assertions.
 *
 * CLAUDE.md security rule 3 and DESIGN.md §6 fix three BrowserWindow settings and demand a
 * strict CSP. Those are exactly the decisions that get quietly relaxed later to make something
 * convenient work — a devtools extension, an inline script, a CDN font. This file exists so that
 * relaxing one breaks the build instead of being discovered during an incident.
 *
 * The window settings are asserted from the source, because creating a BrowserWindow needs a
 * real Electron process. The CSP is asserted by calling the real policy builder, because it is a
 * pure function and a string that was never generated proves nothing.
 */
import { existsSync, readFileSync } from 'node:fs';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import {
  callSafely,
  exportedFunctions,
  loadMainModules,
  type MainExport,
} from '../helpers/main-modules';
import { joinCode, objectLiteralsFor, readSources, repoPath, setsProperty } from '../helpers/source';

vi.mock('electron', async () => (await import('../helpers/electron-mock')).electronMock());

const mainSources = readSources('src/main');
const mainCode = joinCode(mainSources);

const indexHtmlPath = repoPath('index.html');
const indexHtml = existsSync(indexHtmlPath) ? readFileSync(indexHtmlPath, 'utf8') : '';

interface Policy {
  readonly label: string;
  readonly policy: string;
}

/** Source expressions that keep the renderer inside the app bundle. */
const LOCAL_SOURCE_EXPRESSIONS = new Set([
  "'self'",
  "'none'",
  "'report-sample'",
  'data:',
  'blob:',
  'filesystem:',
  'file:',
]);

/** The Vite dev server, and nothing else, may appear in the development policy. */
const LOOPBACK = /^(ws|wss|http|https):\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/?$/i;

function directiveValues(policy: string, directive: string): string[] | null {
  for (const part of policy.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens[0]?.toLowerCase() === directive) return tokens.slice(1);
  }
  return null;
}

function allValues(policy: string): string[] {
  return policy
    .split(';')
    .flatMap((part) => part.trim().split(/\s+/).filter(Boolean).slice(1));
}

function nonLocalSources(policy: string): string[] {
  return allValues(policy).filter((token) => {
    const lower = token.toLowerCase();
    if (LOCAL_SOURCE_EXPRESSIONS.has(lower)) return false;
    if (/^'(nonce|sha256|sha384|sha512)-/.test(lower)) return false;
    if (lower.startsWith("'unsafe")) return false; // the unsafe-* assertions cover these
    if (lower === "'strict-dynamic'") return false;
    return true;
  });
}

let policies: Policy[] = [];
let builder: MainExport | undefined;

beforeAll(async () => {
  const { modules } = await loadMainModules();
  builder = exportedFunctions(modules).find((candidate) => {
    if (!/csp|policy/i.test(candidate.name)) return false;
    const result = callSafely(candidate.fn, ['production']);
    return result.ok && typeof result.value === 'string' && result.value.includes('default-src');
  });

  const collected: Policy[] = [];
  if (builder !== undefined) {
    const production = callSafely(builder.fn, ['production']);
    const development = callSafely(builder.fn, [
      'development',
      { devServerOrigin: 'http://localhost:5173' },
    ]);
    if (production.ok && typeof production.value === 'string') {
      collected.push({ label: `${builder.name}('production')`, policy: production.value });
    }
    if (development.ok && typeof development.value === 'string') {
      collected.push({ label: `${builder.name}('development')`, policy: development.value });
    }
  }

  const metaPattern =
    /<meta[^>]+http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*content\s*=\s*["']([^"']+)["']/gi;
  for (const match of indexHtml.matchAll(metaPattern)) {
    collected.push({ label: 'index.html <meta>', policy: match[1] ?? '' });
  }

  policies = collected;
});

describe('BrowserWindow web preferences', () => {
  it('has main-process sources to inspect', () => {
    expect(
      mainSources.length,
      'src/main/ is empty or missing, so the security posture cannot be verified. This fails until the main workstream lands its files.',
    ).toBeGreaterThan(0);
  });

  it('creates at least one window', () => {
    expect(
      /new\s+BrowserWindow\s*\(/.test(mainCode),
      'nothing in src/main creates a BrowserWindow, so contextIsolation/nodeIntegration/sandbox are not set anywhere. DESIGN.md §8 makes "the window" a Phase 1 outcome.',
    ).toBe(true);
  });

  it('sets contextIsolation: true and never false', () => {
    expect(setsProperty(mainCode, 'contextIsolation', 'true')).toBe(true);
    expect(
      setsProperty(mainCode, 'contextIsolation', 'false'),
      'contextIsolation must never be false (CLAUDE.md security rule 3)',
    ).toBe(false);
  });

  it('sets nodeIntegration: false and never true', () => {
    expect(setsProperty(mainCode, 'nodeIntegration', 'false')).toBe(true);
    expect(
      setsProperty(mainCode, 'nodeIntegration', 'true'),
      'nodeIntegration must never be true — a renderer compromise would then yield the keys to the fleet (DESIGN.md §3)',
    ).toBe(false);
  });

  it('sets sandbox: true and never false', () => {
    expect(setsProperty(mainCode, 'sandbox', 'true')).toBe(true);
    expect(
      setsProperty(mainCode, 'sandbox', 'false'),
      'sandbox must never be false (CLAUDE.md security rule 3)',
    ).toBe(false);
  });

  it('enables no setting that reopens the sandbox', () => {
    const forbidden: readonly (readonly [string, 'true' | 'false'])[] = [
      ['webSecurity', 'false'],
      ['allowRunningInsecureContent', 'true'],
      ['experimentalFeatures', 'true'],
      ['nodeIntegrationInWorker', 'true'],
      ['nodeIntegrationInSubFrames', 'true'],
      ['enableRemoteModule', 'true'],
      ['allowFileAccessFromFileUrls', 'true'],
      ['webviewTag', 'true'],
    ];
    for (const [key, value] of forbidden) {
      expect(setsProperty(mainCode, key, value), `${key}: ${value} is not acceptable`).toBe(false);
    }
  });

  it('spells the preferences out on every window it creates', () => {
    for (const file of mainSources) {
      const windows = (file.code.match(/new\s+BrowserWindow\s*\(/g) ?? []).length;
      if (windows === 0) continue;
      const blocks = objectLiteralsFor(file.code, 'webPreferences');
      expect(
        blocks.length,
        `${file.rel} creates ${windows} BrowserWindow(s) but has ${blocks.length} inline webPreferences block(s). Relying on Electron's defaults, or hiding the settings behind a spread, means the next reader cannot see the posture.`,
      ).toBeGreaterThanOrEqual(windows);
      for (const block of blocks) {
        expect(setsProperty(block, 'contextIsolation', 'true'), `${file.rel}: ${block}`).toBe(true);
        expect(setsProperty(block, 'nodeIntegration', 'false'), `${file.rel}: ${block}`).toBe(true);
        expect(setsProperty(block, 'sandbox', 'true'), `${file.rel}: ${block}`).toBe(true);
      }
    }
  });
});

describe('content security policy', () => {
  it('is produced by something in src/main', () => {
    expect(
      policies.map((entry) => entry.label),
      'no Content-Security-Policy could be generated from src/main/** or found in index.html. DESIGN.md §8 lists "strict CSP" as a Phase 1 outcome.',
    ).not.toEqual([]);
  });

  it('declares default-src in every mode', () => {
    for (const { label, policy } of policies) {
      expect(directiveValues(policy, 'default-src'), `${label}: ${policy}`).not.toBeNull();
    }
  });

  it('contains no unsafe-eval in any mode', () => {
    for (const { label, policy } of policies) {
      expect(
        /unsafe-eval/i.test(policy),
        `${label} allows eval. "No remote code" (CLAUDE.md security rule 4) is meaningless if the page can eval a string, and a terminal-shaped app is the worst place to be able to.`,
      ).toBe(false);
    }
  });

  it('names no remote origin in any mode', () => {
    for (const { label, policy } of policies) {
      const remote = nonLocalSources(policy).filter((token) => !LOOPBACK.test(token));
      expect(
        remote,
        `${label} names a remote source expression. The renderer loads only what we ship: no CDN, no font host, no telemetry endpoint (CLAUDE.md security rules 1 and 4).`,
      ).toEqual([]);
    }
  });

  it('allows the dev server only in development, and only on loopback', () => {
    for (const { label, policy } of policies) {
      const nonLocal = nonLocalSources(policy);
      if (label.includes('development')) {
        for (const token of nonLocal) {
          expect(LOOPBACK.test(token), `${label}: ${token} is not a loopback origin`).toBe(true);
        }
      } else {
        expect(
          nonLocal,
          `${label} is not the development policy and must name nothing but 'self'/'none'/data:`,
        ).toEqual([]);
      }
    }
  });

  it('allows inline script only in development', () => {
    // @vitejs/plugin-react injects the Fast Refresh preamble inline, so the dev policy needs
    // 'unsafe-inline'. The assertion that matters is that the relaxation never reaches a build.
    for (const { label, policy } of policies) {
      if (label.includes('development')) continue;
      const scriptSrc =
        directiveValues(policy, 'script-src') ?? directiveValues(policy, 'default-src') ?? [];
      expect(
        scriptSrc.map((token) => token.toLowerCase()),
        `${label} allows inline script. The production bundle is an external module script, so this is not needed; use a hash or a nonce if it ever is.`,
      ).not.toContain("'unsafe-inline'");
    }
  });

  it('allows inline style ATTRIBUTES only — never inline <style> elements — in a build', () => {
    // xterm.js's DOM renderer colours 24-bit and contrast-lifted cells with style="…"
    // (src/main/csp.ts says why). That relaxation must not spread to <style> elements, which
    // stay under style-src and its per-load nonce.
    for (const { label, policy } of policies) {
      if (label.includes('development')) continue;
      expect(directiveValues(policy, 'style-src-attr'), label).toEqual(["'unsafe-inline'"]);
      expect(directiveValues(policy, 'style-src-elem'), `${label} must not set style-src-elem`).toBeNull();
      const styleSrc = (directiveValues(policy, 'style-src') ?? []).map((token) => token.toLowerCase());
      expect(styleSrc, `${label} allows inline <style>`).not.toContain("'unsafe-inline'");
      expect(styleSrc, `${label} allows hashed inline styles`).not.toContain("'unsafe-hashes'");
    }
  });

  it('relaxes nothing in development beyond inline script/style and the HMR socket', () => {
    const development = policies.find((entry) => entry.label.includes('development'));
    const production = policies.find((entry) => entry.label.includes('production'));
    if (development === undefined || production === undefined) return;
    const productionTokens = new Set(allValues(production.policy).map((t) => t.toLowerCase()));
    const added = allValues(development.policy)
      .map((token) => token.toLowerCase())
      .filter((token) => !productionTokens.has(token));
    for (const token of added) {
      expect(
        token === "'unsafe-inline'" || LOOPBACK.test(token),
        `development adds ${token} to the policy; only inline script/style and a loopback HMR origin are justified`,
      ).toBe(true);
    }
  });
});

describe('navigation and new windows', () => {
  it('denies window.open by default', () => {
    expect(
      /setWindowOpenHandler/.test(mainCode),
      'main must call setWindowOpenHandler and deny by default; otherwise the renderer can open an arbitrary Electron window, bypassing the openExternal scheme check',
    ).toBe(true);
  });

  it('guards navigation away from the app', () => {
    expect(
      /will-navigate/.test(mainCode),
      "main must handle 'will-navigate' so a compromised renderer cannot navigate the privileged window to a remote origin",
    ).toBe(true);
  });
});

describe('the renderer entry point', () => {
  it('loads no remote script or stylesheet', () => {
    const remoteAssets = [
      ...indexHtml.matchAll(/(?:src|href)\s*=\s*["'](?:https?:)?\/\/[^"']*/gi),
    ].map((match) => match[0]);
    expect(
      remoteAssets,
      'index.html references a remote origin. "No remote code. No CDN script tags." (CLAUDE.md security rule 4)',
    ).toEqual([]);
  });
});
