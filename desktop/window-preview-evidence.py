"""Render the Windows smoke-test screenshots and their verified checkpoints."""

import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageOps


def render(recording: Path, destination: Path) -> None:
    checkpoints = json.loads((recording / "frames.json").read_text(encoding="utf-8"))
    if len(checkpoints) != 8 or not checkpoints[-1]["caption"].startswith("PASS:"):
        raise ValueError("A complete passing window-preview recording is required.")

    width, height = 820, 600
    label = ImageFont.load_default(size=15)
    caption = ImageFont.load_default(size=21)
    frames = []
    durations = []
    for checkpoint in checkpoints:
        with Image.open(recording / checkpoint["file"]) as screenshot:
            viewport = ImageOps.contain(screenshot.convert("RGB"), (800, 506))
        frame = Image.new("RGB", (width, height), "#101c19")
        frame.paste(viewport, ((width - viewport.width) // 2, 10 + (506 - viewport.height) // 2))
        draw = ImageDraw.Draw(frame)
        draw.text((18, 529), "VERTEX STUDIO  /  WINDOWS CI", font=label, fill="#97c3ab")
        draw.text((18, 553), checkpoint["caption"], font=caption, fill="#f0f6ef")
        frames.append(frame.quantize(colors=64))
        durations.append(checkpoint["holdMs"])

    frames[0].save(destination, save_all=True, append_images=frames[1:],
                   duration=durations, loop=0, optimize=True)


if __name__ == "__main__":
    render(Path(sys.argv[1]), Path(sys.argv[2]))
