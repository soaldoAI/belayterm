/**
 * The terminal's look, derived from the design tokens (docs/UI-PHASE4-BRIEF.md, point 1).
 *
 * xterm.js ships its own defaults, and the terminal is most of the pixels on screen; so its
 * theme is read from the same custom properties the chrome uses. Background and foreground
 * are `--bt-terminal-bg` and `--bt-text`, so the terminal flips with light and dark and never
 * clashes with the frame around it; the sixteen colours, cursor and selection are the
 * `--bt-term-*` tokens (Tokyo Night, in src/renderer/styles/tokens.css).
 *
 * Pure: give it a way to read a token and it returns a theme. The component reads tokens
 * from the computed style of the document element.
 */
import type { ITheme } from '@xterm/xterm';

export type TokenReader = (name: string) => string;

/** In xterm's own order: black, red, green, yellow, blue, magenta, cyan, white, then bright. */
const ANSI_NAMES = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const satisfies readonly (keyof ITheme)[];

const HEX = /^#[0-9a-fA-F]{6}$/;

/**
 * Every token the theme reads, so a test can check that tokens.css defines each in every
 * theme block.
 */
export const TERMINAL_TOKENS = [
  '--bt-terminal-bg',
  '--bt-text',
  '--bt-term-cursor',
  '--bt-term-selection',
  ...ANSI_NAMES.map((_name, index) => `--bt-term-ansi-${String(index)}`),
] as const;

/**
 * A theme from the tokens. A token that is missing or is not a plain `#rrggbb` is left out,
 * so xterm uses its default for that one slot rather than whatever string came back.
 */
export function terminalTheme(read: TokenReader): ITheme {
  const value = (name: string): string | undefined => {
    const text = read(name).trim();
    return HEX.test(text) ? text : undefined;
  };
  const theme: ITheme = {};
  const background = value('--bt-terminal-bg');
  const foreground = value('--bt-text');
  const cursor = value('--bt-term-cursor');
  const selection = value('--bt-term-selection');
  if (background !== undefined) {
    theme.background = background;
    // The cell under a block cursor is drawn in the background colour.
    theme.cursorAccent = background;
  }
  if (foreground !== undefined) {
    theme.foreground = foreground;
  }
  if (cursor !== undefined) {
    theme.cursor = cursor;
  }
  if (selection !== undefined) {
    theme.selectionBackground = selection;
  }
  ANSI_NAMES.forEach((name, index) => {
    const colour = value(`--bt-term-ansi-${String(index)}`);
    if (colour !== undefined) {
      theme[name] = colour;
    }
  });
  return theme;
}

/** Reads tokens as the page has them right now. */
export function documentTokenReader(element: Element = document.documentElement): TokenReader {
  const style = getComputedStyle(element);
  return (name) => style.getPropertyValue(name);
}

/**
 * Every glyph is lifted to at least this contrast against its background as xterm draws it
 * (WCAG AA for body text). Scheme colours stay as their authors chose them; a program that
 * prints dark blue on black still gets something readable.
 */
export const MINIMUM_CONTRAST_RATIO = 4.5;
