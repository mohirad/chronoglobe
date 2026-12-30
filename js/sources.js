// Network access: border snapshots, Wikidata events, Wikipedia summaries.

import { EDITION } from './config.js';
import {
  eventsQuery, dedupeEvents, historicalScore, parseWikidataYear, firstClaim, simplifyGeoJson,
} from './timeline.js';

const LOCAL_BASEMAPS = 'data/basemaps/';
// ~1 km: invisible at globe scale, but halves the vertices Cesium has to
// turn into 3D geometry, which is most of the time a year change takes.
const SIMPLIFY_DEGREES = 0.01;
const REMOTE_BASEMAPS = 'https://raw.githubusercontent.com/aourednik/historical-basemaps/master/';
const WDQS = 'https://query.wikidata.org/sparql';
const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';
const WIKI_REST = 'https://en.wikipedia.org/w/rest.php/v1';
const WIKIPEDIA_API = 'https://en.wikipedia.org/w/api.php';
const WIKI_SUMMARY = 'https://en.wikipedia.org/api/rest_v1/page/summary/';

// Two border sources:
//  - "yearly": Cliopatria (Seshat, CC BY 4.0), ~500 periods so borders change
//    from year to year; made by scripts/fetch_cliopatria.py.
//  - "snapshots": historical-basemaps (GPL-3.0), ~55 detailed snapshots that
//    also map peoples and cultural areas; GitHub is the fallback copy.
export const BORDER_SOURCES = {
  yearly: { roots: ['data/cliopatria/'], label: 'Cliopatria (Seshat), CC BY 4.0' },
  snapshots: { roots: [LOCAL_BASEMAPS, REMOTE_BASEMAPS], label: 'historical-basemaps, GPL-3.0' },
};

let basemapRoot = LOCAL_BASEMAPS;
let queryTemplate = null;

// Index of the chosen source, falling back to the other one if it hasn't
// been downloaded. Returns which source was actually used.
export async function loadSnapshotIndex(preferred = 'yearly') {
  let order = preferred === 'snapshots' ? ['snapshots', 'yearly'] : ['yearly', 'snapshots'];
  if (!EDITION.gplSnapshots) order = ['yearly'];
  for (const source of order) {
    for (const root of BORDER_SOURCES[source].roots) {
      try {
        const res = await fetch(`${root}index.json`);
        if (!res.ok) continue;
        basemapRoot = root;
        return { years: (await res.json()).years, local: root !== REMOTE_BASEMAPS, source };
      } catch {
        // try next root
      }
    }
  }
  throw new Error('Could not load any border data (offline?)');
}

// Feature indexes to hide per snapshot (scripts/overlaps.py). Missing when
// borders come from GitHub or overlaps.py has not run: nothing is hidden then.
let overlaps = null;
export async function loadOverlaps() {
  if (overlaps) return overlaps;
  overlaps = {};
  if (basemapRoot !== LOCAL_BASEMAPS) return overlaps;
  try {
    const res = await fetch(`${LOCAL_BASEMAPS}overlaps.json`);
    if (res.ok) overlaps = await res.json();
  } catch {
    // optional file
  }
  return overlaps;
}

// GeoJSON for one snapshot, with features that overlap a better shape
// marked `_overlap: true` (see scripts/overlaps.py).
export async function loadSnapshotGeoJson(snapshot, tolerance = SIMPLIFY_DEGREES) {
  const [res, hide] = await Promise.all([fetch(snapshotUrl(snapshot)), loadOverlaps()]);
  if (!res.ok) throw new Error(`${snapshot.filename}: HTTP ${res.status}`);
  const geojson = simplifyGeoJson(await res.json(), tolerance);
  for (const i of hide[snapshot.filename] ?? []) {
    const f = geojson.features[i];
    if (f) f.properties = { ...f.properties, _overlap: true };
  }
  return geojson;
}

export function snapshotUrl(snapshot) {
  const dir = basemapRoot === REMOTE_BASEMAPS ? 'geojson/' : '';
  return `${basemapRoot}${dir}${snapshot.filename}`;
}

function cacheKey(year) {
  return `chronoglobe:events:${year}`;
}

function readCache(year) {
  try {
    const raw = localStorage.getItem(cacheKey(year));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeCache(year, events) {
  try {
    localStorage.setItem(cacheKey(year), JSON.stringify(events));
  } catch {
    // storage full or blocked -- caching is only a convenience
  }
}

// Returns { events, source } where source is 'bundled' | 'cache' | 'live' | 'none'.
// Live Wikidata queries take 20-40 s, so bundled files (scripts/fetch_events.py)
// are tried first.
export async function loadEvents(year, { live = true, signal } = {}) {
  try {
    const res = await fetch(`data/events/${year}.json`, { signal });
    if (res.ok) return { events: await res.json(), source: 'bundled' };
  } catch (err) {
    if (err.name === 'AbortError') throw err;
  }

  const cached = readCache(year);
  if (cached) return { events: cached, source: 'cache' };
  if (!live) return { events: [], source: 'none' };

  queryTemplate ??= await (await fetch('queries/events_by_year.rq')).text();
  const url = `${WDQS}?query=${encodeURIComponent(eventsQuery(queryTemplate, year))}`;
  const res = await fetch(url, { headers: { Accept: 'application/sparql-results+json' }, signal });
  if (!res.ok) throw new Error(`Wikidata returned ${res.status}`);
  const events = dedupeEvents((await res.json()).results.bindings);
  writeCache(year, events);
  return { events, source: 'live' };
}

export function articleTitle(articleUrl) {
  return decodeURIComponent(articleUrl.split('/wiki/').pop());
}

// Summaries are cached for the session so Wikipedia sees each article once.
const summaries = new Map();

function summary(title) {
  const key = title.replaceAll(' ', '_');
  if (!summaries.has(key)) {
    const p = loadSummary(key);
    p.catch(() => summaries.delete(key));
    summaries.set(key, p);
  }
  return summaries.get(key);
}

async function loadSummary(key) {
  const [res, image] = await Promise.all([fetch(WIKI_SUMMARY + encodeURIComponent(key)), freeImage(key)]);
  if (!res.ok) return null;
  const s = await res.json();
  return {
    title: s.title,
    extract: s.extract,
    image,
    url: s.content_urls?.desktop?.page ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(key)}`,
  };
}

// The summary's own thumbnail can be a non-free (fair use) image, which is
// only allowed on Wikipedia itself. Ask for the article's free image instead.
async function freeImage(key) {
  const qs = new URLSearchParams({
    action: 'query', prop: 'pageimages', piprop: 'thumbnail|name', pithumbsize: '320', pilicense: 'free',
    redirects: '1', titles: key.replaceAll('_', ' '), format: 'json', formatversion: '2', origin: '*',
  });
  try {
    const res = await fetch(`${WIKIPEDIA_API}?${qs}`);
    if (!res.ok) return null;
    const page = (await res.json()).query?.pages?.[0];
    if (!page?.thumbnail) return null;
    // The file page names the author and licence, which the image needs.
    return { src: page.thumbnail.source, page: `https://en.wikipedia.org/wiki/File:${encodeURIComponent(page.pageimage)}` };
  } catch {
    return null;
  }
}

export async function wikiForTitle(title) {
  return summary(title);
}

// Basemap names ("Castile", "Sisseton") are not exact article titles and
// often collide with modern places, so rank full-text search candidates by
// their short description and take the most "historical" one.
export async function wikiForName(name) {
  const res = await fetch(`${WIKI_REST}/search/page?q=${encodeURIComponent(name)}&limit=8`);
  if (!res.ok) return null;
  const pages = (await res.json()).pages ?? [];
  if (!pages.length) return null;
  const best = pages
    .map((page, rank) => ({ page, score: historicalScore(page.description) - rank * 0.1 }))
    .sort((a, b) => b.score - a.score)[0].page;
  return summary(best.key);
}

// ---- search ----------------------------------------------------------------

async function wikidata(params) {
  const qs = new URLSearchParams({ format: 'json', origin: '*', ...params });
  const res = await fetch(`${WIKIDATA_API}?${qs}`);
  if (!res.ok) throw new Error(`Wikidata returned ${res.status}`);
  return res.json();
}

export async function searchEntities(query) {
  const data = await wikidata({ action: 'wbsearchentities', search: query, language: 'en', uselang: 'en', limit: '7' });
  return (data.search ?? [])
    .filter((r) => !/disambiguation/i.test(r.description ?? ''))
    .map((r) => ({ id: r.id, label: r.label, description: r.description ?? '' }));
}

const TIME_PROPS = ['P585', 'P580', 'P571', 'P1619', 'P569']; // point in time, start, inception, opening, birth
const PLACE_PROPS = ['P276', 'P36', 'P159', 'P131', 'P17']; // location, capital, HQ, admin area, country

const coordOf = (claims) => firstClaim(claims, ['P625'], (v) => (v?.latitude != null ? { lat: v.latitude, lon: v.longitude } : null));

// Where and when to show a search result: its own coordinates, or those of
// its location/capital; its point in time, start date or founding date.
export async function entityPlace(id) {
  const entity = (await wikidata({ action: 'wbgetentities', ids: id, props: 'claims|sitelinks' })).entities[id];
  const claims = entity?.claims ?? {};
  const year = firstClaim(claims, TIME_PROPS, (v) => parseWikidataYear(v?.time));
  let coord = coordOf(claims);
  if (!coord) {
    const placeId = firstClaim(claims, PLACE_PROPS, (v) => v?.id ?? null);
    if (placeId) {
      const place = (await wikidata({ action: 'wbgetentities', ids: placeId, props: 'claims' })).entities[placeId];
      coord = coordOf(place?.claims);
    }
  }
  return { year, coord, wikiTitle: entity?.sitelinks?.enwiki?.title ?? null };
}
