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


if __name__ == "__main__":
    unittest.main()
