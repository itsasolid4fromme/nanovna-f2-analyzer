'use strict';
/* F2 Antenna Analyzer - browser UI. Talks to app.py over /api/* when app.py runs on this PC;
   anywhere else (the hosted site) it uses engine.js in the page, which reaches the VNA over Web Serial. */

// ------------------------------------------------------------------ helpers
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const Z0 = 50;
const MINUS = '−';
let uidSeq = 0;

// ENGINE is set when the page runs on its own (no app.py): engine.js answers the same routes.
let ENGINE = null;
const SOURCE_URL = 'https://github.com/itsasolid4fromme/nanovna-f2-analyzer';

async function detectBackend() {
  if (!['127.0.0.1', 'localhost'].includes(location.hostname)) return 'browser';
  try {
    const r = await fetch('/api/status', { cache: 'no-store' });
    const j = await r.json();
    if (r.ok && j.app === 'F2 Antenna Analyzer') return 'server';
  } catch { /* no app.py here */ }
  return 'browser';
}

async function api(path, body) {
  if (ENGINE) return ENGINE.request(path, body);
  const opt = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  let r;
  try { r = await fetch('/api/' + path, opt); } catch (e) { throw new Error('The analyzer app is not running (start it again from the shortcut).'); }
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok || j.error && path !== 'status' && path !== 'connect') throw new Error(j.error || r.statusText);
  return j;
}

function showError(msg) { const b = $('#errorBox'); b.textContent = msg; b.hidden = !msg; }

async function withBusy(btn, label, fn) {
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = label;
  try { showError(''); return await fn(); }
  catch (e) { showError(e.message); }
  finally { btn.disabled = false; btn.textContent = old; }
}

// complex helpers on [re, im]
const cabs = (g) => Math.hypot(g[0], g[1]);
function swrOf(g) { const m = cabs(g); return m >= 0.998 ? 999 : (1 + m) / (1 - m); }
function zOf(g) {
  const dr = 1 - g[0], di = -g[1], nr = 1 + g[0], ni = g[1];
  const den = dr * dr + di * di;
  if (den < 1e-12) return [1e9, 0];
  return [Z0 * (nr * dr + ni * di) / den, Z0 * (ni * dr - nr * di) / den];
}
const rlOf = (g) => { const m = cabs(g); return m < 1e-6 ? 99 : -20 * Math.log10(m); };

// formatting
function fmtF(hz) {
  if (hz == null) return MINUS;
  const m = hz / 1e6;
  if (m >= 1000) return (m / 1000).toFixed(4).replace(/0+$/, '').replace(/\.$/, '') + ' GHz';
  return m.toFixed(m < 10 ? 4 : 3) + ' MHz';
}
function fmtSpan(hz) {
  const a = Math.abs(hz);
  if (a >= 1e6) return (hz / 1e6).toFixed(a >= 1e7 ? 1 : 2) + ' MHz';
  return (hz / 1e3).toFixed(a >= 100e3 ? 0 : 1) + ' kHz';
}
function fmtDelta(hz) { return (hz >= 0 ? '+' : MINUS) + fmtSpan(Math.abs(hz)); }
function fmtSWR(s) {
  if (s == null) return MINUS;
  if (s >= 99) return '>99';
  return s >= 10 ? s.toFixed(1) : s.toFixed(2);
}
function fmtOhm(v) { const a = Math.abs(v); return a >= 1e4 ? (v / 1e3).toFixed(0) + 'k' : a >= 1000 ? (v / 1e3).toFixed(1) + 'k' : v.toFixed(1); }
function fmtZ(z) { return `${fmtOhm(z[0])} ${z[1] >= 0 ? '+' : MINUS} j${fmtOhm(Math.abs(z[1]))} Ω`; }
function fmtLC(lc) {
  if (!lc || !lc.kind) return '';
  const v = lc.value;
  if (lc.kind === 'L') return v >= 1e-6 ? `${(v * 1e6).toFixed(2)} µH inductive` : `${(v * 1e9).toFixed(1)} nH inductive`;
  return v >= 1e-9 ? `${(v * 1e9).toFixed(2)} nF capacitive` : `${(v * 1e12).toFixed(1)} pF capacitive`;
}
function fmtLen(m) {
  const sign = m < 0 ? MINUS : '';
  const a = Math.abs(m);
  const ft = a / 0.3048;
  if (a < 1) return `${sign}${(a * 100).toFixed(1)} cm (${sign}${(a / 0.0254).toFixed(1)} in)`;
  return `${sign}${a.toFixed(2)} m (${sign}${ft.toFixed(1)} ft)`;
}
function fmtTick(v) { return +v.toPrecision(10) + ''; }
function fmtFc(hz) { const m = hz / 1e6; return m >= 1000 ? `${+(m / 1000).toFixed(4)} GHz` : `${+m.toFixed(4)} MHz`; }
const fmtM = (m) => (Math.abs(m) < 1 ? `${(m * 100).toFixed(1)} cm` : `${m.toFixed(2)} m`);
const fmtFt = (m) => `${(m / 0.3048).toFixed(1)} ft`;

// status
const STATUS_GLYPH = { good: '✓', warning: '!', serious: '!', critical: '✕', unknown: '?' };
function statusIcon(level) { return `<span class="status-icon ${level}" aria-hidden="true">${STATUS_GLYPH[level] || '?'}</span>`; }
function swrLevel(s) {
  if (s == null) return { level: 'unknown', label: 'No data' };
  if (s <= 1.5) return { level: 'good', label: 'Excellent' };
  if (s <= 2) return { level: 'good', label: 'Good' };
  if (s <= 3) return { level: 'warning', label: 'Fair' };
  if (s <= 5) return { level: 'serious', label: 'Poor' };
  return { level: 'critical', label: 'Bad match' };
}
function calBadge(src) {
  if (!src) return '';
  if (src.kind === 'app') return `<span class="badge">${statusIcon(src.warning ? 'warning' : 'good')}App calibration: ${esc(src.name)}</span>`;
  if (src.kind === 'device') return `<span class="badge" title="${esc(src.text || '')}">${statusIcon(src.warning ? 'critical' : 'warning')}VNA's own calibration${src.warning ? ': does not fit this sweep' : ''}</span>`;
  return `<span class="badge">${statusIcon('critical')}Not calibrated</span>`;
}

// ------------------------------------------------------------------ bands & settings
const BANDS = [
  ['HF amateur', '160m', '160 m', 1.8, 2.0], ['HF amateur', '80m', '80 m', 3.5, 4.0],
  ['HF amateur', '60m', '60 m', 5.3305, 5.4065], ['HF amateur', '40m', '40 m', 7.0, 7.3],
  ['HF amateur', '30m', '30 m', 10.1, 10.15], ['HF amateur', '20m', '20 m', 14.0, 14.35],
  ['HF amateur', '17m', '17 m', 18.068, 18.168], ['HF amateur', '15m', '15 m', 21.0, 21.45],
  ['HF amateur', '12m', '12 m', 24.89, 24.99], ['HF amateur', '10m', '10 m', 28.0, 29.7],
  ['VHF / UHF amateur', '6m', '6 m', 50, 54], ['VHF / UHF amateur', '2m', '2 m', 144, 148],
  ['VHF / UHF amateur', '125cm', '1.25 m', 222, 225], ['VHF / UHF amateur', '70cm', '70 cm', 420, 450],
  ['VHF / UHF amateur', '33cm', '33 cm', 902, 928], ['VHF / UHF amateur', '23cm', '23 cm', 1240, 1300],
  ['VHF / UHF amateur', '13cm', '13 cm', 2300, 2450],
  ['LoRa / mesh', 'meshcore', 'MeshCore US 910.525', 902, 928, 910.525],
  ['LoRa / mesh', 'us915', 'LoRa US915', 902, 928, 915], ['LoRa / mesh', 'eu868', 'LoRa EU868', 863, 870, 868],
  ['LoRa / mesh', 'lora433', 'LoRa 433', 433.05, 434.79, 433.92],
  ['Other services', 'cb', 'CB 27 MHz', 26.965, 27.405], ['Other services', 'fm', 'FM broadcast', 88, 108],
  ['Other services', 'air', 'Airband', 118, 137], ['Other services', 'murs', 'MURS', 151.82, 154.6],
  ['Other services', 'marine', 'Marine VHF', 156.0, 162.025, 156.8], ['Other services', 'noaa', 'NOAA weather', 162.4, 162.55],
  ['Other services', 'gmrs', 'GMRS / FRS', 462.55, 467.725], ['Other services', 'adsb', 'ADS-B 1090', 1085, 1095, 1090],
  ['Other services', 'gps', 'GPS L1', 1565, 1585, 1575.42], ['Other services', 'wifi', 'Wi-Fi 2.4 GHz', 2400, 2483.5, 2442],
  ['Custom', 'custom', 'Custom range', 14.0, 14.35],
].map(([g, id, name, lo, hi, t]) => ({ g, id, name, lo, hi, t: t ?? +((lo + hi) / 2).toFixed(4) }));
const bandById = (id) => BANDS.find((b) => b.id === id) || BANDS[5];

const CABLES = [
  ['rg58', 'RG-58 (solid PE)', 0.66], ['rg58f', 'RG-58 foam', 0.78], ['rg8x', 'RG-8X / mini-8', 0.78],
  ['rg213', 'RG-213 / RG-8', 0.66], ['lmr195', 'LMR-195', 0.80], ['lmr240', 'LMR-240', 0.84],
  ['lmr400', 'LMR-400', 0.85], ['rg174', 'RG-174', 0.66], ['rg316', 'RG-316', 0.695],
  ['b9913', 'Belden 9913', 0.84], ['ldf4', 'Heliax LDF4-50A', 0.88], ['rg6', 'RG-6 (75 Ω)', 0.85],
  ['rg59', 'RG-59 (75 Ω, solid)', 0.66], ['custom', 'Other (enter VF)', 0.66],
].map(([id, name, vf]) => ({ id, name, vf }));

const DEFAULTS = {
  tab: 'antenna', band: '20m', span: '10', points: '201', length: '', targets: {}, custom: { lo: 14, hi: 14.35 },
  theme: '', tBand: '20m', tSpan: '2', tPoints: '51', cType: 'rg58', cVf: 0.66, cMax: '30', cEnd: 'open', cKnown: '',
  multi: ['40m', '20m', '15m', '10m'], rRange: '1.6,55', plan: 'range', vna: 'auto',
};
const S = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('f2a') || '{}'));
const save = () => localStorage.setItem('f2a', JSON.stringify(S));

function bandRange(id) {
  const b = bandById(id);
  if (b.id === 'custom') return { lo: +S.custom.lo, hi: +S.custom.hi };
  return { lo: b.lo, hi: b.hi };
}
function targetFor(id) {
  const t = S.targets[id];
  if (t) return +t;
  if (id === 'custom') return +(((+S.custom.lo) + (+S.custom.hi)) / 2).toFixed(4);
  return bandById(id).t;
}

function fillBandSelect(sel, value) {
  let html = '', group = '';
  for (const b of BANDS) {
    if (b.g !== group) { if (group) html += '</optgroup>'; html += `<optgroup label="${esc(b.g)}">`; group = b.g; }
    html += `<option value="${b.id}">${esc(b.name)}</option>`;
  }
  sel.innerHTML = html + '</optgroup>';
  sel.value = value;
}

// ------------------------------------------------------------------ charts
function niceStep(range, count) {
  const raw = range / Math.max(count, 1);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}
function ticks(min, max, count) {
  if (!(max > min)) return [min];
  const st = niceStep(max - min, count);
  const out = [];
  for (let v = Math.ceil(min / st - 1e-9) * st; v <= max + st * 1e-9; v += st) out.push(+v.toPrecision(12));
  return out;
}
function nearestIndex(xs, x) {
  let lo = 0, hi = xs.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (xs[mid] < x) lo = mid; else hi = mid; }
  return Math.abs(xs[lo] - x) <= Math.abs(xs[hi] - x) ? lo : hi;
}
const charts = new Set();
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    for (const h of charts) { if (!h.isConnected) charts.delete(h); else if (h._render) h._render(); }
  }, 150);
});

/* Line chart. o = {xs, xDiv, xLabel, series:[{name, ys, cls, endLabel}], yMin, yMax, yTicks, yLabel, yFmt,
   shades:[{x0,x1,label}], vlines:[{x,label}], hlines:[{y,label}], marks:[{x,y,label}], tip(i), height, title} */
function lineChart(host, o) {
  host._render = () => lineChart(host, o);
  charts.add(host);
  host.classList.add('chart');
  const W = Math.max(320, host.clientWidth || 800), H = o.height || 300;
  const m = { l: 54, r: o.series.some((s) => s.endLabel) ? 78 : 18, t: 12, b: 40 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const xs = o.xs, xDiv = o.xDiv || 1e6;
  const x0 = xs[0], x1 = xs[xs.length - 1] > x0 ? xs[xs.length - 1] : x0 + 1;
  const y0 = o.yMin, y1 = o.yMax;
  const X = (v) => m.l + (v - x0) / (x1 - x0) * pw;
  const Y = (v) => m.t + (1 - (Math.min(Math.max(v, y0), y1) - y0) / (y1 - y0)) * ph;
  const id = 'c' + (++uidSeq);
  let s = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(o.title || '')}">`;
  s += `<defs><clipPath id="${id}"><rect x="${m.l}" y="${m.t - 3}" width="${pw}" height="${ph + 6}"/></clipPath></defs>`;
  for (const sh of o.shades || []) {
    const a = Math.max(x0, sh.x0), b = Math.min(x1, sh.x1);
    if (b > a) s += `<rect class="shade" x="${X(a)}" y="${m.t}" width="${Math.max(2, X(b) - X(a))}" height="${ph}"/>`
      + (sh.label ? `<text class="shade-label" x="${X(a) + 4}" y="${m.t + 13}">${esc(sh.label)}</text>` : '');
  }
  for (const v of o.yTicks || ticks(y0, y1, Math.max(3, Math.floor(ph / 50)))) {
    s += `<line class="grid" x1="${m.l}" x2="${m.l + pw}" y1="${Y(v)}" y2="${Y(v)}"/>`
      + `<text class="tick" x="${m.l - 8}" y="${Y(v) + 4}" text-anchor="end">${o.yFmt ? o.yFmt(v) : fmtTick(v)}</text>`;
  }
  for (const v of ticks(x0 / xDiv, x1 / xDiv, Math.max(3, Math.floor(pw / 95)))) {
    const px = X(v * xDiv);
    if (px < m.l - 1 || px > m.l + pw + 1) continue;
    s += `<line class="grid" x1="${px}" x2="${px}" y1="${m.t}" y2="${m.t + ph}"/>`
      + `<text class="tick" x="${px}" y="${m.t + ph + 16}" text-anchor="middle">${fmtTick(v)}</text>`;
  }
  s += `<line class="axis" x1="${m.l}" x2="${m.l + pw}" y1="${m.t + ph}" y2="${m.t + ph}"/>`;
  s += `<text class="axis-title" x="${m.l + pw / 2}" y="${H - 6}" text-anchor="middle">${esc(o.xLabel || 'Frequency (MHz)')}</text>`;
  if (o.yLabel) s += `<text class="axis-title" transform="translate(13 ${m.t + ph / 2}) rotate(-90)" text-anchor="middle">${esc(o.yLabel)}</text>`;
  for (const h of o.hlines || []) {
    if (h.y < y0 || h.y > y1) continue;
    s += `<line class="ref" x1="${m.l}" x2="${m.l + pw}" y1="${Y(h.y)}" y2="${Y(h.y)}"/>`
      + `<text class="ref-label" x="${m.l + pw - 4}" y="${Y(h.y) - 4}" text-anchor="end">${esc(h.label)}</text>`;
  }
  for (const v of o.vlines || []) {
    if (v.x < x0 || v.x > x1) continue;
    const px = X(v.x), right = px > m.l + pw - 90;
    s += `<line class="ref strong" x1="${px}" x2="${px}" y1="${m.t}" y2="${m.t + ph}"/>`
      + `<text class="ref-label" x="${right ? px - 4 : px + 4}" y="${m.t + 28}" text-anchor="${right ? 'end' : 'start'}">${esc(v.label)}</text>`;
  }
  for (const se of o.series) {
    let d = '';
    se.ys.forEach((v, i) => { if (v == null || !isFinite(v)) return; d += (d ? 'L' : 'M') + X(xs[i]).toFixed(1) + ',' + Y(v).toFixed(1); });
    s += `<path class="line ${se.cls}" d="${d}" clip-path="url(#${id})"/>`;
    if (se.endLabel) {
      let i = se.ys.length - 1;
      while (i > 0 && (se.ys[i] == null || !isFinite(se.ys[i]))) i--;
      s += `<text class="direct-label" x="${X(xs[i]) + 6}" y="${Y(se.ys[i]) + 4}">${esc(se.name)}</text>`;
    }
  }
  for (const mk of o.marks || []) {
    if (mk.x < x0 || mk.x > x1) continue;
    const px = X(mk.x), py = Y(mk.y);
    s += `<circle class="mark ${mk.cls || 's1'}" cx="${px}" cy="${py}" r="5"/>`;
    if (mk.label) {
      // A dip's best point: the label sits centred above it, inside the V of the curve.
      const tw = mk.label.length * 6.6, lx = Math.min(Math.max(px, m.l + tw / 2), m.l + pw - tw / 2);
      const ly = py - 16 < m.t + 12 ? py + 22 : py - 16;
      s += `<text class="mark-label" x="${lx}" y="${ly}" text-anchor="middle">${esc(mk.label)}</text>`;
    }
  }
  s += `<g class="hover" visibility="hidden"><line class="crosshair" x1="0" x2="0" y1="${m.t}" y2="${m.t + ph}"/>`
    + o.series.map((se) => `<circle class="hover-dot ${se.cls}" r="5" cx="0" cy="0"/>`).join('') + '</g>';
  s += `<rect class="hit" x="${m.l}" y="${m.t}" width="${pw}" height="${ph}"/></svg><div class="tooltip" hidden></div>`;
  host.innerHTML = s;

  const svg = host.querySelector('svg'), hover = svg.querySelector('.hover'), tip = host.querySelector('.tooltip');
  const line = hover.querySelector('line'), dots = [...hover.querySelectorAll('circle')];
  const hit = svg.querySelector('.hit');
  hit.addEventListener('pointermove', (e) => {
    const r = svg.getBoundingClientRect(), k = W / r.width;
    const px = (e.clientX - r.left) * k;
    const i = nearestIndex(xs, x0 + (px - m.l) / pw * (x1 - x0));
    const cx = X(xs[i]);
    line.setAttribute('x1', cx); line.setAttribute('x2', cx);
    o.series.forEach((se, j) => { dots[j].setAttribute('cx', cx); dots[j].setAttribute('cy', Y(se.ys[i] ?? y0)); });
    hover.setAttribute('visibility', 'visible');
    if (o.tip) {
      tip.innerHTML = o.tip(i); tip.hidden = false;
      const tw = tip.offsetWidth, left = cx / k + 14;
      tip.style.left = (left + tw > r.width ? cx / k - tw - 14 : left) + 'px';
      tip.style.top = (m.t / k + 4) + 'px';
    }
  });
  hit.addEventListener('pointerleave', () => { hover.setAttribute('visibility', 'hidden'); tip.hidden = true; });
}

/* Smith chart. o = {gammas:[[re,im]], marks:[{i or g, label}], tip(i)} */
function smithChart(host, o) {
  host._render = () => smithChart(host, o);
  charts.add(host);
  host.classList.add('chart');
  const W = Math.min(Math.max(300, host.clientWidth || 420), 470), H = W;
  host.classList.add('smith');
  const R = W / 2 - 22, cx = W / 2, cy = H / 2;
  const P = (g) => [cx + g[0] * R, cy - g[1] * R];
  const id = 'c' + (++uidSeq);
  let s = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Smith chart">`;
  s += `<defs><clipPath id="${id}"><circle cx="${cx}" cy="${cy}" r="${R}"/></clipPath></defs><g clip-path="url(#${id})">`;
  for (const r of [0.2, 0.5, 1, 2, 5]) s += `<circle class="smith-grid" cx="${cx + R * r / (1 + r)}" cy="${cy}" r="${R / (1 + r)}"/>`;
  for (const x of [0.2, 0.5, 1, 2, 5]) for (const sg of [1, -1]) s += `<circle class="smith-grid" cx="${cx + R}" cy="${cy - sg * R / x}" r="${R / x}"/>`;
  s += `<line class="smith-grid" x1="${cx - R}" x2="${cx + R}" y1="${cy}" y2="${cy}"/>`;
  s += `<circle class="smith-ref" cx="${cx}" cy="${cy}" r="${R / 3}"/></g>`;
  s += `<circle class="smith-outer" cx="${cx}" cy="${cy}" r="${R}"/>`;
  for (const r of [0.2, 0.5, 1, 2, 5]) {
    const gx = (r - 1) / (r + 1);
    s += `<text class="tick" x="${cx + gx * R + 2}" y="${cy - 4}">${Math.round(r * Z0)}</text>`;
  }
  s += `<text class="ref-label" x="${cx}" y="${cy - R / 3 - 4}" text-anchor="middle">2:1</text>`;
  const pts = o.gammas.map((g) => { const m = cabs(g); return m > 1 ? [g[0] / m, g[1] / m] : g; });
  s += `<path class="line s1" d="${pts.map((g, i) => (i ? 'L' : 'M') + P(g).map((v) => v.toFixed(1)).join(',')).join('')}"/>`;
  for (const mk of o.marks || []) {
    const [px, py] = P(mk.g);
    s += `<circle class="mark" cx="${px}" cy="${py}" r="5"/>`;
    if (mk.label) s += `<text class="mark-label" x="${px + 9}" y="${py - 8}">${esc(mk.label)}</text>`;
  }
  s += `<g class="hover" visibility="hidden"><circle class="hover-dot s1" r="5" cx="0" cy="0"/></g>`;
  s += `<rect class="hit" x="0" y="0" width="${W}" height="${H}"/></svg><div class="tooltip" hidden></div>`;
  host.innerHTML = s;
  const svg = host.querySelector('svg'), hover = svg.querySelector('.hover'), dot = hover.querySelector('circle'), tip = host.querySelector('.tooltip');
  svg.querySelector('.hit').addEventListener('pointermove', (e) => {
    const r = svg.getBoundingClientRect(), k = W / r.width;
    const gx = ((e.clientX - r.left) * k - cx) / R, gy = -((e.clientY - r.top) * k - cy) / R;
    let best = 0, bd = Infinity;
    pts.forEach((g, i) => { const d = (g[0] - gx) ** 2 + (g[1] - gy) ** 2; if (d < bd) { bd = d; best = i; } });
    if (bd > 0.04) { hover.setAttribute('visibility', 'hidden'); tip.hidden = true; return; }
    const [px, py] = P(pts[best]);
    dot.setAttribute('cx', px); dot.setAttribute('cy', py); hover.setAttribute('visibility', 'visible');
    tip.innerHTML = o.tip(best); tip.hidden = false;
    tip.style.left = Math.min(px / k + 12, r.width - tip.offsetWidth - 4) + 'px';
    tip.style.top = Math.max(0, py / k - 50) + 'px';
  });
  svg.querySelector('.hit').addEventListener('pointerleave', () => { hover.setAttribute('visibility', 'hidden'); tip.hidden = true; });
}

function swrAxis(swrs) {
  const finite = swrs.filter((v) => v < 99);
  const lo = finite.length ? Math.min(...finite) : 1;
  const yMax = lo > 4 ? 20 : lo > 2.5 ? 10 : 5;
  return { yMin: 1, yMax, yTicks: yMax === 5 ? [1, 1.5, 2, 3, 4, 5] : yMax === 10 ? [1, 2, 3, 5, 7, 10] : [1, 2, 5, 10, 15, 20] };
}
function pointTip(f, g) {
  const z = zOf(g);
  return `<b>${fmtF(f)}</b><br>SWR ${fmtSWR(swrOf(g))}<br>Z ${fmtZ(z)}<br>Return loss ${rlOf(g).toFixed(1)} dB`;
}

/* Frequency-domain views of one sweep: SWR / Smith / R & X / Return loss + table + export. */
function sweepViews(host, res, opts) {
  const views = [['swr', 'SWR'], ['smith', 'Smith chart'], ['rx', 'R and X'], ['rl', 'Return loss']];
  host.innerHTML = `<div class="chart-head"><div class="seg" role="group" aria-label="Chart view">${views.map(([k, l]) => `<button data-v="${k}" aria-pressed="false">${l}</button>`).join('')}</div>`
    + `<span class="spacer"></span><button class="btn small ghost" data-act="table">Show data table</button>`
    + `<button class="btn small ghost" data-act="s1p">Save .s1p</button><button class="btn small ghost" data-act="csv">Save .csv</button>`
    + `<button class="btn small ghost" data-act="copy">Copy summary</button></div>`
    + `<div class="view-legend"></div><div class="view-chart"></div><div class="view-table" hidden></div>`;
  const xs = res.freqs, gs = res.gamma;
  const swrs = gs.map(swrOf), zs = gs.map(zOf), rls = gs.map(rlOf);
  const tip = (i) => pointTip(xs[i], gs[i]);
  const chartHost = $('.view-chart', host), legend = $('.view-legend', host);
  const draw = (v) => {
    opts.state.view = v;
    $$('.seg button', host).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === v)));
    legend.innerHTML = '';
    if (v === 'swr') {
      lineChart(chartHost, { xs, series: [{ name: 'SWR', ys: swrs, cls: 's1' }], ...swrAxis(swrs), yLabel: 'SWR',
        shades: opts.shades, vlines: opts.vlines, hlines: [{ y: 2, label: '2:1' }], marks: opts.swrMarks, tip, title: 'SWR vs frequency' });
    } else if (v === 'smith') {
      smithChart(chartHost, { gammas: gs, marks: opts.smithMarks, tip });
    } else if (v === 'rx') {
      const all = zs.flatMap((z) => [z[0], z[1]]).filter(isFinite);
      const lo = Math.max(-600, Math.min(...all, 0)), hi = Math.min(1200, Math.max(...all, 60));
      const t = ticks(lo, hi, 5);
      legend.innerHTML = `<div class="legend"><span><i class="s1"></i>Resistance R</span><span><i class="s2"></i>Reactance X</span></div>`;
      lineChart(chartHost, { xs, series: [{ name: 'R', ys: zs.map((z) => z[0]), cls: 's1', endLabel: true }, { name: 'X', ys: zs.map((z) => z[1]), cls: 's2', endLabel: true }],
        yMin: Math.min(t[0], lo), yMax: Math.max(t[t.length - 1], hi), yTicks: t, yLabel: 'Ohms', shades: opts.shades, vlines: opts.vlines,
        hlines: [{ y: 50, label: '50 Ω' }], tip, title: 'Resistance and reactance' });
    } else {
      const top = Math.max(20, Math.ceil(Math.max(...rls.filter((v) => v < 99), 10) / 10) * 10);
      lineChart(chartHost, { xs, series: [{ name: 'Return loss', ys: rls, cls: 's1' }], yMin: 0, yMax: top, yLabel: 'Return loss (dB)',
        shades: opts.shades, vlines: opts.vlines, hlines: [{ y: 9.54, label: '2:1 (9.5 dB)' }], tip, title: 'Return loss' });
    }
  };
  $$('.seg button', host).forEach((b) => b.addEventListener('click', () => draw(b.dataset.v)));
  const tableBox = $('.view-table', host);
  host.querySelector('[data-act=table]').addEventListener('click', (e) => {
    tableBox.hidden = !tableBox.hidden;
    e.target.textContent = tableBox.hidden ? 'Show data table' : 'Hide data table';
    if (!tableBox.hidden && !tableBox.innerHTML) {
      tableBox.innerHTML = `<div class="table-wrap"><table class="data"><thead><tr><th>Frequency (MHz)</th><th>SWR</th><th>R (Ω)</th><th>X (Ω)</th><th>Return loss (dB)</th></tr></thead><tbody>`
        + xs.map((f, i) => `<tr><td>${(f / 1e6).toFixed(6)}</td><td>${fmtSWR(swrs[i])}</td><td>${zs[i][0].toFixed(2)}</td><td>${zs[i][1].toFixed(2)}</td><td>${rls[i].toFixed(2)}</td></tr>`).join('')
        + '</tbody></table></div>';
    }
  });
  host.querySelector('[data-act=s1p]').addEventListener('click', () => download(`${opts.fileBase}.s1p`,
    `! ${opts.title}\n! F2 Antenna Analyzer, ${new Date().toISOString()}\n# Hz S RI R 50\n` + xs.map((f, i) => `${Math.round(f)} ${gs[i][0].toFixed(7)} ${gs[i][1].toFixed(7)}`).join('\n') + '\n'));
  host.querySelector('[data-act=csv]').addEventListener('click', () => download(`${opts.fileBase}.csv`,
    'frequency_hz,s11_re,s11_im,swr,r_ohm,x_ohm,return_loss_db\n' + xs.map((f, i) => [Math.round(f), gs[i][0].toFixed(7), gs[i][1].toFixed(7), swrs[i].toFixed(4), zs[i][0].toFixed(3), zs[i][1].toFixed(3), rls[i].toFixed(3)].join(',')).join('\n') + '\n'));
  host.querySelector('[data-act=copy]').addEventListener('click', async (e) => {
    try { await navigator.clipboard.writeText(opts.summary()); e.target.textContent = 'Copied'; setTimeout(() => (e.target.textContent = 'Copy summary'), 1500); }
    catch { showError('Could not copy to the clipboard.'); }
  });
  draw(opts.state.view || 'swr');
}

function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function calWarning(src) {
  if (!src || !src.warning) return '';
  return `<div class="card hint warn-card"><div class="h-icon" aria-hidden="true">${statusIcon('critical')}</div>
    <div><div class="h-main">${esc(src.warning)}</div>${src.suggest_cal ? '<div class="h-cut"><button class="btn small" data-goto-cal>Calibrate this band</button></div>' : ''}</div></div>`;
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('[data-goto-cal]')) return;
  S.plan = 'range'; save(); selectTab('cal'); history.replaceState(null, '', '#cal');
  $('#calName').value = defaultCalName(); window.scrollTo(0, 0);
});
const tile = (label, value, sub = '') => `<div class="tile"><div class="t-label">${esc(label)}</div><div class="t-value">${value}</div><div class="t-sub">${sub}</div></div>`;

// ------------------------------------------------------------------ status / connection
let STATUS = { connected: false, calibrations: [] };

async function refreshStatus() {
  try { STATUS = await api('status'); } catch (e) { STATUS = { connected: false, error: e.message, calibrations: [] }; }
  renderStatus();
}
function renderStatus() {
  const d = STATUS.device;
  $('#connDot').className = 'dot ' + (STATUS.connected ? 'on' : STATUS.error ? 'err' : '');
  $('#connText').textContent = STATUS.connected
    ? `${d.port} · ${d.model} · firmware ${d.version}${d.device_sweep ? ` · VNA set to ${d.device_sweep[0] / 1e6}–${d.device_sweep[1] / 1e6} MHz` : ''}`
    : (STATUS.error || 'Not connected');
  $('#btnConnect').textContent = STATUS.connected ? 'Disconnect' : 'Connect';
  $('#portSel').hidden = STATUS.connected || !!ENGINE;
  $('#btnSim').hidden = STATUS.connected;
  if (ENGINE) {
    $('#btnPick').hidden = STATUS.connected || !STATUS.serial_supported;
    $('#vnaSel').disabled = STATUS.connected;
  }
  const lo = (d && d.f_min) || 50e3, hi = (d && d.f_max) || 3000e6;
  $('#planHfText').textContent = `${fmtRange(lo)} to 64 MHz`;
  $('#planFullText').textContent = `${fmtRange(lo)} to ${fmtRange(hi)}`;
  renderNotice();
  const sim = STATUS.connected && d.sim;
  $('#simBar').hidden = !sim;
  if (sim) {
    $('#simDut').innerHTML = d.duts.map((x) => `<option value="${x.id}">${esc(x.label)}</option>`).join('');
    $('#simDut').value = d.dut;
  }
  renderCalList();
}
const fmtRange = (hz) => (hz >= 1e9 ? `${+(hz / 1e9).toFixed(2)} GHz` : hz >= 1e6 ? `${+(hz / 1e6).toFixed(3)} MHz` : `${+(hz / 1e3).toFixed(1)} kHz`);

function renderNotice() {
  const box = $('#notice');
  const d = STATUS.device;
  let html = '';
  if (ENGINE && !STATUS.serial_supported) {
    html = `This browser can't talk to USB devices, so it can't reach a VNA. Open this page in <b>Chrome</b> or <b>Edge</b>
      on a Windows, Mac, Linux or ChromeOS computer. The Simulator works here. You can also run the
      <a href="${SOURCE_URL}" target="_blank" rel="noopener">desktop version</a>.`;
  } else if (STATUS.connected && d && d.needs_app_cal && !(STATUS.calibrations || []).length) {
    html = `The ${esc(d.model)} sends uncalibrated readings over USB (its own calibration only applies on its screen).
      Calibrate in the <b>Calibrate</b> tab first, with your OPEN, SHORT and LOAD standards, for numbers you can trust.`;
  }
  box.innerHTML = html;
  box.hidden = !html;
}

function setupBrowserMode() {
  $('#vnaPick').hidden = false;
  $('#vnaSel').innerHTML = F2Engine.MODELS.map((m) => `<option value="${m.id}">${esc(m.label)}${m.fMax ? ` (${fmtRange(m.fMin)} to ${fmtRange(m.fMax)})` : ''}</option>`).join('');
  if (!F2Engine.modelById(S.vna)) S.vna = 'auto';
  $('#vnaSel').value = S.vna;
  $('#vnaSel').addEventListener('change', (e) => { S.vna = e.target.value; save(); });
  $('#brandSub').textContent = 'for NanoVNA, NanoVNA V2 and LiteVNA';
  $('#footText').innerHTML = `F2 Antenna Analyzer ${F2Engine.APP_VERSION} &middot; runs in your browser and talks to your VNA over USB;
    nothing is uploaded &middot; <a href="${SOURCE_URL}" target="_blank" rel="noopener">source</a>`;
  $('#calStoreNote').hidden = false;
  ENGINE.onchange = async () => { stopTune(); STATUS = await api('status'); renderStatus(); };
  // Leaving within a few seconds of a sweep: give the VNA back its own settings first.
  addEventListener('beforeunload', (e) => {
    if (!ENGINE.dirty) return;
    ENGINE.restoreNow();
    e.preventDefault();
    e.returnValue = '';
  });
}

async function loadPorts() {
  try {
    const { ports } = await api('ports');
    $('#portSel').innerHTML = `<option value="">Auto-detect</option>` + ports.map((p) => `<option value="${esc(p.device)}">${esc(p.device)}${p.likely ? ' (NanoVNA)' : ''} – ${esc(p.description)}</option>`).join('');
  } catch { /* status shows the error */ }
}
$('#btnConnect').addEventListener('click', (e) => withBusy(e.target, STATUS.connected ? 'Disconnecting…' : 'Connecting…', async () => {
  stopTune();
  STATUS = STATUS.connected ? await api('disconnect', {}) : await api('connect', { port: $('#portSel').value, model: S.vna });
  renderStatus(); if (!STATUS.connected && !ENGINE) loadPorts();
}));
$('#btnPick').addEventListener('click', (e) => withBusy(e.target, 'Connecting…', async () => {
  stopTune();
  STATUS = await api('connect', { model: S.vna, choose: true }); renderStatus();
}));
$('#btnSim').addEventListener('click', (e) => withBusy(e.target, 'Starting…', async () => { STATUS = await api('connect', { sim: true, model: S.vna }); renderStatus(); }));
$('#simDut').addEventListener('change', async (e) => { try { STATUS = await api('sim/dut', { dut: e.target.value }); renderStatus(); } catch (err) { showError(err.message); } });

function applyTheme() {
  if (S.theme) document.documentElement.dataset.theme = S.theme; else delete document.documentElement.dataset.theme;
  const dark = S.theme ? S.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  $('#btnTheme').textContent = dark ? 'Light mode' : 'Dark mode';
  for (const h of charts) if (h.isConnected && h._render) h._render();
}
$('#btnTheme').addEventListener('click', () => {
  const dark = S.theme ? S.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  S.theme = dark ? 'light' : 'dark'; save(); applyTheme();
});

// ------------------------------------------------------------------ tabs
function selectTab(name) {
  if (!$('#tab-' + name)) name = 'antenna';
  $$('.tabs [role=tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  $$('.tab').forEach((t) => (t.hidden = t.id !== 'tab-' + name));
  if (name !== 'tune') stopTune();
  S.tab = name; save();
  for (const h of charts) if (h.isConnected && h.offsetParent && h._render) h._render();
  if (name === 'cal') updatePlanText();
}
$$('.tabs [role=tab]').forEach((b) => b.addEventListener('click', () => { selectTab(b.dataset.tab); history.replaceState(null, '', '#' + b.dataset.tab); }));

// ------------------------------------------------------------------ Antenna Check
const antState = { view: 'swr' };
function syncAntennaControls() {
  const b = bandById(S.band);
  $('#aCustom').hidden = b.id !== 'custom';
  $('#aLo').value = S.custom.lo; $('#aHi').value = S.custom.hi;
  $('#aTarget').value = targetFor(S.band);
}
$('#aBand').addEventListener('change', (e) => { S.band = e.target.value; save(); syncAntennaControls(); });
$('#aTarget').addEventListener('change', (e) => { const v = +e.target.value; if (v > 0) { S.targets[S.band] = v; save(); } });
$('#aLo').addEventListener('change', (e) => { S.custom.lo = +e.target.value; delete S.targets.custom; save(); syncAntennaControls(); });
$('#aHi').addEventListener('change', (e) => { S.custom.hi = +e.target.value; delete S.targets.custom; save(); syncAntennaControls(); });
$('#aSpan').addEventListener('change', (e) => { S.span = e.target.value; save(); });
$('#aPoints').addEventListener('change', (e) => { S.points = e.target.value; save(); });
$('#aLength').addEventListener('change', (e) => { S.length = e.target.value; save(); });

async function runAntenna() {
  const r = bandRange(S.band), target = +$('#aTarget').value || targetFor(S.band);
  if (!(r.hi >= r.lo)) throw new Error('Band "to" must be above "from".');
  const res = await api('antenna', { lo: r.lo * 1e6, hi: r.hi * 1e6, target: target * 1e6, span: S.span, points: +S.points, length_m: +S.length || null });
  renderAntenna(res, r, target * 1e6);
}
$('#aRun').addEventListener('click', (e) => withBusy(e.target, 'Measuring…', runAntenna));

function renderAntenna(res, range, target) {
  const a = res.analysis, b = bandById(S.band);
  const lvl = a.verdict.level;
  const z = a.z_target;
  const reflected = a.rl_target != null ? (100 * Math.pow(10, -a.rl_target / 10)).toFixed(1) : null;
  const bw = a.bw2 ? `${a.bw2.lo_open || a.bw2.hi_open ? '≥ ' : ''}${fmtSpan(a.bw2.width)}` : 'none';
  const bwSub = a.bw2 ? `${fmtF(a.bw2.lo)} to ${fmtF(a.bw2.hi)}` : 'SWR never reaches 2:1';
  const h = a.hint || {};
  const hintIcon = { shorten: '✂', lengthen: '↔', on_target: '✓', matching: '⚠', out_of_range: '?' }[h.kind] || 'ℹ';
  let cut = '';
  if (h.length_m) {
    const verb = h.change_m < 0 ? 'cut off' : 'add';
    cut = `<div class="h-cut">${fmtLen(h.length_m)} → <b>${fmtLen(h.new_length_m)}</b> (${verb} about ${fmtLen(Math.abs(h.change_m))})</div>`;
  }
  const out = $('#aOut');
  out.hidden = false; $('#aEmpty').hidden = true;
  const invalid = !!res.cal.invalid;
  out.innerHTML = `${calWarning(res.cal)}
    ${invalid ? `<div class="card hint"><div class="h-icon" aria-hidden="true">${statusIcon('unknown')}</div><div><div class="h-main">No verdict for this sweep.</div>
      <div class="h-note">Most readings are physically impossible, so SWR, bandwidth and the length hint would be meaningless. The chart shows the raw readings for reference only.</div></div></div>` : ''}
    <div class="summary" ${invalid ? 'hidden' : ''}>
      <div class="card verdict">
        <div>
          <div class="label">SWR at ${fmtF(target)}</div>
          <div class="hero">${fmtSWR(a.swr_target)}</div>
          <div class="status">${statusIcon(lvl)}${esc(a.verdict.label)}</div>
        </div>
      </div>
      <div class="tiles">
        ${tile('Best SWR', fmtSWR(a.swr_min), `at ${fmtF(a.f_min)} (${fmtDelta(a.f_min - target)} from target)`)}
        ${tile('2:1 bandwidth', bw, bwSub)}
        ${a.band_coverage != null ? tile('Band coverage', Math.round(a.band_coverage * 100) + '%', `of ${esc(b.id === 'custom' ? 'the range' : b.name)} is at 2:1 or better`) : ''}
        ${z ? tile('Impedance at target', fmtZ(z), esc(fmtLC(a.lc_target))) : ''}
        ${tile('Resonance (X = 0)', a.resonance ? fmtF(a.resonance.f) : MINUS, a.resonance ? `R there is ${fmtOhm(a.resonance.r)} Ω` : 'no reactance zero near the dip')}
        ${a.rl_target != null ? tile('Return loss at target', a.rl_target.toFixed(1) + ' dB', `${reflected}% of the power reflected`) : ''}
      </div>
    </div>
    <div class="card hint" ${invalid ? 'hidden' : ''}><div class="h-icon" aria-hidden="true">${hintIcon}</div>
      <div><div class="h-main">${esc(h.text || '')}</div>${cut}${h.note ? `<div class="h-note">${esc(h.note)}</div>` : ''}</div></div>
    <div class="card"><div class="ant-views"></div></div>
    <div class="meta">${calBadge(res.cal)}<span>Swept ${fmtF(res.sweep.start)} to ${fmtF(res.sweep.stop)}, ${res.sweep.points} points</span>
      ${res.sweep.widened ? `<span>Widened ${res.sweep.widened}× to find the dip</span>` : ''}<span>${new Date().toLocaleTimeString()}</span></div>`;
  const gT = res.gamma[nearestIndex(res.freqs, target)];
  const iMin = nearestIndex(res.freqs, a.f_min);
  sweepViews($('.ant-views', out), res, {
    state: antState,
    fileBase: `antenna_${b.id}_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}`,
    title: `Antenna check ${b.name}, target ${fmtF(target)}`,
    shades: [{ x0: range.lo * 1e6, x1: range.hi * 1e6, label: b.id === 'custom' ? 'Range' : b.name }],
    vlines: [{ x: target, label: 'Target' }],
    swrMarks: invalid ? [] : [{ x: a.f_min, y: a.swr_min, label: `Best ${fmtSWR(a.swr_min)} at ${fmtF(a.f_min)}` }],
    smithMarks: invalid ? [] : [{ g: res.gamma[iMin], label: `Best ${fmtSWR(a.swr_min)}` }, ...(a.swr_target != null ? [{ g: gT, label: 'Target' }] : [])],
    summary: () => [`Antenna check: ${b.name}, target ${fmtF(target)}`,
      `SWR at target: ${fmtSWR(a.swr_target)} (${a.verdict.label})`,
      `Best SWR: ${fmtSWR(a.swr_min)} at ${fmtF(a.f_min)}`,
      `2:1 bandwidth: ${bw} (${bwSub})`,
      z ? `Impedance at target: ${fmtZ(z)}` : '',
      h.text || '', `Calibration: ${res.cal.kind === 'app' ? res.cal.name : res.cal.kind}`].filter(Boolean).join('\n'),
  });
}

// ------------------------------------------------------------------ Tune
let tuneOn = false, tuneHist = [];
const tuneState = {};
function syncTuneControls() { $('#tTarget').value = targetFor(S.tBand); }
$('#tBand').addEventListener('change', (e) => { S.tBand = e.target.value; save(); syncTuneControls(); });
$('#tTarget').addEventListener('change', (e) => { const v = +e.target.value; if (v > 0) { S.targets[S.tBand] = v; save(); } });
$('#tSpan').addEventListener('change', (e) => { S.tSpan = e.target.value; save(); });
$('#tPoints').addEventListener('change', (e) => { S.tPoints = e.target.value; save(); });
function stopTune() {
  tuneOn = false;
  const b = $('#tRun'); b.textContent = 'Start tuning'; b.classList.remove('running');
}
$('#tRun').addEventListener('click', async () => {
  if (tuneOn) { stopTune(); return; }
  tuneOn = true; tuneHist = []; showError('');
  const b = $('#tRun'); b.textContent = 'Stop'; b.classList.add('running');
  let n = 0; const t0 = performance.now();
  while (tuneOn) {
    try {
      const res = await api('tune', { target: (+$('#tTarget').value || targetFor(S.tBand)) * 1e6, span_pct: +S.tSpan, points: +S.tPoints });
      if (!tuneOn) break;
      n++; renderTune(res, n / ((performance.now() - t0) / 1000));
    } catch (e) { showError(e.message); stopTune(); break; }
    await sleep(30);
  }
});
function renderTune(res, rate) {
  const a = res.analysis;
  $('#tOut').hidden = false; $('#tEmpty').hidden = true;
  const v = res.cal.invalid ? { level: 'unknown', label: 'Calibrate this band first' } : swrLevel(a.swr_target);
  $('#tLabel').textContent = `SWR at ${fmtF(a.target)}`;
  $('#tValue').textContent = res.cal.invalid ? MINUS : fmtSWR(a.swr_target);
  $('#tStatus').innerHTML = `<span class="status">${statusIcon(v.level)}${esc(v.label)}</span>`;
  tuneHist.push(a.swr_target);
  if (tuneHist.length > 12) tuneHist.shift();
  let trend = 'Steady';
  if (tuneHist.length >= 6) {
    const prev = tuneHist.slice(0, -3).reduce((s, x) => s + x, 0) / (tuneHist.length - 3);
    const now = tuneHist.slice(-3).reduce((s, x) => s + x, 0) / 3;
    if (now < prev * 0.97) trend = '↓ Getting better'; else if (now > prev * 1.03) trend = '↑ Getting worse';
  }
  $('#tTrend').textContent = trend;
  const z = a.z_target;
  $('#tTiles').innerHTML = tile('Best SWR in window', fmtSWR(a.swr_min), `at ${fmtF(a.f_min)} (${fmtDelta(a.f_min - a.target)})`)
    + (z ? tile('Impedance', fmtZ(z), `|Z| ${fmtOhm(Math.hypot(z[0], z[1]))} Ω`) : '')
    + tile('Return loss', a.rl_target != null ? a.rl_target.toFixed(1) + ' dB' : MINUS, '')
    + tile('Dip direction', a.min_at_edge ? (a.min_at_edge === 'low' ? 'Below window' : 'Above window') : a.hint.kind === 'shorten' ? 'Shorten' : a.hint.kind === 'lengthen' ? 'Lengthen' : 'On target',
      a.hint.pct != null ? `${a.hint.pct.toFixed(1)}% off target` : '');
  const xs = res.freqs, swrs = res.gamma.map(swrOf);
  lineChart($('#tChart'), { xs, series: [{ name: 'SWR', ys: swrs, cls: 's1' }], ...swrAxis(swrs), yLabel: 'SWR', height: 220,
    vlines: [{ x: a.target, label: 'Target' }], hlines: [{ y: 2, label: '2:1' }],
    marks: [{ x: a.f_min, y: a.swr_min, label: `Best ${fmtSWR(a.swr_min)}` }], tip: (i) => pointTip(xs[i], res.gamma[i]), title: 'SWR across the tuning window' });
  $('#tMeta').innerHTML = `${calBadge(res.cal)}<span>${rate.toFixed(1)} sweeps per second</span>${res.cal.warning ? `<span>${esc(res.cal.warning)}</span>` : ''}`;
}

// ------------------------------------------------------------------ Cable Check
const cableState = { view: 'tdr' };
function syncCableControls() {
  $('#cType').value = S.cType; $('#cVf').value = S.cVf; $('#cMax').value = S.cMax; $('#cEnd').value = S.cEnd; $('#cKnown').value = S.cKnown;
}
$('#cType').addEventListener('change', (e) => { S.cType = e.target.value; const c = CABLES.find((x) => x.id === S.cType); if (c && c.id !== 'custom') S.cVf = c.vf; save(); syncCableControls(); });
$('#cVf').addEventListener('change', (e) => { S.cVf = +e.target.value; S.cType = 'custom'; save(); syncCableControls(); });
$('#cMax').addEventListener('change', (e) => { S.cMax = e.target.value; save(); });
$('#cEnd').addEventListener('change', (e) => { S.cEnd = e.target.value; save(); });
$('#cKnown').addEventListener('change', (e) => { S.cKnown = e.target.value; save(); });
async function runCable() {
  const vf = +$('#cVf').value;
  if (!(vf > 0.2 && vf <= 1)) throw new Error('Velocity factor should be between 0.2 and 1.');
  const res = await api('cable', { vf, max_len_m: +S.cMax, end: S.cEnd, known_length_m: +S.cKnown || null });
  renderCable(res);
}
$('#cRun').addEventListener('click', (e) => withBusy(e.target, 'Measuring…', runCable));

function renderCable(res) {
  const a = res.analysis, out = $('#cOut');
  out.hidden = false; $('#cEmpty').hidden = true;
  const cable = CABLES.find((c) => c.id === S.cType);
  let tilesHtml = '';
  if (!a.terminated) {
    tilesHtml += tile('Length', fmtM(a.length_m), `${fmtFt(a.length_m)} · at velocity factor ${a.vf.toFixed(3)} (${esc(cable ? cable.name : 'custom')})`);
    tilesHtml += tile('Electrical delay', a.delay_ns.toFixed(2) + ' ns', 'one way');
    if (a.measured_vf) tilesHtml += tile('Measured velocity factor', a.measured_vf.toFixed(3), `for the ${fmtLen(+S.cKnown)} you entered`);
    for (const p of (a.loss.marks || []).slice(0, 5)) tilesHtml += tile(`Loss at ${fmtFc(p.f)}`, p.db.toFixed(2) + ' dB', a.loss.per100m_at ? `${(a.loss.per100m_at.find((q) => q.f === p.f) || {}).db?.toFixed(1)} dB per 100 m` : '');
  }
  tilesHtml += tile('Biggest reflection', fmtM(a.tdr.peak_m), `${fmtFt(a.tdr.peak_m)} from the VNA (TDR peak)`);
  const warns = [...(a.warnings || [])];
  if (a.message) warns.unshift(a.message);
  out.innerHTML = `${calWarning(res.cal)}
    <div class="tiles">${tilesHtml}</div>
    ${warns.length ? `<div class="card hint"><div class="h-icon" aria-hidden="true">⚠</div><div>${warns.map((w) => `<div class="h-main">${esc(w)}</div>`).join('')}</div></div>` : ''}
    <div class="card"><div class="chart-head"><div class="seg" role="group" aria-label="Chart view">
      <button data-v="tdr" aria-pressed="false">Distance to fault (TDR)</button>${a.terminated ? '' : '<button data-v="loss" aria-pressed="false">Loss vs frequency</button>'}<button data-v="swr" aria-pressed="false">SWR</button></div>
      <span class="spacer"></span><button class="btn small ghost" data-act="s1p">Save .s1p</button></div>
      <div class="view-legend"></div><div class="view-chart"></div></div>
    <div class="meta">${calBadge(res.cal)}<span>Swept ${fmtF(res.freqs[0])} to ${fmtF(res.freqs[res.freqs.length - 1])}, ${res.freqs.length} points</span></div>`;
  const ch = $('.view-chart', out), lg = $('.view-legend', out);
  const draw = (v) => {
    cableState.view = v;
    $$('.seg button', out).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === v)));
    lg.innerHTML = '';
    if (v === 'tdr') {
      const t = a.tdr, top = Math.max(0.1, Math.ceil(Math.max(...t.mag) * 12) / 10);
      lineChart(ch, { xs: t.dist_m, xDiv: 1, xLabel: 'Distance from the VNA (m)', series: [{ name: 'Reflection', ys: t.mag, cls: 's1' }],
        yMin: 0, yMax: top, yLabel: 'Reflection (linear)', yFmt: (x) => x.toFixed(2),
        marks: [{ x: t.peak_m, y: t.peak_mag, label: `${a.terminated ? 'Biggest reflection' : 'Far end'} ${t.peak_m.toFixed(2)} m` }],
        tip: (i) => `<b>${t.dist_m[i].toFixed(2)} m</b> (${(t.dist_m[i] / 0.3048).toFixed(1)} ft)<br>Reflection ${t.mag[i].toFixed(3)}`, title: 'Time-domain reflection' });
    } else if (v === 'loss') {
      const L = a.loss, top = Math.max(1, Math.ceil(Math.max(...L.db, ...L.fit) * 1.2));
      lg.innerHTML = `<div class="legend"><span><i class="s1"></i>Measured</span><span><i class="s2"></i>Smoothed fit</span></div>`;
      lineChart(ch, { xs: L.freqs, series: [{ name: 'Measured', ys: L.db, cls: 's1', endLabel: true }, { name: 'Fit', ys: L.fit, cls: 's2', endLabel: true }],
        yMin: 0, yMax: top, yLabel: 'One-way loss (dB)', yFmt: (x) => x.toFixed(1),
        tip: (i) => `<b>${fmtF(L.freqs[i])}</b><br>Measured ${L.db[i].toFixed(2)} dB<br>Fit ${L.fit[i].toFixed(2)} dB`, title: 'Cable loss' });
    } else {
      const swrs = res.gamma.map(swrOf);
      lineChart(ch, { xs: res.freqs, series: [{ name: 'SWR', ys: swrs, cls: 's1' }], ...swrAxis(swrs), yLabel: 'SWR', tip: (i) => pointTip(res.freqs[i], res.gamma[i]), title: 'SWR' });
    }
  };
  $$('.seg button', out).forEach((b) => b.addEventListener('click', () => draw(b.dataset.v)));
  out.querySelector('[data-act=s1p]').addEventListener('click', () => download('cable.s1p',
    `! Cable check, F2 Antenna Analyzer\n# Hz S RI R 50\n` + res.freqs.map((f, i) => `${Math.round(f)} ${res.gamma[i][0].toFixed(7)} ${res.gamma[i][1].toFixed(7)}`).join('\n') + '\n'));
  draw(a.terminated && cableState.view === 'loss' ? 'tdr' : cableState.view);
}

// ------------------------------------------------------------------ Multi-band
function renderBandChecks() {
  let html = '', group = '';
  for (const b of BANDS.filter((x) => x.id !== 'custom')) {
    if (b.g !== group) { html += `<div class="group">${esc(b.g)}</div>`; group = b.g; }
    html += `<label><input type="checkbox" value="${b.id}" ${S.multi.includes(b.id) ? 'checked' : ''}> ${esc(b.name)}</label>`;
  }
  $('#mBands').innerHTML = html;
  $$('#mBands input').forEach((c) => c.addEventListener('change', () => { S.multi = $$('#mBands input:checked').map((x) => x.value); save(); }));
}
async function runMulti() {
  const ids = S.multi.slice();
  if (!ids.length) throw new Error('Tick at least one band.');
  const out = $('#mOut');
  out.innerHTML = ids.map((id) => `<div class="card" data-band="${id}"><div class="mini-head"><b>${esc(bandById(id).name)}</b><span class="status">Waiting…</span></div></div>`).join('');
  for (const id of ids) {
    const b = bandById(id), card = out.querySelector(`[data-band="${id}"]`);
    card.querySelector('.status').textContent = 'Measuring…';
    const res = await api('band', { lo: b.lo * 1e6, hi: b.hi * 1e6, target: targetFor(id) * 1e6, points: 101 });
    const a = res.analysis, v = res.cal.invalid ? { level: 'unknown', label: 'Calibrate first' } : swrLevel(a.swr_min);
    const cov = a.band_coverage != null ? Math.round(a.band_coverage * 100) : null;
    card.innerHTML = `<div class="mini-head"><b>${esc(b.name)}</b><span class="status">${statusIcon(v.level)}${esc(v.label)}</span></div>
      <div class="mini-sub">Best ${fmtSWR(a.swr_min)} at ${fmtF(a.f_min)}${cov != null ? ` · ${cov}% of the band at 2:1 or better` : ''}</div>
      ${res.cal.warning ? `<div class="mini-sub">${calBadge(res.cal)}</div>` : ''}<div class="mini-chart"></div>`;
    const swrs = res.gamma.map(swrOf);
    lineChart(card.querySelector('.mini-chart'), { xs: res.freqs, series: [{ name: 'SWR', ys: swrs, cls: 's1' }], yMin: 1, yMax: 5, yTicks: [1, 2, 3, 5],
      yLabel: 'SWR', height: 150, hlines: [{ y: 2, label: '2:1' }], tip: (i) => pointTip(res.freqs[i], res.gamma[i]), title: `SWR across ${b.name}` });
  }
}
$('#mRun').addEventListener('click', (e) => withBusy(e.target, 'Scanning…', runMulti));

function nearestBand(f) {
  const m = f / 1e6;
  let best = null, bd = Infinity;
  for (const b of BANDS) {
    if (b.id === 'custom') continue;
    const d = m < b.lo ? (b.lo - m) / m : m > b.hi ? (m - b.hi) / m : 0;
    if (d < bd) { bd = d; best = b; }
  }
  return bd === 0 ? `in ${best.name}` : bd < 0.05 ? `near ${best.name}` : '';
}
const resState = { view: 'swr' };
async function runResonances() {
  const [lo, hi] = S.rRange.split(',').map(Number);
  const res = await api('resonances', { start: lo * 1e6, stop: hi * 1e6, points: hi / lo > 100 ? 1001 : 801 });
  const out = $('#rOut'); out.hidden = false;
  const rows = res.dips.map((d) => `<tr><td>${fmtF(d.f)}</td><td>${fmtSWR(d.swr)}</td><td>${d.bw2 ? fmtSpan(d.bw2.width) : MINUS}</td><td>${fmtZ(d.z)}</td><td>${esc(nearestBand(d.f))}</td></tr>`).join('');
  out.innerHTML = `${calWarning(res.cal)}<div class="ant-views"></div>
    <div class="table-wrap"><table class="data"><thead><tr><th>Dip at</th><th>Best SWR</th><th>2:1 width</th><th>Impedance</th><th>Band</th></tr></thead>
    <tbody>${rows || `<tr><td colspan="5">No dips below 3:1 in this range.</td></tr>`}</tbody></table></div>
    <div class="meta" style="margin-top:8px">${calBadge(res.cal)}<span>${res.freqs.length} points</span></div>`;
  const labelled = res.dips.slice().sort((a, b) => a.swr - b.swr).slice(0, 8);
  sweepViews($('.ant-views', out), res, {
    state: resState, fileBase: `resonances_${lo}-${hi}MHz`, title: `Resonance scan ${lo}-${hi} MHz`,
    shades: BANDS.filter((b) => b.id !== 'custom' && b.hi * 1e6 >= res.freqs[0] && b.lo * 1e6 <= res.freqs[res.freqs.length - 1] && (b.hi - b.lo) / (hi - lo) > 0.002 && !b.g.startsWith('Other') && !b.g.startsWith('LoRa'))
      .map((b) => ({ x0: b.lo * 1e6, x1: b.hi * 1e6 })),
    vlines: [], swrMarks: labelled.map((d) => ({ x: d.f, y: d.swr, label: fmtF(d.f) })),
    smithMarks: [],
    summary: () => ['Resonances ' + `${lo}-${hi} MHz:`, ...res.dips.map((d) => `${fmtF(d.f)}  SWR ${fmtSWR(d.swr)}  ${nearestBand(d.f)}`)].join('\n'),
  });
}
$('#rRange').addEventListener('change', (e) => { S.rRange = e.target.value; save(); });
$('#rRun').addEventListener('click', (e) => withBusy(e.target, 'Scanning…', runResonances));

// ------------------------------------------------------------------ Calibration
function calRangeForBand() {
  const r = bandRange(S.band), t = targetFor(S.band);
  return { start: Math.max(0.05, Math.min(r.lo, t) * 0.65), stop: Math.min(3000, Math.max(r.hi, t) * 1.35) };
}
function updatePlanText() {
  const r = calRangeForBand();
  $('#planBandText').textContent = `${bandById(S.band).name}: ${fmtF(r.start * 1e6)} to ${fmtF(r.stop * 1e6)}`;
  $$('input[name=plan]').forEach((i) => (i.checked = i.value === S.plan));
  if (!$('#calName').value) $('#calName').value = defaultCalName();
}
function defaultCalName() {
  const d = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return (S.plan === 'range' ? bandById(S.band).name : S.plan === 'hf' ? 'HF + 6 m' : 'Everything') + ', ' + d;
}
$$('input[name=plan]').forEach((i) => i.addEventListener('change', () => { S.plan = i.value; save(); $('#calName').value = defaultCalName(); }));

let calSession = null;
$('#calStart').addEventListener('click', (e) => withBusy(e.target, 'Starting…', async () => {
  if (!STATUS.connected) throw new Error('Connect to the VNA first.');
  stopTune();
  const r = calRangeForBand();
  const plan = await api('cal/start', { plan: S.plan, start: r.start * 1e6, stop: r.stop * 1e6, name: $('#calName').value });
  calSession = { ...plan, done: { open: false, short: false, load: false }, current: 'open', name: $('#calName').value };
  renderWizard();
}));
const STD_TEXT = {
  open: 'Connect the OPEN standard (or leave the port/jumper end open).',
  short: 'Connect the SHORT standard.',
  load: 'Connect the 50 Ω LOAD standard.',
};
function renderWizard(progress) {
  const w = $('#calWizard');
  if (!calSession) { w.hidden = true; w.innerHTML = ''; return; }
  w.hidden = false;
  const c = calSession;
  const allDone = c.done.open && c.done.short && c.done.load;
  w.innerHTML = `<div class="steps">${['open', 'short', 'load'].map((s) => `<div class="step ${c.current === s && !allDone ? 'active' : ''}">
      <div class="s-name">${s.toUpperCase()}</div><div class="s-state">${c.done[s] ? '✓ Measured' : c.current === s ? 'Next' : 'Waiting'}</div></div>`).join('')}</div>
    ${allDone ? `<div class="h-main">All three standards are measured.</div>`
      : `<div>${esc(STD_TEXT[c.current])} Then press <b>Measure</b>. (${c.segments.length} sweep${c.segments.length > 1 ? 's' : ''})</div>`}
    ${c.nodata ? `<div class="h-note">${statusIcon('warning')} The VNA returned no data at ${c.nodata} points so far. Those frequencies will be left out of this calibration.</div>` : ''}
    ${progress != null ? `<div class="progress" role="progressbar" aria-valuenow="${Math.round(progress * 100)}" aria-valuemin="0" aria-valuemax="100"><div style="width:${(progress * 100).toFixed(0)}%"></div></div>` : ''}
    <div class="controls">
      <button class="btn ghost" data-act="cancel">Cancel</button>
      ${allDone ? `<button class="btn primary" data-act="save">Save calibration</button>` : `<button class="btn primary" data-act="measure">Measure ${c.current.toUpperCase()}</button>`}
    </div>`;
  w.querySelector('[data-act=cancel]').addEventListener('click', async () => { calSession = null; renderWizard(); try { STATUS = await api('cal/cancel', {}); renderStatus(); } catch (e) { showError(e.message); } });
  const m = w.querySelector('[data-act=measure]');
  if (m) m.addEventListener('click', () => withBusy(m, 'Measuring…', async () => {
    const std = c.current;
    w.querySelectorAll('button').forEach((b) => (b.disabled = true));
    try {
      for (let i = 0; i < c.segments.length; i++) {
        const r = await api('cal/measure', { standard: std, index: i });
        if (r.nodata) c.nodata = (c.nodata || 0) + r.nodata.count;
        renderWizard((i + 1) / c.segments.length);
        w.querySelectorAll('button').forEach((b) => (b.disabled = true));
      }
      c.done[std] = true;
      c.current = ['open', 'short', 'load'].find((s) => !c.done[s]) || 'load';
    } finally {
      if (calSession === c) renderWizard();   // re-enable the buttons, also after an error
    }
  }));
  const sv = w.querySelector('[data-act=save]');
  if (sv) sv.addEventListener('click', () => withBusy(sv, 'Saving…', async () => {
    STATUS = await api('cal/finish', { name: c.name });
    calSession = null; renderWizard(); renderStatus();
    $('#calWizard').hidden = false;
    $('#calWizard').innerHTML = `<div class="status">${statusIcon('good')}Saved "${esc(c.name)}". It is used automatically for sweeps it covers.</div>`
      + (STATUS.cal_note ? `<div class="h-note">${esc(STATUS.cal_note)}</div>` : '');
  }));
}
function renderCalList() {
  const list = STATUS.calibrations || [];
  const box = $('#calList');
  if (!STATUS.connected) { box.innerHTML = '<p class="lead">Connect to see this VNA\'s calibrations.</p>'; return; }
  if (!list.length) { box.innerHTML = '<p class="lead">None yet. Until you add one, sweeps use the VNA\'s own calibration.</p>'; return; }
  box.innerHTML = `<div class="table-wrap"><table class="data cal-table"><thead><tr><th>Name</th><th>Range</th><th>Points</th><th>Saved</th><th></th></tr></thead><tbody>`
    + list.slice().sort((a, b) => b.created - a.created).map((c) => `<tr><td>${esc(c.name)}</td><td>${fmtF(c.start)} to ${fmtF(c.stop)}</td><td>${c.points}</td>
      <td>${new Date(c.created * 1000).toLocaleString()}</td><td><button class="btn small ghost danger" data-del="${esc(c.id)}">Delete</button></td></tr>`).join('')
    + '</tbody></table></div>';
  $$('[data-del]', box).forEach((b) => b.addEventListener('click', () => withBusy(b, '…', async () => {
    if (!confirm('Delete this calibration?')) return;
    STATUS = await api('cal/delete', { id: b.dataset.del }); renderStatus();
  })));
}

$('#calExport').addEventListener('click', (e) => withBusy(e.target, 'Exporting…', async () => {
  const data = await api('cal/export', {});
  if (!data.calibrations.length) throw new Error('There are no calibrations to export yet.');
  download(`f2-analyzer-calibrations-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data));
}));
$('#calImportBtn').addEventListener('click', () => $('#calImportFile').click());
$('#calImportFile').addEventListener('change', (e) => withBusy($('#calImportBtn'), 'Importing…', async () => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); } catch { throw new Error('That file is not a calibration export (it is not JSON).'); }
  STATUS = await api('cal/import', data);
  renderStatus();
  const im = STATUS.imported || { added: 0, skipped: 0, bad: 0 };
  const other = im.for_this_vna != null ? im.added - im.for_this_vna : 0;
  const parts = [`Imported ${im.added} calibration${im.added === 1 ? '' : 's'}.`];
  if (other) parts.push(`${other} of them belong to another VNA and will show up when it is connected.`);
  if (im.skipped) parts.push(`${im.skipped} ${im.skipped === 1 ? 'was' : 'were'} already here.`);
  if (im.bad) parts.push(`${im.bad} could not be read.`);
  $('#calWizard').hidden = false;
  $('#calWizard').innerHTML = `<div class="status">${statusIcon(im.added ? 'good' : 'warning')}${esc(parts.join(' '))}</div>`;
}));

// ------------------------------------------------------------------ calibrate-first warning
// Shown until acknowledged, then remembered in this browser. Bump GATE_VERSION to show it again to everyone.
const GATE_VERSION = 1;
function showCalGate() {
  const dlg = $('#calGate');
  if (S.calAck >= GATE_VERSION || !dlg || !dlg.showModal) return;
  const acknowledge = (toCal) => {
    S.calAck = GATE_VERSION; save();
    dlg.close();
    if (toCal) { selectTab('cal'); history.replaceState(null, '', '#cal'); window.scrollTo(0, 0); }
  };
  dlg.addEventListener('cancel', (e) => e.preventDefault());                  // Esc doesn't skip it
  dlg.addEventListener('close', () => { if (!(S.calAck >= GATE_VERSION)) dlg.showModal(); });   // nor any other way out
  $('#gateOk').addEventListener('click', () => acknowledge(false));
  $('#gateCal').addEventListener('click', () => acknowledge(true));
  dlg.showModal();
  $('#gateOk').focus();
}

// ------------------------------------------------------------------ start-up
async function init() {
  fillBandSelect($('#aBand'), S.band);
  fillBandSelect($('#tBand'), S.tBand);
  $('#aSpan').value = S.span; $('#aPoints').value = S.points; $('#aLength').value = S.length;
  $('#tSpan').value = S.tSpan; $('#tPoints').value = S.tPoints;
  $('#cType').innerHTML = CABLES.map((c) => `<option value="${c.id}">${esc(c.name)}${c.id !== 'custom' ? ` (VF ${c.vf})` : ''}</option>`).join('');
  $('#rRange').value = S.rRange;
  syncAntennaControls(); syncTuneControls(); syncCableControls(); renderBandChecks();
  applyTheme();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  const [tab, action, view] = location.hash.slice(1).split('/');
  if (view) { antState.view = view; resState.view = view; cableState.view = view; }
  selectTab(tab || S.tab);
  showCalGate();
  if ((await detectBackend()) === 'browser') { ENGINE = new F2Engine.Analyzer(); setupBrowserMode(); } else loadPorts();
  // On the hosted page, reconnect to a VNA this site was already allowed to use (no prompt).
  const ready = ENGINE && ENGINE.serialSupported
    ? api('connect', { auto: true, model: S.vna }).then((st) => { STATUS = st; renderStatus(); })
    : refreshStatus();
  ready.then(() => {
    if (action !== 'run' || !STATUS.connected || !(S.calAck >= GATE_VERSION)) return;
    const btn = { antenna: '#aRun', tune: '#tRun', cable: '#cRun', multi: '#mRun', res: '#rRun' }[tab];
    if (btn) $(btn).click();
    if (tab === 'multi') setTimeout(() => $('#rRun').click(), 50);
  });
  setInterval(() => { if (!tuneOn && !document.hidden) refreshStatus(); }, 15000);
}
init();
