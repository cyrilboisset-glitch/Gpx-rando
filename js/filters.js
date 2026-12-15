// Tri et filtres des itinéraires proposés (fonctions pures, testées).
import { riskOf } from './weather.js';

export const ASC_UNLIMITED = 2100;
export const ALL_TYPES = ['loop', 'out-back', 'ab', 'custom'];

export const DEFAULT_FILTERS = {
  sort: 'rel',
  types: [...ALL_TYPES],
  calm: 0, // calme minimum (0-90)
  asph: 100, // part de bitume maximum (%)
  soil: 100, // part de terre maximum (%)
  asc: ASC_UNLIMITED, // D+ maximum (m)
  dry: false, // sans pluie ni orage
};

/** Résumé météo d'un itinéraire, ou null tant que la prévision n'est pas chargée. */
export function wxStats(v) {
  const ws = v && v.wx && v.wx.ws;
  if (!ws || !ws.length) return null;
  const ok = ws.filter((w) => w.ok !== false);
  if (!ok.length) return null;
  const risk = Math.max(...ok.map((w) => riskOf(w)));
  const rain = Math.max(...ok.map((w) => w.rain ?? 0));
  const gust = Math.max(...ok.map((w) => w.gust ?? w.wind ?? 0));
  const storm = ok.some((w) => (w.code ?? 0) >= 95 || (w.cape ?? 0) >= 1000);
  const wet = rain >= 0.3 || storm;
  return { risk, rain, gust, storm, wet, level: storm || risk >= 70 ? 'bad' : wet || gust >= 50 || risk >= 35 ? 'warn' : 'ok' };
}

export function wxBadge(v) {
  const s = wxStats(v);
  if (!s) return null;
  if (s.storm) return { label: 'Orage', level: 'bad' };
  if (s.rain >= 2) return { label: 'Pluie', level: 'bad' };
  if (s.rain >= 0.3) return { label: 'Averses', level: 'warn' };
  if (s.gust >= 50) return { label: 'Vent fort', level: s.gust >= 70 ? 'bad' : 'warn' };
  return { label: 'Sec', level: 'ok' };
}

const hard = (v) => (v.analysis ? v.analysis.surf.hard : null);
const soil = (v) => (v.analysis ? v.analysis.surf.soil : null);

export function passes(v, f) {
  if (!f.types.includes(v.type)) return false;
  if (f.asc < ASC_UNLIMITED && v.ascent > f.asc) return false;
  const a = v.analysis;
  if (a) {
    if (a.calm < f.calm) return false;
    if (hard(v) * 100 > f.asph + 0.5) return false;
    if (soil(v) * 100 > f.soil + 0.5) return false;
  }
  if (f.dry) {
    const s = wxStats(v);
    if (s && s.wet) return false; // météo inconnue : on garde (on ne peut pas juger)
  }
  return true;
}

export const filterVariants = (list, f) => list.filter((v) => passes(v, f));

/** Écart à la distance visée ; les parcours « hors critères » passent après, mes tracés avant. */
export function relevance(v, target) {
  if (v.type === 'custom') return -1e9;
  const gap = v.type === 'ab' ? 0.5 * Math.abs(v.distance - target) : Math.abs(v.distance - target);
  return gap + (v.flags && v.flags.length ? 1e6 : 0);
}

const missingLast = (x, dir = 1) => (x == null ? Infinity : dir * x);

export function sortVariants(list, sort, target) {
  const key = {
    rel: (v) => relevance(v, target),
    dist: (v) => v.distance,
    asc: (v) => v.ascent,
    calm: (v) => (v.analysis ? -v.analysis.calm : Infinity),
    asph: (v) => missingLast(hard(v)),
    soil: (v) => missingLast(soil(v)),
    wx: (v) => { const s = wxStats(v); return s ? s.risk : Infinity; },
  }[sort] || ((v) => relevance(v, target));
  return list
    .map((v, i) => ({ v, i, k: key(v) }))
    .sort((a, b) => (a.k === b.k ? a.i - b.i : a.k < b.k ? -1 : 1))
    .map((x) => x.v);
}

export function activeFilterCount(f) {
  const d = DEFAULT_FILTERS;
  return (
    (f.types.length !== d.types.length ? 1 : 0) +
    (f.calm > d.calm ? 1 : 0) +
    (f.asph < d.asph ? 1 : 0) +
    (f.soil < d.soil ? 1 : 0) +
    (f.asc < d.asc ? 1 : 0) +
    (f.dry ? 1 : 0)
  );
}
