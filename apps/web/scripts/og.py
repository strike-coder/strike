"""Renders the Open Graph image (1200×630): brand canvas, white mark, two-tone headline and the payoff curve.

Usage (from apps/web): python3 scripts/og.py   (needs rsvg-convert, Pillow and the Geist TTFs in /tmp/fonts)
"""
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[3]
MARK_SVG = ROOT / "packages/ui/brand/strike-mark.svg"
W, H = 1200, 630
BG, TEXT, TEXT2, TEXT3, WHITE, WARN = (8, 9, 11), (242, 243, 245), (155, 161, 171), (118, 124, 136), (255, 255, 255), (245, 184, 75)

im = Image.new("RGB", (W, H), BG)
d = ImageDraw.Draw(im)
for x in range(0, W, 24):
    for y in range(0, H, 24):
        d.point((x, y), fill=(28, 30, 34))


def font(path: str, size: int, weight: int) -> ImageFont.FreeTypeFont:
    f = ImageFont.truetype(path, size)
    try:
        f.set_variation_by_axes([weight])
    except Exception:
        pass
    return f


sans = lambda s, w=500: font("/tmp/fonts/Geist.ttf", s, w)
mono = lambda s, w=500: font("/tmp/fonts/GeistMono.ttf", s, w)

# The white mark, rendered from the brand source.
with tempfile.TemporaryDirectory() as tmp:
    png = Path(tmp) / "mark.png"
    subprocess.run(["rsvg-convert", "-h", "46", str(MARK_SVG), "-o", str(png)], check=True)
    mark = Image.open(png).convert("RGBA")
im.paste(mark, (72, 62), mark)
d.text((72 + mark.width + 14, 68), "STRIKE", font=sans(30), fill=TEXT)

# "Testnet live" pill.
d.rounded_rectangle((958, 68, 1128, 104), radius=18, outline=(70, 72, 78), fill=(20, 22, 26))
d.text((978, 76), "TESTNET LIVE", font=mono(16), fill=WHITE)

d.text((72, 200), "Pick a direction.", font=sans(84, 500), fill=TEXT)
d.text((72, 296), "Budget the risk.", font=sans(84, 500), fill=TEXT2)
d.text((76, 420), "Synthetic calls and puts on BTC and ETH, hedged on Hyperliquid,", font=sans(26, 400), fill=TEXT2)
d.text((76, 456), "sized to the USDC loss budget you set.", font=sans(26, 400), fill=TEXT2)

# Payoff curve: the budget floor, then the hockey stick.
x0, x1, y0 = 760, 1130, 560
for x in range(x0, x1, 12):
    d.line([(x, y0), (x + 6, y0)], fill=WARN, width=2)
# Drawn at 4× and scaled down so the line is anti-aliased.
SS = 4
layer = Image.new("RGBA", (W * SS, H * SS), (0, 0, 0, 0))
ld = ImageDraw.Draw(layer)
pts = []
for i in range(0, 201):
    s = 80 + 40 * i / 200
    v = 22.64 * max(s - 100, 0) - 100
    pts.append(((x0 + (x1 - x0) * i / 200) * SS, (y0 - (v + 100) * 0.42) * SS))
ld.line(pts, fill=WHITE + (255,), width=5 * SS, joint="curve")
layer = layer.resize((W, H), Image.LANCZOS)
im.paste(layer, (0, 0), layer)
d.text((x0, y0 + 14), "budget floor", font=mono(15), fill=WARN)
d.text((76, 560), "Testnet v1 · test assets have no value", font=mono(17), fill=TEXT3)

out = Path(__file__).resolve().parent.parent / "public/og.png"
im.save(out, optimize=True)
print(out.name, im.size)
