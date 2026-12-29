"""Look up when each overlapping territory existed, for scripts/overlaps.py.

Reads the overlap pairs found by overlaps.py (data/basemaps/conflicts.json),
matches each shape name to its English Wikipedia article's Wikidata item and
stores the item's start (P571 inception / P580) and end (P576 dissolved /
P582) years in data/entity_dates.json, which is committed so it can be
reviewed and corrected by hand.

    python3 scripts/overlaps.py        # find overlaps first
    python3 scripts/entity_dates.py    # look up names not in the file yet
    python3 scripts/overlaps.py        # re-resolve using the dates

Entries with "source": "manual" are never overwritten; use them to fix a
wrong match, e.g.
    "White Russia": {"source": "manual", "note": "anti-Bolshevik forces, not Belarus", "start": 1918, "end": 1920}
Names with no match are stored with "qid": null so they are not retried.
"""

import json
import re
import time
import urllib.error
import urllib.parse

from common import BASEMAPS_DIR, http_get
from overlaps import CONFLICTS_FILE, DATES_FILE, load_json

API = "https://www.wikidata.org/w/api.php"
WIKIPEDIA_API = "https://en.wikipedia.org/w/api.php"
BATCH = 50
START_PROPS = ["P571", "P580"]
END_PROPS = ["P576", "P582"]


def parse_year(time_value):
    """Wikidata JSON times use historical numbering: -0044 is 44 BC."""
    m = re.match(r"^([+-])(\d+)-", time_value or "")
    if not m:
        return None
    year = int(m.group(2)) * (-1 if m.group(1) == "-" else 1)
    return -1 if year == 0 else year


def first_year(claims, props):
    for prop in props:
        statements = [s for s in claims.get(prop, []) if s.get("rank") != "deprecated"]
        statements.sort(key=lambda s: s.get("rank") != "preferred")
        for s in statements:
            value = (s.get("mainsnak", {}).get("datavalue") or {}).get("value") or {}
            year = parse_year(value.get("time"))
            if year is not None:
                return year
    return None


def clean(name):
    """'Mandatory Palestine (GB)' -> 'Mandatory Palestine'."""
    return re.sub(r"\s*\([^)]*\)\s*$", "", name).strip()


def get_json(url, retries=4):
    for attempt in range(retries + 1):
        try:
            return json.loads(http_get(url))
        except urllib.error.HTTPError as err:
            if err.code != 429 or attempt == retries:
                raise
            retry_after = err.headers.get("Retry-After") or ""
            wait = int(retry_after) if retry_after.isdigit() else 30 * (attempt + 1)
            print(f"  rate-limited, waiting {wait}s", flush=True)
            time.sleep(wait)


def save(dates):
    DATES_FILE.write_text(json.dumps(dict(sorted(dates.items())), ensure_ascii=False, indent=1))


def wikidata_ids(titles):
    """{requested title: Wikidata id} via enwiki, following normalisation and redirects."""
    params = {"action": "query", "titles": "|".join(titles), "redirects": "1", "prop": "pageprops",
              "ppprop": "wikibase_item", "format": "json", "formatversion": "2"}
    data = get_json(WIKIPEDIA_API + "?" + urllib.parse.urlencode(params))["query"]
    hop = {}
    for step in data.get("normalized", []) + data.get("redirects", []):
        hop[step["from"]] = step["to"]
    item_by_title = {p["title"]: p.get("pageprops", {}).get("wikibase_item")
                     for p in data.get("pages", []) if not p.get("missing")}
    result = {}
    for title in titles:
        t, seen = title, set()
        while t in hop and t not in seen:
            seen.add(t)
            t = hop[t]
        if item_by_title.get(t):
            result[title] = item_by_title[t]
    return result


def entities(ids):
    params = {"action": "wbgetentities", "ids": "|".join(ids), "props": "claims|labels",
              "languages": "en", "format": "json"}
    return get_json(API + "?" + urllib.parse.urlencode(params)).get("entities", {})


def entry_for(entity):
    claims = entity.get("claims", {})
    return {
        "qid": entity["id"],
        "label": entity.get("labels", {}).get("en", {}).get("value"),
        "start": first_year(claims, START_PROPS),
        "end": first_year(claims, END_PROPS),
        "source": "wikidata",
    }


def main():
    conflicts = load_json(CONFLICTS_FILE, None)
    if conflicts is None:
        raise SystemExit("Run scripts/overlaps.py first to find the overlaps.")
    names = set()
    for filename, entry in conflicts.items():
        features = json.loads((BASEMAPS_DIR / filename).read_text())["features"]
        for pair in entry["pairs"]:
            for i in pair:
                names.add((features[i].get("properties") or {}).get("NAME", "").strip())
    names.discard("")

    dates = load_json(DATES_FILE, {})
    todo = sorted(n for n in names if n not in dates)  # manual and earlier entries are kept
    print(f"{len(names)} overlapping names, {len(todo)} to look up")

    for i in range(0, len(todo), BATCH):
        batch = todo[i:i + BATCH]
        candidates = {n: [n] + ([clean(n)] if clean(n) != n else []) for n in batch}
        titles = sorted({t for ts in candidates.values() for t in ts})
        ids = {}
        for j in range(0, len(titles), BATCH):
            ids.update(wikidata_ids(titles[j:j + BATCH]))
            time.sleep(0.5)
        items = entities(sorted(set(ids.values()))) if ids else {}
        for name in batch:
            qid = next((ids[t] for t in candidates[name] if t in ids), None)
            dates[name] = entry_for(items[qid]) if qid in items else {"qid": None, "source": "wikidata"}
        save(dates)  # resumable: finished batches are kept if a later one fails
        print(f"  {min(i + BATCH, len(todo))}/{len(todo)}", flush=True)
        time.sleep(1)

    save(dates)
    dated = sum(1 for d in dates.values() if d.get("start") is not None or d.get("end") is not None)
    print(f"Wrote {DATES_FILE} ({dated} with dates)")


if __name__ == "__main__":
    main()
