"""Decide which shapes to hide so each snapshot shows one layer per place.

historical-basemaps sometimes mixes eras in one snapshot: the 1920 file
already has the USSR (founded 1922) drawn over Ukraine and Georgia, and the
1938 file has Israel (1948) over Mandatory Palestine. Many indigenous
territories also overlap. For every pair of named shapes where one lies
mostly inside the other:

1. a shape whose full lifespan (data/entity_dates.json, from
   scripts/entity_dates.py plus manual fixes) excludes the snapshot year is
   hidden;
2. a shape ruled out only by a start or end date is hidden when the shape it
   overlaps is not ruled out;
3. otherwise the larger shape wins and the covered one is hidden.

Unclaimed land lying under a visible named shape is hidden as well.

    python3 scripts/overlaps.py      # writes data/basemaps/overlaps.json

The geometry pass is cached in data/basemaps/conflicts.json, so re-running
after editing entity_dates.json is fast. The web app and export_kml.py read
overlaps.json; fetch_basemaps.py runs this after a download.
"""

import json

from common import BASEMAPS_DIR, ROOT, load_index

COVERED = 0.6  # share of a shape that must lie inside another to count as "on top"
SAMPLES = 12   # sample grid per side inside the smaller shape's bounding box

OVERLAPS_FILE = BASEMAPS_DIR / "overlaps.json"
CONFLICTS_FILE = BASEMAPS_DIR / "conflicts.json"
DATES_FILE = ROOT / "data" / "entity_dates.json"


def polygons(geometry):
    if not geometry:
        return []
    if geometry["type"] == "Polygon":
        return [geometry["coordinates"]]
    if geometry["type"] == "MultiPolygon":
        return geometry["coordinates"]
    return []


def in_ring(x, y, ring):
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def ring_area(ring):
    return abs(sum(ring[i][0] * ring[i - 1][1] - ring[i - 1][0] * ring[i][1] for i in range(len(ring)))) / 2


def bbox_of(points):
    return (min(p[0] for p in points), min(p[1] for p in points), max(p[0] for p in points), max(p[1] for p in points))


def bboxes_touch(a, b):
    return a[0] <= b[2] and b[0] <= a[2] and a[1] <= b[3] and b[1] <= a[3]


def in_bbox(x, y, b):
    return b[0] <= x <= b[2] and b[1] <= y <= b[3]


class Shape:
    def __init__(self, index, feature):
        self.index = index
        self.name = ((feature.get("properties") or {}).get("NAME") or "").strip()
        # (outer, holes, bbox of outer) per part, so point tests can skip far-away parts
        self.parts = [(p[0], p[1:], bbox_of(p[0])) for p in polygons(feature.get("geometry")) if p and p[0]]
        self.valid = bool(self.parts)
        if not self.valid:
            return
        self.bbox = bbox_of([(b[0], b[1]) for *_, b in self.parts] + [(b[2], b[3]) for *_, b in self.parts])
        self.area = sum(ring_area(o) - sum(ring_area(h) for h in holes) for o, holes, _ in self.parts)
        self._samples = None

    def contains(self, x, y):
        for outer, holes, b in self.parts:
            if in_bbox(x, y, b) and in_ring(x, y, outer) and not any(in_ring(x, y, h) for h in holes):
                return True
        return False

    def samples(self):
        """Grid points inside this shape (computed once)."""
        if self._samples is None:
            x0, y0, x1, y1 = self.bbox
            dx, dy = (x1 - x0) / SAMPLES, (y1 - y0) / SAMPLES
            pts = [(x0 + (i + 0.5) * dx, y0 + (j + 0.5) * dy) for i in range(SAMPLES) for j in range(SAMPLES)]
            self._samples = [p for p in pts if self.contains(*p)]
        return self._samples


def is_covered(small, big):
    """True if at least COVERED of small's sample points lie inside big (exits early)."""
    pts = small.samples()
    if not pts:
        return False
    need = COVERED * len(pts)
    allowed_out = len(pts) - need
    inside = outside = 0
    for x, y in pts:
        if in_bbox(x, y, big.bbox) and big.contains(x, y):
            inside += 1
            if inside >= need:
                return True
        else:
            outside += 1
            if outside > allowed_out:
                return False
    return inside >= need


def find_conflicts(geojson):
    """Pairs (covered_index, covering_index), plus unclaimed shapes under named ones."""
    shapes = [s for s in (Shape(i, f) for i, f in enumerate(geojson["features"])) if s.valid]
    named = sorted((s for s in shapes if s.name), key=lambda s: -s.area)
    pairs = []
    for i, big in enumerate(named):
        for small in named[i + 1:]:
            if small.name != big.name and bboxes_touch(big.bbox, small.bbox) and is_covered(small, big):
                pairs.append([small.index, big.index])
    blanks = []
    for blank in (s for s in shapes if not s.name):
        under = [s.index for s in named if bboxes_touch(s.bbox, blank.bbox) and is_covered(blank, s)]
        if under:
            blanks.append([blank.index, under])
    return {"pairs": pairs, "blanks": blanks, "areas": {s.index: s.area for s in named}}


def ruled_out(dates, year):
    """'strong' if a full start-end lifespan excludes the year, 'weak' if only a
    start or an end date does (often a modern state of the same name, e.g.
    today's Ukraine "founded 1991"), else None."""
    if not dates:
        return None
    start, end = dates.get("start"), dates.get("end")
    if not ((start is not None and year < start) or (end is not None and year > end)):
        return None
    return "strong" if start is not None and end is not None else "weak"


def resolve(features, year, conflicts, entity_dates):
    name = lambda i: ((features[i].get("properties") or {}).get("NAME") or "").strip()
    area = lambda i: conflicts["areas"].get(str(i), conflicts["areas"].get(i, 0))
    out = {i: ruled_out(entity_dates.get(name(i)), year) for pair in conflicts["pairs"] for i in pair}

    # 1. A full lifespan that excludes the year hides the shape outright.
    hidden = {i for i, why in out.items() if why == "strong"}
    # 2. A partial date only decides between two overlapping shapes when the
    #    other one is not ruled out.
    for pair in conflicts["pairs"]:
        if any(i in hidden for i in pair):
            continue
        a, b = pair
        if out[a] and not out[b]:
            hidden.add(a)
        elif out[b] and not out[a]:
            hidden.add(b)
    # 3. Otherwise the larger shape wins (largest first, so survivors hide what they cover).
    for small, big in sorted(conflicts["pairs"], key=lambda p: -area(p[1])):
        if big not in hidden and small not in hidden:
            hidden.add(small)
    for blank, under in conflicts["blanks"]:
        if any(i not in hidden for i in under):
            hidden.add(blank)
    return sorted(hidden)


def load_json(path, default):
    return json.loads(path.read_text()) if path.exists() else default


def load_overlaps():
    """{filename: set(indexes)}; empty if overlaps.py has not been run."""
    return {k: set(v) for k, v in load_json(OVERLAPS_FILE, {}).items()}


def main():
    cache = load_json(CONFLICTS_FILE, {})
    entity_dates = load_json(DATES_FILE, {})
    result = {}
    for snap in load_index():
        path = BASEMAPS_DIR / snap["filename"]
        if not path.exists():
            continue
        geojson = json.loads(path.read_text())
        key = f"{path.stat().st_size}"
        entry = cache.get(snap["filename"])
        if not entry or entry.get("key") != key:
            print(f"{snap['filename']}: checking overlaps…", flush=True)
            entry = {"key": key, **find_conflicts(geojson)}
            cache[snap["filename"]] = entry
            CONFLICTS_FILE.write_text(json.dumps(cache))
        hidden = resolve(geojson["features"], snap["year"], entry, entity_dates)
        result[snap["filename"]] = hidden
        if hidden:
            print(f"{snap['filename']}: hiding {len(hidden)} shapes", flush=True)
    OVERLAPS_FILE.write_text(json.dumps(result))
    print(f"Wrote {OVERLAPS_FILE}")


if __name__ == "__main__":
    main()
