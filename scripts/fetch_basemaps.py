"""Download the historical-basemaps border snapshots into data/basemaps/.

    python3 scripts/fetch_basemaps.py           # only files not downloaded yet
    python3 scripts/fetch_basemaps.py --force   # re-download everything

Source: https://github.com/aourednik/historical-basemaps (GPL-3.0).
About 60 files / ~80 MB. The folder is git-ignored because it can always be
re-downloaded.
"""

import argparse
import json
import sys

import overlaps
from common import BASEMAPS_DIR, http_get

RAW = "https://raw.githubusercontent.com/aourednik/historical-basemaps/master/"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    BASEMAPS_DIR.mkdir(parents=True, exist_ok=True)
    index_bytes = http_get(RAW + "index.json")
    (BASEMAPS_DIR / "index.json").write_bytes(index_bytes)
    snapshots = json.loads(index_bytes)["years"]

    for i, snap in enumerate(snapshots, 1):
        target = BASEMAPS_DIR / snap["filename"]
        if target.exists() and not args.force:
            continue
        print(f"[{i}/{len(snapshots)}] {snap['filename']}", flush=True)
        try:
            target.write_bytes(http_get(RAW + "geojson/" + snap["filename"]))
        except Exception as err:  # keep going; a re-run picks up what failed
            print(f"  failed: {err}", file=sys.stderr)
    print(f"Border data ready in {BASEMAPS_DIR}")
    print("Finding overlapping shapes (about a minute)…")
    overlaps.main()


if __name__ == "__main__":
    main()
