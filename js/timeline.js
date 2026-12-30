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

// ---- territory labels -------------------------------------------------------

const KM_PER_DEG = 111.32;

// Approximate area of a [lon, lat] ring in km² (equirectangular, scaled by
// the cosine of its mean latitude: plenty for ranking labels by size).
export function ringAreaKm2(ring) {
  let twice = 0; let lat = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    twice += (ring[j][0] * ring[i][1]) - (ring[i][0] * ring[j][1]);
    lat += ring[i][1];
  }
  const cos = Math.cos((lat / ring.length) * Math.PI / 180);
  return Math.abs(twice / 2) * KM_PER_DEG * KM_PER_DEG * cos;
}

function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]; const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Inside the outer ring and outside every hole.
export function pointInPolygon(pt, polygon) {
  return inRing(pt, polygon[0]) && !polygon.slice(1).some((hole) => inRing(pt, hole));
}

// A point inside a polygon to hang its label on. The centroid when it falls
// inside; otherwise (C-shapes, rings around a lake) the middle of the widest
// stretch of land along a few horizontal lines through the shape.
export function labelPoint(polygon) {
  const outer = polygon[0];
  let a = 0; let cx = 0; let cy = 0;
  for (let i = 0, j = outer.length - 1; i < outer.length; j = i++) {
    const f = outer[j][0] * outer[i][1] - outer[i][0] * outer[j][1];
    a += f; cx += (outer[j][0] + outer[i][0]) * f; cy += (outer[j][1] + outer[i][1]) * f;
  }
  const centroid = a ? [cx / (3 * a), cy / (3 * a)] : outer[0];
  if (pointInPolygon(centroid, polygon)) return centroid;

  let minY = Infinity; let maxY = -Infinity;
  for (const [, y] of outer) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  let best = null; let bestWidth = -1;
  for (const y of [centroid[1], ...[0.2, 0.35, 0.5, 0.65, 0.8].map((t) => minY + t * (maxY - minY))]) {
    const xs = [];
    for (const ring of polygon) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i]; const [xj, yj] = ring[j];
        if ((yi > y) !== (yj > y)) xs.push(xi + ((y - yi) * (xj - xi)) / (yj - yi));
      }
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const width = xs[k + 1] - xs[k];
      if (width > bestWidth) { bestWidth = width; best = [(xs[k] + xs[k + 1]) / 2, y]; }
    }
  }
  return best ?? outer[0];
}

// SUBJECTO sometimes names a cultural group rather than a ruler.
const NOT_A_RULER = /hunter|gatherer|culture|peoples|tribes|nomad|pastoral|farmers|chiefdoms/i;

// Label for one GeoJSON feature: its name for that year, the power that
// controlled it when that's someone else, and where/how big to draw it.
// Unnamed (unclaimed) land gets no label.
export function featureLabel(feature) {
  const p = feature.properties ?? {};
  const g = feature.geometry;
  const name = String(p.NAME ?? '').trim();
  if (!name || !g) return null;
  const polygons = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  let biggest = null; let biggestArea = 0; let total = 0;
  for (const poly of polygons) {
    const area = ringAreaKm2(poly[0]);
    total += area;
    if (area > biggestArea) { biggestArea = area; biggest = poly; }
  }
  if (!biggest) return null;
  const owner = String(p.SUBJECTO ?? '').trim();
  const [lon, lat] = labelPoint(biggest);
  return {
    name,
    ruler: owner && owner !== name && !NOT_A_RULER.test(owner) ? owner : null,
    lon, lat,
    areaKm2: biggestArea, totalKm2: total,
  };
}

// Add points along long edges so a ring drawn as straight 3D segments still
// hugs the globe: no edge longer than `maxDeg` degrees (in lon/lat).
export function densifyRing(ring, maxDeg) {
  const out = [];
  for (let i = 0; i < ring.length - 1; i++) {
    const [x0, y0] = ring[i]; const [x1, y1] = ring[i + 1];
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) / maxDeg));
    for (let s = 0; s < steps; s++) out.push([x0 + ((x1 - x0) * s) / steps, y0 + ((y1 - y0) * s) / steps]);
  }
  if (ring.length) out.push(ring[ring.length - 1]);
  return out;
}

// Modern categorical palette: 12 hues spread evenly round the colour wheel
// at the same lightness and saturation, so neighbours stay distinct over both
// sea and earth-toned satellite land (HSL lightness 58, saturation 62).
export const PALETTE = [
  '#d65151', '#d68f51', '#d6b751', '#9fd651', '#51d689', '#51d6c5', '#51bcd6', '#518fd6', '#515fd6', '#8951d6', '#cb51d6', '#d65198',
];

export function paletteColor(key) {
  return PALETTE[hueFor(key) % PALETTE.length];
}

// Colour each power so that neighbours differ. All pieces of one power share
// a colour (Prussia's Rhineland matches the rest of Prussia), and a power
// counts as touching everything any of its pieces touches. Every power
// prefers its usual palette colour (stable across years); the biggest are
// coloured first so empires keep theirs, and a smaller neighbour that would
// clash takes the next free colour. Pieces touch when they have border
// vertices in the same ~5 km grid cell.
// `items`: [{ key, owner, areaKm2, rings: [[[lon, lat], …], …] }]
// Returns Map key → palette colour.
export function assignColors(items, cell = 0.05) {
  const cellOwners = new Map(); // grid cell → Set of owners
  const area = new Map(); // owner → total area
  for (const it of items) {
    area.set(it.owner, (area.get(it.owner) ?? 0) + it.areaKm2);
    for (const ring of it.rings) {
      for (const [lon, lat] of ring) {
        const c = `${Math.round(lon / cell)},${Math.round(lat / cell)}`;
        if (!cellOwners.has(c)) cellOwners.set(c, new Set());
        cellOwners.get(c).add(it.owner);
      }
    }
  }
  const neighbours = new Map([...area.keys()].map((o) => [o, new Set()]));
  for (const owners of cellOwners.values()) {
    if (owners.size < 2) continue;
    for (const a of owners) for (const b of owners) if (a !== b) neighbours.get(a).add(b);
  }
  const ownerColor = new Map();
  for (const owner of [...area.keys()].sort((a, b) => area.get(b) - area.get(a))) {
    const taken = new Set([...neighbours.get(owner)].map((n) => ownerColor.get(n)).filter(Boolean));
    const start = PALETTE.indexOf(paletteColor(owner));
    let color = PALETTE[start];
    for (let k = 0; k < PALETTE.length && taken.has(color); k++) color = PALETTE[(start + k) % PALETTE.length];
    ownerColor.set(owner, color);
  }
  return new Map(items.map((it) => [it.key, ownerColor.get(it.owner)]));
}
