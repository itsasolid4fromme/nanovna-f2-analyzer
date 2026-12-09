'use strict';
/* F2 Antenna Analyzer - in-browser engine.
 *
 * A JavaScript port of rf.py, vna.py and the Analyzer in app.py, so the app can run as a
 * plain web page: the browser talks to the VNA over USB with the Web Serial API (Chrome,
 * Edge), and calibrations are kept in the browser's own storage. Nothing leaves the PC.
 *
 * Engine.request(path, body) answers the same routes, with the same JSON, as app.py's /api/*.
 * Keep the two in step: tests/test_engine.js checks this file against tests/golden.json,
 * which tests/make_golden.py writes from the Python code.
 */
(function (root) {

const APP_NAME = 'F2 Antenna Analyzer';
const APP_VERSION = '1.1';
const IDLE_RESTORE_S = 4.0;

// ---------------------------------------------------------------- small helpers
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const r9 = (v) => Math.round(v * 1e9) / 1e9;
/** Python's "{:g}" for the plain numbers used in messages (MHz values). */
const fmtG = (x) => String(Number(Number(x).toPrecision(6)));

class VNAError extends Error {}
class PortBusy extends VNAError {}

// ---------------------------------------------------------------- complex numbers
const C = (re, im = 0) => ({ re, im });
const cadd = (a, b) => C(a.re + b.re, a.im + b.im);
const csub = (a, b) => C(a.re - b.re, a.im - b.im);
const cmul = (a, b) => C(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re);
const cdiv = (a, b) => {
  const d = b.re * b.re + b.im * b.im;
  return C((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d);
};
const cscale = (a, k) => C(a.re * k, a.im * k);
const cabs = (a) => Math.hypot(a.re, a.im);
const cexpi = (t) => C(Math.cos(t), Math.sin(t));          // e^(i t)
const cphase = (a) => Math.atan2(a.im, a.re);
const isZero = (a) => a.re === 0 && a.im === 0;
const pair = (v) => C(Number(v[0]), Number(v[1]));
const toPair = (a) => [a.re, a.im];

// ================================================================ rf.py
const Z0 = 50.0;
const C0 = 299792458.0;
const SWR_CAP = 999.0;

function swr(g) {
  const m = cabs(g);
  return m >= 0.998 ? SWR_CAP : (1 + m) / (1 - m);
}

function zin(g, z0 = Z0) {
  const d = C(1 - g.re, -g.im);
  if (cabs(d) < 1e-9) return C(1e9, 0);
  return cscale(cdiv(C(1 + g.re, g.im), d), z0);
}

function returnLossDb(g) {
  const m = cabs(g);
  return m < 1e-6 ? 99.0 : -20 * Math.log10(m);
}

function bisectRight(a, x) {
  let lo = 0, hi = a.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (x < a[mid]) hi = mid; else lo = mid + 1; }
  return lo;
}
function bisectLeft(a, x) {
  let lo = 0, hi = a.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}

/** Linear interpolation of a complex series; clamps outside the range. */
function interpComplex(xs, ys, x) {
  if (x <= xs[0]) return ys[0];
  if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
  const i = bisectRight(xs, x) - 1;
  const x0 = xs[i], x1 = xs[i + 1];
  const t = x1 === x0 ? 0 : (x - x0) / (x1 - x0);
  return cadd(ys[i], cscale(csub(ys[i + 1], ys[i]), t));
}

function linspace(a, b, n) {
  if (n === 1) return [a];
  const step = (b - a) / (n - 1);
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = a + i * step;
  return out;
}

// ---------------------------------------------------------------- calibration
/** One-port error terms from measured ideal OPEN (+1), SHORT (-1), LOAD (0).
 *  Model: gm = e00 + e10e01 * g / (1 - e11 * g) */
function solveOsl(mo, ms, ml) {
  const e00 = ml;
  const a = csub(mo, e00);
  const b = csub(ms, e00);
  if (cabs(csub(a, b)) < 1e-12) throw new VNAError('OPEN and SHORT measured the same - check the standards');
  const e11 = cdiv(cadd(a, b), csub(a, b));
  const et = cmul(a, csub(C(1), e11));
  return [e00, e11, et];
}

function correct(gm, e00, e11, et) {
  const d = csub(gm, e00);
  const den = cadd(et, cmul(e11, d));
  if (cabs(den) < 1e-15) return C(1, 0);
  return cdiv(d, den);
}

function newId() {
  if (root.crypto && root.crypto.randomUUID) return root.crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  let s = '';
  for (let i = 0; i < 10; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

/** A saved one-port calibration: error terms on a sorted frequency grid. */
class CalSet {
  constructor(d) {
    if (!d || typeof d.id !== 'string' || !Array.isArray(d.freqs) || !Array.isArray(d.e00)
        || !Array.isArray(d.e11) || !Array.isArray(d.et) || !d.freqs.length
        || d.e00.length !== d.freqs.length || d.e11.length !== d.freqs.length || d.et.length !== d.freqs.length) {
      throw new VNAError('Not a calibration');
    }
    this.id = d.id;
    this.name = d.name ?? 'Calibration';
    this.created = d.created ?? 0;
    this.sn = d.sn ?? '';
    this.plan = d.plan ?? '';
    this.freqs = d.freqs.map(Number);
    this.e00 = d.e00.map(pair);
    this.e11 = d.e11.map(pair);
    this.et = d.et.map(pair);
    if (this.freqs.some((f) => !Number.isFinite(f))) throw new VNAError('Not a calibration');
    this.extra = {};
    if ('device_cal' in d) this.extra.device_cal = d.device_cal;
  }

  static fromMeasurements(freqs, mo, ms, ml, meta = {}) {
    const rows = freqs.map((f, i) => [f, mo[i], ms[i], ml[i]]).sort((a, b) => a[0] - b[0]);
    const f2 = [], e00 = [], e11 = [], et = [];
    for (const [f, o, s, l] of rows) {
      if (f2.length && Math.abs(f - f2[f2.length - 1]) < 1.0) continue;   // segment boundary duplicate
      const [a, b, c] = solveOsl(o, s, l);
      f2.push(f); e00.push(a); e11.push(b); et.push(c);
    }
    const d = {
      id: meta.id || newId(),
      name: meta.name || 'Calibration',
      created: meta.created || Date.now() / 1000,
      sn: meta.sn ?? '',
      plan: meta.plan ?? '',
      freqs: f2,
      e00: e00.map(toPair),
      e11: e11.map(toPair),
      et: et.map(toPair),
    };
    if ('device_cal' in meta) d.device_cal = meta.device_cal;
    return new CalSet(d);
  }

  toDict() {
    const rp = (v) => [r9(v.re), r9(v.im)];
    return Object.assign({
      id: this.id, name: this.name, created: this.created, sn: this.sn, plan: this.plan,
      freqs: this.freqs, e00: this.e00.map(rp), e11: this.e11.map(rp), et: this.et.map(rp),
    }, this.extra);
  }

  summary() {
    return { id: this.id, name: this.name, created: this.created, plan: this.plan,
      start: this.freqs[0], stop: this.freqs[this.freqs.length - 1], points: this.freqs.length, sn: this.sn };
  }

  covers(start, stop) {
    const tol = 1e-3;
    return start >= this.freqs[0] * (1 - tol) && stop <= this.freqs[this.freqs.length - 1] * (1 + tol);
  }

  /** Largest gap between calibration points across [start, stop]. */
  localStep(start, stop) {
    const i0 = Math.max(bisectRight(this.freqs, start) - 1, 0);
    const i1 = Math.min(bisectLeft(this.freqs, stop) + 1, this.freqs.length - 1);
    if (i1 <= i0) return Infinity;
    let m = -Infinity;
    for (let i = i0; i < i1; i++) m = Math.max(m, this.freqs[i + 1] - this.freqs[i]);
    return m;
  }

  apply(freqs, gm) {
    return freqs.map((f, i) => correct(gm[i], interpComplex(this.freqs, this.e00, f),
      interpComplex(this.freqs, this.e11, f), interpComplex(this.freqs, this.et, f)));
  }
}

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

/** Calibrations, kept in the browser's localStorage (all VNAs, keyed by serial number). */
class CalStore {
  constructor(storage, key = 'f2a.calibrations') {
    this.storage = storage || memoryStorage();
    this.key = key;
    this.sets = [];
    this.load();
  }

  load() {
    let raw = null;
    try { raw = this.storage.getItem(this.key); } catch { raw = null; }
    this.sets = [];
    if (!raw) return;
    try {
      for (const d of JSON.parse(raw).calibrations || []) {
        try { this.sets.push(new CalSet(d)); } catch { /* skip a damaged entry */ }
      }
    } catch { /* unreadable: start empty, the old text stays until the next save */ }
  }

  save() {
    try {
      this.storage.setItem(this.key, JSON.stringify({ calibrations: this.sets.map((s) => s.toDict()) }));
    } catch (e) {
      throw new VNAError(`The browser would not store the calibration (${e && e.name || e}). Its storage for this `
        + 'site may be full: export your calibrations, delete old ones, and try again.');
    }
  }

  add(cs) {
    this.sets.push(cs);
    try { this.save(); } catch (e) { this.sets.pop(); throw e; }
  }

  delete(calId) {
    const n = this.sets.length;
    const keep = this.sets.filter((s) => s.id !== calId);
    if (keep.length === n) return false;
    const old = this.sets;
    this.sets = keep;
    try { this.save(); } catch (e) { this.sets = old; throw e; }
    return true;
  }

  forDevice(sn) { return this.sets.filter((s) => s.sn === sn); }

  /** The covering calibration with the finest point spacing; newest wins ties. */
  best(start, stop, sn) {
    const centre = (start + stop) / 2;
    const cands = this.forDevice(sn).filter((s) => s.covers(start, stop)
      && s.localStep(start, stop) <= Math.max(0.05 * centre, 1.0));   // no stretching over holes
    if (!cands.length) return null;
    let best = null, bk = null;
    for (const s of cands) {
      const k = [s.localStep(start, stop), -s.created];
      if (!best || k[0] < bk[0] || (k[0] === bk[0] && k[1] < bk[1])) { best = s; bk = k; }
    }
    return best;
  }
}

// Calibration plans: lists of [start, stop, points] segments.
// Octave edges between the VNA's own limits; for 50 kHz to 3 GHz this is rf.py's FULL_EDGES.
const OCTAVE_EDGES = [500e3, 1e6, 2e6, 4e6, 8e6, 16e6, 32e6, 64e6, 128e6, 256e6, 512e6, 1024e6, 2048e6, 4096e6];

function planEdges(fMin, fMax) {
  return [fMin, ...OCTAVE_EDGES.filter((e) => e > fMin * 1.1 && e < fMax * 0.9), fMax];
}

/** OSL calibration plan for a VNA covering fMin..fMax with at most maxPoints per scan.
 *  Every edge-to-edge segment gets 201 points, split into scans the VNA can take. */
function calPlan(kind, start = 0, stop = 0, opts = {}) {
  const fMin = opts.fMin ?? 50e3, fMax = opts.fMax ?? 3000e6, maxPoints = opts.maxPoints ?? 201;
  let e;
  if (kind === 'full') e = planEdges(fMin, fMax);
  else if (kind === 'hf') e = planEdges(fMin, Math.min(fMax, 64e6));
  else if (kind === 'range') return planSegments(start, stop, 401, maxPoints);
  else throw new VNAError(`unknown calibration plan '${kind}'`);
  const out = [];
  for (let i = 0; i < e.length - 1; i++) out.push(...planSegments(e[i], e[i + 1], 201, maxPoints));
  return out;
}

/** Split a linear sweep into <=maxPoints scans with the same overall spacing. */
function planSegments(start, stop, points, maxPoints = 201) {
  if (points <= maxPoints) return [[start, stop, points]];
  const step = (stop - start) / (points - 1);
  const nseg = Math.ceil(points / maxPoints);
  const base = Math.floor(points / nseg), extra = points % nseg;
  const segs = [];
  let i = 0;
  for (let s = 0; s < nseg; s++) {
    const n = base + (s < extra ? 1 : 0);
    segs.push([start + i * step, start + (i + n - 1) * step, n]);
    i += n;
  }
  return segs;
}

// ---------------------------------------------------------------- antenna analysis
function verdict(s) {
  if (s == null) return { level: 'unknown', label: 'Target outside sweep' };
  if (s <= 1.5) return { level: 'good', label: 'Excellent' };
  if (s <= 2.0) return { level: 'good', label: 'Good' };
  if (s <= 3.0) return { level: 'warning', label: 'Fair - a tuner will help' };
  if (s <= 5.0) return { level: 'serious', label: 'Poor' };
  return { level: 'critical', label: 'Bad match' };
}

/** Parabolic refinement of a sampled minimum. */
function refineMin(freqs, vals, i) {
  if (i > 0 && i < vals.length - 1) {
    const y0 = vals[i - 1], y1 = vals[i], y2 = vals[i + 1];
    const den = y0 - 2 * y1 + y2;
    if (den > 0) {
      const p = 0.5 * (y0 - y2) / den;
      if (p > -1 && p < 1) {
        const step = (freqs[i + 1] - freqs[i - 1]) / 2;
        return [freqs[i] + p * step, y1 - 0.25 * (y0 - y2) * p];
      }
    }
  }
  return [freqs[i], vals[i]];
}

/** Centre of the bottom of the dip: steadier than the single lowest point on a flat, noisy
 *  minimum. Falls back to the refined minimum when the dip runs off the sweep. */
function dipCenter(freqs, swrs, iMin, swrMin, fallback) {
  const th = swrMin + Math.max(0.08, 0.2 * (swrMin - 1));
  const r = regionBelow(freqs, swrs, iMin, Math.max(th, swrs[iMin]));
  if (!r || r.lo_open || r.hi_open) return fallback;
  return (r.lo + r.hi) / 2;
}

/** Contiguous frequency span around iMin where SWR <= th (interpolated edges). */
function regionBelow(freqs, swrs, iMin, th) {
  if (swrs[iMin] > th) return null;
  const n = swrs.length;
  let i = iMin;
  while (i > 0 && swrs[i - 1] <= th) i--;
  const loOpen = i === 0;
  const lo = loOpen ? freqs[0] : cross(freqs[i - 1], swrs[i - 1], freqs[i], swrs[i], th);
  let j = iMin;
  while (j < n - 1 && swrs[j + 1] <= th) j++;
  const hiOpen = j === n - 1;
  const hi = hiOpen ? freqs[n - 1] : cross(freqs[j], swrs[j], freqs[j + 1], swrs[j + 1], th);
  return { lo, hi, width: hi - lo, lo_open: loOpen, hi_open: hiOpen };
}

function cross(f0, y0, f1, y1, th) {
  if (y1 === y0) return f0;
  return f0 + (th - y0) * (f1 - f0) / (y1 - y0);
}

function reactanceZeros(freqs, zs) {
  const out = [];
  for (let k = 0; k < zs.length - 1; k++) {
    const x0 = zs[k].im, x1 = zs[k + 1].im;
    if (x0 === 0 || (x0 < 0) !== (x1 < 0)) {
      const t = x0 === x1 ? 0 : x0 / (x0 - x1);
      const f = freqs[k] + t * (freqs[k + 1] - freqs[k]);
      const r = zs[k].re + t * (zs[k + 1].re - zs[k].re);
      out.push({ f, r, series: x1 > x0 });
    }
  }
  return out;
}

/** Fraction of [lo, hi] with SWR <= th (only the part inside the sweep counts). */
function bandCoverage(freqs, gammas, lo, hi, th = 2.0, samples = 200) {
  if (hi <= lo) return swr(interpComplex(freqs, gammas, lo)) <= th ? 1.0 : 0.0;
  const a = Math.max(lo, freqs[0]), b = Math.min(hi, freqs[freqs.length - 1]);
  if (b <= a) return null;
  let ok = 0;
  for (const f of linspace(lo, hi, samples)) {
    if (a <= f && f <= b && swr(interpComplex(freqs, gammas, f)) <= th) ok++;
  }
  return ok / samples;
}

function equivalentLc(z, f) {
  const x = z.im;
  const w = 2 * Math.PI * f;
  if (Math.abs(x) < 1e-6 || f <= 0) return {};
  if (x > 0) return { kind: 'L', value: x / w };     // henry
  return { kind: 'C', value: -1 / (w * x) };         // farad
}

function argMin(vals, lo = 0, hi = vals.length - 1) {
  let k = lo;
  for (let i = lo + 1; i <= hi; i++) if (vals[i] < vals[k]) k = i;
  return k;
}

function antennaAnalysis(freqs, gammas, target, band = null, lengthM = null) {
  const n = freqs.length;
  const swrs = gammas.map(swr);
  const zs = gammas.map((g) => zin(g));
  const iMin = argMin(swrs);
  let [fMin, swrMin] = refineMin(freqs, swrs, iMin);
  swrMin = Math.max(1.0, swrMin);
  fMin = dipCenter(freqs, swrs, iMin, swrMin, fMin);
  let edge = null;
  if (iMin <= 1 && swrs[0] <= swrs[Math.min(2, n - 1)]) edge = 'low';
  else if (iMin >= n - 2 && swrs[n - 1] <= swrs[Math.max(n - 3, 0)]) edge = 'high';

  const inRange = freqs[0] <= target && target <= freqs[n - 1];
  const gT = inRange ? interpComplex(freqs, gammas, target) : null;
  const swrT = gT ? swr(gT) : null;
  const zT = gT ? zin(gT) : null;

  const zeros = reactanceZeros(freqs, zs);
  let res = null;
  for (const z of zeros) if (!res || Math.abs(z.f - fMin) < Math.abs(res.f - fMin)) res = z;
  if (res && Math.abs(res.f - fMin) > 0.05 * fMin) res = null;

  const bw2 = regionBelow(freqs, swrs, iMin, 2.0);
  const bw15 = regionBelow(freqs, swrs, iMin, 1.5);
  const cov = band ? bandCoverage(freqs, gammas, band[0], band[1]) : null;

  const hint = lengthHint(fMin, swrMin, target, edge, lengthM, swrT, zs[iMin].re, inRange);
  return {
    target,
    swr_target: swrT,
    z_target: zT ? toPair(zT) : null,
    lc_target: zT ? equivalentLc(zT, target) : {},
    rl_target: gT ? returnLossDb(gT) : null,
    verdict: verdict(swrT),
    f_min: fMin,
    swr_min: swrMin,
    z_min: toPair(zs[iMin]),
    min_at_edge: edge,
    resonance: res,
    bw2,
    bw15,
    band_coverage: cov,
    hint,
  };
}

function lengthHint(fMin, swrMin, target, edge, lengthM, swrT, rMin, inRange) {
  if (edge) {
    const side = edge === 'low' ? 'below' : 'above';
    const what = edge === 'low' ? 'too long' : 'too short';
    return { kind: 'out_of_range',
      text: `The SWR dip is ${side} the sweep: the antenna is probably ${what}, `
        + 'or it has no resonance near here. Widen the sweep to find it.' };
  }
  const delta = (fMin - target) / target;
  const pct = Math.abs(delta) * 100;
  const out = { pct, f_res: fMin };
  const mhz = (fMin / 1e6).toFixed(3);
  if (swrMin > 2.5) {
    return Object.assign(out, { kind: 'matching',
      text: `Even at its best point (${mhz} MHz) the SWR is ${swrMin.toFixed(1)}. `
        + `Length alone won't fix that: the feedpoint is about ${rMin.toFixed(0)} Ω, `
        + 'so look at the match (balun/unun, feedpoint, radials or counterpoise).' });
  }
  if (pct < 0.3) {
    return Object.assign(out, { kind: 'on_target',
      text: `The dip is on target (${mhz} MHz). No length change needed.` });
  }
  const ratio = fMin / target;   // new length = old length * ratio
  if (delta < 0) {
    Object.assign(out, { kind: 'shorten',
      text: `The dip is at ${mhz} MHz, ${pct.toFixed(1)}% below target, `
        + `so the antenna is too long. Shorten it by about ${pct.toFixed(1)}%.` });
  } else {
    Object.assign(out, { kind: 'lengthen',
      text: `The dip is at ${mhz} MHz, ${pct.toFixed(1)}% above target, `
        + `so the antenna is too short. Lengthen it by about ${pct.toFixed(1)}%.` });
  }
  if (lengthM) {
    const nw = lengthM * ratio;
    out.length_m = lengthM;
    out.new_length_m = nw;
    out.change_m = nw - lengthM;
  }
  out.note = swrT != null && swrT <= 1.5
    ? 'It is already a good match at the target, so this is optional.'
    : 'Trim about half of that first, then check again: tips interact with nearby objects.';
  return out;
}

function pick(obj, keys) {
  const o = {};
  for (const k of keys) o[k] = obj[k];
  return o;
}

function tuneSummary(freqs, gammas, target) {
  return pick(antennaAnalysis(freqs, gammas, target), ['target', 'swr_target', 'z_target', 'rl_target',
    'verdict', 'f_min', 'swr_min', 'min_at_edge', 'bw2', 'hint']);
}

/** Every contiguous region with SWR below threshold, reported by its best point. */
function findDips(freqs, gammas, threshold = 3.0, maxDips = 24) {
  const swrs = gammas.map(swr);
  const dips = [];
  const n = swrs.length;
  let i = 0;
  while (i < n) {
    if (swrs[i] < threshold) {
      let j = i;
      while (j + 1 < n && swrs[j + 1] < threshold) j++;
      const k = argMin(swrs, i, j);
      const [f, s] = refineMin(freqs, swrs, k);
      const z = zin(gammas[k]);
      dips.push({ f, swr: Math.max(1.0, s), z: toPair(z), bw2: regionBelow(freqs, swrs, k, 2.0),
        lo: freqs[i], hi: freqs[j] });
      i = j + 1;
    } else {
      i++;
    }
  }
  dips.sort((a, b) => a.swr - b.swr);
  return dips.slice(0, maxDips).sort((a, b) => a.f - b.f);
}

// ---------------------------------------------------------------- cable analysis
/** Sweep that keeps the phase step per point below pi/2 for cables up to maxLenM. */
function cablePlan(maxLenM, vf, points = 401, fStart = 1e6, fCap = 1000e6) {
  const tauRound = 2 * maxLenM / (vf * C0);
  const step = 1 / (4 * tauRound);
  const stop = Math.min(fCap, fStart + step * (points - 1));
  return [fStart, stop, points];
}

function pyRound(x) {   // Python's round(): halves go to the even neighbour
  const r = Math.round(x);
  return (Math.abs(x % 1) === 0.5 && r % 2 !== 0) ? r - 1 : r;
}

function unwrap(phases) {
  const out = [phases[0]];
  for (let k = 1; k < phases.length; k++) {
    let d = phases[k] - out[out.length - 1];
    d -= 2 * Math.PI * pyRound(d / (2 * Math.PI));
    out.push(out[out.length - 1] + d);
  }
  return out;
}

function linfit(xs, ys, ws = null) {
  ws = ws || xs.map(() => 1.0);
  let sw = 0, sx = 0, sy = 0;
  for (let i = 0; i < xs.length; i++) { sw += ws[i]; sx += ws[i] * xs[i]; sy += ws[i] * ys[i]; }
  const mx = sx / sw, my = sy / sw;
  let sxx = 0, sxy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxx += ws[i] * (xs[i] - mx) ** 2;
    sxy += ws[i] * (xs[i] - mx) * (ys[i] - my);
  }
  const slope = sxx ? sxy / sxx : 0.0;
  return [slope, my - slope * mx];
}

/** Band-pass time-domain response (Hann window), as reflection magnitude vs distance. */
function tdr(freqs, gammas, vf, maxDistM, bins = 400) {
  const n = freqs.length;
  const w = [];
  for (let k = 0; k < n; k++) w.push(0.5 - 0.5 * Math.cos(2 * Math.PI * (k + 0.5) / n));
  const sw = w.reduce((a, b) => a + b, 0);
  const wg = gammas.map((g, k) => cscale(g, w[k]));
  const dist = [], mag = [];
  for (let m = 0; m < bins; m++) {
    const d = maxDistM * m / (bins - 1);
    const t = 2 * d / (vf * C0);
    let ar = 0, ai = 0;
    for (let k = 0; k < n; k++) {
      const ph = 2 * Math.PI * freqs[k] * t;
      const c = Math.cos(ph), s = Math.sin(ph);
      ar += wg[k].re * c - wg[k].im * s;
      ai += wg[k].re * s + wg[k].im * c;
    }
    dist.push(d);
    mag.push(Math.hypot(ar, ai) / sw);
  }
  return [dist, mag];
}

function cableAnalysis(freqs, gammas, vf, maxLenM, end = 'open', knownLengthM = null) {
  const mags = gammas.map(cabs);
  const meanMag = mags.reduce((a, b) => a + b, 0) / mags.length;
  const result = { vf, end, max_len_m: maxLenM, mean_mag: meanMag };

  const [tdist, tmag] = tdr(freqs, gammas, vf, 2 * maxLenM);
  // Ignore the connector / near-end region when looking for the far end.
  const minD = 0.3 * C0 * vf / (2 * (freqs[freqs.length - 1] - freqs[0]));
  let peakI = -1;
  for (let i = 0; i < tdist.length; i++) if (tdist[i] >= minD && (peakI < 0 || tmag[i] > tmag[peakI])) peakI = i;
  if (peakI < 0) peakI = 0;
  result.tdr = { dist_m: tdist, mag: tmag, peak_m: tdist[peakI], peak_mag: tmag[peakI] };

  if (meanMag < 0.3) {
    result.terminated = true;
    result.message = 'The far end looks terminated (an antenna or load is attached). '
      + 'Length and loss need the far end open or shorted. '
      + 'The TDR still shows where the bumps are.';
    return result;
  }
  result.terminated = false;

  const ph = unwrap(gammas.map(cphase));
  const [slope] = linfit(freqs, ph);
  const tauRound = -slope / (2 * Math.PI);
  const tau = tauRound / 2;
  const length = tau * C0 * vf;
  const resid = freqs.map((f, i) => ph[i] - slope * f);
  const meanR = resid.reduce((a, b) => a + b, 0) / resid.length;
  const rms = Math.sqrt(resid.reduce((a, r) => a + (r - meanR) ** 2, 0) / resid.length);
  Object.assign(result, { delay_ns: tau * 1e9, length_m: length, length_ft: length / 0.3048,
    phase_fit_rms_deg: rms * 180 / Math.PI });

  const warn = [];
  if (length > maxLenM * 1.05 || result.tdr.peak_m > maxLenM * 1.05) {
    warn.push("The cable may be longer than the 'max length' setting. Pick a longer max length and check again.");
  }
  if (tau <= 0) warn.push('The phase did not rotate as expected. Is a cable connected?');
  if (Math.abs(result.tdr.peak_m - length) > Math.max(0.5, 0.15 * length) && !warn.length) {
    warn.push('The phase and TDR estimates disagree. Check for adapters or a damaged cable.');
  }
  if (knownLengthM && tau > 0) result.measured_vf = knownLengthM / (tau * C0);
  result.warnings = warn;

  // One-way loss: |gamma| at an open/short end is 1, so the round trip costs 2x the loss.
  const loss = mags.map((m) => Math.max(0.0, -20 * Math.log10(Math.max(m, 1e-6)) / 2));
  const xs = freqs.map((f) => Math.sqrt(f / 1e6));
  // Fit loss = a*sqrt(f) + b*f (conductor + dielectric), least squares through origin.
  let s11 = 0, s12 = 0, s22 = 0, r1 = 0, r2 = 0;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i];
    s11 += x * x; s12 += x * x * x; s22 += (x * x) ** 2;
    r1 += x * loss[i]; r2 += x * x * loss[i];
  }
  const det = s11 * s22 - s12 * s12;
  let a = 0.0, b = 0.0;
  if (det) {
    a = (r1 * s22 - r2 * s12) / det;
    b = (s11 * r2 - s12 * r1) / det;
  }
  if (b < 0) { a = s11 ? r1 / s11 : 0.0; b = 0.0; }
  if (a < 0) { a = 0.0; b = s22 ? r2 / s22 : 0.0; }
  const fit = (f) => a * Math.sqrt(f / 1e6) + b * f / 1e6;

  const marks = [1.8e6, 3.5e6, 7e6, 14e6, 28e6, 50e6, 146e6, 222e6, 440e6, 915e6];
  const pts = marks.filter((f) => freqs[0] <= f && f <= freqs[freqs.length - 1]).map((f) => ({ f, db: fit(f) }));
  result.loss = { freqs, db: loss, fit: freqs.map(fit), marks: pts };
  if (length > 0.2) result.loss.per100m_at = pts.map((p) => ({ f: p.f, db: p.db * 100 / length }));
  return result;
}

// ================================================================ devices (vna.py, many models)
const PROMPT = 'ch> ';
const MIN_POINTS = 11, MAX_POINTS = 201;
const F_MIN = 50000, F_MAX = 3000000000;          // NanoVNA-F V2, the defaults
const USB_IDS = { shell: [0x0483, 0x5740], v2: [0x04B4, 0x0008] };

/** The VNAs the app knows. `match` is looked for in the `info` reply (first match wins, so the
 *  more specific names come first); proto is 'shell' (text shell, "ch>" prompt) or 'v2'
 *  (the NanoVNA V2 / LiteVNA binary register protocol). maxPoints is per scan command. */
const MODELS = [
  { id: 'auto', label: 'Auto-detect' },
  { id: 'f_v2', label: 'NanoVNA-F V2', proto: 'shell', match: 'NanoVNA-F_V2', fMin: 50e3, fMax: 3000e6, maxPoints: 201, centerSpan: true },
  { id: 'f_v3', label: 'NanoVNA-F V3', proto: 'shell', match: 'NanoVNA-F_V3', fMin: 1e6, fMax: 6000e6, maxPoints: 201 },
  { id: 'f', label: 'NanoVNA-F', proto: 'shell', match: 'NanoVNA-F', fMin: 50e3, fMax: 1500e6, maxPoints: 101 },
  { id: 'h4', label: 'NanoVNA-H4', proto: 'shell', match: 'NanoVNA-H 4', fMin: 50e3, fMax: 1500e6, maxPoints: 101 },
  { id: 'h', label: 'NanoVNA-H', proto: 'shell', match: 'NanoVNA-H', fMin: 50e3, fMax: 1500e6, maxPoints: 101 },
  { id: 'nanovna', label: 'NanoVNA (original)', proto: 'shell', match: 'NanoVNA', fMin: 50e3, fMax: 900e6, maxPoints: 101 },
  { id: 'v2', label: 'NanoVNA V2 / V2 Plus4', proto: 'v2', fMin: 50e3, fMax: 3000e6, maxPoints: 201 },
  { id: 'lite', label: 'LiteVNA 64', proto: 'v2', fMin: 50e3, fMax: 6300e6, maxPoints: 201, lite: true },
];
const MATCH_ORDER = ['h4', 'h', 'f_v2', 'f_v3', 'f', 'nanovna'];   // NanoVNA-Saver's order
const modelById = (id) => MODELS.find((m) => m.id === id) || null;

function modelFromInfo(text) {
  for (const id of MATCH_ORDER) if (text.includes(modelById(id).match)) return modelById(id);
  return null;
}

function fmtMHz(hz) {
  if (hz < 1e6) return `${fmtG(hz / 1e3)} kHz`;
  const m = hz / 1e6;
  return m >= 1000 ? `${fmtG(m / 1000)} GHz` : `${fmtG(m)} MHz`;
}

/** Best guess at whether the VNA's own calibration is switched on, from `cal` output. */
function parseCalApplied(text) {
  const t = String(text).trim().toLowerCase();
  if (!t) return null;
  if (t.includes("cal'ed") || t.includes('caled')) return true;   // F V2 prints e.g. "load open short cal'ed"
  if (/\b(off|disabled?|none|not)\b/.test(t)) return false;
  if (/\b(on|enabled?|applied)\b/.test(t)) return true;
  if (/\bc\d\b|\bc\*|\bosl/.test(t) || /\b[osltd]\b/.test(t)) return true;
  return null;
}

/** The VNA's own sweep setting. `sweep` prints "start stop points" in start/stop mode and
 *  "center -span points" in center/span mode (a negative second number). */
function parseSweep(line) {
  const parts = String(line || '').trim().split(/\s+/).slice(0, 3).map(Number);
  if (parts.length < 3 || parts.some((v) => !Number.isFinite(v))) return null;
  const [a, b, n] = parts.map(Math.trunc);
  if (b > 0) return { mode: 'startstop', start: a, stop: b, points: n };
  return { mode: 'centerspan', center: a, span: -b, points: n };
}

// ---------------------------------------------------------------- the USB serial link
/** A Web Serial port with a background reader that collects every byte it receives. */
class SerialLink {
  constructor(port) {
    this.port = port;
    this.buf = new Uint8Array(4096);
    this.len = 0;
    this.waiters = [];
    this.reader = null;
    this.loop = null;
    this.done = false;
    this.closing = false;
  }

  async open() {
    try {
      await this.port.open({ baudRate: 115200, bufferSize: 65536 });
    } catch (e) {
      const msg = (e && e.message) || String(e);
      if (e && e.name === 'InvalidStateError') {
        throw new VNAError('The VNA is already open in this page. Disconnect, then connect again.');
      }
      if (e && e.name === 'NetworkError') {
        throw new PortBusy('The VNA is in use by another program or browser tab. Close NanoVNA-App, '
          + 'NanoVNA-Saver or the other tab, then connect again.');
      }
      throw new VNAError(`Could not open the VNA's USB port: ${msg}`);
    }
    try { await this.port.setSignals({ dataTerminalReady: true, requestToSend: true }); } catch { /* optional */ }
    this.loop = this.readLoop();
  }

  async readLoop() {
    try {
      while (this.port.readable && !this.closing) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            if (value && value.length) { this.push(value); this.wake(); }
          }
        } catch (e) {
          this.readError = e;   // framing/overrun errors give a fresh stream; a lost device ends the loop
        } finally {
          try { this.reader.releaseLock(); } catch { /* already released */ }
          this.reader = null;
        }
      }
    } finally {
      this.done = true;
      this.wake();
    }
  }

  push(bytes) {
    if (this.len + bytes.length > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.len + bytes.length));
      nb.set(this.buf.subarray(0, this.len));
      this.buf = nb;
    }
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }

  clear() { this.len = 0; }
  bytes() { return this.buf.subarray(0, this.len); }
  text() {
    let s = '';
    for (let i = 0; i < this.len; i += 8192) s += String.fromCharCode.apply(null, this.buf.subarray(i, Math.min(this.len, i + 8192)));
    return s;
  }
  endsWith(str) {
    if (this.len < str.length) return false;
    for (let i = 0; i < str.length; i++) if (this.buf[this.len - str.length + i] !== str.charCodeAt(i)) return false;
    return true;
  }

  /** Wait until nothing has arrived for quietMs (late replies to earlier input), then empty. */
  async drain(quietMs = 150, maxMs = 1500) {
    const end = now() + maxMs / 1000;
    let seen = -1;
    while (seen !== this.len && now() < end) {
      seen = this.len;
      await sleep(quietMs);
    }
    this.clear();
  }

  wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }

  /** Wait until pred() is true; false on timeout. */
  async until(pred, ms) {
    const deadline = now() + ms / 1000;
    while (!pred()) {
      if (this.done) throw new VNAError('Lost the USB connection to the VNA.');
      const left = deadline - now();
      if (left <= 0) return false;
      await Promise.race([new Promise((r) => this.waiters.push(r)), sleep(Math.min(left * 1000, 250))]);
    }
    return true;
  }

  async write(data) {
    if (!this.port.writable) throw new VNAError('Lost the USB connection to the VNA.');
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : Uint8Array.from(data);
    const w = this.port.writable.getWriter();
    let timer;
    try {
      await Promise.race([
        w.write(bytes),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new VNAError('The VNA stopped taking commands. Unplug it, plug it back in and connect again.')), 3000);
        }),
      ]);
    } catch (e) {
      if (e instanceof VNAError) throw e;
      throw new VNAError(`Lost the USB connection to the VNA (${(e && e.message) || e})`);
    } finally {
      clearTimeout(timer);
      try { w.releaseLock(); } catch { /* a stuck write keeps the lock */ }
    }
  }

  async close() {
    this.closing = true;
    try { if (this.reader) await this.reader.cancel(); } catch { /* gone */ }
    try { await this.loop; } catch { /* ended */ }
    try { await this.port.close(); } catch { /* unplugged */ }
  }
}

/** Which protocol answers on this link: 'shell' (prompt "ch>") or 'v2' (INDICATE reply "2").
 *  A carriage return is harmless to both: the shell prints a prompt, a V2 reads it as INDICATE. */
async function probeProtocol(link) {
  for (let k = 0; k < 3; k++) {
    link.clear();
    await link.write('\r\r');
    await link.until(() => link.text().includes('ch>'), 400);
    const t = link.text();
    if (t.includes('ch>')) { await link.drain(); return 'shell'; }
    if (link.len && link.buf[0] === 0x32) { await link.drain(); return 'v2'; }
  }
  return null;
}

// ---------------------------------------------------------------- shared device behaviour
class DeviceBase {
  applyModel(m) {
    this.modelId = m.id;
    this.fMin = m.fMin;
    this.fMax = m.fMax;
    this.maxPoints = m.maxPoints;
  }

  get origRange() {
    const sw = this.origSweep;
    if (!sw) return null;
    if (sw.mode === 'startstop') return [sw.start, sw.stop];
    return [sw.center - sw.span / 2, sw.center + sw.span / 2];
  }

  /** raw=true: switch the VNA's own calibration off so app calibration applies to raw data. */
  async setRaw(raw) {
    if (raw === this.raw) return;
    if (this.origCalOn !== false) await this.command(raw ? 'cal off' : 'cal on');
    this.raw = raw;
    this.dirty = true;
  }

  /** Put the VNA back the way the user had it (its own cal and sweep range). */
  async restore() {
    try {
      await this.setRaw(false);
      const sw = this.origSweep;
      if (sw && sw.mode === 'startstop') {
        await this.command(`sweep ${sw.start} ${sw.stop} ${sw.points}`);
      } else if (sw && this.centerSpan) {
        await this.command(`sweep center ${sw.center}`);
        await this.command(`sweep span ${sw.span}`);
        await this.command(`sweep points ${sw.points}`);
      } else if (sw) {          // other firmwares: same range, given as start/stop
        await this.command(`sweep ${Math.round(sw.center - sw.span / 2)} ${Math.round(sw.center + sw.span / 2)} ${sw.points}`);
      }
    } finally {
      this.dirty = false;
    }
  }

  baseDescribe() {
    return { port: this.port, model: this.model, model_id: this.modelId, version: this.version, sn: this.sn,
      build: (this.info && this.info['Build time']) || this.build || '', device_cal: this.calText,
      device_cal_on: this.origCalOn, device_sweep: this.origRange, f_min: this.fMin, f_max: this.fMax,
      max_points: this.maxPoints, needs_app_cal: !!this.needsAppCal, sim: !!this.sim };
  }
}

// ---------------------------------------------------------------- text-shell VNAs
/** NanoVNA, -H, -H4, -F, -F V2, -F V3: the ChibiOS text shell (prompt "ch> ") over USB CDC. */
class ShellVNA extends DeviceBase {
  constructor(link, chosen) {
    super();
    this.sim = false;
    this.link = link;
    this.chosen = chosen;       // the model picked in the list (null = auto-detect)
    this.port = 'USB';
    this.raw = false;           // true while the VNA's own calibration is switched off by us
    this.dirty = false;         // true when sweep range / cal state differ from the user's
    this.legacyScan = false;    // firmware whose `scan` takes no output mask
  }

  async init() {
    await this.sync();
    this.version = await this.first('version');
    const infoLines = await this.command('info');
    this.info = {};
    for (const line of infoLines) {
      const i = line.indexOf(':');
      if (i >= 0) this.info[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    const detected = modelFromInfo(infoLines.join('\n') + '\n' + this.version);
    const m = this.chosen || detected || modelById('nanovna');
    this.applyModel(m);
    this.centerSpan = !!m.centerSpan;
    this.model = this.info.Model || this.info.Board || (detected ? detected.label : m.label);
    this.detected = detected ? detected.id : null;
    let sn = '';
    try {
      const reply = await this.first('SN');
      if (!/\?$/.test(reply) && !/usage|error/i.test(reply)) sn = reply;
    } catch (e) { if (!(e instanceof VNAError)) throw e; }
    this.sn = sn || `model:${m.id}`;      // calibrations are kept per serial number, else per model
    try { this.origSweep = parseSweep(await this.first('sweep')); } catch (e) {
      if (!(e instanceof VNAError)) throw e;
      this.origSweep = null;
    }
    this.calText = (await this.command('cal')).join(' ');
    this.origCalOn = parseCalApplied(this.calText);
  }

  async sync() {
    for (let k = 0; k < 3; k++) {
      this.link.clear();
      await this.link.write('\r');
      if (await this.link.until(() => this.link.endsWith(PROMPT), 1000)) return;
    }
    throw new VNAError('No answer from a NanoVNA on this USB port. Is it switched on?');
  }

  async command(cmd, timeout = 5.0) {
    const link = this.link;
    link.clear();
    await link.write(cmd + '\r');
    // The shell echoes the command first. Waiting for the echo as well as the prompt keeps a late
    // prompt from an earlier line from being taken as this command's answer.
    const answered = () => link.endsWith(PROMPT) && link.text().includes(cmd);
    if (!(await link.until(answered, timeout * 1000)) && !link.endsWith(PROMPT)) {
      throw new VNAError(`The VNA did not finish '${cmd}' in ${timeout.toFixed(0)} s`);
    }
    let text = link.text();
    const echo = text.indexOf(cmd);
    if (echo > 0) text = text.slice(echo);
    text = text.slice(0, -PROMPT.length).replace(/\r/g, '');
    let lines = text.split('\n').map((s) => s.trim());
    if (lines.length && lines[0] === cmd.trim()) lines = lines.slice(1);
    return lines.filter(Boolean);
  }

  async first(cmd) {
    const lines = await this.command(cmd);
    if (!lines.length) throw new VNAError(`Empty reply to '${cmd}'`);
    return lines[0];
  }

  static parseRows(lines, cols) {
    const rows = [];
    for (const ln of lines) {
      const parts = ln.split(/\s+/);
      if (parts.length < cols) continue;
      const v = parts.slice(0, cols).map(Number);
      if (v.some(Number.isNaN)) continue;
      rows.push(v);
    }
    return rows;
  }

  async scan(start, stop, points) {
    if (!(points >= MIN_POINTS && points <= this.maxPoints)) throw new VNAError(`points must be ${MIN_POINTS}-${this.maxPoints}`);
    const a = Math.round(start), b = Math.round(stop);
    const timeout = 10 + points * 0.15;
    let freqs, gam, lines;
    if (!this.legacyScan) {
      lines = await this.command(`scan ${a} ${b} ${points} 3`, timeout);     // mask 3: frequency + S11
      const rows = ShellVNA.parseRows(lines, 3);
      if (rows.length === 0 && !lines.some((l) => /usage|error/i.test(l))) {
        this.legacyScan = true;   // older firmware: the scan ran but printed nothing
      } else {
        freqs = rows.map((r) => r[0]);
        gam = rows.map((r) => C(r[1], r[2]));
      }
    } else {
      await this.command(`scan ${a} ${b} ${points}`, timeout);
    }
    if (this.legacyScan) {
      lines = await this.command('frequencies');
      freqs = ShellVNA.parseRows(lines, 1).map((r) => r[0]);
      gam = ShellVNA.parseRows(await this.command('data 0'), 2).map((r) => C(r[0], r[1]));
      if (gam.length !== freqs.length) gam = [];
    }
    if (freqs.length !== points || gam.length !== points) {
      throw new VNAError(`Expected ${points} points from scan, got ${Math.min(freqs.length, gam.length)} (${(lines || []).slice(0, 2).join(' | ')})`);
    }
    this.dirty = true;
    return [freqs, gam];
  }

  async close() {
    try {
      if (this.dirty && !this.link.done) await this.restore();
    } catch { /* best effort */ } finally {
      await this.link.close();
    }
  }

  describe() {
    return Object.assign(this.baseDescribe(), { detected: this.detected, protocol: 'shell' });
  }
}

// ---------------------------------------------------------------- NanoVNA V2 / LiteVNA
const V2 = { READ: 0x10, READ2: 0x11, READFIFO: 0x18, WRITE: 0x20, WRITE2: 0x21, WRITE8: 0x23,
  START: 0x00, STEP: 0x10, POINTS: 0x20, VALS_PER_FREQ: 0x22, USB_MODE: 0x26, FIFO: 0x30,
  VARIANT: 0xF0, HW_REV: 0xF2, FW_MAJOR: 0xF3, FW_MINOR: 0xF4 };
const le = (v, n) => { const out = []; let x = BigInt(Math.round(v)); for (let i = 0; i < n; i++) { out.push(Number(x & 0xFFn)); x >>= 8n; } return out; };

/** NanoVNA V2 (S-A-A-2), V2 Plus4 and LiteVNA: binary registers and a 32-byte record FIFO.
 *  These send raw, uncalibrated readings over USB, so an app calibration is what makes them
 *  accurate. Their own screen calibration is not applied to USB data. */
class V2VNA extends DeviceBase {
  constructor(link, chosen) {
    super();
    this.sim = false;
    this.link = link;
    this.chosen = chosen;
    this.port = 'USB';
    this.raw = true;
    this.dirty = false;
    this.origCalOn = false;
    this.origSweep = null;
    this.needsAppCal = true;
    this.calText = 'none (this VNA sends uncalibrated data over USB)';
    this.info = {};
  }

  async regPair(a, b) {
    const link = this.link;
    link.clear();
    await link.write([V2.READ, a, V2.READ, b]);
    if (!(await link.until(() => link.len >= 2, 2500))) throw new VNAError('The VNA did not answer a register read.');
    return [link.buf[0], link.buf[1]];
  }

  async init() {
    await this.link.write(new Uint8Array(8));      // 8 zero bytes resynchronise the protocol
    await sleep(50);
    const [major, minor] = await this.regPair(V2.FW_MAJOR, V2.FW_MINOR);
    if (major === 0xFF) throw new VNAError('The VNA is in firmware-update (DFU) mode. Restart it normally and connect again.');
    const [variant, hw] = await this.regPair(V2.VARIANT, V2.HW_REV);
    const looksLite = variant === 2 && hw === 2 && major === 2 && minor === 2;   // NanoVNA-Saver's LiteVNA test
    const m = this.chosen || (looksLite ? modelById('lite') : modelById('v2'));
    this.applyModel(m);
    this.lite = !!m.lite;
    this.detected = looksLite ? 'lite' : 'v2';
    if (!this.lite && hw >= 4) this.fMax = 4400e6;   // V2 Plus4 (board revision 2.0.4 and later)
    this.version = `${major}.${minor}`;
    this.build = `hardware ${variant}.${hw}`;
    this.model = this.lite ? 'LiteVNA 64' : hw >= 4 ? 'NanoVNA V2 Plus4' : 'NanoVNA V2';
    this.sn = `model:${m.id}`;
  }

  async command() { /* no text shell on these */ }
  async setRaw() { /* always raw */ }

  async scan(start, stop, points) {
    if (!(points >= MIN_POINTS && points <= this.maxPoints)) throw new VNAError(`points must be ${MIN_POINTS}-${this.maxPoints}`);
    const link = this.link;
    const f0 = Math.max(this.fMin, Math.round(start));
    const step = Math.max(1, Math.round((stop - f0) / (points - 1)));
    await link.write([
      V2.WRITE8, V2.START, ...le(f0, 8),
      V2.WRITE8, V2.STEP, ...le(step, 8),
      V2.WRITE2, V2.POINTS, ...le(points, 2),
      V2.WRITE2, V2.VALS_PER_FREQ, ...le(1, 2),
    ]);
    await sleep(50);
    await link.write(new Uint8Array(8));
    await sleep(50);
    await link.write([V2.WRITE, V2.FIFO, 0]);       // clear the FIFO: the next records are this sweep
    await sleep(50);
    const vals = new Array(points).fill(null);
    let filled = 0;
    const deadline = now() + 5 + points * 0.05;
    while (filled < points) {
      const want = Math.min(255, points - filled);
      link.clear();
      await link.write([V2.READFIFO, V2.FIFO, want]);
      const ok = await link.until(() => link.len >= want * 32, Math.max(500, (deadline - now()) * 1000));
      if (!ok) throw new VNAError(`The VNA sent ${Math.floor(link.len / 32)} of ${want} readings and stopped.`);
      const dv = new DataView(link.buf.buffer, link.buf.byteOffset, want * 32);
      for (let i = 0; i < want; i++) {
        const o = i * 32;
        const fwd = C(dv.getInt32(o, true), dv.getInt32(o + 4, true));
        const rev0 = C(dv.getInt32(o + 8, true), dv.getInt32(o + 12, true));
        const idx = dv.getInt16(o + 24, true);
        if (idx >= 0 && idx < points && vals[idx] === null) {
          vals[idx] = cabs(fwd) ? cdiv(rev0, fwd) : C(0, 0);
          filled++;
        }
      }
      if (filled < points && now() > deadline) throw new VNAError('The VNA did not finish the sweep in time.');
    }
    if (this.lite) await link.write([V2.WRITE, V2.USB_MODE, 2]);   // LiteVNA: back to its own screen
    this.dirty = false;
    const freqs = [];
    for (let i = 0; i < points; i++) freqs.push(f0 + i * step);
    return [freqs, vals];
  }

  async restore() { this.dirty = false; }

  async close() {
    try { if (this.lite && !this.link.done) await this.link.write([V2.WRITE, V2.USB_MODE, 2]); } catch { /* best effort */ }
    await this.link.close();
  }

  describe() {
    return Object.assign(this.baseDescribe(), { detected: this.detected, protocol: 'v2' });
  }
}

/** Open a port, find out which protocol it speaks, and set up the right driver. */
async function openDevice(port, modelId) {
  const chosen = modelId && modelId !== 'auto' ? modelById(modelId) : null;
  const link = new SerialLink(port);
  await link.open();
  try {
    const proto = await probeProtocol(link);
    if (!proto) throw new VNAError('The device on this USB port did not answer like a NanoVNA. Is it switched on?');
    if (chosen && chosen.proto !== proto) {
      throw new VNAError(`You picked ${chosen.label}, but this device answers like ${proto === 'v2'
        ? 'a NanoVNA V2 or LiteVNA' : 'a NanoVNA with a text shell (NanoVNA, -H, -H4 or -F)'}. Pick Auto-detect or the right model.`);
    }
    const dev = proto === 'v2' ? new V2VNA(link, chosen) : new ShellVNA(link, chosen);
    await dev.init();
    return dev;
  } catch (e) {
    await link.close();
    throw e;
  }
}

// ---------------------------------------------------------------- simulator
const SIM_DUTS = {
  dipole: { label: '20 m dipole (dip at 13.95 MHz)', f0: 13.95e6, r0: 62.0, q: 11.0 },
  dipole_good: { label: '20 m dipole, trimmed (14.17 MHz)', f0: 14.17e6, r0: 55.0, q: 11.0 },
  vertical: { label: '2 m vertical, short (149.5 MHz)', f0: 149.5e6, r0: 36.0, q: 7.0 },
  lora: { label: '915 MHz LoRa whip (925 MHz)', f0: 925e6, r0: 47.0, q: 9.0 },
  efhw: { label: 'End-fed half-wave 40-10 m', f0: 7.12e6, r0: 58.0, q: 14.0, harmonics: 4 },
  cable: { label: '12.3 m RG-58, far end open', length: 12.3, vf: 0.66, end: 1.0, fault_m: 7.0 },
  cable_short: { label: '25 m RG-8X, far end shorted', length: 25.0, vf: 0.78, end: -1.0 },
  open: { label: 'OPEN standard' },
  short: { label: 'SHORT standard' },
  load: { label: 'LOAD standard (50 Ω)' },
};

function rlcGamma(f, f0, r0, q) {
  const r = f < f0 ? r0 * (f / f0) ** 2 : r0 * (f / f0) ** 1.3;
  const x = q * r0 * (f / f0 - f0 / f);
  const z = C(r, x);
  return cdiv(csub(z, C(Z0)), cadd(z, C(Z0)));
}

function coaxDbPerM(f) {
  const fm = f / 1e6;
  return 0.01387 * Math.sqrt(fm) + 0.000213 * fm;   // ~RG-58
}

function seededGauss(seed) {
  let s = seed >>> 0;
  const rnd = () => {   // mulberry32
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (mu, sigma) => {
    const u = 1 - rnd(), v = rnd();
    return mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

/** A pretend VNA with a choice of antennas and cables on its port. It takes the range and
 *  points of the model picked in the list (NanoVNA-F V2 for Auto-detect). */
class SimVNA extends DeviceBase {
  constructor(seed = 7, modelId = 'auto') {
    super();
    const m = modelId && modelId !== 'auto' ? modelById(modelId) : modelById('f_v2');
    this.applyModel(m);
    this.sim = true;
    this.port = 'SIM';
    this.model = `${m.label} (simulated)`;
    this.version = 'sim';
    this.sn = 'SIM';
    this.info = {};
    this.calText = 'simulated device calibration';
    this.origCalOn = true;
    this.origSweep = null;
    this.raw = false;
    this.dirty = false;
    this.dut = 'dipole';
    this.gauss = seededGauss(seed);
    this.nodataAbove = null;   // mimic a unit that returns 0 (no measurement) above this Hz
    this.delay = true;         // pace scans like the real unit
  }

  setDut(name) {
    if (!Object.prototype.hasOwnProperty.call(SIM_DUTS, name)) throw new VNAError(`unknown simulated device '${name}'`);
    this.dut = name;
  }

  trueGamma(f) {
    const d = SIM_DUTS[this.dut];
    if (this.dut === 'open') return C(1, 0);
    if (this.dut === 'short') return C(-1, 0);
    if (this.dut === 'load') return C(0.002, 0.001);
    if (d.harmonics) {
      let best = null;
      for (let k = 1; k <= d.harmonics; k++) {
        const f0 = d.f0 * k * (1 + 0.012 * (k - 1));
        const g = rlcGamma(f, f0, d.r0 * (1 + 0.1 * (k - 1)), d.q * Math.sqrt(k));
        if (!best || cabs(g) < cabs(best)) best = g;
      }
      return best;
    }
    if (d.length) {
      const betaT = 2 * Math.PI * f / (d.vf * C0);
      const att = 10 ** (-2 * coaxDbPerM(f) * d.length / 20);
      let g = cscale(cexpi(-2 * betaT * d.length), d.end * att);
      if (d.fault_m) g = cadd(g, cscale(cexpi(-2 * betaT * d.fault_m), 0.06));
      return g;
    }
    return rlcGamma(f, d.f0, d.r0, d.q);
  }

  static errors(f) {
    const e00 = cadd(cscale(cexpi(-2 * Math.PI * f * 0.4e-9), 0.035), C(0.01));
    const e11 = cscale(cexpi(-2 * Math.PI * f * 0.7e-9), 0.07);
    const et = cscale(cexpi(-2 * Math.PI * f * 1.3e-9), 0.9 * (1 - 0.06 * f / 3e9));
    return [e00, e11, et];
  }

  async scan(start, stop, points) {
    if (!(points >= MIN_POINTS && points <= this.maxPoints)) throw new VNAError(`points must be ${MIN_POINTS}-${this.maxPoints}`);
    if (this.delay) await sleep(3 * points);
    const freqs = linspace(start, stop, points).map(Math.round);
    const out = freqs.map((f) => {
      let g = this.trueGamma(f);
      if (this.raw) {
        const [e00, e11, et] = SimVNA.errors(f);
        g = cadd(e00, cdiv(cmul(et, g), csub(C(1), cmul(e11, g))));
      }
      g = cadd(g, C(this.gauss(0, 0.0012), this.gauss(0, 0.0012)));
      if (this.nodataAbove && f > this.nodataAbove) g = C(0, 0);
      return g;
    });
    this.dirty = true;
    return [freqs, out];
  }

  async setRaw(raw) { this.raw = raw; }
  async restore() { this.raw = false; this.dirty = false; }
  async close() { await this.restore(); }

  describe() {
    return Object.assign(this.baseDescribe(), { port: 'SIM', version: 'sim', sn: 'SIM', build: '',
      device_cal_on: true, sim: true, dut: this.dut, protocol: 'sim',
      duts: Object.entries(SIM_DUTS).map(([id, v]) => ({ id, label: v.label })) });
  }
}

// ================================================================ app.py (Analyzer)
const cList = (gs) => gs.map((g) => [r6(g.re), r6(g.im)]);

/** Remove points where the VNA returned exactly 0 (no measurement). */
function dropEmpty(freqs, gam) {
  const empty = freqs.filter((f, i) => isZero(gam[i]));
  if (!empty.length) return [freqs, gam, null];
  const kf = [], kg = [];
  freqs.forEach((f, i) => { if (!isZero(gam[i])) { kf.push(f); kg.push(gam[i]); } });
  return [kf, kg, { count: empty.length, of: freqs.length, lo: Math.min(...empty), hi: Math.max(...empty) }];
}

function nodataText(nd) {
  return `The VNA returned no measurement (exactly 0) at ${nd.count} of ${nd.of} points, `
    + `${fmtG(nd.lo / 1e6)} to ${fmtG(nd.hi / 1e6)} MHz, so those points are left out. `
    + "If it keeps happening, power-cycle the VNA. If that doesn't clear it, the VNA "
    + "can't measure there right now (its own screen will show the same).";
}

function num(q, key, dflt) {
  const v = q[key] === undefined || q[key] === null ? dflt : q[key];
  if (v === undefined) throw new VNAError(`bad request: '${key}' is missing`);
  const n = Number(v);
  if (!Number.isFinite(n)) throw new VNAError(`bad request: '${key}' is not a number`);
  return n;
}

class Analyzer {
  constructor(opts = {}) {
    const storage = opts.storage !== undefined ? opts.storage
      : (() => { try { return root.localStorage; } catch { return null; } })();
    this.serial = opts.serial !== undefined ? opts.serial : (root.navigator && root.navigator.serial) || null;
    this.openDevice = opts.openDevice || openDevice;
    this.calStore = new CalStore(storage);
    this.dev = null;
    this.lastError = '';
    this.calSession = null;
    this.lastOp = 0;
    this.queue = Promise.resolve();
    this.pending = 0;
    this.onchange = null;
    this.timer = setInterval(() => this.idleRestore(), 500);
    if (this.timer && this.timer.unref) this.timer.unref();
    if (this.serial && this.serial.addEventListener) {
      this.serial.addEventListener('disconnect', (e) => {
        if (this.dev && this.dev.link && e.target === this.dev.link.port) {
          const d = this.dev;
          this.dev = null;
          this.calSession = null;
          this.lastError = 'The VNA was unplugged.';
          d.link.close();
          if (this.onchange) this.onchange();
        }
      });
    }
    if (root.addEventListener && storage) {
      root.addEventListener('storage', (e) => { if (e.key === this.calStore.key) this.calStore.load(); });
    }
  }

  get serialSupported() { return !!this.serial; }
  /** True while the VNA's sweep range or calibration state differs from the user's own. */
  get dirty() { return !!(this.dev && this.dev.dirty && !this.dev.sim); }

  /** Run fn with the device to itself (one request at a time, like app.py's lock). */
  run(fn) {
    this.pending++;
    const p = this.queue.then(fn).finally(() => { this.pending--; });
    this.queue = p.catch(() => {});
    return p;
  }

  close() {
    clearInterval(this.timer);
    return this.run(() => this.disconnect());
  }

  // -- connection ---------------------------------------------------------------
  status() {
    const d = { app: APP_NAME, version: APP_VERSION, connected: !!this.dev, error: this.lastError,
      mode: 'browser', serial_supported: this.serialSupported,
      models: MODELS.map((m) => ({ id: m.id, label: m.label, f_min: m.fMin, f_max: m.fMax })) };
    if (this.dev) {
      d.device = this.dev.describe();
      d.calibrations = this.calStore.forDevice(this.dev.sn).map((s) => s.summary());
    } else {
      d.calibrations = [];
    }
    return d;
  }

  async grantedPorts() {
    if (!this.serial) return [];
    const known = Object.values(USB_IDS).map(([v]) => v);
    return (await this.serial.getPorts()).filter((p) => {
      const i = p.getInfo ? p.getInfo() : {};
      return i.usbVendorId === undefined || known.includes(i.usbVendorId);
    });
  }

  /** Pick the port: one this site may already use, else ask with the browser's picker. This runs
   *  before the device queue, so the picker still counts as part of the user's click.
   *  q.choose forces the picker (to switch to another VNA). */
  async choosePorts(q) {
    let ports = q.choose ? [] : await this.grantedPorts();
    if (ports.length || q.auto) return ports;
    try {
      ports = [await this.serial.requestPort({ filters: Object.values(USB_IDS).map(([v]) => ({ usbVendorId: v })) })];
    } catch (e) {
      if (e && e.name === 'NotFoundError') return null;   // picker closed without a choice
      throw new VNAError(`The browser would not open the device list: ${(e && e.message) || e}`);
    }
    return ports;
  }

  async connect(q, ports) {
    await this.disconnect();
    this.lastError = '';
    const modelId = q.model || 'auto';
    if (modelId !== 'auto' && !modelById(modelId)) throw new VNAError(`unknown VNA model '${modelId}'`);
    try {
      if (q.sim) {
        this.dev = new SimVNA(7, modelId);
      } else if (!this.serial) {
        throw new VNAError("This browser can't reach USB serial devices. Use Chrome or Edge on a computer, "
          + 'or try the Simulator.');
      } else if (ports === null) {
        throw new VNAError('No device was picked. Press Connect and choose your VNA in the list.');
      } else if (!ports.length) {
        if (!q.auto) throw new VNAError('No VNA found. Plug it in over USB, switch it on, and press Connect.');
      } else {
        const errors = [];
        for (const p of ports) {
          try { this.dev = await this.openDevice(p, modelId); break; } catch (e) {
            if (!(e instanceof VNAError)) throw e;
            errors.push(e.message);
          }
        }
        if (!this.dev) throw new VNAError(errors.join(' '));
      }
    } catch (e) {
      if (!(e instanceof VNAError)) throw e;
      this.lastError = e.message;
    }
    return this.status();
  }

  async disconnect() {
    if (this.dev) {
      const d = this.dev;
      this.dev = null;
      this.calSession = null;
      await d.close();
    }
    return this.status();
  }

  require() {
    if (!this.dev) throw new VNAError('Not connected to the VNA');
    return this.dev;
  }

  /** Give the VNA back its own sweep range and calibration when the app goes idle. */
  idleRestore() {
    if (this.pending || !this.dev || !this.dev.dirty || now() - this.lastOp <= IDLE_RESTORE_S) return;
    this.restoreNow();
  }

  restoreNow() {
    if (!this.dev || !this.dev.dirty) return Promise.resolve();
    return this.run(async () => {
      try {
        if (this.dev && this.dev.dirty) await this.dev.restore();
      } catch (e) {
        if (e instanceof VNAError) this.lastError = e.message; else throw e;
      }
    });
  }

  // -- sweeping -------------------------------------------------------------------
  async scanSegments(segs) {
    const dev = this.require();
    let freqs = [], gam = [];
    for (const [start, stop, n] of segs) {
      const [f, g] = await dev.scan(start, stop, n);
      freqs = freqs.concat(f);
      gam = gam.concat(g);
    }
    this.lastOp = now();
    return [freqs, gam];
  }

  /** Calibrated linear sweep. Uses the best app calibration, else the VNA's own. */
  async sweep(start, stop, points) {
    const dev = this.require();
    const s0 = Number(start), s1 = Number(stop);
    start = Math.max(dev.fMin, s0);
    stop = Math.min(dev.fMax, s1);
    if (stop <= start) {
      if (s1 > s0) {
        throw new VNAError(`${fmtMHz(s0)} to ${fmtMHz(s1)} is outside what this VNA can measure `
          + `(${fmtMHz(dev.fMin)} to ${fmtMHz(dev.fMax)}).`);
      }
      throw new VNAError('Stop frequency must be above start');
    }
    points = Math.max(MIN_POINTS, Math.min(Math.trunc(Number(points)), 2001));
    const cal = this.calStore.best(start, stop, dev.sn);
    await dev.setRaw(cal !== null);
    let [freqs, gam] = await this.scanSegments(planSegments(start, stop, points, dev.maxPoints));
    // The VNA reports exactly 0 where it got no measurement. Left in, such points read as
    // a perfect 1.00 SWR (or garbage after calibration), so they are dropped up front.
    let nodata;
    [freqs, gam, nodata] = dropEmpty(freqs, gam);
    if (freqs.length < MIN_POINTS) throw new VNAError(nodataText(nodata) + ' There is too little data left to analyse.');
    let src;
    if (cal) {
      gam = cal.apply(freqs, gam);
      src = { kind: 'app', id: cal.id, name: cal.name };
    } else {
      const on = dev.describe().device_cal_on;
      src = { kind: on !== false ? 'device' : 'none', text: dev.calText };
    }
    const notes = [];
    if (nodata) {
      src.nodata = nodata;
      notes.push(nodataText(nodata));
    }
    const warning = Analyzer.sanity(dev, freqs, gam, src);
    if (warning) {
      src.suggest_cal = true;
      notes.push(warning);
    }
    if (notes.length) src.warning = notes.join(' ');
    if (gam.filter((g) => cabs(g) > 1.05).length > gam.length / 2) src.invalid = true;   // no verdict from these
    return [freqs, gam, src];
  }

  /** Catch data no passive antenna can produce, which means the calibration doesn't fit. */
  static sanity(dev, freqs, gam, src) {
    const n = gam.length;
    const zeros = gam.filter(isZero).length;
    const over = gam.filter((g) => cabs(g) > 1.05).length;
    if (n === 0) return null;
    const fix = 'Calibrate this band in the app (Calibrate tab) for numbers you can trust.';
    if (src.kind === 'app') {
      if (over > n * 0.05) {
        return `${over} of ${n} points read a reflection above 1, which a passive antenna `
          + "can't do. Recalibrate, and check that the right standard was attached at each step.";
      }
      return null;
    }
    if (dev.needsAppCal) {
      return 'This VNA sends uncalibrated readings over USB (its own calibration only applies on its screen), '
        + `so these numbers are rough. ${fix}`;
    }
    if (zeros) {
      return `The VNA's own calibration returned empty data (exactly 0) at ${zeros} of ${n} points. `
        + `Those points would look like a perfect match. ${fix}`;
    }
    if (over > n * 0.02) {
      return `${over} of ${n} points read a reflection above 1, which a passive antenna can't do: `
        + `the VNA's own calibration doesn't fit this sweep. ${fix}`;
    }
    const rng = dev.origRange;
    if (rng && (freqs[0] < rng[0] * 0.999 || freqs[freqs.length - 1] > rng[1] * 1.001)) {
      return `The VNA itself is set to ${fmtG(rng[0] / 1e6)} to ${fmtG(rng[1] / 1e6)} MHz, so its own `
        + `calibration most likely doesn't cover this sweep. ${fix}`;
    }
    return null;
  }

  static span(band, target, span) {
    const [lo, hi] = band;
    if (span === 'band') {
      if (hi - lo < target * 0.002) {
        const half = target * 0.01;
        return [target - half, target + half];
      }
      const pad = (hi - lo) * 0.1;
      return [lo - pad, hi + pad];
    }
    const pct = Number(span) / 100.0;
    if (!Number.isFinite(pct)) throw new VNAError(`bad request: span '${span}'`);
    const half = Math.max((hi - lo) / 2 * 1.2, target * pct);
    return [target - half, target + half];
  }

  async antenna(q) {
    const dev = this.require();
    const target = num(q, 'target');
    const band = [num(q, 'lo', target), num(q, 'hi', target)];
    const span = String(q.span ?? '10');
    const points = Math.trunc(num(q, 'points', 201));
    let [start, stop] = Analyzer.span(band, target, span);
    let widened = 0;
    let freqs, gam, src, a;
    for (;;) {
      [freqs, gam, src] = await this.sweep(start, stop, points);
      a = antennaAnalysis(freqs, gam, target, band, q.length_m || null);
      const edge = a.min_at_edge;
      if ((q.auto_widen ?? true) && edge && widened < 2 && !src.invalid) {
        const width = stop - start;
        if (edge === 'low' && start > dev.fMin) start = Math.max(dev.fMin, start - width);
        else if (edge === 'high' && stop < dev.fMax) stop = Math.min(dev.fMax, stop + width);
        else break;
        widened++;
        continue;
      }
      break;
    }
    return { freqs, gamma: cList(gam), cal: src, analysis: a,
      sweep: { start: freqs[0], stop: freqs[freqs.length - 1], points: freqs.length, widened } };
  }

  async tune(q) {
    const target = num(q, 'target');
    const pct = num(q, 'span_pct', 2) / 100;
    const points = Math.trunc(num(q, 'points', 51));
    const [freqs, gam, src] = await this.sweep(target * (1 - pct), target * (1 + pct), points);
    return { freqs, gamma: cList(gam), cal: src, analysis: tuneSummary(freqs, gam, target), t: Date.now() / 1000 };
  }

  async bandScan(q) {
    let lo = num(q, 'lo'), hi = num(q, 'hi');
    const target = num(q, 'target', (lo + hi) / 2);
    if (hi - lo < target * 0.002) { lo = target * 0.99; hi = target * 1.01; }
    const [freqs, gam, src] = await this.sweep(lo, hi, Math.trunc(num(q, 'points', 101)));
    const a = antennaAnalysis(freqs, gam, target, [num(q, 'lo'), num(q, 'hi')]);
    return { freqs, gamma: cList(gam), cal: src,
      analysis: pick(a, ['target', 'swr_target', 'verdict', 'f_min', 'swr_min', 'min_at_edge', 'bw2',
        'band_coverage', 'z_target']) };
  }

  async resonances(q) {
    const [freqs, gam, src] = await this.sweep(num(q, 'start'), num(q, 'stop'), Math.trunc(num(q, 'points', 801)));
    return { freqs, gamma: cList(gam), cal: src, dips: findDips(freqs, gam, num(q, 'threshold', 3.0)) };
  }

  async cable(q) {
    const dev = this.require();
    const vf = num(q, 'vf', 0.66);
    const maxLen = num(q, 'max_len_m', 30);
    const [start, stop, points] = cablePlan(maxLen, vf, 401, Math.max(1e6, dev.fMin), Math.min(1000e6, dev.fMax));
    const [freqs, gam, src] = await this.sweep(start, stop, points);
    const a = cableAnalysis(freqs, gam, vf, maxLen, q.end ?? 'open', q.known_length_m || null);
    return { freqs, gamma: cList(gam), cal: src, analysis: a };
  }

  // -- calibration ------------------------------------------------------------------
  calStart(q) {
    const dev = this.require();
    const kind = q.plan ?? 'range';
    const opts = { fMin: dev.fMin, fMax: dev.fMax, maxPoints: dev.maxPoints };
    let segs;
    if (kind === 'range') {
      const start = Math.max(dev.fMin, num(q, 'start')), stop = Math.min(dev.fMax, num(q, 'stop'));
      if (stop <= start) throw new VNAError(`That band is outside what this VNA can measure (${fmtMHz(dev.fMin)} to ${fmtMHz(dev.fMax)}).`);
      segs = calPlan('range', start, stop, opts);
    } else {
      segs = calPlan(kind, 0, 0, opts);
    }
    this.calSession = { plan: kind, segments: segs, name: q.name ?? '',
      data: { open: new Map(), short: new Map(), load: new Map() }, prevDut: dev.dut ?? null };
    return { segments: segs.map(([a, b, n]) => ({ start: a, stop: b, points: n })),
      standards: ['open', 'short', 'load'] };
  }

  async calMeasure(q) {
    const dev = this.require();
    const s = this.calSession;
    if (!s) throw new VNAError('No calibration in progress');
    const std = q.standard;
    const idx = Math.trunc(num(q, 'index'));
    if (!Object.prototype.hasOwnProperty.call(s.data, std)) throw new VNAError(`Unknown standard ${std}`);
    if (idx < 0 || idx >= s.segments.length) throw new VNAError('bad request: segment index out of range');
    if (dev.sim) dev.setDut(std);
    await dev.setRaw(true);
    const [a, b, n] = s.segments[idx];
    const [f, g] = await dev.scan(a, b, n);
    s.data[std].set(idx, [f, g]);
    this.lastOp = now();
    const done = s.data.open.size + s.data.short.size + s.data.load.size;
    const nodata = dropEmpty(f, g)[2];
    return { standard: std, index: idx, done, total: 3 * s.segments.length, nodata };
  }

  calFinish(q) {
    const dev = this.require();
    const s = this.calSession;
    if (!s) throw new VNAError('No calibration in progress');
    const freqs = [], mo = [], ms = [], ml = [];
    for (let i = 0; i < s.segments.length; i++) {
      if (!s.data.open.has(i) || !s.data.short.has(i) || !s.data.load.has(i)) {
        throw new VNAError('Measure OPEN, SHORT and LOAD first');
      }
      const [fo, go] = s.data.open.get(i);
      const [fs, gs] = s.data.short.get(i);
      const [fl, gl] = s.data.load.get(i);
      if (fo.length !== fs.length || fo.length !== fl.length
          || fo.some((x, k) => Math.abs(x - fs[k]) > 2 || Math.abs(x - fl[k]) > 2)) {
        throw new VNAError('The VNA returned different frequencies between standards');
      }
      for (let k = 0; k < fo.length; k++) {
        if (isZero(go[k]) || isZero(gs[k]) || isZero(gl[k])) continue;   // no measurement here for some standard
        freqs.push(fo[k]); mo.push(go[k]); ms.push(gs[k]); ml.push(gl[k]);
      }
    }
    const total = s.segments.reduce((acc, seg) => acc + seg[2], 0);
    if (freqs.length < MIN_POINTS) throw new VNAError("The VNA returned no data for this range, so it can't be calibrated.");
    const name = q.name || s.name || 'Calibration';
    const cs = CalSet.fromMeasurements(freqs, mo, ms, ml, { name, sn: dev.sn, plan: s.plan, device_cal: dev.calText });
    this.calStore.add(cs);
    this.endCal(dev, s);
    const st = this.status();
    const skipped = total - freqs.length;
    if (skipped) {
      st.cal_note = `${skipped} of ${total} frequencies had no data from the VNA and were `
        + "left out. Sweeps that fall in those gaps won't use this calibration.";
    }
    return st;
  }

  calCancel() {
    if (this.dev && this.calSession) this.endCal(this.dev, this.calSession);
    this.calSession = null;
    return this.status();
  }

  endCal(dev, s) {
    if (dev.sim && s.prevDut) dev.setDut(s.prevDut);
    this.calSession = null;
  }

  calDelete(q) {
    this.calStore.delete(String(q.id));
    return this.status();
  }

  calExport() {
    return { app: APP_NAME, kind: 'calibrations', exported: Date.now() / 1000,
      calibrations: this.calStore.sets.map((s) => s.toDict()) };
  }

  calImport(q) {
    if (!q || !Array.isArray(q.calibrations)) throw new VNAError('That file has no calibrations in it.');
    const have = new Set(this.calStore.sets.map((s) => s.id));
    const added = [];
    let bad = 0;
    for (const d of q.calibrations) {
      let cs;
      try { cs = new CalSet(d); } catch { bad++; continue; }
      if (have.has(cs.id)) continue;
      have.add(cs.id);
      added.push(cs);
    }
    if (added.length) {
      const old = this.calStore.sets;
      this.calStore.sets = old.concat(added);
      try { this.calStore.save(); } catch (e) { this.calStore.sets = old; throw e; }
    }
    const st = this.status();
    const sn = this.dev ? this.dev.sn : null;
    st.imported = { added: added.length, for_this_vna: sn === null ? null : added.filter((c) => c.sn === sn).length,
      skipped: q.calibrations.length - added.length - bad, bad };
    return st;
  }

  simDut(q) {
    const dev = this.require();
    if (!dev.sim) throw new VNAError('Not in simulator mode');
    dev.setDut(q.dut);
    return this.status();
  }

  // -- the /api/* routes, answered in the page ------------------------------------------
  async request(path, body) {
    const q = body || {};
    let result;
    try {
      if (path === 'status') {
        result = this.status();
      } else if (path === 'ports') {
        result = { ports: [] };
      } else if (path === 'connect') {
        const ports = q.sim || !this.serial ? [] : await this.choosePorts(q);
        result = await this.run(() => this.connect(q, ports));
      } else {
        const routes = {
          disconnect: () => this.disconnect(),
          antenna: () => this.antenna(q),
          tune: () => this.tune(q),
          band: () => this.bandScan(q),
          resonances: () => this.resonances(q),
          cable: () => this.cable(q),
          'cal/start': () => this.calStart(q),
          'cal/measure': () => this.calMeasure(q),
          'cal/finish': () => this.calFinish(q),
          'cal/cancel': () => this.calCancel(),
          'cal/delete': () => this.calDelete(q),
          'cal/export': () => this.calExport(),
          'cal/import': () => this.calImport(q),
          'sim/dut': () => this.simDut(q),
        };
        const fn = routes[path];
        if (!fn) throw new VNAError('not found');
        result = await this.run(fn);
      }
    } catch (e) {
      if (e instanceof VNAError) throw new Error(e.message);
      throw new Error(`${(e && e.name) || 'Error'}: ${(e && e.message) || e}`);
    }
    // Same shape the HTTP API gives: plain JSON, nothing shared with the engine's state.
    return JSON.parse(JSON.stringify(result));
  }
}

const F2Engine = {
  APP_NAME, APP_VERSION, VNAError, PortBusy, Analyzer, SerialLink, ShellVNA, V2VNA, SimVNA, CalSet, CalStore,
  SIM_DUTS, MODELS, modelById, modelFromInfo, openDevice, probeProtocol,
  rf: { Z0, C0, SWR_CAP, C, swr, zin, returnLossDb, interpComplex, linspace, solveOsl, correct, calPlan,
    planSegments, verdict, antennaAnalysis, lengthHint, tuneSummary, findDips, cablePlan, cableAnalysis, tdr,
    bandCoverage, equivalentLc, coaxDbPerM },
  vna: { PROMPT, USB_IDS, MIN_POINTS, MAX_POINTS, F_MIN, F_MAX, parseCalApplied, parseSweep },
  dropEmpty, nodataText, fmtG, fmtMHz,
};
root.F2Engine = F2Engine;
if (typeof module !== 'undefined' && module.exports) module.exports = F2Engine;
})(typeof globalThis !== 'undefined' ? globalThis : this);
