// Altimétrie : profil via l'API altimétrique de l'IGN (Géoplateforme, France), repli sur les altitudes
// de BRouter (MNT mondial) hors couverture ou en cas d'échec. Pentes et tronçons raides.
import { ascentDescent, cumulativeDistances, resample } from './geo.js';

const IGN = 'https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevation.json';
export const STEEP = 15; // % : tronçon raide
export const VERY_STEEP = 25;

/** Altitudes IGN (m) pour une liste de points ; null là où l'IGN n'a pas de donnée. */
export async function ignElevations(pts, { fetchImpl = (...a) => fetch(...a), signal, chunk = 120 } = {}) {
  const out = new Array(pts.length).fill(null);
  const jobs = [];
  for (let s = 0; s < pts.length; s += chunk) {
    const part = pts.slice(s, s + chunk);
    const url = `${IGN}?lon=${part.map((p) => p.lon.toFixed(5)).join('|')}&lat=${part.map((p) => p.lat.toFixed(5)).join('|')}` +
      '&resource=ign_rge_alti_wld&zonly=true';
    jobs.push(
      (async () => {
        const res = await fetchImpl(url, { signal });
        if (!res.ok) throw new Error(`IGN ${res.status}`);
        const j = await res.json();
        const z = j.elevations || [];
        part.forEach((_, i) => {
          const v = Number(z[i]);
          out[s + i] = Number.isFinite(v) && v > -500 ? v : null; // -99999 = hors couverture
        });
      })()
    );
  }
  await Promise.all(jobs);
  return out;
}

/** Pentes (%) sur ±50 m, sur un tracé rééchantillonné à 25 m. */
export function slopeStats(coords) {
  const rs = resample(coords, 25).filter((p) => typeof p.ele === 'number');
  if (rs.length < 6) return { maxSlope: 0, steepShare: 0, steepKm: 0, series: [] };
  const series = rs.map((p, i) => {
    const a = rs[Math.max(0, i - 2)];
    const b = rs[Math.min(rs.length - 1, i + 2)];
    const d = b.s - a.s;
    return { km: p.s / 1000, slope: d > 0 ? ((b.ele - a.ele) / d) * 100 : 0 };
  });
  const total = rs[rs.length - 1].s || 1;
  let steep = 0;
  let max = 0;
  for (let i = 1; i < series.length; i++) {
    const s = Math.abs(series[i].slope);
    if (s > max) max = s;
    if (s >= STEEP) steep += rs[i].s - rs[i - 1].s;
  }
  return { maxSlope: Math.round(max), steepShare: steep / total, steepKm: steep / 1000, series };
}

/**
 * Remplace les altitudes du tracé par celles de l'IGN (échantillonnées tous les 25 m puis interpolées).
 * Retourne { coords, ascent, descent, source: 'IGN' | 'mixte' } ou lève si tout échoue.
 */
export async function refineWithIgn(coords, opts = {}) {
  const step = 25;
  const rs = resample(coords, step);
  const z = await ignElevations(rs, opts);
  const valid = z.filter((v) => v !== null).length;
  if (valid < rs.length * 0.5) throw new Error('altimétrie IGN indisponible ici');
  // Trous éventuels : on garde l'altitude du routage pour ces points.
  const e = z.map((v, i) => (v === null ? (typeof rs[i].ele === 'number' ? rs[i].ele : null) : v));
  const cum = cumulativeDistances(coords);
  const out = coords.map((c, k) => {
    const s = cum[k];
    const i = Math.min(Math.floor(s / step), rs.length - 2);
    const a = e[i];
    const b = e[i + 1];
    if (a === null || b === null || a === undefined || b === undefined) return c;
    const t = Math.max(0, Math.min(1, (s - i * step) / step));
    return { ...c, ele: a + (b - a) * t };
  });
  const { ascent, descent } = ascentDescent(out);
  return { coords: out, ascent, descent, source: valid === rs.length ? 'IGN' : 'IGN + MNT' };
}
