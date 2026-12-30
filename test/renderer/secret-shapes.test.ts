// What sets off the warning before a paste to an AI agent (RTM F-93). Every sample is made up,
// and put together here so that no scanner takes this file for a leak.
import { describe, expect, it } from 'vitest';

import { redact } from '../../src/main/redact';
import { secretIn } from '../../src/renderer/secret-shapes';

const run = (length: number): string => 'a1B2c3D4e5F6g7H8i9J0'.repeat(4).slice(0, length);

const TOKENS = [
  `AKIA${'ABCDEFGHIJKLMNOP'}`,
  `ghp_${run(36)}`,
  `github_pat_${run(40)}`,
  `glpat-${run(20)}`,
  `xoxb-${run(24)}`,
  `sk-${run(40)}`,
  `AIza${run(35)}`,
  `sk_test_${run(24)}`,
  `eyJ${run(12)}.${run(12)}.${run(12)}`,
  `npm_${run(36)}`,
  `Authorization: Bearer ${run(30)}`,
];

describe('what looks like a secret', () => {
  it.each(TOKENS)('a token, alone or in a sentence, and main blanks it too: %#', (token) => {
    expect(secretIn(token)).toBe('token');
    expect(secretIn(`use ${token} for the tests`)).toBe('token');
    expect(redact(token)).not.toContain(token);
  });

  it('a private key, even cut off', () => {
    expect(secretIn(`-----BEGIN OPENSSH ${'PRIVATE KEY'}-----\nb3Bl`)).toBe('private-key');
    expect(secretIn(`-----BEGIN ${'PRIVATE KEY'}-----`)).toBe('private-key');
  });

  it.each([
    'DB_PASSWORD=hunter2',
    'PORT=80\nexport API_KEY="abcdef"\nDEBUG=1',
    'password: hunter2hunter2',
    'postgres://alice:hunter2@db.example.com/shop',
  ])('a password: %s', (text) => {
    expect(secretIn(text)).toBe('password');
    expect(redact(text)).not.toContain(text);
  });
});

describe('what does not, so the warning keeps its meaning', () => {
  it.each([
    '',
    'fix the token: refresh is broken',
    'The password: must be at least eight characters',
    'const token = getToken();',
    'password = os.environ["DB_PASSWORD"]',
    'API_KEY=$API_KEY',
    'npm test -- --run sk-learn',
    'https://example.com/a?b=c',
    'commit 98153c0539501c76b16b5854de06df5e1bad1c3d',
  ])('%s', (text) => {
    expect(secretIn(text)).toBeNull();
  });
});
