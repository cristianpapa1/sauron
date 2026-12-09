#!/usr/bin/env python3
"""Makes every picture of the Eye from one still and one looping clip.

    python3 build/make-eye.py        (needs Pillow and ffmpeg)

build/eye/source.png   the Eye on black, 1:1
build/eye/source.mp4   the same Eye burning for five seconds, ending where it began

Out of them come the live Eye of the interface (a clip on black, which the page
lays over its background with a screen blend), the app icon, and the tray
icons: a strip of frames for the open Eye and one picture of it shut.
"""
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageMath

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / 'build' / 'eye'
UI = ROOT / 'src' / 'ui'
ASSETS = ROOT / 'src' / 'assets'

# Where the pupil sits, as fractions of the square frame.
PUPIL = dict(cx=0.501, cy=0.497, rx=0.031, ry=0.130)
TRAY_FRAMES = 16
TRAY_SIZE = 32


def ffmpeg(*args):
    subprocess.run(['ffmpeg', '-v', 'error', '-y', *map(str, args)], check=True)


def cut_out(img):
    """Fire on black becomes fire on nothing: brightness turns into opacity and
    the colour is scaled back up so it looks the same over a dark surface. The
    pupil stays solid black instead of becoming a hole."""
    img = img.convert('RGB')
    r, g, b = img.split()
    peak = ImageChops.lighter(ImageChops.lighter(r, g), b)
    alpha = peak.point(lambda v: min(255, int(255 * (v / 255) ** 0.55 * 1.15)))
    w, h = img.size
    pupil = Image.new('L', (w, h), 0)
    ImageDraw.Draw(pupil).ellipse([
        (PUPIL['cx'] - PUPIL['rx']) * w, (PUPIL['cy'] - PUPIL['ry']) * h,
        (PUPIL['cx'] + PUPIL['rx']) * w, (PUPIL['cy'] + PUPIL['ry']) * h], fill=255)
    pupil = pupil.filter(ImageFilter.GaussianBlur(w / 320))
    alpha = ImageChops.lighter(alpha, pupil)
    lift = lambda c: ImageMath.lambda_eval(
        lambda a: a['convert'](a['min'](a['c'] * 255 / a['max'](a['a'], 1), 255), 'L'),
        c=c.convert('I'), a=alpha.convert('I'))
    return Image.merge('RGBA', (lift(r), lift(g), lift(b), alpha))


def square(img, zoom):
    """The middle of the frame, `zoom` times closer."""
    w, h = img.size
    side = min(w, h) / zoom
    cx, cy = PUPIL['cx'] * w, PUPIL['cy'] * h
    return img.crop((round(cx - side / 2), round(cy - side / 2), round(cx + side / 2), round(cy + side / 2)))


def tile(img, size):
    """The app icon: the Eye on a black tile with rounded corners."""
    big = square(img.convert('RGB'), 1.04).resize((size * 2, size * 2), Image.LANCZOS)
    mask = Image.new('L', big.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, big.size[0] - 1, big.size[1] - 1], radius=round(size * 2 * 0.215), fill=255)
    big.putalpha(mask)
    return big.resize((size, size), Image.LANCZOS)


def small(img, size, zoom=1.55):
    """The Eye alone, close in, for sizes where the outer flames would be mud."""
    eye = square(cut_out(img), zoom)
    # Flames that reach the edge of the square fade out instead of being cut.
    w = eye.size[0]
    fade = Image.new('L', (w, w), 0)
    ImageDraw.Draw(fade).ellipse([w * 0.07, w * 0.07, w * 0.93, w * 0.93], fill=255)
    fade = fade.filter(ImageFilter.GaussianBlur(w * 0.045))
    eye.putalpha(ImageChops.multiply(eye.getchannel('A'), fade))
    return eye.resize((size, size), Image.LANCZOS)


def shut(size):
    """The Eye shut: one lid line, ember gone dull."""
    k = 8
    big = Image.new('RGBA', (size * k, size * k), (0, 0, 0, 0))
    d = ImageDraw.Draw(big)
    w = size * k
    d.arc([w * 0.06, w * 0.02, w * 0.94, w * 0.70], start=18, end=162, fill=(204, 120, 62, 255), width=round(w * 0.11))
    return big.resize((size, size), Image.LANCZOS)


def main():
    still = Image.open(SRC / 'source.png')
    clip = SRC / 'source.mp4'
    ASSETS.mkdir(parents=True, exist_ok=True)

    # The live Eye. A 16:10 window on the clip, its blacks pushed to true black
    # so the screen blend leaves no rectangle, and the last frame dropped
    # because it repeats the first.
    look = 'crop=iw:iw*0.625:0:ih*0.497-iw*0.3125,colorlevels=rimin=0.04:gimin=0.04:bimin=0.04,scale=640:400:flags=lanczos'
    ffmpeg('-i', clip, '-frames:v', 120, '-vf', look, '-an', '-c:v', 'libvpx-vp9', '-crf', 38, '-b:v', 0,
           '-row-mt', 1, '-pix_fmt', 'yuv420p', UI / 'eye.webm')
    ffmpeg('-i', clip, '-frames:v', 120, '-vf', look, '-an', '-c:v', 'libx264', '-crf', 27, '-preset', 'slow',
           '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', UI / 'eye.mp4')
    ffmpeg('-i', clip, '-frames:v', 1, '-vf', look, '-q:v', 4, UI / 'eye.jpg')

    tile(still, 512).save(ROOT / 'build' / 'icon.png')
    tile(still, 256).save(ASSETS / 'icon.png')
    small(still, 64).save(UI / 'eye.png')

    # The tray: frames of the clip side by side, and the lid.
    with tempfile.TemporaryDirectory() as tmp:
        ffmpeg('-i', clip, '-frames:v', 120, '-vf', f'select=not(mod(n\\,{120 // TRAY_FRAMES}))', '-vsync', 'vfr', Path(tmp) / 'f%02d.png')
        frames = sorted(Path(tmp).glob('f*.png'))[:TRAY_FRAMES]
        strip = Image.new('RGBA', (TRAY_SIZE * len(frames), TRAY_SIZE), (0, 0, 0, 0))
        for i, f in enumerate(frames):
            strip.paste(small(Image.open(f), TRAY_SIZE), (i * TRAY_SIZE, 0))
        strip.save(ASSETS / 'tray-open.png')
    shut(TRAY_SIZE).save(ASSETS / 'tray-shut.png')

    for f in [UI / 'eye.webm', UI / 'eye.mp4', UI / 'eye.jpg', UI / 'eye.png', ROOT / 'build' / 'icon.png',
              ASSETS / 'icon.png', ASSETS / 'tray-open.png', ASSETS / 'tray-shut.png']:
        print(f'{f.relative_to(ROOT)}  {f.stat().st_size:,} bytes')


if __name__ == '__main__':
    sys.exit(main())
