// Which links a session printed, as main records them for attach:openLink (owner 2026-12-26).
import { describe, expect, it } from 'vitest';

import { MAX_SEEN_LINKS, SeenLinks } from '../../src/main/seen-links';
import { findLinks } from '../../src/shared/links';

const bytes = (text: string): Buffer => Buffer.from(text, 'utf8');

describe('findLinks', () => {
  it('finds http and https links, trimming what ends the sentence', () => {
    expect(findLinks('see https://example.com/a. and (http://10.0.0.5:8080/x), or "https://example.com/q?a=1&b=2"').map((link) => link.url)).toEqual([
      'https://example.com/a',
      'http://10.0.0.5:8080/x',
      'https://example.com/q?a=1&b=2',
    ]);
  });

  it('keeps a bracket the link itself opened', () => {
    expect(findLinks('https://example.com/wiki/Tmux_(software)')[0]?.url).toBe('https://example.com/wiki/Tmux_(software)');
  });

  it('finds no other scheme, no bare scheme, and nothing over 2048 characters', () => {
    expect(findLinks('file:///etc/passwd javascript:alert(1) ftp://example.com https://')).toEqual([]);
    expect(findLinks(`https://example.com/${'a'.repeat(2048)}`)).toEqual([]);
  });
});

describe('SeenLinks', () => {
  it('records a plain link, and only for its own attachment', () => {
    const seen = new SeenLinks();
    seen.record('A1', '@0', bytes('Visit https://example.com/login to sign in\r\n'));
    expect(seen.saw('A1', 'https://example.com/login')).toBe(true);
    expect(seen.saw('A2', 'https://example.com/login')).toBe(false);
    expect(seen.saw('A1', 'https://example.com/other')).toBe(false);
  });

  it('sees a link through colour codes, and the target of an OSC 8 hyperlink', () => {
    const seen = new SeenLinks();
    seen.record('A1', '@0', bytes('\u001b[1m\u001b[34mhttps://example.com/blue\u001b[0m\r\n'));
    seen.record('A1', '@0', bytes('\u001b]8;;https://example.com/hidden-target\u001b\\click here\u001b]8;;\u001b\\'));
    expect(seen.saw('A1', 'https://example.com/blue')).toBe(true);
    expect(seen.saw('A1', 'https://example.com/hidden-target')).toBe(true);
  });

  it('sees a link split between two chunks, even inside a multi-byte character', () => {
    const seen = new SeenLinks();
    const text = bytes('→ https://example.com/café/x\r\n');
    seen.record('A1', '@0', text.subarray(0, 20));
    seen.record('A1', '@0', text.subarray(20));
    expect(seen.saw('A1', 'https://example.com/café/x')).toBe(true);
  });

  it("does not join two windows' output into a link neither printed", () => {
    const seen = new SeenLinks();
    seen.record('A1', '@0', bytes('https://'));
    seen.record('A1', '@1', bytes('example.com/joined'));
    expect(seen.saw('A1', 'https://example.com/joined')).toBe(false);
  });

  it('keeps only the most recent links, and forgets an attachment when it ends', () => {
    const seen = new SeenLinks();
    for (let i = 0; i <= MAX_SEEN_LINKS; i += 1) seen.record('A1', '@0', bytes(`https://example.com/${String(i)}\r\n`));
    expect(seen.saw('A1', 'https://example.com/0')).toBe(false);
    expect(seen.saw('A1', `https://example.com/${String(MAX_SEEN_LINKS)}`)).toBe(true);
    seen.forget('A1');
    expect(seen.saw('A1', `https://example.com/${String(MAX_SEEN_LINKS)}`)).toBe(false);
  });
});
