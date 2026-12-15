// Rando Calme — orchestration de l'interface.
// On choisit une ZONE ; l'appli trouve elle-même les départs et les itinéraires (boucles,
// allers-retours, A → B — cochables simultanément) puis exporte le GPX.
import { createMap, ROUTE_COLORS, BASE_LAYERS } from './map.js';
import { loadSettings, saveSettings } from './store.js';
import {
  LEVELS,
  destination,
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
import { findStartCandidates, gridCandidates, pickSpread } from './overpass.js';
import { buildGpx, gpxFileName } from './gpx.js';
import { drawProfile } from './profile.js';

const $ = (id) => document.getElementById(id);
const S = loadSettings();
const APP_VERSION = 'v0.4.2 · recherche renforcée';

// Dans l'APK, la WebView expose window.AndroidBridge (enregistrement et partage natifs).
const nativeBridge = typeof window.AndroidBridge !== 'undefined' ? window.AndroidBridge : null;

const TYPE_NAMES = { loop: 'Boucle', 'out-back': 'Aller-retour', ab: 'Trajet A → B' };
const TYPE_ICON = { loop: 'i-loop', 'out-back': 'i-outback', ab: 'i-ab' };
const icon = (name) => `<svg class="ic"><use href="#${name}"/></svg>`;

// ------------------------------------------------------------------ Carte
const mapApi = createMap($('map'), { layer: S.layer, view: S.view });
$('layerName').textContent = BASE_LAYERS[mapApi.baseKey].label;

let mode = null; // 'center' | 'start' | 'rect1' | 'rect2' | null
let rectCorner = null;
let variants = [];
let selectedId = null;
let abortCtl = null;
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

function setGenBar(text, ratio) {
  $('genBar').hidden = text == null;
  if (text != null) {
    $('genText').textContent = text;
    $('barFill').style.width = `${Math.max(4, Math.round(ratio * 100))}%`;
  }
}

async function generate() {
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
  const profiles = S.profile
    ? [S.profile, ...DEFAULT_PROFILES.filter((p) => p !== S.profile)]
    : DEFAULT_PROFILES;
  const client = createBRouterClient({
    baseUrl: S.brouterUrl || DEFAULT_BROUTER_URL,
    profiles,
    signal: ctl.signal,
  });

  // Vue résultats tout de suite : les variantes s'affichent au fur et à mesure.
  mapApi.clearRoutes();
  clearProfileCursor();
  variants = [];
  selectedId = null;
  $('routeList').innerHTML = '';
  showView('results');
  setSheet('half');
  setGenBar('Recherche des points de départ…', 0.04);

  try {
    // 1. Points de départ
    let starts;
    let source = 'imposé';
    if (S.start) {
      starts = [{ ...S.start, label: 'Départ imposé' }];
    } else {
      const found = await findStartCandidates(zone, { signal: ctl.signal });
      source = found.source;
      starts = pickSpread(found.candidates, Math.max(S.count, 8));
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
        level: S.level,
        count: S.count,
        signal: ctl.signal,
        onProgress: ({ done, total }) => {
          setGenBar(`${done} / ${total} itinéraires calculés…`, done / total);
        },
        onRoute: (v) => {
          variants.push(v);
          renderList();
          if (variants.length === 1) select(v.id, { fit: true });
          else mapApi.setRoutes(variants, selectedId, (id) => select(id));
        },
      });
    let { routes, errors, stats } = await run(starts);
    // Les parkings trouvés ne mènent à rien (impasses, hors réseau) : on retente avec des points répartis dans la zone.
    if (!routes.length && !S.start && source !== 'grille' && !ctl.signal.aborted) {
      setGenBar('Autres points de départ…', 0.05);
      toast('Aucun parcours depuis les parkings : essai avec d’autres points de la zone.', { ms: 4000 });
      ({ routes, errors, stats } = await run(pickSpread(gridCandidates(zone, 24), 8)));
    }
    S.profile = client.profile;
    persist();
    if (!routes.length) {
      showView('form');
      formError(explainEmpty(stats, errors));
      return;
    }
    finishResults(target, errors);
  } catch (e) {
    if (e && e.name === 'AbortError') {
      // Arrêt demandé : on garde ce qui a déjà été trouvé.
      if (variants.length) finishResults(target, []);
      else showView('form');
      return;
    }
    if (variants.length) {
      finishResults(target, [e]);
    } else {
      showView('form');
      formError(explainError(e));
    }
  } finally {
    if (abortCtl === ctl) abortCtl = null;
  }
}

function finishResults(target, errors) {
  setGenBar(null);
  // Les mieux calés sur la distance visée d'abord (les boucles/allers-retours seulement : A → B libre).
  variants.sort((a, b) => score(a, target) - score(b, target));
  renderList();
  mapApi.fitRoutes(variants);
  if (errors.length && variants.length < S.count) {
    toast(`${variants.length} itinéraire${variants.length > 1 ? 's' : ''} trouvé${variants.length > 1 ? 's' : ''} sur ${S.count} visés.`, { ms: 5000 });
  }
}
const score = (v, target) => (v.type === 'ab' ? 0.5 * Math.abs(v.distance - target) : Math.abs(v.distance - target)) + (v.flags.length ? 1e6 : 0);

$('btnGenerate').addEventListener('click', generate);
$('btnRegen').addEventListener('click', generate);
$('btnStop').addEventListener('click', () => abortCtl && abortCtl.abort());
$('btnBack').addEventListener('click', () => {
  if (abortCtl) abortCtl.abort();
  // On retire les anciens tracés de la carte pour ne pas les confondre avec une nouvelle zone.
  mapApi.clearRoutes();
  clearProfileCursor();
  variants = [];
  selectedId = null;
  showView('form');
});

// ------------------------------------------------------------------- Résultats
// Chaque itinéraire est une carte qui se déploie au toucher (détails, profil, export).
const colorOf = (v) => ROUTE_COLORS[(v.id - 1) % ROUTE_COLORS.length];

function esc(s) {
  return String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);
}

function cardHtml(v, expanded) {
  const meta = `
    <i>${icon('i-up')}${v.ascent} m</i>
    <i>${icon('i-clock')}${formatDuration(v.duration)}</i>
    ${v.flags.length ? `<i class="warn">${icon('i-warn')}hors critères</i>` : ''}`;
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
        ${v.flags.map((f) => `<p class="note">${icon('i-warn')}<span>${esc(f)}</span></p>`).join('')}
        <p class="profile-title">Profil altimétrique</p>
        <canvas class="profile"></canvas>
        <div class="rc-actions">
          <button class="btn" type="button" data-act="dl">${icon('i-download')}Télécharger</button>
          <button class="btn primary" type="button" data-act="share">${icon('i-share')}Partager</button>
        </div>
      </div>`;
  }
  return `
    <button class="rc-head" type="button" aria-label="${TYPE_NAMES[v.type]} ${formatKm(v.distance)}">
      <span class="rc-ico">${icon(TYPE_ICON[v.type])}</span>
      <span class="rc-main">
        <span class="rc-title">${TYPE_NAMES[v.type]} <span>${formatKm(v.distance)}</span></span>
        <span class="rc-meta">${meta}</span>
      </span>
      <span class="rc-chev">${icon('i-chevron')}</span>
    </button>${body}`;
}

function renderList() {
  clearProfileCursor();
  const title = $('listTitle');
  title.hidden = variants.length === 0;
  title.textContent = `${variants.length} itinéraire${variants.length > 1 ? 's' : ''} · touche-en un pour le déplier`;
  const ul = $('routeList');
  ul.innerHTML = '';
  variants.forEach((v) => {
    const expanded = v.id === selectedId;
    const li = document.createElement('li');
    li.className = 'rc';
    li.dataset.id = v.id;
    li.style.setProperty('--rc', colorOf(v));
    li.setAttribute('aria-expanded', String(expanded));
    li.innerHTML = cardHtml(v, expanded);
    li.querySelector('.rc-head').addEventListener('click', () => toggle(v.id));
    if (expanded) {
      li.querySelector('[data-act="dl"]').addEventListener('click', () => downloadGpx(v));
      li.querySelector('[data-act="share"]').addEventListener('click', () => shareGpx(v));
    }
    ul.appendChild(li);
  });
  const sel = variants.find((v) => v.id === selectedId);
  if (sel) {
    const canvas = ul.querySelector('li[aria-expanded="true"] canvas');
    requestAnimationFrame(() => {
      clearProfileCursor = drawProfile(canvas, sel.coords, {
        color: colorOf(sel),
        onHover: (i) => mapApi.setHover(i == null ? null : sel.coords[i]),
      });
    });
  }
}

/** Touche sur une carte : la déplie (et cadre la carte dessus) ; une 2e touche la replie. */
function toggle(id) {
  if (id === selectedId) {
    selectedId = null;
    mapApi.setRoutes(variants, null, (pid) => select(pid, { scroll: true }));
    mapApi.setSelectedEnds(null);
    mapApi.setHover(null);
    renderList();
    mapApi.fitRoutes(variants);
  } else {
    select(id, { fitOne: true, scroll: true });
  }
}

function select(id, { fit = false, fitOne = false, scroll = false } = {}) {
  const v = variants.find((x) => x.id === id);
  if (!v) return;
  selectedId = id;
  mapApi.setRoutes(variants, id, (pid) => select(pid, { scroll: true }));
  mapApi.setSelectedEnds(v);
  if (fit) mapApi.fitRoutes(variants);
  if (fitOne) mapApi.fitRoutes([v]);
  renderList();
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
  const name = `${TYPE_NAMES[v.type]} ${Math.round(v.distance / 1000)} km – ${dateFr}`;
  const first = v.coords[0];
  const last = v.coords[v.coords.length - 1];
  const startName = v.startLabel ? `Départ – ${v.startLabel}` : 'Départ';
  const waypoints = [];
  if (v.type === 'ab') {
    waypoints.push({ ...first, name: startName, sym: 'Flag, Green' });
    waypoints.push({ ...last, name: 'Arrivée', sym: 'Flag, Red' });
  } else if (v.type === 'out-back') {
    waypoints.push({ ...first, name: startName + ' (aller-retour)', sym: 'Flag, Green' });
    const turn = v.waypoints[0];
    if (turn) waypoints.push({ ...turn, name: 'Demi-tour', sym: 'Flag, Blue' });
  } else {
    waypoints.push({ ...first, name: startName + ' / arrivée', sym: 'Flag, Green' });
  }
  const desc =
    `${formatKm(v.distance)}, D+ ${v.ascent} m, D- ${v.descent} m, ` +
    `durée estimée ${formatDuration(v.duration)} (${LEVELS[S.level].label.toLowerCase()}). ` +
    'Généré par Rando Calme — données © OpenStreetMap.';
  const xml = buildGpx({ name, desc, coords: v.coords, waypoints, time: today });
  const stamp = today.toISOString().slice(0, 10);
  return {
    xml,
    name,
    filename: gpxFileName(`${TYPE_NAMES[v.type]} ${Math.round(v.distance / 1000)} km ${stamp} n${v.id}`),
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

// ---------------------------------------------------------------------- Réglages
$('btnSettings').addEventListener('click', () => {
  $('setBrouter').value = S.brouterUrl || '';
  $('versionInfo').textContent = `Rando Calme · ${APP_VERSION}`;
  $('dlgSettings').showModal();
});
$('dlgSettings').addEventListener('close', () => {
  if ($('dlgSettings').returnValue === 'save') {
    S.brouterUrl = $('setBrouter').value.trim().replace(/\/+$/, '');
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
