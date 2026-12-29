/**
 * A picture dropped onto a session (RTM F-22g, request #2). The page hands main the dropped
 * file's bytes and nothing else, never its path. Main decides here whether they are a picture
 * worth decoding at all, before anything decodes them.
 *
 * Only PNG and JPEG: what screenshots and photos are, and what nativeImage decodes on every
 * system. The size in pixels is read from the header first, because a small file can claim a
 * huge picture, and decoding that in main would take the whole app down with it.
 */

export type PictureKind = 'png' | 'jpeg';

export interface PictureHeader {
  kind: PictureKind;
  width: number;
  height: number;
}

/** No side longer than this: far past any screen, and a decoded picture fits in memory. */
export const MAX_PICTURE_SIDE = 16_384;
/** 64 megapixels, about 256 MB once decoded: past this a "screenshot" is not one. */
export const MAX_PICTURE_PIXELS = 64 * 1024 * 1024;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** What the bytes say they are, and how big, or null if they are not a PNG or JPEG main will take. */
export function readPictureHeader(bytes: Uint8Array): PictureHeader | null {
  const header = pngHeader(bytes) ?? jpegHeader(bytes);
  if (header === null) return null;
  const { width, height } = header;
  if (width < 1 || height < 1 || width > MAX_PICTURE_SIDE || height > MAX_PICTURE_SIDE || width * height > MAX_PICTURE_PIXELS) {
    return null;
  }
  return header;
}

function u16(bytes: Uint8Array, at: number): number {
  return ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
}

function u32(bytes: Uint8Array, at: number): number {
  return u16(bytes, at) * 0x10000 + u16(bytes, at + 2);
}

/** The signature, then IHDR as the first chunk, which the PNG spec requires. */
function pngHeader(bytes: Uint8Array): PictureHeader | null {
  if (bytes.length < 24 || PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) return null;
  const ihdr = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0);
  if (ihdr !== 'IHDR') return null;
  return { kind: 'png', width: u32(bytes, 16), height: u32(bytes, 20) };
}

/**
 * Walks the JPEG's segments to the first start-of-frame, which holds the size. Every step
 * moves forward and is bounded by the length, so a hostile file cannot loop it.
 */
function jpegHeader(bytes: Uint8Array): PictureHeader | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  let at = 2;
  while (at + 3 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    let marker = bytes[at + 1] ?? 0;
    // Fill bytes: any number of 0xFF before a marker.
    while (marker === 0xff && at + 2 < bytes.length) {
      at += 1;
      marker = bytes[at + 1] ?? 0;
    }
    // Markers that stand alone, with no length after them.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end of picture, or the data, before any frame
    const length = u16(bytes, at + 2);
    if (length < 2) return null;
    // SOF0–SOF15, less DHT (C4), JPG (C8) and DAC (CC), which share the range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > bytes.length) return null;
      return { kind: 'jpeg', height: u16(bytes, at + 5), width: u16(bytes, at + 7) };
    }
    at += 2 + length;
  }
  return null;
}
