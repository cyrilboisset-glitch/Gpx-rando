// Rando Calme — orchestration de l'interface.
// On choisit une ZONE ; l'appli trouve elle-même les départs et les itinéraires (boucles,
// allers-retours, A → B — cochables simultanément) puis exporte le GPX.
import { createMap, ROUTE_COLORS, BASE_LAYERS, setScan25 } from './map.js';
import { DEFAULT_FILTERS, ASC_UNLIMITED, activeFilterCount, filterVariants, sortVariants, wxBadge } from './filters.js';
import { POI_KINDS, fetchPois } from './poi.js';
import { createLibrary, fromRecord, idbBackend, importedRecord, memoryBackend, parseGpx, toRecord } from './library.js';
import { buildTrack, createNavTracker } from './navigation.js';
import { loadSettings, saveSettings } from './store.js';
import {
  LEVELS,
  ascentDescent,
  cumulativeDistances,
  destination,
  distance,
  pathLength,
  estimateDuration,
  formatDuration,
  formatKm,
  inZone,
  rectFromCorners,
  rectSize,
  zoneCenter,
} from './geo.js';
import {
  DEFAULT_BROUTER_URL,
  DEFAULT_PROFILES,
  createBRouterClient,
  explainError,
  explainEmpty,
  generateRoutes,
  zoneTooSmall,
} from './router.js';
import { analyzeRoute } from './analysis.js';
import { findStartCandidates, gridCandidates, pickSpread } from './overpass.js';
import { buildGpx, gpxFileName } from './gpx.js';
import { drawProfile } from './profile.js';
import { CALM_THRESHOLD, calmColor } from './analysis.js';
import { buildProfileText, normalizeOptions, profileKey } from './brf.js';
import { mudIndex, mudUrl, parseMudResponse } from './mud.js';
import {
  FRESH_MS, METRICS, bestStarts, buildAlerts, clusterPoints, computeWeather, explainWeatherError,
  fmtClock, getForecast, metricColor, sampleRoute, summarize,
} from './weather.js';
import { refineWithIgn, slopeStats } from './alti.js';
import { drawWeatherChart } from './wxchart.js';
import { fetchManifest, compareVersion, apkUrl, DEFAULT_UPDATE_BASE } from './update.js';

const $ = (id) => document.getElementById(id);
const S = loadSettings();
const APP_VERSION = 'v0.10 · mise à jour intégrée';

// Dans l'APK, la WebView expose window.AndroidBridge (enregistrement et partage natifs).
const nativeBridge = typeof window.AndroidBridge !== 'undefined' ? window.AndroidBridge : null;

// Recherche en arrière-plan (APK) : service au premier plan + notification, pour que la recherche continue
// écran éteint ou appli en arrière-plan. Sans effet dans un navigateur ou avec une ancienne coquille.
const bg = {
  call(name, ...a) {
    try {
      if (nativeBridge && typeof nativeBridge[name] === 'function') nativeBridge[name](...a);
    } catch { /* ancienne version de la coquille */ }
  },
  start: (t) => bg.call('bgStart', t),
  update: (t) => bg.call('bgUpdate', t),
  stop: () => bg.call('bgStop'),
  notify: (title, text) => bg.call('bgNotify', title, text),
};

const TYPE_NAMES = { loop: 'Boucle', 'out-back': 'Aller-retour', ab: 'Trajet A → B', custom: 'Mon tracé' };
const nameOf = (v) => v.title || TYPE_NAMES[v.type];
const TYPE_ICON = { loop: 'i-loop', 'out-back': 'i-outback', ab: 'i-ab', custom: 'i-draw' };
const icon = (name) => `<svg class="ic"><use href="#${name}"/></svg>`;

// ------------------------------------------------------------------ Carte
if (![8, 12, 16, 20].includes(S.count)) S.count = 12;
setScan25(S.ignKey);
const mapApi = createMap($('map'), { layer: S.layer, view: S.view });
$('layerName').textContent = BASE_LAYERS[mapApi.baseKey].label;

let mode = null; // 'center' | 'start' | 'rect1' | 'rect2' | null
let rectCorner = null;
let variants = [];
let selectedId = null;
let abortCtl = null;
let streaming = false; // recherche en cours : l'ordre d'arrivée est conservé jusqu'à la fin
let flt = { ...DEFAULT_FILTERS, types: [...DEFAULT_FILTERS.types] };
let clearProfileCursor = () => {};

const persist = () => saveSettings(S);

// ------------------------------------------------------------ Feuille du bas
let sheetState = 'half';
let sheetBeforePick = 'half';
const sheet = $('sheet');
const sheetHeights = () => ({
  min: 44,
  half: Math.round(window.innerHeight * 0.5),
  full: Math.round(window.innerHeight * 0.88),
});
function setSheetPx(px) {
  document.documentElement.style.setProperty('--sheet-h', px + 'px');
  mapApi.setBottomPad(px);
}
function setSheet(state) {
  sheetState = state;
  sheet.dataset.state = state;
  setSheetPx(sheetHeights()[state]);
}
setSheet('half');
window.addEventListener('resize', () => setSheet(sheetState));

(function initSheetDrag() {
  const handle = $('sheetHandle');
  let startY = 0;
  let startH = 0;
  let moved = false;
  let dragging = false;
  handle.addEventListener('pointerdown', (e) => {
    dragging = true;
    moved = false;
    startY = e.clientY;
    startH = sheet.getBoundingClientRect().height;
    handle.setPointerCapture(e.pointerId);
    $('app').classList.add('dragging');
  });
  handle.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dy = startY - e.clientY;
    if (Math.abs(dy) > 4) moved = true;
    const h = sheetHeights();
    setSheetPx(Math.max(h.min, Math.min(h.full, startH + dy)));
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    $('app').classList.remove('dragging');
    const h = sheetHeights();
    if (!moved) {
      setSheet(sheetState === 'min' ? 'half' : sheetState === 'half' ? 'full' : 'min');
      return;
    }
    const cur = sheet.getBoundingClientRect().height;
    const best = Object.entries(h).sort((a, b) => Math.abs(a[1] - cur) - Math.abs(b[1] - cur))[0][0];
    setSheet(best);
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
})();

// ------------------------------------------------------------------ Toasts
let toastTimer = 0;
function toast(msg, { err = false, ms = 4000 } = {}) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('err', err);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// -------------------------------------------------------------- Zone & état
function currentZone() {
  if (S.zoneKind === 'circle') {
    return S.center ? { kind: 'circle', center: S.center, radius: S.radiusKm * 1000 } : null;
  }
  return S.rect ? { kind: 'rect', ...S.rect } : null;
}

const fmtCoord = (p) => `${p.lat.toFixed(4).replace('.', ',')}, ${p.lon.toFixed(4).replace('.', ',')}`;

function refreshMapOverlays({ fit = false } = {}) {
  mapApi.setCenter(S.zoneKind === 'circle' ? S.center : null, (p) => {
    S.center = p;
    persist();
    refreshForm();
    refreshMapOverlays();
  });
  mapApi.setStart(S.start, (p) => {
    S.start = p;
    persist();
    refreshForm();
  });
  mapApi.setZone(currentZone(), { fit });
}

const SURF_INFO = {
  auto: 'L’appli regarde la pluie des 7 derniers jours : sol détrempé → goudron et chemins stabilisés, sol sec → sentiers de terre.',
  hard: 'Routes goudronnées et chemins durs, toujours en petites routes calmes (évite la boue).',
  soil: 'Chemins de terre et sentiers (évite le bitume).',
  mixed: 'Mélange réglable : de 0 % (que de la terre) à 100 % (que du goudron).',
};
function fillDays() {
  const sel = $('selDay');
  if (sel.options.length === 7) {
    sel.value = String(S.dayOffset);
    return;
  }
  sel.innerHTML = '';
  for (let d = 0; d < 7; d++) {
    const dt = new Date(Date.now() + d * 86400000);
    const label = d === 0 ? 'Aujourd’hui' : d === 1 ? 'Demain' : dt.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
    sel.add(new Option(label, String(d)));
  }
  sel.value = String(S.dayOffset);
}

function refreshForm() {
  setSeg('segZone', S.zoneKind);
  setSeg('segLevel', S.level);
  setSeg('segCount', String(S.count));
  document.querySelectorAll('#chipTypes .chip').forEach((c) => {
    c.setAttribute('aria-pressed', String(S.types.includes(c.dataset.value)));
  });
  $('zoneCircle').hidden = S.zoneKind !== 'circle';
  $('zoneRect').hidden = S.zoneKind !== 'rect';
  $('radiusLabel').textContent =
    S.zoneKind === 'circle' ? 'Rayon de la zone' : 'Demi-côté du carré « autour de moi »';
  $('radius').value = S.radiusKm;
  $('radiusVal').textContent = `${String(S.radiusKm).replace('.', ',')} km`;
  $('distMin').value = S.distMin;
  $('distMax').value = S.distMax;
  $('ascMin').value = S.ascMin;
  $('ascMax').value = S.ascMax;
  $('quiet').value = S.quiet;
  $('quietVal').textContent = `${S.quiet} %`;
  setSeg('segSurface', S.surface);
  $('mixBox').hidden = S.surface !== 'mixed';
  $('mixHard').value = S.mixHard;
  $('mixVal').textContent = `${S.mixHard} %`;
  $('surfInfo').textContent = SURF_INFO[S.surface];
  $('startTime').value = S.startTime;
  $('chkBest').checked = !!S.bestHour;
  $('chkNoAsphalt').checked = !!S.noAsphalt;
  $('chkForest').checked = !!S.forest;
  fillDays();

  if (S.zoneKind === 'circle') {
    $('zoneInfo').innerHTML = S.center
      ? `Zone centrée sur <b>${fmtCoord(S.center)}</b>, rayon <b>${String(S.radiusKm).replace('.', ',')} km</b>.<br>Glisse le repère ◎ pour la déplacer.`
      : 'Aucune zone : touche « Ma position » ou place-la sur la carte.';
  } else if (S.rect) {
    const { width, height } = rectSize(S.rect);
    $('zoneInfo').innerHTML = `Rectangle : <b>${formatKm(width)} × ${formatKm(height)}</b>`;
  } else {
    $('zoneInfo').textContent = 'Aucune zone : dessine un rectangle (2 coins) ou utilise « Autour de moi ».';
  }

  $('startInfo').innerHTML = S.start
    ? `Départ imposé : <b>${fmtCoord(S.start)}</b> — glisse le repère <b>D</b> pour l'ajuster.`
    : 'Aucun départ imposé.';
  $('btnStartClear').hidden = !S.start;
  if (S.start) $('optStart').open = true;
}

function setSeg(id, value) {
  document.querySelectorAll(`#${id} button`).forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.value === value));
  });
}
function bindSeg(id, onPick) {
  $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button[data-value]');
    if (!b) return;
    onPick(b.dataset.value);
    persist();
    refreshForm();
  });
}

bindSeg('segZone', (v) => {
  S.zoneKind = v;
  refreshMapOverlays({ fit: true });
});
bindSeg('segLevel', (v) => (S.level = v));
bindSeg('segCount', (v) => (S.count = Number(v)));
bindSeg('segSurface', (v) => (S.surface = v));
$('quiet').addEventListener('input', () => {
  S.quiet = Number($('quiet').value);
  $('quietVal').textContent = `${S.quiet} %`;
});
$('quiet').addEventListener('change', persist);
$('mixHard').addEventListener('input', () => {
  S.mixHard = Number($('mixHard').value);
  $('mixVal').textContent = `${S.mixHard} %`;
});
$('mixHard').addEventListener('change', persist);
$('selDay').addEventListener('change', () => (S.dayOffset = Number($('selDay').value)));
$('startTime').addEventListener('change', () => {
  if ($('startTime').value) S.startTime = $('startTime').value;
  persist();
});
$('chkNoAsphalt').addEventListener('change', () => {
  S.noAsphalt = $('chkNoAsphalt').checked;
  persist();
});
$('chkForest').addEventListener('change', () => {
  S.forest = $('chkForest').checked;
  persist();
});
$('chkBest').addEventListener('change', () => {
  S.bestHour = $('chkBest').checked;
  persist();
});

// Types : cases à cocher (au moins une)
$('chipTypes').addEventListener('click', (e) => {
  const c = e.target.closest('.chip');
  if (!c) return;
  const v = c.dataset.value;
  if (S.types.includes(v)) {
    if (S.types.length === 1) return toast('Garde au moins un type d’itinéraire.');
    S.types = S.types.filter((t) => t !== v);
  } else {
    S.types = [...S.types, v];
  }
  persist();
  refreshForm();
});

// Saisies numériques
function bindNumber(id, key, { min = 0, max = 1e6 } = {}) {
  $(id).addEventListener('change', () => {
    const raw = parseFloat(String($(id).value).replace(',', '.'));
    if (!Number.isNaN(raw)) S[key] = Math.min(max, Math.max(min, raw));
    persist();
    refreshForm();
  });
}
bindNumber('distMin', 'distMin', { min: 1, max: 100 });
bindNumber('distMax', 'distMax', { min: 1, max: 100 });
bindNumber('ascMin', 'ascMin', { min: 0, max: 5000 });
bindNumber('ascMax', 'ascMax', { min: 0, max: 5000 });

// Rayon
let radiusRaf = 0;
$('radius').addEventListener('input', () => {
  S.radiusKm = parseFloat($('radius').value);
  $('radiusVal').textContent = `${String(S.radiusKm).replace('.', ',')} km`;
  if (S.zoneKind === 'circle') {
    cancelAnimationFrame(radiusRaf);
    radiusRaf = requestAnimationFrame(() => mapApi.setZone(currentZone()));
  }
});
$('radius').addEventListener('change', () => {
  persist();
  refreshForm();
  if (S.zoneKind === 'circle') mapApi.setZone(currentZone(), { fit: true });
});

// ------------------------------------------------- Choix sur la carte (modes)
const HINTS = {
  center: 'Touche la carte pour placer le centre de la zone',
  start: 'Touche la carte pour placer le départ imposé',
  rect1: 'Rectangle : touche le 1er coin',
  rect2: 'Touche maintenant le coin opposé',
};
function enterMode(m) {
  if (!mode) sheetBeforePick = sheetState;
  mode = m;
  $('hintText').textContent = HINTS[m];
  $('hint').hidden = false;
  setSheet('min');
}
function leaveMode() {
  mode = null;
  rectCorner = null;
  mapApi.setCorner(null);
  $('hint').hidden = true;
  setSheet(sheetBeforePick === 'min' ? 'half' : sheetBeforePick);
}
$('hintCancel').addEventListener('click', leaveMode);

mapApi.onTap((p) => {
  if (mode === 'center') {
    S.center = p;
    persist();
    leaveMode();
    refreshForm();
    refreshMapOverlays({ fit: true });
  } else if (mode === 'start') {
    S.start = p;
    persist();
    leaveMode();
    refreshForm();
    refreshMapOverlays();
  } else if (mode === 'draw') {
    addDrawPoint(p);
  } else if (mode === 'rect1') {
    rectCorner = p;
    mapApi.setCorner(p);
    mode = 'rect2';
    $('hintText').textContent = HINTS.rect2;
  } else if (mode === 'rect2') {
    S.rect = rectFromCorners(rectCorner, p);
    persist();
    leaveMode();
    refreshForm();
    refreshMapOverlays({ fit: true });
  } else if (!currentZone() && S.zoneKind === 'circle' && !variants.length) {
    // Confort : un premier appui sur la carte sans zone place le centre.
    S.center = p;
    persist();
    refreshForm();
    refreshMapOverlays({ fit: true });
  }
});

$('btnCenterMap').addEventListener('click', () => enterMode('center'));
$('btnStartMap').addEventListener('click', () => enterMode('start'));
$('btnRect').addEventListener('click', () => enterMode('rect1'));
$('btnStartClear').addEventListener('click', () => {
  S.start = null;
  persist();
  refreshForm();
  refreshMapOverlays();
});

// ---------------------------------------------------------------- Géolocalisation
function locate() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('Géolocalisation indisponible'));
    navigator.geolocation.getCurrentPosition(
      (pos) =>
        resolve({
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
        }),
      (err) =>
        reject(
          new Error(
            err.code === 1
              ? 'Autorisation de localisation refusée. Active-la dans les réglages du téléphone.'
              : 'Position introuvable. Va à l’extérieur ou réessaie.'
          )
        ),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 30000 }
    );
  });
}

/** Position GPS → centre de zone, départ imposé, rectangle autour de soi, ou simple recentrage. */
async function useLocation(as) {
  toast('Recherche de ta position…', { ms: 20000 });
  try {
    const p = await locate();
    $('toast').hidden = true;
    mapApi.setMe(p, p.accuracy);
    const here = { lat: p.lat, lon: p.lon };
    if (as === 'center') {
      S.center = here;
    } else if (as === 'start') {
      S.start = here;
    } else if (as === 'rect') {
      const d = S.radiusKm * 1000;
      S.rect = rectFromCorners(destination(destination(here, 0, d), 270, d), destination(destination(here, 180, d), 90, d));
    } else {
      mapApi.flyTo(p, 15);
      return;
    }
    persist();
    refreshForm();
    refreshMapOverlays({ fit: true });
    return here;
  } catch (e) {
    toast(e.message, { err: true, ms: 6000 });
    return null;
  }
}
$('btnCenterGps').addEventListener('click', () => useLocation('center'));
$('btnRectGps').addEventListener('click', () => useLocation('rect'));
$('btnStartGps').addEventListener('click', () => useLocation('start'));
$('btnLocate').addEventListener('click', () => useLocation('view'));

$('btnLayers').addEventListener('click', () => {
  const key = mapApi.cycleBase();
  S.layer = key;
  persist();
  $('layerName').textContent = BASE_LAYERS[key].label;
});

let viewTimer = 0;
mapApi.onMoveEnd((v) => {
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => {
    S.view = v;
    persist();
  }, 400);
});

// ------------------------------------------------------------------ Génération
function showView(name) {
  $('viewForm').hidden = name !== 'form';
  $('viewResults').hidden = name !== 'results';
  $('viewLib').hidden = name !== 'lib';
  $('sheetBody').scrollTop = 0;
}

function formError(msg) {
  const el = $('formError');
  el.textContent = msg || '';
  el.hidden = !msg;
  if (msg) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function validate() {
  if (S.distMin > S.distMax) return 'La distance minimale dépasse la distance maximale.';
  if (S.zoneKind === 'rect' && !S.rect) return 'Dessine le rectangle de la zone, ou utilise « Autour de moi ».';
  const zone = currentZone();
  if (zone) {
    if (S.start && !inZone(zone, S.start)) return 'Le départ imposé doit se trouver dans la zone.';
    const target = ((S.distMin + S.distMax) / 2) * 1000;
    if (zoneTooSmall(zone, zoneCenter(zone), target, S.types)) {
      return 'La zone est trop petite pour cette distance : agrandis-la ou réduis la distance.';
    }
  }
  return '';
}

// Avancement en direct : nombre de départs essayés, temps écoulé et, si le serveur de routage public
// est lent, un avertissement (la lenteur vient alors de lui, pas de l'appli).
const genInfo = { on: false, t0: 0, done: 0, total: 0, tried: 0, calls: 0, ms: [], timer: 0, round: 0, hopeHigh: 0, waiting: false, bgAt: 0 };

function netFetch(...a) {
  const t = performance.now();
  genInfo.calls++;
  return fetch(...a).finally(() => {
    genInfo.ms.push(performance.now() - t);
    if (genInfo.ms.length > 12) genInfo.ms.shift();
  });
}

const median = (a) => {
  if (!a.length) return 0;
  const b = a.slice().sort((x, y) => x - y);
  return b[Math.floor(b.length / 2)];
};

function genStatusText() {
  const s = Math.round((Date.now() - genInfo.t0) / 1000);
  const el = s >= 60 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s` : `${s} s`;
  const tried = genInfo.tried ? ` · ${genInfo.tried} départ${genInfo.tried > 1 ? 's' : ''} essayé${genInfo.tried > 1 ? 's' : ''}` : '';
  const m = median(genInfo.ms.slice(-6));
  const slow = genInfo.ms.length >= 3 && m > 4000 ? ` · serveur de routage lent (~${Math.round(m / 1000)} s par calcul)` : '';
  let note = '';
  if (genInfo.waiting) note = ' · en attente du réseau…';
  else if (!genInfo.done && genInfo.round) {
    note = ` · rien ne respecte encore tes critères : la recherche continue (ronde ${genInfo.round})`;
    if (genInfo.hopeHigh >= 8) note += ' · le D+ maximum est probablement trop bas pour ce secteur';
  }
  return `${genInfo.done} / ${genInfo.total} itinéraires${tried} · ${el}${slow}${note}`;
}

function renderGenStatus() {
  if (!genInfo.on) return;
  const text = genStatusText();
  setGenBar(text, Math.max(0.04, genInfo.done / Math.max(1, genInfo.total)));
  // Notification persistante : mise à jour toutes les 15 s au plus.
  if (Date.now() - genInfo.bgAt > 15000) {
    genInfo.bgAt = Date.now();
    bg.update(text);
  }
}

function startGenStatus(total) {
  Object.assign(genInfo, { on: true, t0: Date.now(), done: 0, total, tried: 0, calls: 0, ms: [], round: 0, hopeHigh: 0, waiting: false, bgAt: Date.now() });
  bg.start('Recherche d’itinéraires en cours…');
  clearInterval(genInfo.timer);
  genInfo.timer = setInterval(renderGenStatus, 1000);
}

function stopGenStatus() {
  genInfo.on = false;
  clearInterval(genInfo.timer);
  bg.stop();
}

function setGenBar(text, ratio) {
  $('genBar').hidden = text == null;
  if (text != null) {
    $('genText').textContent = text;
    $('barFill').style.width = `${Math.max(4, Math.round(ratio * 100))}%`;
  }
}

async function generate({ append = false } = {}) {
  formError('');
  if (abortCtl) abortCtl.abort();

  // Pas de zone circulaire encore : on prend la position GPS automatiquement.
  if (S.zoneKind === 'circle' && !S.center) {
    showView('form');
    const here = await useLocation('center');
    if (!here) {
      formError('Place la zone sur la carte (« Sur la carte ») ou autorise la localisation.');
      return;
    }
  }
  const err = validate();
  if (err) {
    showView('form');
    formError(err);
    return;
  }

  const zone = currentZone();
  const ctl = (abortCtl = new AbortController());
  const target = ((S.distMin + S.distMax) / 2) * 1000;
  const base = append ? variants.filter((x) => x.type !== 'custom') : [];
  const want = append ? Math.max(4, Math.round(S.count / 2)) : S.count;
  let client = null;
  let customId = null;
  let popts = null;

  // Vue résultats tout de suite : les variantes s'affichent au fur et à mesure.
  streaming = true;
  if (!append) {
    mapApi.clearRoutes();
    clearProfileCursor();
    variants = variants.filter((x) => x.type === 'custom'); // mes tracés personnels restent
    selectedId = null;
    $('routeList').innerHTML = '';
    resetFilters();
  }
  showView('results');
  setSheet('half');
  setGenBar(append ? 'Recherche d’autres itinéraires…' : 'Recherche des points de départ…', 0.04);

  try {
    // Les départs (Overpass) se cherchent pendant qu'on prépare le sol et le profil : deux attentes en parallèle.
    const startsP = S.start ? null : findStartCandidates(zone, { signal: ctl.signal });
    if (startsP) startsP.catch(() => {});
    // 0. Sol (météo des 7 derniers jours) et profil de routage « rando calme »
    setGenBar('Analyse du sol et préparation du profil…', 0.03);
    const surf = await resolveSurface(zone, ctl.signal);
    showMud(surf);
    popts = profileOpts(surf);
    try {
      customId = await ensureProfile(popts, ctl.signal);
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      toast('Profil « rando calme » indisponible : profil standard utilisé.', { ms: 5000 });
    }
    const std = S.profile && DEFAULT_PROFILES.includes(S.profile)
      ? [S.profile, ...DEFAULT_PROFILES.filter((p) => p !== S.profile)]
      : DEFAULT_PROFILES;
    client = createBRouterClient({
      baseUrl: S.brouterUrl || DEFAULT_BROUTER_URL,
      profiles: customId ? [customId, ...std] : std,
      signal: ctl.signal,
      fetchImpl: netFetch,
    });
    setGenBar('Recherche des points de départ…', 0.05);

    // 1. Points de départ
    let starts;
    let poolStarts = [];
    let source = 'imposé';
    if (S.start) {
      starts = [{ ...S.start, label: 'Départ imposé' }];
    } else {
      const found = await startsP;
      source = found.source;
      poolStarts = found.candidates;
      starts = pickSpread(found.candidates, Math.max(want, 8));
      if (source === 'grille') {
        toast('Départs choisis au hasard dans la zone (parkings indisponibles) — vérifie l’accès sur la carte.', { ms: 6000 });
      }
    }

    // 2. Itinéraires
    const run = (list) =>
      generateRoutes(client, {
        types: S.types,
        starts: list,
        zone,
        distMin: S.distMin,
        distMax: S.distMax,
        ascMin: S.ascMin,
        ascMax: S.ascMax,
        minCalm: S.quiet / 100,
        level: S.level,
        count: want,
        existing: base.map((x) => x.coords),
        idStart: append ? Math.max(0, ...base.map((x) => x.id)) + 1 : 1,
        signal: ctl.signal,
        persist: {
          haveBase: append,
          // Chaque ronde repart de départs neufs : le reste des parkings trouvés, puis des points tirés dans la zone.
          nextStarts: S.start
            ? null
            : (round, dead) => {
                const key = (p) => `${p.lat.toFixed(4)},${p.lon.toFixed(4)}`;
                const pool = poolStarts.filter((p) => !dead.has(key(p)));
                const fresh = gridCandidates(zone, 24).filter((p) => !dead.has(key(p)));
                return pickSpread([...pool, ...fresh], 10);
              },
        },
        onProgress: ({ done, total, tried, round, hopeHigh, waiting }) => {
          Object.assign(genInfo, { done, total, tried: tried || genInfo.tried, round: round || genInfo.round, hopeHigh: hopeHigh ?? genInfo.hopeHigh, waiting: Boolean(waiting) });
          renderGenStatus();
        },
        onRoute: (v) => {
          variants.push(v);
          if (document.hidden && variants.filter((x) => x.type !== 'custom').length === 1 && !append) {
            bg.notify('Rando Calme', 'Premier itinéraire trouvé — la recherche continue.');
          }
          renderList();
          if (!append && variants.filter((x) => x.type !== 'custom').length === 1) select(v.id, { fit: true });
          else mapApi.setRoutes(shown(), selectedId, (id) => select(id));
        },
      });
    startGenStatus(want);
    let { routes, errors, stats } = await run(starts);
    // Les parkings trouvés ne mènent à rien (impasses, hors réseau) : on retente avec des points répartis dans la zone.
    if (!routes.length && !S.start && source !== 'grille' && !ctl.signal.aborted && !stats.timedOut) {
      setGenBar('Autres points de départ…', 0.05);
      toast('Aucun parcours depuis les parkings : essai avec d’autres points de la zone.', { ms: 4000 });
      ({ routes, errors, stats } = await run(pickSpread(gridCandidates(zone, 24), 8)));
    }
    if (customId && client.profile !== customId) {
      dropProfile(popts); // le serveur a oublié le profil : il sera renvoyé à la prochaine recherche
      toast('Profil « rando calme » perdu côté serveur : profil standard utilisé.', { ms: 5000 });
    }
    if (DEFAULT_PROFILES.includes(client.profile)) S.profile = client.profile;
    persist();
    if (!routes.length) {
      showView('form');
      formError(explainEmpty(stats, errors));
      return;
    }
    finishResults(target, errors, want);
    if (document.hidden) bg.notify('Rando Calme', `Recherche terminée : ${variants.filter((x) => x.type !== 'custom').length} itinéraire(s) trouvé(s).`);
  } catch (e) {
    if (e && e.name === 'AbortError') {
      // Arrêt demandé : on garde ce qui a déjà été trouvé.
      if (variants.length) finishResults(target, [], want);
      else showView('form');
      return;
    }
    if (variants.length) {
      finishResults(target, [e], want);
    } else {
      showView('form');
      formError(explainError(e));
    }
  } finally {
    // Une recherche relancée entre-temps a pris la main : on ne coupe ni son suivi ni son service.
    if (abortCtl === ctl) {
      abortCtl = null;
      stopGenStatus();
      streaming = false;
    }
  }
}

function finishResults(target, errors, want = S.count) {
  streaming = false;
  setGenBar(null);
  renderList(); // le tri (pertinence : les mieux calés sur la distance visée d'abord) s'applique ici
  mapApi.fitRoutes(shown());
  const got = variants.filter((x) => x.type !== 'custom').length;
  if (errors.length && got < want) {
    toast(`${got} itinéraire${got > 1 ? 's' : ''} trouvé${got > 1 ? 's' : ''} sur ${want} visés.`, { ms: 5000 });
  }
  if (flt.dry || flt.sort === 'wx') loadAllWeather();
}

$('btnGenerate').addEventListener('click', () => generate());
$('btnRegen').addEventListener('click', () => generate());
$('btnMore').addEventListener('click', () => generate({ append: true }));
$('btnStop').addEventListener('click', () => abortCtl && abortCtl.abort());
$('btnBack').addEventListener('click', () => {
  if (abortCtl) abortCtl.abort();
  // On retire les anciens tracés de la carte pour ne pas les confondre avec une nouvelle zone.
  mapApi.clearRoutes();
  clearProfileCursor();
  variants = variants.filter((x) => x.type === 'custom');
  selectedId = null;
  streaming = false;
  $('mudBanner').hidden = true;
  showView('form');
});

// ------------------------------------------------------------------- Résultats
// Chaque itinéraire est une carte qui se déploie au toucher (détails, profil, export).
const colorOf = (v) => ROUTE_COLORS[(v.id - 1) % ROUTE_COLORS.length];

function esc(s) {
  return String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);
}

function wxBadgeHtml(v) {
  const b = wxBadge(v);
  return b ? `<i class="wxb ${b.level}">${b.label}</i>` : '';
}

const poiLine = (q) =>
  `<li><i style="background:${POI_KINDS[q.kind].color}"></i>${esc(q.name || POI_KINDS[q.kind].short)}<span>km ${String(Math.round(q.km * 10) / 10).replace('.', ',')} · ${q.dist} m</span></li>`;

function poiHtml(v) {
  let inner;
  if (v.poiState === 'loading') inner = '<p>Recherche des sources, abris et cabanes…</p>';
  else if (v.poiState === 'error') inner = '<p>Points d’intérêt indisponibles : serveur OpenStreetMap injoignable pour le moment.</p>';
  else if (!v.pois || !v.pois.length) inner = '<p>Aucune source, abri ni cabane recensé à moins de 150 m du tracé (selon OpenStreetMap).</p>';
  else {
    const shown12 = v.pois.slice(0, 12);
    inner = `<ul>${shown12.map(poiLine).join('')}</ul>${v.pois.length > 12 ? `<p>+ ${v.pois.length - 12} autres, ajoutés au fichier GPX.</p>` : '<p>Ajoutés au fichier GPX comme points nommés.</p>'}`;
  }
  return `<div class="pois"><p class="profile-title">Points utiles sur le parcours</p>${inner}</div>`;
}

function cardHtml(v, expanded) {
  const meta = `
    <i>${icon('i-up')}${v.ascent} m</i>
    <i>${icon('i-clock')}${formatDuration(v.duration)}</i>
    ${wxBadgeHtml(v)}
    `;
  let body = '';
  if (expanded) {
    const lat = v.start.lat.toFixed(6);
    const lon = v.start.lon.toFixed(6);
    const mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=driving`;
    const wazeUrl = `https://waze.com/ul?ll=${lat},${lon}&navigate=yes`;
    const quality =
      v.type === 'loop' && typeof v.overlap === 'number'
        ? `<br>Vraie boucle : ${Math.round(v.overlap * 100)} % de chemin repris`
        : v.type === 'out-back'
          ? '<br>Aller-retour par le même chemin'
          : '';
    body = `
      <div class="rc-body">
        <div class="stats">
          <div class="stat"><b>${formatKm(v.distance)}</b><span>Distance</span></div>
          <div class="stat"><b>+${v.ascent}</b><span>D+ (m)</span></div>
          <div class="stat"><b>−${v.descent}</b><span>D− (m)</span></div>
          <div class="stat"><b>${formatDuration(v.duration)}</b><span>Durée</span></div>
        </div>
        <p class="start-line">${icon('i-pin')}<span>Départ : <b>${esc(v.startLabel || fmtCoord(v.start))}</b>${quality}</span></p>
        <div class="goto">
          <span>Se rendre au départ</span>
          <a class="btn" href="${wazeUrl}" target="_blank" rel="noopener">${icon('i-nav')}Waze</a>
          <a class="btn" href="${mapsUrl}" target="_blank" rel="noopener">${icon('i-nav')}Maps</a>
        </div>
        ${qualHtml(v)}
        ${poiHtml(v)}
        <div class="modes" role="group" aria-label="Couleur du tracé">${modesHtml(v)}</div>
        <p class="small" data-legend></p>
        <div class="wx" data-wx></div>
        <p class="profile-title">Profil altimétrique · ${v.eleSource || 'altitudes BRouter'}</p>
        <canvas class="profile"></canvas>
        ${slopeLine(v)}
        <canvas class="wxchart" hidden></canvas>
        <div class="rc-actions">
          <button class="btn primary wide" type="button" data-act="nav">${icon('i-nav')}Naviguer sur cette trace</button>
          <button class="btn${v.saved ? ' saved' : ''}" type="button" data-act="save">${icon(v.saved ? 'i-check' : 'i-bookmark')}${v.saved ? 'Enregistrée' : 'Enregistrer'}</button>
          ${v.type === 'custom' && v.draw ? `<button class="btn" type="button" data-act="edit">${icon('i-draw')}Modifier</button>` : ''}
          <button class="btn" type="button" data-act="dl">${icon('i-download')}GPX</button>
          <button class="btn" type="button" data-act="share">${icon('i-share')}Partager</button>
        </div>
      </div>`;
  }
  return `
    <button class="rc-head" type="button" aria-label="${esc(nameOf(v))} ${formatKm(v.distance)}">
      <span class="rc-ico">${icon(TYPE_ICON[v.type])}</span>
      <span class="rc-main">
        <span class="rc-title">${esc(nameOf(v))} <span>${formatKm(v.distance)}</span></span>
        <span class="rc-meta">${meta}</span>
      </span>
      <span class="rc-chev">${icon('i-chevron')}</span>
    </button>${body}`;
}

/** Itinéraires affichés : filtrés puis triés (pendant la recherche, ordre d'arrivée). */
function shown() {
  const list = filterVariants(variants, flt);
  return streaming ? list : sortVariants(list, flt.sort, ((S.distMin + S.distMax) / 2) * 1000);
}

function renderList() {
  clearProfileCursor();
  const list = shown();
  const title = $('listTitle');
  title.hidden = variants.length === 0;
  title.textContent =
    list.length === variants.length
      ? `${variants.length} itinéraire${variants.length > 1 ? 's' : ''} · touche-en un pour le déplier`
      : `${list.length} sur ${variants.length} itinéraires · filtres actifs`;
  renderFilterBox(list.length);
  const ul = $('routeList');
  ul.innerHTML = '';
  if (variants.length && !list.length) {
    ul.innerHTML = '<li class="empty">Aucun itinéraire ne correspond aux filtres. Assouplis-les ou réinitialise-les.</li>';
  }
  list.forEach((v) => {
    const expanded = v.id === selectedId;
    const li = document.createElement('li');
    li.className = 'rc';
    li.dataset.id = v.id;
    li.style.setProperty('--rc', colorOf(v));
    li.setAttribute('aria-expanded', String(expanded));
    li.innerHTML = cardHtml(v, expanded);
    li.querySelector('.rc-head').addEventListener('click', () => toggle(v.id));
    if (expanded) {
      li.querySelector('.modes').addEventListener('click', (e) => {
        const b = e.target.closest('button[data-mode]');
        if (b && !b.disabled) setColorMode(b.dataset.mode);
      });
      const ed = li.querySelector('[data-act="edit"]');
      if (ed) ed.addEventListener('click', () => startDraw(v));
      li.querySelector('[data-act="nav"]').addEventListener('click', () => startNav(v));
      li.querySelector('[data-act="save"]').addEventListener('click', () => saveVariant(v));
      li.querySelector('[data-act="dl"]').addEventListener('click', () => downloadGpx(v));
      li.querySelector('[data-act="share"]').addEventListener('click', () => shareGpx(v));
    }
    ul.appendChild(li);
  });
  const sel = list.find((v) => v.id === selectedId);
  if (sel) {
    const canvas = ul.querySelector('li[aria-expanded="true"] canvas');
    requestAnimationFrame(() => {
      clearProfileCursor = drawProfile(canvas, sel.coords, {
        color: colorOf(sel),
        onHover: (i) => mapApi.setHover(i == null ? null : sel.coords[i]),
      });
      afterRender(sel);
    });
  }
}

/** Touche sur une carte : la déplie (et cadre la carte dessus) ; une 2e touche la replie. */
function toggle(id) {
  if (id === selectedId) {
    selectedId = null;
    mapApi.setRoutes(shown(), null, (pid) => select(pid, { scroll: true }));
    mapApi.setSelectedEnds(null);
    mapApi.setPois(null);
    mapApi.setHover(null);
    mapApi.setTrackColors(null);
    mapApi.setHiker(null);
    renderList();
    mapApi.fitRoutes(shown());
  } else {
    select(id, { fitOne: true, scroll: true });
  }
}

function select(id, { fit = false, fitOne = false, scroll = false } = {}) {
  const v = variants.find((x) => x.id === id);
  if (!v) return;
  selectedId = id;
  mapApi.setHiker(null);
  mapApi.setRoutes(shown(), id, (pid) => select(pid, { scroll: true }));
  mapApi.setSelectedEnds(v);
  mapApi.setPois(v.pois || null);
  if (fit) mapApi.fitRoutes(shown());
  if (fitOne) mapApi.fitRoutes([v]);
  renderList();
  enrich(v);
  if (scroll) {
    const li = $('routeList').querySelector(`li[data-id="${id}"]`);
    // Après la mise en page : on amène la carte dépliée en haut de la feuille.
    requestAnimationFrame(() => li && li.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  }
}

// ------------------------------------------------------------------------ GPX
function makeGpx(v) {
  const today = new Date();
  const dateFr = today.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
  const name = v.title || `${TYPE_NAMES[v.type]} ${Math.round(v.distance / 1000)} km – ${dateFr}`;
  const first = v.coords[0];
  const last = v.coords[v.coords.length - 1];
  const startName = v.startLabel ? `Départ – ${v.startLabel}` : 'Départ';
  const waypoints = [];
  if (v.type === 'ab') {
    waypoints.push({ ...first, name: startName, sym: 'Flag, Green' });
    waypoints.push({ ...last, name: 'Arrivée', sym: 'Flag, Red' });
  } else if (v.type === 'custom') {
    waypoints.push({ ...first, name: v.closed ? 'Départ / arrivée' : 'Départ', sym: 'Flag, Green' });
    if (!v.closed) waypoints.push({ ...last, name: 'Arrivée', sym: 'Flag, Red' });
  } else if (v.type === 'out-back') {
    waypoints.push({ ...first, name: startName + ' (aller-retour)', sym: 'Flag, Green' });
    const turn = v.waypoints[0];
    if (turn) waypoints.push({ ...turn, name: 'Demi-tour', sym: 'Flag, Blue' });
  } else {
    waypoints.push({ ...first, name: startName + ' / arrivée', sym: 'Flag, Green' });
  }
  for (const w of v.extraWpts || []) waypoints.push({ ...w, sym: 'Flag, Blue' });
  for (const q of v.pois || []) {
    waypoints.push({
      lat: q.lat,
      lon: q.lon,
      name: q.name ? `${POI_KINDS[q.kind].short} – ${q.name}` : POI_KINDS[q.kind].short,
      sym: q.kind === 'water' ? 'Drinking Water' : 'Building',
    });
  }
  const desc =
    `${formatKm(v.distance)}, D+ ${v.ascent} m, D- ${v.descent} m, ` +
    `durée estimée ${formatDuration(v.duration)} (${LEVELS[S.level].label.toLowerCase()}). ` +
    (v.kind === 'imported' ? 'Trace importée dans Rando Calme.' : v.type === 'custom' ? 'Tracé personnel créé avec Rando Calme — données © OpenStreetMap.' : 'Généré par Rando Calme — données © OpenStreetMap.');
  const xml = buildGpx({ name, desc, coords: v.coords, waypoints, time: today });
  const stamp = today.toISOString().slice(0, 10);
  return {
    xml,
    name,
    filename: gpxFileName(v.title ? `${v.title} ${stamp}` : `${TYPE_NAMES[v.type]} ${Math.round(v.distance / 1000)} km ${stamp} n${v.id}`),
  };
}

function downloadGpx(v) {
  const { xml, filename } = makeGpx(v);
  if (nativeBridge) {
    nativeBridge.saveGpx(filename, xml); // affiche son propre message
    return;
  }
  const url = URL.createObjectURL(new Blob([xml], { type: 'application/gpx+xml' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  toast(`Fichier ${filename} enregistré dans les téléchargements.`);
}

async function shareGpx(v) {
  const { xml, name, filename } = makeGpx(v);
  if (nativeBridge) {
    nativeBridge.shareGpx(filename, xml, name);
    return;
  }
  // Chrome Android n'accepte que certains types MIME : on essaie GPX puis texte brut.
  for (const type of ['application/gpx+xml', 'text/plain']) {
    const file = new File([xml], filename, { type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }
  }
  downloadGpx(v);
  toast('Partage direct indisponible : le fichier a été téléchargé.');
}

// ------------------------------------------------- Sol, profil « rando calme »
let mudState = null; // dernier indice de boue calculé

async function loadMud(center, signal) {
  const key = `rando-calme:mud2:${center.lat.toFixed(1)},${center.lon.toFixed(1)}`;
  let cached = null;
  try {
    cached = JSON.parse(localStorage.getItem(key) || 'null');
  } catch { /* cache illisible */ }
  if (cached && Date.now() - cached.t < 3600000) return { ...cached.m, at: cached.t };
  try {
    const res = await fetch(mudUrl(center.lat, center.lon), { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const m = mudIndex(parseMudResponse(await res.json()));
    try {
      localStorage.setItem(key, JSON.stringify({ t: Date.now(), m }));
    } catch { /* quota */ }
    return { ...m, at: Date.now() };
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    return cached ? { ...cached.m, at: cached.t, old: true } : null;
  }
}

/** Revêtement voulu : { hard: 0–100 | null, wet, mud } selon le mode (Auto = d'après la météo passée). */
/** Options du profil de routage « rando calme » (mêmes réglages pour la recherche et le tracé perso). */
function profileOpts(surf) {
  return {
    quiet: S.quiet,
    hard: surf.hard,
    wet: surf.wet,
    level: S.level,
    noAsphalt: !!S.noAsphalt && S.surface !== 'hard',
    forest: !!S.forest,
  };
}

async function resolveSurface(zone, signal) {
  const mud = await loadMud(zoneCenter(zone), signal);
  mudState = mud;
  const wet = !!(mud && mud.wet);
  if (S.surface === 'hard') return { hard: 100, wet, mud };
  if (S.surface === 'soil') return { hard: 0, wet, mud };
  if (S.surface === 'mixed') return { hard: S.mixHard, wet, mud };
  if (!mud) return { hard: null, wet: false, mud: null, note: 'Météo du sol indisponible : revêtement non favorisé.' };
  return { hard: mud.hardShare, wet, mud };
}

const SURF_NAMES = { auto: 'Auto', hard: 'Goudron', soil: 'Terre', mixed: `Mixte ${S.mixHard} % de goudron` };
function showMud(surf) {
  const el = $('mudBanner');
  const m = surf.mud;
  if (!m) {
    el.hidden = !surf.note;
    el.className = 'mud';
    el.textContent = surf.note || '';
    return;
  }
  el.hidden = false;
  el.className = 'mud' + (m.wet ? ' wet' : '');
  const forced = S.surface === 'auto' ? '' : ` · mode forcé : ${S.surface === 'mixed' ? `Mixte ${S.mixHard} % de goudron` : SURF_NAMES[S.surface]}`;
  el.innerHTML = `<b>Indice de boue ${m.index}/100</b> — ${esc(m.reason)}${forced}${m.old ? ' <i>(ancienne mesure, hors ligne)</i>' : ''}`;
}

const profStore = () => {
  try {
    return JSON.parse(localStorage.getItem('rando-calme:profs') || '{}');
  } catch {
    return {};
  }
};
const profKey = (o) => `${S.brouterUrl || DEFAULT_BROUTER_URL}|${profileKey(o)}`;
/** Envoie (une fois par réglage) le profil « rando calme » au serveur BRouter ; renvoie son identifiant. */
const profInflight = new Map(); // envois de profil en cours (clé → promesse) : jamais deux fois le même

async function ensureProfile(opts, signal) {
  const key = profKey(opts);
  const hit = profStore()[key];
  if (hit && Date.now() - hit.t < 6 * 3600000) return hit.id;
  let p = profInflight.get(key);
  if (!p) {
    p = uploadProfile(opts, key).finally(() => profInflight.delete(key));
    profInflight.set(key, p);
  }
  if (!signal) return p;
  // L'utilisateur peut arrêter la recherche sans interrompre un envoi partagé avec la préparation en tâche de fond.
  return Promise.race([
    p,
    new Promise((_, reject) => {
      const abort = () => reject(Object.assign(new Error('abort'), { name: 'AbortError' }));
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }),
  ]);
}

async function uploadProfile(opts, key) {
  const base = S.brouterUrl || DEFAULT_BROUTER_URL;
  // Serveur public parfois très lent : au-delà de 25 s on renonce au profil personnalisé.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 25000);
  let res;
  try {
    res = await fetch(`${base}/profile`, {
      method: 'POST',
      body: buildProfileText(normalizeOptions(opts)),
      headers: { 'Content-Type': 'text/plain' },
      signal: ctl.signal,
    });
  } catch {
    throw new Error('profil : serveur trop lent ou injoignable');
  } finally {
    clearTimeout(timer);
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.profileid) throw new Error(j.error || `profil refusé (${res.status})`);
  const fresh = profStore();
  fresh[key] = { id: j.profileid, t: Date.now() };
  try {
    localStorage.setItem('rando-calme:profs', JSON.stringify(fresh));
  } catch { /* quota */ }
  return j.profileid;
}
function dropProfile(opts) {
  const store = profStore();
  delete store[profKey(opts)];
  try {
    localStorage.setItem('rando-calme:profs', JSON.stringify(store));
  } catch { /* quota */ }
}

// ------------------------------------------------- Fiche : revêtement, calme, pente
const pct = (x) => `${Math.round(x * 100)} %`;
const SURF_COLORS = { hard: '#64748b', stable: '#c9a14a', soil: '#8b5e34', other: '#cbd5e1' };

function qualHtml(v) {
  const a = v.analysis;
  if (!a) return '';
  const s = a.surf;
  const mudAlert =
    mudState && mudState.index >= 60 && s.soil + s.stable * 0.5 >= 0.1
      ? `<p class="note">${icon('i-warn')}<span>Sol détrempé (indice ${mudState.index}/100) et ${pct(s.soil + s.stable)} du tracé en chemin de terre ou de gravier : passages glissants, prévois des chaussures adaptées.</span></p>`
      : '';
  return `
    <div class="qual">
      <div class="row2">
        <div class="pill"><b style="color:${calmColor(a.calm)}">${a.calm}</b><span>Calme / 100</span></div>
        <div class="pill"><b>${pct(a.calmShare)}</b><span>Chemins calmes</span></div>
        <div class="pill"><b>${pct(a.pathShare)}</b><span>Sentier</span></div>
        <div class="pill"><b>${pct(a.bitumeShare)}</b><span>Bitume</span></div>
      </div>
      <div class="surfbar" role="img" aria-label="Répartition du revêtement">
        ${['hard', 'stable', 'soil', 'other'].map((k) => `<i class="c-${k}" style="width:${(s[k] * 100).toFixed(1)}%"></i>`).join('')}
      </div>
      <div class="legend">
        <span class="c-hard">Dur ${pct(s.hard)}</span><span class="c-stable">Stabilisé ${pct(s.stable)}</span>
        <span class="c-soil">Terre ${pct(s.soil)}</span>${s.other >= 0.005 ? `<span class="c-other">Autre ${pct(s.other)}</span>` : ''}
      </div>
      ${a.estimated >= 0.05 ? `<p class="small">Revêtement estimé d’après le type de voie sur ${pct(a.estimated)} du tracé (tag « surface » absent dans OpenStreetMap).</p>` : ''}
      ${mudAlert}
    </div>`;
}

function slopeLine(v) {
  if (!v.slope) v.slope = slopeStats(v.coords);
  const k = v.slope;
  if (!k.maxSlope) return '';
  return `<p class="small">Pente max ${k.maxSlope} %${k.steepKm >= 0.05 ? ` · ${String(Math.round(k.steepKm * 10) / 10).replace('.', ',')} km de tronçons raides (≥ 15 %, en orange / rouge sur le profil)` : ''}</p>`;
}

const MODES = [
  ['route', 'Parcours'], ['calm', 'Calme'], ['surface', 'Revêtement'],
  ['rain', 'Pluie'], ['wind', 'Vent'], ['temp', 'Température'], ['risk', 'Risque'],
];
let colorMode = 'route';
function modesHtml(v) {
  return MODES.map(([k, label]) => {
    const needsWx = ['rain', 'wind', 'temp', 'risk'].includes(k);
    const off = (needsWx && !(v.wx && v.wx.ws)) || ((k === 'calm' || k === 'surface') && !v.analysis);
    return `<button type="button" data-mode="${k}" aria-pressed="${colorMode === k}"${off ? ' disabled' : ''}>${label}</button>`;
  }).join('');
}
function setColorMode(m) {
  colorMode = m;
  document.querySelectorAll('.modes button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === m)));
  const v = variants.find((x) => x.id === selectedId);
  if (v) applyColorMode(v);
}
const LEGENDS = {
  calm: 'Vert = très calme · rouge = fréquenté (routes passantes, GR très fréquentés).',
  surface: 'Gris = dur · jaune = stabilisé · brun = terre.',
  rain: 'Pluie prévue à l’heure de passage : vert = sec, rouge = 5 mm/h ou plus.',
  wind: 'Rafales à l’heure de passage : vert = calme, rouge = 90 km/h ou plus.',
  temp: 'Température ressentie à l’heure de passage : bleu = froid, rouge = chaud.',
  risk: 'Risque global (pluie, vent, orage, froid, chaleur) : vert = faible, rouge = élevé.',
};
function colorSegments(v, mode) {
  const cum = cumulativeDistances(v.coords);
  let colorAt = null;
  if (mode === 'calm' && v.analysis) colorAt = (i) => calmColor(v.analysis.calmByPoint[i]);
  else if (mode === 'surface' && v.analysis) colorAt = (i) => SURF_COLORS[v.analysis.clsByPoint[i]];
  else if (METRICS[mode] && v.wx && v.wx.ws) {
    const ws = v.wx.ws;
    colorAt = (i) => metricColor(mode, ws[Math.min(ws.length - 1, Math.round(cum[i] / 500))]);
  }
  if (!colorAt) return null;
  const segs = [];
  let cur = null;
  for (let i = 1; i < v.coords.length; i++) {
    const color = colorAt(i);
    if (!cur || cur.color !== color) {
      cur = { color, pts: [[v.coords[i - 1].lat, v.coords[i - 1].lon]] };
      segs.push(cur);
    }
    cur.pts.push([v.coords[i].lat, v.coords[i].lon]);
  }
  return segs;
}
function applyColorMode(v) {
  const segs = colorMode === 'route' ? null : colorSegments(v, colorMode);
  mapApi.setTrackColors(segs);
  const lg = document.querySelector('li[aria-expanded="true"] [data-legend]');
  if (lg) lg.textContent = segs ? LEGENDS[colorMode] || '' : '';
}

// ------------------------------------------------- Altitudes IGN et météo (au dépliage d'une fiche)
function afterRender(v) {
  if (v.id !== selectedId) return;
  applyColorMode(v);
  renderWxBox(v);
}

function enrich(v) {
  if (!v._ignTried) {
    v._ignTried = true;
    refineWithIgn(v.coords)
      .then((r) => {
        v.coords = r.coords;
        v.ascent = r.ascent;
        v.descent = r.descent;
        v.duration = estimateDuration(v.distance, v.ascent, S.level);
        v.eleSource = r.source === 'IGN' ? 'IGN (RGE Alti)' : 'IGN + MNT';
        v.slope = slopeStats(v.coords);
        // Les altitudes IGN, plus précises, peuvent sortir le D+ de la fourchette demandée : le parcours est alors retiré.
        if (v.type !== 'custom' && (v.ascent < S.ascMin || v.ascent > S.ascMax)) {
          dropVariant(v, `D+ IGN de ${v.ascent} m, hors de ta fourchette (${S.ascMin}–${S.ascMax} m)`);
          return;
        }
        if (v.id === selectedId) {
          renderList();
          if (v.wx && v.wx.data) applyWeather(v);
        }
      })
      .catch(() => {
        v.eleSource = 'altitudes BRouter (MNT)';
        if (v.id === selectedId) renderList();
      });
  }
  loadWeather(v);
  loadPois(v);
}

/** Retire un itinéraire devenu hors critères (après coup) de la liste et de la carte. */
function dropVariant(v, why) {
  variants = variants.filter((x) => x.id !== v.id);
  if (selectedId === v.id) {
    selectedId = null;
    mapApi.setSelectedEnds(null);
    mapApi.setPois(null);
    mapApi.setHover(null);
    mapApi.setTrackColors(null);
    mapApi.setHiker(null);
  }
  mapApi.setRoutes(shown(), selectedId, (pid) => select(pid, { scroll: true }));
  renderList();
  toast(`Itinéraire retiré : ${why}.`, { ms: 6000 });
}

function loadPois(v) {
  if (v._poiTried) return;
  v._poiTried = true;
  v.poiState = 'loading';
  fetchPois(v.coords)
    .then((p) => {
      v.pois = p;
      v.poiState = 'ok';
    })
    .catch(() => {
      v.poiState = 'error';
    })
    .finally(() => {
      if (v.id === selectedId) {
        mapApi.setPois(v.pois || null);
        renderList();
      }
    });
}

const dayStartMs = (dayOffset, offsetSec) => {
  const n = new Date(Date.now() + offsetSec * 1000);
  return Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + dayOffset) - offsetSec * 1000;
};

async function loadWeather(v, { force = false } = {}) {
  if (v.wxLoading) return;
  if (!v.wxPoints) {
    v.wxPoints = sampleRoute(v.coords, S.level, 500);
    v.wxClusters = clusterPoints(v.wxPoints, 10);
  }
  const fresh = v.wx && v.wx.data && Date.now() - v.wx.fetchedAt < FRESH_MS && v.wx.dayOffset === S.dayOffset;
  if (fresh && !force) {
    if (!v.wx.ws) applyWeather(v);
    return renderWxBox(v);
  }
  v.wxLoading = true;
  v.wxError = null;
  renderWxBox(v);
  try {
    if (S.dayOffset > 6) throw Object.assign(new Error('trop loin'), { name: 'WeatherError', code: 'empty' });
    const res = await getForecast(v.wxClusters, { days: S.dayOffset + 2, force });
    const keep = v.wx && v.wx.dayOffset === S.dayOffset ? v.wx.startMs : undefined;
    v.wx = { data: res.data, fetchedAt: res.fetchedAt, offline: res.offline, dayOffset: S.dayOffset, startMs: keep };
    applyWeather(v);
  } catch (e) {
    v.wxError = explainWeatherError(e);
  }
  v.wxLoading = false;
  if (v.id === selectedId) {
    // Les boutons de couleur météo deviennent disponibles : on réaffiche la fiche.
    renderList();
  }
}

/** Calcule la météo à l'heure de passage ; ne refait aucune requête. */
function applyWeather(v) {
  const wx = v.wx;
  const pts = v.wxPoints;
  const off = wx.data[0].offset;
  const dayMs = dayStartMs(wx.dayOffset, off);
  const sun = { sunrise: wx.data[0].sunrise[wx.dayOffset] ?? null, sunset: wx.data[0].sunset[wx.dayOffset] ?? null };
  const [h, m] = (S.startTime || '09:00').split(':').map(Number);
  const durS = pts[pts.length - 1].t;
  wx.best = bestStarts(pts, wx.data, v.wxClusters, {
    fromMs: sun.sunrise ?? dayMs + 6 * 3600000,
    toMs: (sun.sunset ?? dayMs + 20 * 3600000) - durS * 1000,
    durationS: durS,
    sunsetMs: sun.sunset,
  });
  if (wx.startMs === undefined) {
    wx.startMs = S.bestHour && wx.best.length ? wx.best[0].startMs : dayMs + (h * 60 + m) * 60000;
    wx.auto = !!(S.bestHour && wx.best.length);
  }
  wx.ws = computeWeather(pts, wx.data, v.wxClusters, wx.startMs);
  wx.off = off;
  wx.sun = sun;
  wx.summary = summarize(wx.ws, off);
  wx.alerts = buildAlerts(wx.ws, { sun, offsetSec: off, ageMs: Date.now() - wx.fetchedAt, dayOffset: wx.dayOffset, offline: wx.offline });
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
const fmt1 = (x) => String(Math.round(x * 10) / 10).replace('.', ',');

function nowText(v, t) {
  const wx = v.wx;
  const pts = v.wxPoints;
  let i = pts.findIndex((p) => p.t >= t);
  if (i < 0) i = pts.length - 1;
  const a = pts[Math.max(0, i - 1)];
  const b = pts[i];
  const f = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
  const pos = { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
  const w = wx.ws[f < 0.5 ? a.i : b.i];
  const dir = w.dir != null ? ` ${COMPASS[Math.round(w.dir / 45) % 8]}` : '';
  const txt =
    `<b>${fmtClock(wx.startMs + t * 1000, wx.off)}</b> · km ${fmt1(a.km + (b.km - a.km) * f)} · ${Math.round(w.temp)} °C (ressenti ${Math.round(w.feels ?? w.temp)})` +
    ` · pluie ${fmt1(w.rain ?? 0)} mm/h · vent ${Math.round(w.wind ?? 0)} km/h${dir}, rafales ${Math.round(w.gust ?? 0)}` +
    ` · nuages ${Math.round(w.cloud ?? 0)} %${w.vis != null && w.vis < 5000 ? ` · visibilité ${fmt1(w.vis / 1000)} km` : ''}`;
  return { pos, txt };
}

function renderWxBox(v) {
  const li = $('routeList').querySelector(`li[data-id="${v.id}"]`);
  const box = li && li.querySelector('[data-wx]');
  if (!box) return;
  const chart = li.querySelector('.wxchart');
  chart.hidden = true;
  if (v.wxLoading) {
    box.innerHTML = '<p class="small">Chargement de la météo…</p>';
    return;
  }
  if (v.wxError || !(v.wx && v.wx.ws)) {
    box.innerHTML = `<p class="note">${icon('i-warn')}<span>${esc(v.wxError || 'Météo indisponible.')}</span></p><button class="btn" type="button" data-wxretry>${icon('i-refresh')}Réessayer</button>`;
    box.querySelector('[data-wxretry]').addEventListener('click', () => loadWeather(v, { force: true }));
    return;
  }
  const wx = v.wx;
  const dry = /^Temps sec/.test(wx.summary);
  const sun = wx.sun && wx.sun.sunset
    ? `Coucher du soleil <b>${fmtClock(wx.sun.sunset, wx.off)}</b> · arrivée estimée <b>${fmtClock(wx.startMs + v.wxPoints[v.wxPoints.length - 1].t * 1000, wx.off)}</b> (départ ${fmtClock(wx.startMs, wx.off)})`
    : `Départ ${fmtClock(wx.startMs, wx.off)}`;
  const upd = new Date(wx.fetchedAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const best = (wx.best || []).map((b) => `<button type="button" data-start="${b.startMs}" aria-pressed="${b.startMs === wx.startMs}">${fmtClock(b.startMs, wx.off)}<small>pluie ${fmt1(b.rainMax)} mm/h · rafales ${Math.round(b.gustMax)}</small></button>`).join('');
  const durMin = Math.ceil(v.wxPoints[v.wxPoints.length - 1].t / 300) * 5;
  box.innerHTML = `
    <p class="wx-sum${dry ? ' dry' : ''}">${esc(wx.summary)}</p>
    <p class="wx-sun">${sun}</p>
    ${wx.alerts.map((a) => `<p class="alert ${a.level}">${icon(a.level === 'info' ? 'i-clock' : 'i-warn')}<span>${esc(a.text)}</span></p>`).join('')}
    ${best ? `<div class="best"><p>${wx.auto ? 'Meilleure heure retenue' : 'Meilleures heures de départ'} (moins de pluie et de vent)</p><div class="row">${best}</div></div>` : ''}
    <div class="slide"><input type="range" min="0" max="${durMin}" step="5" value="0" aria-label="Heure sur le parcours"><p class="now">Fais glisser pour suivre le randonneur sur le tracé.</p></div>
    <div class="wxline"><span>${wx.offline ? 'Hors ligne · ' : ''}Mis à jour à ${upd} · ${esc(wxModelName())}</span><button type="button" data-wxrefresh>Actualiser</button></div>`;
  box.querySelector('[data-wxrefresh]').addEventListener('click', () => loadWeather(v, { force: true }));
  box.querySelectorAll('.best button').forEach((b) =>
    b.addEventListener('click', () => {
      wx.startMs = Number(b.dataset.start);
      wx.auto = false;
      applyWeather(v);
      renderWxBox(v);
      applyColorMode(v);
    })
  );
  const range = box.querySelector('.slide input');
  const now = box.querySelector('.now');
  range.addEventListener('input', () => {
    const r = nowText(v, Number(range.value) * 60);
    now.innerHTML = r.txt;
    mapApi.setHiker(r.pos, '');
  });
  range.addEventListener('change', () => {});
  chart.hidden = false;
  const total = v.wx.ws[v.wx.ws.length - 1].km * 1000;
  requestAnimationFrame(() => drawWeatherChart(chart, wx.ws, total, { onHover: (p) => mapApi.setHover(p) }));
}
const wxModelName = () => 'Météo-France (AROME / ARPEGE) via Open-Meteo';

// ------------------------------------------------- Tracer son propre parcours
// On pose des points sur la carte ; entre deux points l'appli suit les chemins (BRouter) ou trace une
// ligne droite selon le mode. Le résultat devient une fiche comme les autres (calme, météo, GPX).
let draw = null; // { pts, segs:[{a, b, coords, straight, pending}], straight, ctl, client, warned, editId }
const drawBusy = () => draw && draw.segs.some((sg) => sg.pending);

function straightCoords(a, b) {
  const n = Math.max(1, Math.ceil(distance(a, b) / 40));
  return Array.from({ length: n + 1 }, (_, i) => ({ lat: a.lat + ((b.lat - a.lat) * i) / n, lon: a.lon + ((b.lon - a.lon) * i) / n }));
}

function getDrawClient() {
  if (draw.client) return draw.client;
  // Profil « rando calme » déjà envoyé au serveur lors d'une recherche : on le réutilise ; sinon profils standard.
  const popts = profileOpts({ hard: S.surface === 'hard' ? 100 : S.surface === 'soil' ? 0 : S.surface === 'mixed' ? S.mixHard : mudState ? mudState.hardShare : null, wet: !!(mudState && mudState.wet) });
  const hit = profStore()[profKey(popts)];
  const custom = hit && Date.now() - hit.t < 6 * 3600000 ? hit.id : null;
  const std = S.profile && DEFAULT_PROFILES.includes(S.profile) ? [S.profile, ...DEFAULT_PROFILES.filter((p) => p !== S.profile)] : DEFAULT_PROFILES;
  draw.client = createBRouterClient({
    baseUrl: S.brouterUrl || DEFAULT_BROUTER_URL,
    profiles: custom ? [custom, ...std] : std,
    signal: draw.ctl.signal,
    retries: 1,
    retryDelay: 1200,
  });
  return draw.client;
}

function startDraw(variant = null) {
  if (abortCtl) abortCtl.abort();
  draw = { pts: [], segs: [], straight: false, ctl: new AbortController(), client: null, warned: false, editId: null };
  if (variant && variant.draw) {
    draw.editId = variant.id;
    draw.pts = variant.draw.pts.map((p) => ({ ...p }));
    draw.segs = variant.draw.segs.map((sg, i) => ({ a: draw.pts[i], b: draw.pts[i + 1], coords: sg.coords, straight: sg.straight, pending: false }));
  }
  if (!mode) sheetBeforePick = sheetState;
  mode = 'draw';
  $('hint').hidden = true;
  $('drawBar').hidden = false;
  document.body.classList.add('drawing');
  setSheet('min');
  mapApi.clearRoutes();
  mapApi.setSelectedEnds(null);
  if (draw.pts.length) mapApi.fitRoutes([{ coords: draw.segs.flatMap((sg) => sg.coords) }]);
  renderDraft();
}

function leaveDraw({ restore = true } = {}) {
  if (!draw) return;
  draw.ctl.abort();
  draw = null;
  mode = null;
  $('drawBar').hidden = true;
  document.body.classList.remove('drawing');
  mapApi.setDraft([], [], null);
  setSheet(sheetBeforePick === 'min' ? 'half' : sheetBeforePick);
  if (restore && variants.length) mapApi.setRoutes(shown(), selectedId, (pid) => select(pid, { scroll: true }));
}

function draftCoords() {
  const out = [];
  for (const sg of draw.segs) out.push(...(out.length ? sg.coords.slice(1) : sg.coords));
  return out;
}

function renderDraft() {
  if (!draw) return;
  mapApi.setDraft(draw.pts, draw.segs.map((sg) => ({ pts: sg.coords, pending: sg.pending, straight: sg.straight })), onDraftDrag);
  const c = draftCoords();
  const km = c.length > 1 ? pathLength(c) : 0;
  const { ascent } = ascentDescent(c);
  $('dKm').textContent = formatKm(km);
  $('dUp').textContent = `D+ ${ascent} m`;
  const n = draw.pts.length;
  $('dMsg').textContent = drawBusy()
    ? 'Calcul du chemin…'
    : n === 0 ? 'Touche la carte pour poser le départ'
    : n === 1 ? 'Touche pour ajouter le point suivant'
    : `${n} points · glisse un point pour le déplacer`;
  $('dUndo').disabled = n === 0;
  $('dClear').disabled = n === 0;
  $('dLoop').disabled = n < 2 || draw.pts[0] === draw.pts[n - 1];
  $('dBack').disabled = n < 2;
  $('dDone').disabled = n < 2;
  const mb = $('dMode');
  mb.setAttribute('aria-pressed', String(draw.straight));
  mb.querySelector('span').textContent = draw.straight ? 'Ligne droite' : 'Sur sentiers';
}

async function routeSegment(i) {
  const sg = draw.segs[i];
  const [a, b] = [sg.a, sg.b];
  sg.pending = true;
  sg.coords = straightCoords(a, b);
  renderDraft();
  let coords = null;
  if (!sg.straight) {
    try {
      const r = await getDrawClient().route([a, b]);
      coords = r.coords;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (draw && !draw.warned) {
        draw.warned = true;
        toast('Pas de chemin trouvé entre ces points : ligne droite à la place.', { ms: 5000 });
      }
      sg.straight = true; // repli : ligne droite
    }
  }
  if (!draw || draw.segs[i] !== sg || sg.a !== a || sg.b !== b) return; // annulé ou déplacé entre-temps
  if (coords) {
    // Raccord exact sur les points posés (BRouter les ramène au chemin le plus proche).
    sg.coords = coords;
  } else {
    sg.coords = straightCoords(a, b);
  }
  sg.pending = false;
  renderDraft();
}

function addDrawPoint(p) {
  const n = draw.pts.length;
  draw.pts.push(p);
  if (n > 0) {
    draw.segs.push({ a: draw.pts[n - 1], b: p, coords: [], straight: draw.straight, pending: true });
    routeSegment(draw.segs.length - 1);
  } else renderDraft();
}

function onDraftDrag(i, p) {
  if (!draw) return;
  const old = draw.pts[i];
  const np = { lat: p.lat, lon: p.lon };
  // Un point de boucle fermée est partagé par le départ et l'arrivée : on les déplace ensemble.
  draw.pts = draw.pts.map((q) => (q === old ? np : q));
  draw.segs.forEach((sg, k) => {
    if (sg.a !== old && sg.b !== old) return;
    if (sg.a === old) sg.a = np;
    if (sg.b === old) sg.b = np;
    routeSegment(k);
  });
  renderDraft();
}

$('btnDraw').addEventListener('click', () => startDraw());
$('dCancel').addEventListener('click', () => leaveDraw());
$('dUndo').addEventListener('click', () => {
  if (!draw || !draw.pts.length) return;
  const last = draw.pts.pop();
  if (draw.segs.length && draw.segs[draw.segs.length - 1].b === last) draw.segs.pop();
  renderDraft();
});
$('dClear').addEventListener('click', () => {
  if (!draw) return;
  draw.pts = [];
  draw.segs = [];
  renderDraft();
});
$('dMode').addEventListener('click', () => {
  if (!draw) return;
  draw.straight = !draw.straight;
  toast(draw.straight ? 'Ligne droite : les prochains tronçons ne suivent pas les chemins.' : 'Sur sentiers : les prochains tronçons suivent les chemins.', { ms: 2500 });
  renderDraft();
});
$('dLoop').addEventListener('click', () => {
  if (!draw || draw.pts.length < 2) return;
  addDrawPoint(draw.pts[0]); // même objet : on reconnaît la boucle fermée
});
$('dBack').addEventListener('click', () => {
  // Retour par le même chemin : on rejoue les tronçons à l'envers (sans nouveau calcul).
  if (!draw || draw.pts.length < 2 || drawBusy()) return;
  const n = draw.segs.length;
  for (let k = n - 1; k >= 0; k--) {
    const sg = draw.segs[k];
    const dest = draw.pts[k];
    const from = draw.pts[draw.pts.length - 1];
    const target = { lat: dest.lat, lon: dest.lon };
    draw.pts.push(target);
    draw.segs.push({ a: from, b: target, coords: sg.coords.slice().reverse(), straight: sg.straight, pending: false });
  }
  renderDraft();
});
$('dDone').addEventListener('click', finishDraw);

function finishDraw() {
  if (!draw || draw.pts.length < 2) return toast('Pose au moins deux points.');
  if (drawBusy()) return toast('Calcul du chemin en cours : patiente un instant.');
  const coords = draftCoords().map((c) => ({ ...c }));
  // Altitudes manquantes (lignes droites) : on reprend la dernière connue ; l'IGN corrigera ensuite.
  let known = coords.find((c) => typeof c.ele === 'number');
  for (const c of coords) {
    if (typeof c.ele === 'number') known = c;
    else if (known) c.ele = known.ele;
  }
  const { ascent, descent } = ascentDescent(coords);
  const distanceM = pathLength(coords);
  const closed = distance(coords[0], coords[coords.length - 1]) < 100;
  const customs = variants.filter((x) => x.type === 'custom');
  const id = draw.editId ?? 1000 + customs.length + 1 + Math.max(0, ...customs.map((x) => x.id - 1000));
  const v = {
    id,
    type: 'custom',
    coords,
    distance: distanceM,
    ascent,
    descent,
    duration: estimateDuration(distanceM, ascent, S.level),
    waypoints: [],
    flags: [],
    analysis: analyzeRoute(coords),
    start: { lat: coords[0].lat, lon: coords[0].lon },
    startLabel: 'Départ de mon tracé',
    closed,
    draw: { pts: draw.pts.map((p) => ({ ...p })), segs: draw.segs.map((sg) => ({ coords: sg.coords, straight: sg.straight })) },
  };
  const idx = variants.findIndex((x) => x.id === id);
  if (idx >= 0) variants[idx] = v;
  else variants.unshift(v);
  leaveDraw({ restore: false });
  setGenBar(null);
  showView('results');
  setSheet('half');
  select(id, { fitOne: true, scroll: true });
}

// ------------------------------------------------------------- Tri et filtres
const fltIds = { calm: 'fltCalm', asph: 'fltAsph', soil: 'fltSoil', asc: 'fltAsc' };

function resetFilters() {
  flt = { ...DEFAULT_FILTERS, types: [...DEFAULT_FILTERS.types] };
}

function renderFilterBox(count) {
  const box = $('fltBox');
  box.hidden = variants.length < 2;
  const n = activeFilterCount(flt);
  $('fltTitle').textContent = n ? `Trier et filtrer · ${n} filtre${n > 1 ? 's' : ''} actif${n > 1 ? 's' : ''} (${count}/${variants.length})` : 'Trier et filtrer';
  $('sortBy').value = flt.sort;
  document.querySelectorAll('#fltTypes .chip').forEach((c) => c.setAttribute('aria-pressed', String(flt.types.includes(c.dataset.value))));
  for (const k of Object.keys(fltIds)) $(fltIds[k]).value = flt[k];
  $('fltCalmV').textContent = String(flt.calm);
  $('fltAsphV').textContent = `${flt.asph} %`;
  $('fltSoilV').textContent = `${flt.soil} %`;
  $('fltAscV').textContent = flt.asc >= ASC_UNLIMITED ? 'illimité' : `${flt.asc} m`;
  $('fltDry').checked = flt.dry;
}

/** Après un changement de tri ou de filtre : on réaffiche liste et carte. */
function onFilterChange({ fit = true } = {}) {
  if (flt.dry || flt.sort === 'wx') loadAllWeather();
  const list = shown();
  if (selectedId != null && !list.some((v) => v.id === selectedId)) {
    selectedId = null;
    mapApi.setSelectedEnds(null);
    mapApi.setPois(null);
    mapApi.setHover(null);
    mapApi.setTrackColors(null);
    mapApi.setHiker(null);
  }
  mapApi.setRoutes(list, selectedId, (pid) => select(pid, { scroll: true }));
  renderList();
  if (fit && list.length && selectedId == null) mapApi.fitRoutes(list);
}

$('sortBy').addEventListener('change', () => {
  flt.sort = $('sortBy').value;
  onFilterChange({ fit: false });
});
$('fltTypes').addEventListener('click', (e) => {
  const b = e.target.closest('.chip');
  if (!b) return;
  const t = b.dataset.value;
  const on = flt.types.includes(t);
  if (on && flt.types.length === 1) return; // au moins un type
  flt.types = on ? flt.types.filter((x) => x !== t) : [...flt.types, t];
  onFilterChange();
});
for (const k of Object.keys(fltIds)) {
  $(fltIds[k]).addEventListener('input', () => {
    flt[k] = Number($(fltIds[k]).value);
    onFilterChange({ fit: false });
  });
  $(fltIds[k]).addEventListener('change', () => onFilterChange());
}
$('fltDry').addEventListener('change', () => {
  flt.dry = $('fltDry').checked;
  onFilterChange({ fit: false });
});
$('fltReset').addEventListener('click', () => {
  const sort = flt.sort;
  resetFilters();
  flt.sort = sort;
  onFilterChange();
});

let wxAllBusy = false;
/** Météo de chaque itinéraire (3 requêtes à la fois) pour le tri météo et le filtre « sans pluie ». */
async function loadAllWeather() {
  if (wxAllBusy) return;
  wxAllBusy = true;
  try {
    const todo = variants.filter((v) => !(v.wx && v.wx.ws) && !v.wxLoading && !v.wxError);
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const v = todo[next++];
        await loadWeather(v);
        onFilterChange({ fit: false });
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    wxAllBusy = false;
  }
}

// ------------------------------------------------------------ Mes traces (enregistrées)
let lib;
try {
  lib = createLibrary(typeof indexedDB !== 'undefined' ? idbBackend() : memoryBackend());
} catch {
  lib = createLibrary(memoryBackend());
}
let libReturn = 'form';
const nextCustomId = () => 1000 + Math.max(0, ...variants.filter((x) => x.type === 'custom').map((x) => x.id - 1000)) + 1;

async function refreshLibCount() {
  try {
    const n = (await lib.list()).length;
    $('btnLibCount').textContent = n ? ` (${n})` : '';
  } catch { /* stockage indisponible */ }
}

function defaultName(v) {
  const km = `${String(Math.round(v.distance / 100) / 10).replace('.', ',')} km`;
  if (v.title) return v.title;
  if (v.type === 'custom') return `Mon tracé ${km}`;
  return `${TYPE_NAMES[v.type]} ${km}${v.startLabel ? ` – ${v.startLabel}` : ''}`.slice(0, 80);
}

function askName(title, initial, okLabel = 'Enregistrer') {
  return new Promise((resolve) => {
    const d = $('dlgName');
    $('nameTitle').textContent = title;
    $('nameInput').value = initial;
    $('nameOk').textContent = okLabel;
    d.returnValue = '';
    d.addEventListener('close', () => resolve(d.returnValue === 'ok' ? $('nameInput').value.trim() || initial : null), { once: true });
    d.showModal();
    $('nameInput').select();
  });
}

/** Enregistre l'itinéraire ouvert (ou met à jour la trace déjà enregistrée). */
async function saveVariant(v) {
  try {
    let name = v.title;
    if (!v.saved) {
      name = await askName('Enregistrer cette trace', defaultName(v));
      if (!name) return;
    }
    const wasSaved = !!v.saved;
    const rec = await lib.save(toRecord({ ...v, pois: v.pois }, { name, kind: v.kind }));
    v.saved = rec.id;
    v.title = name;
    toast(wasSaved ? 'Trace mise à jour dans Mes traces.' : 'Trace enregistrée dans Mes traces.');
    refreshLibCount();
    if (v.id === selectedId) renderList();
  } catch (e) {
    toast(`Enregistrement impossible : ${e && e.message ? e.message : 'stockage plein ou indisponible'}.`, { err: true, ms: 6000 });
  }
}

const KIND_LABEL = { generated: 'Générée', drawn: 'Dessinée', imported: 'Importée' };

async function renderLib() {
  let items = [];
  try {
    items = await lib.list();
  } catch (e) {
    toast('Stockage des traces indisponible sur cet appareil.', { err: true });
  }
  $('libEmpty').hidden = items.length > 0;
  const ul = $('libList');
  ul.innerHTML = '';
  for (const t of items) {
    const li = document.createElement('li');
    li.className = 'lib-item';
    li.dataset.id = t.id;
    const date = new Date(t.savedAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
    li.innerHTML = `
      <div class="lib-main">
        <b>${esc(t.name)}</b>
        <span>${formatKm(t.distance)} · D+ ${t.ascent} m · ${formatDuration(t.duration)}</span>
        <small>${KIND_LABEL[t.kind] || 'Trace'} · enregistrée le ${date}${t.closed ? ' · boucle' : ''}</small>
      </div>
      <div class="lib-act">
        <button class="btn primary" type="button" data-act="nav">${icon('i-nav')}Naviguer</button>
        <button class="btn" type="button" data-act="open">Voir</button>
        <button class="btn" type="button" data-act="dl">${icon('i-download')}GPX</button>
        <button class="btn" type="button" data-act="share">${icon('i-share')}Partager</button>
        <button class="btn" type="button" data-act="rename">${icon('i-draw')}Nom</button>
        <button class="btn danger" type="button" data-act="del">${icon('i-trash')}Retirer</button>
      </div>`;
    ul.appendChild(li);
  }
}

function showLib() {
  libReturn = !$('viewResults').hidden ? 'results' : 'form';
  if (abortCtl) abortCtl.abort();
  showView('lib');
  if (sheetState === 'min') setSheet('half');
  renderLib();
}

/** Ouvre une trace enregistrée sur la carte (une seule fois : si elle est déjà ouverte, on la retrouve). */
async function openSaved(id, { navigate = false } = {}) {
  let rec = null;
  try {
    rec = await lib.get(id);
  } catch { /* lecture impossible */ }
  if (!rec) return toast('Trace introuvable.', { err: true });
  let v = variants.find((x) => x.saved === id);
  if (!v) {
    v = fromRecord(rec, nextCustomId());
    variants.unshift(v);
  }
  resetFilters();
  showView('results');
  setSheet('half');
  select(v.id, { fitOne: true, scroll: true });
  if (navigate) startNav(v);
}

let armed = null;
$('libList').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const id = b.closest('.lib-item').dataset.id;
  const act = b.dataset.act;
  if (act === 'del') {
    if (armed !== b) {
      if (armed) { armed.classList.remove('armed'); armed.lastChild.textContent = 'Retirer'; }
      armed = b;
      b.classList.add('armed');
      b.lastChild.textContent = 'Sûr ?';
      setTimeout(() => { if (armed === b) { b.classList.remove('armed'); b.lastChild.textContent = 'Retirer'; armed = null; } }, 3500);
      return;
    }
    armed = null;
    await lib.remove(id);
    variants.forEach((v) => { if (v.saved === id) { delete v.saved; } });
    toast('Trace retirée de Mes traces.');
    refreshLibCount();
    renderLib();
    return;
  }
  if (act === 'rename') {
    const metas = await lib.list();
    const cur = metas.find((x) => x.id === id);
    const name = await askName('Renommer la trace', cur ? cur.name : '', 'Renommer');
    if (name) {
      await lib.rename(id, name);
      variants.forEach((v) => { if (v.saved === id) v.title = name; });
      renderLib();
    }
    return;
  }
  if (act === 'open' || act === 'nav') return openSaved(id, { navigate: act === 'nav' });
  const rec = await lib.get(id);
  if (!rec) return toast('Trace introuvable.', { err: true });
  const v = fromRecord(rec, 0);
  if (act === 'dl') downloadGpx(v);
  if (act === 'share') shareGpx(v);
});

$('btnLib').addEventListener('click', showLib);
$('libBack').addEventListener('click', () => showView(libReturn));
$('libImport').addEventListener('click', () => $('fileGpx').click());
$('fileGpx').addEventListener('change', async () => {
  const files = [...$('fileGpx').files];
  $('fileGpx').value = '';
  let ok = 0;
  for (const f of files) {
    try {
      const gpx = parseGpx(await f.text(), f.name.replace(/\.gpx$/i, ''));
      await lib.save(importedRecord(gpx, { level: S.level }));
      ok++;
    } catch (e) {
      toast(`${f.name} : ${e && e.message ? e.message : 'lecture impossible'}`, { err: true, ms: 6000 });
    }
  }
  if (ok) toast(`${ok} trace${ok > 1 ? 's' : ''} importée${ok > 1 ? 's' : ''}.`);
  refreshLibCount();
  renderLib();
});
refreshLibCount();

// ------------------------------------------------------------------ Navigation
// Suivi GPS le long d'une trace : distance et D+ restants, heure d'arrivée, alerte si on s'écarte.
let nav = null;
const fmtDist = (m) => (m < 950 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1).replace('.', ',')} km`);
const CARDINALS = ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ouest', 'ouest', 'nord-ouest'];
const cardinal = (b) => CARDINALS[Math.round((((b % 360) + 360) % 360) / 45) % 8];

async function holdScreen(on) {
  if (nativeBridge && nativeBridge.keepScreenOn) {
    try { nativeBridge.keepScreenOn(on); } catch { /* ancienne version de la coquille */ }
  }
  try {
    if (on) {
      if (nav && navigator.wakeLock && !nav.wake) {
        nav.wake = await navigator.wakeLock.request('screen');
        nav.wake.addEventListener('release', () => { if (nav) nav.wake = null; });
      }
    } else if (nav && nav.wake) {
      const w = nav.wake;
      nav.wake = null;
      await w.release();
    }
  } catch { /* écran non verrouillable : l'appli reste utilisable */ }
}
document.addEventListener('visibilitychange', () => {
  if (nav && document.visibilityState === 'visible') holdScreen(true);
});
mapApi.onUserMove(() => {
  if (!nav) return;
  nav.follow = false;
  $('nCenter').classList.add('hl');
});

function startNav(v) {
  if (nav) return;
  if (!navigator.geolocation) return toast('Géolocalisation indisponible sur cet appareil.', { err: true });
  if (v.coords.length < 2) return toast('Trace trop courte pour naviguer.', { err: true });
  if (draw) leaveDraw({ restore: false });
  if (abortCtl) abortCtl.abort();
  const track = buildTrack(v.coords);
  nav = { v, track, tracker: createNavTracker(track, { level: S.level }), follow: true, watchId: null, wake: null, wasOff: false, arrivedShown: false, last: null, quitArmed: 0, sheetBefore: sheetState, firstFix: true };
  document.body.classList.add('navigating');
  $('navBar').hidden = false;
  $('navBar').className = 'navbar';
  $('nCenter').classList.remove('hl');
  $('nRem').textContent = formatKm(track.total);
  $('nUp').textContent = `${Math.round(track.ascTotal)} m`;
  $('nEta').textContent = '–';
  $('nProg').style.width = '0%';
  $('nMsg').textContent = 'Recherche du signal GPS…';
  mapApi.setBottomPad(0);
  mapApi.setRoutes([v], v.id, () => {});
  mapApi.setSelectedEnds(v);
  mapApi.setTrackColors(null);
  mapApi.setHiker(null);
  mapApi.setPois(v.pois || null);
  mapApi.fitRoutes([v]);
  holdScreen(true);
  nav.watchId = navigator.geolocation.watchPosition(onNavFix, onNavError, { enableHighAccuracy: true, maximumAge: 1000, timeout: 30000 });
}

function onNavFix(pos) {
  if (!nav) return;
  const fix = { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy, ts: pos.timestamp };
  nav.last = fix;
  const st = nav.tracker.update(fix);
  mapApi.setMe(fix, fix.accuracy);
  if (nav.follow) mapApi.follow(fix, nav.firstFix ? 16 : 0);
  nav.firstFix = false;
  if (!st) return;
  $('nRem').textContent = st.arrived ? '0 m' : fmtDist(st.remaining);
  $('nUp').textContent = `${st.ascRemaining} m`;
  $('nEta').textContent = st.arrived ? 'ici' : new Date(Date.now() + st.etaSec * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  $('nProg').style.width = `${Math.round(st.progress * 100)}%`;
  const bar = $('navBar');
  bar.classList.toggle('off', st.off && !st.arrived);
  bar.classList.toggle('done', st.arrived);
  let msg;
  if (st.arrived) msg = 'Arrivée ! Tu es au bout de la trace.';
  else if (st.off && st.along < 30) msg = `Tu n’es pas encore sur la trace : ${fmtDist(st.dist)} du départ.`;
  else if (st.off) msg = `Hors tracé : ${fmtDist(st.dist)}. Rejoins la trace vers le ${cardinal(st.rejoin.bearing)}.`;
  else if (st.weak) msg = `Signal GPS faible (± ${Math.round(fix.accuracy)} m).`;
  else msg = `Sur la trace · ${fmtDist(st.done)} parcourus (${Math.round(st.progress * 100)} %).`;
  $('nMsg').textContent = msg;
  if (st.off && !nav.wasOff && st.along >= 30) {
    if (navigator.vibrate) navigator.vibrate([300, 150, 300]);
  }
  nav.wasOff = st.off;
  if (st.arrived && !nav.arrivedShown) {
    nav.arrivedShown = true;
    if (navigator.vibrate) navigator.vibrate([500, 200, 500, 200, 500]);
  }
}

function onNavError(err) {
  if (!nav) return;
  $('nMsg').textContent =
    err.code === 1
      ? 'Localisation refusée : autorise-la dans les réglages du téléphone, puis relance la navigation.'
      : 'Signal GPS introuvable. Va à l’extérieur : la navigation reprend toute seule.';
}

function stopNav() {
  if (!nav) return;
  const n = nav;
  if (n.watchId !== null) navigator.geolocation.clearWatch(n.watchId);
  holdScreen(false);
  nav = null;
  document.body.classList.remove('navigating');
  $('navBar').hidden = true;
  mapApi.clearMe();
  setSheet(n.sheetBefore === 'min' ? 'half' : n.sheetBefore);
  mapApi.setRoutes(shown(), selectedId, (pid) => select(pid, { scroll: true }));
  mapApi.fitRoutes([n.v]);
}

$('nCenter').addEventListener('click', () => {
  if (!nav) return;
  nav.follow = true;
  $('nCenter').classList.remove('hl');
  if (nav.last) mapApi.follow(nav.last, 16);
});
$('nQuit').addEventListener('click', () => {
  if (!nav) return;
  if (Date.now() - nav.quitArmed < 3500) return stopNav();
  nav.quitArmed = Date.now();
  toast('Touche encore « Terminer » pour arrêter la navigation.', { ms: 3000 });
});

// ---------------------------------------------------------------------- Réglages
// Mise à jour de l'appli : le fichier version.json publié avec l'APK donne la dernière version ; l'APK est
// téléchargé par la coquille Android (empreinte SHA-256 vérifiée) puis installé par-dessus l'ancien.
const upd = { manifest: null, downloaded: false, busy: false };

function installedVersion() {
  try {
    if (nativeBridge && nativeBridge.appVersionCode) {
      return { code: Number(nativeBridge.appVersionCode()) || 0, name: nativeBridge.appVersionName ? nativeBridge.appVersionName() : '' };
    }
  } catch { /* coquille ancienne */ }
  return { code: 0, name: '' };
}

function updUi(text, { pct = null, install = null } = {}) {
  $('updInfo').textContent = text;
  $('updBar').hidden = pct == null;
  if (pct != null) $('updFill').style.width = `${pct}%`;
  if (install != null) {
    $('btnUpdInstall').hidden = !install;
    $('btnUpdInstall').textContent = upd.downloaded ? 'Installer' : 'Télécharger et installer';
  }
}

async function checkUpdate({ silent = false } = {}) {
  if (upd.busy) return;
  const inst = installedVersion();
  if (!nativeBridge || !inst.code) {
    // Navigateur (PWA) : le service worker récupère la nouvelle version des fichiers, puis on recharge.
    if (silent) return;
    updUi('Mise à jour de la page…');
    try {
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
      if (reg) await reg.update();
    } catch { /* hors ligne */ }
    setTimeout(() => location.reload(), 600);
    return;
  }
  if (!silent) updUi('Recherche d’une mise à jour…', { install: false });
  upd.busy = true;
  try {
    const m = await fetchManifest(S.updateBase || DEFAULT_UPDATE_BASE);
    upd.manifest = m;
    const cmp = compareVersion(inst.code, m);
    if (cmp === 'newer') {
      upd.downloaded = false;
      const notes = m.notes ? `\n${m.notes}` : '';
      if (silent) toast(`Mise à jour ${m.versionName} disponible : Réglages → Vérifier les mises à jour.`, { ms: 7000 });
      updUi(`Nouvelle version ${m.versionName} disponible (installée : ${inst.name || inst.code}).${notes}`, { install: true });
    } else if (!silent) {
      updUi(cmp === 'same' ? `Tu as la dernière version (${inst.name || inst.code}).` : `La version installée (${inst.name || inst.code}) est plus récente que celle publiée.`, { install: false });
    }
  } catch (e) {
    if (!silent) updUi(e.message || 'Mise à jour impossible.', { install: false });
  } finally {
    upd.busy = false;
  }
}

$('btnUpdCheck').addEventListener('click', () => checkUpdate());
$('btnUpdInstall').addEventListener('click', () => {
  if (!upd.manifest || !nativeBridge) return;
  try {
    if (upd.downloaded) {
      nativeBridge.installUpdate();
    } else {
      updUi('Téléchargement…', { pct: 0, install: false });
      nativeBridge.downloadUpdate(apkUrl(S.updateBase || DEFAULT_UPDATE_BASE, upd.manifest), upd.manifest.sha256);
    }
  } catch {
    updUi('Cette version de l’appli ne sait pas se mettre à jour toute seule : installe le nouvel APK à la main.', { install: false });
  }
});
// Événements envoyés par la coquille Android (progression, autorisation, erreur…).
window.__rcUpdate = (e) => {
  if (!e) return;
  if (e.state === 'progress') updUi(`Téléchargement… ${e.pct} %`, { pct: e.pct, install: false });
  else if (e.state === 'permission') {
    upd.downloaded = true;
    updUi('Mise à jour téléchargée. Autorise l’installation depuis Rando Calme dans la fenêtre Android qui vient de s’ouvrir, reviens ici, puis appuie sur « Installer ».', { install: true });
  } else if (e.state === 'installing') {
    upd.downloaded = true;
    updUi('Installation lancée : valide dans la fenêtre Android. L’appli redémarrera ensuite.', { install: true });
  } else if (e.state === 'error') {
    upd.downloaded = false;
    updUi(e.msg || 'Mise à jour impossible.', { install: true });
  }
};

$('btnSettings').addEventListener('click', () => {
  $('setBrouter').value = S.brouterUrl || '';
  $('setIgnKey').value = S.ignKey || '';
  $('setUpdateBase').value = S.updateBase || '';
  $('setUpdateBase').placeholder = DEFAULT_UPDATE_BASE;
  $('versionInfo').textContent = `Rando Calme · ${APP_VERSION}`;
  const inst = installedVersion();
  if (!upd.manifest) updUi(inst.code ? `Version installée : ${inst.name || inst.code}.` : 'Version : navigateur (PWA).', { install: false });
  $('dlgSettings').showModal();
});
$('dlgSettings').addEventListener('close', () => {
  if ($('dlgSettings').returnValue === 'save') {
    S.brouterUrl = $('setBrouter').value.trim().replace(/\/+$/, '');
    S.ignKey = $('setIgnKey').value.trim();
    S.updateBase = $('setUpdateBase').value.trim().replace(/\/+$/, '');
    upd.manifest = null;
    setScan25(S.ignKey);
    if (!S.ignKey && mapApi.baseKey === 'scan25') {
      mapApi.setBase('topo');
      $('layerName').textContent = BASE_LAYERS.topo.label;
    }
    persist();
    toast('Réglages enregistrés.');
  }
});

// ------------------------------------------------------------------------ Démarrage
refreshForm();
refreshMapOverlays({ fit: !S.view && !!currentZone() });
showView('form');

if (!nativeBridge && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// Préparation en tâche de fond : le profil de routage est envoyé au serveur (jusqu'à 30 s les jours de charge)
// avant même que tu touches « Trouver des itinéraires ». Sans effet si le profil est déjà prêt (valable 6 h).
setTimeout(async () => {
  const zone = currentZone();
  if (!zone || navigator.onLine === false) return;
  // Parkings et départs de sentier de la zone (mis en cache), pendant que le profil se prépare.
  if (!S.start) findStartCandidates(zone).catch(() => {});
  try {
    const surf = await resolveSurface(zone);
    await ensureProfile(profileOpts(surf));
  } catch { /* sans importance : la recherche le refera */ }
}, 2500);

// Vérification discrète d'une mise à jour de l'APK, au plus toutes les 12 h.
setTimeout(() => {
  if (!nativeBridge || navigator.onLine === false) return;
  const last = Number(localStorage.getItem('rando-calme:updchk') || 0);
  if (Date.now() - last < 12 * 3600 * 1000) return;
  localStorage.setItem('rando-calme:updchk', String(Date.now()));
  checkUpdate({ silent: true });
}, 9000);
