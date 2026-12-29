"""Shared helpers for the data scripts (stdlib only, Python 3.9+)."""

import json
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASEMAPS_DIR = ROOT / "data" / "basemaps"
EVENTS_DIR = ROOT / "data" / "events"
EXPORTS_DIR = ROOT / "exports"
QUERY_FILE = ROOT / "queries" / "events_by_year.rq"

USER_AGENT = "ChronoGlobe/0.1 (personal historical globe project)"


def http_get(url, accept=None, timeout=120):
    headers = {"User-Agent": USER_AGENT}
    if accept:
        headers["Accept"] = accept
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=timeout) as res:
        return res.read()


def format_year(year):
    return f"{-year} BC" if year < 0 else f"AD {year}"


def step_year(year, delta):
    """Same as js/timeline.js stepYear: there is no year 0."""
    nxt = year + delta
    if year < 0 and nxt >= 0:
        nxt += 1
    if year > 0 and nxt <= 0:
        nxt -= 1
    return nxt


def wikidata_year_start(year):
    """Same as js/timeline.js wikidataYearStart (astronomical numbering)."""
    astro = year + 1 if year < 0 else year
    sign = "-" if astro < 0 else ""
    return f"{sign}{abs(astro):04d}-01-01T00:00:00Z"


def load_index():
    path = BASEMAPS_DIR / "index.json"
    if not path.exists():
        raise SystemExit("No border data yet -- run: npm run fetch-data")
    return sorted(json.loads(path.read_text())["years"], key=lambda s: s["year"])
