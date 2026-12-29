/**
 * The header check main makes on a dropped picture before anything decodes it (RTM F-22g).
 * Real files from real encoders (test/fixtures/pictures/make.sh), plus the hostile ones a
 * renderer could send: a lie about the size, a truncation, a loop.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { MAX_PICTURE_SIDE, readPictureHeader } from '../../src/main/dropped-image';

const fixture = (name: string): Buffer => readFileSync(join(__dirname, '..', 'fixtures', 'pictures', name));

describe('reading a dropped picture\'s header', () => {
  it('reads a PNG\'s kind and size', () => {
    expect(readPictureHeader(fixture('ffmpeg-64x48.png'))).toEqual({ kind: 'png', width: 64, height: 48 });
  });

  it('reads a JPEG\'s, past the segments a camera puts first', () => {
    expect(readPictureHeader(fixture('ffmpeg-64x48.jpg'))).toEqual({ kind: 'jpeg', width: 64, height: 48 });
    expect(readPictureHeader(fixture('pillow-40x30-exif.jpg'))).toEqual({ kind: 'jpeg', width: 40, height: 30 });
    expect(readPictureHeader(fixture('pillow-40x30-progressive.jpg'))).toEqual({ kind: 'jpeg', width: 40, height: 30 });
  });

  it('turns down other kinds of picture, and things that are not pictures', () => {
    expect(readPictureHeader(fixture('pillow-8x8.gif'))).toBeNull();
    expect(readPictureHeader(fixture('pillow-8x8.webp'))).toBeNull();
    expect(readPictureHeader(Buffer.from('#!/bin/sh\nrm -rf ~\n'))).toBeNull();
    expect(readPictureHeader(new Uint8Array(0))).toBeNull();
    expect(readPictureHeader(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
  });

  it('turns down a small file that claims a huge picture, before it is decoded', () => {
    const png = Buffer.from(fixture('ffmpeg-64x48.png'));
    png.writeUInt32BE(MAX_PICTURE_SIDE + 1, 16);
    expect(readPictureHeader(png)).toBeNull();
    // Each side allowed, but together far too many pixels.
    png.writeUInt32BE(MAX_PICTURE_SIDE, 16);
    png.writeUInt32BE(MAX_PICTURE_SIDE, 20);
    expect(readPictureHeader(png)).toBeNull();
    png.writeUInt32BE(0, 16);
    expect(readPictureHeader(png)).toBeNull();

    const jpeg = Buffer.from(fixture('ffmpeg-64x48.jpg'));
    const frame = findFrame(jpeg);
    jpeg.writeUInt16BE(0xffff, frame + 5);
    jpeg.writeUInt16BE(0xffff, frame + 7);
    expect(readPictureHeader(jpeg)).toBeNull();
  });

  it('turns down a PNG whose first chunk is not IHDR', () => {
    const png = Buffer.from(fixture('ffmpeg-64x48.png'));
    png.write('tEXt', 12, 'latin1');
    expect(readPictureHeader(png)).toBeNull();
  });

  it('turns down a JPEG cut off before its frame, or with no frame at all', () => {
    const jpeg = fixture('pillow-40x30-exif.jpg');
    expect(readPictureHeader(jpeg.subarray(0, findFrame(jpeg) + 4))).toBeNull();
    expect(readPictureHeader(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
    expect(readPictureHeader(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 0, 0, 0, 0, 0, 0]))).toBeNull();
  });

  it('cannot be kept looping by a segment that claims no length', () => {
    expect(readPictureHeader(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0xff, 0xe0, 0x00, 0x00]))).toBeNull();
    // Nothing but fill bytes.
    expect(readPictureHeader(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(10_000, 0xff)]))).toBeNull();
  });
});

/** Where the first start-of-frame marker is, found the plain way, to tamper with it. */
function findFrame(jpeg: Buffer): number {
  for (let at = 2; at + 1 < jpeg.length; at += 1) {
    const marker = jpeg[at + 1] ?? 0;
    if (jpeg[at] === 0xff && (marker === 0xc0 || marker === 0xc2)) return at;
  }
  throw new Error('no frame in fixture');
}
