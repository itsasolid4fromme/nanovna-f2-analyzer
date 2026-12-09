'use strict';
/* Tests for web/engine.js (run: node --test tests/). Node 18+, no packages needed.
 * The golden tests check the JS port against rf.py's answers (tests/golden.json, written by
 * tests/make_golden.py). The device tests drive the drivers through fake Web Serial ports. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const E = require('../web/engine.js');
const { rf } = E;
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'golden.json'), 'utf8'));

// ------------------------------------------------------------------ helpers
const P = (g) => [g.re, g.im];
const toPlain = (x) => JSON.parse(JSON.stringify(x, (k, v) => (v && typeof v === 'object' && 're' in v && 'im' in v && Object.keys(v).length === 2 ? [v.re, v.im] : v)));

function close(actual, expected, where = '$') {
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', `${where}: expected a number, got ${JSON.stringify(actual)}`);
    const tol = 1e-9 + 2e-7 * Math.abs(expected);
    assert.ok(Math.abs(actual - expected) <= tol, `${where}: ${actual} != ${expected}`);
  } else if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${where}: expected an array`);
    assert.equal(actual.length, expected.length, `${where}: length`);
    expected.forEach((v, i) => close(actual[i], v, `${where}[${i}]`));
  } else if (expected && typeof expected === 'object') {
    assert.ok(actual && typeof actual === 'object', `${where}: expected an object, got ${JSON.stringify(actual)}`);
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${where}: keys`);
    for (const k of Object.keys(expected)) close(actual[k], expected[k], `${where}.${k}`);
  } else {
    assert.equal(actual, expected, `${where}`);
  }
}

function simGammas(dut, freqs, raw = false) {
  const sim = new E.SimVNA();
  sim.setDut(dut);
  return freqs.map((f) => {
    let g = sim.trueGamma(f);
    if (raw) {
      const [e00, e11, et] = E.SimVNA.errors(f);
      const C = rf.C;
      const num = { re: et.re * g.re - et.im * g.im, im: et.re * g.im + et.im * g.re };
      const den = { re: 1 - (e11.re * g.re - e11.im * g.im), im: -(e11.re * g.im + e11.im * g.re) };
      const d = den.re * den.re + den.im * den.im;
      g = C(e00.re + (num.re * den.re + num.im * den.im) / d, e00.im + (num.im * den.re - num.re * den.im) / d);
    }
    return g;
  });
}

function analyzer(extra = {}) {
  const an = new E.Analyzer(Object.assign({ storage: null, serial: null }, extra));
  return an;
}

// ------------------------------------------------------------------ golden: same answers as rf.py
for (const c of golden.cases) {
  test(`golden: ${c.name}`, () => {
    let out;
    if (c.fn === 'antenna') out = rf.antennaAnalysis(c.freqs, simGammas(c.dut, c.freqs), c.target, c.band, c.length_m);
    else if (c.fn === 'dips') out = rf.findDips(c.freqs, simGammas(c.dut, c.freqs));
    else if (c.fn === 'tune') out = rf.tuneSummary(c.freqs, simGammas(c.dut, c.freqs), c.target);
    else if (c.fn === 'cable') out = rf.cableAnalysis(c.freqs, simGammas(c.dut, c.freqs), c.vf, 30, c.end, c.known_length_m);
    else if (c.fn === 'cal') {
      const fc = c.cal_freqs;
      const cs = E.CalSet.fromMeasurements(fc, simGammas('open', fc, true), simGammas('short', fc, true),
        simGammas('load', fc, true), { id: 'golden', name: 'g', created: 1.0, sn: 'SIM' });
      const every = (a) => a.filter((_, i) => i % 20 === 0).map(P);
      out = { e00: every(cs.e00), e11: every(cs.e11), et: every(cs.et),
        corrected: cs.apply(c.freqs, simGammas(c.dut, c.freqs, true)).map(P) };
    }
    close(toPlain(out), c.out);
  });
}

test('golden: sweep plans', () => {
  const g = golden.plans;
  close(rf.planSegments(1e6, 101e6, 401), g.segments_401);
  close(rf.planSegments(1.6e6, 55e6, 1001), g.segments_1001);
  close(rf.calPlan('full'), g.full);
  close(rf.calPlan('hf'), g.hf);
  close(rf.calPlan('range', 9e6, 20e6), g.range);
  close(rf.cablePlan(30, 0.66), g.cable_30_066);
  close(rf.cablePlan(100, 0.78), g.cable_100_078);
});

test('golden: messages', () => {
  const m = golden.messages;
  const dev = { origRange: [908e6, 928e6] };
  const f11 = rf.linspace(908e6, 928e6, 11), hf11 = rf.linspace(14e6, 14.35e6, 11);
  const C = rf.C;
  assert.equal(E.nodataText({ count: 51, of: 101, lo: 917.2e6, hi: 928e6 }), m.nodata);
  const zeros = [...Array(5).fill(C(0.1, -0.4)), ...Array(6).fill(C(0, 0))];
  assert.equal(E.Analyzer.sanity(dev, f11, zeros, { kind: 'device' }), m.sanity_zero);
  assert.equal(E.Analyzer.sanity(dev, hf11, Array(11).fill(C(0.36, 1.08)), { kind: 'device' }), m.sanity_over);
  assert.equal(E.Analyzer.sanity(dev, hf11, Array(11).fill(C(0.3, 0.2)), { kind: 'device' }), m.sanity_range);
  assert.equal(E.Analyzer.sanity(dev, hf11, Array(11).fill(C(0.36, 1.08)), { kind: 'app' }), m.sanity_app_over);
});

// ------------------------------------------------------------------ math
test('OSL round trip', () => {
  const C = rf.C;
  let s = 1;
  const rnd = (a, b) => { s = (s * 16807) % 2147483647; return a + (b - a) * (s / 2147483647); };
  const cm = (a, b) => C(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re);
  const cd = (a, b) => { const d = b.re * b.re + b.im * b.im; return C((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d); };
  for (let k = 0; k < 200; k++) {
    const e00 = C(rnd(-0.2, 0.2), rnd(-0.2, 0.2)), e11 = C(rnd(-0.3, 0.3), rnd(-0.3, 0.3));
    const r = rnd(0.5, 1), th = rnd(-3, 3), et = C(r * Math.cos(th), r * Math.sin(th));
    const meas = (g) => { const x = cd(cm(et, g), C(1 - cm(e11, g).re, -cm(e11, g).im)); return C(e00.re + x.re, e00.im + x.im); };
    const [a, b, c] = rf.solveOsl(meas(C(1)), meas(C(-1)), meas(C(0)));
    const gr = rnd(0, 1), gt = rnd(-3, 3), g = C(gr * Math.cos(gt), gr * Math.sin(gt));
    const back = rf.correct(meas(g), a, b, c);
    assert.ok(Math.hypot(back.re - g.re, back.im - g.im) < 1e-9);
  }
});

test('calibration plans follow each VNA', () => {
  for (const id of ['nanovna', 'h', 'h4', 'f', 'f_v2', 'f_v3', 'v2', 'lite']) {
    const m = E.modelById(id);
    const segs = rf.calPlan('full', 0, 0, m);
    assert.equal(segs[0][0], m.fMin, id);
    assert.equal(segs[segs.length - 1][1], m.fMax, id);
    assert.ok(segs.every(([a, b, n]) => b > a && n <= m.maxPoints && n >= 11), id);
    const hf = rf.calPlan('hf', 0, 0, m);
    assert.equal(hf[hf.length - 1][1], 64e6, id);
    assert.ok(rf.calPlan('range', 140e6, 160e6, m).every(([, , n]) => n <= m.maxPoints), id);
  }
});

// ------------------------------------------------------------------ device quirks
test('model detection from info text', () => {
  assert.equal(E.modelFromInfo('Board: NanoVNA-H 4\nVersion: 1.2.40').id, 'h4');
  assert.equal(E.modelFromInfo('Board: NanoVNA-H').id, 'h');
  assert.equal(E.modelFromInfo('Model: NanoVNA-F_V2\nFrequency: 50k ~ 3GHz').id, 'f_v2');
  assert.equal(E.modelFromInfo('Model: NanoVNA-F_V3').id, 'f_v3');
  assert.equal(E.modelFromInfo('Model: NanoVNA-F').id, 'f');
  assert.equal(E.modelFromInfo('NanoVNA Shell').id, 'nanovna');
  assert.equal(E.modelFromInfo('tinySA'), null);
});

test('cal status and sweep parsing', () => {
  assert.equal(E.vna.parseCalApplied("load open short cal'ed"), true);
  assert.equal(E.vna.parseCalApplied('cal off'), false);
  assert.deepEqual(E.vna.parseSweep('915525500 -40000000 101'), { mode: 'centerspan', center: 915525500, span: 40000000, points: 101 });
  assert.deepEqual(E.vna.parseSweep('908000000 928000000 101'), { mode: 'startstop', start: 908000000, stop: 928000000, points: 101 });
  assert.equal(E.vna.parseSweep('usage: sweep'), null);
});

// ------------------------------------------------------------------ fake Web Serial ports
class FakePort {
  constructor(handler, info) {
    this.handler = handler;
    this.info = info;
    this.readable = null;
    this.writable = null;
    this.opened = 0;
  }
  getInfo() { return this.info; }
  async open() {
    if (this.readable) { const e = new Error('already open'); e.name = 'InvalidStateError'; throw e; }
    this.opened++;
    this.readable = new ReadableStream({ start: (c) => { this.ctrl = c; } });
    this.writable = new WritableStream({ write: (chunk) => this.handler(this, Uint8Array.from(chunk)) });
  }
  async setSignals() {}
  /** Send bytes back in uneven chunks, a little later, like USB does. */
  emit(data) {
    const bytes = typeof data === 'string' ? Uint8Array.from(Buffer.from(data, 'latin1')) : data;
    let i = 0;
    const step = () => {
      if (i >= bytes.length || !this.ctrl) return;
      const n = 1 + ((i * 7919) % 97);
      try { this.ctrl.enqueue(bytes.slice(i, i + n)); } catch { return; }
      i += n;
      setTimeout(step, 0);
    };
    setTimeout(step, 1);
  }
  async close() {
    try { this.ctrl.close(); } catch { /* cancelled */ }
    this.ctrl = null;
    this.readable = null;
    this.writable = null;
  }
}

/** A text-shell NanoVNA: echoes the command, answers, then prints the "ch> " prompt. */
function shellDevice({ info, version = '1.0', sn = null, sweep = '50000 900000000 101', legacy = false, dut = 'dipole' }) {
  const sim = new E.SimVNA();
  sim.setDut(dut);
  const st = { sweep, calOn: true, log: [], last: null };
  let line = '';
  const handler = (port, bytes) => {
    for (const b of bytes) {
      if (b === 13) { const cmd = line; line = ''; st.log.push(cmd); port.emit(respond(cmd)); } else line += String.fromCharCode(b);
    }
  };
  function respond(cmd) {
    const out = (lines) => `${cmd}\r\n${lines.map((l) => `${l}\r\n`).join('')}ch> `;
    if (cmd === '') return '\r\nch> ';
    const [c, ...args] = cmd.split(' ');
    switch (c) {
      case 'version': return out([version]);
      case 'info': return out(info);
      case 'SN': return sn ? out([sn]) : out(['SN?']);
      case 'sweep':
        if (!args.length) return out([st.sweep]);
        if (/^\d/.test(args[0])) st.sweep = args.join(' ');
        return out([]);
      case 'cal':
        if (args[0] === 'off') st.calOn = false;
        if (args[0] === 'on') st.calOn = true;
        return out(args.length ? [] : ["load open short cal'ed"]);
      case 'scan': {
        const [a, b, n] = args.map(Number);
        st.last = rf.linspace(a, b, n).map(Math.round);
        if (legacy) return out([]);
        return out(st.last.map((f) => { const g = sim.trueGamma(f); return `${f} ${g.re.toFixed(9)} ${g.im.toFixed(9)}`; }));
      }
      case 'frequencies': return out(st.last.map(String));
      case 'data': return out(st.last.map((f) => { const g = sim.trueGamma(f); return `${g.re.toFixed(9)} ${g.im.toFixed(9)}`; }));
      default: return out([`${c}?`]);
    }
  }
  return { st, port: new FakePort(handler, { usbVendorId: 0x0483, usbProductId: 0x5740 }) };
}

/** A NanoVNA V2 / LiteVNA: binary registers and a FIFO of 32-byte records. */
function v2Device({ variant = 2, hw = 2, fw = [1, 3], dut = 'dipole', startIndex = 7 }) {
  const sim = new E.SimVNA();
  sim.setDut(dut);
  const reg = new Map([[0xF0, variant], [0xF2, hw], [0xF3, fw[0]], [0xF4, fw[1]]]);
  const st = { start: 0n, step: 0n, points: 0, next: 0, writes: [] };
  let q = [];
  const u = (bytes) => bytes.reduce((acc, b, i) => acc + (BigInt(b) << BigInt(8 * i)), 0n);
  const handler = (port, bytes) => {
    q.push(...bytes);
    for (;;) {
      if (!q.length) return;
      const op = q[0];
      const need = { 0x00: 1, 0x0D: 1, 0x10: 2, 0x11: 2, 0x18: 3, 0x20: 3, 0x21: 4, 0x23: 10 }[op];
      if (!need) throw new Error(`fake V2: unknown command 0x${op.toString(16)}`);
      if (q.length < need) return;
      const m = q.slice(0, need);
      q = q.slice(need);
      if (op === 0x0D) port.emit(Uint8Array.of(0x32));
      else if (op === 0x10) port.emit(Uint8Array.of(reg.get(m[1]) ?? 0));
      else if (op === 0x20) { st.writes.push([m[1], m[2]]); if (m[1] === 0x30) st.next = startIndex % Math.max(1, st.points); }
      else if (op === 0x21 && m[1] === 0x20) st.points = Number(u(m.slice(2)));
      else if (op === 0x23 && m[1] === 0x00) st.start = u(m.slice(2));
      else if (op === 0x23 && m[1] === 0x10) st.step = u(m.slice(2));
      else if (op === 0x18) {
        const out = new Uint8Array(32 * m[2]);
        const dv = new DataView(out.buffer);
        for (let i = 0; i < m[2]; i++) {
          const idx = st.next;
          st.next = (st.next + 1) % st.points;
          const f = Number(st.start + st.step * BigInt(idx));
          const g = sim.trueGamma(f);
          const fwd = [400000, -300000];                               // |fwd| = 500000
          const rev = [g.re * fwd[0] - g.im * fwd[1], g.re * fwd[1] + g.im * fwd[0]];
          dv.setInt32(i * 32, fwd[0], true); dv.setInt32(i * 32 + 4, fwd[1], true);
          dv.setInt32(i * 32 + 8, Math.round(rev[0]), true); dv.setInt32(i * 32 + 12, Math.round(rev[1]), true);
          dv.setInt16(i * 32 + 24, idx, true);
        }
        port.emit(out);
      }
    }
  };
  return { st, sim, port: new FakePort(handler, { usbVendorId: 0x04B4, usbProductId: 0x0008 }) };
}

test('NanoVNA-F V2 over a fake port: identify, scan, restore its center/span sweep', async () => {
  const d = shellDevice({ info: ['Model: NanoVNA-F_V2', 'Frequency: 50k ~ 3GHz', 'Build time: Jun 4 2026'],
    version: '0.6.5', sn: '0123456789ABCDEF', sweep: '915525500 -40000000 101' });
  const dev = await E.openDevice(d.port, 'auto');
  assert.equal(dev.modelId, 'f_v2');
  assert.equal(dev.sn, '0123456789ABCDEF');
  assert.equal(dev.fMax, 3000e6);
  assert.deepEqual(dev.origRange, [895525500, 935525500]);
  const [f, g] = await dev.scan(14e6, 14.35e6, 201);
  assert.equal(f.length, 201);
  const want = new E.SimVNA(); want.setDut('dipole');
  assert.ok(Math.abs(g[100].re - want.trueGamma(f[100]).re) < 1e-8);
  await dev.setRaw(true);
  assert.equal(d.st.calOn, false);
  d.st.log.length = 0;
  await dev.restore();
  assert.deepEqual(d.st.log, ['cal on', 'sweep center 915525500', 'sweep span 40000000', 'sweep points 101']);
  await dev.close();
  assert.equal(d.port.readable, null);
});

test('NanoVNA-H4 with old firmware: legacy scan, no SN, start/stop restore', async () => {
  const d = shellDevice({ info: ['Board: NanoVNA-H 4', 'Kernel: 4.0.0'], version: '0.4.5', sweep: '50000 1500000000 101', legacy: true });
  const dev = await E.openDevice(d.port, 'auto');
  assert.equal(dev.modelId, 'h4');
  assert.equal(dev.sn, 'model:h4');
  assert.equal(dev.maxPoints, 101);
  await assert.rejects(dev.scan(1e6, 2e6, 201), /points must be 11-101/);
  const [f, g] = await dev.scan(14e6, 14.35e6, 101);
  assert.equal(f.length, 101);
  assert.equal(g.length, 101);
  assert.ok(dev.legacyScan);
  d.st.log.length = 0;
  await dev.restore();
  assert.deepEqual(d.st.log, ['sweep 50000 1500000000 101']);
  await dev.close();
});

test('NanoVNA-H in center/span mode is restored as start/stop', async () => {
  const d = shellDevice({ info: ['Board: NanoVNA-H'], sweep: '145000000 -10000000 101' });
  const dev = await E.openDevice(d.port, 'auto');
  assert.equal(dev.modelId, 'h');
  await dev.scan(14e6, 15e6, 51);
  d.st.log.length = 0;
  await dev.restore();
  assert.deepEqual(d.st.log, ['sweep 140000000 150000000 101']);
  await dev.close();
});

test('NanoVNA V2 over a fake port: binary protocol, records placed by index', async () => {
  const d = v2Device({ hw: 2, fw: [1, 3] });
  const dev = await E.openDevice(d.port, 'auto');
  assert.equal(dev.modelId, 'v2');
  assert.equal(dev.model, 'NanoVNA V2');
  assert.equal(dev.fMax, 3000e6);
  assert.equal(dev.needsAppCal, true);
  const [f, g] = await dev.scan(13e6, 15e6, 201);
  assert.equal(f.length, 201);
  assert.equal(f[0], 13e6);
  assert.equal(f[200], 15e6);
  for (const i of [0, 6, 7, 100, 200]) {
    const t = d.sim.trueGamma(f[i]);
    assert.ok(Math.hypot(g[i].re - t.re, g[i].im - t.im) < 1e-5, `point ${i}`);
  }
  assert.ok(d.st.writes.some(([a, v]) => a === 0x30 && v === 0), 'FIFO cleared');
  await dev.close();
});

test('V2 Plus4 and LiteVNA are told apart', async () => {
  const p4 = await E.openDevice(v2Device({ hw: 4, fw: [1, 3] }).port, 'auto');
  assert.equal(p4.model, 'NanoVNA V2 Plus4');
  assert.equal(p4.fMax, 4400e6);
  await p4.close();
  const ld = v2Device({ hw: 2, fw: [2, 2] });
  const lite = await E.openDevice(ld.port, 'auto');
  assert.equal(lite.modelId, 'lite');
  assert.equal(lite.fMax, 6300e6);
  await lite.scan(900e6, 930e6, 101);
  assert.ok(ld.st.writes.some(([a, v]) => a === 0x26 && v === 2), 'LiteVNA leaves USB mode after a sweep');
  await lite.close();
});

test('picking the wrong protocol says so', async () => {
  await assert.rejects(E.openDevice(v2Device({}).port, 'h4'), /answers like a NanoVNA V2/);
  await assert.rejects(E.openDevice(shellDevice({ info: ['Board: NanoVNA-H'] }).port, 'v2'), /text shell/);
});

// ------------------------------------------------------------------ the analyzer flow (simulator)
async function simAnalyzer(model = 'auto') {
  const an = analyzer();
  const st = await an.request('connect', { sim: true, model });
  assert.ok(st.connected);
  an.dev.delay = false;
  return an;
}

test('device calibration, then an app calibration takes over', async () => {
  const an = await simAnalyzer();
  let r = await an.request('antenna', { target: 14.175e6, lo: 14e6, hi: 14.35e6, span: '10' });
  assert.equal(r.cal.kind, 'device');
  const plan = await an.request('cal/start', { plan: 'range', start: 9e6, stop: 20e6, name: '20 m' });
  for (const std of plan.standards) for (let i = 0; i < plan.segments.length; i++) await an.request('cal/measure', { standard: std, index: i });
  const st = await an.request('cal/finish', {});
  assert.equal(st.calibrations.length, 1);
  assert.equal(an.dev.dut, 'dipole');
  r = await an.request('antenna', { target: 14.175e6, lo: 14e6, hi: 14.35e6, span: '10' });
  assert.equal(r.cal.kind, 'app');
  const worst = Math.max(...r.freqs.map((f, i) => { const t = an.dev.trueGamma(f); return Math.hypot(r.gamma[i][0] - t.re, r.gamma[i][1] - t.im); }));
  assert.ok(worst < 0.012, `worst ${worst}`);
  const r2 = await an.request('antenna', { target: 146e6, lo: 144e6, hi: 148e6, span: '5' });
  assert.equal(r2.cal.kind, 'device');
  await an.close();
});

test('no-data points are dropped and flagged', async () => {
  const an = await simAnalyzer();
  an.dev.setDut('lora');
  an.dev.nodataAbove = 917.1e6;
  const r = await an.request('antenna', { target: 910.525e6, lo: 902e6, hi: 928e6, span: 'band' });
  assert.ok(r.freqs.every((f) => f <= 917.1e6));
  assert.match(r.cal.warning, /no measurement/);
  assert.ok(r.analysis.swr_min > 1.05);
  await an.close();
});

test('auto-widen finds a dip outside the band', async () => {
  const an = await simAnalyzer();
  an.dev.setDut('vertical');
  const r = await an.request('antenna', { target: 146e6, lo: 144e6, hi: 148e6, span: 'band' });
  assert.ok(r.sweep.widened >= 1);
  assert.equal(r.analysis.min_at_edge, null);
  assert.equal(r.analysis.hint.kind, 'lengthen');
  await an.close();
});

test('tune, band, cable and resonances', async () => {
  const an = await simAnalyzer();
  const t = await an.request('tune', { target: 14.175e6, span_pct: 2, points: 51 });
  assert.equal(t.freqs.length, 51);
  const b = await an.request('band', { lo: 14e6, hi: 14.35e6 });
  assert.ok('band_coverage' in b.analysis);
  await an.request('sim/dut', { dut: 'cable' });
  const c = await an.request('cable', { vf: 0.66, max_len_m: 30, known_length_m: 12.3 });
  assert.ok(Math.abs(c.analysis.length_m - 12.3) < 0.15);
  await an.request('sim/dut', { dut: 'efhw' });
  const res = await an.request('resonances', { start: 1.6e6, stop: 55e6, points: 801 });
  assert.ok(res.dips.some((d) => Math.abs(d.f - 7.12e6) < 0.5e6));
  await an.close();
});

test('a VNA with a smaller range: sweeps are split and out-of-range bands are explained', async () => {
  const an = await simAnalyzer('h');
  const st = await an.request('status');
  assert.equal(st.device.f_max, 1500e6);
  assert.equal(st.device.max_points, 101);
  const r = await an.request('antenna', { target: 14.175e6, lo: 14e6, hi: 14.35e6, span: '10', points: 401 });
  assert.equal(r.freqs.length, 401);
  await assert.rejects(an.request('antenna', { target: 2437e6, lo: 2400e6, hi: 2483.5e6, span: 'band' }),
    /outside what this VNA can measure \(50 kHz to 1\.5 GHz\)/);
  const plan = await an.request('cal/start', { plan: 'full' });
  assert.ok(plan.segments.every((s) => s.points <= 101));
  assert.equal(plan.segments[plan.segments.length - 1].stop, 1500e6);
  await an.request('cal/cancel', {});
  await an.close();
});

test('calibrations: export, import, and errors come back as messages', async () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const an = analyzer({ storage });
  await an.request('connect', { sim: true });
  an.dev.delay = false;
  const plan = await an.request('cal/start', { plan: 'range', start: 13e6, stop: 15e6, name: 'x' });
  for (const std of plan.standards) for (let i = 0; i < plan.segments.length; i++) await an.request('cal/measure', { standard: std, index: i });
  await an.request('cal/finish', {});
  const exp = await an.request('cal/export', {});
  assert.equal(exp.calibrations.length, 1);

  const an2 = analyzer({ storage: { getItem: () => null, setItem: () => {} } });
  await an2.request('connect', { sim: true });
  const imp = await an2.request('cal/import', exp);
  assert.deepEqual(imp.imported, { added: 1, for_this_vna: 1, skipped: 0, bad: 0 });
  const again = await an2.request('cal/import', exp);
  assert.equal(again.imported.added, 0);
  await assert.rejects(an2.request('cal/import', { nope: 1 }), /no calibrations/);
  await assert.rejects(an2.request('antenna', {}), /'target' is missing/);
  await assert.rejects(an2.request('nonsense', {}), /not found/);

  const full = analyzer({ storage: { getItem: () => null, setItem: () => { const e = new Error('full'); e.name = 'QuotaExceededError'; throw e; } } });
  await full.request('connect', { sim: true });
  await assert.rejects(full.request('cal/import', exp), /storage for this site may be full/);
  assert.equal(full.calStore.sets.length, 0);
  for (const a of [an, an2, full]) await a.close();
});

test('connect without Web Serial explains what to do', async () => {
  const an = analyzer();
  const st = await an.request('connect', {});
  assert.equal(st.connected, false);
  assert.match(st.error, /Chrome or Edge/);
  await an.close();
});

test('connect through the browser picker, and a cancelled picker', async () => {
  const d = shellDevice({ info: ['Model: NanoVNA-F_V2'], sn: 'ABC' });
  let granted = [];
  const serial = {
    getPorts: async () => granted,
    requestPort: async () => { granted = [d.port]; return d.port; },
    addEventListener: () => {},
  };
  const an = analyzer({ serial });
  let st = await an.request('connect', { auto: true });
  assert.equal(st.connected, false);
  assert.equal(st.error, '');
  st = await an.request('connect', { model: 'auto' });
  assert.equal(st.connected, true);
  assert.equal(st.device.model_id, 'f_v2');
  st = await an.request('disconnect', {});
  assert.equal(st.connected, false);
  st = await an.request('connect', { auto: true });           // the site remembers the port
  assert.equal(st.connected, true);
  await an.request('disconnect', {});

  const cancelled = analyzer({ serial: { getPorts: async () => [], requestPort: async () => { const e = new Error('none'); e.name = 'NotFoundError'; throw e; } } });
  st = await cancelled.request('connect', {});
  assert.match(st.error, /No device was picked/);
  await an.close();
  await cancelled.close();
});
