// Navigation sur une trace : accroche la position GPS au tracé, distance et D+ restants,
// heure d'arrivée, détection de sortie de tracé et d'arrivée. Fonctions pures, testées.
import { bearing, cumulativeDistances, distance, estimateDuration } from './geo.js';

const M_LAT = 110540;
const M_LON = 111320;

/** Trace prête pour la navigation : distances et D+ cumulés à chaque point. */
export function buildTrack(coords) {
  const cum = cumulativeDistances(coords);
  const asc = new Array(coords.length).fill(0);
  let ref = null;
  let up = 0;
  for (let i = 0; i < coords.length; i++) {
    const e = coords[i].ele;
    if (typeof e === 'number' && !Number.isNaN(e)) {
      if (ref === null) ref = e;
      else if (e - ref >= 3) {
        up += e - ref;
        ref = e;
      } else if (ref - e >= 3) ref = e;
    }
    asc[i] = up;
  }
  return { pts: coords, cum, asc, total: cum[cum.length - 1] || 0, ascTotal: asc[asc.length - 1] || 0 };
}

/** Projette p sur le segment [a, b] (plan local, mètres) : { t (0-1), dist (m) }. */
export function projectOnSegment(p, a, b) {
  const k = Math.cos((a.lat * Math.PI) / 180) * M_LON;
  const bx = (b.lon - a.lon) * k;
  const by = (b.lat - a.lat) * M_LAT;
  const px = (p.lon - a.lon) * k;
  const py = (p.lat - a.lat) * M_LAT;
  const len2 = bx * bx + by * by;
  const t = len2 > 0 ? Math.min(1, Math.max(0, (px * bx + py * by) / len2)) : 0;
  return { t, dist: Math.hypot(px - t * bx, py - t * by) };
}

function search(track, pos, lo, hi, prevAlong = null) {
  const cands = [];
  let min = Infinity;
  for (let i = lo; i < hi; i++) {
    const pr = projectOnSegment(pos, track.pts[i], track.pts[i + 1]);
    cands.push({ seg: i, t: pr.t, dist: pr.dist });
    if (pr.dist < min) min = pr.dist;
  }
  if (!cands.length) return null;
  if (prevAlong === null) return cands.find((c) => c.dist === min);
  // Tracé qui repasse au même endroit : parmi les candidats à égalité (à quelques mètres près),
  // on prend le plus proche de la position précédente, en favorisant l'avant.
  let best = null;
  let bestCost = Infinity;
  for (const c of cands) {
    if (c.dist > min + 8) continue;
    const along = track.cum[c.seg] + (track.cum[c.seg + 1] - track.cum[c.seg]) * c.t;
    const d = along - prevAlong;
    const cost = c.dist * 0.3 + (d >= 0 ? d : -d * 1.5);
    if (cost < bestCost) {
      bestCost = cost;
      best = c;
    }
  }
  return best;
}

/**
 * Accroche la position au tracé. Avec `prev` (résultat précédent) on cherche surtout vers l'avant :
 * un aller-retour ou une boucle qui repasse au même endroit ne fait pas sauter la position.
 * Retourne { along (m depuis le départ), dist (m au tracé), seg, t, ele }.
 */
export function matchPosition(track, pos, prev = null, { window = 700, back = 80, lost = 60 } = {}) {
  const n = track.pts.length;
  if (n < 2) return null;
  let m = null;
  if (prev) {
    let lo = prev.seg;
    while (lo > 0 && track.cum[lo] > prev.along - back) lo--;
    let hi = prev.seg + 1;
    while (hi < n - 1 && track.cum[hi] < prev.along + window) hi++;
    m = search(track, pos, lo, Math.min(hi, n - 1), prev.along);
    if (m.dist > lost) {
      // Loin du tracé : peut-être un raccourci, on regarde partout et on se raccroche si c'est nettement mieux.
      const g = search(track, pos, 0, n - 1);
      if (g.dist + 25 < m.dist) m = g;
    }
  } else {
    m = search(track, pos, 0, n - 1);
  }
  const a = track.pts[m.seg];
  const b = track.pts[m.seg + 1];
  const segLen = track.cum[m.seg + 1] - track.cum[m.seg];
  const ele = typeof a.ele === 'number' && typeof b.ele === 'number' ? a.ele + (b.ele - a.ele) * m.t : null;
  return {
    seg: m.seg,
    t: m.t,
    dist: m.dist,
    along: track.cum[m.seg] + segLen * m.t,
    asc: track.asc[m.seg] + (track.asc[m.seg + 1] - track.asc[m.seg]) * m.t,
    ele,
    point: { lat: a.lat + (b.lat - a.lat) * m.t, lon: a.lon + (b.lon - a.lon) * m.t },
  };
}

/**
 * Suivi en continu. `update({lat, lon, accuracy, ts})` retourne l'état à afficher :
 * { along, remaining, done, progress, ascRemaining, etaSec, dist, off, weak, arrived, rejoin }.
 * Sortie de tracé : plus de `offM` mètres (et plus que l'imprécision du GPS) sur `needFixes` positions
 * de suite ; retour dès qu'on repasse à moins de 70 % du seuil. Positions trop imprécises ignorées.
 */
export function createNavTracker(track, { level = 'moyen', offM = 40, needFixes = 3, weakM = 80, arriveM = 40 } = {}) {
  let prev = null;
  let offCount = 0;
  let off = false;
  let arrived = false;
  const end = track.pts[track.pts.length - 1];
  return {
    get arrived() {
      return arrived;
    },
    update(pos) {
      const weak = typeof pos.accuracy === 'number' && pos.accuracy > weakM;
      const m = matchPosition(track, pos, prev);
      if (!m) return null;
      if (!weak) {
        prev = m;
        const limit = Math.max(offM, Math.min(pos.accuracy || 0, weakM));
        if (m.dist > limit) {
          offCount++;
          if (offCount >= needFixes) off = true;
        } else if (m.dist <= limit * 0.7) {
          offCount = 0;
          off = false;
        }
      }
      const remaining = Math.max(0, track.total - m.along);
      const ascRemaining = Math.max(0, track.ascTotal - m.asc);
      const dEnd = distance(pos, end);
      if (!arrived && remaining <= arriveM + 10 && dEnd <= arriveM + (pos.accuracy || 0) && m.along > track.total * 0.5) arrived = true;
      return {
        along: m.along,
        done: m.along,
        remaining,
        progress: track.total ? Math.min(1, m.along / track.total) : 0,
        ascRemaining: Math.round(ascRemaining),
        etaSec: estimateDuration(remaining, ascRemaining, level),
        dist: m.dist,
        ele: m.ele,
        off,
        weak,
        arrived,
        point: m.point,
        rejoin: off ? { dist: m.dist, bearing: bearing(pos, m.point) } : null,
      };
    },
  };
}
