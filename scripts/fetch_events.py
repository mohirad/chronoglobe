"""Pre-fetch notable located events from Wikidata into data/events/<year>.json.

Live Wikidata queries take 20-40 s per year, so the app reads these files
first. Wikidata content is CC0, so the files are committed to git.

    python3 scripts/fetch_events.py --snapshots        # every border-snapshot year
    python3 scripts/fetch_events.py 1400 1500          # a range (inclusive)
    python3 scripts/fetch_events.py 1492 --min-sitelinks 3

Years already fetched are skipped unless --force is given. Be polite to the
public query service: requests run one at a time.
"""

import argparse
import json
import sys
import time
import urllib.error
import urllib.parse

from common import EVENTS_DIR, QUERY_FILE, format_year, http_get, load_index, step_year, wikidata_year_start

WDQS = "https://query.wikidata.org/sparql"


def build_query(template, year, min_sitelinks):
    return (template.replace("{{START}}", wikidata_year_start(year))
            .replace("{{END}}", wikidata_year_start(step_year(year, 1)))
            .replace("{{MIN_SITELINKS}}", str(min_sitelinks)))


def dedupe(bindings):
    """Same shape as js/timeline.js dedupeEvents."""
    seen = {}
    for b in bindings:
        qid = b["e"]["value"].rsplit("/", 1)[-1]
        if qid in seen:
            continue
        seen[qid] = {
            "id": qid,
            "label": b.get("eLabel", {}).get("value", qid),
            "lat": float(b["lat"]["value"]),
            "lon": float(b["lon"]["value"]),
            "date": b["date"]["value"],
            "article": b.get("article", {}).get("value"),
            "sitelinks": int(b.get("links", {}).get("value", 0)),
        }
    return list(seen.values())


def fetch_year(template, year, min_sitelinks, retries=3):
    url = WDQS + "?" + urllib.parse.urlencode({"query": build_query(template, year, min_sitelinks)})
    for attempt in range(retries + 1):
        try:
            data = json.loads(http_get(url, accept="application/sparql-results+json", timeout=90))
            return dedupe(data["results"]["bindings"])
        except urllib.error.HTTPError as err:
            if err.code != 429 or attempt == retries:
                raise
            # The public endpoint sometimes throttles hard (1 request/min).
            retry_after = err.headers.get("Retry-After") or ""
            wait = int(retry_after) if retry_after.isdigit() else 65
            print(f"  rate-limited by Wikidata, waiting {wait}s", flush=True)
            time.sleep(wait)


def years_to_fetch(args):
    if args.snapshots:
        return [s["year"] for s in load_index() if s["year"] >= -3000]
    if not args.years:
        raise SystemExit("Give a year, a range (START END) or --snapshots")
    start = args.years[0]
    end = args.years[1] if len(args.years) > 1 else start
    years, y = [], start
    while y <= end:
        years.append(y)
        y = step_year(y, 1)
    return years


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("years", nargs="*", type=int, help="YEAR or START END (negative = BC)")
    parser.add_argument("--snapshots", action="store_true", help="fetch every border-snapshot year")
    parser.add_argument("--min-sitelinks", type=int, default=5)
    parser.add_argument("--delay", type=float, default=2, help="seconds between queries")
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    template = QUERY_FILE.read_text()
    EVENTS_DIR.mkdir(parents=True, exist_ok=True)
    for year in years_to_fetch(args):
        target = EVENTS_DIR / f"{year}.json"
        if target.exists() and not args.force:
            continue
        started = time.time()
        try:
            events = fetch_year(template, year, args.min_sitelinks)
        except Exception as err:
            print(f"{format_year(year)}: failed ({err})", file=sys.stderr)
            time.sleep(5)
            continue
        target.write_text(json.dumps(events, ensure_ascii=False, indent=0))
        print(f"{format_year(year)}: {len(events)} events ({time.time() - started:.0f}s)", flush=True)
        time.sleep(args.delay)


if __name__ == "__main__":
    main()
