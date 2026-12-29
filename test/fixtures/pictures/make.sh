#!/bin/sh
# Real picture files for dropped-image.test.ts, written by real encoders (ffmpeg and Pillow)
# rather than by hand, so the header reader is tested against what cameras and screenshot
# tools actually produce. Run from the repository root; the outputs are committed.
set -eu
d=test/fixtures/pictures
ffmpeg -loglevel error -y -f lavfi -i testsrc=size=64x48:rate=1 -frames:v 1 "$d/ffmpeg-64x48.png"
ffmpeg -loglevel error -y -f lavfi -i testsrc=size=64x48:rate=1 -frames:v 1 "$d/ffmpeg-64x48.jpg"
python3 -I - "$d" <<'PY'
import sys
from PIL import Image
d = sys.argv[1]
image = Image.new('RGB', (40, 30), (200, 60, 50))
# A JPEG with an EXIF segment ahead of the frame, as a phone writes one.
exif = Image.Exif()
exif[0x010F] = 'ExampleCam'
image.save(f'{d}/pillow-40x30-exif.jpg', quality=80, exif=exif.tobytes())
# A progressive JPEG: its frame is SOF2, not SOF0.
image.save(f'{d}/pillow-40x30-progressive.jpg', quality=80, progressive=True)
Image.new('RGB', (8, 8)).save(f'{d}/pillow-8x8.gif')
Image.new('RGB', (8, 8)).save(f'{d}/pillow-8x8.webp')
PY
