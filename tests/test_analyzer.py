"""Tests for the F2 Antenna Analyzer (run: python -m unittest discover -s tests)."""
import cmath
import json
import math
import random
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app  # noqa: E402
import rf  # noqa: E402
import vna  # noqa: E402


class CalMath(unittest.TestCase):
    def test_osl_round_trip(self):
        rng = random.Random(1)
        for _ in range(200):
            e00 = complex(rng.uniform(-.2, .2), rng.uniform(-.2, .2))
            e11 = complex(rng.uniform(-.3, .3), rng.uniform(-.3, .3))
            et = cmath.rect(rng.uniform(.5, 1), rng.uniform(-3, 3))
            meas = lambda g: e00 + et * g / (1 - e11 * g)  # noqa: E731
            a, b, c = rf.solve_osl(meas(1), meas(-1), meas(0))
            g = cmath.rect(rng.uniform(0, 1), rng.uniform(-3, 3))
            self.assertAlmostEqual(abs(rf.correct(meas(g), a, b, c) - g), 0, places=9)

    def test_plan_segments_keep_spacing(self):
        segs = rf.plan_segments(1e6, 101e6, 401)
        self.assertEqual(sum(n for _, _, n in segs), 401)
        self.assertTrue(all(n <= 201 for _, _, n in segs))
        step = 100e6 / 400
        for (a, b, n) in segs:
            self.assertAlmostEqual((b - a) / (n - 1), step, places=3)
        self.assertAlmostEqual(segs[1][0] - segs[0][1], step, places=3)

    def test_full_plan_covers_device_range(self):
        segs = rf.cal_plan("full")
        self.assertEqual(segs[0][0], vna.F_MIN)
        self.assertEqual(segs[-1][1], vna.F_MAX)

    def test_interpolated_cal_from_sim(self):
        sim = vna.SimVNA()
        sim.set_raw(True)
        meas = {}
        for std in ("open", "short", "load"):
            sim.set_dut(std)
            meas[std] = sim.scan(1e6, 64e6, 201)
        f = meas["open"][0]
        cs = rf.CalSet.from_measurements(f, meas["open"][1], meas["short"][1], meas["load"][1], sn="SIM")
        sim.set_dut("dipole")
        fd, gd = sim.scan(13e6, 15e6, 101)         # different grid than the calibration
        corrected = cs.apply(fd, gd)
        worst = max(abs(c - sim.true_gamma(x)) for x, c in zip(fd, corrected))
        self.assertLess(worst, 0.012)


class Analysis(unittest.TestCase):
    def sweep(self, dut, start, stop, n=201):
        sim = vna.SimVNA()
        sim.set_dut(dut)
        return sim.scan(start, stop, n)

    def test_long_dipole_says_shorten(self):
        f, g = self.sweep("dipole", 12.5e6, 15.5e6)
        a = rf.antenna_analysis(f, g, 14.175e6, (14.0e6, 14.35e6), length_m=5.0)
        self.assertAlmostEqual(a["f_min"] / 1e6, 13.95, delta=0.03)
        self.assertEqual(a["hint"]["kind"], "shorten")
        self.assertAlmostEqual(a["hint"]["pct"], (1 - 13.95 / 14.175) * 100, delta=0.25)
        self.assertLess(a["hint"]["new_length_m"], 5.0)
        self.assertIsNotNone(a["bw2"])
        self.assertIsNone(a["min_at_edge"])

    def test_trimmed_dipole_is_on_target(self):
        f, g = self.sweep("dipole_good", 12.5e6, 15.5e6)
        a = rf.antenna_analysis(f, g, 14.175e6, (14.0e6, 14.35e6))
        self.assertEqual(a["hint"]["kind"], "on_target")
        self.assertEqual(a["verdict"]["level"], "good")
        self.assertGreater(a["band_coverage"], 0.9)

    def test_dip_outside_sweep_is_flagged(self):
        f, g = self.sweep("dipole", 14.5e6, 16e6)
        a = rf.antenna_analysis(f, g, 15e6)
        self.assertEqual(a["min_at_edge"], "low")
        self.assertEqual(a["hint"]["kind"], "out_of_range")

    def test_efhw_dips(self):
        f, g = self.sweep("efhw", 1.6e6, 55e6, 201)
        dips = rf.find_dips(f, g)
        found = [d["f"] / 1e6 for d in dips]
        for want in (7.12, 14.41, 21.88):
            self.assertTrue(any(abs(x - want) < 0.5 for x in found), (want, found))

    def test_cable_open(self):
        start, stop, n = rf.cable_plan(30, 0.66)
        sim = vna.SimVNA()
        sim.set_dut("cable")
        f, g = [], []
        for a, b, k in rf.plan_segments(start, stop, n):
            ff, gg = sim.scan(a, b, k)
            f += ff; g += gg
        r = rf.cable_analysis(f, g, 0.66, 30, known_length_m=12.3)
        self.assertFalse(r["terminated"])
        self.assertAlmostEqual(r["length_m"], 12.3, delta=0.15)
        self.assertAlmostEqual(r["measured_vf"], 0.66, delta=0.01)
        self.assertAlmostEqual(r["tdr"]["peak_m"], 12.3, delta=0.6)
        loss14 = next(p["db"] for p in r["loss"]["marks"] if p["f"] == 14e6)
        expect = vna._coax_db_per_m(14e6) * 12.3
        self.assertAlmostEqual(loss14, expect, delta=0.15)

    def test_cable_short_end(self):
        sim = vna.SimVNA()
        sim.set_dut("cable_short")
        start, stop, n = rf.cable_plan(30, 0.78)
        f, g = [], []
        for a, b, k in rf.plan_segments(start, stop, n):
            ff, gg = sim.scan(a, b, k)
            f += ff; g += gg
        r = rf.cable_analysis(f, g, 0.78, 30, end="short")
        self.assertAlmostEqual(r["length_m"], 25.0, delta=0.3)

    def test_terminated_cable(self):
        f, g = self.sweep("load", 1e6, 300e6)
        r = rf.cable_analysis(f, g, 0.66, 30)
        self.assertTrue(r["terminated"])


class DeviceQuirks(unittest.TestCase):
    def test_cal_status_parse(self):
        self.assertTrue(vna.parse_cal_applied("load open short cal'ed"))
        self.assertFalse(vna.parse_cal_applied("cal off"))

    def _fake(self, sweep_reply):
        dev = object.__new__(vna.SerialVNA)
        dev.sent = []
        dev.raw, dev.orig_cal_on, dev.dirty = False, True, True
        dev._first = lambda cmd: sweep_reply
        dev.command = lambda cmd, timeout=5.0: dev.sent.append(cmd) or []
        dev.orig_sweep = dev._read_sweep()
        return dev

    def test_center_span_sweep_is_restored_as_center_span(self):
        dev = self._fake("915525500 -40000000 101")   # what the real unit printed after power-up
        self.assertEqual(dev.orig_sweep, {"mode": "centerspan", "center": 915525500,
                                          "span": 40000000, "points": 101})
        self.assertEqual(dev.orig_range, (895525500, 935525500))
        dev.restore()
        self.assertEqual(dev.sent, ["sweep center 915525500", "sweep span 40000000", "sweep points 101"])

    def test_start_stop_sweep_is_restored(self):
        dev = self._fake("908000000 928000000 101")
        dev.raw = True
        dev.restore()
        self.assertEqual(dev.sent, ["cal on", "sweep 908000000 928000000 101"])
        self.assertFalse(dev.raw)

    def test_sanity_flags_empty_device_cal(self):
        class Dev:
            orig_range = (908_000_000, 928_000_000)
        f = rf.linspace(908e6, 928e6, 11)
        g = [complex(0.1, -0.4)] * 5 + [0j] * 6       # what the real unit returned above 917 MHz
        w = app.Analyzer._sanity(Dev, f, g, {"kind": "device"})
        self.assertIn("exactly 0", w)
        g = [complex(0.36, 1.08)] * 11                 # |gamma| 1.14 at 14 MHz on the real unit
        self.assertIn("above 1", app.Analyzer._sanity(Dev, rf.linspace(14e6, 14.35e6, 11), g, {"kind": "device"}))
        g = [complex(0.3, 0.2)] * 11
        self.assertIn("908 to 928 MHz", app.Analyzer._sanity(Dev, rf.linspace(14e6, 14.35e6, 11), g, {"kind": "device"}))
        self.assertIsNone(app.Analyzer._sanity(Dev, f, g, {"kind": "device"}))
        self.assertIsNone(app.Analyzer._sanity(Dev, f, g, {"kind": "app"}))


class AnalyzerFlow(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.an = app.Analyzer(Path(self.tmp.name))
        self.an.connect(sim=True)

    def tearDown(self):
        self.an.disconnect()
        self.tmp.cleanup()

    def test_device_cal_fallback_then_app_cal(self):
        r = self.an.antenna({"target": 14.175e6, "lo": 14e6, "hi": 14.35e6, "span": "10"})
        self.assertEqual(r["cal"]["kind"], "device")
        plan = self.an.cal_start({"plan": "range", "start": 9e6, "stop": 20e6, "name": "20 m"})
        for std in plan["standards"]:
            for i in range(len(plan["segments"])):
                self.an.cal_measure({"standard": std, "index": i})
        st = self.an.cal_finish({})
        self.assertEqual(len(st["calibrations"]), 1)
        self.assertEqual(self.an.dev.dut, "dipole")       # simulator put back after calibration
        r = self.an.antenna({"target": 14.175e6, "lo": 14e6, "hi": 14.35e6, "span": "10"})
        self.assertEqual(r["cal"]["kind"], "app")
        dev = self.an.dev
        worst = max(abs(complex(*g) - dev.true_gamma(f)) for f, g in zip(r["freqs"], r["gamma"]))
        self.assertLess(worst, 0.012)
        # outside the calibrated range -> falls back again
        r2 = self.an.antenna({"target": 146e6, "lo": 144e6, "hi": 148e6, "span": "5"})
        self.assertEqual(r2["cal"]["kind"], "device")

    def test_no_data_points_are_dropped_everywhere(self):
        dev = self.an.dev
        dev.set_dut("lora")                    # dip at 925 MHz
        dev.nodata_above = 917.1e6             # what the real unit did on 2026-12-08
        r = self.an.antenna({"target": 910.525e6, "lo": 902e6, "hi": 928e6, "span": "band"})
        self.assertTrue(all(f <= 917.1e6 for f in r["freqs"]))
        self.assertTrue(all(g != [0, 0] for g in r["gamma"]))
        self.assertIn("no measurement", r["cal"]["warning"])
        self.assertGreater(r["analysis"]["swr_min"], 1.05)     # not a fake perfect match
        # calibrating across the hole keeps the good part and leaves the gap out
        plan = self.an.cal_start({"plan": "range", "start": 880e6, "stop": 940e6})
        for std in plan["standards"]:
            for i in range(len(plan["segments"])):
                m = self.an.cal_measure({"standard": std, "index": i})
        self.assertIsNotNone(m["nodata"])
        st = self.an.cal_finish({})
        self.assertIn("left out", st["cal_note"])
        r = self.an.antenna({"target": 905e6, "lo": 902e6, "hi": 910e6, "span": "band",
                             "auto_widen": False})
        self.assertEqual(r["cal"]["kind"], "app")
        # a sweep that spans the hole is not stretched over it
        dev.nodata_above = None
        r = self.an.antenna({"target": 925e6, "lo": 920e6, "hi": 930e6, "span": "band"})
        self.assertEqual(r["cal"]["kind"], "device")

    def test_auto_widen_finds_dip(self):
        self.an.dev.set_dut("vertical")   # dip at 149.5 MHz
        r = self.an.antenna({"target": 146e6, "lo": 144e6, "hi": 148e6, "span": "band"})
        self.assertGreaterEqual(r["sweep"]["widened"], 1)
        self.assertIsNone(r["analysis"]["min_at_edge"])
        self.assertEqual(r["analysis"]["hint"]["kind"], "lengthen")

    def test_export_import(self):
        plan = self.an.cal_start({"plan": "range", "start": 13e6, "stop": 15e6})
        for std in plan["standards"]:
            for i in range(len(plan["segments"])):
                self.an.cal_measure({"standard": std, "index": i})
        self.an.cal_finish({})
        exp = json.loads(json.dumps(self.an.cal_export()))
        self.assertEqual(len(exp["calibrations"]), 1)
        with tempfile.TemporaryDirectory() as d:
            other = app.Analyzer(Path(d))
            other.connect(sim=True)
            st = other.cal_import(exp)
            self.assertEqual(st["imported"], {"added": 1, "for_this_vna": 1, "skipped": 0, "bad": 0})
            self.assertEqual(other.cal_import(exp)["imported"]["skipped"], 1)
            self.assertEqual(other.cal_import({"calibrations": [{"id": "x"}]})["imported"]["bad"], 1)
            with self.assertRaises(vna.VNAError):
                other.cal_import({})
            other.disconnect()

    def test_tune_and_band(self):
        t = self.an.tune({"target": 14.175e6, "span_pct": 2, "points": 51})
        self.assertEqual(len(t["freqs"]), 51)
        b = self.an.band_scan({"lo": 14e6, "hi": 14.35e6})
        self.assertIn("band_coverage", b["analysis"])


class HttpSmoke(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        app.Handler.analyzer = app.Analyzer(Path(cls.tmp.name))
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), app.Handler)
        port = cls.srv.server_address[1]
        app.Handler.allowed_hosts = {f"127.0.0.1:{port}"}
        cls.base = f"http://127.0.0.1:{port}"
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        app.Handler.analyzer.disconnect()
        cls.tmp.cleanup()

    def post(self, path, body):
        req = urllib.request.Request(self.base + path, data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)

    def test_page_and_api(self):
        with urllib.request.urlopen(self.base + "/", timeout=5) as r:
            self.assertIn(b"F2 Antenna Analyzer", r.read())
        with urllib.request.urlopen(self.base + "/app.js", timeout=5) as r:
            self.assertIn("javascript", r.headers["Content-Type"])
        st = self.post("/api/connect", {"sim": True})
        self.assertTrue(st["connected"])
        res = self.post("/api/antenna", {"target": 14.175e6, "lo": 14e6, "hi": 14.35e6})
        self.assertEqual(len(res["freqs"]), 201)
        self.assertEqual(res["analysis"]["hint"]["kind"], "shorten")
        res = self.post("/api/cable", {"vf": 0.66, "max_len_m": 30})
        self.assertIn("tdr", res["analysis"])

    def test_rejects_foreign_host_and_form_posts(self):
        req = urllib.request.Request(self.base + "/api/status", headers={"Host": "evil.example"})
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(cm.exception.code, 403)
        req = urllib.request.Request(self.base + "/api/connect", data=b"sim=1",
                                     headers={"Content-Type": "text/plain"})
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(cm.exception.code, 415)

    def test_static_path_traversal_blocked(self):
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(self.base + "/../app.py", timeout=5)
        self.assertEqual(cm.exception.code, 404)


if __name__ == "__main__":
    unittest.main()
