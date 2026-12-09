#!/usr/bin/env python3
"""F2 Antenna Analyzer: a handheld-analyzer style app for the NanoVNA-F V2.

Runs a small web server on 127.0.0.1 and opens the UI in your browser.
The VNA is driven over USB (pyserial). Use --sim to try it without hardware.
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import sys
import threading
import time
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

import rf
import vna

APP_NAME = "F2 Antenna Analyzer"
APP_VERSION = "1.1"
APP_DIR = Path(__file__).resolve().parent
WEB_DIR = APP_DIR / "web"
DATA_DIR = APP_DIR / "data"
DEFAULT_HTTP_PORT = 8817
IDLE_RESTORE_S = 4.0


def _c(gs):
    return [[round(g.real, 6), round(g.imag, 6)] for g in gs]


def drop_empty(freqs, gam):
    """Remove points where the VNA returned exactly 0 (no measurement)."""
    empty = [f for f, g in zip(freqs, gam) if g == 0]
    if not empty:
        return freqs, gam, None
    keep = [(f, g) for f, g in zip(freqs, gam) if g != 0]
    info = {"count": len(empty), "of": len(freqs), "lo": min(empty), "hi": max(empty)}
    return [f for f, _ in keep], [g for _, g in keep], info


def nodata_text(nd) -> str:
    return (f"The VNA returned no measurement (exactly 0) at {nd['count']} of {nd['of']} points, "
            f"{nd['lo'] / 1e6:g} to {nd['hi'] / 1e6:g} MHz, so those points are left out. "
            f"If it keeps happening, power-cycle the VNA. If that doesn't clear it, the VNA "
            f"can't measure there right now (its own screen will show the same).")


class Analyzer:
    def __init__(self, data_dir: Path):
        self.lock = threading.RLock()
        self.dev = None
        self.last_error = ""
        self.cal_store = rf.CalStore(data_dir / "calibrations.json")
        self.cal_session = None
        self.last_op = 0.0
        threading.Thread(target=self._idle_restore, daemon=True).start()

    # -- connection -----------------------------------------------------------
    def status(self) -> dict:
        with self.lock:
            d = {"app": APP_NAME, "version": APP_VERSION, "connected": self.dev is not None,
                 "error": self.last_error}
            if self.dev:
                d["device"] = self.dev.describe()
                d["calibrations"] = [s.summary() for s in self.cal_store.for_device(self.dev.sn)]
            else:
                d["calibrations"] = []
            return d

    def connect(self, port: str | None = None, sim: bool = False) -> dict:
        with self.lock:
            self.disconnect()
            self.last_error = ""
            try:
                if sim:
                    self.dev = vna.SimVNA()
                else:
                    ports = [port] if port else vna.candidate_ports()
                    if not ports:
                        raise vna.VNAError("No NanoVNA found. Plug it in over USB and switch it on.")
                    errors = []
                    for p in ports:
                        try:
                            self.dev = vna.SerialVNA(p)
                            break
                        except vna.VNAError as e:
                            errors.append(str(e))
                    if not self.dev:
                        raise vna.VNAError(" ".join(errors))
            except vna.VNAError as e:
                self.last_error = str(e)
            return self.status()

    def disconnect(self) -> dict:
        with self.lock:
            if self.dev:
                self.dev.close()
                self.dev = None
            return self.status()

    def _require(self):
        if not self.dev:
            raise vna.VNAError("Not connected to the VNA")
        return self.dev

    def _idle_restore(self):
        """Give the VNA back its own sweep range and calibration when the app goes idle."""
        while True:
            time.sleep(0.5)
            if not self.lock.acquire(blocking=False):
                continue
            try:
                if (self.dev and self.dev.dirty
                        and time.monotonic() - self.last_op > IDLE_RESTORE_S):
                    self.dev.restore()
            except vna.VNAError as e:
                self.last_error = str(e)
            finally:
                self.lock.release()

    # -- sweeping ---------------------------------------------------------------
    def _scan_segments(self, segs):
        dev = self._require()
        freqs, gam = [], []
        for start, stop, n in segs:
            f, g = dev.scan(start, stop, n)
            freqs += f
            gam += g
        self.last_op = time.monotonic()
        return freqs, gam

    def sweep(self, start: float, stop: float, points: int):
        """Calibrated linear sweep. Uses the best app calibration, else the VNA's own."""
        with self.lock:
            dev = self._require()
            start = max(vna.F_MIN, float(start))
            stop = min(vna.F_MAX, float(stop))
            if stop <= start:
                raise vna.VNAError("Stop frequency must be above start")
            points = max(vna.MIN_POINTS, min(int(points), 2001))
            cal = self.cal_store.best(start, stop, dev.sn)
            dev.set_raw(cal is not None)
            freqs, gam = self._scan_segments(rf.plan_segments(start, stop, points))
            # The VNA reports exactly 0 where it got no measurement. Left in, such points read as
            # a perfect 1.00 SWR (or garbage after calibration), so they are dropped up front.
            freqs, gam, nodata = drop_empty(freqs, gam)
            if len(freqs) < vna.MIN_POINTS:
                raise vna.VNAError(nodata_text(nodata) + " There is too little data left to analyse.")
            if cal:
                gam = cal.apply(freqs, gam)
                src = {"kind": "app", "id": cal.id, "name": cal.name}
            else:
                on = dev.describe().get("device_cal_on")
                src = {"kind": "device" if on is not False else "none",
                       "text": dev.cal_text}
            notes = []
            if nodata:
                src["nodata"] = nodata
                notes.append(nodata_text(nodata))
            warning = self._sanity(dev, freqs, gam, src)
            if warning:
                src["suggest_cal"] = True
                notes.append(warning)
            if notes:
                src["warning"] = " ".join(notes)
            if sum(1 for g in gam if abs(g) > 1.05) > len(gam) / 2:
                src["invalid"] = True      # mostly impossible readings: no verdict from these
            return freqs, gam, src

    @staticmethod
    def _sanity(dev, freqs, gam, src):
        """Catch data no passive antenna can produce, which means the calibration doesn't fit."""
        n = len(gam)
        zeros = sum(1 for g in gam if g == 0)
        over = sum(1 for g in gam if abs(g) > 1.05)
        if n == 0:
            return None
        fix = "Calibrate this band in the app (Calibrate tab) for numbers you can trust."
        if src["kind"] == "app":
            if over > n * 0.05:
                return (f"{over} of {n} points read a reflection above 1, which a passive antenna "
                        f"can't do. Recalibrate, and check that the right standard was attached at each step.")
            return None
        if zeros:
            return (f"The VNA's own calibration returned empty data (exactly 0) at {zeros} of {n} points. "
                    f"Those points would look like a perfect match. {fix}")
        if over > n * 0.02:
            return (f"{over} of {n} points read a reflection above 1, which a passive antenna can't do: "
                    f"the VNA's own calibration doesn't fit this sweep. {fix}")
        rng = getattr(dev, "orig_range", None)
        if rng and (freqs[0] < rng[0] * 0.999 or freqs[-1] > rng[1] * 1.001):
            return (f"The VNA itself is set to {rng[0] / 1e6:g} to {rng[1] / 1e6:g} MHz, so its own "
                    f"calibration most likely doesn't cover this sweep. {fix}")
        return None

    @staticmethod
    def _span(band, target, span):
        lo, hi = band
        if span == "band":
            if hi - lo < target * 0.002:
                half = target * 0.01
                return target - half, target + half
            pad = (hi - lo) * 0.1
            return lo - pad, hi + pad
        pct = float(span) / 100.0
        half = max((hi - lo) / 2 * 1.2, target * pct)
        return target - half, target + half

    def antenna(self, q: dict) -> dict:
        target = float(q["target"])
        band = [float(q.get("lo", target)), float(q.get("hi", target))]
        span = str(q.get("span", "10"))
        points = int(q.get("points", 201))
        start, stop = self._span(band, target, span)
        widened = 0
        while True:
            freqs, gam, src = self.sweep(start, stop, points)
            a = rf.antenna_analysis(freqs, gam, target, band, q.get("length_m") or None)
            edge = a["min_at_edge"]
            if q.get("auto_widen", True) and edge and widened < 2 and not src.get("invalid"):
                width = stop - start
                if edge == "low" and start > vna.F_MIN:
                    start = max(vna.F_MIN, start - width)
                elif edge == "high" and stop < vna.F_MAX:
                    stop = min(vna.F_MAX, stop + width)
                else:
                    break
                widened += 1
                continue
            break
        return {"freqs": freqs, "gamma": _c(gam), "cal": src, "analysis": a,
                "sweep": {"start": freqs[0], "stop": freqs[-1], "points": len(freqs),
                          "widened": widened}}

    def tune(self, q: dict) -> dict:
        target = float(q["target"])
        pct = float(q.get("span_pct", 2)) / 100
        points = int(q.get("points", 51))
        freqs, gam, src = self.sweep(target * (1 - pct), target * (1 + pct), points)
        return {"freqs": freqs, "gamma": _c(gam), "cal": src,
                "analysis": rf.tune_summary(freqs, gam, target), "t": time.time()}

    def band_scan(self, q: dict) -> dict:
        lo, hi = float(q["lo"]), float(q["hi"])
        target = float(q.get("target", (lo + hi) / 2))
        if hi - lo < target * 0.002:
            lo, hi = target * 0.99, target * 1.01
        freqs, gam, src = self.sweep(lo, hi, int(q.get("points", 101)))
        a = rf.antenna_analysis(freqs, gam, target, [float(q["lo"]), float(q["hi"])])
        keep = ("target", "swr_target", "verdict", "f_min", "swr_min", "min_at_edge",
                "bw2", "band_coverage", "z_target")
        return {"freqs": freqs, "gamma": _c(gam), "cal": src,
                "analysis": {k: a[k] for k in keep}}

    def resonances(self, q: dict) -> dict:
        start, stop = float(q["start"]), float(q["stop"])
        freqs, gam, src = self.sweep(start, stop, int(q.get("points", 801)))
        return {"freqs": freqs, "gamma": _c(gam), "cal": src,
                "dips": rf.find_dips(freqs, gam, float(q.get("threshold", 3.0)))}

    def cable(self, q: dict) -> dict:
        vf = float(q.get("vf", 0.66))
        max_len = float(q.get("max_len_m", 30))
        start, stop, points = rf.cable_plan(max_len, vf)
        freqs, gam, src = self.sweep(start, stop, points)
        a = rf.cable_analysis(freqs, gam, vf, max_len, q.get("end", "open"),
                              q.get("known_length_m") or None)
        return {"freqs": freqs, "gamma": _c(gam), "cal": src, "analysis": a}

    # -- calibration --------------------------------------------------------------
    def cal_start(self, q: dict) -> dict:
        with self.lock:
            dev = self._require()
            kind = q.get("plan", "range")
            if kind == "range":
                start = max(vna.F_MIN, float(q["start"]))
                stop = min(vna.F_MAX, float(q["stop"]))
                segs = rf.cal_plan("range", start, stop)
            else:
                segs = rf.cal_plan(kind)
            self.cal_session = {"plan": kind, "segments": segs, "name": q.get("name", ""),
                                "data": {"open": {}, "short": {}, "load": {}},
                                "prev_dut": getattr(dev, "dut", None)}
            return {"segments": [{"start": a, "stop": b, "points": n} for a, b, n in segs],
                    "standards": ["open", "short", "load"]}

    def cal_measure(self, q: dict) -> dict:
        with self.lock:
            dev = self._require()
            s = self.cal_session
            if not s:
                raise vna.VNAError("No calibration in progress")
            std = q["standard"]
            idx = int(q["index"])
            if std not in s["data"]:
                raise vna.VNAError(f"Unknown standard {std}")
            if dev.sim:
                dev.set_dut(std)
            dev.set_raw(True)
            a, b, n = s["segments"][idx]
            f, g = dev.scan(a, b, n)
            s["data"][std][idx] = (f, g)
            self.last_op = time.monotonic()
            done = sum(len(v) for v in s["data"].values())
            _, _, nodata = drop_empty(f, g)
            return {"standard": std, "index": idx, "done": done,
                    "total": 3 * len(s["segments"]), "nodata": nodata}

    def cal_finish(self, q: dict) -> dict:
        with self.lock:
            dev = self._require()
            s = self.cal_session
            if not s:
                raise vna.VNAError("No calibration in progress")
            freqs, mo, ms, ml = [], [], [], []
            for i in range(len(s["segments"])):
                try:
                    fo, go = s["data"]["open"][i]
                    fs, gs = s["data"]["short"][i]
                    fl, gl = s["data"]["load"][i]
                except KeyError:
                    raise vna.VNAError("Measure OPEN, SHORT and LOAD first") from None
                if len(fo) != len(fs) or len(fo) != len(fl) or any(
                        abs(x - y) > 2 or abs(x - z) > 2 for x, y, z in zip(fo, fs, fl)):
                    raise vna.VNAError("The VNA returned different frequencies between standards")
                for row in zip(fo, go, gs, gl):
                    if 0 in row[1:]:      # no measurement at this frequency for some standard
                        continue
                    freqs.append(row[0]); mo.append(row[1]); ms.append(row[2]); ml.append(row[3])
            total = sum(n for _, _, n in s["segments"])
            if len(freqs) < vna.MIN_POINTS:
                raise vna.VNAError("The VNA returned no data for this range, so it can't be calibrated.")
            name = q.get("name") or s["name"] or "Calibration"
            try:
                cs = rf.CalSet.from_measurements(freqs, mo, ms, ml, name=name, sn=dev.sn,
                                                 plan=s["plan"], device_cal=dev.cal_text)
            except ValueError as e:
                raise vna.VNAError(str(e)) from None
            self.cal_store.add(cs)
            self._end_cal(dev, s)
            st = self.status()
            skipped = total - len(freqs)
            if skipped:
                st["cal_note"] = (f"{skipped} of {total} frequencies had no data from the VNA and were "
                                  f"left out. Sweeps that fall in those gaps won't use this calibration.")
            return st

    def cal_cancel(self) -> dict:
        with self.lock:
            if self.dev and self.cal_session:
                self._end_cal(self.dev, self.cal_session)
            self.cal_session = None
            return self.status()

    def _end_cal(self, dev, s):
        if dev.sim and s.get("prev_dut"):
            dev.set_dut(s["prev_dut"])
        self.cal_session = None

    def cal_delete(self, q: dict) -> dict:
        with self.lock:
            self.cal_store.delete(q["id"])
            return self.status()

    def cal_export(self) -> dict:
        with self.lock:
            return {"app": APP_NAME, "kind": "calibrations", "exported": time.time(),
                    "calibrations": [s.to_dict() for s in self.cal_store.sets]}

    def cal_import(self, q: dict) -> dict:
        """Add calibrations from an export (or a calibrations.json); ids already here are skipped."""
        with self.lock:
            items = q.get("calibrations")
            if not isinstance(items, list):
                raise vna.VNAError("That file has no calibrations in it.")
            have = {s.id for s in self.cal_store.sets}
            added, bad = [], 0
            for d in items:
                try:
                    cs = rf.CalSet(d)
                    if not cs.freqs or not (len(cs.freqs) == len(cs.e00) == len(cs.e11) == len(cs.et)):
                        raise ValueError("ragged calibration")
                except (KeyError, TypeError, ValueError, AttributeError):
                    bad += 1
                    continue
                if cs.id in have:
                    continue
                have.add(cs.id)
                added.append(cs)
            if added:
                self.cal_store.sets.extend(added)
                self.cal_store.save()
            st = self.status()
            sn = self.dev.sn if self.dev else None
            st["imported"] = {"added": len(added),
                              "for_this_vna": None if sn is None else sum(1 for c in added if c.sn == sn),
                              "skipped": len(items) - len(added) - bad, "bad": bad}
            return st

    def sim_dut(self, q: dict) -> dict:
        with self.lock:
            dev = self._require()
            if not dev.sim:
                raise vna.VNAError("Not in simulator mode")
            dev.set_dut(q["dut"])
            return self.status()


# ------------------------------------------------------------------- HTTP layer

class Handler(BaseHTTPRequestHandler):
    server_version = "F2Analyzer/" + APP_VERSION
    analyzer: Analyzer = None  # set in main()
    allowed_hosts: set = set()

    def log_message(self, fmt, *args):  # keep the console quiet
        pass

    def _send(self, code, body: bytes, ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj, separators=(",", ":")).encode())

    def _host_ok(self):
        return self.headers.get("Host", "") in self.allowed_hosts

    def do_GET(self):
        if not self._host_ok():
            return self._json(403, {"error": "forbidden host"})
        path = urlparse(self.path).path
        if path == "/api/status":
            return self._json(200, self.analyzer.status())
        if path == "/api/ports":
            return self._json(200, {"ports": vna.list_ports()})
        if path.startswith("/api/"):
            return self._json(404, {"error": "not found"})
        self._static(path)

    def do_POST(self):
        if not self._host_ok():
            return self._json(403, {"error": "forbidden host"})
        if not self.headers.get("Content-Type", "").startswith("application/json"):
            return self._json(415, {"error": "JSON only"})
        try:
            n = int(self.headers.get("Content-Length", 0))
            q = json.loads(self.rfile.read(n) or b"{}")
        except (ValueError, json.JSONDecodeError):
            return self._json(400, {"error": "bad JSON"})
        a = self.analyzer
        routes = {
            "/api/connect": lambda: a.connect(q.get("port") or None, bool(q.get("sim"))),
            "/api/disconnect": a.disconnect,
            "/api/antenna": lambda: a.antenna(q),
            "/api/tune": lambda: a.tune(q),
            "/api/band": lambda: a.band_scan(q),
            "/api/resonances": lambda: a.resonances(q),
            "/api/cable": lambda: a.cable(q),
            "/api/cal/start": lambda: a.cal_start(q),
            "/api/cal/measure": lambda: a.cal_measure(q),
            "/api/cal/finish": lambda: a.cal_finish(q),
            "/api/cal/cancel": a.cal_cancel,
            "/api/cal/delete": lambda: a.cal_delete(q),
            "/api/cal/export": a.cal_export,
            "/api/cal/import": lambda: a.cal_import(q),
            "/api/sim/dut": lambda: a.sim_dut(q),
        }
        fn = routes.get(urlparse(self.path).path)
        if not fn:
            return self._json(404, {"error": "not found"})
        try:
            self._json(200, fn())
        except vna.VNAError as e:
            self._json(409, {"error": str(e)})
        except (KeyError, ValueError, TypeError) as e:
            self._json(400, {"error": f"bad request: {e}"})
        except Exception as e:  # pragma: no cover - surfaced in the UI
            self._json(500, {"error": f"{type(e).__name__}: {e}"})

    def _static(self, path):
        if path in ("", "/"):
            path = "/index.html"
        target = (WEB_DIR / path.lstrip("/")).resolve()
        if WEB_DIR not in target.parents or not target.is_file():
            return self._json(404, {"error": "not found"})
        ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        self._send(200, target.read_bytes(), ctype)


def _already_running(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/status", timeout=1) as r:
            return json.load(r).get("app") == APP_NAME
    except Exception:
        return False


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--port", help="VNA serial port, e.g. COM30 (default: auto-detect)")
    ap.add_argument("--sim", action="store_true", help="use the built-in simulator")
    ap.add_argument("--http-port", type=int, default=DEFAULT_HTTP_PORT)
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--no-connect", action="store_true", help="don't connect at start-up")
    args = ap.parse_args(argv)

    url = f"http://127.0.0.1:{args.http_port}/"
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.http_port), Handler)
    except OSError:
        if _already_running(args.http_port):
            print(f"{APP_NAME} is already running: {url}")
            if not args.no_browser:
                webbrowser.open(url)
            return 0
        print(f"Port {args.http_port} is in use. Try --http-port 8818")
        return 1

    analyzer = Analyzer(DATA_DIR)
    Handler.analyzer = analyzer
    Handler.allowed_hosts = {f"127.0.0.1:{args.http_port}", f"localhost:{args.http_port}"}
    if not args.no_connect:
        st = analyzer.connect(args.port, args.sim)
        if st["connected"]:
            d = st["device"]
            print(f"Connected: {d['model']} fw {d['version']} on {d['port']}")
        else:
            print(f"Not connected yet: {st['error']}")
    print(f"{APP_NAME} running at {url}  (Ctrl+C to quit)")
    if not args.no_browser:
        threading.Timer(0.6, webbrowser.open, args=(url,)).start()
    try:
        server.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        pass
    finally:
        analyzer.disconnect()
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
