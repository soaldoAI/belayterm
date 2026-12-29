/**
 * Regression, request #3 (RTM F-27e): on Windows belayterm's icon showed no "waiting for you"
 * number at all, because app.setBadgeCount does nothing there. The overlay drawn here is what
 * Windows shows instead.
 */
import { describe, expect, it } from 'vitest';
import { badgeBitmap, badgeDescription, badgeLabel } from '../../src/main/badge';

const pixel = (bitmap: { size: number; pixels: Buffer }, x: number, y: number) => {
  const at = (y * bitmap.size + x) * 4;
  return { b: bitmap.pixels[at], g: bitmap.pixels[at + 1], r: bitmap.pixels[at + 2], a: bitmap.pixels[at + 3] };
};
const isWhite = (p: ReturnType<typeof pixel>) => p.r === 255 && p.g === 255 && p.b === 255 && p.a === 255;

describe('the waiting-for-you badge', () => {
  it('says nothing at 0, the count up to 9, then 9+', () => {
    expect(badgeLabel(0)).toBe('');
    expect(badgeLabel(-1)).toBe('');
    expect(badgeLabel(Number.NaN)).toBe('');
    expect(badgeLabel(1)).toBe('1');
    expect(badgeLabel(9)).toBe('9');
    expect(badgeLabel(10)).toBe('9+');
    expect(badgeLabel(250)).toBe('9+');
  });

  it('is read out as "may be waiting", never as certain (DESIGN §5)', () => {
    expect(badgeDescription(0)).toBe('');
    expect(badgeDescription(1)).toBe('1 window may be waiting for you');
    expect(badgeDescription(3)).toBe('3 windows may be waiting for you');
    expect(badgeDescription(12)).toBe('9+ windows may be waiting for you');
  });

  it('draws no overlay for nothing, which clears it', () => {
    expect(badgeBitmap('')).toBeNull();
  });

  it('draws a 32-pixel BGRA dot, transparent in the corners', () => {
    const bitmap = badgeBitmap('3');
    expect(bitmap).not.toBeNull();
    if (bitmap === null) return;
    expect(bitmap.size).toBe(32);
    expect(bitmap.pixels.length).toBe(32 * 32 * 4);
    for (const [x, y] of [[0, 0], [31, 0], [0, 31], [31, 31]] as const) {
      expect(pixel(bitmap, x, y).a, `corner ${x},${y}`).toBe(0);
    }
    const edge = pixel(bitmap, 1, 16);
    expect(edge.a).toBeGreaterThan(0);
    expect(edge.r).toBeGreaterThan(edge.b ?? 0);
  });

  it('writes every count differently, in white inside the dot', () => {
    const labels = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '9+'];
    const drawn = labels.map((label) => badgeBitmap(label));
    const seen = new Set(drawn.map((bitmap) => bitmap?.pixels.toString('base64')));
    expect(seen.size).toBe(labels.length);
    for (const [index, bitmap] of drawn.entries()) {
      expect(bitmap, labels[index]).not.toBeNull();
      if (bitmap === null) continue;
      let white = 0;
      for (let y = 0; y < bitmap.size; y += 1) {
        for (let x = 0; x < bitmap.size; x += 1) {
          if (!isWhite(pixel(bitmap, x, y))) continue;
          white += 1;
          // Inside the dot's solid part, so no character is clipped by its edge.
          expect(Math.hypot(x - 15.5, y - 15.5), `${labels[index]} at ${x},${y}`).toBeLessThan(15);
        }
      }
      expect(white, labels[index]).toBeGreaterThan(20);
    }
  });

  it('refuses a character it has no glyph for, rather than drawing a blank', () => {
    expect(badgeBitmap('0x')).toBeNull();
  });

  it('draws at other sizes too', () => {
    expect(badgeBitmap('9+', 16)?.pixels.length).toBe(16 * 16 * 4);
  });
});
