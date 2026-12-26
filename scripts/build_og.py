#!/usr/bin/env python3
"""Writes the link-preview image and the raster favicons.

public/og.jpg is what iMessage, Slack and the like show for a link: a
1200x630 crop of public/relief.jpg with the ring and the title drawn on top.
public/favicon.svg, public/apple-touch-icon.png and public/favicon.ico are the
widget's mark (the mountain with the sun up behind it), read from public/embed.js.

Needs Pillow. Fonts are downloaded once into .cache/fonts.
"""
import json, math, os, re, urllib.request
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
FONTS = os.path.join(ROOT, ".cache", "fonts")
FONT_URLS = {
    "Nunito.ttf": "https://github.com/google/fonts/raw/main/ofl/nunito/Nunito%5Bwght%5D.ttf",
    "IBMPlexMono.ttf": "https://github.com/google/fonts/raw/main/ofl/ibmplexmono/IBMPlexMono-SemiBold.ttf",
}
BG, PAPER, FG, BROWN, BLUE = "#ede5d5", "#f6f0e3", "#1c3829", "#8a5129", "#27536e"
W, H = 1200, 630
PEAK_AT = (900, 250)                    # where the peak sits in the preview
LOOP = dict(dx=40, dy=-5, rx=150, ry=115, start=-100, stops=5)  # as in src/page.tsx
ART = (2, 14, 116, 82.5)                # the widget artwork's viewBox in public/embed.js
S = 2                                   # draw at 2x, then downscale for smooth edges


def font(name, size, weight=None):
    path = os.path.join(FONTS, name)
    if not os.path.exists(path):
        os.makedirs(FONTS, exist_ok=True)
        urllib.request.urlretrieve(FONT_URLS[name], path)
    f = ImageFont.truetype(path, size)
    if weight:
        f.set_variation_by_axes([weight])
    return f


def artwork():
    """The widget's mountain and sun stripes: [(colour or None for the mountain, path data)], back to front."""
    with open(os.path.join(ROOT, "public", "embed.js")) as f:
        js = f.read()
    mountain = re.search(r"const MOUNTAIN = '([^']+)'", js).group(1)
    stripes = re.findall(r'"(M[^"]+)"', re.search(r"const STRIPES = \[(.*?)\];", js, re.S).group(1))
    colors = re.findall(r"#[0-9A-Fa-f]{6}", re.search(r"const STRIPE_COLORS = \[(.*?)\]", js).group(1))
    return list(zip(colors, stripes)) + [(None, mountain)]


def draw_mark(d, x, y, width, mountain):
    """Draws the mark `width` pixels wide with its top left at (x, y). The paths are straight segments only."""
    k = width / ART[2]
    for color, path in artwork():
        for ring in path.split("M")[1:]:
            pts = [tuple(float(v) for v in p.split()) for p in ring.replace("Z", "").split("L")]
            d.polygon([(x + (px - ART[0]) * k, y + (py - ART[1]) * k) for px, py in pts], fill=color or mountain)


# The mark sits centred on a 120-unit tile.
TILE_MARK = dict(x=13, y=26.6, width=94)


def preview():
    with open(os.path.join(ROOT, "src", "map.json")) as f:
        m = json.load(f)
    relief = Image.open(os.path.join(ROOT, "public", "relief.jpg")).convert("RGB")
    k = relief.width / m["image"]["w"]  # image pixels per SVG unit
    px = (m["peak"][0] - m["image"]["x"]) * k
    py = (m["peak"][1] - m["image"]["y"]) * k
    left, top = round(px - PEAK_AT[0]), round(py - PEAK_AT[1])
    im = relief.crop((left, top, left + W, top + H)).resize((W * S, H * S), Image.LANCZOS)

    # Soft warm parchment wash in the lower left & top so the title and masthead read cleanly.
    shade = Image.new("L", (W, H), 0)
    sd = ImageDraw.Draw(shade)
    for i in range(60):
        sd.ellipse((-700 + i * 9, 80 + i * 6, 900 - i * 9, 1000 - i * 6), fill=round(i * 3.1))
    im = Image.composite(Image.new("RGB", im.size, BG), im, shade.resize(im.size, Image.BILINEAR))
    d = ImageDraw.Draw(im)

    cx, cy = PEAK_AT[0] + LOOP["dx"] * k, PEAK_AT[1] + LOOP["dy"] * k
    rx, ry = LOOP["rx"] * k, LOOP["ry"] * k

    def on_loop(deg):
        a = math.radians(deg)
        return ((cx + rx * math.cos(a)) * S, (cy + ry * math.sin(a)) * S)

    d.line([on_loop(a / 2) for a in range(0, 722)], fill=PAPER, width=7 * S)
    for a in range(0, 360, 6):          # dashes
        d.line([on_loop(a + t / 4) for t in range(0, 15)], fill=BROWN, width=3 * S)
    num = font("IBMPlexMono.ttf", 15 * S)
    for i in range(LOOP["stops"]):
        x, y = on_loop(LOOP["start"] + i * 360 / LOOP["stops"])
        r = 14 * S
        d.ellipse((x - r, y - r, x + r, y + r), fill=PAPER, outline=BROWN, width=2 * S)
        d.text((x, y), str(i + 1), font=num, fill=FG, anchor="mm")

    x, y = PEAK_AT[0] * S, PEAK_AT[1] * S
    d.polygon([(x - 11 * S, y + 7 * S), (x, y - 12 * S), (x + 11 * S, y + 7 * S)], fill=FG)
    d.text((x, y + 26 * S), "MT TAMALPAIS · 2,571 FT", font=font("IBMPlexMono.ttf", 13 * S), fill=FG, anchor="mm", stroke_width=2 * S, stroke_fill=PAPER)

    title = font("Nunito.ttf", 164 * S, 1000)
    d.text((54 * S, 418 * S), "MOUNT", font=title, fill=FG, anchor="ls")
    d.text((54 * S, 566 * S), "TAM", font=title, fill=PAPER, anchor="ls", stroke_width=4 * S, stroke_fill=BLUE)

    draw_mark(d, 60 * S, 46 * S, 38 * S, FG)
    d.text((108 * S, 62 * S), "MOUNT TAM WEBRING", font=font("IBMPlexMono.ttf", 17 * S), fill=FG, anchor="lm", stroke_width=2 * S, stroke_fill=PAPER)

    out = os.path.join(ROOT, "public", "og.jpg")
    im.resize((W, H), Image.LANCZOS).save(out, quality=86, optimize=True, progressive=True)
    print("og.jpg", os.path.getsize(out) // 1024, "KB")


def icon(size, radius):
    """The favicon.svg tile; `radius` is the corner radius on its 120-unit box."""
    n = size * 4
    im = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((0, 0, n - 1, n - 1), radius=radius * n // 120, fill=FG)
    draw_mark(d, TILE_MARK["x"] * n / 120, TILE_MARK["y"] * n / 120, TILE_MARK["width"] * n / 120, PAPER)
    return im.resize((size, size), Image.LANCZOS)


def svg():
    k = TILE_MARK["width"] / ART[2]
    move = f'translate({TILE_MARK["x"]} {TILE_MARK["y"]}) scale({k:.4f}) translate({-ART[0]} {-ART[1]})'
    paths = "".join(f'<path fill="{color or PAPER}" d="{path}"/>' for color, path in artwork())
    with open(os.path.join(ROOT, "public", "favicon.svg"), "w") as f:
        f.write(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" rx="24" fill="{FG}"/><g transform="{move}">{paths}</g></svg>\n')


if __name__ == "__main__":
    preview()
    svg()
    # iOS rounds the corners itself, so the touch icon is a full square.
    icon(180, 0).convert("RGB").save(os.path.join(ROOT, "public", "apple-touch-icon.png"), optimize=True)
    icon(48, 24).save(os.path.join(ROOT, "public", "favicon.ico"), sizes=[(16, 16), (32, 32), (48, 48)])
