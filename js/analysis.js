// Analyse d'un tracé : revêtement, tranquillité (fréquentation estimée) à partir des tags OSM par
// tronçon que BRouter renvoie (champ `messages`). Aucune requête supplémentaire.
import { distance } from './geo.js';

/** « highway=track surface=gravel … » → objet. Les relations de randonnée sont regroupées dans `routes`. */
export function parseWayTags(str) {
  const w = { routes: [] };
  for (const kv of String(str || '').split(' ')) {
    const i = kv.indexOf('=');
    if (i < 1) continue;
    const k = kv.slice(0, i);
    const v = kv.slice(i + 1);
    if (k.startsWith('route_hiking_') || k.startsWith('route_foot_')) {
      if (v === 'yes') w.routes.push(k.replace(/^route_(hiking|foot)_/, ''));
    } else w[k] = v;
  }
  return w;
}

/**
 * Rattache à chaque point du tracé les tags du tronçon qui y arrive (propriété `w`).
 * `rows` = lignes de `properties.messages` sans l'en-tête ; chaque ligne se termine sur un point du tracé.
 */
export function attachWays(coords, rows) {
  let start = 0;
  const near = (a, b) => Math.abs(a - b) < 3e-6;
  for (const r of rows) {
    const lon = Number(r[0]) / 1e6;
    const lat = Number(r[1]) / 1e6;
    let k = -1;
    for (let i = start; i < coords.length; i++) {
      if (near(coords[i].lon, lon) && near(coords[i].lat, lat)) {
        k = i;
        break;
      }
    }
    if (k < 0) continue; // ligne sans point correspondant : on ignore
    const w = parseWayTags(r[9]);
    for (let i = start; i <= k; i++) coords[i].w = w;
    start = k + 1;
  }
  for (let i = start; i < coords.length; i++) coords[i].w = coords[start - 1] ? coords[start - 1].w : undefined;
  // Combler d'éventuels trous au début
  const first = coords.find((c) => c.w);
  if (first) for (const c of coords) if (!c.w) c.w = first.w;
  return coords;
}

// ------------------------------------------------------------------ Revêtement

const HARD = new Set(['asphalt', 'paved', 'concrete', 'paving_stones', 'cobblestone', 'sett', 'bricks', 'chipseal']);
const STABLE = new Set(['compacted', 'fine_gravel', 'gravel', 'pebblestone', 'unpaved', 'grass_paver']);
const SOIL = new Set(['ground', 'dirt', 'earth', 'grass', 'mud', 'sand', 'clay']);
const PATHS = new Set(['path', 'footway', 'bridleway', 'steps']);
const BAD_SMOOTH = new Set(['very_bad', 'horrible', 'very_horrible', 'impassable']);

const memo = new WeakMap();

/**
 * Classe un tronçon : { cls: 'hard' | 'stable' | 'soil' | 'other', est: revêtement estimé, mud: risque de boue }.
 * Sans tag `surface`, on estime d'après tracktype puis highway (et on le signale).
 */
export function classifySurface(w) {
  if (!w) return { cls: 'other', est: true, mud: false };
  if (memo.has(w)) return memo.get(w);
  let cls;
  let est = false;
  const s = w.surface;
  if (s) {
    if (HARD.has(s)) cls = 'hard';
    else if (STABLE.has(s)) cls = 'stable';
    else if (SOIL.has(s)) cls = 'soil';
    else cls = 'other'; // wood, metal, ice, snow…
  } else {
    est = true;
    const t = w.tracktype;
    const hw = w.highway;
    if (t === 'grade1') cls = 'hard';
    else if (t === 'grade2') cls = 'stable';
    else if (t === 'grade3') cls = 'stable';
    else if (t === 'grade4' || t === 'grade5') cls = 'soil';
    else if (hw === 'steps') cls = 'other';
    else if (hw === 'path' || hw === 'footway' || hw === 'bridleway') cls = 'soil';
    else if (hw === 'track') cls = 'soil';
    else if (hw) cls = 'hard'; // route, rue, chemin de service, piste cyclable…
    else cls = 'other';
  }
  const mud = s === 'mud' || w.tracktype === 'grade5' || BAD_SMOOTH.has(w.smoothness);
  const out = { cls, est, mud };
  memo.set(w, out);
  return out;
}

// ------------------------------------------------------------------ Tranquillité

const BASE_CALM = {
  motorway: 0, motorway_link: 0, trunk: 0, trunk_link: 0,
  primary: 5, primary_link: 8, secondary: 15, secondary_link: 18,
  tertiary: 35, tertiary_link: 38, unclassified: 62, residential: 45, living_street: 55,
  road: 50, service: 72, pedestrian: 60, cycleway: 68,
  track: 86, path: 92, footway: 82, bridleway: 90, steps: 85,
};

/** Score de calme 0–100 d'un tronçon (100 = très peu fréquenté). */
export function calmScore(w) {
  if (!w || !w.highway) return 50;
  let s = BASE_CALM[w.highway] ?? 50;
  if (['tertiary', 'tertiary_link', 'secondary', 'primary', 'unclassified'].includes(w.highway)) {
    if (w.sidewalk === 'none' || w.sidewalk === 'no') s -= 6; // route sans trottoir : piéton exposé
  }
  // Itinéraires balisés très fréquentés (GR, grandes randonnées) : pénalité ; locaux : neutre.
  if (w.routes.includes('iwn') || w.routes.includes('nwn')) s -= 22;
  else if (w.routes.includes('rwn')) s -= 12;
  return Math.max(0, Math.min(100, s));
}

export const CALM_THRESHOLD = 60;

/** Couleur d'un score de calme : vert (très calme) → rouge (fréquenté). */
export function calmColor(score) {
  const t = Math.max(0, Math.min(1, score / 100));
  const hue = Math.round(120 * t); // 0 = rouge, 120 = vert
  return `hsl(${hue}, 72%, ${t > 0.5 ? 34 : 42}%)`;
}

// ------------------------------------------------------------------ Synthèse d'un tracé

/**
 * Renvoie null si le tracé n'a pas de tags de tronçon, sinon :
 * { calm, calmShare, surf:{hard,stable,soil,other}(parts 0–1), estimated, pathShare, bitumeShare,
 *   mudShare, calmByPoint:[score], clsByPoint:[cls] }
 */
export function analyzeRoute(coords) {
  if (!coords || coords.length < 2 || !coords.some((c) => c.w)) return null;
  const surf = { hard: 0, stable: 0, soil: 0, other: 0 };
  let total = 0;
  let calmSum = 0;
  let calmLen = 0;
  let est = 0;
  let paths = 0;
  let mud = 0;
  const calmByPoint = new Array(coords.length);
  const clsByPoint = new Array(coords.length);
  calmByPoint[0] = calmScore(coords[0].w);
  clsByPoint[0] = classifySurface(coords[0].w).cls;
  for (let i = 1; i < coords.length; i++) {
    const w = coords[i].w;
    const len = distance(coords[i - 1], coords[i]);
    const c = classifySurface(w);
    const cs = calmScore(w);
    calmByPoint[i] = cs;
    clsByPoint[i] = c.cls;
    total += len;
    surf[c.cls] += len;
    if (c.est) est += len;
    if (w && PATHS.has(w.highway)) paths += len;
    if (c.mud) mud += len;
    calmSum += cs * len;
    if (cs >= CALM_THRESHOLD) calmLen += len;
  }
  if (!total) return null;
  return {
    calm: Math.round(calmSum / total),
    calmShare: calmLen / total,
    surf: { hard: surf.hard / total, stable: surf.stable / total, soil: surf.soil / total, other: surf.other / total },
    estimated: est / total,
    pathShare: paths / total,
    bitumeShare: surf.hard / total,
    mudShare: mud / total,
    calmByPoint,
    clsByPoint,
  };
}
