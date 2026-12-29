/**
 * The "waiting for you" number on the app icon (DESIGN §5, RTM F-27e).
 *
 * `app.setBadgeCount` shows it on the macOS Dock and on Unity-style Linux launchers, and does
 * nothing on Windows (request #3: a Windows user saw no belayterm number at all). Windows
 * shows a small picture over the taskbar button instead (`setOverlayIcon`). That picture is
 * drawn here, pixel by pixel, rather than shipped as image files or drawn by a library: it
 * is a dot and at most two characters, and code is easier to test than a folder of PNGs.
 */

/** What the badge says: nothing at 0, then 1 to 9, then 9+ (a wider number would not fit). */
export function badgeLabel(count: number): string {
  if (!Number.isFinite(count) || count < 1) return '';
  return count > 9 ? '9+' : String(Math.floor(count));
}

/** What Windows reads out for the overlay, which screen readers announce. */
export function badgeDescription(count: number): string {
  const label = badgeLabel(count);
  if (label === '') return '';
  return count === 1 ? '1 window may be waiting for you' : `${label} windows may be waiting for you`;
}

/** 3×5 glyphs, one string per row, `#` lit. Only what `badgeLabel` can produce. */
const GLYPHS: Record<string, readonly string[]> = {
  '1': ['.#.', '##.', '.#.', '.#.', '###'],
  '2': ['##.', '..#', '.#.', '#..', '###'],
  '3': ['##.', '..#', '.#.', '..#', '##.'],
  '4': ['#.#', '#.#', '###', '..#', '..#'],
  '5': ['###', '#..', '##.', '..#', '##.'],
  '6': ['.##', '#..', '###', '#.#', '###'],
  '7': ['###', '..#', '.#.', '.#.', '.#.'],
  '8': ['###', '#.#', '###', '#.#', '###'],
  '9': ['###', '#.#', '###', '..#', '##.'],
  '+': ['...', '.#.', '###', '.#.', '...'],
};

/** The dot's colour, as the Dock's: a badge to notice, not an alarm (nothing flashes). */
const DOT = { r: 0xc4, g: 0x3a, b: 0x31 };

export interface BadgeBitmap {
  /** Device pixels on a side. */
  size: number;
  /** BGRA, premultiplied, row by row: what `nativeImage.createFromBitmap` takes. */
  pixels: Buffer;
}

/**
 * The overlay for `label`, `size` device pixels square (32 is Windows' 16 at 200%). Null for
 * an empty label, which clears the overlay.
 */
export function badgeBitmap(label: string, size = 32): BadgeBitmap | null {
  if (label === '') return null;
  const pixels = Buffer.alloc(size * size * 4);
  const put = (x: number, y: number, r: number, g: number, b: number, alpha: number): void => {
    const at = (y * size + x) * 4;
    pixels[at] = Math.round(b * alpha);
    pixels[at + 1] = Math.round(g * alpha);
    pixels[at + 2] = Math.round(r * alpha);
    pixels[at + 3] = Math.round(255 * alpha);
  };

  // The dot, with a one-pixel soft edge so it is not jagged.
  const centre = (size - 1) / 2;
  const radius = size / 2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const distance = Math.hypot(x - centre, y - centre);
      const alpha = Math.max(0, Math.min(1, radius - distance));
      if (alpha > 0) put(x, y, DOT.r, DOT.g, DOT.b, alpha);
    }
  }

  // The characters, in white, scaled to fill about two thirds of the dot's height.
  const glyphs = [...label].map((character) => GLYPHS[character]);
  if (glyphs.some((glyph) => glyph === undefined)) return null;
  const scale = Math.max(1, Math.floor((size * 0.62) / 5));
  const width = glyphs.length * 3 * scale + (glyphs.length - 1) * scale;
  const left = Math.floor((size - width) / 2);
  const top = Math.floor((size - 5 * scale) / 2);
  glyphs.forEach((glyph, index) => {
    const x0 = left + index * 4 * scale;
    (glyph as readonly string[]).forEach((row, gy) => {
      [...row].forEach((cell, gx) => {
        if (cell !== '#') return;
        for (let dy = 0; dy < scale; dy += 1) {
          for (let dx = 0; dx < scale; dx += 1) {
            put(x0 + gx * scale + dx, top + gy * scale + dy, 255, 255, 255, 1);
          }
        }
      });
    });
  });
  return { size, pixels };
}
