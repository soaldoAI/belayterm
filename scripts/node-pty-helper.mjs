#!/usr/bin/env node
/**
 * Run after `npm install`: makes node-pty's macOS spawn-helper executable.
 *
 * node-pty 1.1.0's npm tarball ships prebuilds/darwin-{arm64,x64}/spawn-helper without its
 * execute bit, so every spawn on macOS fails with "posix_spawnp failed" (first CI run of the
 * terminal panel, 2026-12-26). electron-builder copies the mode it finds, so fixing it here
 * fixes the installed app too. Standard library only; touches nothing outside node-pty.
 */
import { chmodSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

for (const arch of ['darwin-arm64', 'darwin-x64']) {
  const helper = join('node_modules', 'node-pty', 'prebuilds', arch, 'spawn-helper');
  if (existsSync(helper)) chmodSync(helper, statSync(helper).mode | 0o755);
}
