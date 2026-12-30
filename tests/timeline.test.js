import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  formatYear, historicalScore, parseWikidataYear, firstClaim, sliderFraction, snapshotFor, neighbourSnapshot, stepYear, wikidataYearStart, eventsQuery, dedupeEvents, hueFor, simplifyRing, simplifyGeoJson, parseYear, ringAreaKm2, pointInPolygon, labelPoint, featureLabel, densifyRing, PALETTE, paletteColor, assignColors,
} from '../js/timeline.js';

const snaps = [{ year: -500 }, { year: 1 }, { year: 1492 }, { year: 1500 }];

test('formatYear uses BC/AD', () => {
  assert.equal(formatYear(-44), '44 BC');
  assert.equal(formatYear(1492), 'AD 1492');
});

test('snapshotFor picks latest snapshot at or before the year', () => {
  assert.equal(snapshotFor(1492, snaps).year, 1492);
  assert.equal(snapshotFor(1499, snaps).year, 1492);
  assert.equal(snapshotFor(-600, snaps).year, -500);
  assert.equal(snapshotFor(2000, snaps).year, 1500);
});

test('neighbourSnapshot moves strictly past the current year', () => {
  assert.equal(neighbourSnapshot(1492, snaps, 1).year, 1500);
  assert.equal(neighbourSnapshot(1492, snaps, -1).year, 1);
  assert.equal(neighbourSnapshot(1500, snaps, 1), null);
});

test('stepYear skips year 0', () => {
  assert.equal(stepYear(-1, 1), 1);
  assert.equal(stepYear(1, -1), -1);
  assert.equal(stepYear(-5, 10), 6); // 5 BC + 10 years = AD 6
  assert.equal(stepYear(6, -10), -5);
  assert.equal(stepYear(1490, 2), 1492);
});

test('wikidataYearStart uses astronomical numbering', () => {
  assert.equal(wikidataYearStart(1492), '1492-01-01T00:00:00Z');
  assert.equal(wikidataYearStart(-1), '0000-01-01T00:00:00Z');
  assert.equal(wikidataYearStart(-44), '-0043-01-01T00:00:00Z');
});

test('eventsQuery fills the shared template', () => {
  const template = readFileSync(new URL('../queries/events_by_year.rq', import.meta.url), 'utf8');
  const q = eventsQuery(template, -1, 7);
  assert.match(q, /"0000-01-01T00:00:00Z"/);
  assert.match(q, /"0001-01-01T00:00:00Z"/);
  assert.match(q, />= 7/);
  assert.doesNotMatch(q, /\{\{/);
});

test('dedupeEvents keeps one row per Wikidata item', () => {
  const row = (id, lat) => ({
    e: { value: `http://www.wikidata.org/entity/${id}` }, eLabel: { value: id },
    lat: { value: String(lat) }, lon: { value: '1' }, date: { value: '1492-10-12T00:00:00Z' }, links: { value: '9' },
  });
  const out = dedupeEvents([row('Q1', 10), row('Q1', 20), row('Q2', 30)]);
  assert.equal(out.length, 2);
  assert.equal(out[0].lat, 10);
  assert.equal(out[0].sitelinks, 9);
});

test('hueFor is stable and in range', () => {
  assert.equal(hueFor('Ottoman Empire'), hueFor('Ottoman Empire'));
  assert.ok(hueFor('Ming Chinese Empire') >= 0 && hueFor('Ming Chinese Empire') < 360);
});

test('historicalScore prefers polities over modern places', () => {
  assert.ok(historicalScore('Dakota people of the Great Plains') > historicalScore('City in South Dakota, United States'));
  assert.ok(historicalScore('Medieval kingdom on the Iberian Peninsula') > 0);
  assert.equal(historicalScore(undefined), 0);
});

test('parseWikidataYear reads historical numbering from the JSON API', () => {
  assert.equal(parseWikidataYear('+1066-10-14T00:00:00Z'), 1066);
  assert.equal(parseWikidataYear('-0044-03-15T00:00:00Z'), -44);
  assert.equal(parseWikidataYear('+0000-00-00T00:00:00Z'), -1);
  assert.equal(parseWikidataYear(undefined), null);
});

test('firstClaim prefers preferred rank, skips deprecated, falls through properties', () => {
  const st = (time, rank = 'normal') => ({ rank, mainsnak: { datavalue: { value: { time } } } });
  const pick = (v) => parseWikidataYear(v?.time);
  const claims = {
    P585: [st('+1500-01-01T00:00:00Z', 'deprecated')],
    P571: [st('+1299-01-01T00:00:00Z'), st('+1300-01-01T00:00:00Z', 'preferred')],
  };
  assert.equal(firstClaim(claims, ['P585', 'P571'], pick), 1300);
  assert.equal(firstClaim(claims, ['P999'], pick), null);
  assert.equal(firstClaim(undefined, ['P585'], pick), null);
});

test('sliderFraction clamps to 0..1', () => {
  assert.equal(sliderFraction(-3000, -3000, 2025), 0);
  assert.equal(sliderFraction(2025, -3000, 2025), 1);
  assert.equal(sliderFraction(-123000, -3000, 2025), 0);
});

test('simplifyRing drops near-collinear points but keeps corners and closure', () => {
  const ring = [[0, 0], [1, 0.001], [2, 0], [2, 2], [1, 2.002], [0, 2], [0, 0]];
  const out = simplifyRing(ring, 0.01);
  assert.deepEqual(out, [[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]);
  assert.deepEqual(simplifyRing(ring, 0.0001), ring); // nothing within tolerance
});

test('simplifyRing never collapses a ring below a triangle', () => {
  const sliver = [[0, 0], [1, 0.001], [2, 0], [1, -0.001], [0, 0]];
  assert.deepEqual(simplifyRing(sliver, 0.01), sliver);
});

test('simplifyGeoJson keeps every feature so overlap indexes stay valid', () => {
  const sq = [[0, 0], [1, 0.0001], [2, 0], [2, 2], [0, 2], [0, 0]];
  const gj = { features: [
    { geometry: { type: 'Polygon', coordinates: [sq] } },
    { geometry: null },
    { geometry: { type: 'MultiPolygon', coordinates: [[sq], [sq]] } },
  ] };
  simplifyGeoJson(gj, 0.01);
  assert.equal(gj.features.length, 3);
  assert.equal(gj.features[0].geometry.coordinates[0].length, 5);
  assert.equal(gj.features[2].geometry.coordinates[1][0].length, 5);
});

test('parseYear reads typed BC/AD years', () => {
  assert.equal(parseYear('1492'), 1492);
  assert.equal(parseYear(' AD 1492 '), 1492);
  assert.equal(parseYear('500 BC'), -500);
  assert.equal(parseYear('44bc'), -44);
  assert.equal(parseYear('3000 B.C.E.'), -3000);
  assert.equal(parseYear('-500'), -500);
  assert.equal(parseYear('0'), null);
  assert.equal(parseYear('AD 500 BC'), null);
  assert.equal(parseYear('soon'), null);
});

test('ringAreaKm2 is about right for a 1°×1° square at the equator', () => {
  const area = ringAreaKm2([[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]);
  assert.ok(area > 12000 && area < 12500, String(area));
});

test('labelPoint uses the centroid when it is inside the shape', () => {
  const sq = [[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]]];
  assert.deepEqual(labelPoint(sq).map((v) => Math.round(v * 10) / 10), [2, 2]);
});

test('labelPoint stays inside a C-shaped territory', () => {
  // A "C": the centroid falls in the empty bite on the right.
  const c = [[[0, 0], [10, 0], [10, 2], [2, 2], [2, 8], [10, 8], [10, 10], [0, 10], [0, 0]]];
  const pt = labelPoint(c);
  assert.ok(pointInPolygon(pt, c), JSON.stringify(pt));
});

test('labelPoint avoids a hole (territory around a lake)', () => {
  const donut = [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]], [[3, 3], [7, 3], [7, 7], [3, 7], [3, 3]]];
  assert.ok(pointInPolygon(labelPoint(donut), donut));
});

test('featureLabel names the ruler only when it is a different polity', () => {
  const geom = { type: 'MultiPolygon', coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]], [[[5, 5], [9, 5], [9, 9], [5, 9], [5, 5]]]] };
  const lombardy = featureLabel({ properties: { NAME: 'Lombardy', SUBJECTO: 'Austrian Empire' }, geometry: geom });
  assert.equal(lombardy.name, 'Lombardy');
  assert.equal(lombardy.ruler, 'Austrian Empire');
  assert.ok(lombardy.lon > 5 && lombardy.lat > 5, 'placed on the biggest part');
  assert.equal(featureLabel({ properties: { NAME: 'France', SUBJECTO: 'France' }, geometry: geom }).ruler, null);
  assert.equal(featureLabel({ properties: { NAME: 'Mapuche', SUBJECTO: 'Andean hunter-gatherers' }, geometry: geom }).ruler, null);
  assert.equal(featureLabel({ properties: { NAME: null }, geometry: geom }), null);
});

test('densifyRing splits long edges and keeps every original point', () => {
  const ring = [[0, 0], [10, 0], [10, 1], [0, 0]];
  const out = densifyRing(ring, 2);
  assert.deepEqual(out[0], [0, 0]);
  assert.deepEqual(out[out.length - 1], [0, 0]);
  for (const p of ring) assert.ok(out.some((q) => q[0] === p[0] && q[1] === p[1]));
  for (let i = 1; i < out.length; i++) {
    assert.ok(Math.abs(out[i][0] - out[i - 1][0]) <= 2 + 1e-9 && Math.abs(out[i][1] - out[i - 1][1]) <= 2 + 1e-9);
  }
});

test('paletteColor is stable and picks from the palette', () => {
  assert.equal(paletteColor('Ottoman Empire'), paletteColor('Ottoman Empire'));
  assert.ok(PALETTE.includes(paletteColor('France')));
});

test('assignColors gives touching territories different colours', () => {
  const sq = (x) => [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]];
  // Find two owners that hash to the same palette colour, then make them touch.
  const names = Array.from({ length: 200 }, (_, i) => `State ${i}`);
  const [a, b] = (() => {
    for (const x of names) for (const y of names) if (x !== y && paletteColor(x) === paletteColor(y)) return [x, y];
    return [];
  })();
  const colors = assignColors([
    { key: 1, owner: a, areaKm2: 200, rings: sq(0) },
    { key: 2, owner: b, areaKm2: 100, rings: sq(1) }, // shares the x=1 edge
    { key: 3, owner: b, areaKm2: 50, rings: sq(10) }, // far-away piece of the same power
  ]);
  assert.equal(colors.get(1), paletteColor(a), 'biggest keeps its usual colour');
  assert.notEqual(colors.get(2), colors.get(1), 'neighbour changes colour');
  assert.equal(colors.get(3), colors.get(2), 'all pieces of a power share its colour');
});

test('assignColors: a power touching another through any piece never matches it', () => {
  const sq = (x) => [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]];
  const names = Array.from({ length: 200 }, (_, i) => `Power ${i}`);
  const [a, b] = (() => {
    for (const x of names) for (const y of names) if (x !== y && paletteColor(x) === paletteColor(y)) return [x, y];
    return [];
  })();
  const colors = assignColors([
    { key: 1, owner: a, areaKm2: 500, rings: sq(0) }, // main body of A, not touching B
    { key: 2, owner: b, areaKm2: 300, rings: sq(20) },
    { key: 3, owner: a, areaKm2: 10, rings: sq(19) }, // A's exclave touches B
  ]);
  assert.notEqual(colors.get(2), colors.get(1));
  assert.equal(colors.get(3), colors.get(1));
});

test('assignColors lets pieces of the same power share a colour', () => {
  const colors = assignColors([
    { key: 1, owner: 'Spain', areaKm2: 2, rings: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
    { key: 2, owner: 'Spain', areaKm2: 1, rings: [[[1, 0], [2, 0], [2, 1], [1, 0]]] },
  ]);
  assert.equal(colors.get(1), colors.get(2));
});
