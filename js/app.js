/* global Cesium */
import {
  formatYear, snapshotFor, neighbourSnapshot, sortSnapshots, stepYear, hueFor, sliderFraction, parseYear, featureLabel, assignColors, ringAreaKm2,
} from './timeline.js';
import { EDITION } from './config.js';
import {
  BORDER_SOURCES, loadSnapshotIndex, loadSnapshotGeoJson, loadEvents, articleTitle, wikiForTitle, wikiForName, searchEntities, entityPlace,
} from './sources.js';

const $ = (id) => document.getElementById(id);
const ui = {
  year: $('year'), slider: $('slider'), label: $('year-label'), snapshot: $('snapshot-label'),
  status: $('status'), live: $('live'), panel: $('panel'), panelBody: $('panel-body'), overlaps: $('show-overlaps'), borderSource: $('border-source'),
  ticks: $('ticks'), play: $('play'), playStep: $('play-step'),
  search: $('search'), searchInput: $('search-input'), searchResults: $('search-results'),
  settingsBtn: $('settings-btn'), settingsMenu: $('settings-menu'), scaleMin: $('scale-min'),
};
const MAX_YEAR = 2025;

const viewer = new Cesium.Viewer('globe', {
  // Bundled Natural Earth imagery: no Cesium ion token or Google key needed,
  // and it still works offline if the NASA layer below can't load.
  baseLayer: Cesium.ImageryLayer.fromProviderAsync(
    Cesium.TileMapServiceImageryProvider.fromUrl(Cesium.buildModuleUrl('Assets/Textures/NaturalEarthII')),
  ),
  baseLayerPicker: false, geocoder: false, timeline: false, animation: false,
  infoBox: false, selectionIndicator: false, navigationHelpButton: false,
  fullscreenButton: false, sceneModePicker: true,
  msaaSamples: 4, // smoother border lines
});

// NASA Blue Marble: true-colour relief with ocean-floor shading, public
// domain, keyless, and free of modern roads and cities.
const blueMarble = new Cesium.UrlTemplateImageryProvider({
  url: 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg',
  tilingScheme: new Cesium.WebMercatorTilingScheme(),
  maximumLevel: 8,
  credit: 'NASA Blue Marble (GIBS)',
});
const blueMarbleLayer = viewer.imageryLayers.addImageryProvider(blueMarble);
// Muted base: the political colours on top read clearly instead of being
// tinted green or brown by vegetation and desert.
blueMarbleLayer.saturation = 0.45;
blueMarbleLayer.brightness = 0.9;
// The NASA tiles stop at ±85° latitude. Rather than let the pale Natural
// Earth layer show through as a disc over the Arctic, hide it and fill the
// poles with an ocean blue. If the NASA tiles fail (offline), Natural Earth
// is all there is, so bring it back.
const naturalEarth = viewer.imageryLayers.get(0);
naturalEarth.alpha = 0;
viewer.scene.globe.baseColor = Cesium.Color.fromBytes(18, 52, 104);
blueMarble.errorEvent.addEventListener(() => { naturalEarth.alpha = 1; });

const { scene } = viewer;
scene.highDynamicRange = false;
scene.globe.showGroundAtmosphere = true;
scene.skyAtmosphere.show = true;
// A "headlight" that follows the camera: shades the globe towards its edges
// for depth, without the night side that real sun lighting would add.
scene.light = new Cesium.DirectionalLight({ direction: scene.camera.directionWC, intensity: 2.2 });
scene.globe.enableLighting = true;
scene.globe.dynamicAtmosphereLighting = false;
scene.preRender.addEventListener(() => {
  Cesium.Cartesian3.clone(scene.camera.directionWC, scene.light.direction);
});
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
// that place (scripts/overlaps.py); the settings toggle shows them again.
function applyOverlapVisibility(ds) {
  for (const entity of ds.entities.values) {
    if (entity.properties?._overlap?.getValue()) entity.show = ui.overlaps.checked;
  }
  for (const item of [...(ds.overlapLabels ?? [])]) item.show = ui.overlaps.checked;
  if (ds === state.shownLayer) updateLabelFacing();
}

// A border layer and its name labels are removed together.
function removeLayer(ds) {
  if (state.shownLayer === ds) { state.shownLayer = null; clearHover(); }
  removePrimitives(ds);
  viewer.dataSources.remove(ds, true);
}

// Labels and border lines live beside the data source as plain primitives.
function removePrimitives(ds) {
  for (const p of ds.primitives ?? []) viewer.scene.primitives.remove(p); // also destroys it
  ds.primitives = [];
}

// ---- border layers: built hidden ahead of time, swapped in instantly ------
//
// Turning GeoJSON into 3D geometry is the slow part of a year change (about
// 0.5–2 s for a big snapshot, mostly in Cesium's web workers). To hide it:
//  - Cesium builds geometry for a hidden data source too, so the snapshots
//    next to the current one are prepared in the background; showing a
//    prepared layer takes one frame.
//  - A year that isn't prepared first gets a rough draft (coarser shapes, no
//    outlines) that builds 3–5x faster, and the full layer replaces it.
//  - The previous year stays on screen until something new is ready.

const MAX_PREPARED = 8; // ~15–35 MB each; older ones are dropped first
const DRAFT_DEGREES = 0.1; // ~10 km shapes for the quick first draft
const buildQueue = []; // background (prefetch) builds waiting their turn
let backgroundBuilds = 0;
let urgentEntry = null; // the year most recently asked for, while it builds
let lastUsed = 0;
let lingering = null; // a cancelled year's draft kept on screen until replaced

// Cesium's own dataSourceDisplay.ready turns true before a hidden layer's
// geometry exists, so check the layer's own primitives instead: built once
// there is at least one and all of them are ready. `_primitives` is internal
// to Cesium; if a future version renames it, fall back to the global flag.
function geometryBuilt(ds) {
  const root = ds._primitives;
  if (!root) return viewer.dataSourceDisplay.ready;
  let ready = 0; let pending = 0;
  const walk = (collection) => {
    for (let i = 0; i < collection.length; i++) {
      const p = collection.get(i);
      if (p instanceof Cesium.PrimitiveCollection) walk(p);
      else if (p instanceof Cesium.Primitive) (p.ready ? ready++ : pending++);
    }
  };
  walk(root);
  return ready > 0 && pending === 0;
}

function whenGeometryReady(ds, isCancelled, timeoutMs = 20000) {
  const start = performance.now();
  return new Promise((resolve) => {
    const check = () => (isCancelled() || geometryBuilt(ds) || performance.now() - start > timeoutMs
      ? resolve() : setTimeout(check, 30));
    setTimeout(check, 30);
  });
}

// Add a layer hidden and wait until its geometry is built.
async function prepare(entry, options) {
  const ds = await buildLayer(entry.snapshot, options);
  if (entry.cancelled) {
    removePrimitives(ds);
    return null;
  }
  ds.show = false;
  entry.pending.push(ds);
  await viewer.dataSources.add(ds);
  await whenGeometryReady(ds, () => entry.cancelled);
  entry.pending = entry.pending.filter((x) => x !== ds);
  return entry.cancelled ? null : ds;
}

function newEntry(snapshot) {
  const entry = { snapshot, ds: null, draft: null, pending: [], used: 0 };
  // `first` settles with whichever is ready first, the draft or the full
  // layer; `ready` only with the full layer.
  entry.first = new Promise((res, rej) => { entry.resolveFirst = res; entry.rejectFirst = rej; });
  entry.ready = new Promise((res, rej) => { entry.resolve = res; entry.reject = rej; });
  entry.first.catch(() => {});
  entry.ready.catch(() => layerCache.delete(snapshot.filename)); // allow a retry
  return entry;
}

// One entry per snapshot, so overlapping requests share a single build and
// can never add two copies of a layer. Resolves with the first thing that
// can be shown: the full layer if prepared, otherwise the draft.
function loadLayer(snapshot, { urgent = false } = {}) {
  let entry = layerCache.get(snapshot.filename);
  if (!entry) {
    entry = newEntry(snapshot);
    layerCache.set(snapshot.filename, entry);
    if (!urgent) buildQueue.push(entry);
  }
  entry.used = ++lastUsed;
  if (urgent) {
    // The user wants this one now: drop everything else still waiting (e.g.
    // years a fast slider drag passed over); prefetchAround re-queues the
    // useful neighbours once this year is on screen.
    for (const other of buildQueue.splice(0)) {
      if (other !== entry) cancelBuild(other);
    }
    // A previous urgent request that is still building is no longer wanted.
    if (urgentEntry && urgentEntry !== entry && !urgentEntry.ds) cancelBuild(urgentEntry);
    urgentEntry = entry.ds ? null : entry;
    if (!entry.ds && !entry.building) runBuild(entry, { draft: true });
  }
  pumpBuilds();
  // `first` may have settled with a draft that has since been replaced and
  // destroyed, so hand back the full layer whenever there is one.
  return entry.ds ? Promise.resolve(entry.ds) : entry.first;
}

// Background builds run one at a time, and wait while the year the user
// asked for is building, so they never slow that one down.
function pumpBuilds() {
  while (backgroundBuilds < 1 && !urgentEntry && buildQueue.length) {
    backgroundBuilds++;
    runBuild(buildQueue.shift()).finally(() => { backgroundBuilds--; pumpBuilds(); });
  }
}

function cancelBuild(entry) {
  entry.cancelled = true;
  layerCache.delete(entry.snapshot.filename);
  for (const ds of [...entry.pending, entry.draft]) {
    if (!ds) continue;
    // Don't blank the globe: a draft on screen stays until the next year shows.
    if (ds.show) { if (lingering && lingering !== ds) removeLayer(lingering); lingering = ds; }
    else removeLayer(ds);
  }
  entry.pending = [];
  entry.draft = null;
  const abort = new DOMException('Superseded by a newer year', 'AbortError');
  entry.rejectFirst(abort);
  entry.reject(abort);
}

async function runBuild(entry, { draft = false } = {}) {
  entry.building = true;
  try {
    if (draft) {
      const d = await prepare(entry, { draft: true });
      if (!d) return;
      entry.draft = d;
      entry.resolveFirst(d);
    }
    const ds = await prepare(entry, {});
    if (!ds) return;
    entry.ds = ds;
    entry.resolveFirst(ds); // no-op if the draft already answered
    entry.resolve(ds);
    if (state.shown === entry.snapshot) displayLayer(ds); // upgrade the draft in place
    if (entry.draft) { removeLayer(entry.draft); entry.draft = null; }
    evictOldLayers();
  } catch (err) {
    entry.rejectFirst(err);
    entry.reject(err);
  } finally {
    entry.building = false;
    if (urgentEntry === entry) { urgentEntry = null; pumpBuilds(); }
  }
}

function evictOldLayers() {
  const prepared = [...layerCache.values()].filter((e) => e.ds && e.snapshot !== state.shown);
  prepared.sort((a, b) => a.used - b.used);
  while (prepared.length > MAX_PREPARED - 1) {
    const old = prepared.shift();
    removeLayer(old.ds);
    layerCache.delete(old.snapshot.filename);
  }
}

// Queue the snapshots the user is most likely to want next: the ones either
// side, and further ahead in the direction of play.
function prefetchAround(snapshot) {
  const i = state.snapshots.indexOf(snapshot);
  const offsets = state.playing ? [1, 2, 3] : [1, -1, 2, -2];
  // The globe redraws every frame, so a pure idle callback may never run;
  // the timeout makes sure prefetching starts within half a second.
  const idle = window.requestIdleCallback
    ? (fn) => window.requestIdleCallback(fn, { timeout: 500 })
    : (fn) => setTimeout(fn, 200);
  idle(() => {
    for (const o of offsets) {
      const s = state.snapshots[i + o];
      if (s) loadLayer(s);
    }
  });
}

async function buildLayer(snapshot, { draft = false } = {}) {
  const geojson = await loadSnapshotGeoJson(snapshot, draft ? DRAFT_DEGREES : undefined);
  // Feature index, so an entity can find its border lines (hover highlight).
  geojson.features.forEach((f, i) => { f.properties = { ...f.properties, _fid: i }; });
  const colors = territoryColors(snapshot, geojson);
  const ds = await Cesium.GeoJsonDataSource.load(geojson);
  ds.name = snapshot.filename + (draft ? ' (draft)' : '');
  ds.primitives = [];
  for (const entity of ds.entities.values) {
    const p = entity.properties;
    const name = p.NAME?.getValue()?.trim();
    const owner = p.SUBJECTO?.getValue()?.trim() || name;
    if (!entity.polygon) continue;
    entity.name = name || owner || 'Unclaimed';
    // Unclaimed land gets a faint neutral wash instead of a colour of its own.
    const color = colors.get(p._fid?.getValue());
    entity.polygon.material = owner && color
      ? Cesium.Color.fromCssColorString(color).withAlpha(FILL_ALPHA)
      : Cesium.Color.WHITE.withAlpha(0.05);
    // The GeoJSON loader turns on (yellow) outlines by default; they clutter
    // the globe and are the slowest part to build.
    entity.polygon.outline = false;
    // GeoJSON defaults to rhumb lines, which are infinitely long at the poles
    // (Antarctica) and crash Cesium's renderer.
    entity.polygon.arcType = Cesium.ArcType.GEODESIC;
    if (draft) {
      // Coarser triangles are much quicker to build; lifting the shapes 6 km
      // keeps their flat triangles from dipping below the curved surface.
      entity.polygon.height = 6000;
      entity.polygon.granularity = Cesium.Math.toRadians(3);
    } else {
      entity.polygon.height = 0;
    }
  }
  if (!draft) addLabels(ds, geojson);
  applyOverlapVisibility(ds);
  return ds;
}

// Neighbour-aware colours, computed once per snapshot so its draft and full
// layer always match.
const colorCache = new Map();
function territoryColors(snapshot, geojson) {
  if (!colorCache.has(snapshot.filename)) {
    const items = [];
    for (const f of geojson.features) {
      const g = f.geometry;
      const name = String(f.properties?.NAME ?? '').trim();
      if (!g || !name) continue;
      const polygons = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
      const rings = polygons.map((poly) => poly[0]);
      items.push({
        key: f.properties._fid,
        owner: String(f.properties.SUBJECTO ?? '').trim() || name,
        areaKm2: rings.reduce((sum, r) => sum + ringAreaKm2(r), 0),
        rings,
      });
    }
    colorCache.set(snapshot.filename, assignColors(items));
  }
  return colorCache.get(snapshot.filename);
}

// ---- borders -------------------------------------------------------------
//
// No border lines: from afar hundreds of outlines turn into noise. Territories
// are told apart by their fill colours (neighbours never share one), and the
// territory under the pointer lights up.

const FILL_ALPHA = 0.46;
const HOVER_ALPHA = 0.8;

// ---- hover highlight -------------------------------------------------------
//
// The fills are batched into a few big primitives, so changing an entity's
// material would rebuild the whole layer. Instead the hovered shape's
// per-instance colour is changed directly on the primitive, which is instant.

let hovered = null; // { key, primitive, attributes, color }

function restoreHover() {
  if (hovered && !hovered.primitive.isDestroyed()) hovered.attributes.color = hovered.color;
  hovered = null;
}

function clearHover() {
  restoreHover();
  viewer.canvas.style.cursor = '';
}

function setHover(picked) {
  const entity = picked?.id;
  const key = entity ? `${state.shownLayer?.name}:${entity.id}` : null;
  if (key === hovered?.key) return;
  restoreHover();
  viewer.canvas.style.cursor = entity ? 'pointer' : '';
  const attributes = entity && picked.primitive?.getGeometryInstanceAttributes?.(entity);
  if (!attributes?.color) return;
  const color = attributes.color.slice(); // [r, g, b, a] bytes
  const base = Cesium.Color.fromBytes(color[0], color[1], color[2]);
  const lit = Cesium.Color.lerp(base, Cesium.Color.WHITE, 0.25, new Cesium.Color()).withAlpha(HOVER_ALPHA);
  attributes.color = Cesium.ColorGeometryInstanceAttribute.toValue(lit);
  hovered = { key, primitive: picked.primitive, attributes, color };
}

let hoverPending = null;
viewer.screenSpaceEventHandler.setInputAction((move) => {
  if (hoverPending) return; // at most one pick per frame-ish
  hoverPending = setTimeout(() => {
    hoverPending = null;
    const picked = viewer.scene.pick(move.endPosition);
    const entity = picked?.id instanceof Cesium.Entity ? picked.id : null;
    if (entity?.properties?.event) { setHover(null); viewer.canvas.style.cursor = 'pointer'; return; }
    setHover(entity?.polygon && entity.properties?.NAME?.getValue() ? picked : null);
  }, 60);
}, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

// ---- territory name labels --------------------------------------------------
//
// Each named territory gets its name for that year, plus the power that
// controlled it when that's someone else ("Lombardy" / "Austrian Empire").
// Labels only appear once the camera is close enough for the territory to be
// a reasonable size on screen, so the overview shows empires and zooming in
// reveals provinces and peoples.

const LABEL_OUTLINE = Cesium.Color.BLACK.withAlpha(0.85);
const RULER_COLOR = Cesium.Color.fromCssColorString('#f2d48a');

function labelRange(areaKm2) {
  // Visible up to ~15× the territory's width away, but never less than 500 km.
  return Math.max(500_000, 15 * Math.sqrt(areaKm2) * 1000);
}

function addLabels(ds, geojson) {
  const labels = new Cesium.LabelCollection({ scene: viewer.scene });
  labels.show = false;
  ds.labels = labels;
  ds.primitives.push(labels);
  ds.overlapLabels = [];
  ds.labelItems = []; // { label, position, normal, overlap } for horizon culling
  const scale = new Cesium.NearFarScalar(1.5e6, 1.0, 2.0e7, 0.75);
  for (const feature of geojson.features) {
    const info = featureLabel(feature);
    if (!info) continue;
    const big = info.totalKm2 > 1_500_000;
    const position = Cesium.Cartesian3.fromDegrees(info.lon, info.lat);
    const range = new Cesium.DistanceDisplayCondition(0, labelRange(info.totalKm2));
    const common = {
      position, distanceDisplayCondition: range, scaleByDistance: scale,
      // Always draw over fills and borders; far-side labels are hidden by
      // updateLabelFacing instead of the depth test.
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
      style: Cesium.LabelStyle.FILL_AND_OUTLINE, outlineColor: LABEL_OUTLINE, outlineWidth: 3,
      horizontalOrigin: Cesium.HorizontalOrigin.CENTER, verticalOrigin: Cesium.VerticalOrigin.CENTER,
    };
    const made = [labels.add({
      ...common,
      text: big ? info.name.toUpperCase() : info.name,
      font: big ? '700 15px -apple-system, "Segoe UI", sans-serif' : '600 12px -apple-system, "Segoe UI", sans-serif',
      fillColor: Cesium.Color.WHITE,
      pixelOffset: new Cesium.Cartesian2(0, info.ruler ? -7 : 0),
    })];
    if (info.ruler) {
      made.push(labels.add({
        ...common,
        text: `(${info.ruler})`,
        font: 'italic 600 11.5px -apple-system, "Segoe UI", sans-serif',
        fillColor: RULER_COLOR,
        pixelOffset: new Cesium.Cartesian2(0, 8),
      }));
    }
    const overlap = Boolean(feature.properties?._overlap);
    if (overlap) ds.overlapLabels.push(...made);
    const normal = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(position, new Cesium.Cartesian3());
    for (const label of made) ds.labelItems.push({ label, position, normal, overlap });
  }
  viewer.scene.primitives.add(labels);
}

// Hide labels on the far side of the globe and close to its edge, where they
// would be squashed or cut off. Re-run whenever the camera moves.
const scratchToCamera = new Cesium.Cartesian3();
function updateLabelFacing() {
  const ds = state.shownLayer;
  if (!ds?.labelItems || viewer.scene.mode !== Cesium.SceneMode.SCENE3D) {
    if (ds?.labelItems) for (const item of ds.labelItems) item.label.show = !item.overlap || ui.overlaps.checked;
    return;
  }
  const cam = viewer.camera.positionWC;
  for (const item of ds.labelItems) {
    Cesium.Cartesian3.subtract(cam, item.position, scratchToCamera);
    Cesium.Cartesian3.normalize(scratchToCamera, scratchToCamera);
    const facing = Cesium.Cartesian3.dot(item.normal, scratchToCamera) > 0.2;
    item.label.show = facing && (!item.overlap || ui.overlaps.checked);
  }
}
viewer.camera.percentageChanged = 0.02;
viewer.camera.changed.addEventListener(updateLabelFacing);
viewer.camera.moveEnd.addEventListener(updateLabelFacing);
viewer.scene.morphComplete.addEventListener(updateLabelFacing);

// Make `ds` the only visible border layer, in one synchronous step.
function displayLayer(ds) {
  if (lingering && lingering !== ds) { removeLayer(lingering); lingering = null; }
  for (const entry of layerCache.values()) {
    for (const layer of [entry.ds, entry.draft]) {
      if (!layer) continue;
      layer.show = layer === ds;
      for (const p of layer.primitives ?? []) p.show = layer === ds;
    }
  }
  state.shownLayer = ds;
  updateLabelFacing();
  viewer.dataSources.raiseToTop(eventLayer);
}

// Exactly one border layer is visible at a time. The previous year stays on
// screen until the new one (or its draft) is ready, then the two swap in the
// same synchronous step, so the globe is never blank and out-of-order loads
// cannot leave an older year showing.
async function showSnapshot(snapshot) {
  if (state.shown === snapshot) return;
  const ready = layerCache.get(snapshot.filename)?.ds;
  if (!ready) {
    setStatus(`Loading borders for ${formatYear(snapshot.year)}…`);
    document.body.classList.add('loading-borders');
  }
  const first = await loadLayer(snapshot, { urgent: true });
  if (snapshotFor(state.year, state.snapshots) !== snapshot) return; // year moved on meanwhile
  // The full layer may have finished while we waited for the draft.
  const ds = layerCache.get(snapshot.filename)?.ds || first;
  displayLayer(ds);
  state.shown = snapshot;
  document.body.classList.remove('loading-borders');
  prefetchAround(snapshot);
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

function snapshotNote(snap) {
  if (snap.end === undefined) {
    return snap.year === state.year ? 'exact border snapshot' : `borders as of ${formatYear(snap.year)} (nearest earlier snapshot)`;
  }
  if (state.year > snap.end) return `borders as of ${formatYear(snap.end)} (latest data)`;
  if (snap.year === snap.end) return 'borders for this year';
  return `borders unchanged ${formatYear(snap.year)} – ${formatYear(snap.end)}`;
}

let eventsTimer = null;
async function setYear(year) {
  const clamped = Math.max(state.snapshots[0].year, Math.min(year, MAX_YEAR));
  state.year = clamped === 0 ? 1 : clamped;
  ui.slider.value = Math.max(Number(ui.slider.min), state.year);
  ui.label.textContent = formatYear(state.year);
  const snap = snapshotFor(state.year, state.snapshots);
  // With thinned ticks, light the nearest tick at or before this snapshot.
  let current = null;
  for (const tick of ui.ticks.children) if (Number(tick.dataset.year) <= snap.year) current = tick;
  for (const tick of ui.ticks.children) tick.classList.toggle('current', tick === current);
  ui.snapshot.textContent = snapshotNote(snap);
  try {
    await showSnapshot(snap);
  } catch (err) {
    if (err.name === 'AbortError') return; // a newer year took over
    document.body.classList.remove('loading-borders');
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
  return `${w.image ? `<a href="${escapeHtml(w.image.page)}" target="_blank" rel="noopener" title="Image author and licence"><img class="thumb" src="${escapeHtml(w.image.src)}" alt=""></a>` : ''}
    <p>${escapeHtml(w.extract)}</p>
    <a target="_blank" rel="noopener" href="${escapeHtml(w.url)}">Read “${escapeHtml(w.title)}” on Wikipedia ↗</a>
    <p class="license">Text from <a target="_blank" rel="noopener" href="${escapeHtml(w.url)}">Wikipedia</a>,
      <a target="_blank" rel="noopener" href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA 4.0</a>${w.image ? `; <a target="_blank" rel="noopener" href="${escapeHtml(w.image.page)}">image credit</a>` : ''}.</p>`;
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
  const precision = { 1: 'approximate', 2: 'moderately precise', 3: 'set by international law' }[get('BORDERPRECISION')];
  const from = get('FROM') && Number(get('FROM'));
  const to = get('TO') && Number(get('TO'));
  const nearby = eventsInside(entity);
  openPanel(`
    <small>${escapeHtml(formatYear(state.year))} · territory</small>
    <h2>${escapeHtml(name)}</h2>
    <dl>
      ${get('SUBJECTO') && get('SUBJECTO') !== name ? `<dt>Ruled by / part of</dt><dd>${escapeHtml(get('SUBJECTO'))}</dd>` : ''}
      ${get('PARTOF') && get('PARTOF') !== name ? `<dt>${from ? 'Part of' : 'Cultural area'}</dt><dd>${escapeHtml(get('PARTOF'))}</dd>` : ''}
      ${from ? `<dt>This border</dt><dd>${escapeHtml(from === to ? formatYear(from) : `${formatYear(from)} – ${formatYear(to)}`)}</dd>` : ''}
      ${precision ? `<dt>Border precision</dt><dd>${precision}</dd>` : ''}
    </dl>
    ${overlapNote}
    <p class="license">Historical borders are approximate and some are disputed. <a href="about.html#disclaimer" target="_blank">About the data</a></p>
    <div id="wiki" class="muted">Loading Wikipedia…</div>
    <h3>Events in this area, ${escapeHtml(formatYear(state.year))}</h3>
    ${nearby.length ? `<ul class="events">${nearby.map((ev) => `<li><a href="#" data-event="${ev.id}">${escapeHtml(ev.label)}</a></li>`).join('')}</ul>`
      : '<p class="muted">None found for this year (events are matched by the territory’s bounding area).</p>'}`);
  // Cliopatria names the exact article; historical-basemaps needs a search.
  const w = await (get('WIKIPEDIA') ? wikiForTitle(get('WIKIPEDIA')) : wikiForName(name)).catch(() => null);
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
ui.live.addEventListener('change', () => refreshEvents(state.year));
ui.overlaps.addEventListener('change', async () => {
  // Built layers update now; ones still queued pick the setting up when built.
  for (const entry of layerCache.values()) {
    for (const ds of [entry.ds, entry.draft]) if (ds) applyOverlapVisibility(ds);
  }
});

function jumpSnapshot(direction) {
  stopPlaying();
  const s = neighbourSnapshot(state.year, state.snapshots, direction);
  if (s) setYear(s.year);
}
document.querySelectorAll('[data-snap]').forEach((b) =>
  b.addEventListener('click', () => jumpSnapshot(Number(b.dataset.snap))));

// Years per step while playing: the chip cycles through the choices.
const PLAY_STEPS = [1, 10, 25, 100];
ui.playStep.addEventListener('click', () => {
  const next = PLAY_STEPS[(PLAY_STEPS.indexOf(Number(ui.playStep.value)) + 1) % PLAY_STEPS.length];
  ui.playStep.value = String(next);
  ui.playStep.textContent = `${next} yr${next === 1 ? '' : 's'}`;
});

// Settings menu
function setMenu(open) {
  ui.settingsMenu.hidden = !open;
  ui.settingsBtn.setAttribute('aria-expanded', String(open));
}
ui.settingsBtn.addEventListener('click', () => setMenu(ui.settingsMenu.hidden));
document.addEventListener('pointerdown', (e) => {
  if (!ui.settingsMenu.hidden && !(e.target instanceof Element && e.target.closest('.settings'))) setMenu(false);
});

// Click the year to type one ("1492", "500 BC"); Enter applies, Esc cancels.
function editYear() {
  ui.year.value = formatYear(state.year);
  ui.label.hidden = true;
  ui.year.hidden = false;
  ui.year.focus();
  ui.year.select();
}
function finishEdit(apply) {
  if (ui.year.hidden) return;
  const typed = parseYear(ui.year.value);
  ui.year.hidden = true;
  ui.label.hidden = false;
  if (apply && typed != null) { stopPlaying(); setYear(typed); }
  else if (apply) setStatus(`“${ui.year.value}” isn't a year — try 1492 or 500 BC.`);
}
ui.label.addEventListener('click', editYear);
ui.year.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); finishEdit(true); }
  if (e.key === 'Escape') { finishEdit(false); ui.label.focus(); }
});
ui.year.addEventListener('blur', () => finishEdit(true));

// Keyboard: ←/→ one year (Shift: ten), [ ] snapshots, Space play/pause.
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const target = e.target instanceof Element ? e.target : document.body;
  if (target.closest('input, select, textarea, [contenteditable]') && target !== ui.slider) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    stopPlaying();
    setYear(stepYear(state.year, (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 10 : 1)));
  } else if (e.key === '[' || e.key === ']') {
    jumpSnapshot(e.key === ']' ? 1 : -1);
  } else if (e.key === ' ' && !target.closest('button')) {
    e.preventDefault();
    ui.play.click();
  } else if (e.key === 'Escape') {
    setMenu(false);
  }
});

// ---- snapshot ticks under the slider --------------------------------------

function drawTicks() {
  const min = Number(ui.slider.min);
  ui.scaleMin.textContent = formatYear(min);
  // Year-by-year data has hundreds of border changes: keep ticks ≥ 0.6% apart.
  let last = -Infinity;
  const shown = state.snapshots.filter((s) => {
    const f = sliderFraction(s.year, min, MAX_YEAR);
    if (s.year < min || f - last < 0.006) return false;
    last = f;
    return true;
  });
  ui.ticks.replaceChildren(...shown.map((s) => {
    const tick = document.createElement('button');
    tick.type = 'button';
    tick.dataset.year = s.year;
    tick.title = `Borders: ${formatYear(s.year)}`;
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

const BORDER_SOURCE_KEY = 'chronoglobe:borders';
ui.borderSource.addEventListener('change', () => {
  // Switching sources swaps every cached layer and the year index; a reload
  // is the simplest way to do that cleanly.
  localStorage.setItem(BORDER_SOURCE_KEY, ui.borderSource.value);
  location.reload();
});

async function start() {
  try {
    const wanted = localStorage.getItem(BORDER_SOURCE_KEY) || 'yearly';
    const { years, local, source } = await loadSnapshotIndex(wanted);
    state.snapshots = sortSnapshots(years);
    ui.borderSource.value = source;
    ui.borderSource.closest('label').hidden = !EDITION.gplSnapshots; // paid edition: yearly only
    $('overlaps-option').hidden = source !== 'snapshots'; // Cliopatria shapes don't overlap
    $('border-credit').textContent = `Borders: ${BORDER_SOURCES[source].label}`;
    drawTicks();
    if (source !== wanted) setStatus('Year-by-year borders not downloaded yet — run `npm run fetch-yearly`. Showing snapshots.');
    else if (!local) setStatus('Using borders from GitHub — run `npm run fetch-data` for an offline copy.');
    await setYear(state.year);
  } catch (err) {
    setStatus(err.message);
  }
}

start();
