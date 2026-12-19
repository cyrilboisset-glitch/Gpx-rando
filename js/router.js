// Client BRouter + génération d'itinéraires (boucle, aller-retour, A → B).
// Le client est injectable (fetch / client factice) pour les tests.
import {
  ascentDescent,
  destination,
  distance,
  estimateDuration,
  inZone,
  nogosAlong,
  outsideFraction,
  overlapFraction,
  pathLength,
  removeSpurs,
  rayExit,
  isDuplicate,
} from './geo.js';
import { analyzeRoute, attachWays } from './analysis.js';

export const DEFAULT_BROUTER_URL = 'https://brouter.de/brouter';

// Profils tentés dans l'ordre (le serveur public n'a pas forcément tous les profils).
// Étape 2 : remplacé par un profil « rando calme » personnalisé.
export const DEFAULT_PROFILES = ['hiking-mountain', 'hiking-beta', 'trekking'];

// Facteur de détour moyen d'un tracé à pied par rapport à la ligne droite.
const DETOUR = 1.3;

export class RouteError extends Error {
  constructor(message, { status = 0, code = 'unknown' } = {}) {
    super(message);
    this.name = 'RouteError';
    this.status = status;
    this.code = code;
  }
}

/** Traduit un message d'erreur BRouter en français. */
export function explainError(err) {
  if (!(err instanceof RouteError)) return err.message || String(err);
  switch (err.code) {
    case 'island':
      return 'Point inaccessible à pied (zone isolée du réseau de chemins). Déplace le point.';
    case 'nodata':
      return 'Pas de données de routage pour cette région sur le serveur BRouter.';
    case 'noprofile':
      return 'Profil de routage introuvable sur le serveur BRouter.';
    case 'network':
      return 'Serveur de routage injoignable. Vérifie ta connexion.';
    case 'busy':
      return 'Serveur de routage saturé, réessaie dans un instant.';
    case 'timeout':
      return 'Le serveur de routage a mis trop de temps (relief difficile ou serveur chargé). Réessaie, ou réduis la distance.';
    case 'noroute':
      return 'Aucun itinéraire trouvé entre ces points.';
    default:
      return `Erreur de routage : ${err.message}`;
  }
}

function classify(status, text) {
  const t = text.toLowerCase();
  if (t.includes('retry later') || t.includes('too many requests')) return 'busy';
  if (t.includes('island')) return 'island';
  if (t.includes('watchdog') || t.includes('timeout') || t.includes('timed out')) return 'timeout';
  if (t.includes('datafile') || t.includes('.rd5') || (t.includes('not found') && t.includes('data')))
    return 'nodata';
  if (t.includes('profile')) return 'noprofile';
  if (status === 429 || status === 503) return 'busy';
  if (t.includes('no route') || t.includes('not found')) return 'noroute';
  return 'unknown';
}

/**
 * Crée un client BRouter.
 * route(waypoints, alt) → { coords:[{lat,lon,ele}], distance(m), ascent, descent }
 */
export function createBRouterClient({
  baseUrl = DEFAULT_BROUTER_URL,
  profiles = DEFAULT_PROFILES,
  fetchImpl = (...a) => fetch(...a),
  signal,
  retries = 3,
  retryDelay = 2000,
} = {}) {
  let profileIdx = 0;
  const sleep = (ms) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      if (signal) {
        signal.addEventListener('abort', () => {
          clearTimeout(t);
          reject(Object.assign(new Error('abort'), { name: 'AbortError' }));
        }, { once: true });
      }
    });

  // Le serveur public tue parfois une requête (watchdog) ou sature : on relance après une pause.
  async function withRetry(waypoints, alt, profile, nogos) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(waypoints, alt, profile, nogos);
      } catch (e) {
        const transient = e instanceof RouteError && (e.code === 'timeout' || e.code === 'busy');
        if (!transient || attempt >= retries) throw e;
        await sleep(retryDelay * (attempt + 1));
      }
    }
  }

  async function once(waypoints, alt, profile, nogos) {
    const lonlats = waypoints.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join('|');
    const url = `${baseUrl}?lonlats=${lonlats}&profile=${encodeURIComponent(profile)}&alternativeidx=${alt}&format=geojson${nogosParam(nogos)}`;
    let res;
    try {
      res = await fetchImpl(url, { signal });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      throw new RouteError('réseau', { code: 'network' });
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 300);
      throw new RouteError(text || `HTTP ${res.status}`, {
        status: res.status,
        code: classify(res.status, text),
      });
    }
    // Réponse coupée ou page d'erreur HTML du serveur public : passager, on relance au lieu de compter un échec définitif.
    let json;
    try {
      json = await res.json();
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      throw new RouteError('réponse illisible', { code: 'busy' });
    }
    const feat = json && json.features && json.features[0];
    if (!feat || !feat.geometry) throw new RouteError('réponse vide', { code: 'noroute' });
    const coords = feat.geometry.coordinates.map((c) => ({
      lon: c[0],
      lat: c[1],
      ele: c.length > 2 ? Number(c[2]) : undefined,
    }));
    // Tags OSM par tronçon (revêtement, type de voie, itinéraires balisés) pour l'analyse.
    const rows = feat.properties && feat.properties.messages;
    if (Array.isArray(rows) && rows.length > 1) attachWays(coords, rows.slice(1));
    return coords;
  }

  return {
    get profile() {
      return profiles[Math.min(profileIdx, profiles.length - 1)];
    },
    async route(waypoints, alt = 0, { nogos } = {}) {
      let lastErr;
      for (;;) {
        const idx = profileIdx;
        if (idx >= profiles.length) throw lastErr || new RouteError('aucun profil', { code: 'noprofile' });
        try {
          const coords = await withRetry(waypoints, alt, profiles[idx], nogos);
          const { ascent, descent } = ascentDescent(coords);
          return { coords, distance: lengthOf(coords), ascent, descent };
        } catch (e) {
          lastErr = e;
          // Profil inconnu : on passe au suivant (une seule fois même si plusieurs requêtes
          // en parallèle ont échoué). Toute autre erreur est remontée.
          if (!(e instanceof RouteError && e.code === 'noprofile')) throw e;
          if (profileIdx === idx) profileIdx = idx + 1;
        }
      }
    },
  };
}

/** Paramètre BRouter `nogos=lon,lat,rayon|…` (zones à ne pas traverser). */
function nogosParam(nogos) {
  if (!nogos || !nogos.length) return '';
  return '&nogos=' + nogos.map((c) => `${c.lon.toFixed(5)},${c.lat.toFixed(5)},${Math.round(c.radius)}`).join('|');
}

function lengthOf(coords) {
  let t = 0;
  for (let i = 1; i < coords.length; i++) t += distance(coords[i - 1], coords[i]);
  return t;
}

// ---------------------------------------------------------------- Générateurs

const wrap360 = (a) => ((a % 360) + 360) % 360;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/**
 * Oriente un tracé vers l'intérieur de la zone : si la direction demandée sort trop vite de la zone
 * (départ près du bord), on tourne par pas de 45° jusqu'à trouver assez de place.
 */
export function steer(zone, start, brg, need) {
  let best = brg;
  let bestRoom = rayExit(zone, start, brg);
  if (bestRoom >= need) return brg;
  for (const off of [45, -45, 90, -90, 135, -135, 180]) {
    const b = wrap360(brg + off);
    const room = rayExit(zone, start, b);
    if (room >= need) return b;
    if (room > bestRoom) {
      best = b;
      bestRoom = room;
    }
  }
  return best;
}

/** Ramène un point dans la zone en le rapprochant du départ. */
function pullIntoZone(zone, start, p) {
  let q = p;
  for (let i = 0; i < 12 && !inZone(zone, q); i++) {
    q = { lat: start.lat + (q.lat - start.lat) * 0.85, lon: start.lon + (q.lon - start.lon) * 0.85 };
  }
  return q;
}

/** Waypoints d'une boucle : cercle de diamètre `diam` passant par le départ. */
export function loopWaypoints(start, brg, diam, wobble = [0, 0, 0], stretch = 1) {
  const r = diam / 2;
  const centre = destination(start, brg, r);
  const a0 = wrap360(brg + 180); // direction centre → départ
  // `stretch` allonge la boucle dans la direction du départ (> 1) ou l'élargit (< 1) : formes variées.
  return [100, 180, 260].map((off, i) => {
    const ang = wrap360(a0 + off);
    const along = Math.abs(Math.cos(((ang - brg) * Math.PI) / 180)); // 1 = dans l'axe
    return destination(centre, ang, r * (1 + wobble[i]) * (1 + (stretch - 1) * along));
  });
}

/** Retire les branches en aller-retour d'un tracé et recalcule distance / dénivelé. */
export function cleanRoute(input) {
  // D+ / D- et distance toujours présents (un tracé assemblé en deux temps n'en a pas encore).
  const r = input.ascent === undefined
    ? { ...input, ...ascentDescent(input.coords), distance: input.distance ?? pathLength(input.coords) }
    : input;
  const { coords, removed } = removeSpurs(r.coords);
  if (!removed) return { ...r, spurs: 0 };
  // Tracé quasi entièrement « replié » (aller-retour complet) : ce n'est pas une branche, on le laisse
  // tel quel pour que le contrôle de recouvrement le rejette ou le recalcule.
  if (pathLength(coords) < 0.5 * pathLength(r.coords)) return { ...r, spurs: 0 };
  const { ascent, descent } = ascentDescent(coords);
  return { ...r, coords, distance: pathLength(coords), ascent, descent, spurs: removed };
}

/** Une vraie boucle ne repasse (presque) jamais au même endroit : au-delà, c'est un « têtard ». */
export const MAX_LOOP_OVERLAP = 0.08;

/**
 * Une boucle dans la direction `brg`.
 *  1. tracé direct départ → p1 → p2 → p3 → départ ;
 *  2. s'il repasse par les mêmes chemins (têtard), on le recalcule en deux temps : l'aller
 *     (départ → p1 → p2), puis le retour (p2 → p3 → départ) avec interdiction de reprendre l'aller.
 * On ajuste le diamètre pour viser la distance cible tout en restant dans la zone.
 * Retourne { coords, distance, ascent, descent, waypoints, overlap } ou null.
 */
export async function buildLoop(client, {
  start, zone, target, brg, rng = Math.random, tolerance = 0.15,
  maxOverlap = MAX_LOOP_OVERLAP, maxRelError = MAX_REL_ERROR, attempts = 3, variety = 0, win,
}) {
  const wobble = [0, 1, 2].map(() => (rng() - 0.5) * (0.24 + variety * 0.3));
  const stretch = 1 + (rng() - 0.5) * variety * 1.2; // variety 0 = cercle régulier
  brg = steer(zone, start, brg, target / (Math.PI * DETOUR) / 0.85);
  const room = rayExit(zone, start, brg);
  const cap = room * 0.85;
  let diam = Math.min(target / (Math.PI * DETOUR), cap);
  if (diam < 300) return null;

  let best = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const wps = loopWaypoints(start, brg, diam, wobble, stretch).map((p) => pullIntoZone(zone, start, p));
    let r = cleanRoute(await client.route([start, ...wps, start]));
    const hope = hopelessOf(r, win);
    if (hope) return hope; // D+ hors de portée ici : on ne dépense pas d'autres appels sur ce départ
    let overlap = overlapFraction(r.coords);
    if (overlap > maxOverlap) {
      const r2 = await twoStageLoop(client, start, wps);
      if (r2) {
        const o2 = overlapFraction(r2.coords);
        if (o2 < overlap || (o2 <= maxOverlap && overlap > maxOverlap)) {
          r = r2;
          overlap = o2;
        }
      }
    }
    // Le tracé réel peut déborder légèrement de la zone (tolérance de 150 m).
    const out = outsideFraction(zone, r.coords, 150);
    if (out > 0.02) {
      diam *= 0.8;
      continue;
    }
    if (overlap > maxOverlap) {
      // Toujours un têtard : on change la forme (diamètre) avant d'abandonner ce départ.
      diam *= attempt % 2 ? 1.25 : 0.8;
      continue;
    }
    const rel = Math.abs(r.distance - target) / target;
    if (!best || rel < best.rel) best = { ...r, waypoints: wps, rel, overlap };
    if (rel <= tolerance) break;
    diam = Math.min(diam * clamp(target / r.distance, 0.6, 1.6), cap);
  }
  return acceptable(best, maxRelError);
}

/** Aller (départ → p1 → p2) puis retour (p2 → p3 → départ) sans reprendre l'aller. */
async function twoStageLoop(client, start, wps) {
  const [p1, p2, p3] = wps;
  let out;
  try {
    out = await client.route([start, p1, p2]);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    return null;
  }
  const nogos = nogosAlong(out.coords, { keep: [start, p2] });
  let back;
  try {
    back = await client.route([p2, p3, start], 0, { nogos });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    // Pas d'autre chemin de retour que l'aller : ce départ ne permet pas de vraie boucle ici.
    if (e instanceof RouteError && ['network', 'nodata', 'noprofile'].includes(e.code)) throw e;
    return null;
  }
  return cleanRoute({ coords: out.coords.concat(back.coords.slice(1)), distance: out.distance + back.distance });
}

/**
 * Un départ est-il sans espoir côté D+ ? Le D+ croît à peu près avec la distance : si, même ramené à la
 * distance minimale demandée, le tracé dépasse nettement le D+ maximum (ou si, à la distance maximale, il
 * reste très en dessous du D+ minimum), inutile de payer d'autres appels de routage sur ce départ.
 * Marges larges (15 % / 40 %) : on n'abandonne que les cas évidents, et ça ne produit jamais de parcours
 * hors critères, seulement moins d'essais.
 */
export function ascentHopeless(r, { distMin, distMax, ascMin = 0, ascMax = Infinity } = {}) {
  if (!r || !(r.distance > 0) || typeof r.ascent !== 'number' || !Number.isFinite(distMin)) return null;
  const perM = r.ascent / r.distance;
  if (Number.isFinite(ascMax) && perM * distMin * 1000 > ascMax * 1.15) return 'high';
  if (ascMin > 0 && Number.isFinite(distMax) && perM * distMax * 1000 < ascMin * 0.6) return 'low';
  return null;
}
const hopelessOf = (r, win) => {
  const h = win && ascentHopeless(r, win);
  return h ? { hopeless: h } : null;
};

/** Écarte les tracés très éloignés de la distance visée (départ mal situé sur le réseau, etc.). */
const MAX_REL_ERROR = 0.4;
const acceptable = (best, max = MAX_REL_ERROR) => (best && best.rel <= max ? best : null);

/** Un aller-retour dans la direction `brg`. */
export async function buildOutAndBack(client, { start, zone, target, brg, tolerance = 0.15, maxRelError = MAX_REL_ERROR, attempts = 3, win }) {
  const half = target / 2;
  brg = steer(zone, start, brg, half / DETOUR / 0.92);
  const room = rayExit(zone, start, brg);
  const cap = room * 0.92;
  let d = Math.min(half / DETOUR, cap);
  if (d < 200) return null;

  let best = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const turn = destination(start, brg, d);
    const r = await client.route([start, turn]);
    // Aller-retour : le D+ total est celui de l'aller + celui du retour (≈ somme des deux sens).
    const hope = hopelessOf({ distance: r.distance * 2, ascent: r.ascent + r.descent }, win);
    if (hope) return hope;
    const out = outsideFraction(zone, r.coords, 150);
    if (out > 0.02) {
      d *= 0.8;
      continue;
    }
    const rel = Math.abs(r.distance - half) / half;
    if (!best || rel < best.rel) best = { ...r, turn: r.coords[r.coords.length - 1], rel };
    if (rel <= tolerance) break;
    d = Math.min(d * clamp(half / r.distance, 0.6, 1.6), cap);
  }
  if (!acceptable(best, maxRelError)) return null;
  const back = best.coords.slice(0, -1).reverse();
  const coords = best.coords.concat(back);
  const { ascent, descent } = ascentDescent(coords);
  return {
    coords,
    distance: best.distance * 2,
    ascent,
    descent,
    waypoints: [best.turn],
  };
}

/** Un trajet A → B : B est choisi automatiquement dans la direction `brg`. */
export async function buildAB(client, { start, zone, target, brg, tolerance = 0.2, maxRelError = MAX_REL_ERROR, attempts = 3, win }) {
  brg = steer(zone, start, brg, target / DETOUR / 0.92);
  const room = rayExit(zone, start, brg);
  const cap = room * 0.92;
  let d = Math.min(target / DETOUR, cap);
  if (d < 300) return null;

  let best = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const end = pullIntoZone(zone, start, destination(start, brg, d));
    const r = cleanRoute(await client.route([start, end]));
    const hope = hopelessOf(r, win);
    if (hope) return hope;
    const out = outsideFraction(zone, r.coords, 150);
    if (out > 0.02) {
      d *= 0.8;
      continue;
    }
    const rel = Math.abs(r.distance - target) / target;
    if (!best || rel < best.rel) best = { ...r, rel };
    if (rel <= tolerance) break;
    d = Math.min(d * clamp(target / r.distance, 0.6, 1.6), cap);
  }
  return acceptable(best, maxRelError);
}

export const TYPE_BUILDERS = { loop: buildLoop, 'out-back': buildOutAndBack, ab: buildAB };

const RETRY_NEXT_START = ['island', 'noroute'];

/**
 * Trouve automatiquement des itinéraires dans la zone.
 *
 * - `types`   : sous-ensemble de ['loop', 'out-back', 'ab'] (cases cochées simultanément)
 * - `starts`  : points de départ possibles [{lat, lon, label?, name?}] — un seul si le départ est imposé
 * - `count`   : nombre total de propositions visées, réparties entre les types
 *
 * Chaque variante : { id, type, start, startLabel, coords, distance, ascent, descent,
 *                     duration, waypoints[], }. `onRoute(v)` est appelé dès qu'une
 * variante est prête (affichage progressif).
 */
export async function generateRoutes(client, opts) {
  const {
    types = ['loop'],
    starts,
    zone,
    distMin,
    distMax,
    ascMin = 0,
    ascMax = Infinity,
    minCalm = 0, // part minimale de chemins calmes (0-1) ; en dessous, le parcours est rejeté
    level = 'moyen',
    count = 8,
    concurrency = 2, // le serveur public tue les requêtes quand on le charge trop
    rng = Math.random,
    onProgress = () => {},
    onRoute = () => {},
    existing = [], // tracés déjà affichés : on n'en redonne pas de quasi identiques
    idStart = 1,
    signal,
    // Recherche insistante : on enchaîne les rondes (nouveaux départs, nouvelles directions) tant qu'il
    // n'y a pas de résultat, ou jusqu'à `count`. Les critères restent exactement les mêmes.
    persist = null, // { nextStarts(round, dead) → départs, maxMs, stagnationRounds, haveBase }
  } = opts;
  if (!starts || !starts.length) throw new RouteError('aucun point de départ', { code: 'nostart' });
  const target = ((distMin + distMax) / 2) * 1000;
  const results = [];
  const errors = [];

  const push = (r, extra) => {
    const type = extra.type;
    const v = {
      id: idStart + results.length,
      coords: r.coords,
      distance: r.distance,
      ascent: r.ascent,
      descent: r.descent,
      duration: estimateDuration(r.distance, r.ascent, level),
      waypoints: r.waypoints || [],
      flags: [],
      analysis: analyzeRoute(r.coords),
      ...extra,
    };
    // Règle absolue : jamais d'itinéraire hors des critères demandés (distance, D+, calme).
    const why = outOfCriteria(v, { distMin, distMax, ascMin, ascMax, minCalm });
    if (why) {
      stats.rejected[why]++;
      return null;
    }
    results.push(v);
    onRoute(v);
    return v;
  };

  // Bilan des essais : sert à expliquer à l'utilisateur pourquoi rien n'est sorti.
  const stats = { tried: 0, duplicates: 0, noLoop: 0, tooFar: 0, overloaded: 0, offline: 0, isolated: 0, other: 0, retried: false, hopeless: { high: 0, low: 0 }, stoppedEarly: null, rejected: { distance: 0, ascent: 0, calm: 0 } };
  // Fenêtre de distance acceptée, en relatif : sert à régler la précision des constructeurs.
  const relWin = Math.max(0.05, (distMax - distMin) / (distMin + distMax));
  let fatal = false;
  let netFails = 0;
  let roundBoost = 0; // les rondes suivantes varient davantage la forme des boucles
  const dead = new Set(); // départs sans espoir côté D+ (inutile d'y revenir)
  const hl = new Map();
  const startKey = (s) => `${s.lat.toFixed(4)},${s.lon.toFixed(4)}`;
  const pause = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });

  const classifyFail = (e) => {
    if (!(e instanceof RouteError)) return 'other';
    if (['timeout', 'busy'].includes(e.code)) return 'overloaded';
    if (e.code === 'network') return 'offline';
    if (['island', 'noroute'].includes(e.code)) return 'isolated';
    return 'other';
  };

  // Presque tous les départs essayés sont hors de portée côté D+ : inutile d'insister (et d'attendre des minutes).
  const systemicAscent = () => {
    if (persist) return false; // en mode insistant, on ne renonce jamais de soi-même
    if (stats.stoppedEarly) return true;
    if (results.length) return false;
    const n = stats.hopeless.high + stats.hopeless.low;
    if (n >= 8 && n >= stats.tried * 0.75) stats.stoppedEarly = stats.hopeless.high >= stats.hopeless.low ? 'ascent-high' : 'ascent-low';
    return Boolean(stats.stoppedEarly);
  };

  /** Une passe de calcul. Les critères restent les mêmes à chaque passe. */
  const pass = async (nJobs, list = starts) => {
    const base = rng() * 360;
    const order = shuffleStarts(list, rng);
    const jobs = Array.from({ length: nJobs }, (_, i) => ({
      type: types[i % types.length],
      startIdx: i % order.length,
      brg: wrap360(base + i * 137.5 + (rng() - 0.5) * 20), // angle d'or : directions bien réparties
    }));
    const extra = { maxRelError: relWin, tolerance: Math.min(0.15, Math.max(0.03, relWin * 0.8)), attempts: 4, win: { distMin, distMax, ascMin, ascMax } };
    let next = 0;
    onProgress({ done: results.length, total: count, tried: stats.tried });

    const worker = async () => {
      while (!fatal && !(signal && signal.aborted) && results.length < count) {
        const i = next++;
        if (i >= nJobs) return;
        const job = jobs[i];
        const build = TYPE_BUILDERS[job.type];
        // Départ inadapté, serveur saturé, coupure passagère : on tente un autre départ (3 au plus).
        for (let k = 0; k < Math.min(3, order.length); k++) {
          const s = order[(job.startIdx + k) % order.length];
          stats.tried++;
          try {
            // Plus on a déjà essayé, plus les formes de boucles sont variées.
            const variety = Math.min(1, 0.35 + (i / Math.max(1, count)) * 0.4 + roundBoost);
            const r = await build(client, { start: s, zone, target, brg: wrap360(job.brg + k * 40), rng, variety, ...extra });
            if (r && r.hopeless) {
              stats.hopeless[r.hopeless]++;
              const key = startKey(s);
              hl.set(key, (hl.get(key) || 0) + 1);
              if (hl.get(key) >= 2) dead.add(key);
              if (systemicAscent()) break;
              continue; // D+ hors de portée depuis ce départ : un autre départ sera peut-être moins raide
            }
            if (r && (results.some((x) => isDuplicate(r.coords, x.coords)) || existing.some((c) => isDuplicate(r.coords, c)))) {
              stats.duplicates++; // quasi identique à une variante déjà trouvée : on tente un autre départ / sens
              continue;
            }
            if (r && results.length >= count) break; // un autre calcul parallèle a déjà comblé le quota
            if (r) {
              netFails = 0;
              if (push(r, { type: job.type, start: { lat: s.lat, lon: s.lon }, startLabel: labelOf(s), bearing: Math.round(job.brg), overlap: r.overlap })) break;
              continue; // hors critères : on essaie un autre départ / sens
            }
            stats.noLoop++;
          } catch (e) {
            if (e && e.name === 'AbortError') throw e;
            const kind = classifyFail(e);
            stats[kind]++;
            if (e instanceof RouteError && ['nodata', 'noprofile'].includes(e.code)) {
              errors.push(e);
              fatal = true;
              break;
            }
            if (kind === 'offline' && ++netFails >= 4) {
              if (persist) {
                // Pas de réseau (tunnel, veille…) : on attend son retour au lieu d'abandonner.
                stats.waiting = true;
                onProgress({ done: results.length, total: count, tried: stats.tried, waiting: true });
                await pause(15000);
                stats.waiting = false;
                netFails = 0;
                continue;
              }
              errors.push(e);
              fatal = true;
              break;
            }
            if (k < Math.min(3, order.length) - 1) continue; // il reste un autre départ à essayer
            errors.push(e);
          }
        }
        onProgress({ done: Math.min(results.length, count), total: count, tried: stats.tried, round: stats.rounds, hopeHigh: stats.hopeless.high });
        if (systemicAscent()) return;
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, nJobs) }, worker));
  };

  await pass(Math.ceil(count * 2));
  if (!persist) {
    // Presque rien : une 2e passe avec d'autres directions, mais les mêmes critères.
    if (results.length < Math.min(2, count) && !fatal && !stats.stoppedEarly && !(signal && signal.aborted)) {
      stats.retried = true;
      await pass(Math.ceil(count * 1.4));
    }
    return { routes: results, errors, stats };
  }

  // Rondes successives : nouveaux départs, directions et formes, jusqu'à avoir `count` itinéraires.
  const t0 = Date.now();
  const maxMs = persist.maxMs ?? 3 * 3600 * 1000;
  const maxStale = persist.stagnationRounds ?? 4;
  let stale = 0;
  let round = 0;
  while (results.length < count && !fatal && !(signal && signal.aborted)) {
    if (Date.now() - t0 > maxMs) {
      stats.timedOut = true;
      break;
    }
    // Déjà quelque chose (ou « plus d'itinéraires » sur une liste existante) : on s'arrête quand plus rien de neuf ne sort.
    if ((results.length || persist.haveBase) && stale >= maxStale) {
      stats.stalled = true;
      break;
    }
    round++;
    stats.rounds = round;
    roundBoost = Math.min(0.4, round * 0.08);
    let list = starts;
    if (persist.nextStarts) {
      try {
        const l = await persist.nextStarts(round, dead);
        if (l && l.length) list = l;
      } catch { /* on garde les départs actuels */ }
    }
    onProgress({ done: results.length, total: count, tried: stats.tried, round, hopeHigh: stats.hopeless.high });
    const before = results.length;
    const over = stats.overloaded;
    await pass(Math.max(6, count), list);
    stale = results.length > before ? 0 : stale + 1;
    // Serveur saturé : on le laisse respirer, de plus en plus longtemps. Ronde sans résultat : petite pause
    // aussi, pour ne pas marteler le serveur public (ni la batterie) pendant des heures.
    if (stats.overloaded > over) await pause(Math.min(60000, 5000 * round));
    else if (stale > 0) await pause(Math.min(30000, (persist.pauseMs ?? 3000) * stale));
  }
  return { routes: results, errors, stats };
}

/**
 * Un parcours respecte-t-il les critères ? Retourne null s'il les respecte, sinon la raison
 * ('distance' | 'ascent' | 'calm'). Pas de tolérance : la fourchette demandée est la règle.
 */
export function outOfCriteria(v, { distMin, distMax, ascMin = 0, ascMax = Infinity, minCalm = 0 }) {
  const km = v.distance / 1000;
  if (km < distMin - 1e-9 || km > distMax + 1e-9) return 'distance';
  if (v.ascent < ascMin || v.ascent > ascMax) return 'ascent';
  if (minCalm > 0 && v.analysis && v.analysis.calmShare + 1e-9 < minCalm) return 'calm';
  return null;
}

/** Message clair quand aucun itinéraire n'a pu être calculé. */
export function explainEmpty(stats, errors = []) {
  if (stats && stats.timedOut) {
    return `Aucun itinéraire trouvé après 3 h de recherche (${stats.tried} départs essayés). Assouplis un critère : D+ maximum, distance, tranquillité, ou agrandis la zone.`;
  }
  if (stats && stats.stoppedEarly === 'ascent-high') {
    return `Recherche arrêtée : sur ${stats.tried} départs essayés, ${stats.hopeless.high} sont trop raides pour le D+ maximum demandé. Augmente le D+ maximum ou réduis la distance, ou choisis une zone moins montagneuse.`;
  }
  if (stats && stats.stoppedEarly === 'ascent-low') {
    return `Recherche arrêtée : sur ${stats.tried} départs essayés, ${stats.hopeless.low} sont trop plats pour le D+ minimum demandé. Baisse le D+ minimum ou allonge la distance, ou choisis une zone plus vallonnée.`;
  }
  if (stats && stats.tried) {
    if (stats.offline >= stats.noLoop && stats.offline > stats.overloaded) return explainError(errors[0] || new RouteError('', { code: 'network' }));
    const rjAll = stats.rejected ? stats.rejected.distance + stats.rejected.ascent + stats.rejected.calm : 0;
    if (stats.overloaded > 0 && stats.overloaded >= Math.max(stats.noLoop, stats.isolated, rjAll)) {
      return `Le serveur de routage est saturé (${stats.overloaded} essais refusés sur ${stats.tried}). Réessaie dans une minute, ou réduis la distance.`;
    }
    const rj = stats.rejected || { distance: 0, ascent: 0, calm: 0 };
    const rejected = rj.distance + rj.ascent + rj.calm;
    if (rejected && rejected >= (stats.noLoop || 0)) {
      const why = [];
      if (rj.distance) why.push(`${rj.distance} hors de la distance demandée`);
      if (rj.ascent) why.push(`${rj.ascent} hors de la fourchette de D+`);
      if (rj.calm) why.push(`${rj.calm} pas assez calmes`);
      return `Aucun itinéraire ne respecte tes critères : ${rejected} parcours calculés puis écartés (${why.join(', ')}). Élargis la fourchette de distance ou de D+, baisse la tranquillité, ou agrandis la zone.`;
    }
    const parts = [];
    if (stats.noLoop) parts.push(`${stats.noLoop} départs sans parcours convenable`);
    if (stats.isolated) parts.push(`${stats.isolated} départs hors du réseau de chemins`);
    if (stats.overloaded) parts.push(`${stats.overloaded} essais refusés par le serveur`);
    return `Aucun itinéraire trouvé : ${parts.join(', ')} (sur ${stats.tried} essais). Essaie un rayon plus grand, une distance plus courte, ou « Aller-retour ».`;
  }
  return errors.length ? explainError(errors[0]) : 'Aucun itinéraire trouvé dans cette zone avec ces contraintes. Essaie une zone plus grande ou une distance plus courte.';
}

function shuffleStarts(starts, rng) {
  const a = starts.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function labelOf(s) {
  // « Parking du Lac » reste tel quel ; « Les Granges » devient « Hameau Les Granges ».
  if (s.name && s.label) {
    return s.name.toLowerCase().includes(s.label.toLowerCase().split(' ')[0]) ? s.name : `${s.label} ${s.name}`;
  }
  return s.name || s.label || '';
}

/**
 * La zone est-elle trop petite pour la distance voulue ? (vrai si AUCUN des types cochés ne tient)
 * Le point de départ étant libre, on suppose le meilleur cas : départ au centre pour une boucle,
 * départ au bord pour un aller-retour ou un A → B.
 */
export function zoneTooSmall(zone, center, target, types) {
  if (!zone) return false;
  let room = 0;
  for (let b = 0; b < 360; b += 45) room = Math.max(room, rayExit(zone, center, b));
  const fits = {
    loop: target / (Math.PI * DETOUR) <= room * 0.85,
    'out-back': target / 2 / DETOUR <= room * 2 * 0.9,
    ab: target / DETOUR <= room * 2 * 0.9,
  };
  return !types.some((t) => fits[t]);
}
