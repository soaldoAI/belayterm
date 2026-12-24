# Phase 1 — file ownership

Three workstreams run in parallel. **Stay inside your own paths.** If you need a change
outside them, say so in your report rather than making it.

| Workstream | Owns | Must not touch |
|---|---|---|
| **main**   | `src/main/**`, `vite.config.ts`, `index.html` | `src/renderer/**`, `test/**`, `.github/**` |
| **ui**     | `src/renderer/**` | `src/main/**`, `test/**`, `.github/**`, `package.json` |
| **test**   | `test/**`, `vitest.config.ts`, `.github/workflows/**`, `eslint.config.js` | `src/**`, `package.json` |

**Owned by nobody — do not edit:** `src/shared/ipc.ts`, `package.json`, `tsconfig*.json`,
`CLAUDE.md`, `docs/DESIGN.md`. These are the contract. Report needed changes instead.

Phase 1 deliberately contains **no SSH and no tmux code**. It exists to prove the window,
the security posture, the menus and the three-platform packaging pipeline before anything
sensitive is written. Resist adding features.
