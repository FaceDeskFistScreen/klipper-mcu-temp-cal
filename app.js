// UI for the calibration page. SPDX-License-Identifier: MIT
import { VERSION, DEFAULTS } from './calib.js';

const $ = id => document.getElementById(id);
let files = [];
const worker = new Worker('./worker.js', { type: 'module' });
$('ver').textContent = `v${VERSION}`;

// ------------------------------------------------------------- file picking
function setFiles(list) {
  files = [...list];
  $('files').innerHTML = '';
  for (const f of files) {
    const li = document.createElement('li');
    li.textContent = `${f.name} (${(f.size / 1048576).toFixed(1)} MB)`;
    $('files').appendChild(li);
  }
  $('run').disabled = !files.length;
}
const drop = $('drop');
drop.addEventListener('click', () => $('file').click());
drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } });
$('file').addEventListener('change', e => setFiles(e.target.files));
drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); setFiles(e.dataTransfer.files); });

// ------------------------------------------------------------- run
function options() {
  const num = (id, d) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : d; };
  return {
    mode: $('opt-mode').value,
    fallbackSlope: num('opt-slope', DEFAULTS.fallbackSlope * 3300) / 3300,
    refTolerance: num('opt-tol', DEFAULTS.refTolerance),
    cooldownMin: num('opt-cool', DEFAULTS.cooldownMin),
    maxDriftPerMin: num('opt-drift', DEFAULTS.maxDriftPerMin),
    settleMin: num('opt-settle', DEFAULTS.settleMin),
    minSpan: num('opt-span', DEFAULTS.minSpan),
    allNozzlesOff: $('opt-nozzles').checked,
  };
}
$('run').addEventListener('click', () => {
  $('run').disabled = true;
  $('status').textContent = 'Starting…';
  worker.postMessage({ files, options: options() });
});
worker.onmessage = ev => {
  const d = ev.data;
  if (d.progress) { $('status').textContent = d.progress; return; }
  $('run').disabled = false;
  if (d.error) { $('status').textContent = `Error: ${d.error}`; return; }
  $('status').textContent = `Read ${d.result.sessions} Klipper session(s), ${d.result.powerOnBoots} power-on boot(s).`;
  render(d.result, d.config);
};

// ------------------------------------------------------------- results
const f2 = (v, n = 1) => (v === null || v === undefined || !Number.isFinite(v)) ? '–' : v.toFixed(n);
const sgn = (v, n = 1) => (v >= 0 ? '+' : '') + f2(v, n);
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }

function render(res, cfg) {
  $('out').hidden = false;
  const notes = $('notes'); notes.innerHTML = '';
  for (const n of res.notes) notes.appendChild(el('div', 'warn', n));
  const cards = $('cards'); cards.innerHTML = '';
  for (const r of res.results) cards.appendChild(card(r));
  $('cfg').textContent = cfg || '# No calibration could be computed from these logs.';
  $('out').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function stat(k, v) { const s = el('div', 'stat'); s.append(el('div', 'v', v), el('div', 'k', k)); return s; }

function card(r) {
  const c = el('div', 'card');
  const head = el('div', 'card-head');
  head.append(el('h3', null, r.name), el('span', 'meta',
    `MCU ${r.mcu}${r.mcuType ? ` (${r.mcuType})` : ''} · reference: ${r.reference || 'none'}`));
  c.appendChild(head);
  if (r.points) {
    const st = el('div', 'stats');
    st.append(stat('slope', `${f2(r.mvPerC, 2)} mV/°C`),
      stat('cold point', `${f2(r.points.t1)} °C`),
      stat('usable lines', String(r.samples)),
      stat(r.mode === 'boot' ? 'warm chip above reference' : 'fit error (RMS)',
        r.mode === 'boot' ? `${sgn(r.meanErr)} °C` : `${f2(r.rms, 2)} °C`));
    c.appendChild(st);
    c.appendChild(el('div', 'meta hint', `Slope: ${r.slopeSource}. Cold point: ${r.mode === 'boot'
      ? `power-on snapshot${r.anchors.length > 1 ? `s (${r.anchors.length})` : ''}` : 'warmed-up readings'}.`));
  }
  for (const w of r.warnings) c.appendChild(el('div', 'warn', w));
  if (r.points && (r.bins.length || r.anchorsOut.length)) {
    const lg = el('div', 'legend');
    lg.innerHTML = '<span><i style="background:var(--series-1)"></i>New calibration</span>'
      + '<span><i style="background:var(--series-2)"></i>Current calibration</span>'
      + '<span><i class="d" style="background:var(--text-secondary)"></i>Power-on snapshot</span>';
    c.appendChild(lg);
    const cv = el('canvas');
    cv.setAttribute('role', 'img');
    cv.setAttribute('aria-label', `Reading error against reference temperature for ${r.name}`);
    c.appendChild(cv);
    requestAnimationFrame(() => drawChart(cv, r));
    c.appendChild(table(r));
  }
  return c;
}

function table(r) {
  const d = el('details');
  d.appendChild(el('summary', null, 'Table view'));
  const t = el('table');
  t.innerHTML = '<tr><th>Reference °C</th><th>Lines</th><th>Current error °C</th><th>New error °C</th></tr>';
  for (const a of r.anchorsOut) t.insertAdjacentHTML('beforeend',
    `<tr><td>${f2(a.temp, 2)} (power-on)</td><td>${a.n}</td><td>${sgn(a.oldErr, 2)}</td><td>${sgn(a.newErr, 2)}</td></tr>`);
  for (const b of r.bins) t.insertAdjacentHTML('beforeend',
    `<tr><td>${f2(b.temp, 2)}</td><td>${b.n}</td><td>${sgn(b.oldErr, 2)}</td><td>${sgn(b.newErr, 2)}</td></tr>`);
  d.appendChild(t);
  return d;
}

// ------------------------------------------------------------- chart
// Error (reading minus reference) against reference temperature. One y-axis; current-calibration
// points that fall outside the range are pinned to the edge as triangles and say so on hover.
function drawChart(cv, r) {
  const css = getComputedStyle(cv);
  const col = n => css.getPropertyValue(n).trim();
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d'); g.scale(dpr, dpr);
  const m = { l: 48, r: 14, t: 10, b: 34 };
  const pts = [];
  for (const b of r.bins) {
    pts.push({ x: b.temp, y: b.newErr, kind: 'new', n: b.n });
    pts.push({ x: b.temp, y: b.oldErr, kind: 'old', n: b.n });
  }
  for (const a of r.anchorsOut) {
    pts.push({ x: a.temp, y: a.newErr, kind: 'new', anchor: true, n: a.n });
    pts.push({ x: a.temp, y: a.oldErr, kind: 'old', anchor: true, n: a.n });
  }
  const xs = pts.map(p => p.x);
  let x0 = Math.floor(Math.min(...xs) / 5) * 5 - 2, x1 = Math.ceil(Math.max(...xs) / 5) * 5 + 2;
  const all = Math.max(3, ...pts.map(p => Math.abs(p.y)));
  const newMax = Math.max(3, ...pts.filter(p => p.kind === 'new').map(p => Math.abs(p.y)));
  const lim = Math.ceil(Math.min(all, Math.max(newMax * 3, 10)) * 1.1);
  const X = v => m.l + (v - x0) / (x1 - x0) * (W - m.l - m.r);
  const Y = v => m.t + (lim - v) / (2 * lim) * (H - m.t - m.b);
  // grid + axes
  g.font = '12px system-ui, sans-serif';
  g.fillStyle = col('--text-secondary'); g.strokeStyle = col('--grid'); g.lineWidth = 1;
  const ystep = lim > 20 ? 10 : lim > 8 ? 5 : lim > 4 ? 2 : 1;
  g.textAlign = 'right'; g.textBaseline = 'middle';
  for (let v = -Math.floor(lim / ystep) * ystep; v <= lim; v += ystep) {
    g.beginPath(); g.moveTo(m.l, Y(v)); g.lineTo(W - m.r, Y(v)); g.stroke();
    g.fillText(`${v > 0 ? '+' : ''}${v}`, m.l - 6, Y(v));
  }
  g.strokeStyle = col('--text-secondary'); g.beginPath(); g.moveTo(m.l, Y(0)); g.lineTo(W - m.r, Y(0)); g.stroke();
  g.textAlign = 'center'; g.textBaseline = 'top';
  const xstep = x1 - x0 > 40 ? 10 : 5;
  for (let v = Math.ceil(x0 / xstep) * xstep; v <= x1; v += xstep) g.fillText(`${v}`, X(v), H - m.b + 6);
  g.fillText('Reference temperature, °C', (m.l + W - m.r) / 2, H - 16);
  g.save(); g.translate(12, (m.t + H - m.b) / 2); g.rotate(-Math.PI / 2);
  g.fillText('Reading − reference, °C', 0, -6); g.restore();
  // marks: current first, new on top, each with a 2px surface ring
  const surf = col('--surface-1');
  const hits = [];
  for (const kind of ['old', 'new']) {
    for (const p of pts.filter(q => q.kind === kind)) {
      const clipped = Math.abs(p.y) > lim;
      const px = X(p.x), py = Y(Math.max(-lim, Math.min(lim, p.y)));
      g.fillStyle = col(kind === 'new' ? '--series-1' : '--series-2');
      g.strokeStyle = surf; g.lineWidth = 2;
      g.beginPath();
      if (clipped) {
        const dir = p.y > 0 ? -1 : 1;
        g.moveTo(px, py + dir * 0); g.lineTo(px - 5, py - dir * 8); g.lineTo(px + 5, py - dir * 8); g.closePath();
      } else if (p.anchor) {
        g.moveTo(px, py - 6); g.lineTo(px + 6, py); g.lineTo(px, py + 6); g.lineTo(px - 6, py); g.closePath();
      } else g.arc(px, py, 4, 0, Math.PI * 2);
      g.stroke(); g.fill();
      hits.push({ px, py: clipped ? py + (p.y > 0 ? 6 : -6) : py, p, clipped });
    }
  }
  const tip = $('tip');
  cv.onmousemove = e => {
    const rc = cv.getBoundingClientRect(), mx = e.clientX - rc.left, my = e.clientY - rc.top;
    let best = null, bd = 14 * 14;
    for (const h of hits) { const d = (h.px - mx) ** 2 + (h.py - my) ** 2; if (d < bd) { bd = d; best = h; } }
    if (!best) { tip.hidden = true; return; }
    const p = best.p;
    tip.innerHTML = `<b>${p.kind === 'new' ? 'New' : 'Current'} calibration</b>${p.anchor ? ' · power-on' : ''}<br>`
      + `reference ${f2(p.x)} °C · error ${sgn(p.y)} °C${best.clipped ? ' (off chart)' : ''}<br>${p.n} log lines`;
    tip.hidden = false;
    tip.style.left = `${e.clientX + 14}px`; tip.style.top = `${e.clientY + 12}px`;
  };
  cv.onmouseleave = () => { tip.hidden = true; };
}

// ------------------------------------------------------------- copy
$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('cfg').textContent); $('copy').textContent = 'Copied'; }
  catch { $('copy').textContent = 'Select and copy'; }
  setTimeout(() => { $('copy').textContent = 'Copy'; }, 1500);
});
