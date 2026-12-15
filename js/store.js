// Réglages persistants (localStorage).
const KEY = 'rando-calme:v1';

export const DEFAULTS = {
  version: 2,
  center: null, // centre de la zone circulaire {lat, lon}
  start: null, // départ imposé (facultatif) {lat, lon}
  types: ['loop', 'out-back'], // cases cochées : loop | out-back | ab
  count: 8, // nombre de propositions visées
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
    const saved = raw ? JSON.parse(raw) : {};
    // Migration (v1) : l'ancien « départ » servait de centre de zone ; il n'est plus imposé.
    if (!saved.version) {
      if (saved.start && !saved.center) saved.center = saved.start;
      delete saved.start;
      delete saved.end;
      delete saved.type;
    }
    return { ...DEFAULTS, ...saved, version: 2 };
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
