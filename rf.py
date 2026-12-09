"""RF math for the F2 Antenna Analyzer: calibration, SWR/impedance analysis,
cable length/loss, TDR and resonance finding.

Pure Python (no numpy) so the only dependency of the app is pyserial.
All frequencies are in Hz, reflection coefficients (gamma) are complex.
"""
from __future__ import annotations

import bisect
import cmath
import json
import math
import os
import time
import uuid
from pathlib import Path

Z0 = 50.0
C0 = 299_792_458.0
SWR_CAP = 999.0


# ---------------------------------------------------------------- basics

def swr(g: complex) -> float:
    m = abs(g)
    if m >= 0.998:
        return SWR_CAP
    return (1 + m) / (1 - m)


def zin(g: complex, z0: float = Z0) -> complex:
    d = 1 - g
    if abs(d) < 1e-9:
        return complex(1e9, 0)
    return z0 * (1 + g) / d


def return_loss_db(g: complex) -> float:
    m = abs(g)
    return 99.0 if m < 1e-6 else -20 * math.log10(m)


def interp_complex(xs: list[float], ys: list[complex], x: float) -> complex:
    """Linear interpolation of a complex series; clamps outside the range."""
    if x <= xs[0]:
        return ys[0]
    if x >= xs[-1]:
        return ys[-1]
    i = bisect.bisect_right(xs, x) - 1
    x0, x1 = xs[i], xs[i + 1]
    t = 0.0 if x1 == x0 else (x - x0) / (x1 - x0)
    return ys[i] + (ys[i + 1] - ys[i]) * t


def linspace(a: float, b: float, n: int) -> list[float]:
    if n == 1:
        return [a]
    step = (b - a) / (n - 1)
    return [a + i * step for i in range(n)]


# ---------------------------------------------------------------- calibration

def solve_osl(mo: complex, ms: complex, ml: complex) -> tuple[complex, complex, complex]:
    """One-port error terms from measured ideal OPEN (+1), SHORT (-1), LOAD (0).

    Model: gm = e00 + e10e01 * g / (1 - e11 * g)
    """
    e00 = ml
    a = mo - e00
    b = ms - e00
    if abs(a - b) < 1e-12:
        raise ValueError("OPEN and SHORT measured the same - check the standards")
    e11 = (a + b) / (a - b)
    et = a * (1 - e11)
    return e00, e11, et


def correct(gm: complex, e00: complex, e11: complex, et: complex) -> complex:
    d = gm - e00
    den = et + e11 * d
    if abs(den) < 1e-15:
        return complex(1, 0)
    return d / den


class CalSet:
    """A saved one-port calibration: error terms on a sorted frequency grid."""

    def __init__(self, d: dict):
        self.id = d["id"]
        self.name = d.get("name", "Calibration")
        self.created = d.get("created", 0)
        self.sn = d.get("sn", "")
        self.plan = d.get("plan", "")
        self.freqs = [float(f) for f in d["freqs"]]
        self.e00 = [complex(*v) for v in d["e00"]]
        self.e11 = [complex(*v) for v in d["e11"]]
        self.et = [complex(*v) for v in d["et"]]
        self.extra = {k: d[k] for k in ("device_cal",) if k in d}

    @classmethod
    def from_measurements(cls, freqs, mo, ms, ml, **meta) -> "CalSet":
        rows = sorted(zip(freqs, mo, ms, ml), key=lambda r: r[0])
        f2, e00, e11, et = [], [], [], []
        for f, o, s, l in rows:
            if f2 and abs(f - f2[-1]) < 1.0:  # segment boundary duplicate
                continue
            a, b, c = solve_osl(o, s, l)
            f2.append(f); e00.append(a); e11.append(b); et.append(c)
        d = {
            "id": meta.get("id") or uuid.uuid4().hex[:10],
            "name": meta.get("name") or "Calibration",
            "created": meta.get("created") or time.time(),
            "sn": meta.get("sn", ""),
            "plan": meta.get("plan", ""),
            "freqs": f2,
            "e00": [[v.real, v.imag] for v in e00],
            "e11": [[v.real, v.imag] for v in e11],
            "et": [[v.real, v.imag] for v in et],
        }
        if "device_cal" in meta:
            d["device_cal"] = meta["device_cal"]
        return cls(d)

    def to_dict(self) -> dict:
        d = {
            "id": self.id, "name": self.name, "created": self.created, "sn": self.sn,
            "plan": self.plan, "freqs": self.freqs,
            "e00": [[round(v.real, 9), round(v.imag, 9)] for v in self.e00],
            "e11": [[round(v.real, 9), round(v.imag, 9)] for v in self.e11],
            "et": [[round(v.real, 9), round(v.imag, 9)] for v in self.et],
        }
        d.update(self.extra)
        return d

    def summary(self) -> dict:
        return {"id": self.id, "name": self.name, "created": self.created, "plan": self.plan,
                "start": self.freqs[0], "stop": self.freqs[-1], "points": len(self.freqs),
                "sn": self.sn}

    def covers(self, start: float, stop: float) -> bool:
        tol = 1e-3
        return start >= self.freqs[0] * (1 - tol) and stop <= self.freqs[-1] * (1 + tol)

    def local_step(self, start: float, stop: float) -> float:
        """Largest gap between calibration points across [start, stop]."""
        i0 = max(bisect.bisect_right(self.freqs, start) - 1, 0)
        i1 = min(bisect.bisect_left(self.freqs, stop) + 1, len(self.freqs) - 1)
        if i1 <= i0:
            return float("inf")
        return max(self.freqs[i + 1] - self.freqs[i] for i in range(i0, i1))

    def apply(self, freqs: list[float], gm: list[complex]) -> list[complex]:
        out = []
        for f, g in zip(freqs, gm):
            out.append(correct(g, interp_complex(self.freqs, self.e00, f),
                               interp_complex(self.freqs, self.e11, f),
                               interp_complex(self.freqs, self.et, f)))
        return out


class CalStore:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.sets: list[CalSet] = []
        self.load()

    def load(self):
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            self.sets = [CalSet(d) for d in data.get("calibrations", [])]
        except FileNotFoundError:
            self.sets = []

    def save(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"calibrations": [s.to_dict() for s in self.sets]}),
                       encoding="utf-8")
        os.replace(tmp, self.path)

    def add(self, cs: CalSet):
        self.sets.append(cs)
        self.save()

    def delete(self, cal_id: str) -> bool:
        n = len(self.sets)
        self.sets = [s for s in self.sets if s.id != cal_id]
        if len(self.sets) != n:
            self.save()
            return True
        return False

    def for_device(self, sn: str) -> list[CalSet]:
        return [s for s in self.sets if s.sn == sn]

    def best(self, start: float, stop: float, sn: str) -> CalSet | None:
        """The covering calibration with the finest point spacing; newest wins ties."""
        centre = (start + stop) / 2
        cands = [s for s in self.for_device(sn) if s.covers(start, stop)
                 and s.local_step(start, stop) <= max(0.05 * centre, 1.0)]  # no stretching over holes
        if not cands:
            return None
        return min(cands, key=lambda s: (s.local_step(start, stop), -s.created))


# Calibration plans: lists of (start, stop, points) segments.
FULL_EDGES = [50e3, 500e3, 1e6, 2e6, 4e6, 8e6, 16e6, 32e6, 64e6, 128e6, 256e6,
              512e6, 1024e6, 2048e6, 3000e6]


def cal_plan(kind: str, start: float = 0, stop: float = 0) -> list[tuple[float, float, int]]:
    if kind == "full":
        e = FULL_EDGES
    elif kind == "hf":
        e = FULL_EDGES[:FULL_EDGES.index(64e6) + 1]
    elif kind == "range":
        return plan_segments(start, stop, 401)
    else:
        raise ValueError(f"unknown calibration plan {kind!r}")
    return [(e[i], e[i + 1], 201) for i in range(len(e) - 1)]


def plan_segments(start: float, stop: float, points: int, max_points: int = 201):
    """Split a linear sweep into <=max_points scans with the same overall spacing."""
    if points <= max_points:
        return [(start, stop, points)]
    step = (stop - start) / (points - 1)
    nseg = math.ceil(points / max_points)
    base, extra = divmod(points, nseg)
    segs, i = [], 0
    for s in range(nseg):
        n = base + (1 if s < extra else 0)
        segs.append((start + i * step, start + (i + n - 1) * step, n))
        i += n
    return segs


# ---------------------------------------------------------------- antenna analysis

def verdict(s: float | None) -> dict:
    if s is None:
        return {"level": "unknown", "label": "Target outside sweep"}
    if s <= 1.5:
        return {"level": "good", "label": "Excellent"}
    if s <= 2.0:
        return {"level": "good", "label": "Good"}
    if s <= 3.0:
        return {"level": "warning", "label": "Fair - a tuner will help"}
    if s <= 5.0:
        return {"level": "serious", "label": "Poor"}
    return {"level": "critical", "label": "Bad match"}


def _refine_min(freqs, vals, i):
    """Parabolic refinement of a sampled minimum."""
    if 0 < i < len(vals) - 1:
        y0, y1, y2 = vals[i - 1], vals[i], vals[i + 1]
        den = y0 - 2 * y1 + y2
        if den > 0:
            p = 0.5 * (y0 - y2) / den
            if -1 < p < 1:
                step = (freqs[i + 1] - freqs[i - 1]) / 2
                return freqs[i] + p * step, y1 - 0.25 * (y0 - y2) * p
    return freqs[i], vals[i]


def _dip_center(freqs, swrs, i_min, swr_min, fallback):
    """Centre of the bottom of the dip: steadier than the single lowest point on a flat,
    noisy minimum. Falls back to the refined minimum when the dip runs off the sweep."""
    th = swr_min + max(0.08, 0.2 * (swr_min - 1))
    r = _region_below(freqs, swrs, i_min, max(th, swrs[i_min]))
    if not r or r["lo_open"] or r["hi_open"]:
        return fallback
    return (r["lo"] + r["hi"]) / 2


def _region_below(freqs, swrs, i_min, th):
    """Contiguous frequency span around i_min where SWR <= th (interpolated edges)."""
    if swrs[i_min] > th:
        return None
    n = len(swrs)
    i = i_min
    while i > 0 and swrs[i - 1] <= th:
        i -= 1
    lo_open = i == 0
    lo = freqs[0] if lo_open else _cross(freqs[i - 1], swrs[i - 1], freqs[i], swrs[i], th)
    j = i_min
    while j < n - 1 and swrs[j + 1] <= th:
        j += 1
    hi_open = j == n - 1
    hi = freqs[-1] if hi_open else _cross(freqs[j], swrs[j], freqs[j + 1], swrs[j + 1], th)
    return {"lo": lo, "hi": hi, "width": hi - lo, "lo_open": lo_open, "hi_open": hi_open}


def _cross(f0, y0, f1, y1, th):
    if y1 == y0:
        return f0
    return f0 + (th - y0) * (f1 - f0) / (y1 - y0)


def _reactance_zeros(freqs, zs):
    out = []
    for k in range(len(zs) - 1):
        x0, x1 = zs[k].imag, zs[k + 1].imag
        if x0 == 0 or (x0 < 0) != (x1 < 0):
            t = 0.0 if x0 == x1 else x0 / (x0 - x1)
            f = freqs[k] + t * (freqs[k + 1] - freqs[k])
            r = zs[k].real + t * (zs[k + 1].real - zs[k].real)
            out.append({"f": f, "r": r, "series": x1 > x0})
    return out


def band_coverage(freqs, gammas, lo, hi, th=2.0, samples=200):
    """Fraction of [lo, hi] with SWR <= th (only the part inside the sweep counts)."""
    if hi <= lo:
        g = interp_complex(freqs, gammas, lo)
        return 1.0 if swr(g) <= th else 0.0
    a, b = max(lo, freqs[0]), min(hi, freqs[-1])
    if b <= a:
        return None
    ok = 0
    for f in linspace(lo, hi, samples):
        if a <= f <= b and swr(interp_complex(freqs, gammas, f)) <= th:
            ok += 1
    return ok / samples


def equivalent_lc(z: complex, f: float) -> dict:
    x = z.imag
    w = 2 * math.pi * f
    if abs(x) < 1e-6 or f <= 0:
        return {}
    if x > 0:
        return {"kind": "L", "value": x / w}       # henry
    return {"kind": "C", "value": -1 / (w * x)}    # farad


def antenna_analysis(freqs, gammas, target, band=None, length_m=None):
    n = len(freqs)
    swrs = [swr(g) for g in gammas]
    zs = [zin(g) for g in gammas]
    i_min = min(range(n), key=lambda i: swrs[i])
    f_min, swr_min = _refine_min(freqs, swrs, i_min)
    swr_min = max(1.0, swr_min)
    f_min = _dip_center(freqs, swrs, i_min, swr_min, f_min)
    edge = None
    if i_min <= 1 and swrs[0] <= swrs[min(2, n - 1)]:
        edge = "low"
    elif i_min >= n - 2 and swrs[-1] <= swrs[max(n - 3, 0)]:
        edge = "high"

    in_range = freqs[0] <= target <= freqs[-1]
    g_t = interp_complex(freqs, gammas, target) if in_range else None
    swr_t = swr(g_t) if g_t is not None else None
    z_t = zin(g_t) if g_t is not None else None

    zeros = _reactance_zeros(freqs, zs)
    res = min(zeros, key=lambda z: abs(z["f"] - f_min)) if zeros else None
    if res and abs(res["f"] - f_min) > 0.05 * f_min:
        res = None

    bw2 = _region_below(freqs, swrs, i_min, 2.0)
    bw15 = _region_below(freqs, swrs, i_min, 1.5)
    cov = None
    if band:
        cov = band_coverage(freqs, gammas, band[0], band[1])

    hint = length_hint(f_min, swr_min, target, edge, length_m, swr_t,
                       zs[i_min].real, in_range)
    return {
        "target": target,
        "swr_target": swr_t,
        "z_target": [z_t.real, z_t.imag] if z_t is not None else None,
        "lc_target": equivalent_lc(z_t, target) if z_t is not None else {},
        "rl_target": return_loss_db(g_t) if g_t is not None else None,
        "verdict": verdict(swr_t),
        "f_min": f_min,
        "swr_min": swr_min,
        "z_min": [zs[i_min].real, zs[i_min].imag],
        "min_at_edge": edge,
        "resonance": res,
        "bw2": bw2,
        "bw15": bw15,
        "band_coverage": cov,
        "hint": hint,
    }


def length_hint(f_min, swr_min, target, edge, length_m, swr_t, r_min, in_range):
    if edge:
        side = "below" if edge == "low" else "above"
        what = "too long" if edge == "low" else "too short"
        return {"kind": "out_of_range",
                "text": f"The SWR dip is {side} the sweep: the antenna is probably {what}, "
                        f"or it has no resonance near here. Widen the sweep to find it."}
    delta = (f_min - target) / target
    pct = abs(delta) * 100
    out = {"pct": pct, "f_res": f_min}
    if swr_min > 2.5:
        out.update(kind="matching",
                   text=f"Even at its best point ({f_min / 1e6:.3f} MHz) the SWR is {swr_min:.1f}. "
                        f"Length alone won't fix that: the feedpoint is about {r_min:.0f} Ω, "
                        f"so look at the match (balun/unun, feedpoint, radials or counterpoise).")
        return out
    if pct < 0.3:
        out.update(kind="on_target",
                   text=f"The dip is on target ({f_min / 1e6:.3f} MHz). No length change needed.")
        return out
    ratio = f_min / target  # new length = old length * ratio
    if delta < 0:
        out.update(kind="shorten",
                   text=f"The dip is at {f_min / 1e6:.3f} MHz, {pct:.1f}% below target, "
                        f"so the antenna is too long. Shorten it by about {pct:.1f}%.")
    else:
        out.update(kind="lengthen",
                   text=f"The dip is at {f_min / 1e6:.3f} MHz, {pct:.1f}% above target, "
                        f"so the antenna is too short. Lengthen it by about {pct:.1f}%.")
    if length_m:
        new = length_m * ratio
        out["length_m"] = length_m
        out["new_length_m"] = new
        out["change_m"] = new - length_m
    if swr_t is not None and swr_t <= 1.5:
        out["note"] = "It is already a good match at the target, so this is optional."
    else:
        out["note"] = "Trim about half of that first, then check again: tips interact with nearby objects."
    return out


def tune_summary(freqs, gammas, target):
    a = antenna_analysis(freqs, gammas, target)
    keep = ("target", "swr_target", "z_target", "rl_target", "verdict", "f_min", "swr_min",
            "min_at_edge", "bw2", "hint")
    return {k: a[k] for k in keep}


def find_dips(freqs, gammas, threshold=3.0, max_dips=24):
    """Every contiguous region with SWR below threshold, reported by its best point."""
    swrs = [swr(g) for g in gammas]
    dips, i, n = [], 0, len(swrs)
    while i < n:
        if swrs[i] < threshold:
            j = i
            while j + 1 < n and swrs[j + 1] < threshold:
                j += 1
            k = min(range(i, j + 1), key=lambda m: swrs[m])
            f, s = _refine_min(freqs, swrs, k)
            dips.append({"f": f, "swr": max(1.0, s), "z": [zin(gammas[k]).real, zin(gammas[k]).imag],
                         "bw2": _region_below(freqs, swrs, k, 2.0),
                         "lo": freqs[i], "hi": freqs[j]})
            i = j + 1
        else:
            i += 1
    dips.sort(key=lambda d: d["swr"])
    return sorted(dips[:max_dips], key=lambda d: d["f"])


# ---------------------------------------------------------------- cable analysis

def cable_plan(max_len_m: float, vf: float, points: int = 401, f_start: float = 1e6,
               f_cap: float = 1000e6):
    """Sweep that keeps the phase step per point below pi/2 for cables up to max_len_m."""
    tau_round = 2 * max_len_m / (vf * C0)
    step = 1 / (4 * tau_round)
    stop = min(f_cap, f_start + step * (points - 1))
    return f_start, stop, points


def _unwrap(phases):
    out = [phases[0]]
    for p in phases[1:]:
        d = p - out[-1]
        d -= 2 * math.pi * round(d / (2 * math.pi))
        out.append(out[-1] + d)
    return out


def _linfit(xs, ys, ws=None):
    ws = ws or [1.0] * len(xs)
    sw = sum(ws)
    mx = sum(w * x for w, x in zip(ws, xs)) / sw
    my = sum(w * y for w, y in zip(ws, ys)) / sw
    sxx = sum(w * (x - mx) ** 2 for w, x in zip(ws, xs))
    sxy = sum(w * (x - mx) * (y - my) for w, x, y in zip(ws, xs, ys))
    slope = sxy / sxx if sxx else 0.0
    return slope, my - slope * mx


def tdr(freqs, gammas, vf, max_dist_m, bins=400):
    """Band-pass time-domain response (Hann window), as reflection magnitude vs distance."""
    n = len(freqs)
    w = [0.5 - 0.5 * math.cos(2 * math.pi * (k + 0.5) / n) for k in range(n)]
    sw = sum(w)
    wg = [wk * g for wk, g in zip(w, gammas)]
    dist, mag = [], []
    for m in range(bins):
        d = max_dist_m * m / (bins - 1)
        t = 2 * d / (vf * C0)
        acc = 0j
        for f, v in zip(freqs, wg):
            acc += v * cmath.exp(2j * math.pi * f * t)
        dist.append(d)
        mag.append(abs(acc) / sw)
    return dist, mag


def cable_analysis(freqs, gammas, vf, max_len_m, end="open", known_length_m=None):
    mags = [abs(g) for g in gammas]
    mean_mag = sum(mags) / len(mags)
    result = {"vf": vf, "end": end, "max_len_m": max_len_m, "mean_mag": mean_mag}

    tdist, tmag = tdr(freqs, gammas, vf, 2 * max_len_m)
    # Ignore the connector / near-end region when looking for the far end.
    min_d = 0.3 * C0 * vf / (2 * (freqs[-1] - freqs[0]))
    peak_i = max((i for i in range(len(tdist)) if tdist[i] >= min_d),
                 key=lambda i: tmag[i], default=0)
    result["tdr"] = {"dist_m": tdist, "mag": tmag, "peak_m": tdist[peak_i],
                     "peak_mag": tmag[peak_i]}

    if mean_mag < 0.3:
        result["terminated"] = True
        result["message"] = ("The far end looks terminated (an antenna or load is attached). "
                             "Length and loss need the far end open or shorted. "
                             "The TDR still shows where the bumps are.")
        return result
    result["terminated"] = False

    ph = _unwrap([cmath.phase(g) for g in gammas])
    slope, _ = _linfit(freqs, ph)
    tau_round = -slope / (2 * math.pi)
    tau = tau_round / 2
    length = tau * C0 * vf
    resid = [p - (slope * f) for f, p in zip(freqs, ph)]
    mean_r = sum(resid) / len(resid)
    rms = math.sqrt(sum((r - mean_r) ** 2 for r in resid) / len(resid))
    result.update(delay_ns=tau * 1e9, length_m=length, length_ft=length / 0.3048,
                  phase_fit_rms_deg=math.degrees(rms))

    warn = []
    if length > max_len_m * 1.05 or result["tdr"]["peak_m"] > max_len_m * 1.05:
        warn.append("The cable may be longer than the 'max length' setting. Pick a longer max length and check again.")
    if tau <= 0:
        warn.append("The phase did not rotate as expected. Is a cable connected?")
    if abs(result["tdr"]["peak_m"] - length) > max(0.5, 0.15 * length) and not warn:
        warn.append("The phase and TDR estimates disagree. Check for adapters or a damaged cable.")
    if known_length_m and tau > 0:
        result["measured_vf"] = known_length_m / (tau * C0)
    result["warnings"] = warn

    # One-way loss: |gamma| at an open/short end is 1, so the round trip costs 2x the loss.
    loss = [max(0.0, -20 * math.log10(max(m, 1e-6)) / 2) for m in mags]
    xs = [math.sqrt(f / 1e6) for f in freqs]
    # Fit loss = a*sqrt(f) + b*f (conductor + dielectric), least squares through origin.
    s11 = sum(x * x for x in xs)
    s12 = sum(x * x * x for x in xs)
    s22 = sum((x * x) ** 2 for x in xs)
    r1 = sum(x * y for x, y in zip(xs, loss))
    r2 = sum(x * x * y for x, y in zip(xs, loss))
    det = s11 * s22 - s12 * s12
    if det:
        a = (r1 * s22 - r2 * s12) / det
        b = (s11 * r2 - s12 * r1) / det
    else:
        a, b = 0.0, 0.0
    if b < 0:
        a, b = (r1 / s11 if s11 else 0.0), 0.0
    if a < 0:
        a, b = 0.0, (r2 / s22 if s22 else 0.0)

    def fit(f):
        return a * math.sqrt(f / 1e6) + b * f / 1e6

    marks = [1.8e6, 3.5e6, 7e6, 14e6, 28e6, 50e6, 146e6, 222e6, 440e6, 915e6]
    pts = [{"f": f, "db": fit(f)} for f in marks if freqs[0] <= f <= freqs[-1]]
    result["loss"] = {"freqs": freqs, "db": loss, "fit": [fit(f) for f in freqs], "marks": pts}
    if length > 0.2:
        result["loss"]["per100m_at"] = [{"f": p["f"], "db": p["db"] * 100 / length} for p in pts]
    return result
