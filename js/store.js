// Réglages persistants (localStorage).
const KEY = 'rando-calme:v1';

export const DEFAULTS = {
  start: null, // {lat, lon}
  end: null, // {lat, lon}
  type: 'loop', // loop | out-back | ab
  zoneKind: 'circle', // circle | rect
  radiusKm: 8,
  rect: null, // {south, west, north, east}
  distMin: 10,
  distMax: 15,
  ascMin: 0,
  ascMax: 800,
  level: 'moyen',
  layer: 'topo',
  brouterUrl: '',
  profile: '', // dernier profil BRouter ayant répondu
  view: null, // {lat, lon, zoom}
};

export function loadSettings() {
  try {
    const raw = localStorage.getItem(KEY);
    return { ...DEFAULTS, ...(raw ? JSON.parse(raw) : {}) };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* stockage plein ou indisponible : on ignore */
  }
}
