// Outils géographiques purs (sans DOM) — testables sous Node.
// Convention : un point est { lat, lon, ele? } (degrés, mètres).

const R_EARTH = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

/** Distance orthodromique en mètres. */
export function distance(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Cap initial de a vers b, en degrés [0, 360[. */
export function bearing(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x =
    Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) -
    Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

/** Point atteint en partant de p, cap `brg` (degrés), sur `dist` mètres. */
export function destination(p, brg, dist) {
  const d = dist / R_EARTH;
  const b = rad(brg);
  const lat1 = rad(p.lat);
  const lon1 = rad(p.lon);
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b)
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(b) * Math.sin(d) * Math.cos(lat1),
      Math.cos(d) - Math.sin(lat1) * Math.sin(lat2)
    );
  return { lat: deg(lat2), lon: ((deg(lon2) + 540) % 360) - 180 };
}

/** Longueur d'une polyligne en mètres. */
export function pathLength(pts) {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += distance(pts[i - 1], pts[i]);
  return total;
}

/** Distances cumulées (m) depuis le début, une valeur par point. */
export function cumulativeDistances(pts) {
  const out = new Array(pts.length);
  let total = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i > 0) total += distance(pts[i - 1], pts[i]);
    out[i] = total;
  }
  return out;
}

/**
 * Dénivelé positif / négatif avec hystérésis : une variation n'est comptée
 * que si elle dépasse `threshold` mètres (filtre le bruit du MNT).
 */
export function ascentDescent(pts, threshold = 3) {
  let ascent = 0;
  let descent = 0;
  let ref = null;
  for (const p of pts) {
    if (typeof p.ele !== 'number' || Number.isNaN(p.ele)) continue;
    if (ref === null) {
      ref = p.ele;
      continue;
    }
    const diff = p.ele - ref;
    if (diff >= threshold) {
      ascent += diff;
      ref = p.ele;
    } else if (diff <= -threshold) {
      descent -= diff;
      ref = p.ele;
    }
  }
  return { ascent: Math.round(ascent), descent: Math.round(descent) };
}

/** Altitudes min / max d'un tracé (ou null si aucune altitude). */
export function elevationRange(pts) {
  let min = Infinity;
  let max = -Infinity;
  for (const p of pts) {
    if (typeof p.ele !== 'number' || Number.isNaN(p.ele)) continue;
    if (p.ele < min) min = p.ele;
    if (p.ele > max) max = p.ele;
  }
  return min === Infinity ? null : { min, max };
}

// ---------------------------------------------------------------- Zones
// Zone cercle : { kind: 'circle', center: {lat, lon}, radius }   (rayon en m)
// Zone rectangle : { kind: 'rect', south, west, north, east }

const M_PER_DEG_LAT = (Math.PI / 180) * R_EARTH;

/** Le point est-il dans la zone (avec une tolérance en mètres) ? */
export function inZone(zone, p, tol = 0) {
  if (!zone) return true;
  if (zone.kind === 'circle') {
    return distance(zone.center, p) <= zone.radius + tol;
  }
  const dLat = tol / M_PER_DEG_LAT;
  const dLon = tol / (M_PER_DEG_LAT * Math.max(0.01, Math.cos(rad(p.lat))));
  return (
    p.lat >= zone.south - dLat &&
    p.lat <= zone.north + dLat &&
    p.lon >= zone.west - dLon &&
    p.lon <= zone.east + dLon
  );
}

/** Part (0..1) des points situés hors de la zone. */
export function outsideFraction(zone, pts, tol = 0) {
  if (!zone || pts.length === 0) return 0;
  let out = 0;
  for (const p of pts) if (!inZone(zone, p, tol)) out++;
  return out / pts.length;
}

/** Distance (m) parcourue depuis `from`, dans la direction `brg`, avant de sortir de la zone. */
export function rayExit(zone, from, brg, maxDist = 150000, step = 100) {
  if (!zone) return maxDist;
  for (let d = step; d <= maxDist; d += step) {
    if (!inZone(zone, destination(from, brg, d))) return d - step;
  }
  return maxDist;
}

/** Emprise [[sud, ouest], [nord, est]] d'une zone (format Leaflet). */
export function zoneBounds(zone) {
  if (zone.kind === 'rect') {
    return [
      [zone.south, zone.west],
      [zone.north, zone.east],
    ];
  }
  const n = destination(zone.center, 0, zone.radius);
  const s = destination(zone.center, 180, zone.radius);
  const e = destination(zone.center, 90, zone.radius);
  const w = destination(zone.center, 270, zone.radius);
  return [
    [s.lat, w.lon],
    [n.lat, e.lon],
  ];
}

/** Centre d'une zone. */
export function zoneCenter(zone) {
  return zone.kind === 'circle'
    ? zone.center
    : { lat: (zone.south + zone.north) / 2, lon: (zone.west + zone.east) / 2 };
}

/** Rectangle à partir de deux coins opposés. */
export function rectFromCorners(a, b) {
  return {
    kind: 'rect',
    south: Math.min(a.lat, b.lat),
    north: Math.max(a.lat, b.lat),
    west: Math.min(a.lon, b.lon),
    east: Math.max(a.lon, b.lon),
  };
}

/** Largeur et hauteur d'un rectangle, en mètres. */
export function rectSize(r) {
  const midLat = (r.south + r.north) / 2;
  return {
    width: distance({ lat: midLat, lon: r.west }, { lat: midLat, lon: r.east }),
    height: distance({ lat: r.south, lon: r.west }, { lat: r.north, lon: r.west }),
  };
}

// ---------------------------------------------------------- Simplification

/** Douglas-Peucker itératif (tolérance en mètres, projection locale équirectangulaire). */
export function simplify(pts, toleranceM) {
  if (pts.length <= 2) return pts.slice();
  const lat0 = rad(pts[0].lat);
  const kx = M_PER_DEG_LAT * Math.cos(lat0);
  const ky = M_PER_DEG_LAT;
  const xs = pts.map((p) => p.lon * kx);
  const ys = pts.map((p) => p.lat * ky);
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = 0;
    let idx = -1;
    const dx = xs[b] - xs[a];
    const dy = ys[b] - ys[a];
    const len2 = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      let t = len2 ? ((xs[i] - xs[a]) * dx + (ys[i] - ys[a]) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const px = xs[a] + t * dx;
      const py = ys[a] + t * dy;
      const d = Math.hypot(xs[i] - px, ys[i] - py);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > toleranceM && idx !== -1) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

// ------------------------------------------------------------- Recouvrement

/** Rééchantillonne un tracé tous les `step` mètres → [{lat, lon, s}] (s = distance cumulée). */
export function resample(pts, step = 20) {
  const out = [];
  let acc = 0;
  let nextAt = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i === 0) {
      out.push({ lat: pts[0].lat, lon: pts[0].lon, s: 0, w: pts[0].w, ...(typeof pts[0].ele === 'number' ? { ele: pts[0].ele } : {}) });
      nextAt = step;
      continue;
    }
    const seg = distance(pts[i - 1], pts[i]);
    while (seg > 0 && acc + seg >= nextAt) {
      const t = (nextAt - acc) / seg;
      const e1 = pts[i - 1].ele;
      const e2 = pts[i].ele;
      const q = {
        lat: pts[i - 1].lat + (pts[i].lat - pts[i - 1].lat) * t,
        lon: pts[i - 1].lon + (pts[i].lon - pts[i - 1].lon) * t,
        s: nextAt,
        w: pts[i].w, // tags du tronçon qui arrive au point suivant
      };
      if (typeof e1 === 'number' && typeof e2 === 'number') q.ele = e1 + (e2 - e1) * t;
      out.push(q);
      nextAt += step;
    }
    acc += seg;
  }
  return out;
}

/**
 * Part (0..1) du tracé qui repasse au même endroit qu'une portion éloignée de plus de `gap` mètres
 * le long du parcours. ~0 pour une vraie boucle, élevée pour un « têtard » ou un aller-retour.
 * Les abords du départ / de l'arrivée (`nearEnds` m) sont ignorés : on y passe forcément deux fois.
 */
export function overlapFraction(pts, { tol = 25, gap = 400, nearEnds = 150, step = 20 } = {}) {
  const rs = resample(pts, step);
  if (rs.length < 3) return 0;
  const lat0 = rs[0].lat;
  const kx = M_PER_DEG_LAT * Math.cos(rad(lat0));
  const X = rs.map((p) => p.lon * kx);
  const Y = rs.map((p) => p.lat * M_PER_DEG_LAT);
  const cell = tol;
  const grid = new Map();
  const key = (cx, cy) => cx * 100003 + cy;
  rs.forEach((_, i) => {
    const k = key(Math.floor(X[i] / cell), Math.floor(Y[i] / cell));
    (grid.get(k) || grid.set(k, []).get(k)).push(i);
  });
  const first = pts[0];
  const last = pts[pts.length - 1];
  let counted = 0;
  let over = 0;
  for (let i = 0; i < rs.length; i++) {
    if (distance(rs[i], first) < nearEnds || distance(rs[i], last) < nearEnds) continue;
    counted++;
    const cx = Math.floor(X[i] / cell);
    const cy = Math.floor(Y[i] / cell);
    let hit = false;
    for (let dx = -1; dx <= 1 && !hit; dx++) {
      for (let dy = -1; dy <= 1 && !hit; dy++) {
        const list = grid.get(key(cx + dx, cy + dy));
        if (!list) continue;
        for (const j of list) {
          if (Math.abs(rs[j].s - rs[i].s) > gap && Math.hypot(X[i] - X[j], Y[i] - Y[j]) <= tol) {
            hit = true;
            break;
          }
        }
      }
    }
    if (hit) over++;
  }
  return counted ? over / counted : 0;
}

/**
 * Supprime les « branches » : portions parcourues à l'aller puis au retour sur le même chemin
 * (antenne vers un point de passage en impasse). Le tracé est d'abord clairsemé (`spacing` m),
 * puis on annule tout retour sur ses pas d'au moins `confirm` points consécutifs (les épingles
 * à cheveux, dont les deux branches sont brèves, ne sont donc pas touchées).
 * Renvoie { coords, removed } (removed = longueur retirée en mètres, aller seul).
 */
export function removeSpurs(coords, { tol = 10, spacing = 8, confirm = 4 } = {}) {
  if (coords.length < 4) return { coords, removed: 0 };
  // Rééchantillonnage régulier : l'aller et le retour d'une même branche se retrouvent à moins de
  // `spacing` m l'un de l'autre quel que soit le décalage de phase.
  const thin = resample(coords, spacing);
  const lastC = coords[coords.length - 1];
  const tail = thin[thin.length - 1];
  if (distance(tail, lastC) > 1) thin.push({ lat: lastC.lat, lon: lastC.lon, w: lastC.w, ...(typeof lastC.ele === 'number' ? { ele: lastC.ele } : {}) });

  const out = [];
  let removed = 0;
  let inRetrace = false;
  const confirmed = (i, n) => {
    for (let m = 0; m < confirm; m++) {
      if (i + m >= thin.length || n - 2 - m < 0) return false;
      if (distance(thin[i + m], out[n - 2 - m]) > tol) return false;
    }
    return true;
  };
  for (let i = 0; i < thin.length; i++) {
    const p = thin[i];
    const n = out.length;
    const back = n >= 2 && distance(p, out[n - 2]) <= tol;
    if (back && (inRetrace || confirmed(i, n))) {
      removed += distance(out[n - 1], out[n - 2]);
      out.pop();
      inRetrace = true;
      continue;
    }
    inRetrace = false;
    out.push(p);
  }
  return removed > 0 ? { coords: out, removed } : { coords, removed: 0 };
}

/**
 * Zones d'exclusion (cercles) le long d'un tracé, pour interdire à BRouter de le reprendre.
 * Renvoie [{lat, lon, radius}] ; on saute les abords des points `keep` (départ, jonction).
 */
export function nogosAlong(pts, { step = 160, radius = 50, keep = [], keepRadius = 350, max = 45 } = {}) {
  let rs = resample(pts, step);
  rs = rs.filter((p) => !keep.some((k) => distance(p, k) < keepRadius));
  if (rs.length > max) {
    const f = rs.length / max;
    rs = Array.from({ length: max }, (_, i) => rs[Math.floor(i * f)]);
  }
  return rs.map((p) => ({ lat: p.lat, lon: p.lon, radius }));
}

// ------------------------------------------------------------- Durée & mise en forme

/**
 * Paramètres de marche par niveau : vitesse à plat (km/h) et vitesse
 * ascensionnelle (m/h) — règle de Naismith adaptée.
 */
export const LEVELS = {
  facile: { label: 'Facile', speed: 4.0, climb: 400 },
  moyen: { label: 'Moyen', speed: 4.5, climb: 500 },
  sportif: { label: 'Sportif', speed: 5.0, climb: 600 },
  montagne: { label: 'Montagne', speed: 4.0, climb: 450 },
};

/** Durée estimée en secondes. */
export function estimateDuration(distanceM, ascentM, levelKey = 'moyen') {
  const lv = LEVELS[levelKey] || LEVELS.moyen;
  const hours = distanceM / 1000 / lv.speed + ascentM / lv.climb;
  return Math.round(hours * 3600);
}

export function formatDuration(seconds) {
  const totalMin = Math.round(seconds / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`;
}

export function formatKm(meters, digits = 1) {
  return (meters / 1000).toFixed(digits).replace('.', ',') + ' km';
}

/**
 * Part (0–1) de la longueur de `a` qui passe à moins de `tol` m de `b`.
 * Sert à repérer les variantes quasi identiques (chevauchement > 80 %).
 */
export function sharedFraction(a, b, tol = 25) {
  if (a.length < 2 || !b.length) return 0;
  const cell = 0.0004; // ≈ 45 m
  const key = (p) => `${Math.round(p.lat / cell)},${Math.round(p.lon / cell)}`;
  const grid = new Map();
  for (const q of resample(b, 12)) {
    const k = key(q);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(q);
  }
  let near = 0;
  let total = 0;
  const ra = resample(a, 12);
  for (const p of ra) {
    total++;
    const cy = Math.round(p.lat / cell);
    const cx = Math.round(p.lon / cell);
    let hit = false;
    for (let dy = -1; dy <= 1 && !hit; dy++) {
      for (let dx = -1; dx <= 1 && !hit; dx++) {
        const cand = grid.get(`${cy + dy},${cx + dx}`);
        if (cand && cand.some((q) => distance(p, q) <= tol)) hit = true;
      }
    }
    if (hit) near++;
  }
  return total ? near / total : 0;
}

/** Deux tracés sont des doublons si l'un recouvre l'autre à plus de `limit`. */
export function isDuplicate(a, b, limit = 0.8) {
  return Math.max(sharedFraction(a, b), sharedFraction(b, a)) > limit;
}
