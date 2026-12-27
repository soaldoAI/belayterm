/**
 * Repository hygiene that is cheap to check and expensive to get wrong.
 *
 * CLAUDE.md security rule 1 — "Never write a private key, passphrase or password to disk" — has
 * an obvious corollary: never commit one either. Rule 4 and the Phase 1 ownership note add a
 * second: the release pipeline must not acquire a secret without the owner deciding to add one.
 *
 * This file skips itself when scanning, since it necessarily contains the patterns it looks for.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { REPO_ROOT, listFiles, readSources, repoPath } from './helpers/source';

const SELF = relative(REPO_ROOT, fileURLToPath(import.meta.url)).split(sep).join('/');

const scanned = [
  ...readSources('src', ['.ts', '.tsx', '.css', '.html']),
  ...readSources('test', ['.ts', '.md']),
  ...readSources('docs', ['.md']),
  ...readSources('.github', ['.yml', '.yaml']),
].filter((file) => file.rel !== SELF);

describe('committed secrets', () => {
  it('finds no private key material', () => {
    const needles = [
      `BEGIN ${'OPENSSH'} PRIVATE KEY`,
      `BEGIN ${'RSA'} PRIVATE KEY`,
      `BEGIN ${'EC'} PRIVATE KEY`,
      `BEGIN ${'DSA'} PRIVATE KEY`,
      `BEGIN ${'PGP'} PRIVATE KEY`,
      `BEGIN ${'PRIVATE'} KEY`,
      `ssh-rsa ${'AAAA'}`,
      `ssh-ed25519 ${'AAAA'}`,
    ];
    for (const file of scanned) {
      for (const needle of needles) {
        expect(file.text.includes(needle), `${file.rel} contains "${needle}"`).toBe(false);
      }
    }
  });

  it('has a gitignore that covers key-shaped files', () => {
    const gitignore = readFileSync(repoPath('.gitignore'), 'utf8');
    for (const pattern of ['*.pem', '*.key', 'id_*', '.env']) {
      expect(gitignore, `.gitignore should ignore ${pattern}`).toContain(pattern);
    }
  });
});

describe('test fixtures', () => {
  /** example.com and 10.0.0.x only — CLAUDE.md, Code conventions. */
  const ALLOWED_HOSTS =
    /^(?:(?:[a-z0-9-]+\.)*example\.(?:com|org|net)|[a-z0-9-]+\.invalid|localhost|127\.0\.0\.1|\[::1\]|10\.0\.0\.\d{1,3})(?::\d+)?$/i;

  it('name no host but the documented placeholders', () => {
    const testFiles = readSources('test', ['.ts', '.md']).filter((file) => file.rel !== SELF);
    for (const file of testFiles) {
      // A bracketed IPv6 host (`[::1]`) is read whole, so its `]` does not cut it short.
      const hosts = [...file.text.matchAll(/\b(?:https?|wss?|ssh|ftp):\/\/((?:[^/\s'"`)\]@]*@)?\[[^\]\s]*\](?::\d+)?|[^/\s'"`)\]]+)/gi)].map(
        (match) => (match[1] ?? '').replace(/^[^@]*@/, ''),
      );
      for (const host of hosts) {
        expect(
          ALLOWED_HOSTS.test(host),
          `${file.rel} names the host "${host}". Fixtures use example.com, 10.0.0.x and alice — never a real host from anyone's fleet.`,
        ).toBe(true);
      }
    }
  });

  it('leave no focused test behind', () => {
    for (const file of listFiles('test', ['.test.ts'])) {
      const rel = relative(REPO_ROOT, file).split(sep).join('/');
      if (rel === SELF) continue;
      expect(
        /\b(?:describe|it|test)\s*\.\s*only\b/.test(readFileSync(file, 'utf8')),
        `${rel} has a focused test, which silently skips everything else in the file`,
      ).toBe(false);
    }
  });
});

describe('CI workflows', () => {
  const workflows = listFiles('.github/workflows', ['.yml', '.yaml']);

  it('exist', () => {
    expect(workflows.length, 'no workflows in .github/workflows').toBeGreaterThan(0);
  });

  it('reference no secret but GITHUB_TOKEN', () => {
    for (const workflow of workflows) {
      const rel = relative(REPO_ROOT, workflow).split(sep).join('/');
      const used = [...readFileSync(workflow, 'utf8').matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map(
        (match) => match[1] ?? '',
      );
      for (const secret of used) {
        expect(
          secret,
          `${rel} uses secrets.${secret}. Code signing and any other credential is the repository owner's decision, not the test workstream's (Phase 1 brief).`,
        ).toBe('GITHUB_TOKEN');
      }
    }
  });

  it('do not silently skip the security-relevant steps', () => {
    // `continue-on-error` on typecheck/lint/test would turn a red build into a green one.
    for (const workflow of workflows) {
      const rel = relative(REPO_ROOT, workflow).split(sep).join('/');
      const text = readFileSync(workflow, 'utf8');
      for (const match of text.matchAll(/^\s*- name: (.+)$/gm)) {
        const name = (match[1] ?? '').toLowerCase();
        if (!/typecheck|lint|^test|\btest\b|build/.test(name)) continue;
        const after = text.slice((match.index ?? 0) + match[0].length);
        const nextStep = after.search(/^\s*- name:/m);
        const body = nextStep === -1 ? after : after.slice(0, nextStep);
        expect(
          /continue-on-error:\s*true/.test(body),
          `${rel}: step "${match[1] ?? ''}" is allowed to fail, so a red build would look green`,
        ).toBe(false);
      }
    }
  });
});

describe('the design documents the tests depend on', () => {
  it('are present', () => {
    for (const doc of ['CLAUDE.md', 'docs/DESIGN.md', 'docs/PHASE1-OWNERSHIP.md']) {
      expect(existsSync(repoPath(doc)), `${doc} is missing`).toBe(true);
    }
  });
});

/*
 * Before the repository went public (2026-12-24, owner's request): no real address or person
 * in ANY committed text file, not only in test fixtures. Every file git tracks is read, so a
 * README, a script or a workflow is held to it too.
 */
describe('every committed file', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((rel) => rel !== '' && rel !== SELF && rel !== 'package-lock.json' && existsSync(repoPath(rel)))
    .map((rel) => ({ rel, buffer: readFileSync(repoPath(rel)) }))
    // Text only: a NUL in the first 8 KiB is how git itself spots a binary file.
    .filter((file) => !file.buffer.subarray(0, 8192).includes(0))
    .map((file) => ({ rel: file.rel, text: file.buffer.toString('utf8') }));

  /** Private (RFC 1918), loopback, link-local, unspecified, broadcast and documentation ranges. */
  const NOT_PUBLIC = /^(?:10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|255\.)/;

  it('holds no public IP address', () => {
    for (const file of tracked) {
      for (const match of file.text.matchAll(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g)) {
        const octets = match[0].split('.').map(Number);
        if (octets.some((octet) => octet > 255) || NOT_PUBLIC.test(match[0])) continue;
        expect.fail(`${file.rel} holds a public IP address (${match[0]})`);
      }
    }
  });

  it('holds no email address but placeholders and the project bots', () => {
    const allowed = /@(?:(?:[a-z0-9-]+\.)*example\.(?:com|org|net)|[a-z0-9.-]+\.invalid|users\.noreply\.github\.com|anthropic\.com)$/i;
    for (const file of tracked) {
      for (const match of file.text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g)) {
        expect(allowed.test(match[0]), `${file.rel} holds an email address (${match[0]})`).toBe(true);
      }
    }
  });
});
