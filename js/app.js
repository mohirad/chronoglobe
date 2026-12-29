/* global Cesium */
import {
  formatYear, snapshotFor, neighbourSnapshot, sortSnapshots, stepYear, hueFor,
} from './timeline.js';
import {
  loadSnapshotIndex, snapshotUrl, loadEvents, articleTitle, wikiForTitle, wikiForName,
} from './sources.js';

const $ = (id) => document.getElementById(id);
const ui = {
  year: $('year'), slider: $('slider'), label: $('year-label'), snapshot: $('snapshot-label'),
  status: $('status'), live: $('live'), panel: $('panel'), panelBody: $('panel-body'),
};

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

const state = { year: 1492, snapshots: [], shown: null, events: [], eventsAbort: null };
const layerCache = new Map();
const eventLayer = new Cesium.CustomDataSource('events');
viewer.dataSources.add(eventLayer);

function setStatus(text) {
  ui.status.textContent = text;
}

async function loadLayer(snapshot) {
  if (layerCache.has(snapshot.filename)) return layerCache.get(snapshot.filename);
  const ds = await Cesium.GeoJsonDataSource.load(snapshotUrl(snapshot));
  for (const entity of ds.entities.values) {
    const p = entity.properties;
    const name = p.NAME?.getValue()?.trim();
    const owner = p.SUBJECTO?.getValue()?.trim() || name || '?';
    if (!entity.polygon) continue;
    entity.name = name || owner;
    entity.polygon.material = Cesium.Color.fromHsl(hueFor(owner) / 360, 0.6, 0.5, 0.5);
    entity.polygon.outline = true;
    entity.polygon.outlineColor = Cesium.Color.WHITE.withAlpha(0.5);
    entity.polygon.height = 0;
    // GeoJSON defaults to rhumb lines, which are infinitely long at the poles
    // (Antarctica) and crash Cesium's renderer.
    entity.polygon.arcType = Cesium.ArcType.GEODESIC;
  }
  layerCache.set(snapshot.filename, ds);
  return ds;
}

async function showSnapshot(snapshot) {
  if (state.shown === snapshot) return;
  setStatus(`Loading borders for ${formatYear(snapshot.year)}…`);
  const ds = await loadLayer(snapshot);
  if (snapshotFor(state.year, state.snapshots) !== snapshot) return; // year moved on meanwhile
  if (state.shown) viewer.dataSources.remove(layerCache.get(state.shown.filename), false);
  await viewer.dataSources.add(ds);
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
  if (ui.live.checked) setStatus(`Looking up events for ${formatYear(year)}… (live Wikidata queries can take ~30 s)`);
  try {
    const { events, source } = await loadEvents(year, { live: ui.live.checked, signal: abort.signal });
    if (abort.signal.aborted) return;
    state.events = events;
    drawEvents(events);
    const where = { bundled: 'bundled data', cache: 'browser cache', live: 'Wikidata (live)', none: '' }[source];
    setStatus(source === 'none'
      ? `No cached events for ${formatYear(year)} — turn on live lookup to query Wikidata.`
      : `${events.length} located events in ${formatYear(year)} from ${where}.`);
  } catch (err) {
    if (err.name !== 'AbortError') setStatus(`Event lookup failed: ${err.message}`);
  }
}

let eventsTimer = null;
async function setYear(year) {
  const clamped = Math.max(state.snapshots[0].year, Math.min(year, 2025));
  state.year = clamped === 0 ? 1 : clamped;
  ui.year.value = state.year;
  ui.slider.value = Math.max(Number(ui.slider.min), state.year);
  ui.label.textContent = formatYear(state.year);
  const snap = snapshotFor(state.year, state.snapshots);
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
ui.slider.addEventListener('input', () => setYear(Number(ui.slider.value)));
ui.year.addEventListener('change', () => setYear(Number(ui.year.value)));
ui.live.addEventListener('change', () => refreshEvents(state.year));
document.querySelectorAll('[data-step]').forEach((b) =>
  b.addEventListener('click', () => setYear(stepYear(state.year, Number(b.dataset.step)))));
document.querySelectorAll('[data-snap]').forEach((b) =>
  b.addEventListener('click', () => {
    const s = neighbourSnapshot(state.year, state.snapshots, Number(b.dataset.snap));
    if (s) setYear(s.year);
  }));

async function start() {
  try {
    const { years, local } = await loadSnapshotIndex();
    state.snapshots = sortSnapshots(years);
    if (!local) setStatus('Using borders from GitHub — run `npm run fetch-data` for an offline copy.');
    await setYear(state.year);
  } catch (err) {
    setStatus(err.message);
  }
}

start();
