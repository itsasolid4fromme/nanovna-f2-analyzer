"""NanoVNA-F V2 USB serial driver, plus a simulator for testing without hardware.

The F V2 speaks the NanoVNA text shell over USB CDC (prompt "ch> ").
Commands used: version, info, SN, sweep, scan, cal [on|off].
"""
from __future__ import annotations

import cmath
import math
import random
import re
import time

import rf

try:
    import serial
    import serial.tools.list_ports
except ImportError:  # pragma: no cover - reported to the user at connect time
    serial = None

PROMPT = b"ch> "
VID, PID = 0x0483, 0x5740
MIN_POINTS, MAX_POINTS = 11, 201
F_MIN, F_MAX = 50_000, 3_000_000_000


class VNAError(Exception):
    pass


class PortBusy(VNAError):
    pass


def list_ports() -> list[dict]:
    if serial is None:
        return []
    out = []
    for p in serial.tools.list_ports.comports():
        out.append({"device": p.device, "description": p.description,
                    "likely": (p.vid, p.pid) == (VID, PID)})
    out.sort(key=lambda p: (not p["likely"], p["device"]))
    return out


def candidate_ports() -> list[str]:
    return [p["device"] for p in list_ports() if p["likely"]]


def parse_cal_applied(text: str) -> bool | None:
    """Best guess at whether the VNA's own calibration is switched on, from `cal` output."""
    t = text.strip().lower()
    if not t:
        return None
    if "cal'ed" in t or "caled" in t:   # F V2 prints e.g. "load open short cal'ed"
        return True
    if re.search(r"\b(off|disabled?|none|not)\b", t):
        return False
    if re.search(r"\b(on|enabled?|applied)\b", t):
        return True
    if re.search(r"\bc\d\b|\bc\*|\bosl", t) or re.search(r"\b[osltd]\b", t):
        return True
    return None


class SerialVNA:
    sim = False

    def __init__(self, port: str):
        if serial is None:
            raise VNAError("pyserial is not installed. Run: python -m pip install pyserial")
        self.port = port
        s = serial.Serial()
        s.port = port
        s.baudrate = 115200
        s.timeout = 0.05
        s.write_timeout = 2
        s.dtr = True
        s.rts = True
        try:
            s.open()
        except serial.SerialException as e:
            msg = str(e)
            if "Access is denied" in msg or "PermissionError" in msg or "busy" in msg.lower():
                raise PortBusy(f"{port} is in use by another program. Close NanoVNA-App or "
                               f"NanoVNA-Saver and connect again.") from None
            raise VNAError(f"Could not open {port}: {msg}") from None
        self.ser = s
        try:
            self._sync()
            self.version = self._first("version")
            self.info = {}
            for line in self.command("info"):
                if ":" in line:
                    k, v = line.split(":", 1)
                    self.info[k.strip()] = v.strip()
            self.model = self.info.get("Model", "unknown")
            try:
                self.sn = self._first("SN")
            except VNAError:
                self.sn = ""
            self.orig_sweep = self._read_sweep()
            self.cal_text = " ".join(self.command("cal"))
            self.orig_cal_on = parse_cal_applied(self.cal_text)
        except Exception:
            self.ser.close()
            raise
        self.raw = False      # True while the VNA's own calibration is switched off by us
        self.dirty = False    # True when sweep range / cal state differ from the user's

    # -- low level -------------------------------------------------------
    def _sync(self):
        for _ in range(3):
            self.ser.reset_input_buffer()
            self.ser.write(b"\r")
            buf = bytearray()
            deadline = time.monotonic() + 1.0
            while time.monotonic() < deadline:
                buf += self.ser.read(256)
                if buf.endswith(PROMPT):
                    return
        raise VNAError(f"No answer from a NanoVNA on {self.port}. Is it switched on?")

    def command(self, cmd: str, timeout: float = 5.0) -> list[str]:
        try:
            self.ser.reset_input_buffer()
            self.ser.write((cmd + "\r").encode("ascii"))
            buf = bytearray()
            deadline = time.monotonic() + timeout
            while True:
                chunk = self.ser.read(max(1, self.ser.in_waiting))
                if chunk:
                    buf += chunk
                    if buf.endswith(PROMPT):
                        break
                elif time.monotonic() > deadline:
                    raise VNAError(f"The VNA did not finish '{cmd}' in {timeout:.0f} s")
        except serial.SerialException as e:
            raise VNAError(f"Lost the USB connection to the VNA ({e})") from None
        text = buf[: -len(PROMPT)].decode("ascii", "replace").replace("\r", "")
        lines = [ln.strip() for ln in text.split("\n")]
        if lines and lines[0] == cmd.strip():
            lines = lines[1:]
        return [ln for ln in lines if ln]

    def _first(self, cmd: str) -> str:
        lines = self.command(cmd)
        if not lines:
            raise VNAError(f"Empty reply to '{cmd}'")
        return lines[0]

    def _read_sweep(self):
        """The VNA's own sweep setting. `sweep` prints "start stop points" in start/stop mode
        and "center -span points" in center/span mode (a negative second number)."""
        try:
            a, b, n = (int(float(p)) for p in self._first("sweep").split()[:3])
        except (VNAError, ValueError):
            return None
        if b > 0:
            return {"mode": "startstop", "start": a, "stop": b, "points": n}
        return {"mode": "centerspan", "center": a, "span": -b, "points": n}

    @property
    def orig_range(self):
        sw = self.orig_sweep
        if not sw:
            return None
        if sw["mode"] == "startstop":
            return sw["start"], sw["stop"]
        return sw["center"] - sw["span"] / 2, sw["center"] + sw["span"] / 2

    # -- measurement -------------------------------------------------------
    def scan(self, start: float, stop: float, points: int):
        if not MIN_POINTS <= points <= MAX_POINTS:
            raise VNAError(f"points must be {MIN_POINTS}-{MAX_POINTS}")
        cmd = f"scan {int(round(start))} {int(round(stop))} {points} 3"
        lines = self.command(cmd, timeout=10 + points * 0.15)
        freqs, gam = [], []
        for ln in lines:
            parts = ln.split()
            if len(parts) < 3:
                continue
            try:
                f, re_, im = float(parts[0]), float(parts[1]), float(parts[2])
            except ValueError:
                continue
            freqs.append(f)
            gam.append(complex(re_, im))
        if len(freqs) != points:
            head = " | ".join(lines[:2])
            raise VNAError(f"Expected {points} points from scan, got {len(freqs)} ({head})")
        self.dirty = True
        return freqs, gam

    def set_raw(self, raw: bool):
        """raw=True: switch the VNA's own calibration off so app calibration applies to raw data."""
        if raw == self.raw:
            return
        if raw:
            if self.orig_cal_on is not False:
                self.command("cal off")
        else:
            if self.orig_cal_on is not False:
                self.command("cal on")
        self.raw = raw
        self.dirty = True

    def restore(self):
        """Put the VNA back the way the user had it (its own cal and sweep range)."""
        try:
            self.set_raw(False)
            sw = self.orig_sweep
            if sw and sw["mode"] == "startstop":
                self.command(f"sweep {sw['start']} {sw['stop']} {sw['points']}")
            elif sw:
                self.command(f"sweep center {sw['center']}")
                self.command(f"sweep span {sw['span']}")
                self.command(f"sweep points {sw['points']}")
        finally:
            self.dirty = False

    def close(self):
        try:
            if self.dirty:
                self.restore()
        except VNAError:
            pass
        finally:
            try:
                self.ser.close()
            except Exception:
                pass

    def describe(self) -> dict:
        return {"port": self.port, "model": self.model, "version": self.version, "sn": self.sn,
                "build": self.info.get("Build time", ""), "device_cal": self.cal_text,
                "device_cal_on": self.orig_cal_on, "device_sweep": self.orig_range, "sim": False}


# ---------------------------------------------------------------- simulator

SIM_DUTS = {
    "dipole": {"label": "20 m dipole (dip at 13.95 MHz)", "f0": 13.95e6, "r0": 62.0, "q": 11.0},
    "dipole_good": {"label": "20 m dipole, trimmed (14.17 MHz)", "f0": 14.17e6, "r0": 55.0, "q": 11.0},
    "vertical": {"label": "2 m vertical, short (149.5 MHz)", "f0": 149.5e6, "r0": 36.0, "q": 7.0},
    "lora": {"label": "915 MHz LoRa whip (925 MHz)", "f0": 925e6, "r0": 47.0, "q": 9.0},
    "efhw": {"label": "End-fed half-wave 40-10 m", "f0": 7.12e6, "r0": 58.0, "q": 14.0,
             "harmonics": 4},
    "cable": {"label": "12.3 m RG-58, far end open", "length": 12.3, "vf": 0.66, "end": 1.0,
              "fault_m": 7.0},
    "cable_short": {"label": "25 m RG-8X, far end shorted", "length": 25.0, "vf": 0.78,
                    "end": -1.0},
    "open": {"label": "OPEN standard"},
    "short": {"label": "SHORT standard"},
    "load": {"label": "LOAD standard (50 Ω)"},
}


def _rlc_gamma(f, f0, r0, q):
    r = r0 * (f / f0) ** 2 if f < f0 else r0 * (f / f0) ** 1.3
    x = q * r0 * (f / f0 - f0 / f)
    z = complex(r, x)
    return (z - rf.Z0) / (z + rf.Z0)


def _coax_db_per_m(f):
    fm = f / 1e6
    return 0.01387 * math.sqrt(fm) + 0.000213 * fm   # ~RG-58


class SimVNA:
    sim = True

    def __init__(self, seed: int = 7):
        self.port = "SIM"
        self.model = "NanoVNA-F_V2 (simulated)"
        self.version = "sim"
        self.sn = "SIM"
        self.info = {}
        self.cal_text = "simulated device calibration"
        self.orig_cal_on = True
        self.orig_sweep = None
        self.orig_range = None
        self.raw = False
        self.dirty = False
        self.dut = "dipole"
        self.rng = random.Random(seed)
        self.nodata_above = None   # mimic a unit that returns 0 (no measurement) above this Hz

    def set_dut(self, name: str):
        if name not in SIM_DUTS:
            raise VNAError(f"unknown simulated device {name!r}")
        self.dut = name

    def true_gamma(self, f: float) -> complex:
        d = SIM_DUTS[self.dut]
        if self.dut == "open":
            return complex(1, 0)
        if self.dut == "short":
            return complex(-1, 0)
        if self.dut == "load":
            return complex(0.002, 0.001)
        if "harmonics" in d:
            best = None
            for k in range(1, d["harmonics"] + 1):
                f0 = d["f0"] * k * (1 + 0.012 * (k - 1))
                g = _rlc_gamma(f, f0, d["r0"] * (1 + 0.1 * (k - 1)), d["q"] * k ** 0.5)
                if best is None or abs(g) < abs(best):
                    best = g
            return best
        if "length" in d:
            beta_t = 2 * math.pi * f / (d["vf"] * rf.C0)
            att = 10 ** (-2 * _coax_db_per_m(f) * d["length"] / 20)
            g = d["end"] * att * cmath.exp(-2j * beta_t * d["length"])
            if "fault_m" in d:
                g += 0.06 * cmath.exp(-2j * beta_t * d["fault_m"])
            return g
        return _rlc_gamma(f, d["f0"], d["r0"], d["q"])

    @staticmethod
    def _errors(f):
        e00 = 0.035 * cmath.exp(-2j * math.pi * f * 0.4e-9) + 0.01
        e11 = 0.07 * cmath.exp(-2j * math.pi * f * 0.7e-9)
        et = 0.9 * (1 - 0.06 * f / 3e9) * cmath.exp(-2j * math.pi * f * 1.3e-9)
        return e00, e11, et

    def scan(self, start, stop, points):
        if not MIN_POINTS <= points <= MAX_POINTS:
            raise VNAError(f"points must be {MIN_POINTS}-{MAX_POINTS}")
        time.sleep(0.003 * points)
        freqs = [float(round(f)) for f in rf.linspace(start, stop, points)]
        out = []
        for f in freqs:
            g = self.true_gamma(f)
            if self.raw:
                e00, e11, et = self._errors(f)
                g = e00 + et * g / (1 - e11 * g)
            g += complex(self.rng.gauss(0, 0.0012), self.rng.gauss(0, 0.0012))
            if self.nodata_above and f > self.nodata_above:
                g = 0j
            out.append(g)
        self.dirty = True
        return freqs, out

    def set_raw(self, raw: bool):
        self.raw = raw

    def restore(self):
        self.raw = False
        self.dirty = False

    def close(self):
        self.restore()

    def describe(self) -> dict:
        return {"port": "SIM", "model": self.model, "version": "sim", "sn": "SIM", "build": "",
                "device_cal": self.cal_text, "device_cal_on": True, "sim": True,
                "dut": self.dut,
                "duts": [{"id": k, "label": v["label"]} for k, v in SIM_DUTS.items()]}
