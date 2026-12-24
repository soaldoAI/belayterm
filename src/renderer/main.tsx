/**
 * Renderer entry point. `index.html` and `vite.config.ts` (owned by the main workstream)
 * point here, and expect to find a `<div id="root">` to mount into.
 *
 * Nothing privileged happens in this file, or anywhere else under `src/renderer/**`: there is
 * no Node, no `fs` and no `process` here by design (CLAUDE.md security rule 3). Everything
 * that needs the outside world goes through `window.belayterm`, via `api/bridge.ts`.
 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Bundled faces (docs/UI-PHASE4-BRIEF.md): Vite copies the woff2 files into the build, so they
// load from app://belayterm under font-src 'self'. Nothing is fetched from anywhere else.
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import '@xterm/xterm/css/xterm.css';
import { App } from './App';
import { installStyleNonce } from './terminal/styleNonce';
import './styles/global.css';

// Before anything can create a <style> element: xterm.js makes its own (csp.ts, `styleNonce`).
installStyleNonce(document);

const container = document.getElementById('root');

if (container === null) {
  // Louder than a blank window: a missing mount point is a build/packaging fault, and a
  // silent white rectangle is how that gets mistaken for a hung SSH connection.
  throw new Error('belayterm: no #root element in index.html — the renderer cannot mount.');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
