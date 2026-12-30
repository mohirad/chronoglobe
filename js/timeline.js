// Pure year/snapshot helpers. No DOM, no Cesium -- unit-tested in tests/.
//
// Years are historical numbering: -44 means 44 BC, there is no year 0.
// This matches historical-basemaps (world_bc1 = 1 BC = -1).

export function formatYear(year) {
  return year < 0 ? `${-year} BC` : `AD ${year}`;
}

// Border snapshots only exist for some years. Show the latest snapshot at or
// before the requested year; before the first one, show the first.
export function snapshotFor(year, snapshots) {
  let best = snapshots[0];
  for (const s of snapshots) {
    if (s.year <= year) best = s;
    else break;
  }
  return best;
}

export function neighbourSnapshot(year, snapshots, direction) {
  if (direction > 0) return snapshots.find((s) => s.year > year) ?? null;
  for (let i = snapshots.length - 1; i >= 0; i--) {
    if (snapshots[i].year < year) return snapshots[i];
  }
  return null;
}

export function sortSnapshots(indexYears) {
  return [...indexYears].sort((a, b) => a.year - b.year);
}

// Step the year slider, skipping the non-existent year 0.
export function stepYear(year, delta) {
  let next = year + delta;
  if (year < 0 && next >= 0) next += 1; // 1 BC -> AD 1 is one step
  if (year > 0 && next <= 0) next -= 1;
  return next;
}

// Wikidata's query service stores dates in astronomical numbering
// (year 0000 = 1 BC), so BC years shift by one.
export function wikidataYearStart(year) {
  const astro = year < 0 ? year + 1 : year;
  const sign = astro < 0 ? '-' : '';
  return `${sign}${String(Math.abs(astro)).padStart(4, '0')}-01-01T00:00:00Z`;
}

export function eventsQuery(template, year, minSitelinks = 5) {
  return template
    .replaceAll('{{START}}', wikidataYearStart(year))
    .replaceAll('{{END}}', wikidataYearStart(stepYear(year, 1)))
    .replaceAll('{{MIN_SITELINKS}}', String(minSitelinks));
}

// SPARQL returns one row per (event, coordinate, date) combination.
export function dedupeEvents(bindings) {
  const seen = new Map();
  for (const b of bindings) {
    const id = b.e.value.split('/').pop();
    if (seen.has(id)) continue;
    seen.set(id, {
      id,
      label: b.eLabel?.value ?? id,
      lat: Number(b.lat.value),
      lon: Number(b.lon.value),
      date: b.date.value,
      article: b.article?.value ?? null,
      sitelinks: Number(b.links?.value ?? 0),
    });
  }
  return [...seen.values()];
}

// Wikidata's JSON API (unlike its query service) uses historical numbering:
// "-0044-03-15T00:00:00Z" is 44 BC. Returns null for unparseable values.
export function parseWikidataYear(time) {
  const m = /^([+-])(\d+)-/.exec(time ?? '');
  if (!m) return null;
  const year = Number(m[2]) * (m[1] === '-' ? -1 : 1);
  return year === 0 ? -1 : year;
}

// First usable value of the first property that has one, skipping
// deprecated statements and preferring "preferred" rank.
export function firstClaim(claims, props, pick) {
  for (const prop of props) {
    const statements = (claims?.[prop] ?? []).filter((s) => s.rank !== 'deprecated');
    statements.sort((a, b) => (b.rank === 'preferred') - (a.rank === 'preferred'));
    for (const s of statements) {
      const value = pick(s.mainsnak?.datavalue?.value);
      if (value != null) return value;
    }
  }
  return null;
}

// Position of a year along the slider, 0..1.
export function sliderFraction(year, min, max) {
  return Math.min(1, Math.max(0, (year - min) / (max - min)));
}

const HISTORICAL =/\b(empire|kingdom|dynasty|people|peoples|tribe|tribes|tribal|ethnic|indigenous|sultanate|caliphate|khanate|culture|tradition|civili[sz]ation|confederacy|confederation|republic|duchy|principality|polity|realm|chiefdom|emirate|shogunate|historical|ancient|medieval|former|precolonial)\b/i;
const MODERN = /\b(city|town|village|county|township|municipality|census|borough|province|prefecture|autonomous community|school|university|park|footballer|album|film|song|band|novel|ship|surname|given name|disambiguation|same term)\b/i;

// Score a Wikipedia short description for "is this the historical polity?"
export function historicalScore(description = '') {
  return (HISTORICAL.test(description) ? 2 : 0) - (MODERN.test(description) ? 2 : 0);
}

// Stable colour per ruling power, so an empire keeps its colour across years.
export function hueFor(key) {
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}

// Douglas–Peucker simplification of one closed ring of [lon, lat] points.
// Points closer than `tolerance` degrees to the simplified line are dropped.
// Rings that would collapse below a triangle are returned unchanged.
export function simplifyRing(ring, tolerance) {
  if (ring.length < 5) return ring;
  const keep = new Uint8Array(ring.length);
  keep[0] = 1; keep[ring.length - 1] = 1;
  const tol2 = tolerance * tolerance;
  const stack = [[0, ring.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = ring[a]; const [bx, by] = ring[b];
    const dx = bx - ax; const dy = by - ay; const len2 = dx * dx + dy * dy;
    let best = -1; let bestI = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = ring[i];
      const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
      const ex = px - ax - t * dx; const ey = py - ay - t * dy;
      const d2 = ex * ex + ey * ey;
      if (d2 > best) { best = d2; bestI = i; }
    }
    if (best > tol2) { keep[bestI] = 1; stack.push([a, bestI], [bestI, b]); }
  }
  const out = ring.filter((_, i) => keep[i]);
  return out.length >= 4 ? out : ring;
}

// Simplify every polygon ring in a GeoJSON FeatureCollection in place.
// Features are never dropped, so feature indexes (used by overlaps.json) stay valid.
export function simplifyGeoJson(geojson, tolerance) {
  for (const f of geojson.features) {
    const g = f.geometry;
    if (!g) continue;
    if (g.type === 'Polygon') g.coordinates = g.coordinates.map((r) => simplifyRing(r, tolerance));
    else if (g.type === 'MultiPolygon') g.coordinates = g.coordinates.map((p) => p.map((r) => simplifyRing(r, tolerance)));
  }
  return geojson;
}

// Read a typed year: "1492", "AD 1492", "500 BC", "500 BCE", "-500", "44bc".
// Returns historical numbering (no year 0) or null if it isn't a year.
export function parseYear(text) {
  const m = String(text).trim().toUpperCase().replace(/\./g, '')
    .match(/^(AD|CE)?\s*(-)?\s*(\d{1,6})\s*(BC|BCE|AD|CE)?$/);
  if (!m) return null;
  const n = Number(m[3]);
  if (n === 0) return null;
  const bc = m[2] === '-' || m[4] === 'BC' || m[4] === 'BCE';
  if (bc && (m[1] || m[4] === 'AD' || m[4] === 'CE')) return null;
  return bc ? -n : n;
}
