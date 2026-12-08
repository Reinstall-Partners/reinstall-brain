#!/usr/bin/env python3
"""ink.py: turn a dark-on-light drawing into a single-ink PNG with real transparency.

    python3 ink.py in.png out.png --ink '#1f4d4a' [--black 40] [--white 225] [--gamma 1.0] [--trim]
    python3 ink.py --check out.png

Paper becomes transparent and the line work becomes one ink colour, with its darkness kept as
alpha so hatching and soft edges survive. This is how an engraving or line drawing made by an
image model (which may not give real alpha) becomes an asset that sits on any background.

--black / --white: luminance at or below --black is full ink; at or above --white is clear paper.
--check: exit 1 unless the image has an alpha channel that is neither empty nor fully opaque.
Needs Pillow (`python3 -m pip install pillow`).
"""
import argparse
import sys

from PIL import Image, ImageOps


def hex_rgb(h):
    h = h.lstrip('#')
    if len(h) != 6:
        raise argparse.ArgumentTypeError(f'ink must be #rrggbb, not {h}')
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def ink(src, dst, rgb, black, white, gamma, trim):
    im = Image.open(src).convert('RGBA')
    # Flatten any existing alpha onto white so a checkerboard or partial alpha reads as paper.
    paper = Image.new('RGBA', im.size, (255, 255, 255, 255))
    paper.alpha_composite(im)
    lum = ImageOps.grayscale(paper.convert('RGB'))
    span = max(1, white - black)

    def to_alpha(v):
        t = (white - v) / span
        t = 0.0 if t < 0 else 1.0 if t > 1 else t
        return round(255 * (t ** gamma))

    alpha = lum.point(to_alpha)
    out = Image.new('RGBA', im.size, rgb + (0,))
    out.putalpha(alpha)
    if trim:
        box = alpha.getbbox()
        if box:
            pad = 8
            box = (max(0, box[0] - pad), max(0, box[1] - pad), min(im.width, box[2] + pad), min(im.height, box[3] + pad))
            out = out.crop(box)
    out.save(dst, optimize=True)
    return out


def check(path):
    im = Image.open(path)
    if im.mode not in ('RGBA', 'LA', 'PA'):
        print(f'{path}: no alpha channel ({im.mode})')
        return 1
    lo, hi = im.getchannel('A').getextrema()
    hist = im.getchannel('A').histogram()
    clear = hist[0] / sum(hist)
    if hi == 0:
        print(f'{path}: alpha is empty (nothing drawn)')
        return 1
    if lo == 255:
        print(f'{path}: fully opaque (no transparency)')
        return 1
    print(f'{path}: ok, alpha {lo}-{hi}, {clear:.0%} fully clear, {im.width}x{im.height}')
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('src', nargs='?')
    ap.add_argument('dst', nargs='?')
    ap.add_argument('--ink', type=hex_rgb)
    ap.add_argument('--black', type=int, default=40)
    ap.add_argument('--white', type=int, default=225)
    ap.add_argument('--gamma', type=float, default=1.0)
    ap.add_argument('--trim', action='store_true', help='crop to the drawing plus a small margin')
    ap.add_argument('--check', metavar='PNG')
    a = ap.parse_args()
    if a.check:
        sys.exit(check(a.check))
    if not (a.src and a.dst and a.ink):
        ap.error('src, dst and --ink are required (or use --check PNG)')
    ink(a.src, a.dst, a.ink, a.black, a.white, a.gamma, a.trim)
    sys.exit(check(a.dst))


if __name__ == '__main__':
    main()
