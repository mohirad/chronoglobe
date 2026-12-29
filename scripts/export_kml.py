"""Export border snapshots (plus any pre-fetched events) as Google Earth layers.

    python3 scripts/export_kml.py 1492 1815     # one .kml per listed snapshot year
    python3 scripts/export_kml.py --all         # one .kml per snapshot year
    python3 scripts/export_kml.py --timeline    # one .kmz with every snapshot on a time slider

Output goes to exports/. Per-year .kml files are the ones to import into
Google Earth on the web (Projects -> New -> Import KML file). The --timeline
.kmz uses <TimeSpan> so Google Earth Pro (desktop) can scrub through it with
its time slider; Google Earth on the web does not animate time.
"""

import argparse
import colorsys
import json
import zipfile
from urllib.parse import quote_plus
from xml.sax.saxutils import escape

from common import BASEMAPS_DIR, EVENTS_DIR, EXPORTS_DIR, format_year, load_index
from overlaps import load_overlaps

PRECISION = {1: "approximate", 2: "moderately precise", 3: "set by international law"}


def hue_for(key):
    """Same hash as js/timeline.js hueFor, so colours match the web globe."""
    h = 0
    for ch in key:
        h = (h * 31 + ord(ch)) & 0xFFFFFFFF
    return h % 360


def kml_color(key, alpha=0x80):
    r, g, b = colorsys.hls_to_rgb(hue_for(key) / 360, 0.5, 0.6)
    return f"{alpha:02x}{int(b * 255):02x}{int(g * 255):02x}{int(r * 255):02x}"  # KML is aabbggrr


def kml_year(year):
    """xsd:gYear, astronomical numbering (matches Wikidata): 1 BC -> 0000."""
    astro = year + 1 if year < 0 else year
    return f"{'-' if astro < 0 else ''}{abs(astro):04d}"


def ring(coords):
    return " ".join(f"{lon:.4f},{lat:.4f}" for lon, lat, *_ in coords)


def polygon_kml(rings):
    outer, *holes = rings
    inner = "".join(f"<innerBoundaryIs><LinearRing><coordinates>{ring(h)}</coordinates></LinearRing></innerBoundaryIs>"
                    for h in holes)
    return (f"<Polygon><tessellate>1</tessellate><outerBoundaryIs><LinearRing><coordinates>{ring(outer)}"
            f"</coordinates></LinearRing></outerBoundaryIs>{inner}</Polygon>")


def geometry_kml(geom):
    if not geom:
        return None
    if geom["type"] == "Polygon":
        polys = [geom["coordinates"]]
    elif geom["type"] == "MultiPolygon":
        polys = geom["coordinates"]
    else:
        return None
    polys = [p for p in polys if p and len(p[0]) >= 4]
    if not polys:
        return None
    return "<MultiGeometry>" + "".join(polygon_kml(p) for p in polys) + "</MultiGeometry>"


def feature_placemark(feature, year, styles):
    props = feature.get("properties") or {}
    name = (props.get("NAME") or "").strip()
    owner = (props.get("SUBJECTO") or "").strip() or name
    geom = geometry_kml(feature.get("geometry"))
    if not geom or not (name or owner):
        return None
    style_id = f"s{hue_for(owner)}"
    styles[style_id] = kml_color(owner)
    wiki = escape("https://en.wikipedia.org/w/index.php?search=" + quote_plus(name or owner))
    rows = [f"<b>{escape(format_year(year))}</b>"]
    if owner and owner != name:
        rows.append(f"Ruled by / part of: {escape(owner)}")
    if props.get("PARTOF"):
        rows.append(f"Cultural area: {escape(str(props['PARTOF']))}")
    rows.append(f"Border precision: {PRECISION.get(props.get('BORDERPRECISION'), 'unknown')}")
    rows.append(f'<a href="{wiki}">Wikipedia</a>')
    return (f"<Placemark><name>{escape(name or owner)}</name><styleUrl>#{style_id}</styleUrl>"
            f"<description><![CDATA[{'<br>'.join(rows)}]]></description>{geom}</Placemark>")


def event_placemark(ev):
    link = f'<a href="{ev["article"]}">Wikipedia</a>' if ev.get("article") else ""
    return (f"<Placemark><name>{escape(ev['label'])}</name><styleUrl>#event</styleUrl>"
            f"<description><![CDATA[{escape(ev['date'][:10])}<br>{link}]]></description>"
            f"<Point><coordinates>{ev['lon']:.4f},{ev['lat']:.4f}</coordinates></Point></Placemark>")


def snapshot_folder(snap, end_year, styles, with_time, hidden=frozenset()):
    year = snap["year"]
    geojson = json.loads((BASEMAPS_DIR / snap["filename"]).read_text())
    features = [f for i, f in enumerate(geojson["features"]) if i not in hidden]
    marks = [m for m in (feature_placemark(f, year, styles) for f in features) if m]
    events_file = EVENTS_DIR / f"{year}.json"
    if events_file.exists():
        events = json.loads(events_file.read_text())
        marks.append(f"<Folder><name>Events {escape(format_year(year))}</name>"
                     + "".join(event_placemark(e) for e in events) + "</Folder>")
    span = ""
    if with_time:
        span = f"<TimeSpan><begin>{kml_year(year)}</begin>{f'<end>{kml_year(end_year)}</end>' if end_year else ''}</TimeSpan>"
    return f"<Folder><name>{escape(format_year(year))}</name>{span}{''.join(marks)}</Folder>"


def document(name, body, styles):
    style_xml = "".join(
        f'<Style id="{sid}"><LineStyle><color>b0ffffff</color><width>1</width></LineStyle>'
        f"<PolyStyle><color>{color}</color></PolyStyle></Style>" for sid, color in sorted(styles.items()))
    style_xml += ('<Style id="event"><IconStyle><color>ff4ec1f2</color><scale>0.8</scale><Icon>'
                  "<href>https://maps.google.com/mapfiles/kml/shapes/star.png</href></Icon></IconStyle></Style>")
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document>'
            f"<name>{escape(name)}</name>{style_xml}{body}</Document></kml>")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("years", nargs="*", type=int, help="snapshot years to export (negative = BC)")
    parser.add_argument("--all", action="store_true", help="one KML per snapshot year")
    parser.add_argument("--timeline", action="store_true", help="single KMZ with all snapshots on a time slider")
    args = parser.parse_args()

    snapshots = [s for s in load_index() if (BASEMAPS_DIR / s["filename"]).exists()]
    overlaps = load_overlaps()  # one layer per place, same as the web globe
    EXPORTS_DIR.mkdir(exist_ok=True)

    if args.timeline:
        styles = {}
        folders = [snapshot_folder(s, snapshots[i + 1]["year"] if i + 1 < len(snapshots) else None, styles, True,
                                   overlaps.get(s["filename"], frozenset()))
                   for i, s in enumerate(snapshots)]
        out = EXPORTS_DIR / "chronoglobe_timeline.kmz"
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as kmz:
            kmz.writestr("doc.kml", document("ChronoGlobe timeline", "".join(folders), styles))
        print(f"Wrote {out}")
        return

    wanted = snapshots if args.all else [s for s in snapshots if s["year"] in set(args.years)]
    if not wanted:
        available = ", ".join(str(s["year"]) for s in snapshots)
        raise SystemExit(f"Pick snapshot years (or --all / --timeline). Available: {available}")
    for snap in wanted:
        styles = {}
        body = snapshot_folder(snap, None, styles, False, overlaps.get(snap["filename"], frozenset()))
        out = EXPORTS_DIR / f"chronoglobe_{snap['year']}.kml"
        out.write_text(document(f"ChronoGlobe {format_year(snap['year'])}", body, styles))
        print(f"Wrote {out}")


if __name__ == "__main__":
    main()
