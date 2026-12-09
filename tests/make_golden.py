"""Write tests/golden.json: rf.py results that web/engine.js must reproduce.

Run after changing rf.py (python tests/make_golden.py), then run the JS tests
(node --test tests/). Inputs are the simulator's noise-free answers, so the JS
side can rebuild them; only the frequency grids are stored.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app  # noqa: E402
import rf  # noqa: E402
import vna  # noqa: E402

OUT = Path(__file__).with_name("golden.json")


def grid(start, stop, n):
    return [float(round(f)) for f in rf.linspace(start, stop, n)]


def gammas(dut, freqs, raw=False):
    sim = vna.SimVNA()
    sim.set_dut(dut)
    out = []
    for f in freqs:
        g = sim.true_gamma(f)
        if raw:
            e00, e11, et = vna.SimVNA._errors(f)
            g = e00 + et * g / (1 - e11 * g)
        out.append(g)
    return out


def clean(x):
    """Complex -> [re, im], floats to 12 significant digits, tuples -> lists."""
    if isinstance(x, complex):
        return [clean(x.real), clean(x.imag)]
    if isinstance(x, float):
        return float(f"{x:.12g}")
    if isinstance(x, dict):
        return {k: clean(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [clean(v) for v in x]
    return x


def main():
    cases = []

    def antenna(name, dut, start, stop, n, target, band=None, length=None):
        f = grid(start, stop, n)
        cases.append({"name": name, "fn": "antenna", "dut": dut, "freqs": f, "target": target,
                      "band": band, "length_m": length,
                      "out": rf.antenna_analysis(f, gammas(dut, f), target, band, length)})

    antenna("long dipole", "dipole", 12.5e6, 15.5e6, 201, 14.175e6, [14.0e6, 14.35e6], 5.0)
    antenna("trimmed dipole", "dipole_good", 12.5e6, 15.5e6, 201, 14.175e6, [14.0e6, 14.35e6])
    antenna("dip below sweep", "dipole", 14.5e6, 16e6, 201, 15e6)
    antenna("short vertical", "vertical", 140e6, 160e6, 201, 146e6, [144e6, 148e6], 0.48)
    antenna("lora whip", "lora", 880e6, 960e6, 101, 915e6, [902e6, 928e6])
    antenna("efhw at 40 m", "efhw", 6.5e6, 7.8e6, 101, 7.15e6, [7.0e6, 7.3e6])

    f = grid(1.6e6, 55e6, 801)
    cases.append({"name": "efhw dips", "fn": "dips", "dut": "efhw", "freqs": f,
                  "out": rf.find_dips(f, gammas("efhw", f))})

    f = grid(13.9e6, 14.45e6, 51)
    cases.append({"name": "tune", "fn": "tune", "dut": "dipole_good", "freqs": f, "target": 14.175e6,
                  "out": rf.tune_summary(f, gammas("dipole_good", f), 14.175e6)})

    for dut, vf, end, known in (("cable", 0.66, "open", 12.3), ("cable_short", 0.78, "short", None),
                                ("load", 0.66, "open", None)):
        start, stop, n = rf.cable_plan(30, vf, points=201)
        f = grid(start, stop, n)
        cases.append({"name": f"cable {dut}", "fn": "cable", "dut": dut, "freqs": f, "vf": vf,
                      "end": end, "known_length_m": known,
                      "out": rf.cable_analysis(f, gammas(dut, f), vf, 30, end, known)})

    # OSL calibration on raw (error-model) data, applied on a different grid
    fc = grid(1e6, 64e6, 201)
    cs = rf.CalSet.from_measurements(fc, gammas("open", fc, True), gammas("short", fc, True),
                                     gammas("load", fc, True), id="golden", name="g", created=1.0, sn="SIM")
    fd = grid(13e6, 15e6, 101)
    cases.append({"name": "osl apply", "fn": "cal", "cal_freqs": fc, "freqs": fd, "dut": "dipole",
                  "out": {"e00": cs.e00[::20], "e11": cs.e11[::20], "et": cs.et[::20],
                          "corrected": cs.apply(fd, gammas("dipole", fd, True))}})

    plans = {
        "segments_401": rf.plan_segments(1e6, 101e6, 401),
        "segments_1001": rf.plan_segments(1.6e6, 55e6, 1001),
        "full": rf.cal_plan("full"),
        "hf": rf.cal_plan("hf"),
        "range": rf.cal_plan("range", 9e6, 20e6),
        "cable_30_066": rf.cable_plan(30, 0.66),
        "cable_100_078": rf.cable_plan(100, 0.78),
    }

    class Dev:
        orig_range = (908_000_000, 928_000_000)

    f11 = rf.linspace(908e6, 928e6, 11)
    hf11 = rf.linspace(14e6, 14.35e6, 11)
    messages = {
        "nodata": app.nodata_text({"count": 51, "of": 101, "lo": 917.2e6, "hi": 928e6}),
        "sanity_zero": app.Analyzer._sanity(Dev, f11, [complex(0.1, -0.4)] * 5 + [0j] * 6, {"kind": "device"}),
        "sanity_over": app.Analyzer._sanity(Dev, hf11, [complex(0.36, 1.08)] * 11, {"kind": "device"}),
        "sanity_range": app.Analyzer._sanity(Dev, hf11, [complex(0.3, 0.2)] * 11, {"kind": "device"}),
        "sanity_app_over": app.Analyzer._sanity(Dev, hf11, [complex(0.36, 1.08)] * 11, {"kind": "app"}),
    }

    OUT.write_text(json.dumps(clean({"cases": cases, "plans": plans, "messages": messages}),
                              separators=(",", ":")), encoding="utf-8")
    print(f"wrote {OUT} ({OUT.stat().st_size // 1024} KB, {len(cases)} cases)")


if __name__ == "__main__":
    main()
