// Profil altimétrique dessiné sur un <canvas>, avec curseur tactile.
import { cumulativeDistances, elevationRange } from './geo.js';

/**
 * @param {HTMLCanvasElement} canvas
 * @param {Array} coords  [{lat, lon, ele}]
 * @param {object} [opts]
 * @param {string} [opts.color]
 * @param {(i:number|null)=>void} [opts.onHover]  indice du point survolé (null = fin)
 */
export function drawProfile(canvas, coords, { color = '#2e7d32', onHover } = {}) {
  // Canvas détaché ou masqué (liste réaffichée entre-temps) : rien à dessiner.
  if (!canvas || !canvas.isConnected || !canvas.clientWidth || !canvas.clientHeight) return () => {};
  const range = elevationRange(coords);
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth;
  const cssH = canvas.clientHeight;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const cum = cumulativeDistances(coords);
  const total = cum[cum.length - 1] || 1;

  if (!range) {
    ctx.fillStyle = '#6b7a72';
    ctx.font = '13px system-ui, sans-serif';
    ctx.fillText('Altitudes indisponibles', 8, cssH / 2);
    return () => {};
  }

  const padL = 38;
  const padR = 8;
  const padT = 8;
  const padB = 18;
  const w = cssW - padL - padR;
  const h = cssH - padT - padB;
  let lo = Math.floor(range.min / 10) * 10;
  let hi = Math.ceil(range.max / 10) * 10;
  if (hi - lo < 40) {
    hi = lo + 40;
  }
  const x = (d) => padL + (d / total) * w;
  const y = (e) => padT + (1 - (e - lo) / (hi - lo)) * h;

  // Grille + axes
  ctx.strokeStyle = '#dfe6e2';
  ctx.fillStyle = '#6b7a72';
  ctx.font = '11px system-ui, sans-serif';
  ctx.lineWidth = 1;
  ctx.textAlign = 'right';
  for (let i = 0; i <= 2; i++) {
    const e = lo + ((hi - lo) * i) / 2;
    ctx.beginPath();
    ctx.moveTo(padL, y(e));
    ctx.lineTo(cssW - padR, y(e));
    ctx.stroke();
    ctx.fillText(`${Math.round(e)} m`, padL - 4, y(e) + 4);
  }
  ctx.textAlign = 'center';
  const kmTotal = total / 1000;
  const stepKm = kmTotal > 40 ? 10 : kmTotal > 16 ? 5 : kmTotal > 6 ? 2 : 1;
  for (let k = 0; k <= kmTotal; k += stepKm) {
    ctx.fillText(`${k}`, x(k * 1000), cssH - 4);
  }
  ctx.textAlign = 'right';
  ctx.fillText('km', padL - 10, cssH - 4);

  // Aire + courbe
  const pts = coords.map((p, i) => [x(cum[i]), y(typeof p.ele === 'number' ? p.ele : lo)]);
  ctx.beginPath();
  ctx.moveTo(pts[0][0], padT + h);
  for (const [px, py] of pts) ctx.lineTo(px, py);
  ctx.lineTo(pts[pts.length - 1][0], padT + h);
  ctx.closePath();
  ctx.fillStyle = color + '33';
  ctx.fill();
  ctx.beginPath();
  pts.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // Tronçons raides (≥ 15 % orange, ≥ 25 % rouge), pente lissée sur ~100 m.
  const slopeAt = (i) => {
    let a = i;
    let b = i;
    while (a > 0 && cum[i] - cum[a] < 50) a--;
    while (b < pts.length - 1 && cum[b] - cum[i] < 50) b++;
    const d = cum[b] - cum[a];
    return d > 20 ? (((coords[b].ele ?? 0) - (coords[a].ele ?? 0)) / d) * 100 : 0;
  };
  ctx.lineWidth = 3.5;
  ctx.lineCap = 'round';
  for (let i = 1; i < pts.length; i++) {
    const sl = Math.abs(slopeAt(i));
    if (sl < 15) continue;
    ctx.strokeStyle = sl >= 25 ? '#b91c1c' : '#ea580c';
    ctx.beginPath();
    ctx.moveTo(pts[i - 1][0], pts[i - 1][1]);
    ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
  }

  // Curseur
  const base = ctx.getImageData(0, 0, canvas.width, canvas.height);
  function showAt(clientX) {
    const rect = canvas.getBoundingClientRect();
    const dx = clientX - rect.left;
    const d = Math.max(0, Math.min(total, ((dx - padL) / w) * total));
    let lo2 = 0;
    let hi2 = cum.length - 1;
    while (lo2 < hi2) {
      const mid = (lo2 + hi2) >> 1;
      if (cum[mid] < d) lo2 = mid + 1;
      else hi2 = mid;
    }
    const i = lo2;
    ctx.putImageData(base, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const [px, py] = pts[i];
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px, padT);
    ctx.lineTo(px, padT + h);
    ctx.stroke();
    ctx.fillStyle = '#111827';
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.fill();
    const label = `${(cum[i] / 1000).toFixed(1).replace('.', ',')} km · ${Math.round(coords[i].ele ?? 0)} m`;
    ctx.font = '12px system-ui, sans-serif';
    const tw = ctx.measureText(label).width + 10;
    const tx = Math.min(Math.max(px - tw / 2, padL), cssW - padR - tw);
    ctx.fillStyle = '#111827';
    ctx.fillRect(tx, padT, tw, 18);
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'left';
    ctx.fillText(label, tx + 5, padT + 13);
    if (onHover) onHover(i);
  }
  function clear() {
    ctx.putImageData(base, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (onHover) onHover(null);
  }
  const down = (e) => {
    canvas.setPointerCapture(e.pointerId);
    showAt(e.clientX);
  };
  const move = (e) => {
    if (e.buttons || e.pointerType === 'touch') showAt(e.clientX);
  };
  canvas.onpointerdown = down;
  canvas.onpointermove = move;
  canvas.onpointerup = clear;
  canvas.onpointercancel = clear;
  return clear;
}
