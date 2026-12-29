/* global Cesium */
import {
  formatYear, snapshotFor, neighbourSnapshot, sortSnapshots, stepYear, hueFor, sliderFraction,
} from './timeline.js';
import {
  loadSnapshotIndex, loadSnapshotGeoJson, loadEvents, articleTitle, wikiForTitle, wikiForName, searchEntities, entityPlace,
} from './sources.js';

const $ = (id) => document.getElementById(id);
const ui = {
  year: $('year'), slider: $('slider'), label: $('year-label'), snapshot: $('snapshot-label'),
  status: $('status'), live: $('live'), panel: $('panel'), panelBody: $('panel-body'), overlaps: $('show-overlaps'),
  ticks: $('ticks'), play: $('play'), playStep: $('play-step'),
  search: $('search'), searchInput: $('search-input'), searchResults: $('search-results'),
};
const MAX_YEAR = 2025;

const viewer = new Cesium.Viewer('globe', {
  // Bundled Natural Earth imagery: no Cesium ion token or Google key needed.
  baseLayer: Cesium.ImageryLayer.fromProviderAsync(
    Cesium.TileMapServiceImageryProvider.fromUrl(Cesium.buildModuleUrl('Assets/Textures/NaturalEarthII')),
  ),
  baseLayerPicker: false, geocoder: false, timeline: false, animation: false,
  infoBox: false, selectionIndicator: false, navigationHelpButton: false,
  fullscreenButton: false, sceneModePicker: true,
});
viewer.scene.globe.enableLighting = false;
window.chronoglobe = { viewer }; // handy for debugging in the browser console

const state = {
  year: 1492, snapshots: [], shown: null, events: [], eventsAbort: null, playing: false,
};
const layerCache = new Map();
const eventLayer = new Cesium.CustomDataSource('events');
viewer.dataSources.add(eventLayer);

function setStatus(text) {
  ui.status.textContent = text;
}

// Shapes hidden because another shape in the same snapshot already covers
// that place (scripts/overlaps.py); the header toggle shows them again.
function applyOverlapVisibility(ds) {
  for (const entity of ds.entities.values) {
    if (entity.properties?._overlap?.getValue()) entity.show = ui.overlaps.checked;
  }
}

// One promise per snapshot, so overlapping requests for the same year share a
// single download and can never add two copies of a layer.
function loadLayer(snapshot) {
  if (!layerCache.has(snapshot.filename)) {
    const promise = buildLayer(snapshot);
    promise.catch(() => layerCache.delete(snapshot.filename)); // allow a retry
    layerCache.set(snapshot.filename, promise);
  }
  return layerCache.get(snapshot.filename);
}

async function buildLayer(snapshot) {
  const ds = await Cesium.GeoJsonDataSource.load(await loadSnapshotGeoJson(snapshot));
  ds.name = snapshot.filename;
  for (const entity of ds.entities.values) {
    const p = entity.properties;
    const name = p.NAME?.getValue()?.trim();
    const owner = p.SUBJECTO?.getValue()?.trim() || name;
    if (!entity.polygon) continue;
    entity.name = name || owner || 'Unclaimed';
    // Unclaimed land gets a faint neutral wash instead of a colour of its own.
    entity.polygon.material = owner
      ? Cesium.Color.fromHsl(hueFor(owner) / 360, 0.6, 0.5, 0.5)
      : Cesium.Color.WHITE.withAlpha(0.06);
    entity.polygon.outline = true;
    entity.polygon.outlineColor = Cesium.Color.WHITE.withAlpha(owner ? 0.5 : 0.15);
    entity.polygon.height = 0;
    // GeoJSON defaults to rhumb lines, which are infinitely long at the poles
    // (Antarctica) and crash Cesium's renderer.
    entity.polygon.arcType = Cesium.ArcType.GEODESIC;
  }
  applyOverlapVisibility(ds);
  return ds;
}

// Exactly one border layer is on the globe at a time: everything other than
// the wanted snapshot is removed synchronously, with no await in between, so
// out-of-order loads cannot leave an older year's layer behind.
async function showSnapshot(snapshot) {
  if (state.shown === snapshot) return;
  setStatus(`Loading borders for ${formatYear(snapshot.year)}…`);
  const ds = await loadLayer(snapshot);
  if (snapshotFor(state.year, state.snapshots) !== snapshot) return; // year moved on meanwhile
  for (let i = viewer.dataSources.length - 1; i >= 0; i--) {
    const other = viewer.dataSources.get(i);
    if (other !== ds && other !== eventLayer) viewer.dataSources.remove(other, false);
  }
  if (!viewer.dataSources.contains(ds)) viewer.dataSources.add(ds);
  viewer.dataSources.raiseToTop(eventLayer);
  state.shown = snapshot;
}

function drawEvents(events) {
  eventLayer.entities.removeAll();
  for (const ev of events) {
    eventLayer.entities.add({
      position: Cesium.Cartesian3.fromDegrees(ev.lon, ev.lat),
      point: {
        pixelSize: Math.min(14, 6 + ev.sitelinks / 15),
        color: Cesium.Color.GOLD, outlineColor: Cesium.Color.BLACK, outlineWidth: 1.5,
      },
      name: ev.label,
      properties: { event: ev },
    });
  }
}

async function refreshEvents(year) {
  state.eventsAbort?.abort();
  const abort = new AbortController();
  state.eventsAbort = abort;
  drawEvents([]);
  state.events = [];
  // While playing, only use saved events: a 30 s live query per frame would
  // never finish and would hammer Wikidata.
  const live = ui.live.checked && !state.playing;
  if (live) setStatus(`Looking up events for ${formatYear(year)}… (live Wikidata queries can take ~30 s)`);
  try {
    const { events, source } = await loadEvents(year, { live, signal: abort.signal });
    if (abort.signal.aborted) return;
    state.events = events;
    drawEvents(events);
    const where = { bundled: 'bundled data', cache: 'browser cache', live: 'Wikidata (live)', none: '' }[source];
    setStatus(source === 'none'
      ? `No saved events for ${formatYear(year)}${state.playing ? ' (live lookups pause while playing)' : ' — turn on live lookup to query Wikidata.'}`
      : `${events.length} located events in ${formatYear(year)} from ${where}.`);
  } catch (err) {
    if (err.name !== 'AbortError') setStatus(`Event lookup failed: ${err.message}`);
  }
}

let eventsTimer = null;
async function setYear(year) {
  const clamped = Math.max(state.snapshots[0].year, Math.min(year, MAX_YEAR));
  state.year = clamped === 0 ? 1 : clamped;
  ui.year.value = state.year;
  ui.slider.value = Math.max(Number(ui.slider.min), state.year);
  ui.label.textContent = formatYear(state.year);
  const snap = snapshotFor(state.year, state.snapshots);
  for (const tick of ui.ticks.children) tick.classList.toggle('current', Number(tick.dataset.year) === snap.year);
  ui.snapshot.textContent = snap.year === state.year
    ? 'exact border snapshot'
    : `borders as of ${formatYear(snap.year)} (nearest earlier snapshot)`;
  try {
    await showSnapshot(snap);
  } catch (err) {
    setStatus(`Could not load borders: ${err.message}`);
  }
  clearTimeout(eventsTimer);
  eventsTimer = setTimeout(() => refreshEvents(state.year), 500);
}

// ---- side panel ----------------------------------------------------------

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function wikiHtml(w, fallbackQuery) {
  if (!w) {
    return `<p class="muted">No Wikipedia match found. <a target="_blank" rel="noopener"
      href="https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(fallbackQuery)}">Search Wikipedia ↗</a></p>`;
  }
  return `${w.thumbnail ? `<img class="thumb" src="${escapeHtml(w.thumbnail)}" alt="">` : ''}
    <p>${escapeHtml(w.extract)}</p>
    <a target="_blank" rel="noopener" href="${escapeHtml(w.url)}">Read “${escapeHtml(w.title)}” on Wikipedia ↗</a>`;
}

function eventsInside(entity) {
  const hierarchy = entity.polygon.hierarchy.getValue(Cesium.JulianDate.now());
  const rect = Cesium.Rectangle.fromCartesianArray(hierarchy.positions);
  return state.events.filter((ev) => Cesium.Rectangle.contains(rect, Cesium.Cartographic.fromDegrees(ev.lon, ev.lat)));
}

function openPanel(html) {
  ui.panelBody.innerHTML = html;
  ui.panel.hidden = false;
}

async function showCountry(entity) {
  const p = entity.properties;
  const get = (k) => p[k]?.getValue()?.toString().trim() || '';
  const name = get('NAME') || entity.name;
  const overlapNote = get('_overlap')
    ? '<p class="muted">This shape overlaps another one in the same snapshot and is normally hidden (see “Overlaps”).</p>'
    : '';
  const precision = { 1: 'approximate', 2: 'moderately precise', 3: 'set by international law' }[get('BORDERPRECISION')] || 'unknown';
  const nearby = eventsInside(entity);
  openPanel(`
    <small>${escapeHtml(formatYear(state.year))} · territory</small>
    <h2>${escapeHtml(name)}</h2>
    <dl>
      ${get('SUBJECTO') && get('SUBJECTO') !== name ? `<dt>Ruled by / part of</dt><dd>${escapeHtml(get('SUBJECTO'))}</dd>` : ''}
      ${get('PARTOF') && get('PARTOF') !== name ? `<dt>Cultural area</dt><dd>${escapeHtml(get('PARTOF'))}</dd>` : ''}
      <dt>Border precision</dt><dd>${precision}</dd>
    </dl>
    ${overlapNote}
    <div id="wiki" class="muted">Loading Wikipedia…</div>
    <h3>Events in this area, ${escapeHtml(formatYear(state.year))}</h3>
    ${nearby.length ? `<ul class="events">${nearby.map((ev) => `<li><a href="#" data-event="${ev.id}">${escapeHtml(ev.label)}</a></li>`).join('')}</ul>`
      : '<p class="muted">None found for this year (events are matched by the territory’s bounding area).</p>'}`);
  const w = await wikiForName(name).catch(() => null);
  const box = $('wiki');
  if (box) { box.classList.remove('muted'); box.innerHTML = wikiHtml(w, name); }
}

async function showEvent(ev) {
  openPanel(`
    <small>${escapeHtml(ev.date.slice(0, 10))} · event</small>
    <h2>${escapeHtml(ev.label)}</h2>
    <div id="wiki" class="muted">Loading Wikipedia…</div>
    <p class="muted"><a target="_blank" rel="noopener" href="https://www.wikidata.org/wiki/${ev.id}">Wikidata ${ev.id} ↗</a></p>`);
  const w = ev.article ? await wikiForTitle(articleTitle(ev.article)).catch(() => null) : null;
  const box = $('wiki');
  if (box) { box.classList.remove('muted'); box.innerHTML = wikiHtml(w, ev.label); }
}

viewer.screenSpaceEventHandler.setInputAction((click) => {
  const picked = viewer.scene.pick(click.position);
  const entity = picked?.id;
  if (!(entity instanceof Cesium.Entity)) return;
  const ev = entity.properties?.event?.getValue();
  if (ev) showEvent(ev);
  else if (entity.polygon) showCountry(entity);
}, Cesium.ScreenSpaceEventType.LEFT_CLICK);

ui.panelBody.addEventListener('click', (e) => {
  const id = e.target.closest('[data-event]')?.dataset.event;
  if (!id) return;
  e.preventDefault();
  const ev = state.events.find((x) => x.id === id);
  if (!ev) return;
  viewer.camera.flyTo({ destination: Cesium.Cartesian3.fromDegrees(ev.lon, ev.lat, 1_500_000) });
  showEvent(ev);
});

// ---- controls ------------------------------------------------------------

$('close').addEventListener('click', () => { ui.panel.hidden = true; });
ui.slider.addEventListener('input', () => { stopPlaying(); setYear(Number(ui.slider.value)); });
ui.year.addEventListener('change', () => { stopPlaying(); setYear(Number(ui.year.value)); });
ui.live.addEventListener('change', () => refreshEvents(state.year));
ui.overlaps.addEventListener('change', async () => {
  for (const promise of layerCache.values()) applyOverlapVisibility(await promise);
});
document.querySelectorAll('[data-step]').forEach((b) =>
  b.addEventListener('click', () => { stopPlaying(); setYear(stepYear(state.year, Number(b.dataset.step))); }));
document.querySelectorAll('[data-snap]').forEach((b) =>
  b.addEventListener('click', () => {
    stopPlaying();
    const s = neighbourSnapshot(state.year, state.snapshots, Number(b.dataset.snap));
    if (s) setYear(s.year);
  }));

// ---- snapshot ticks under the slider --------------------------------------

function drawTicks() {
  const min = Number(ui.slider.min);
  ui.ticks.replaceChildren(...state.snapshots.filter((s) => s.year >= min).map((s) => {
    const tick = document.createElement('button');
    tick.type = 'button';
    tick.dataset.year = s.year;
    tick.title = `Border snapshot: ${formatYear(s.year)}`;
    tick.style.left = `${sliderFraction(s.year, min, MAX_YEAR) * 100}%`;
    tick.addEventListener('click', () => { stopPlaying(); setYear(s.year); });
    return tick;
  }));
}

// ---- play through time ----------------------------------------------------

const FRAME_MS = 700;
let playTimer = null;

function stopPlaying() {
  if (!state.playing) return;
  state.playing = false;
  clearTimeout(playTimer);
  ui.play.textContent = '▶';
  ui.play.classList.remove('playing');
  ui.play.setAttribute('aria-label', 'Play');
  refreshEvents(state.year); // live lookup for where we stopped
}

// Each frame waits for the previous one's borders to load, so a slow
// snapshot download never piles up frames.
async function playFrame() {
  if (!state.playing) return;
  if (state.year >= MAX_YEAR) { stopPlaying(); return; }
  await setYear(stepYear(state.year, Number(ui.playStep.value)));
  if (state.playing) playTimer = setTimeout(playFrame, FRAME_MS);
}

ui.play.addEventListener('click', () => {
  if (state.playing) { stopPlaying(); return; }
  if (state.year >= MAX_YEAR) setYear(Number(ui.slider.min));
  state.playing = true;
  ui.play.textContent = '⏸';
  ui.play.classList.add('playing');
  ui.play.setAttribute('aria-label', 'Pause');
  playFrame();
});

// ---- search ---------------------------------------------------------------

let searchTimer = null;
let searchSeq = 0;
let results = [];
let activeResult = -1;

function renderResults(items, note) {
  results = items;
  activeResult = items.length ? 0 : -1;
  ui.searchResults.innerHTML = note
    ? `<li class="note">${escapeHtml(note)}</li>`
    : items.map((r, i) => `<li data-i="${i}" class="${i === 0 ? 'active' : ''}">${escapeHtml(r.label)}<small>${escapeHtml(r.description)}</small></li>`).join('');
  ui.searchResults.hidden = false;
}

function hideResults() {
  ui.searchResults.hidden = true;
}

async function runSearch(query) {
  const seq = ++searchSeq;
  try {
    const items = await searchEntities(query);
    if (seq !== searchSeq) return; // a newer search started meanwhile
    renderResults(items, items.length ? null : 'No matches');
  } catch (err) {
    if (seq === searchSeq) renderResults([], `Search failed: ${err.message}`);
  }
}

async function chooseResult(r) {
  hideResults();
  ui.searchInput.value = r.label;
  stopPlaying();
  setStatus(`Finding ${r.label}…`);
  let place;
  try {
    place = await entityPlace(r.id);
  } catch (err) {
    setStatus(`Could not look up ${r.label}: ${err.message}`);
    return;
  }
  if (place.coord) {
    viewer.camera.flyTo({ destination: Cesium.Cartesian3.fromDegrees(place.coord.lon, place.coord.lat, 2_500_000) });
  }
  if (place.year != null) await setYear(place.year);
  openPanel(`
    <small>${place.year != null ? `${escapeHtml(formatYear(place.year))} · ` : ''}search result</small>
    <h2>${escapeHtml(r.label)}</h2>
    <p class="muted">${escapeHtml(r.description)}</p>
    <div id="wiki" class="muted">Loading Wikipedia…</div>
    <p class="muted"><a target="_blank" rel="noopener" href="https://www.wikidata.org/wiki/${r.id}">Wikidata ${r.id} ↗</a></p>
    ${!place.coord ? '<p class="muted">Wikidata has no location for this, so the globe did not move.</p>' : ''}
    ${place.year == null ? '<p class="muted">Wikidata has no date for this, so the year did not change.</p>' : ''}`);
  const w = place.wikiTitle ? await wikiForTitle(place.wikiTitle).catch(() => null) : null;
  const box = $('wiki');
  if (box) { box.classList.remove('muted'); box.innerHTML = wikiHtml(w, r.label); }
}

ui.searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = ui.searchInput.value.trim();
  if (q.length < 2) { searchSeq++; hideResults(); return; }
  searchTimer = setTimeout(() => runSearch(q), 250);
});

ui.searchInput.addEventListener('keydown', (e) => {
  if (ui.searchResults.hidden || !results.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    activeResult = (activeResult + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
    [...ui.searchResults.children].forEach((li, i) => li.classList.toggle('active', i === activeResult));
  } else if (e.key === 'Escape') {
    hideResults();
  }
});

ui.search.addEventListener('submit', (e) => {
  e.preventDefault();
  if (results[activeResult] && !ui.searchResults.hidden) chooseResult(results[activeResult]);
});

ui.searchResults.addEventListener('mousedown', (e) => {
  const i = e.target.closest('[data-i]')?.dataset.i;
  if (i == null) return;
  e.preventDefault(); // keep focus so blur doesn't hide the list first
  chooseResult(results[Number(i)]);
});

ui.searchInput.addEventListener('blur', () => setTimeout(hideResults, 150));

async function start() {
  try {
    const { years, local } = await loadSnapshotIndex();
    state.snapshots = sortSnapshots(years);
    drawTicks();
    if (!local) setStatus('Using borders from GitHub — run `npm run fetch-data` for an offline copy.');
    await setYear(state.year);
  } catch (err) {
    setStatus(err.message);
  }
}

start();
