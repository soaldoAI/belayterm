// The rules behind checking a paste first (owner 2026-12-26).
import { describe, expect, it } from 'vitest';

import { endsWithNewLine, needsCheck, pasteSize } from '../../src/renderer/paste-check';

describe('which pastes are checked', () => {
  it('checks every paste on "always", and only multi-line ones on "multi-line"', () => {
    expect(needsCheck('always', 'ls')).toBe(true);
    expect(needsCheck('multi-line', 'ls')).toBe(false);
    expect(needsCheck('multi-line', 'ls\nrm x')).toBe(true);
    expect(needsCheck('multi-line', 'ls\r')).toBe(true);
    expect(needsCheck('never', 'ls\nrm x')).toBe(false);
    // An empty paste has nothing to check.
    expect(needsCheck('always', '')).toBe(false);
  });
});

describe('what the note after a paste says', () => {
  it('gives a size, counting a final new line as part of the last line', () => {
    expect(pasteSize('x')).toBe('1 character');
    expect(pasteSize('hunter2')).toBe('7 characters');
    expect(pasteSize('a\nb')).toBe('2 lines');
    expect(pasteSize('a\r\nb\r\n')).toBe('2 lines');
    // Characters, not UTF-16 units: one emoji is one character.
    expect(pasteSize('🙂')).toBe('1 character');
  });

  it('spots a paste that a shell would run as soon as it lands', () => {
    expect(endsWithNewLine('make\n')).toBe(true);
    expect(endsWithNewLine('make\r')).toBe(true);
    expect(endsWithNewLine('make')).toBe(false);
  });
});
