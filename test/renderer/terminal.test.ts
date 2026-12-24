/**
 * The terminal's supporting pieces (phase 4): the theme derived from the design tokens, the
 * per-tab byte feed, and the style nonce hand-off. xterm.js itself is exercised by the UI test.
 */
import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { MAX_PENDING_BYTES, TerminalFeed } from '../../src/renderer/terminal/feed';
import { installStyleNonce, styleNonceOf } from '../../src/renderer/terminal/styleNonce';
import { MINIMUM_CONTRAST_RATIO, TERMINAL_TOKENS, terminalTheme } from '../../src/renderer/terminal/theme';
import { repoPath } from '../helpers/source';

/* ------------------------------------------------------------------ *
 * Theme
 * ------------------------------------------------------------------ */

const TOKENS_CSS = readFileSync(repoPath('src', 'renderer', 'styles', 'tokens.css'), 'utf8');

/** The custom properties declared in the block that starts at `selector`. */
function block(selector: string): Map<string, string> {
  const start = TOKENS_CSS.indexOf(selector);
  if (start === -1) throw new Error(`tokens.css has no ${selector}`);
  const open = TOKENS_CSS.indexOf('{', start);
  let depth = 0;
  let end = open;
  for (let index = open; index < TOKENS_CSS.length; index += 1) {
    if (TOKENS_CSS[index] === '{') depth += 1;
    if (TOKENS_CSS[index] === '}') depth -= 1;
    if (depth === 0) {
      end = index;
      break;
    }
  }
  const body = TOKENS_CSS.slice(open + 1, end).replace(/\/\*[\s\S]*?\*\//g, '');
  return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1] ?? '', (match[2] ?? '').trim()]));
}

const LIGHT = block(':root {');
const DARK_MEDIA = block(':root:not([data-theme="light"])');
const DARK_FORCED = block(':root[data-theme="dark"]');

function luminance(hex: string): number {
  const channel = (offset: number): number => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

describe('the terminal theme', () => {
  it('reads every token it needs, in light and in both dark blocks', () => {
    for (const [name, tokens] of [
      ['light', LIGHT],
      ['dark (system)', DARK_MEDIA],
      ['dark (chosen)', DARK_FORCED],
    ] as const) {
      for (const token of TERMINAL_TOKENS) {
        expect(tokens.get(token), `${token} in ${name}`).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
  });

  it('has identical terminal colours in the two dark blocks, so system-dark and chosen-dark match', () => {
    for (const token of TERMINAL_TOKENS) {
      expect(DARK_FORCED.get(token), token).toBe(DARK_MEDIA.get(token));
    }
  });

  it('takes background and foreground from the chrome\'s own tokens, so the terminal never clashes with it', () => {
    const theme = terminalTheme((name) => DARK_MEDIA.get(name) ?? '');
    expect(theme.background).toBe(DARK_MEDIA.get('--bt-terminal-bg'));
    expect(theme.foreground).toBe(DARK_MEDIA.get('--bt-text'));
    expect(theme.cursorAccent).toBe(theme.background);
    expect(theme.blue).toBe('#7aa2f7');
    expect(theme.brightWhite).toBe('#c0caf5');
  });

  it('flips with light and dark', () => {
    const light = terminalTheme((name) => LIGHT.get(name) ?? '');
    const dark = terminalTheme((name) => DARK_MEDIA.get(name) ?? '');
    expect(light.background).not.toBe(dark.background);
    expect(light.red).not.toBe(dark.red);
  });

  it('leaves out a token that is missing or not a plain colour, rather than passing it to xterm', () => {
    const theme = terminalTheme((name) => (name === '--bt-text' ? 'red; background: url(x)' : name === '--bt-term-ansi-1' ? '' : '#123456'));
    expect(theme.foreground).toBeUndefined();
    expect(theme.red).toBeUndefined();
    expect(theme.green).toBe('#123456');
  });

  it('reads text at AAA contrast against the terminal background, in both themes', () => {
    for (const tokens of [LIGHT, DARK_MEDIA]) {
      expect(contrast(tokens.get('--bt-text') ?? '', tokens.get('--bt-terminal-bg') ?? '')).toBeGreaterThanOrEqual(7);
    }
  });

  /*
   * The re-audit the brief asks for. The scheme's colours are kept as their authors chose
   * them, so some fall short of 4.5:1 on their own (Tokyo Night Day's red on near-white is
   * 3.9:1); xterm's minimumContrastRatio lifts every glyph to 4.5:1 as it draws. This pins the
   * raw numbers so a token change that makes things much worse is seen, and pins the option.
   */
  it('keeps every ANSI foreground colour readable before xterm\'s contrast floor even applies', () => {
    for (const [name, tokens] of [
      ['light', LIGHT],
      ['dark', DARK_MEDIA],
    ] as const) {
      const background = tokens.get('--bt-terminal-bg') ?? '';
      // 0 and 8 are "black"s, background colours by convention; the others are text.
      for (const index of [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15]) {
        const colour = tokens.get(`--bt-term-ansi-${String(index)}`) ?? '';
        expect(contrast(colour, background), `${name} ansi ${String(index)} ${colour}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('turns on xterm\'s contrast floor at WCAG AA', () => {
    expect(MINIMUM_CONTRAST_RATIO).toBeGreaterThanOrEqual(4.5);
    const pane = readFileSync(repoPath('src', 'renderer', 'components', 'TerminalPane.tsx'), 'utf8');
    expect(pane).toMatch(/minimumContrastRatio:\s*MINIMUM_CONTRAST_RATIO/);
  });

  it('loads no xterm addon but the one that measures', () => {
    const sources = ['App.tsx', 'components/TerminalPane.tsx', 'main.tsx']
      .map((file) => readFileSync(repoPath('src', 'renderer', ...file.split('/')), 'utf8'))
      .join('\n');
    expect([...sources.matchAll(/from '(@xterm\/[^']+)'/g)].map((match) => match[1]).sort()).toEqual([
      '@xterm/addon-fit',
      '@xterm/xterm',
    ]);
  });

  it('bundles its fonts, and ships their licences', () => {
    expect(LIGHT.get('--bt-font-mono')).toMatch(/^"JetBrains Mono Variable"/);
    expect(LIGHT.get('--bt-font-ui')).toMatch(/^"Inter Variable"/);
    for (const licence of ['JetBrainsMono-OFL.txt', 'Inter-OFL.txt']) {
      expect(readFileSync(repoPath('public', 'licenses', licence), 'utf8')).toContain('SIL Open Font License');
    }
  });
});

/* ------------------------------------------------------------------ *
 * Feed
 * ------------------------------------------------------------------ */

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function recordingSink(): { log: string[]; sink: { write(data: Uint8Array): void; reset(data: Uint8Array): void } } {
  const log: string[] = [];
  return {
    log,
    sink: {
      write: (data) => log.push(`write:${new TextDecoder().decode(data)}`),
      reset: (data) => log.push(`reset:${new TextDecoder().decode(data)}`),
    },
  };
}

describe('the terminal feed', () => {
  it('delivers straight to a connected terminal', () => {
    const feed = new TerminalFeed();
    const { log, sink } = recordingSink();
    feed.connect('@0', sink);
    feed.write('@0', bytes('a'));
    feed.write('@1', bytes('not mine'));
    expect(log).toEqual(['write:a']);
  });

  it('holds bytes for a terminal not made yet, and replays them in order when it is', () => {
    const feed = new TerminalFeed();
    feed.reset('@0', bytes('screen'));
    feed.write('@0', bytes('more'));
    const { log, sink } = recordingSink();
    feed.connect('@0', sink);
    expect(log).toEqual(['reset:screen', 'write:more']);
  });

  it('forgets what came before a reset', () => {
    const feed = new TerminalFeed();
    feed.write('@0', bytes('old'));
    feed.reset('@0', bytes('new'));
    const { log, sink } = recordingSink();
    feed.connect('@0', sink);
    expect(log).toEqual(['reset:new']);
  });

  it('holds a bounded amount, dropping the oldest', () => {
    const feed = new TerminalFeed();
    const chunk = new Uint8Array(1024 * 1024);
    for (let count = 0; count < 10; count += 1) feed.write('@0', chunk);
    let held = 0;
    feed.connect('@0', { write: (data) => (held += data.length), reset: () => undefined });
    expect(held).toBeLessThanOrEqual(MAX_PENDING_BYTES);
    expect(held).toBeGreaterThan(0);
  });

  it('drops what it holds for tabs that are gone', () => {
    const feed = new TerminalFeed();
    feed.write('@0', bytes('keep'));
    feed.write('@1', bytes('gone'));
    feed.retain(new Set(['@0']));
    const kept = recordingSink();
    const gone = recordingSink();
    feed.connect('@0', kept.sink);
    feed.connect('@1', gone.sink);
    expect(kept.log).toEqual(['write:keep']);
    expect(gone.log).toEqual([]);
  });

  it('stops delivering to a terminal once it disconnects', () => {
    const feed = new TerminalFeed();
    const { log, sink } = recordingSink();
    const disconnect = feed.connect('@0', sink);
    disconnect();
    feed.write('@0', bytes('later'));
    expect(log).toEqual([]);
  });
});

/* ------------------------------------------------------------------ *
 * Style nonce
 * ------------------------------------------------------------------ */

describe('the style nonce hand-off', () => {
  // The document's own function, kept to check it is left alone and to put it back.
  const original = Object.getOwnPropertyDescriptor(document, 'createElement');
  const create = (tag: 'meta'): HTMLMetaElement => Document.prototype.createElement.call<Document, ['meta'], HTMLMetaElement>(document, tag);
  afterEach(() => {
    if (original === undefined) {
      delete (document as { createElement?: unknown }).createElement;
    } else {
      Object.defineProperty(document, 'createElement', original);
    }
    document.head.querySelector('meta[name="bt-style-nonce"]')?.remove();
  });

  function stamp(content: string): void {
    const meta = create('meta');
    meta.setAttribute('name', 'bt-style-nonce');
    meta.setAttribute('content', content);
    document.head.append(meta);
  }

  it('gives the page\'s nonce to every <style> element script creates, and to nothing else', () => {
    stamp('AAAAAAAAAAAAAAAAAAAAAAAA');
    expect(installStyleNonce(document)).toBe(true);
    expect(document.createElement('style').nonce).toBe('AAAAAAAAAAAAAAAAAAAAAAAA');
    expect(document.createElement('div').getAttribute('nonce')).toBeNull();
    expect(document.createElement('script').nonce).toBe('');
  });

  it('does nothing when the page carries no nonce — the dev server, or a page main did not stamp', () => {
    expect(installStyleNonce(document)).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(document, 'createElement')).toBe(original !== undefined);
    stamp('');
    expect(installStyleNonce(document)).toBe(false);
  });

  it('accepts only something shaped like the nonce main makes', () => {
    for (const bad of ['short', "x'; style-src *", 'A'.repeat(100), 'AAAAAAAA AAAAAAAAAAAAAAAA']) {
      stamp(bad);
      expect(styleNonceOf(document), bad).toBeNull();
      document.head.querySelector('meta[name="bt-style-nonce"]')?.remove();
    }
  });
});
