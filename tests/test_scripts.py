"""Unit tests for the data scripts:  python3 -m unittest discover -s tests"""

import json
import subprocess
import sys
import unittest
import xml.dom.minidom
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import export_kml  # noqa: E402
import overlaps  # noqa: E402
import fetch_events  # noqa: E402
from common import step_year, wikidata_year_start  # noqa: E402

SQUARE = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]


class YearHelpers(unittest.TestCase):
    def test_step_year_skips_zero(self):
        self.assertEqual(step_year(-1, 1), 1)
        self.assertEqual(step_year(-5, 10), 6)

    def test_wikidata_year(self):
        self.assertEqual(wikidata_year_start(-44), "-0043-01-01T00:00:00Z")
        self.assertEqual(export_kml.kml_year(-1), "0000")


class SameAsJavaScript(unittest.TestCase):
    """The Python side must agree with js/timeline.js, so colours and queries match."""

    def run_js(self, expr):
        js = f"import * as t from './js/timeline.js'; console.log(JSON.stringify({expr}))"
        try:
            out = subprocess.run(["node", "--input-type=module", "-e", js], cwd=ROOT,
                                 capture_output=True, text=True, check=True)
        except FileNotFoundError:
            self.skipTest("node not installed")
        return out.stdout.strip()

    def test_hue(self):
        for key in ["Ottoman Empire", "Ming Chinese Empire", "Jōmon"]:
            self.assertEqual(str(export_kml.hue_for(key)), self.run_js(f"t.hueFor({key!r})"))

    def test_query(self):
        template = (ROOT / "queries" / "events_by_year.rq").read_text()
        py = fetch_events.build_query(template, -44, 5)
        js = self.run_js(f"t.eventsQuery({json.dumps(template)}, -44, 5)")
        self.assertEqual(py, json.loads(js))


class KmlExport(unittest.TestCase):
    def test_polygon_with_hole(self):
        geom = {"type": "Polygon", "coordinates": [SQUARE, [[2, 2], [4, 2], [4, 4], [2, 2]]]}
        kml = export_kml.geometry_kml(geom)
        self.assertIn("<innerBoundaryIs>", kml)
        self.assertIn("10.0000,10.0000", kml)

    def test_skips_points_and_empty(self):
        self.assertIsNone(export_kml.geometry_kml({"type": "Point", "coordinates": [1, 2]}))
        self.assertIsNone(export_kml.geometry_kml(None))

    def test_color_is_aabbggrr(self):
        self.assertRegex(export_kml.kml_color("Castile"), r"^80[0-9a-f]{6}$")

    def test_document_is_valid_xml(self):
        styles = {}
        feature = {"properties": {"NAME": "Castile & León", "SUBJECTO": "Castile", "BORDERPRECISION": 2},
                   "geometry": {"type": "MultiPolygon", "coordinates": [[SQUARE]]}}
        mark = export_kml.feature_placemark(feature, 1492, styles)
        event = export_kml.event_placemark({"label": "A <b> event", "date": "1492-10-12T00:00:00Z",
                                            "lat": 1, "lon": 2, "article": "https://en.wikipedia.org/wiki/X"})
        doc = export_kml.document("Test", mark + event, styles)
        xml.dom.minidom.parseString(doc.encode())  # raises if malformed
        self.assertIn("Castile &amp; León", doc)
        self.assertIn("moderately precise", doc)


def box(name, x0, y0, x1, y1):
    ring = [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]
    return {"properties": {"NAME": name}, "geometry": {"type": "Polygon", "coordinates": [ring]}}


class Overlaps(unittest.TestCase):
    """One layer per place: see scripts/overlaps.py for the rules."""

    def features(self):
        return [
            box("Empire", 0, 0, 10, 10),      # 0: big
            box("Province", 2, 2, 4, 4),      # 1: inside Empire
            box("Neighbour", 10, 0, 20, 10),  # 2: shares a border only
            box("", 6, 6, 8, 8),              # 3: unclaimed land under Empire
        ]

    def resolve(self, dates, year=1900):
        f = self.features()
        return overlaps.resolve(f, year, overlaps.find_conflicts({"features": f}), dates)

    def test_conflicts_ignore_shared_borders(self):
        c = overlaps.find_conflicts({"features": self.features()})
        self.assertEqual(c["pairs"], [[1, 0]])
        self.assertEqual(c["blanks"], [[3, [0]]])

    def test_larger_shape_wins_without_dates(self):
        self.assertEqual(self.resolve({}), [1, 3])

    def test_full_lifespan_hides_an_anachronism(self):
        # like the USSR (1922-1991) drawn in the 1920 snapshot
        hidden = self.resolve({"Empire": {"start": 1922, "end": 1991}}, year=1920)
        self.assertIn(0, hidden)
        self.assertNotIn(1, hidden)  # the province now shows
        self.assertNotIn(3, hidden)  # nothing visible covers the unclaimed land

    def test_start_date_only_decides_against_an_existing_shape(self):
        # like Israel (1948-) over Mandatory Palestine (1920-1948) in 1938
        hidden = self.resolve({"Empire": {"start": 1948}, "Province": {"start": 1920, "end": 1948}}, year=1938)
        self.assertIn(0, hidden)
        self.assertNotIn(1, hidden)

    def test_both_ruled_out_by_start_dates_falls_back_to_size(self):
        # like "Yemen" and "Yemen (UK)" in 1938, both matched to today's Yemen (1990-)
        dates = {"Empire": {"start": 1990}, "Province": {"start": 1990}}
        self.assertEqual(self.resolve(dates, year=1938), [1, 3])

    def test_ruled_out(self):
        self.assertEqual(overlaps.ruled_out({"start": 1922, "end": 1991}, 1920), "strong")
        self.assertEqual(overlaps.ruled_out({"start": 1991}, 1920), "weak")
        self.assertIsNone(overlaps.ruled_out({"start": 1900, "end": None}, 1920))
        self.assertIsNone(overlaps.ruled_out(None, 1920))


if __name__ == "__main__":
    unittest.main()


import fetch_cliopatria as clio  # noqa: E402


def clio_row(i, name, start, end, kind="POLITY", member_of=""):
    return {"_i": i, "Name": name, "FromYear": start, "ToYear": end, "Type": kind,
            "MemberOf": member_of, "Wikipedia": name, "Wikidata": ""}


class CliopatriaTests(unittest.TestCase):
    def test_periods_cover_starts_and_day_after_ends_without_year_zero(self):
        rows = [clio_row(0, "A", -10, -1), clio_row(1, "B", 1, 5)]
        self.assertEqual(clio.period_starts(rows), [-10, 1, 6])

    def test_umbrella_becomes_ruler_and_is_not_drawn(self):
        rows = [
            clio_row(0, "(British Empire)", 1800, 1900),
            clio_row(1, "United Kingdom", 1800, 1900, member_of="(British Empire)"),
            clio_row(2, "British Empire", 1800, 1900, member_of="(British Empire)"),
        ]
        out = {p["NAME"]: p for _, p in clio.territories(rows, 1815)}
        self.assertEqual(set(out), {"United Kingdom", "British Empire"})
        self.assertEqual(out["United Kingdom"]["SUBJECTO"], "British Empire")
        self.assertEqual(out["British Empire"]["SUBJECTO"], "")  # not its own ruler

    def test_groupings_are_part_of_not_rulers(self):
        rows = [
            clio_row(0, "(Warring States China)", -400, -300),
            clio_row(1, "Qin", -400, -300, member_of="(Warring States China)"),
        ]
        [(_, qin)] = clio.territories(rows, -350)
        self.assertEqual((qin["SUBJECTO"], qin["PARTOF"]), ("", "Warring States China"))

    def test_subject_relation_sets_ruler(self):
        rows = [
            clio_row(0, "Joseon", 1400, 1500),
            clio_row(1, "(Joseon nominally subject to Ming Dynasty)", 1400, 1500, kind="RELATION"),
        ]
        [(_, joseon)] = clio.territories(rows, 1450)
        self.assertEqual(joseon["SUBJECTO"], "Ming Dynasty")

    def test_container_mostly_covered_by_others_is_dropped(self):
        big = {"type": "MultiPolygon", "coordinates": [[SQUARE]]}
        left = {"type": "MultiPolygon", "coordinates": [[[[0, 0], [6, 0], [6, 10], [0, 10], [0, 0]]]]}
        right = {"type": "MultiPolygon", "coordinates": [[[[6, 0], [10, 0], [10, 10], [6, 10], [6, 0]]]]}
        tiny = {"type": "MultiPolygon", "coordinates": [[[[1, 1], [2, 1], [2, 2], [1, 2], [1, 1]]]]}
        cells = {i: clio.raster_cells(g) for i, g in enumerate([big, left, right, tiny])}
        shapes = [(0, {"NAME": "League", "PARTOF": ""}), (1, {"NAME": "L", "PARTOF": ""}), (2, {"NAME": "R", "PARTOF": ""})]
        kept, dropped = clio.drop_containers(shapes, cells)
        self.assertEqual(dropped, {0: "League"})
        self.assertEqual([p["PARTOF"] for _, p in kept], ["League", "League"])
        # A big shape with only a small enclave inside stays.
        kept, dropped = clio.drop_containers([(0, {"NAME": "France", "PARTOF": ""}), (3, {"NAME": "Monaco", "PARTOF": ""})], cells)
        self.assertEqual(dropped, {})


import build_site  # noqa: E402


class BuildSiteTests(unittest.TestCase):
    def make_tree(self, root):
        for name in build_site.APP_FILES:
            (root / name).write_text(name)
        for d in build_site.APP_DIRS + [build_site.GPL_DIR]:
            (root / d).mkdir(parents=True, exist_ok=True)
            (root / d / "index.json").write_text("{}")
        (root / "js" / "config.js").write_text("dev")

    def test_paid_edition_leaves_out_gpl_data(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            root, out = Path(tmp) / "src", Path(tmp) / "out"
            root.mkdir()
            self.make_tree(root)
            build_site.build(root, out, "paid", "mailto:x@example.com")
            self.assertFalse((out / build_site.GPL_DIR).exists())
            config = (out / "js" / "config.js").read_text()
            self.assertIn('"gplSnapshots": false', config)
            self.assertIn("mailto:x@example.com", config)
            self.assertTrue((out / "data" / "cliopatria" / "index.json").exists())
            self.assertIn("no-cache", (out / "_headers").read_text())
            self.assertEqual((root / "js" / "config.js").read_text(), "dev")  # source untouched

    def test_free_edition_ships_gpl_data_with_its_license(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            root, out = Path(tmp) / "src", Path(tmp) / "out"
            root.mkdir()
            self.make_tree(root)
            build_site.build(root, out, "free", gpl_license=lambda: b"GPL TEXT")
            self.assertEqual((out / build_site.GPL_DIR / "LICENSE").read_bytes(), b"GPL TEXT")
            self.assertIn('"gplSnapshots": true', (out / "js" / "config.js").read_text())
