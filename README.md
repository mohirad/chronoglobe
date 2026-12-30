# ChronoGlobe

A 3D globe of historical borders by year. Pick any year from 3000 BC to today to see who ruled where, click a territory for its Wikipedia summary, and see that year's notable events pinned where they happened. Any snapshot can be exported as a KML layer for Google Earth.

It's a static web app with no build step. The globe is [CesiumJS](https://cesium.com/platform/cesiumjs/), loaded from a CDN, and it needs no API keys. A few stdlib-only Python scripts download data and build the Google Earth exports.

## Run locally

Requires Python 3.9+. Node 18+ is only needed for `npm` shortcuts and the JS tests.

```bash
./run.sh          # first run downloads the border data (~120 MB), then opens http://localhost:8090
```

Or step by step:

```bash
npm run fetch-yearly   # download year-by-year borders into data/cliopatria/ (git-ignored, ~1 min)
npm run fetch-data     # download detailed border snapshots into data/basemaps/ (git-ignored)
npm start              # serve on http://localhost:8090
npm test               # JS + Python unit tests
```

Opening `index.html` directly with `file://` won't work, because browsers block ES modules there.

## Using it

- **Search:** type a place, empire, person or event, for example "Battle of Hastings" or "Ottoman Empire". The globe flies to it, jumps to its year (point in time, start date or founding date from Wikidata) and shows its Wikipedia summary. Without its own coordinates, a result uses its location or capital.
- **Timeline (bottom):** drag the slider, or click the year to type one ("1492", "500 BC", "-44"). The ticks under the slider mark border snapshots; click one to jump to it. ‹ and › jump to the previous or next snapshot.
- **Keyboard:** ← / → step one year (hold Shift for ten), [ / ] jump between snapshots, Space plays or pauses. The ⚙ menu lists these too.
- **Play:** ▶ animates through time; the chip next to it cycles through 1, 10, 25 or 100 years per step. While playing, only saved events are shown; live Wikidata lookups resume when you pause.
- **Settings (⚙):** turn live Wikidata event lookups on or off, and show the overlapping shapes that are normally hidden.
- **Borders:** by default borders change year by year: there are about 500 border periods from 3400 BC to AD 2024, changing every year or two in modern times. The label under the year says how long the current borders last ("borders unchanged AD 1815 – AD 1819"), and [ ] jump to the previous or next change. In ⚙ → Borders you can switch to **Detailed snapshots** instead: about 55 years only (1492, 1815, 1914, …), but those also map peoples and cultural areas that the yearly data leaves blank.
- **Names:** each territory is labelled with its name in that year. When another power controlled it, that power is shown underneath in gold, for example "Lombardy (Austrian Empire)" in 1815. Large states are labelled from far away and smaller ones appear as you zoom in. Labels on the far side of the globe are hidden. Labels are always drawn above the coloured shapes.
- **Colours:** there are no border lines, so the globe stays clean from far away. Each power gets one colour for all of its land, including pieces cut off from the rest, and neighbouring powers always get different colours. Pointing at a territory lights it up.
- **Territories:** click one to see its ruler or overlord, the precision of its border, and the best-matching Wikipedia article. Matching favours historical polities and peoples over modern towns with the same name. The panel also lists that year's events inside the territory's bounding area.
- **Events:** gold dots are Wikidata items with a date in that year, a location, an English Wikipedia article and at least 5 language editions. Click one for its summary.

## Data sources

| What | Source | License |
| --- | --- | --- |
| Year-by-year borders (default) | [Cliopatria](https://github.com/Seshat-Global-History-Databank/cliopatria), Seshat Global History Databank ([paper](https://doi.org/10.1038/s41597-025-04516-9)) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Detailed border snapshots | [aourednik/historical-basemaps](https://github.com/aourednik/historical-basemaps) | GPL-3.0 |
| Events by year and place | [Wikidata](https://www.wikidata.org) query service | CC0 |
| Country and event summaries | [Wikipedia REST API](https://en.wikipedia.org/api/rest_v1/) | CC BY-SA |
| Base imagery | [NASA Blue Marble shaded relief and bathymetry](https://nasa-gibs.github.io/gibs-api-docs/) via GIBS, no modern roads or cities | public domain |
| Offline fallback imagery | Natural Earth II (bundled with Cesium) | public domain |

**GeaCron:** [GeaCron](https://geacron.com/home-en/) was the original inspiration. Its maps are "All Rights Reserved", it has no public API, and it sells its vector database commercially, so this project doesn't scrape it. If you license that database, it can be added as another snapshot source in `js/sources.js` and `scripts/`.

**Changes made to Cliopatria** (`scripts/fetch_cliopatria.py`): umbrella entities such as "(British Empire)" aren't drawn but become the ruler shown under their members; "X subject to Y" relations set Y as X's ruler; alliances and personal unions are left out; a shape that is mostly covered by other shapes is dropped and becomes their "part of"; coordinates are rounded to 0.001°.

Historical borders are approximate; in the snapshot data each feature's `BORDERPRECISION` says how approximate. Check important claims against other sources.

### One layer per place

Some snapshots mix eras or stack shapes. The 1920 file already has the USSR (founded 1922) drawn over Ukraine and Georgia, the 1938 file has Israel (1948) over Mandatory Palestine, and many 1492 Indigenous territories overlap. `scripts/overlaps.py` picks one shape per place in each snapshot. When one named shape lies at least 60% inside another:

1. **Full lifespan:** a shape whose start and end dates on Wikidata both exist and exclude the year is hidden, like the USSR in 1920.
2. **Start or end date only:** a shape ruled out by just one date is hidden when the shape it overlaps did exist, like Israel in 1938. This is a weaker signal because the date often belongs to a modern state with the same name.
3. **Otherwise:** the larger shape wins and the covered one is hidden.

Unclaimed land under a visible territory is hidden too. The **Show overlapping shapes** option in the ⚙ menu shows the hidden shapes again, and Google Earth exports use the same rules.

The dates are in `data/entity_dates.json`, written by `scripts/entity_dates.py` from Wikidata and committed so they can be reviewed. To fix a wrong match, edit the entry, set `"source": "manual"` so later runs keep your version, then re-run `python3 scripts/overlaps.py`. `fetch_basemaps.py` and `run.sh` run the overlap step automatically.

### Fast year changes

Turning a snapshot into 3D geometry takes about 0.5–1 s, longer for a big snapshot. To hide that:

- **Built ahead:** the snapshots either side of the current one (and further ahead while playing) are built hidden in the background. Stepping to one of them takes one frame, about 20 ms.
- **Draft first:** a year that isn't prepared yet first appears as a rough draft (about 10 km detail, no outlines), which builds 3–5 times faster, usually within half a second. The full-detail layer replaces it a moment later.
- **No blank globe:** the previous year stays on screen until the new one (or its draft) is ready, then they swap. While waiting, the year's tick pulses and the label says "loading borders".
- **Fast clicking:** picking another year cancels builds that are no longer wanted, and background preparation pauses while the year you asked for builds.
- **Lighter shapes:** shapes are simplified to about 1 km when loaded, roughly halving the vertices without any visible change at globe scale.
- **Memory cap:** up to 8 built snapshots are kept, at about 15–35 MB each; the least recently used are dropped first.

### Events

Live Wikidata queries take 20–40 seconds per year, and the public endpoint sometimes throttles to one request per minute. So the app looks for events in this order:

1. `data/events/<year>.json`, pre-fetched and committed to the repo
2. the browser's cache of earlier live lookups
3. a live Wikidata query, if **Live Wikidata events** is ticked

To pre-fetch more years:

```bash
python3 scripts/fetch_events.py --snapshots            # every border-snapshot year
python3 scripts/fetch_events.py 1400 1500 --delay 5    # a range
python3 scripts/fetch_events.py -- -44                 # BC years: put -- before the year
```

Fetching is resumable, because years already fetched are skipped. When rate-limited, the script waits and retries.

## Publishing

`npm run build:free` and `npm run build:paid` make a static copy of the site in `dist/`. The paid edition leaves out the GPL-3.0 snapshot data so it can be sold. Credits, licence notices, the disclaimer and the privacy note are on [about.html](about.html). See [PUBLISHING.md](PUBLISHING.md) for the pre-launch checklist, hosting and ways to charge.

## Google Earth

Google retired the Google Earth browser plugin and its API in 2015, so this project can't run inside Google Earth. Instead it exports KML layers that Google Earth imports.

```bash
python3 scripts/export_kml.py 1492 1914   # exports/chronoglobe_1492.kml, …
npm run export-kml                        # one KML per snapshot
npm run export-timeline                   # exports/chronoglobe_timeline.kmz, every snapshot with a time span
```

- **Google Earth on the web:** go to Projects → New project → Import KML file, then pick a per-year `.kml`. Each file has a few hundred to about 2,000 territories, well under the 10,000-feature import limit. Pre-fetched events for that year are included as star placemarks.
- **Google Earth Pro (desktop):** go to File → Open, then pick `chronoglobe_timeline.kmz` and use the time slider to step through snapshots. Google Earth Pro's handling of BC dates in time spans is untested.

Colours match the web globe: each ruling power keeps the same colour in every year.

## Backup and GitHub

- `npm run backup` (or `./scripts/backup.sh "message"`) commits everything and pushes to `origin`.
- GitHub Actions runs `npm test` on every push, as set up in `.github/workflows/ci.yml`.
- Border data and exports are git-ignored, because they can be regenerated. Pre-fetched events in `data/events/` are committed.

## Project layout

```
index.html                 App shell (Cesium from jsDelivr)
css/styles.css
js/app.js                  Globe, controls, side panel
js/sources.js              Border snapshots, Wikidata events, Wikipedia lookups
js/timeline.js             Pure helpers: years (no year 0), snapshots, query building, colours
queries/events_by_year.rq  SPARQL shared by the app and scripts/fetch_events.py
scripts/fetch_basemaps.py  Download border snapshots
scripts/fetch_events.py    Pre-fetch events per year
scripts/overlaps.py        Pick one shape per place in each snapshot
scripts/entity_dates.py    Look up existence dates for overlapping territories
scripts/export_kml.py      KML/KMZ export for Google Earth
scripts/backup.sh          Commit and push
tests/                     node --test and unittest suites
```
