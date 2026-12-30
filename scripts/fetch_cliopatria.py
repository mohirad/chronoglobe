"""Download Cliopatria and split it into one border file per period.

    python3 scripts/fetch_cliopatria.py               # download and convert
    python3 scripts/fetch_cliopatria.py --zip FILE    # convert a downloaded zip

Source: Cliopatria, Seshat Global History Databank
https://github.com/Seshat-Global-History-Databank/cliopatria (CC BY 4.0).

Cliopatria gives every polity shape a FromYear–ToYear range, so borders can
change from one year to the next (about 500 distinct periods from 3400 BC to
AD 2024). This script writes data/cliopatria/clio_<start year>.geojson for
each period plus an index.json in the same shape as historical-basemaps'
index, so the app can use either source.

Changes made to the data (as CC BY asks us to say): umbrella entities such as
"(British Empire)" are not drawn themselves but become the ruler of their
member territories; "X subject to Y" relations set Y as X's ruler; alliances
and personal unions are left out; coordinates are rounded to 0.001°.
"""

import argparse
import io
import json
import math
import re
import shutil
import zipfile

from common import ROOT, http_get

ZIP_URL = "https://raw.githubusercontent.com/Seshat-Global-History-Databank/cliopatria/main/cliopatria.geojson.zip"
OUT_DIR = ROOT / "data" / "cliopatria"

# Umbrellas that group peers rather than rule them: shown as "part of", and
# each member keeps its own colour.
GROUPINGS = {
    "(Anglo-Saxon England)", "(Brythonic Kingdoms)", "(Commonwealth of Nations)", "(Duchies of Poland)",
    "(Eighteen Kingdoms)", "(Five Dynasties and Ten Kingdoms)", "(Mahajanapadas)",
    "(Spring and Autumn States)", "(Taifas of Iberia)", "(Warring States China)",
}
SUBJECT_RE = re.compile(r"^\((.+?) (?:nominally )?subject to (.+)\)$")


def span(props):
    """(start, end) years; Cliopatria has a few year-0 bounds, the app has no year 0."""
    start = props["FromYear"] if props["FromYear"] != 0 else 1
    end = props["ToYear"] if props["ToYear"] != 0 else -1
    return start, end


def plain(name):
    return name[1:-1] if name.startswith("(") and name.endswith(")") else name


def members_of(props):
    return [m for m in (props.get("MemberOf") or "").split(";") if m]


def period_starts(rows):
    """Every year in which some shape starts or the year after one ends."""
    starts = set()
    for props in rows:
        start, end = span(props)
        starts.add(start)
        nxt = end + 1
        starts.add(1 if nxt == 0 else nxt)
    return sorted(starts)


def territories(rows, year):
    """The shapes to draw in `year`, each with NAME / SUBJECTO / PARTOF.

    `rows` are Cliopatria feature property dicts (with a "_i" index). Returns
    [(row index, properties)] for leaf polities only.
    """
    active = [p for p in rows if span(p)[0] <= year <= span(p)[1]]
    umbrellas = {m for p in active for m in members_of(p)}
    parent = {p["Name"]: members_of(p) for p in active}

    def top(name, seen=()):
        # Follow ruling (non-grouping) umbrellas up to the outermost one.
        ups = [m for m in parent.get(name, []) if m not in GROUPINGS and m not in seen and m in parent]
        return top(ups[0], seen + (name,)) if ups else name

    subject_to = {}
    for p in active:
        if p["Type"] == "RELATION":
            m = SUBJECT_RE.match(p["Name"])
            if m:
                subject_to.setdefault(m.group(1), m.group(2))

    out = []
    for p in active:
        if p["Type"] != "POLITY" or p["Name"] in umbrellas:
            continue
        name = plain(p["Name"])
        owner = top(p["Name"])
        ruler = plain(owner) if owner != p["Name"] else subject_to.get(p["Name"], "")
        if ruler == name:
            ruler = ""
        groups = [plain(m) for m in members_of(p) if m in GROUPINGS]
        start, end = span(p)
        out.append((p["_i"], {
            "NAME": name,
            "SUBJECTO": ruler,
            "PARTOF": groups[0] if groups else "",
            "WIKIPEDIA": p.get("Wikipedia") or "",
            "WIKIDATA": p.get("Wikidata") or "",
            "FROM": start,
            "TO": end,
        }))
    return out


def rounded_geometry(geometry):
    def r(ring):
        pts = []
        for lon, lat, *_ in ring:
            pt = [round(lon, 3), round(lat, 3)]
            if not pts or pts[-1] != pt:
                pts.append(pt)
        return pts

    polygons = [geometry["coordinates"]] if geometry["type"] == "Polygon" else geometry["coordinates"]
    polygons = [[r(ring) for ring in poly] for poly in polygons]
    polygons = [[ring for ring in poly if len(ring) >= 4] for poly in polygons]
    return {"type": "MultiPolygon", "coordinates": [poly for poly in polygons if poly]}


CELL = 0.5  # degrees; grid used to find shapes that sit inside other shapes


def raster_cells(geometry, step=CELL):
    """Grid cells (col, row) whose centres fall inside the MultiPolygon.

    Scanline fill with the even-odd rule, so holes are left out. A shape too
    small to cover any cell centre gets the cell of its first vertex.
    """
    cells = set()
    for poly in geometry["coordinates"]:
        edges = [(ring[i], ring[i + 1]) for ring in poly for i in range(len(ring) - 1)]
        lats = [pt[1] for ring in poly for pt in ring]
        r0, r1 = int((min(lats) + 90) // step), int((max(lats) + 90) // step)
        for row in range(r0, r1 + 1):
            y = row * step - 90 + step / 2
            xs = sorted(x1 + (y - y1) * (x2 - x1) / (y2 - y1)
                        for (x1, y1), (x2, y2) in edges if (y1 <= y) != (y2 <= y))
            for a, b in zip(xs[0::2], xs[1::2]):
                for col in range(int(math.ceil((a + 180) / step - 0.5)), int(math.floor((b + 180) / step - 0.5)) + 1):
                    cells.add((col, row))
    if not cells and geometry["coordinates"]:
        lon, lat = geometry["coordinates"][0][0][0]
        cells.add((int((lon + 180) // step), int((lat + 90) // step)))
    return cells


def drop_containers(shapes, cells):
    """Remove shapes that mostly contain other shapes (confederations, leagues).

    Cliopatria draws e.g. the German Confederation on top of Prussia, Bavaria
    and the rest; drawing both stacks the colours. The members are kept and
    the container becomes their "part of".
    """
    owners = {}  # cell → shapes covering it
    for i, _ in shapes:
        for c in cells[i]:
            owners.setdefault(c, []).append(i)
    containers = {}
    props = dict(shapes)
    # Biggest first, so a container's members are judged against the shapes
    # that stay, not against another container.
    for j, b in sorted(shapes, key=lambda s: -len(cells[s[0]])):
        cb = cells[j]
        if len(cb) < 8:  # too coarse on this grid to tell
            continue
        others = lambda c: [i for i in owners[c] if i != j and i not in containers]
        covered = sum(1 for c in cb if others(c))
        if covered < 0.7 * len(cb):
            continue  # France with Monaco inside it is not a container
        containers[j] = b["NAME"]
        for i in {i for c in cb for i in others(c)}:
            if len(cells[i] & cb) >= 0.6 * len(cells[i]) and not props[i]["PARTOF"]:
                props[i]["PARTOF"] = b["NAME"]
    return [(i, p) for i, p in shapes if i not in containers], containers


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--zip", help="use an already downloaded cliopatria.geojson.zip")
    args = parser.parse_args()

    if args.zip:
        data = open(args.zip, "rb").read()
    else:
        print("downloading Cliopatria (~47 MB)…", flush=True)
        data = http_get(ZIP_URL, timeout=600)
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        name = next(n for n in z.namelist() if n.endswith(".geojson"))
        features = json.loads(z.read(name))["features"]

    rows = []
    for i, f in enumerate(features):
        rows.append({**f["properties"], "_i": i})
    geometries = {}
    cells = {}
    dropped_names = {}

    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    OUT_DIR.mkdir(parents=True)
    starts = period_starts(rows)
    index = []
    for k, year in enumerate(starts):
        shapes = territories(rows, year)
        if not shapes:
            continue
        end = starts[k + 1] - 1 if k + 1 < len(starts) else year
        if end == 0:
            end = -1
        for i, _ in shapes:
            if i not in geometries:
                geometries[i] = rounded_geometry(features[i]["geometry"])
                cells[i] = raster_cells(geometries[i])
        shapes = [(i, p) for i, p in shapes if geometries[i]["coordinates"]]
        shapes, dropped = drop_containers(shapes, cells)
        for name in set(dropped.values()):
            dropped_names[name] = dropped_names.get(name, 0) + 1
        out = []
        for i, props in shapes:
            if True:
                out.append({"type": "Feature", "properties": props, "geometry": geometries[i]})
        filename = f"clio_{year}.geojson"
        with open(OUT_DIR / filename, "w") as fh:
            json.dump({"type": "FeatureCollection", "features": out}, fh, separators=(",", ":"))
        index.append({"year": year, "end": end, "filename": filename, "count": len(out)})
    # The last period with data runs to today.
    with open(OUT_DIR / "index.json", "w") as fh:
        json.dump({
            "source": "Cliopatria, Seshat Global History Databank",
            "url": "https://github.com/Seshat-Global-History-Databank/cliopatria",
            "license": "CC BY 4.0",
            "years": index,
        }, fh, indent=1)
    print(f"{len(index)} border periods written to {OUT_DIR}")
    print("drawn as 'part of' instead of on top:", ", ".join(f"{n} ({c})" for n, c in sorted(dropped_names.items())))


if __name__ == "__main__":
    main()
