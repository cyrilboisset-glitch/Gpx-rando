// Rando Calme — orchestration de l'interface (étape 1 : carte, zone, routage, export GPX).
import { createMap, ROUTE_COLORS, BASE_LAYERS } from './map.js';
import { loadSettings, saveSettings } from './store.js';
import {
  LEVELS,
  formatDuration,
  formatKm,
  inZone,
  rectFromCorners,
  rectSize,
} from './geo.js';
import {
  DEFAULT_BROUTER_URL,
  DEFAULT_PROFILES,
  createBRouterClient,
  explainError,
  generateRoutes,
  zoneTooSmall,
} from './router.js';
import { buildGpx, gpxFileName } from './gpx.js';
import { drawProfile } from './profile.js';

const $ = (id) => document.getElementById(id);
const S = loadSettings();
const APP_VERSION = 'étape 1';

// ------------------------------------------------------------------ Carte
const mapApi = createMap($('map'), { layer: S.layer, view: S.view });
$('layerName').textContent = BASE_LAYERS[mapApi.baseKey].label;

let mode = null; // 'start' | 'end' | 'rect1' | 'rect2' | null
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
    return S.start ? { kind: 'circle', center: S.start, radius: S.radiusKm * 1000 } : null;
  }
  return S.rect ? { kind: 'rect', ...S.rect } : null;
}

const fmtCoord = (p) => `${p.lat.toFixed(4).replace('.', ',')}, ${p.lon.toFixed(4).replace('.', ',')}`;

function refreshMapOverlays({ fit = false } = {}) {
  mapApi.setStart(S.start, (p) => {
    S.start = p;
    persist();
    refreshForm();
    refreshMapOverlays();
  });
  mapApi.setEnd(S.type === 'ab' ? S.end : null, (p) => {
    S.end = p;
    persist();
    refreshForm();
  });
  mapApi.setZone(currentZone(), { fit });
}

function refreshForm() {
  setSeg('segType', S.type);
  setSeg('segZone', S.zoneKind);
  setSeg('segLevel', S.level);
  $('endRow').hidden = S.type !== 'ab';
  $('zoneCircle').hidden = S.zoneKind !== 'circle';
  $('zoneRect').hidden = S.zoneKind !== 'rect';
  $('radius').value = S.radiusKm;
  $('radiusVal').textContent = `${String(S.radiusKm).replace('.', ',')} km`;
  $('distMin').value = S.distMin;
  $('distMax').value = S.distMax;
  $('ascMin').value = S.ascMin;
  $('ascMax').value = S.ascMax;

  $('startInfo').innerHTML = S.start
    ? `Départ : <b>${fmtCoord(S.start)}</b><br>Glisse le repère <b>D</b> pour l'ajuster.`
    : 'Aucun départ choisi.';
  $('endInfo').innerHTML = S.end
    ? `Arrivée : <b>${fmtCoord(S.end)}</b>`
    : 'Aucune arrivée choisie.';
  if (S.rect) {
    const { width, height } = rectSize(S.rect);
    $('rectInfo').innerHTML = `Rectangle : <b>${formatKm(width)} × ${formatKm(height)}</b>`;
  } else {
    $('rectInfo').textContent = 'Touche deux coins opposés sur la carte.';
  }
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

bindSeg('segType', (v) => {
  S.type = v;
  refreshMapOverlays();
});
bindSeg('segZone', (v) => {
  S.zoneKind = v;
  refreshMapOverlays({ fit: true });
});
bindSeg('segLevel', (v) => (S.level = v));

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
  cancelAnimationFrame(radiusRaf);
  radiusRaf = requestAnimationFrame(() => mapApi.setZone(currentZone()));
});
$('radius').addEventListener('change', () => {
  persist();
  mapApi.setZone(currentZone(), { fit: true });
});

// ------------------------------------------------- Choix sur la carte (modes)
const HINTS = {
  start: 'Touche la carte pour placer le départ',
  end: "Touche la carte pour placer l'arrivée",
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
  if (mode === 'start') {
    S.start = p;
    persist();
    leaveMode();
    refreshForm();
    refreshMapOverlays({ fit: true });
  } else if (mode === 'end') {
    S.end = p;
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
  } else if (!S.start && !variants.length) {
    // Confort : un premier appui sur la carte sans départ le définit.
    S.start = p;
    persist();
    refreshForm();
    refreshMapOverlays({ fit: true });
  }
});

$('btnStartMap').addEventListener('click', () => enterMode('start'));
$('btnEndMap').addEventListener('click', () => enterMode('end'));
$('btnRect').addEventListener('click', () => enterMode('rect1'));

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
              ? 'Autorisation de localisation refusée. Active-la dans les réglages du navigateur.'
              : 'Position introuvable. Va à l’extérieur ou réessaie.'
          )
        ),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 30000 }
    );
  });
}
async function useLocation(asStart) {
  toast('Recherche de ta position…', { ms: 20000 });
  try {
    const p = await locate();
    $('toast').hidden = true;
    mapApi.setMe(p, p.accuracy);
    if (asStart) {
      S.start = { lat: p.lat, lon: p.lon };
      persist();
      refreshForm();
      refreshMapOverlays({ fit: true });
    } else {
      mapApi.flyTo(p, 15);
    }
  } catch (e) {
    toast(e.message, { err: true, ms: 6000 });
  }
}
$('btnStartGps').addEventListener('click', () => useLocation(true));
$('btnLocate').addEventListener('click', () => useLocation(false));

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
  $('viewProgress').hidden = name !== 'progress';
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
  const zone = currentZone();
  if (!S.start) return 'Choisis d’abord un point de départ (bouton « Ma position » ou « Sur la carte »).';
  if (S.zoneKind === 'rect' && !S.rect) return 'Dessine le rectangle de la zone.';
  if (S.distMin > S.distMax) return 'La distance minimale dépasse la distance maximale.';
  if (!inZone(zone, S.start)) return 'Le point de départ doit se trouver dans la zone.';
  if (S.type === 'ab') {
    if (!S.end) return 'Choisis le point d’arrivée.';
    if (!inZone(zone, S.end)) return 'L’arrivée est hors de la zone : agrandis la zone ou déplace l’arrivée.';
  } else if (zoneTooSmall(zone, S.start, ((S.distMin + S.distMax) / 2) * 1000, S.type)) {
    return 'La zone est trop petite pour cette distance : agrandis-la ou réduis la distance.';
  }
  return '';
}

async function generate() {
  formError('');
  const err = validate();
  if (err) {
    showView('form');
    formError(err);
    return;
  }
  const zone = currentZone();
  abortCtl = new AbortController();
  // On repart du dernier profil qui a fonctionné (évite un appel inutile à chaque génération).
  const profiles = S.profile
    ? [S.profile, ...DEFAULT_PROFILES.filter((p) => p !== S.profile)]
    : DEFAULT_PROFILES;
  const client = createBRouterClient({
    baseUrl: S.brouterUrl || DEFAULT_BROUTER_URL,
    profiles,
    signal: abortCtl.signal,
  });
  showView('progress');
  $('barFill').style.width = '4%';
  $('progressText').textContent = 'Préparation…';
  mapApi.clearRoutes();
  variants = [];
  selectedId = null;

  const count = S.type === 'ab' ? 3 : 4;
  try {
    const { routes, errors } = await generateRoutes(client, {
      type: S.type,
      start: S.start,
      end: S.end,
      zone,
      distMin: S.distMin,
      distMax: S.distMax,
      ascMin: S.ascMin,
      ascMax: S.ascMax,
      level: S.level,
      count,
      signal: abortCtl.signal,
      onProgress: ({ done, total }) => {
        $('barFill').style.width = `${Math.max(4, (done / total) * 100)}%`;
        $('progressText').textContent =
          done >= total ? 'Finalisation…' : `${done} variante${done > 1 ? 's' : ''} calculée${done > 1 ? 's' : ''} sur ${total}…`;
      },
    });
    if (routes.length) {
      S.profile = client.profile;
      persist();
    }
    if (!routes.length) {
      showView('form');
      formError(
        errors.length
          ? explainError(errors[0])
          : 'Aucun itinéraire trouvé dans cette zone avec ces contraintes. Essaie une zone plus grande ou une distance plus courte.'
      );
      return;
    }
    // Les mieux calées sur la distance visée d'abord.
    const target = ((S.distMin + S.distMax) / 2) * 1000;
    routes.sort((a, b) => Math.abs(a.distance - target) - Math.abs(b.distance - target));
    routes.forEach((r, i) => (r.id = i + 1));
    variants = routes;
    showResults();
  } catch (e) {
    if (e && e.name === 'AbortError') {
      showView('form');
      return;
    }
    showView('form');
    formError(explainError(e));
  } finally {
    abortCtl = null;
  }
}

$('btnGenerate').addEventListener('click', generate);
$('btnRegen').addEventListener('click', generate);
$('btnCancel').addEventListener('click', () => abortCtl && abortCtl.abort());
$('btnBack').addEventListener('click', () => {
  // On retire les anciens tracés de la carte pour ne pas les confondre avec une nouvelle zone.
  mapApi.clearRoutes();
  clearProfileCursor();
  variants = [];
  selectedId = null;
  showView('form');
});

// ------------------------------------------------------------------- Résultats
const TYPE_NAMES = { loop: 'Boucle', 'out-back': 'Aller-retour', ab: 'Trajet A → B' };

function showResults() {
  showView('results');
  setSheet('half');
  renderList();
  select(variants[0].id, { fit: true });
}

function renderList() {
  const ul = $('routeList');
  ul.innerHTML = '';
  variants.forEach((v, i) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.dataset.id = v.id;
    li.setAttribute('aria-selected', String(v.id === selectedId));
    li.innerHTML = `
      <span class="swatch" style="background:${ROUTE_COLORS[i % ROUTE_COLORS.length]}"></span>
      <div class="main">
        <b>Variante ${v.id} · ${formatKm(v.distance)}</b>
        <span>D+ ${v.ascent} m · ${formatDuration(v.duration)}</span>
      </div>
      ${v.flags.length ? '<span class="warn" aria-label="Hors contraintes">⚠</span>' : ''}`;
    li.addEventListener('click', () => select(v.id));
    ul.appendChild(li);
  });
}

function select(id, { fit = false } = {}) {
  selectedId = id;
  const v = variants.find((x) => x.id === id);
  mapApi.setRoutes(variants, id, (pickedId) => select(pickedId));
  if (fit) mapApi.fitRoutes(variants);
  document.querySelectorAll('#routeList li').forEach((li) => {
    li.setAttribute('aria-selected', String(Number(li.dataset.id) === id));
  });
  renderDetail(v);
}

function renderDetail(v) {
  const box = $('detail');
  const color = ROUTE_COLORS[(v.id - 1) % ROUTE_COLORS.length];
  box.innerHTML = `
    <div class="stats">
      <div class="stat"><b>${formatKm(v.distance)}</b><span>distance</span></div>
      <div class="stat"><b>+${v.ascent} m</b><span>dénivelé +</span></div>
      <div class="stat"><b>−${v.descent} m</b><span>dénivelé −</span></div>
      <div class="stat"><b>${formatDuration(v.duration)}</b><span>durée</span></div>
    </div>
    ${v.flags.map((f) => `<p class="note">⚠ ${f}</p>`).join('')}
    <p class="profile-title">Profil altimétrique — touche le graphique pour suivre le tracé</p>
    <canvas id="profile" class="profile"></canvas>`;
  clearProfileCursor();
  // Le canvas doit être dans le DOM visible pour mesurer sa taille.
  requestAnimationFrame(() => {
    clearProfileCursor = drawProfile($('profile'), v.coords, {
      color,
      onHover: (i) => mapApi.setHover(i == null ? null : v.coords[i]),
    });
  });
}

const selectedVariant = () => variants.find((x) => x.id === selectedId);
$('btnDownload').addEventListener('click', () => selectedVariant() && downloadGpx(selectedVariant()));
$('btnShare').addEventListener('click', () => selectedVariant() && shareGpx(selectedVariant()));

// ------------------------------------------------------------------------ GPX
function makeGpx(v) {
  const today = new Date();
  const dateFr = today.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
  const name = `${TYPE_NAMES[v.type]} ${Math.round(v.distance / 1000)} km – ${dateFr}`;
  const first = v.coords[0];
  const last = v.coords[v.coords.length - 1];
  const waypoints = [];
  if (v.type === 'ab') {
    waypoints.push({ ...first, name: 'Départ', sym: 'Flag, Green' });
    waypoints.push({ ...last, name: 'Arrivée', sym: 'Flag, Red' });
  } else if (v.type === 'out-back') {
    waypoints.push({ ...first, name: 'Départ / Arrivée', sym: 'Flag, Green' });
    const turn = v.waypoints[0];
    if (turn) waypoints.push({ ...turn, name: 'Demi-tour', sym: 'Flag, Blue' });
  } else {
    waypoints.push({ ...first, name: 'Départ / Arrivée', sym: 'Flag, Green' });
  }
  const desc =
    `${formatKm(v.distance)}, D+ ${v.ascent} m, D- ${v.descent} m, ` +
    `durée estimée ${formatDuration(v.duration)} (${LEVELS[S.level].label.toLowerCase()}). ` +
    'Généré par Rando Calme — données © OpenStreetMap.';
  const xml = buildGpx({ name, desc, coords: v.coords, waypoints, time: today });
  const stamp = today.toISOString().slice(0, 10);
  return { xml, name, filename: gpxFileName(`${TYPE_NAMES[v.type]} ${Math.round(v.distance / 1000)} km ${stamp} v${v.id}`) };
}

// Dans l'APK, la WebView expose window.AndroidBridge (enregistrement et partage natifs).
const nativeBridge = typeof window.AndroidBridge !== 'undefined' ? window.AndroidBridge : null;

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
refreshMapOverlays({ fit: !S.view && !!S.start });
showView('form');

if (!nativeBridge && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
