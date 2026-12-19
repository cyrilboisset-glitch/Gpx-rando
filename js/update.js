// Mises à jour de l'appli (APK installé hors Play Store) : on lit un petit fichier version.json publié avec
// l'APK dans le dépôt, on compare avec la version installée, puis la coquille Android télécharge et installe.
export const DEFAULT_UPDATE_BASE = 'https://raw.githubusercontent.com/cyrilboisset-glitch/Gpx-rando/claude/hopeful-sagan-g5tccg/dist';

/** Valide et normalise le contenu de version.json. Retourne null s'il est inutilisable. */
export function parseManifest(j) {
  if (!j || typeof j !== 'object') return null;
  const code = Number(j.versionCode);
  if (!Number.isInteger(code) || code <= 0) return null;
  const apk = typeof j.apk === 'string' && /^[A-Za-z0-9._-]+$/.test(j.apk) ? j.apk : 'rando-calme.apk';
  const sha = typeof j.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(j.sha256) ? j.sha256.toLowerCase() : '';
  return {
    versionCode: code,
    versionName: String(j.versionName || `v${code}`).slice(0, 40),
    notes: String(j.notes || '').slice(0, 600),
    apk,
    sha256: sha,
    size: Number(j.size) > 0 ? Number(j.size) : 0,
  };
}

/** 'newer' | 'same' | 'older' : la version publiée par rapport à celle installée. */
export function compareVersion(installedCode, manifest) {
  if (!manifest) return 'same';
  if (manifest.versionCode > installedCode) return 'newer';
  return manifest.versionCode === installedCode ? 'same' : 'older';
}

export const manifestUrl = (base) => `${String(base || DEFAULT_UPDATE_BASE).replace(/\/+$/, '')}/version.json`;
export const apkUrl = (base, m) => `${String(base || DEFAULT_UPDATE_BASE).replace(/\/+$/, '')}/${m.apk}`;

/** Télécharge et valide version.json. Lève une Error au message lisible. */
export async function fetchManifest(base, fetchImpl = (...a) => fetch(...a), signal) {
  let res;
  try {
    res = await fetchImpl(`${manifestUrl(base)}?t=${Date.now()}`, { cache: 'no-store', signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new Error('Pas de connexion : impossible de joindre le serveur de mises à jour.');
  }
  if (!res.ok) throw new Error(`Serveur de mises à jour injoignable (code ${res.status}).`);
  const m = parseManifest(await res.json().catch(() => null));
  if (!m) throw new Error('Fichier de version illisible.');
  return m;
}
