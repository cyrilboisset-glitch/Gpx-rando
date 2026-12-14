// Génération GPX 1.1 (piste + points de passage nommés).
import { simplify } from './geo.js';

const MAX_POINTS = 6000; // au-delà, on simplifie (montres, OsmAnd)

export function escapeXml(s) {
  return String(s).replace(/[<>&"']/g, (c) => {
    switch (c) {
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '&': return '&amp;';
      case '"': return '&quot;';
      default: return '&apos;';
    }
  });
}

const fix = (n, d) => Number(n).toFixed(d);

/**
 * @param {object} o
 * @param {string} o.name         nom de la trace
 * @param {string} [o.desc]       description
 * @param {Array}  o.coords       [{lat, lon, ele?}]
 * @param {Array}  [o.waypoints]  [{lat, lon, ele?, name, desc?, sym?}]
 * @param {Date}   [o.time]
 */
export function buildGpx({ name, desc = '', coords, waypoints = [], time = new Date() }) {
  let pts = coords;
  if (pts.length > MAX_POINTS) {
    let tol = 1;
    do {
      pts = simplify(coords, tol);
      tol *= 1.6;
    } while (pts.length > MAX_POINTS);
  }

  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push(
    '<gpx version="1.1" creator="Rando Calme" ' +
      'xmlns="http://www.topografix.com/GPX/1/1" ' +
      'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
      'xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">'
  );
  out.push('  <metadata>');
  out.push(`    <name>${escapeXml(name)}</name>`);
  if (desc) out.push(`    <desc>${escapeXml(desc)}</desc>`);
  out.push(`    <time>${time.toISOString()}</time>`);
  out.push('  </metadata>');

  for (const w of waypoints) {
    out.push(`  <wpt lat="${fix(w.lat, 6)}" lon="${fix(w.lon, 6)}">`);
    if (typeof w.ele === 'number') out.push(`    <ele>${fix(w.ele, 1)}</ele>`);
    out.push(`    <name>${escapeXml(w.name)}</name>`);
    if (w.desc) out.push(`    <desc>${escapeXml(w.desc)}</desc>`);
    if (w.sym) out.push(`    <sym>${escapeXml(w.sym)}</sym>`);
    out.push('  </wpt>');
  }

  out.push('  <trk>');
  out.push(`    <name>${escapeXml(name)}</name>`);
  if (desc) out.push(`    <desc>${escapeXml(desc)}</desc>`);
  out.push('    <trkseg>');
  for (const p of pts) {
    if (typeof p.ele === 'number' && !Number.isNaN(p.ele)) {
      out.push(
        `      <trkpt lat="${fix(p.lat, 6)}" lon="${fix(p.lon, 6)}"><ele>${fix(p.ele, 1)}</ele></trkpt>`
      );
    } else {
      out.push(`      <trkpt lat="${fix(p.lat, 6)}" lon="${fix(p.lon, 6)}"/>`);
    }
  }
  out.push('    </trkseg>');
  out.push('  </trk>');
  out.push('</gpx>');
  return out.join('\n') + '\n';
}

/** Nom de fichier sûr (ASCII, sans espaces). */
export function gpxFileName(name) {
  const base = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return (base || 'trace') + '.gpx';
}
