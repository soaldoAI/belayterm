/**
 * Loads the real main-process modules so tests can call the real functions.
 *
 * Phase 1's two genuinely testable behaviours — the CSP string and the external-URL allowlist —
 * are pure functions living somewhere in `src/main/`. Rather than hard-coding their file paths
 * and names (which would make this suite brittle while the main workstream is still moving),
 * every module is imported and the function is *discovered*. If it cannot be found, the test
 * fails with a message naming what it looked for. It never passes by default.
 *
 * The caller must mock `electron` itself — `vi.mock` is per test file:
 *
 *   vi.mock('electron', async () => (await import('../helpers/electron-mock')).electronMock());
 */
import { relative, sep } from 'node:path';

import { REPO_ROOT, listFiles } from './source';

export interface MainModule {
  readonly rel: string;
  readonly exports: Readonly<Record<string, unknown>>;
}

export interface MainExport {
  readonly rel: string;
  readonly name: string;
  readonly fn: (...args: unknown[]) => unknown;
}

export interface LoadedMain {
  readonly modules: readonly MainModule[];
  /** Modules that threw on import. Reported, not asserted: see the note in the test files. */
  readonly failed: readonly { rel: string; reason: string }[];
}

export async function loadMainModules(): Promise<LoadedMain> {
  const modules: MainModule[] = [];
  const failed: { rel: string; reason: string }[] = [];

  for (const abs of listFiles('src/main', ['.ts'])) {
    const rel = relative(REPO_ROOT, abs).split(sep).join('/');
    try {
      const namespace: unknown = await import(/* @vite-ignore */ abs);
      modules.push({ rel, exports: namespace as Record<string, unknown> });
    } catch (error) {
      failed.push({ rel, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  return { modules, failed };
}

/** Every exported function across the loaded modules. */
export function exportedFunctions(modules: readonly MainModule[]): MainExport[] {
  const functions: MainExport[] = [];
  for (const module of modules) {
    for (const [name, value] of Object.entries(module.exports)) {
      if (typeof value === 'function') {
        functions.push({ rel: module.rel, name, fn: value as (...args: unknown[]) => unknown });
      }
    }
  }
  return functions;
}

/** Call a function, reporting a throw as a value rather than letting it escape. */
export function callSafely(
  fn: (...args: unknown[]) => unknown,
  args: readonly unknown[],
): { ok: true; value: unknown } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: fn(...args) };
  } catch (error) {
    return { ok: false, error };
  }
}
