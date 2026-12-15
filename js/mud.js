// Indice de boue (0–100) d'après les 7 derniers jours (Open-Meteo : past_days) :
// pluie pondérée par l'ancienneté, séchage (soleil, vent, chaleur, humidité), humidité du sol,
// gel / dégel et fonte de neige.

/** Pluie cumulée sur 5 jours en dessous de laquelle on considère qu'il n'a pas plu (mm). */
export const DRY_MM = 1;

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const sum = (a) => a.reduce((s, x) => s + (x || 0), 0);
const mean = (a) => (a.length ? sum(a) / a.length : 0);

export const MUD_VARS = [
  'temperature_2m', 'precipitation', 'relative_humidity_2m', 'shortwave_radiation',
  'wind_speed_10m', 'snowfall', 'soil_moisture_0_to_7cm',
];

export function mudUrl(lat, lon) {
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}` +
    `&hourly=${MUD_VARS.join(',')}&past_days=7&forecast_days=1&timezone=auto`;
}

/** Réponse Open-Meteo (une position) → { times:[ms], temp, rain, hum, rad, wind, snow, soil } */
export function parseMudResponse(j) {
  const h = j && j.hourly;
  if (!h || !h.time) throw new Error('réponse météo vide');
  const off = (j.utc_offset_seconds || 0) * 1000;
  const times = h.time.map((t) => Date.parse(t + ':00Z') - off);
  const col = (k) => h[k] || h[Object.keys(h).find((x) => x.startsWith(k + '_'))] || times.map(() => null);
  return {
    times,
    temp: col('temperature_2m'),
    rain: col('precipitation'),
    hum: col('relative_humidity_2m'),
    rad: col('shortwave_radiation'),
    wind: col('wind_speed_10m'),
    snow: col('snowfall'),
    soil: col('soil_moisture_0_to_7cm'),
  };
}

/**
 * @param d  résultat de parseMudResponse
 * @param now  instant de référence (ms)
 * @returns { index, reason, hardShare (0–100 conseillé), wet, parts }
 */
export function mudIndex(d, now = Date.now()) {
  const DAY = 86400000;
  // Jours glissants de 24 h se terminant à « maintenant » : age 0 = dernières 24 h.
  const days = [];
  for (let a = 6; a >= 0; a--) {
    const end = now - a * DAY;
    const start = end - DAY;
    const idx = d.times.map((t, i) => (t > start && t <= end ? i : -1)).filter((i) => i >= 0);
    const pick = (arr) => idx.map((i) => arr[i]).filter((x) => x !== null && x !== undefined && !Number.isNaN(x));
    days.push({
      age: a,
      rain: sum(pick(d.rain)),
      snow: sum(pick(d.snow)),
      t: mean(pick(d.temp)),
      tmin: pick(d.temp).length ? Math.min(...pick(d.temp)) : 10,
      hum: mean(pick(d.hum)) || 70,
      rad: sum(pick(d.rad)) / 1000, // kWh/m²
      wind: mean(pick(d.wind)),
      n: idx.length,
    });
  }
  // Réserve d'eau en surface : la pluie la plus récente pèse le plus, l'ancienne s'évapore.
  let store = 0;
  for (const dy of days) {
    const dry = clamp(0.25 + dy.rad * 0.28 + Math.max(0, dy.t) * 0.05 + dy.wind * 0.012 - Math.max(0, dy.hum - 70) * 0.012, 0.15, 3.5);
    const keep = Math.exp(-(0.2 + dry * 0.12));
    store = store * keep + dy.rain - (dy.t < 0 ? 0 : dry * 0.25);
    if (store < 0) store = 0;
  }
  const rainIdx = 100 * (1 - Math.exp(-store / 18));

  const soil = d.soil.filter((x) => x !== null && x !== undefined);
  const lastSoil = soil.length ? mean(soil.slice(-6)) : null;
  const soilIdx = lastSoil === null ? null : clamp(((lastSoil - 0.18) / (0.42 - 0.18)) * 100, 0, 100);
  let index = soilIdx === null ? rainIdx : 0.6 * rainIdx + 0.4 * soilIdx;

  // Gel / dégel / neige
  const now0 = days[days.length - 1];
  const prev = days.slice(-3);
  const frozenNow = now0.t <= 0.5 && now0.tmin < -1;
  const wasFrozen = prev.some((x) => x.tmin < -1);
  const thaw = !frozenNow && wasFrozen && now0.t > 2;
  const snow = sum(days.slice(-3).map((x) => x.snow));
  let note = '';
  if (frozenNow) {
    index = Math.min(index, 25);
    note = 'sol gelé (peu de boue, mais verglas possible)';
  } else if (thaw) {
    index = Math.min(100, index + 22);
    note = 'dégel en cours : sol meuble';
  } else if (snow > 0.5 && now0.t > 1) {
    index = Math.min(100, index + 10);
    note = 'fonte de la neige récente';
  }
  index = Math.round(clamp(index, 0, 100));

  // Règle simple : pas une goutte en 5 jours → les chemins de terre sont praticables.
  // Exceptions : sol gelé / dégel / fonte de neige (le sol peut être meuble sans qu'il ait plu).
  const r5 = sum(days.slice(-5).map((x) => x.rain));
  const dry5 = r5 < DRY_MM && !thaw && !(snow > 0.5 && now0.t > 1) && days.slice(-5).every((x) => x.n >= 12);
  if (dry5 && !frozenNow) index = Math.min(index, 20);

  const r4 = sum(days.slice(-4).map((x) => x.rain));
  const r7 = sum(days.map((x) => x.rain));
  const used = r4 >= 1 ? [Math.round(r4), 4] : [Math.round(r7), 7];
  const rainTxt = dry5 ? 'Aucune pluie depuis 5 jours' : used[0] < 1 ? 'Presque pas de pluie depuis 7 jours' : `${used[0]} mm de pluie en ${used[1]} jours`;
  let verdict;
  if (dry5 && !frozenNow) verdict = 'chemins de terre praticables';
  else if (note.startsWith('sol gelé')) verdict = note;
  else if (index >= 70) verdict = 'sol détrempé, routes calmes et chemins stabilisés conseillés';
  else if (index >= 45) verdict = 'sol humide par endroits, privilégie les chemins stabilisés';
  else if (index >= 25) verdict = 'sol plutôt ressuyé, la plupart des chemins sont praticables';
  else verdict = 'sol sec, sentiers de terre praticables';
  const reason = `${rainTxt} : ${verdict}${note && !note.startsWith('sol gelé') ? ` (${note})` : ''}.`;

  return {
    index,
    reason,
    hardShare: dry5 && !frozenNow ? 0 : Math.round(clamp(index * 1.1 - 10, 0, 100)),
    wet: index >= 55,
    dry5,
    parts: { rain5: Math.round(r5 * 10) / 10, store: Math.round(store * 10) / 10, soil: lastSoil, rain4: Math.round(r4), rain7: Math.round(r7) },
  };
}
