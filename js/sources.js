// Network access: border snapshots, Wikidata events, Wikipedia summaries.

import { eventsQuery, dedupeEvents, historicalScore } from './timeline.js';

const LOCAL_BASEMAPS = 'data/basemaps/';
const REMOTE_BASEMAPS = 'https://raw.githubusercontent.com/aourednik/historical-basemaps/master/';
const WDQS = 'https://query.wikidata.org/sparql';
const WIKI_REST = 'https://en.wikipedia.org/w/rest.php/v1';
const WIKI_SUMMARY = 'https://en.wikipedia.org/api/rest_v1/page/summary/';

let basemapRoot = LOCAL_BASEMAPS;
let queryTemplate = null;

// Prefer the copy downloaded by scripts/fetch_basemaps.py; fall back to
// GitHub so the app still works before the data has been fetched.
export async function loadSnapshotIndex() {
  for (const root of [LOCAL_BASEMAPS, REMOTE_BASEMAPS]) {
    try {
      const res = await fetch(`${root}index.json`);
      if (!res.ok) continue;
      basemapRoot = root;
      return { years: (await res.json()).years, local: root === LOCAL_BASEMAPS };
    } catch {
      // try next root
    }
  }
  throw new Error('Could not load the historical-basemaps index (offline?)');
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

async function summary(title) {
  const res = await fetch(WIKI_SUMMARY + encodeURIComponent(title.replaceAll(' ', '_')));
  if (!res.ok) return null;
  const s = await res.json();
  return {
    title: s.title,
    extract: s.extract,
    thumbnail: s.thumbnail?.source ?? null,
    url: s.content_urls?.desktop?.page ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}`,
  };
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
