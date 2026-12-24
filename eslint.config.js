/**
 * ESLint 9 flat config for belayterm.
 *
 * This file does two jobs:
 *   1. Ordinary TypeScript hygiene (type-aware, via @typescript-eslint).
 *   2. Mechanical enforcement of the parts of CLAUDE.md a linter can actually check:
 *        - "No `any` without a comment explaining why"  -> belayterm/no-unjustified-any
 *        - "Nothing in shared/ may import from main/ or renderer/" -> no-restricted-imports
 *        - "Renderer gets no Node and no filesystem"    -> no-restricted-imports
 *      Those three are architectural, not stylistic. They are errors, never warnings.
 *
 * Do not relax a rule in this file to make a build green. If a rule is wrong, change it in a
 * commit that says why, referencing the CLAUDE.md line it contradicts.
 */
import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import globals from 'globals';

/** Shortest comment that can plausibly explain *why* an `any` is there. */
const JUSTIFICATION_MIN_CHARS = 12;

/** Normalise a comment body: strip leading `*`/whitespace, collapse runs of whitespace. */
const commentText = (comment) =>
  comment.value
    .replace(/^[*\s]+/, '')
    .replace(/[*\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * CLAUDE.md bans `any` unless a comment explains why, which `@typescript-eslint/no-explicit-any`
 * cannot express (it is all-or-nothing). This rule reports every explicit `any` that does not
 * have a substantive comment on the same line or the line immediately above it.
 *
 * eslint-disable directives deliberately do NOT count as justification: a directive suppresses
 * this rule anyway, and letting it double as the explanation would make the escape hatch silent.
 */
const noUnjustifiedAny = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require a comment explaining why an explicit `any` is necessary (CLAUDE.md, Code conventions).',
    },
    schema: [],
    messages: {
      unjustifiedAny:
        'Explicit `any` needs a comment on this line or the line above explaining why it is necessary (CLAUDE.md: "No `any` without a comment explaining why"). Prefer `unknown` plus narrowing.',
    },
  },
  create(context) {
    const comments = context.sourceCode.getAllComments();
    return {
      TSAnyKeyword(node) {
        const line = node.loc.start.line;
        const justified = comments.some((comment) => {
          const text = commentText(comment);
          if (text.length < JUSTIFICATION_MIN_CHARS) return false;
          if (/^eslint-(disable|enable)/.test(text)) return false;
          const onSameLine = line >= comment.loc.start.line && line <= comment.loc.end.line;
          return onSameLine || comment.loc.end.line === line - 1;
        });
        if (!justified) context.report({ node, messageId: 'unjustifiedAny' });
      },
    };
  },
};

const belaytermPlugin = {
  meta: { name: 'belayterm-eslint-rules', version: '0.0.1' },
  rules: { 'no-unjustified-any': noUnjustifiedAny },
};

/** Import specifiers that would break the shared/ -> main|renderer boundary. */
const CROSS_LAYER_PATTERNS = [
  '**/main',
  '**/main/*',
  '**/main/**',
  '../main',
  '../main/*',
  '../../main/*',
  './main/*',
  '**/renderer',
  '**/renderer/*',
  '**/renderer/**',
  '../renderer',
  '../renderer/*',
  '../../renderer/*',
  './renderer/*',
  '@main/*',
  '@renderer/*',
];

/** Node surface the sandboxed renderer must never reach for. */
const NODE_SURFACE_PATTERNS = [
  'electron',
  'electron/*',
  'node:*',
  'fs',
  'fs/*',
  'path',
  'os',
  'child_process',
  'net',
  'tls',
  'dns',
  'crypto',
  'worker_threads',
  'ssh2',
  'ssh2/*',
];

export default [
  {
    ignores: [
      'dist/**',
      'release/**',
      'out/**',
      'build/**',
      'coverage/**',
      'node_modules/**',
      // Plain JavaScript run inside the UI-test container (test/e2e/run.mjs), outside the
      // TypeScript project, so the type-checked rules cannot read it.
      'test/e2e/**',
      // The same, run by the release workflow against an installed app (test/smoke).
      'test/smoke/**',
    ],
  },
  js.configs.recommended,
  ...tsPlugin.configs['flat/recommended-type-checked'],
  {
    name: 'belayterm/typescript',
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: {
        // Two projects: the renderer/shared/test program and the main-process program.
        // typescript-eslint picks whichever one includes the file being linted.
        project: ['./tsconfig.json', './tsconfig.main.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    linterOptions: {
      // A stale `eslint-disable` is a rule nobody is actually enforcing any more.
      reportUnusedDisableDirectives: 'error',
    },
    plugins: { belayterm: belaytermPlugin },
    rules: {
      // Replaced by belayterm/no-unjustified-any, which allows a *justified* any.
      '@typescript-eslint/no-explicit-any': 'off',
      'belayterm/no-unjustified-any': 'error',

      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      // An unawaited promise in the main process loses errors silently.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',

      // "No remote code." (CLAUDE.md security rule 4)
      'no-eval': 'error',
      'no-implied-eval': 'off',
      '@typescript-eslint/no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-script-url': 'error',

      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-console': 'off',
    },
  },
  {
    name: 'belayterm/shared-is-environment-free',
    files: ['src/shared/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: CROSS_LAYER_PATTERNS,
              message:
                'src/shared/ is the IPC contract and must not import from main/ or renderer/ (CLAUDE.md, Code conventions). Move the shared piece into shared/, or keep the dependency on the layer that needs it.',
            },
            {
              group: ['electron', 'electron/*'],
              message:
                'src/shared/ is loaded on both sides of the sandbox boundary and must stay free of Electron. Keep Electron types in main/.',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'belayterm/renderer-has-no-node',
    files: ['src/renderer/**/*.ts', 'src/renderer/**/*.tsx'],
    languageOptions: { globals: globals.browser },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [...NODE_SURFACE_PATTERNS, ...CROSS_LAYER_PATTERNS.filter((p) => p.includes('main'))],
              message:
                'The renderer is sandboxed: contextIsolation on, nodeIntegration off, sandbox on (CLAUDE.md security rule 3). Reach main through the enumerated IPC surface in @shared/ipc instead.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'require', message: 'The renderer has no Node. Use the IPC surface.' },
        { name: 'process', message: 'The renderer has no Node. Platform info comes from app:getInfo.' },
        { name: '__dirname', message: 'The renderer has no filesystem.' },
      ],
    },
  },
  {
    name: 'belayterm/main-process',
    files: ['src/main/**/*.ts'],
    languageOptions: { globals: globals.node },
  },
  {
    name: 'belayterm/tests',
    files: ['test/**/*.ts'],
    languageOptions: { globals: globals.node },
    rules: {
      // Tests read source files and poke at loosely-typed module namespaces on purpose.
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      // `javascript:alert(1)` is the subject under test in test/fixtures/external-urls.ts, not
      // a script URL this code would ever navigate to. The rule stays on everywhere in src/.
      'no-script-url': 'off',
    },
  },
];
