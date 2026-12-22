"""Package the built Chrome extension for OfferPath's authenticated download."""

import json
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile


def package(frontend):
    source = frontend / "confirmation_dist"
    manifest = json.loads((source / "manifest.json").read_text(encoding="utf-8"))
    expected = json.loads((frontend / "package.json").read_text(encoding="utf-8"))["version"]
    if manifest["version"] != expected:
        raise ValueError("Build the Chrome extension for the current OfferPath release.")
    required = [
        manifest["background"]["service_worker"],
        manifest["side_panel"]["default_path"],
        manifest["action"]["default_icon"],
        "bridge.js",
        "frame.html",
        "frame.js",
    ]
    if not all((source / name).is_file() for name in required):
        raise ValueError("The Chrome extension build is incomplete.")
    dest = frontend / "public" / "offerpath-confirmation-chrome.zip"
    dest.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=dest.parent, suffix=".zip", delete=False) as temporary:
        pending = Path(temporary.name)
    try:
        with ZipFile(pending, "w", ZIP_DEFLATED) as archive:
            for file in sorted(source.rglob("*")):
                if file.is_file():
                    archive.write(file, file.relative_to(source).as_posix())
        pending.replace(dest)
    finally:
        pending.unlink(missing_ok=True)
    return dest


if __name__ == "__main__":
    print(package(Path(__file__).resolve().parents[1] / "frontend"))
