/**
 * The lint rules that encode architecture actually fire.
 *
 * `eslint.config.js` claims to enforce two CLAUDE.md rules mechanically: no `any` without a
 * justification, and nothing in `src/shared/` importing from `main/` or `renderer/`. A typo in a
 * glob would make either of them silently enforce nothing — the config would still load, lint
 * would still pass, and the guarantee would be gone. So the rules are tested like any other code.
 *
 * ESLint is run through its Node API on *injected* source: the content below is never written to
 * disk, only linted as if it were the named file. The file paths must be real so that
 * typescript-eslint can find them in a tsconfig project.
 */
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

import { repoPath } from '../helpers/source';

let eslint: ESLint;

beforeAll(() => {
  // typescript-eslint turns on "single run" when it sees CI=true: it assumes no file changes
  // and type-checks files as they are on disk, so the injected code below was never linted and
  // three rules looked dead — on CI only (first run on GitHub, all three platforms). These
  // tests lint text that is not on disk, which is exactly what single run rules out.
  process.env['TSESTREE_SINGLE_RUN'] = 'false';
  eslint = new ESLint({ cwd: repoPath() });
});

async function messagesFor(code: string, filePath: string) {
  const results = await eslint.lintText(code, { filePath: repoPath(filePath) });
  return results[0]?.messages ?? [];
}

async function ruleIdsFor(code: string, filePath: string): Promise<string[]> {
  return (await messagesFor(code, filePath)).map((message) => message.ruleId ?? '(no rule id)');
}

describe('the shared/ boundary rule', () => {
  it('rejects an import from main/', async () => {
    const ids = await ruleIdsFor(
      "import { createWindow } from '../main/window';\nexport const probe = createWindow;\n",
      'src/shared/ipc.ts',
    );
    expect(ids, 'shared/ importing main/ must be an error').toContain('no-restricted-imports');
  });

  it('rejects an import from renderer/', async () => {
    const ids = await ruleIdsFor(
      "import type { Row } from '../renderer/types';\nexport type Probe = Row;\n",
      'src/shared/ipc.ts',
    );
    expect(ids, 'a type-only import still couples the layers').toContain('no-restricted-imports');
  });

  it('rejects an import of electron', async () => {
    const ids = await ruleIdsFor(
      "import { app } from 'electron';\nexport const probe = app;\n",
      'src/shared/ipc.ts',
    );
    expect(ids).toContain('no-restricted-imports');
  });

  it('allows an import from within shared/', async () => {
    const ids = await ruleIdsFor(
      "import type { AppInfo } from './ipc';\nexport type Probe = AppInfo;\n",
      'src/shared/ipc.ts',
    );
    expect(ids, 'the rule must not fire on legitimate intra-layer imports').not.toContain(
      'no-restricted-imports',
    );
  });
});

describe('the renderer sandbox rule', () => {
  it('rejects reaching for electron', async () => {
    const ids = await ruleIdsFor(
      "import { ipcRenderer } from 'electron';\nexport const probe = ipcRenderer;\n",
      'src/renderer/types.ts',
    );
    expect(ids, 'the renderer has no Node (CLAUDE.md security rule 3)').toContain(
      'no-restricted-imports',
    );
  });

  it('rejects reaching for a node builtin', async () => {
    const ids = await ruleIdsFor(
      "import { readFileSync } from 'node:fs';\nexport const probe = readFileSync;\n",
      'src/renderer/types.ts',
    );
    expect(ids).toContain('no-restricted-imports');
  });

  it('allows the shared contract', async () => {
    const ids = await ruleIdsFor(
      "import type { AppInfo } from '@shared/ipc';\nexport type Probe = AppInfo;\n",
      'src/renderer/types.ts',
    );
    expect(ids).not.toContain('no-restricted-imports');
  });
});

describe('the justified-any rule', () => {
  it('rejects a bare any', async () => {
    const ids = await ruleIdsFor('export const probe = (value: any): void => void value;\n', 'src/main/env.ts');
    expect(ids).toContain('belayterm/no-unjustified-any');
  });

  it('accepts an any with a comment above it explaining why', async () => {
    const code = [
      '// tmux control-mode payloads are untyped until the parser lands in Phase 4.',
      'export const probe = (value: any): void => void value;',
      '',
    ].join('\n');
    expect(await ruleIdsFor(code, 'src/main/env.ts')).not.toContain('belayterm/no-unjustified-any');
  });

  it('does not accept a bare eslint-disable as the explanation', async () => {
    const code = [
      '/* eslint-disable-next-line belayterm/no-unjustified-any */',
      'export const probe = (value: any): void => void value;',
      '',
    ].join('\n');
    // The directive suppresses the report, so no rule id appears either way. What this asserts
    // is that the directive was *used* — the rule did fire underneath it. ESLint reports an
    // unused directive as an error of its own (linterOptions.reportUnusedDisableDirectives), so
    // if the comment had counted as the justification, that error would be here.
    const messages = await messagesFor(code, 'src/main/env.ts');
    expect(
      messages.map((message) => message.message).filter((text) => /unused eslint-disable/i.test(text)),
      'a bare disable directive must not double as the justification',
    ).toEqual([]);
  });
});
