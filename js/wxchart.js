// Graphique météo aligné sur la distance (sous le profil altimétrique) : pluie, vent, température.
export function drawWeatherChart(canvas, ws, totalM, { onHover } = {}) {
  if (!canvas || !canvas.isConnected || !canvas.clientWidth || !canvas.clientHeight || !ws.length) return () => {};
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth;
  const H = canvas.clientHeight;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const padL = 38;
  const padR = 8;
  const w = W - padL - padR;
  const total = totalM || ws[ws.length - 1].km * 1000 || 1;
  const x = (km) => padL + ((km * 1000) / total) * w;
  const ok = ws.filter((p) => p.ok);
  if (!ok.length) return () => {};

  const bands = [
    { key: 'rain', label: 'Pluie', unit: 'mm/h', top: 4, h: 34, color: '#2563eb', get: (p) => p.rain ?? 0, floor: 2 },
    { key: 'wind', label: 'Vent', unit: 'km/h', top: 44, h: 34, color: '#d97706', get: (p) => p.gust ?? p.wind ?? 0, floor: 40, line2: (p) => p.wind ?? 0 },
    { key: 'temp', label: 'Temp.', unit: '°C', top: 84, h: 34, color: '#dc2626', get: (p) => p.temp ?? 0, floor: 0, signed: true },
  ];
  ctx.font = '10.5px system-ui, sans-serif';
  for (const b of bands) {
    const vals = ok.map(b.get);
    let hi = Math.max(b.floor, ...vals);
    let lo = b.signed ? Math.min(0, ...vals) : 0;
    if (b.signed && hi - lo < 10) hi = lo + 10;
    const y = (v) => b.top + b.h - ((v - lo) / (hi - lo || 1)) * b.h;
    ctx.fillStyle = '#6b7a72';
    ctx.textAlign = 'right';
    ctx.fillText(b.label, padL - 4, b.top + 10);
    ctx.fillText(`${Math.round(hi)}`, padL - 4, b.top + b.h);
    ctx.strokeStyle = '#e4eae7';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, b.top + b.h + 0.5);
    ctx.lineTo(W - padR, b.top + b.h + 0.5);
    ctx.stroke();
    if (b.key === 'rain') {
      ctx.fillStyle = b.color + 'cc';
      const bw = Math.max(2, (w / ok.length) * 0.8);
      for (const p of ok) {
        const v = b.get(p);
        if (v > 0) ctx.fillRect(x(p.km) - bw / 2, y(v), bw, b.top + b.h - y(v));
      }
    } else {
      if (b.line2) {
        ctx.strokeStyle = b.color + '66';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ok.forEach((p, i) => (i ? ctx.lineTo(x(p.km), y(b.line2(p))) : ctx.moveTo(x(p.km), y(b.line2(p)))));
        ctx.stroke();
      }
      ctx.strokeStyle = b.color;
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ok.forEach((p, i) => (i ? ctx.lineTo(x(p.km), y(b.get(p))) : ctx.moveTo(x(p.km), y(b.get(p)))));
      ctx.stroke();
      if (b.signed && lo < 0) {
        ctx.strokeStyle = '#94a3b8';
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(padL, y(0));
        ctx.lineTo(W - padR, y(0));
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
  }
  const base = ctx.getImageData(0, 0, canvas.width, canvas.height);
  function showAt(clientX) {
    const r = canvas.getBoundingClientRect();
    const d = Math.max(0, Math.min(total, ((clientX - r.left - padL) / w) * total));
    let best = ok[0];
    for (const p of ok) if (Math.abs(p.km * 1000 - d) < Math.abs(best.km * 1000 - d)) best = p;
    ctx.putImageData(base, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x(best.km), 2);
    ctx.lineTo(x(best.km), H - 2);
    ctx.stroke();
    if (onHover) onHover(best);
  }
  canvas.onpointerdown = (e) => {
    canvas.setPointerCapture(e.pointerId);
    showAt(e.clientX);
  };
  canvas.onpointermove = (e) => (e.buttons || e.pointerType === 'touch') && showAt(e.clientX);
  canvas.onpointerup = canvas.onpointercancel = () => {
    ctx.putImageData(base, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (onHover) onHover(null);
  };
  return () => {};
}
