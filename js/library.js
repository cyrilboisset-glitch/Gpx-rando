// Traces enregistrées dans l'appli : stockage IndexedDB (léger : liste ; lourd : points du tracé),
// conversion itinéraire ⇄ enregistrement, lecture d'un fichier GPX importé.
import { ascentDescent, estimateDuration, pathLength, simplify } from './geo.js';

// ------------------------------------------------------------------ Stockage
/** Stockage clé-valeur en mémoire (tests, ou IndexedDB indisponible). */
export function memoryBackend() {
  const stores = { meta: new Map(), data: new Map() };
  return {
    async get(s, id) {
      return stores[s].has(id) ? structuredClone(stores[s].get(id)) : null;
    },
    async put(s, rec) {
      stores[s].set(rec.id, structuredClone(rec));
    },
    async del(s, id) {
      stores[s].delete(id);
    },
    async all(s) {
      return [...stores[s].values()].map((x) => structuredClone(x));
    },
  };
}

/** IndexedDB : la structure clonée garde les objets partagés (étiquettes de voies) d'un seul exemplaire. */
export function idbBackend(name = 'rando-calme') {
  let dbp = null;
  const open = () =>
    (dbp ||= new Promise((resolve, reject) => {
      const rq = indexedDB.open(name, 1);
      rq.onupgradeneeded = () => {
        rq.result.createObjectStore('meta', { keyPath: 'id' });
        rq.result.createObjectStore('data', { keyPath: 'id' });
      };
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    }));
  const run = async (store, mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const rq = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(rq ? rq.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('écriture annulée'));
    });
  };
  return {
    get: async (s, id) => (await run(s, 'readonly', (st) => st.get(id))) || null,
    put: (s, rec) => run(s, 'readwrite', (st) => st.put(rec)),
    del: (s, id) => run(s, 'readwrite', (st) => st.delete(id)),
    all: (s) => run(s, 'readonly', (st) => st.getAll()),
  };
}

const newId = () => 'tr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

const META_FIELDS = ['id', 'name', 'savedAt', 'kind', 'type', 'distance', 'ascent', 'descent', 'duration', 'startLabel', 'start', 'closed'];

export function createLibrary(backend) {
  return {
    /** Enregistre (ou remplace, si `rec.id` existe) ; retourne l'enregistrement complet. */
    async save(rec) {
      const full = { ...rec, id: rec.id || newId(), savedAt: rec.savedAt || Date.now() };
      const meta = {};
      for (const k of META_FIELDS) meta[k] = full[k] ?? null;
      // Les données lourdes d'abord : si ça échoue (espace), la liste n'affiche pas une trace vide.
      await backend.put('data', { id: full.id, coords: full.coords, analysis: full.analysis ?? null, waypoints: full.waypoints ?? [], pois: full.pois ?? null, eleSource: full.eleSource ?? null, extraWpts: full.extraWpts ?? [] });
      await backend.put('meta', meta);
      return full;
    },
    /** Liste (plus récentes d'abord), sans les points. */
    async list() {
      return (await backend.all('meta')).sort((a, b) => b.savedAt - a.savedAt);
    },
    /** Trace complète (points compris) ou null. */
    async get(id) {
      const meta = await backend.get('meta', id);
      const data = await backend.get('data', id);
      return meta && data ? { ...meta, ...data } : null;
    },
    async rename(id, name) {
      const meta = await backend.get('meta', id);
      if (!meta) return false;
      await backend.put('meta', { ...meta, name: String(name).trim() || meta.name });
      return true;
    },
    async remove(id) {
      await backend.del('meta', id);
      await backend.del('data', id);
    },
  };
}

// ------------------------------------------------------- Itinéraire ⇄ enregistrement
/** Enregistrement d'un itinéraire de l'appli (généré, dessiné ou déjà ouvert depuis les traces). */
export function toRecord(v, { name, kind }) {
  return {
    id: v.saved || undefined,
    name,
    kind: kind || (v.type === 'custom' ? 'drawn' : 'generated'),
    type: v.type,
    distance: v.distance,
    ascent: v.ascent,
    descent: v.descent,
    duration: v.duration,
    startLabel: v.startLabel || '',
    start: v.start || { lat: v.coords[0].lat, lon: v.coords[0].lon },
    closed: !!v.closed,
    coords: v.coords,
    analysis: v.analysis || null,
    waypoints: v.waypoints || [],
    pois: v.pois || null,
    eleSource: v.eleSource || null,
    extraWpts: v.extraWpts || [],
  };
}

/** Enregistrement → itinéraire affichable (même forme que mes tracés dessinés). */
export function fromRecord(rec, id) {
  return {
    id,
    type: 'custom',
    title: rec.name,
    saved: rec.id,
    kind: rec.kind,
    origType: rec.type,
    coords: rec.coords,
    distance: rec.distance,
    ascent: rec.ascent,
    descent: rec.descent,
    duration: rec.duration,
    waypoints: rec.waypoints || [],
    flags: [],
    analysis: rec.analysis || null,
    start: rec.start,
    startLabel: rec.startLabel || '',
    closed: !!rec.closed,
    pois: rec.pois || null,
    poiState: rec.pois ? 'ok' : undefined,
    _poiTried: !!rec.pois,
    eleSource: rec.eleSource || null,
    extraWpts: rec.extraWpts || [],
  };
}

// ------------------------------------------------------------------- Import GPX
const decode = (s) =>
  String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .trim();
const attr = (s, k) => {
  const m = s.match(new RegExp(`\\b${k}\\s*=\\s*["']([^"']+)["']`));
  return m ? Number(m[1]) : NaN;
};

function points(text, tag) {
  const out = [];
  const re = new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, 'g');
  let m;
  while ((m = re.exec(text))) {
    const lat = attr(m[1], 'lat');
    const lon = attr(m[1], 'lon');
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const p = { lat, lon };
    const ele = m[2] && m[2].match(/<ele>\s*([^<\s]+)\s*<\/ele>/);
    if (ele && Number.isFinite(Number(ele[1]))) p.ele = Number(ele[1]);
    const nm = m[2] && m[2].match(/<name>([\s\S]*?)<\/name>/);
    if (nm) p.name = decode(nm[1]);
    out.push(p);
  }
  return out;
}

/**
 * Lit un fichier GPX (trace, sinon route) : { name, coords, waypoints }. Lève une Error lisible si inutilisable.
 * Les traces de plus de 4000 points sont simplifiées (tolérance 3 m) pour rester fluides sur le téléphone.
 */
export function parseGpx(text, fallbackName = 'Trace importée') {
  if (typeof text !== 'string' || !/<gpx\b/i.test(text)) throw new Error('Ce fichier n’est pas un GPX.');
  let coords = points(text, 'trkpt');
  if (coords.length < 2) coords = points(text, 'rtept');
  if (coords.length < 2) throw new Error('Ce GPX ne contient pas de tracé (il faut une trace ou une route avec au moins 2 points).');
  if (coords.length > 4000) coords = simplify(coords, 3);
  const trk = text.match(/<trk\b[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>/) || text.match(/<rte\b[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>/) || text.match(/<metadata>[\s\S]*?<name>([\s\S]*?)<\/name>/);
  const waypoints = points(text, 'wpt').filter((w) => w.name);
  return { name: trk ? decode(trk[1]) || fallbackName : fallbackName, coords, waypoints, hasEle: coords.some((c) => typeof c.ele === 'number') };
}

/** Enregistrement d'une trace importée. */
export function importedRecord(gpx, { level = 'moyen' } = {}) {
  const distance = pathLength(gpx.coords);
  const { ascent, descent } = ascentDescent(gpx.coords);
  const first = gpx.coords[0];
  const last = gpx.coords[gpx.coords.length - 1];
  const closed = Math.hypot((first.lat - last.lat) * 110540, (first.lon - last.lon) * 111320 * Math.cos((first.lat * Math.PI) / 180)) < 60;
  return {
    name: gpx.name,
    kind: 'imported',
    type: 'custom',
    distance,
    ascent,
    descent,
    duration: estimateDuration(distance, ascent, level),
    startLabel: 'Départ de la trace importée',
    start: { lat: first.lat, lon: first.lon },
    closed,
    coords: gpx.coords.map(({ lat, lon, ele }) => (typeof ele === 'number' ? { lat, lon, ele } : { lat, lon })),
    analysis: null,
    waypoints: [],
    pois: null,
    eleSource: gpx.hasEle ? 'altitudes du fichier GPX' : null,
    extraWpts: gpx.waypoints.map(({ lat, lon, name, ele }) => ({ lat, lon, name, ...(typeof ele === 'number' ? { ele } : {}) })),
  };
}
