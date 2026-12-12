"""Draw the extension icons: a window whose tab strip holds three colored tab groups.

Usage: python3 tests/make_icons.py   (writes extension/icons/icon{16,32,48,128}.png)
"""
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "extension" / "icons"
S = 512  # drawn large, then scaled down


def draw() -> Image.Image:
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((0, 0, S - 1, S - 1), radius=112, fill="#1e2a3a")
    colors = ["#1a73e8", "#f9ab00", "#d01884"]
    left, right, gap = 76, 436, 18
    width = (right - left - 2 * gap) / 3
    for i, color in enumerate(colors):
        x0 = left + i * (width + gap)
        d.rounded_rectangle((x0, 104, x0 + width, 236), radius=30, fill=color)
    d.rounded_rectangle((left, 196, right, 436), radius=34, fill="#ffffff")
    return img


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    big = draw()
    for size in (16, 32, 48, 128):
        big.resize((size, size), Image.LANCZOS).save(OUT / f"icon{size}.png")
    print("wrote", sorted(p.name for p in OUT.glob("*.png")))


if __name__ == "__main__":
    main()
