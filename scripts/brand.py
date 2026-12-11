"""
Builds every icon from the brand mark (packages/ui/brand/strike-mark.svg): the SVG favicon, favicon.ico,
PNG icons, the Apple touch icon, a maskable icon and the web manifests, for the site and the app.
The mark stays white; the tile is the brand canvas so the icon reads on light and dark browser chrome.

Usage: python3 scripts/brand.py   (needs rsvg-convert and Pillow)
"""
import json
import re
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
MARK = (ROOT / "packages/ui/brand/strike-mark.svg").read_text()
VIEWBOX = re.search(r'viewBox="([^"]+)"', MARK).group(1)
PATH_D = re.search(r'\sd="([^"]+)"', MARK).group(1)
VW, VH = (float(x) for x in VIEWBOX.split()[2:])
CANVAS = "#08090b"
TARGETS = [ROOT / "apps/web/public", ROOT / "apps/app/public"]


def tile_svg(size: int, mark_width: float, radius: float, border: bool) -> str:
    """A square icon: brand canvas with the white mark centred (optically nudged 2% up)."""
    s = mark_width / VW
    w, h = VW * s, VH * s
    x, y = (size - w) / 2, (size - h) / 2 - size * 0.02
    stroke = f' stroke="rgba(255,255,255,0.10)" stroke-width="{size / 64:.3f}"' if border else ""
    inset = size / 128 if border else 0
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}">'
        f'<rect x="{inset:.3f}" y="{inset:.3f}" width="{size - 2 * inset:.3f}" height="{size - 2 * inset:.3f}" rx="{radius:.2f}" fill="{CANVAS}"{stroke}/>'
        f'<g transform="translate({x:.3f} {y:.3f}) scale({s:.6f})"><path fill="#ffffff" fill-rule="evenodd" d="{PATH_D}"/></g>'
        f"</svg>\n"
    )


def render(svg: str, px: int, out: Path) -> None:
    with tempfile.NamedTemporaryFile("w", suffix=".svg", delete=False) as f:
        f.write(svg)
    subprocess.run(["rsvg-convert", "-w", str(px), "-h", str(px), f.name, "-o", str(out)], check=True)


def manifest(name: str, start_url: str, display: str) -> str:
    return json.dumps(
        {
            "name": name,
            "short_name": "STRIKE",
            "start_url": start_url,
            "display": display,
            "background_color": CANVAS,
            "theme_color": CANVAS,
            "icons": [
                {"src": "/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
                {"src": "/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
                {"src": "/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
            ],
        },
        indent=2,
    ) + "\n"


def main() -> None:
    rounded = tile_svg(64, mark_width=40, radius=14, border=True)  # browser tab favicon (SVG)
    small = tile_svg(64, mark_width=44, radius=12, border=False)  # raster favicons: bigger mark, no hairline
    full = tile_svg(512, mark_width=300, radius=0, border=False)  # Apple touch: iOS rounds the corners itself
    maskable = tile_svg(512, mark_width=250, radius=0, border=False)  # inside the 80% safe zone
    app_icon = tile_svg(512, mark_width=300, radius=112, border=False)

    for out in TARGETS:
        out.mkdir(parents=True, exist_ok=True)
        (out / "favicon.svg").write_text(rounded)
        with tempfile.TemporaryDirectory() as tmp:
            pngs = []
            for px in (16, 32, 48):
                p = Path(tmp) / f"f{px}.png"
                render(small, px, p)
                pngs.append(Image.open(p).convert("RGBA"))
            pngs[-1].save(out / "favicon.ico", format="ICO", sizes=[(16, 16), (32, 32), (48, 48)], append_images=pngs[:-1])
        render(full, 180, out / "apple-touch-icon.png")
        render(app_icon, 192, out / "icon-192.png")
        render(app_icon, 512, out / "icon-512.png")
        render(maskable, 512, out / "icon-maskable-512.png")

    (ROOT / "apps/web/public/site.webmanifest").write_text(manifest("STRIKE", "/", "browser"))
    (ROOT / "apps/app/public/app.webmanifest").write_text(manifest("STRIKE testnet", "/trade", "standalone"))
    print("icons written to", ", ".join(str(t.relative_to(ROOT)) for t in TARGETS))


if __name__ == "__main__":
    main()
