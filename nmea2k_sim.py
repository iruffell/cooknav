#!/usr/bin/env python3
"""
Cook Navigator: NMEA 2000 boat simulator with web UI.

Simulates a boat following a user-defined route (start, waypoints, end) and emits
real NMEA 2000 PGNs as 29-bit CAN frames (with fast-packet fragmentation) to a
SocketCAN interface, plus an NMEA 0183 translation over TCP.

Environment: wind, current and tide height can come live from Open-Meteo
(no API key) or be set manually.  AIS targets can be simulated, and/or streamed
live from aisstream.io (free API key required) and are emitted as N2K PGNs
129038/129039 (position) and 129809/129810 (static).

Web UI (map editor, live data, AIS):  http://<host>:8080/

PGNs: 60928 127245 127250 127257 127258 127488 128259 128267 129025 129026
      129029 129038 129039 129809 129810 130306 130310 130577

Pure standard library. Python 3.7+.
"""
import argparse
import base64
import datetime
import json
import math
import os
import random
import re
import socket
import ssl
import struct
import threading
import time
import urllib.parse
import urllib.request
import polar as polarlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

KN = 0.514444          # m/s per knot
CAN_EFF_FLAG = 0x80000000
HERE = os.path.dirname(os.path.abspath(__file__))
LOCK = threading.RLock()          # guards boat, config and sim AIS targets


# --------------------------------------------------------------------------- helpers
def wrap360(a): return a % 360.0
def wrap180(a): return (a + 180.0) % 360.0 - 180.0
def clamp(v, lo, hi): return lo if v < lo else hi if v > hi else v
def rad(deg): return math.radians(deg)


def u8(v):  return struct.pack("<B", int(clamp(v, 0, 0xFE)))
def u16(v): return struct.pack("<H", int(clamp(round(v), 0, 0xFFFE)))
def s16(v): return struct.pack("<h", int(clamp(round(v), -0x7FFE, 0x7FFE)))
def u32(v): return struct.pack("<I", int(clamp(round(v), 0, 0xFFFFFFFE)))
def s32(v): return struct.pack("<i", int(clamp(round(v), -0x7FFFFFFE, 0x7FFFFFFE)))
def s64(v): return struct.pack("<q", int(round(v)))
NA8, NA16 = b"\xff", b"\xff\xff"


def pack_bits(fields):
    """fields: list of (value, nbits), LSB-first packing as used by N2K."""
    n = pos = 0
    for v, b in fields:
        n |= (int(round(v)) & ((1 << b) - 1)) << pos
        pos += b
    return n.to_bytes((pos + 7) // 8, "little")


def ascii_field(s, nbytes):
    b = s.encode("ascii", "replace")[:nbytes]
    return b.ljust(nbytes, b"@")


def nm_to_deg_lat(nm): return nm / 60.0


def offset_pos(lat, lon, bearing_deg, dist_nm):
    n = dist_nm * math.cos(rad(bearing_deg))
    e = dist_nm * math.sin(rad(bearing_deg))
    return lat + n / 60.0, lon + e / (60.0 * math.cos(rad(lat)))


def bearing_dist(lat1, lon1, lat2, lon2):
    """Flat-earth bearing (deg) and distance (nm); fine at these ranges."""
    dn = (lat2 - lat1) * 60.0
    de = (lon2 - lon1) * 60.0 * math.cos(rad((lat1 + lat2) / 2))
    return wrap360(math.degrees(math.atan2(de, dn))), math.hypot(dn, de)


# --------------------------------------------------------------------------- configuration
DEFAULT_CONFIG = {
    "route": {
        "start": [50.800, -1.300],
        "waypoints": [[50.800, -1.250], [50.785, -1.250], [50.785, -1.300]],
        "end": [50.800, -1.300],
        "mode": "loop",                 # loop | reverse | stop
        "legs": [],                     # per point: "sail" (polar, tacks) or "engine" (fixed speed, straight); [0] = closing leg of a loop
    },
    "engine_kn": 6.0,                   # speed on engine legs (route.legs[i] = "sail" | "engine": how the boat reaches point i)
    "weather": {"source": "live", "twd": 225.0, "tws": 12.0, "cur_kn": 0.4, "cur_dir": 100.0},
    "ais": {"sim_count": 8, "real_enabled": False, "api_key": "", "radius_nm": 20.0},
    "polar": {"source": "core", "slug": ""},     # core = follow the Cook Navigator core app; boat = own boatpolars.com polar
}


def deep_merge(base, over):
    out = json.loads(json.dumps(base))
    for k, v in (over or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def _pt(p):
    if p is None:
        return None
    if (not isinstance(p, (list, tuple)) or len(p) != 2 or
            not all(isinstance(x, (int, float)) and math.isfinite(x) for x in p)):
        raise ValueError("bad position %r" % (p,))
    if not (-90 <= p[0] <= 90 and -180 <= p[1] <= 180):
        raise ValueError("position out of range %r" % (p,))
    return [float(p[0]), float(p[1])]


def _num(v, lo, hi, name, allow_none=False):
    if v is None and allow_none:
        return None
    if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v) or not lo <= v <= hi:
        raise ValueError("%s must be a number in %s..%s" % (name, lo, hi))
    return float(v)


def migrate_config(c):
    """Older configs: a fixed speed_kn meant motoring."""
    if c.get("speed_kn") is not None and "propulsion" not in c:
        c["propulsion"], c["engine_kn"] = "engine", c["speed_kn"]
    if c.get("propulsion") in ("sail", "engine") and not c.get("route", {}).get("legs"):    # whole-trip setting -> every leg
        c.setdefault("route", {})["legs"] = [c["propulsion"]] * 202
    c.pop("propulsion", None)
    return c


def validate_config(c):
    r = c["route"]
    r["start"] = _pt(r.get("start"))
    if r["start"] is None:
        raise ValueError("start position is required")
    r["end"] = _pt(r.get("end"))
    wps = r.get("waypoints") or []
    if len(wps) > 100:
        raise ValueError("at most 100 waypoints")
    r["waypoints"] = [_pt(p) for p in wps]
    if r.get("mode") not in ("loop", "reverse", "stop"):
        raise ValueError("mode must be loop, reverse or stop")
    c.pop("speed_kn", None)
    n = 1 + len(r["waypoints"]) + (1 if r["end"] else 0)
    legs = [x if x in ("sail", "engine") else "sail" for x in (r.get("legs") or [])][:n]
    r["legs"] = legs + ["sail"] * (n - len(legs))
    c["engine_kn"] = _num(c.get("engine_kn", 6.0), 0, 40, "engine_kn")
    w = c["weather"]
    if w.get("source") not in ("live", "manual"):
        raise ValueError("weather.source must be live or manual")
    w["twd"] = _num(w.get("twd"), 0, 360, "twd")
    w["tws"] = _num(w.get("tws"), 0, 80, "tws")
    w["cur_kn"] = _num(w.get("cur_kn"), 0, 10, "cur_kn")
    w["cur_dir"] = _num(w.get("cur_dir"), 0, 360, "cur_dir")
    a = c["ais"]
    a["sim_count"] = int(_num(a.get("sim_count"), 0, 40, "sim_count"))
    a["real_enabled"] = bool(a.get("real_enabled"))
    a["radius_nm"] = _num(a.get("radius_nm"), 1, 100, "radius_nm")
    if not isinstance(a.get("api_key", ""), str) or len(a.get("api_key", "")) > 200:
        raise ValueError("bad api_key")
    pl = c["polar"]
    if pl.get("source") not in ("core", "boat"):
        raise ValueError("polar.source must be core or boat")
    if not isinstance(pl.get("slug", ""), str) or not re.fullmatch(r"[a-z0-9-]{0,80}", pl.get("slug", "")):
        raise ValueError("bad polar slug")
    if pl["source"] == "boat" and not pl["slug"]:
        raise ValueError("choose a boat for the polar")
    return c


class ConfigStore:
    def __init__(self, path):
        self.path = path
        self.cfg = json.loads(json.dumps(DEFAULT_CONFIG))
        if os.path.exists(path):
            try:
                self.cfg = validate_config(deep_merge(DEFAULT_CONFIG, migrate_config(json.load(open(path)))))
            except (ValueError, OSError, json.JSONDecodeError) as e:
                print("[config] ignoring %s: %s" % (path, e), flush=True)

    def save(self):
        tmp = self.path + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)   # holds the AIS API key
        with os.fdopen(fd, "w") as f:
            json.dump(self.cfg, f, indent=2)
        os.replace(tmp, self.path)

    def public(self):
        c = json.loads(json.dumps(self.cfg))
        c["ais"]["api_key_set"] = bool(c["ais"].pop("api_key", ""))
        return c


# --------------------------------------------------------------------------- live environment
class Env:
    """Wind / current / tide: manual values or live from Open-Meteo (no key needed)."""

    def __init__(self, store):
        self.store = store
        self.live = None            # dict of latest live readings
        self.error = None
        self.fetch_pos = None
        self.refresh_flag = threading.Event()
        self.pos_getter = lambda: None
        self.refresh_flag.set()                    # fetch as soon as a position is known
        threading.Thread(target=self._loop, daemon=True).start()

    def _get(self, url):
        req = urllib.request.Request(url, headers={"User-Agent": "nmea2k-sim"})
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.load(r)

    def fetch(self, lat, lon):
        q = "latitude=%.4f&longitude=%.4f" % (lat, lon)
        wx = self._get("https://api.open-meteo.com/v1/forecast?%s&current=wind_speed_10m,"
                       "wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn" % q)["current"]
        live = {"twd": wx["wind_direction_10m"], "tws": wx["wind_speed_10m"],
                "gust": wx.get("wind_gusts_10m"), "wind_time": wx["time"],
                "cur_kn": None, "cur_to": None, "tide_m": None, "wave_m": None, "tide_series": []}
        try:   # marine data is unavailable for some inland/coastal cells; wind is still useful
            mr = self._get("https://marine-api.open-meteo.com/v1/marine?%s&current=sea_level_height_msl,"
                           "ocean_current_velocity,ocean_current_direction,wave_height"
                           "&hourly=sea_level_height_msl&past_days=1&forecast_days=2&timezone=UTC" % q)
            c = mr.get("current", {})
            if c.get("ocean_current_velocity") is not None:
                live["cur_kn"] = c["ocean_current_velocity"] / 1.852     # km/h -> kn
                live["cur_to"] = c.get("ocean_current_direction")        # direction it flows towards
            live["tide_m"] = c.get("sea_level_height_msl")
            live["wave_m"] = c.get("wave_height")
            h = mr.get("hourly", {})
            live["tide_series"] = [[t, v] for t, v in zip(h.get("time", []), h.get("sea_level_height_msl", []))
                                   if v is not None]
            live["marine_time"] = c.get("time")
        except Exception as e:
            live["marine_error"] = str(e)
        live["fetched"] = time.time()
        live["lat"], live["lon"] = lat, lon
        return live

    def _loop(self):
        last = 0.0
        while True:
            self.refresh_flag.wait(30 if self.pos_getter() else 1)
            forced = self.refresh_flag.is_set()
            self.refresh_flag.clear()
            pos = self.pos_getter()
            if pos is None:
                continue
            with LOCK:
                if self.store.cfg["weather"]["source"] != "live":
                    continue
            moved = (self.fetch_pos is not None and
                     bearing_dist(*self.fetch_pos, *pos)[1] > 10.0)
            if forced or moved or time.time() - last > 900 or self.live is None:
                try:
                    live = self.fetch(*pos)
                    with LOCK:
                        self.live, self.error, self.fetch_pos = live, None, pos
                    print("[weather] live wind %s° %.1fkn, tide %s m" % (live["twd"], live["tws"], live["tide_m"]),
                          flush=True)
                except Exception as e:
                    with LOCK:
                        self.error = str(e)
                    print("[weather] fetch failed: %s" % e, flush=True)
                last = time.time()

    def targets(self):
        """-> (twd, tws, gust_ratio, cur_kn, cur_to, tide_m) currently in effect."""
        w = self.store.cfg["weather"]
        if w["source"] == "live" and self.live:
            lv = self.live
            gr = 0.15
            if lv.get("gust") and lv["tws"] > 1:
                gr = clamp((lv["gust"] / lv["tws"] - 1.0) / 2.0, 0.05, 0.4)
            cur_kn = lv["cur_kn"] if lv["cur_kn"] is not None else w["cur_kn"]
            cur_to = lv["cur_to"] if lv["cur_to"] is not None else w["cur_dir"]
            return lv["twd"], lv["tws"], gr, cur_kn, cur_to, lv["tide_m"] or 0.0
        return w["twd"], w["tws"], 0.15, w["cur_kn"], w["cur_dir"], 0.0


# --------------------------------------------------------------------------- boat model
class PolarSource:
    """Where the boat's polar comes from.  Default: the Cook Navigator core app's REST API (/api/polar), so the
    simulator sails the polar chosen in the chart app's settings.  Or an own boat picked from boatpolars.com.  If the
    core cannot be reached it falls back to the shared polars/active.json, then the bundled polar."""

    def __init__(self, store, core_url):
        self.store, self.core_url = store, core_url.rstrip("/")
        self.pol, self.origin, self.core_ok, self.error = None, "", False, ""
        self._key = None
        self.wake = threading.Event()
        self.sync()
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        while True:
            self.wake.wait(5.0)
            self.wake.clear()
            try:
                self.sync()
            except Exception as e:                      # never let the poller die
                self.error = str(e)

    def _core_json(self, path):
        req = urllib.request.Request(self.core_url + path, headers={"User-Agent": polarlib.UA})
        with urllib.request.urlopen(req, timeout=4) as r:
            return r.read(2_000_000).decode("utf-8", "replace")

    def core_post(self, path, body):
        req = urllib.request.Request(self.core_url + path, data=json.dumps(body).encode(), method="POST",
                                     headers={"User-Agent": polarlib.UA, "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=6) as r:
            return r.read(200_000).decode("utf-8", "replace")

    def sync(self):
        cfg = self.store.cfg["polar"]
        if cfg["source"] == "boat":
            if self._key != ("boat", cfg["slug"]):
                try:
                    path = os.path.join(polarlib.POLAR_DIR, cfg["slug"] + ".csv")
                    pol = polarlib.load_file(path, slug=cfg["slug"]) if os.path.exists(path[:-4] + ".json") else None
                    if pol is None:
                        pol = polarlib.fetch_boat(cfg["slug"])
                        polarlib.save_polar(pol)
                    else:
                        try:
                            pol.name = json.load(open(path[:-4] + ".json")).get("name", cfg["slug"])
                        except (OSError, ValueError):
                            pol.name = cfg["slug"]
                    self.pol, self.origin, self.error, self._key = pol, "boatpolars.com", "", ("boat", cfg["slug"])
                except (OSError, ValueError) as e:
                    self.error = "could not load %s: %s" % (cfg["slug"], e)
            return
        try:
            j = json.loads(self._core_json("/api/polar"))
            key = ("core", j.get("slug"), j.get("name"), tuple(j.get("twss", [])), tuple(j.get("twas", [])))
            if key != self._key:
                pol = polarlib.parse_csv(self._core_json("/api/polar/csv"), j.get("name", ""), j.get("slug", ""), j.get("meta"))
                self.pol, self._key = pol, key
            self.core_ok, self.origin, self.error = True, "Cook Navigator core", ""
        except (OSError, ValueError) as e:
            self.core_ok, self.error = False, "core unreachable (%s)" % e
            if self._key is None or self._key[0] != "fallback":
                pol, _ = polarlib.load_active()
                if pol is not None:
                    self.pol, self.origin, self._key = pol, "local file (core unreachable)", ("fallback",)

    def set(self, source, slug=""):
        c = json.loads(json.dumps(self.store.cfg))
        c["polar"] = {"source": source, "slug": slug}
        validate_config(c)
        self.store.cfg = c
        self.store.save()
        self._key = None
        self.sync()
        if self.error and source == "boat":
            err = self.error
            c["polar"] = {"source": "core", "slug": ""}
            self.store.cfg = c
            self.store.save()
            self._key = None
            self.sync()
            raise ValueError(err)

    def status(self):
        p = self.pol
        return {"source": self.store.cfg["polar"]["source"], "slug": self.store.cfg["polar"]["slug"],
                "name": p.name if p else "", "origin": self.origin, "core_ok": self.core_ok,
                "core_url": self.core_url, "error": self.error, "twss": p.twss if p else [], "twas": p.twas if p else []}


class Boat:
    def __init__(self, store, env, polars):
        self.store, self.env, self.polars = store, env, polars
        self.t = 0.0
        self.var = -1.5                # magnetic variation, degrees (-ve = West)
        self.rudder = 0.0
        self.stw = 0.0
        t = env.targets()
        self.twd_mean, self.tws_mean = t[0], t[1]
        self.cur_kn, self.cur_to = t[3], t[4]
        self.tide_m = t[5]
        self.gust_ratio = t[2]
        self.tack_s, self.last_tack, self.mode_sail = 1, -999.0, "direct"
        self.land = None               # Land (coastline mask), set by main(); lets beating / running tack away from the shore
        # engine: runs only on engine legs; warms up and cools down slowly, burns fuel from a 200 L tank
        self.rpm, self.eng_temp, self.eng_oil_kpa, self.eng_volts = 0.0, 16.0, 0.0, 12.5
        self.fuel_lph, self.fuel_pct, self.eng_hours = 0.0, 82.0, 1247.3
        self.apply_route(reset=True)

    # ---- route handling
    def apply_route(self, reset):
        r = self.store.cfg["route"]
        pts = [r["start"]] + r["waypoints"] + ([r["end"]] if r["end"] else [])
        self.pts, self.mode = pts, r["mode"]
        if reset or not hasattr(self, "lat"):
            self.lat, self.lon = pts[0]
            self.idx, self.dir, self.arrived = 1, 1, len(pts) < 2
            self.leg_from = (self.lat, self.lon)
            self.heading = bearing_dist(*pts[0], *pts[1])[0] if len(pts) > 1 else 0.0
            self.stw = 0.0 if self.arrived else 3.0
            self.rudder = 0.0
        else:
            self.idx = min(self.idx, len(pts) - 1)
            if len(pts) < 2:
                self.arrived = True
            elif self.mode != "stop":
                self.arrived = False
        self.sog = self.cog = None
        self.update_derived(0.0)

    def leg_mode(self):
        """'sail' or 'engine' for the leg being sailed (a reverse run uses each leg's setting both ways)."""
        legs = self.store.cfg["route"].get("legs") or []
        k = self.idx + 1 if (self.mode == "reverse" and self.dir < 0) else self.idx
        return legs[k] if 0 <= k < len(legs) else "sail"

    def _advance(self):
        self.leg_from = (self.lat, self.lon)
        self.mode_sail = "direct"
        n = len(self.pts)
        if self.mode == "loop":
            self.idx = (self.idx + 1) % n
        elif self.mode == "reverse":
            self.idx += self.dir
            if self.idx >= n:
                self.dir, self.idx = -1, n - 2
            elif self.idx < 0:
                self.dir, self.idx = 1, 1
        else:
            if self.idx >= n - 1:
                self.arrived = True
            else:
                self.idx += 1

    # ---- environment (smoothly follows targets so live updates don't jump)
    def wind_true(self):
        t = self.t
        a = self.gust_ratio
        gust = 1.0 + 0.5 * a * (0.7 * math.sin(t / 19.0) + 0.3 * math.sin(t / 5.3 + 1.0))   # slow, gentle gusts
        tws = max(0.0, self.tws_mean * gust)
        twd = self.twd_mean + 6.0 * math.sin(t / 53.0) + 1.0 * math.sin(t / 17.0)
        return wrap360(twd), tws

    # ---- sailing: polar speed and tacking / gybing
    def _xte(self, bearing_leg, tlat, tlon):
        """Signed cross-track distance (nm) of the boat from the leg line; + = right of the line."""
        b0, d0 = bearing_dist(*self.leg_from, self.lat, self.lon)
        return d0 * math.sin(rad(b0 - bearing_leg))

    def _water_ahead(self, hdg, reach, clearance=0.04):
        """Distance (nm, up to reach) that can be sailed on this heading before the land mask says land / too close."""
        m = self.land.mask if self.land else None
        if m is None or not m.covers(self.lat, self.lon, 0.5):
            return reach
        step, d = 0.03, 0.0
        while d < reach:
            d += step
            la = self.lat + d * math.cos(rad(hdg)) / 60.0
            lo = self.lon + d * math.sin(rad(hdg)) / (60.0 * math.cos(rad(self.lat)))
            if not m.is_water(la, lo, clearance):
                return d - step
        return reach

    def plan_heading(self, bearing, dist, twd, tws):
        """Heading to steer and the polar boat speed.  Sails straight at the mark when it can lay it; when the mark is
        too close to the wind (or too far downwind) it beats / runs on alternate tacks inside a corridor around the
        leg and tacks (gybes) at its edges."""
        now = self.t
        pol = self.polars.pol                              # follows the core's choice (or the own pick) live
        if pol is None or self.leg_mode() == "engine":     # engine: straight at the mark, no tacking
            self.mode_sail = "direct"
            return bearing, None
        eff = 0.95 + 0.02 * math.sin(self.t / 140.0)       # a crew is never perfectly on the polar
        b = pol.best(max(tws, 0.5))
        up_a, dn_a = b["up"][0], b["down"][0]
        rel = wrap180(bearing - self.twd_mean)             # mark bearing relative to the wind (0 = dead upwind)
        arel = abs(rel)
        m = self.mode_sail
        if m == "direct":
            m = "beat" if arel < up_a else "run" if arel > dn_a else "direct"
        elif m == "beat" and arel > up_a + 4.0:
            m = "direct"
        elif m == "run" and arel < dn_a - 4.0:
            m = "direct"
        if m != self.mode_sail:
            self.mode_sail = m
            if m != "direct":
                self.tack_s = 1 if rel > 0 else -1         # start on the tack that points nearest the mark
        if m == "direct":
            return bearing, pol.speed(tws, wrap180(twd - self.heading)) * eff
        a = up_a if m == "beat" else dn_a
        leg_len = bearing_dist(*self.leg_from, *self.pts[self.idx])[1]
        half = max(0.12, 0.16 * leg_len)                   # corridor half-width, nm
        lb = bearing_dist(*self.leg_from, *self.pts[self.idx])[0]
        xt = self._xte(lb, 0, 0)
        hdg = wrap360(twd + (self.tack_s * a if m == "beat" else 180.0 - self.tack_s * (180.0 - a)))
        drift = math.sin(rad(hdg - lb))                    # + = this tack moves us right of the line
        if now - self.last_tack > 45.0 and ((drift > 0 and xt > half) or (drift < 0 and xt < -half)):
            self.tack_s = -self.tack_s
            self.last_tack = now
            hdg = wrap360(twd + (self.tack_s * a if m == "beat" else 180.0 - self.tack_s * (180.0 - a)))
        # land ahead on this tack (about three minutes of sailing)?  go over to the other tack if that has more room
        if self.land is not None and now - self.last_tack > 12.0:
            reach = max(0.3, 3.0 * self.stw / 60.0)
            room = self._water_ahead(hdg, reach)
            if room < reach:
                alt = wrap360(twd + (-self.tack_s * a if m == "beat" else 180.0 + self.tack_s * (180.0 - a)))
                if self._water_ahead(alt, reach) > room:
                    self.tack_s = -self.tack_s
                    self.last_tack = now
                    hdg = alt
        return hdg, pol.speed(tws, wrap180(twd - self.heading)) * eff

    def step(self, dt):
        self.t += dt
        k = min(1.0, dt / 30.0)
        twd_t, tws_t, gr, ck, ct, tide = self.env.targets()
        self.twd_mean = wrap360(self.twd_mean + wrap180(twd_t - self.twd_mean) * k)
        self.tws_mean += (tws_t - self.tws_mean) * k
        self.gust_ratio += (gr - self.gust_ratio) * k
        self.cur_kn += (ck - self.cur_kn) * k
        self.cur_to = wrap360(self.cur_to + wrap180(ct - self.cur_to) * k)
        self.tide_m += (tide - self.tide_m) * k

        twd, tws = self.wind_true()
        if not self.arrived and len(self.pts) > 1:
            tlat, tlon = self.pts[self.idx]
            bearing, dist = bearing_dist(self.lat, self.lon, tlat, tlon)
            if dist < 0.04:
                self._advance()
                tlat, tlon = self.pts[self.idx]
                bearing, dist = bearing_dist(self.lat, self.lon, tlat, tlon)
            engine = self.leg_mode() == "engine"
            hdg_t, polar_v = self.plan_heading(bearing, dist, twd, tws)
            err = wrap180(hdg_t - self.heading)
            target_rudder = clamp(err * 0.4, -25.0, 25.0)   # lower gain: no hunting about the course
            if engine:                                      # motoring: fixed speed, no sailing, no tacking
                target_stw = self.store.cfg["engine_kn"]
            elif polar_v is not None:                       # sailing: the polar speed at the current wind angle
                target_stw = polar_v
            else:
                target_stw = clamp(2.0 + 0.35 * tws, 2.0, 8.5)
            target_stw = max(0.0, target_stw - abs(self.rudder) * 0.02)
            # slow down for the final approach in stop mode
            if self.mode == "stop" and self.idx == len(self.pts) - 1 and (polar_v is None or dist < 0.12):
                target_stw = min(target_stw, max(0.8, dist * 6.0))
        else:
            target_rudder, target_stw = 0.0, 0.0
        self.rudder += (target_rudder - self.rudder) * min(1.0, dt / 1.5)
        self.heading = wrap360(self.heading + self.rudder * 0.5 * (self.stw / 6.0) * dt)
        self.stw += (target_stw - self.stw) * min(1.0, dt / 5.0)
        if self.arrived and self.stw < 0.05:
            self.stw = 0.0
        self.update_derived(dt)

    def _engine(self, dt):
        on = (not self.arrived) and self.leg_mode() == "engine"
        k = lambda tau: min(1.0, dt / tau)
        tgt = 850.0 + self.stw * 190.0 + 18.0 * math.sin(self.t * 1.3) if on else 0.0
        self.rpm += (tgt - self.rpm) * k(3.0 if on else 4.0)
        if not on and self.rpm < 20:
            self.rpm = 0.0
        run = self.rpm > 0
        wt = 14.5
        self.eng_temp += ((84.0 + 2.0 * math.sin(self.t / 40.0) if run else wt) - self.eng_temp) * k(150.0 if run else 600.0)
        self.eng_oil_kpa = 80.0 + 300.0 * min(1.0, self.rpm / 2400.0) if run else 0.0
        self.eng_volts += ((13.9 + 0.1 * math.sin(self.t / 7.0) if run else 12.5) - self.eng_volts) * k(8.0)
        self.fuel_lph = 0.6 + 0.9 * (self.rpm / 1000.0) ** 2 if run else 0.0
        if dt:
            self.fuel_pct = max(0.0, self.fuel_pct - self.fuel_lph * dt / 3600.0 / 200.0 * 100.0)
            if run:
                self.eng_hours += dt / 3600.0

    def update_derived(self, dt):
        t = self.t
        cur_e = self.cur_kn * math.sin(rad(self.cur_to))
        cur_n = self.cur_kn * math.cos(rad(self.cur_to))
        ve = self.stw * math.sin(rad(self.heading)) + cur_e
        vn = self.stw * math.cos(rad(self.heading)) + cur_n
        self.sog = math.hypot(ve, vn)
        if self.sog > 0.05:
            self.cog = wrap360(math.degrees(math.atan2(ve, vn)))
        elif self.cog is None:
            self.cog = self.heading
        if dt:
            self.lat += vn * dt / 3600.0 / 60.0
            self.lon += ve * dt / 3600.0 / (60.0 * math.cos(rad(self.lat)))
        self.heading_wobble = 1.2 * math.sin(t * 0.9) + 0.4 * math.sin(t * 2.1)
        self.hdg_true = wrap360(self.heading + self.heading_wobble)
        self.hdg_mag = wrap360(self.hdg_true - self.var)
        self.twd, self.tws = self.wind_true()
        wv_e = self.tws * math.sin(rad(self.twd + 180.0))
        wv_n = self.tws * math.cos(rad(self.twd + 180.0))
        a_e = wv_e - self.sog * math.sin(rad(self.cog))
        a_n = wv_n - self.sog * math.cos(rad(self.cog))
        self.aws = math.hypot(a_e, a_n)
        awd = wrap360(math.degrees(math.atan2(-a_e, -a_n)))
        self.awa = wrap360(awd - self.hdg_true)
        self.twa = wrap360(self.twd - self.hdg_true)
        side = 1.0 if wrap180(self.awa) > 0 else -1.0
        self.roll = side * min(25.0, self.aws * 0.5) + 3.0 * math.sin(t * 0.7)
        self.pitch = 1.5 * math.sin(t * 0.9 + 0.5)
        self._engine(dt)
        self.depth_m = max(1.0, 14.0 + 7.0 * math.sin(t / 90.0) + 0.15 * math.sin(t * 1.7) + self.tide_m)
        self.water_temp_c = 14.5 + 0.2 * math.sin(t / 300.0)
        self.air_temp_c = 17.0 + 0.5 * math.sin(t / 200.0)
        self.pressure_hpa = 1013.0 + 3.0 * math.sin(t / 900.0)
        self.set_deg = self.cur_to
        self.drift_kn = self.cur_kn


# --------------------------------------------------------------------------- land mask (OSM coastline)
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://lz4.overpass-api.de/api/interpreter",
            "https://z.overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
            "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]


def _clip_seg(a, b, h):
    """Liang-Barsky clip of segment a-b to the square [-h,h]^2 -> (a2, b2, entered, exited) or None."""
    (x1, y1), (x2, y2) = a, b
    dx, dy = x2 - x1, y2 - y1
    t0, t1 = 0.0, 1.0
    for p, q in ((-dx, x1 + h), (dx, h - x1), (-dy, y1 + h), (dy, h - y1)):
        if p == 0:
            if q < 0:
                return None
        else:
            r = q / p
            if p < 0:
                if r > t1:
                    return None
                t0 = max(t0, r)
            else:
                if r < t0:
                    return None
                t1 = min(t1, r)
    return (x1 + t0 * dx, y1 + t0 * dy), (x1 + t1 * dx, y1 + t1 * dy), t0 > 0, t1 < 1


def _clip_chain(pts, h):
    out, cur = [], None
    for a, b in zip(pts, pts[1:]):
        s = _clip_seg(a, b, h)
        if s is None:
            if cur:
                out.append(cur)
                cur = None
            continue
        a2, b2, entered, exited = s
        if cur is None or entered:
            if cur:
                out.append(cur)
            cur = [a2]
        cur.append(b2)
        if exited:
            out.append(cur)
            cur = None
    if cur:
        out.append(cur)
    return [c for c in out if len(c) >= 2]


def _perim_t(p, h):
    """Position of a boundary point along the square's perimeter, counter-clockwise from (-h,-h)."""
    x, y = p
    d = [abs(y + h), abs(x - h), abs(y - h), abs(x + h)]
    e = d.index(min(d))
    if e == 0:
        return clamp(x + h, 0, 2 * h)
    if e == 1:
        return 2 * h + clamp(y + h, 0, 2 * h)
    if e == 2:
        return 4 * h + clamp(h - x, 0, 2 * h)
    return 6 * h + clamp(h - y, 0, 2 * h)


def _close_chains(chains, h):
    """OSM coastline keeps land on the LEFT. Close each clipped chain into a land polygon by walking
    the box boundary counter-clockwise to the next chain start."""
    per = 8.0 * h
    corners = [(-h, -h), (h, -h), (h, h), (-h, h)]
    st = [_perim_t(c[0], h) for c in chains]
    used = [False] * len(chains)
    polys = []
    for i in range(len(chains)):
        if used[i]:
            continue
        poly, cur, used[i] = list(chains[i]), i, True
        while True:
            te = _perim_t(chains[cur][-1], h)
            best, cand = None, None
            for j in range(len(chains)):
                if used[j] and j != i:
                    continue
                d = (st[j] - te + 1e-6) % per - 1e-6
                if best is None or d < best:
                    best, cand = d, j
            for c in sorted(2 * h * k + m * per for k in range(4) for m in (0, 1, 2)):
                if te < c < te + best:
                    poly.append(corners[int(round((c % per) / (2 * h))) % 4])
            if cand == i:
                break
            poly.extend(chains[cand])
            used[cand], cur = True, cand
        polys.append(poly)
    return polys


class LandMask:
    RES = 0.02          # nm per cell (~37 m)
    HALF = 16.0         # nm; mask covers a square of 2*HALF nm

    def __init__(self, lat0, lon0, ways):
        """ways: list of (node_ids, [(lat, lon), ...]) from Overpass 'out geom'."""
        self.lat0, self.lon0 = lat0, lon0
        self.kx = 60.0 * math.cos(rad(lat0))
        h, res = self.HALF, self.RES
        # 1. join ways end-to-end into chains (matching on node ids)
        starts, ends = {}, {}
        for ids, pts in ways:
            ch = [(i, ((p[1] - lon0) * self.kx, (p[0] - lat0) * 60.0)) for i, p in zip(ids, pts)]
            c = ends.pop(ch[0][0], None)
            if c is not None and c is not ch:
                starts.pop(c[0][0], None)
                ch = c + ch[1:]
            d = starts.pop(ch[-1][0], None)
            if d is not None and d is not ch:
                ends.pop(d[-1][0], None)
                ch = ch + d[1:]
            starts[ch[0][0]], ends[ch[-1][0]] = ch, ch
        seen, chains = set(), []
        for ch in starts.values():
            if id(ch) not in seen:
                seen.add(id(ch))
                chains.append(ch)
        # 2. rings -> polygons directly; open chains are clipped to the box then closed along its edge
        polys, open_chains = [], []
        for ch in chains:
            pts = [p for _, p in ch]
            inside = all(-h <= x <= h and -h <= y <= h for x, y in pts)
            if ch[0][0] == ch[-1][0]:
                if inside:
                    polys.append(pts)
                    continue
                k = next(i for i, (x, y) in enumerate(pts) if not (-h <= x <= h and -h <= y <= h))
                pts = pts[k:] + pts[1:k + 1]
            open_chains.extend(_clip_chain(pts, h))
        polys.extend(_close_chains(open_chains, h))
        self.n_polys = len(polys)
        # 3. scanline even-odd rasterisation
        n = self.n = int(round(2 * h / res))
        rows = [[] for _ in range(n)]
        for poly in polys:
            for i in range(len(poly)):
                x1, y1 = poly[i]
                x2, y2 = poly[(i + 1) % len(poly)]
                if y1 == y2:
                    continue
                if y1 > y2:
                    x1, y1, x2, y2 = x2, y2, x1, y1
                j0 = max(0, math.ceil((y1 + h) / res - 0.5))
                j1 = min(n - 1, math.ceil((y2 + h) / res - 0.5) - 1)
                slope = (x2 - x1) / (y2 - y1)
                for j in range(j0, j1 + 1):
                    rows[j].append(x1 + (-h + (j + 0.5) * res - y1) * slope)
        g = bytearray(n * n)
        for j, xs in enumerate(rows):
            xs.sort()
            for a, b in zip(xs[0::2], xs[1::2]):
                i0, i1 = max(0, math.ceil((a + h) / res - 0.5)), min(n, math.ceil((b + h) / res - 0.5))
                if i1 > i0:
                    g[j * n + i0:j * n + i1] = b"\x01" * (i1 - i0)
        self.grid = g
        self.land_frac = sum(g) / float(len(g))

    def _xy(self, lat, lon):
        return (lon - self.lon0) * self.kx, (lat - self.lat0) * 60.0

    def covers(self, lat, lon, margin=0.0):
        x, y = self._xy(lat, lon)
        h = self.HALF - margin
        return -h <= x < h and -h <= y < h

    def _land_xy(self, x, y):
        h = self.HALF
        if not (-h <= x < h and -h <= y < h):
            return False                                   # outside coverage: unknown, assume water
        return self.grid[int((y + h) / self.RES) * self.n + int((x + h) / self.RES)] == 1

    def is_water(self, lat, lon, clearance=0.0):
        x, y = self._xy(lat, lon)
        if self._land_xy(x, y):
            return False
        if clearance > 0:
            for k in range(8):
                a = k * math.pi / 4
                if self._land_xy(x + clearance * math.sin(a), y + clearance * math.cos(a)):
                    return False
        return True


class Land:
    """Builds / refreshes a LandMask around the boat in the background."""

    def __init__(self, disabled=False):
        self.mask = None
        self.status = "disabled (--no-land)" if disabled else "idle"
        self.disabled = disabled
        self.busy = False
        self.retry_at = 0.0

    def ready(self):
        return self.mask is not None or self.disabled

    def ensure(self, lat, lon):
        m = self.mask
        if self.disabled or self.busy or time.time() < self.retry_at:
            return
        if m is None or bearing_dist(m.lat0, m.lon0, lat, lon)[1] > 9.0:
            self.busy = True
            threading.Thread(target=self._build, args=(lat, lon), daemon=True).start()

    def _fetch(self, lat0, lon0):
        cache_dir = os.path.join(HERE, "coast_cache")
        os.makedirs(cache_dir, exist_ok=True)
        path = os.path.join(cache_dir, "%.1f_%.1f.json" % (lat0, lon0))
        if os.path.exists(path):
            return json.load(open(path))
        half = LandMask.HALF + 4.0                          # margin so coastline ways are complete
        dlat, dlon = half / 60.0, half / (60.0 * math.cos(rad(lat0)))
        q = '[out:json][timeout:90];way["natural"="coastline"](%.4f,%.4f,%.4f,%.4f);out geom;' % (
            lat0 - dlat, lon0 - dlon, lat0 + dlat, lon0 + dlon)
        last = None
        for rnd in range(4):                                # public Overpass servers are often busy: back off
            for url in OVERPASS:
                try:
                    req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": q}).encode(),
                                                 headers={"User-Agent": "nmea2k-sim"})
                    with urllib.request.urlopen(req, timeout=150) as r:
                        raw = r.read()
                    data = json.loads(raw)                  # error pages are HTML, not JSON
                    if not isinstance(data, dict) or "elements" not in data or data.get("remark"):
                        raise ValueError("incomplete response: %s" % str(data.get("remark", ""))[:80])
                    tmp = path + ".tmp"
                    json.dump(data, open(tmp, "w"))
                    os.replace(tmp, path)
                    return data
                except Exception as e:
                    last = "%s: %s" % (url.split("/")[2], e)
                    self.status = "retrying (%s)" % last[:60]
            time.sleep(10 * (2 ** rnd))
        raise RuntimeError(last)

    def _build(self, lat, lon):
        lat0, lon0 = round(lat, 1), round(lon, 1)
        try:
            self.status = "loading coastline…"
            print("[land] fetching coastline around %.1f,%.1f" % (lat0, lon0), flush=True)
            data = self._fetch(lat0, lon0)
            ways = [(w["nodes"], [(g["lat"], g["lon"]) for g in w["geometry"]])
                    for w in data.get("elements", []) if w.get("type") == "way" and w.get("geometry")]
            t0 = time.time()
            mask = LandMask(lat0, lon0, ways)
            self.mask = mask
            self.status = "ready (%d%% land)" % round(mask.land_frac * 100)
            print("[land] mask ready: %d ways -> %d polygons, %.0f%% land, %.1fs" % (
                len(ways), mask.n_polys, mask.land_frac * 100, time.time() - t0), flush=True)
        except Exception as e:
            self.status = "unavailable, retrying: %s" % str(e)[:80]
            self.retry_at = time.time() + 60
            print("[land] failed: %s" % e, flush=True)
        finally:
            self.busy = False


# --------------------------------------------------------------------------- simulated AIS traffic
NAMES = {
    "cargo": ["NORDIC STAR", "ATLANTIC TRADER", "CAPE HORN", "BALTIC MERCHANT", "HANSA BREMEN", "CELTIC VOYAGER",
              "ROSE OF LONDON", "EMS TRADER", "PORT SOLENT", "LISBON EXPRESS"],
    "tanker": ["PACIFIC DAWN", "NORTHERN LIGHTS", "FOS PIONEER", "SEAWAY ARROW", "AMBER SKY", "LIBERTY LEO"],
    "ferry": ["ISLAND SPIRIT", "SOLENT EXPRESS", "NEEDLES RUNNER", "WIGHT SKY", "RED KESTREL", "SEA CAT"],
    "sail": ["WINDSONG", "SEA BREEZE", "SPINDRIFT", "ENDEAVOUR", "MIRAGE", "KESTREL", "TIDEWAY", "BLUE HERON",
             "ODYSSEY", "WESTERLY", "DOLPHIN", "MARY ROSE", "SANDPIPER", "FOXTROT", "SALTY DOG", "HALCYON"],
    "motor": ["SEA FALCON", "BRAMBLE", "SPEEDWELL", "COWES CLIPPER", "AQUA VITA", "BLUE MARLIN", "TOP CAT", "WAVE RIDER"],
    "fish": ["GOLDEN HIND", "LADY JANE", "SILVER SPRAT", "MARGARET ANN", "SEA HARVEST"],
}
MIDS = {"cargo": [215, 229, 248, 255, 636, 538, 311, 244, 211, 219], "ferry": [232, 233],
        "yacht": [232, 233, 234, 235, 227, 244, 211, 205]}
# kn = speed range, ln/bm = length/beam metres, cl = clearance from land (nm), leg = leg length range (nm),
# turn = max turn rate deg/s, w = relative frequency
KINDS = {
    "cargo":  dict(cls="A", type=70, kn=(8, 13),  ln=(110, 190), bm=(18, 30), cl=0.30, leg=(4, 12),  turn=1.0, w=2, mid="cargo"),
    "tanker": dict(cls="A", type=80, kn=(7, 12),  ln=(150, 240), bm=(24, 36), cl=0.35, leg=(4, 12),  turn=0.8, w=1, mid="cargo"),
    "ferry":  dict(cls="A", type=60, kn=(14, 20), ln=(60, 140),  bm=(14, 22), cl=0.15, leg=(3, 8),   turn=2.0, w=1, mid="ferry"),
    "sail":   dict(cls="B", type=36, kn=(3, 7),   ln=(8, 16),    bm=(3, 5),   cl=0.06, leg=(1, 4),   turn=6.0, w=4, mid="yacht"),
    "motor":  dict(cls="B", type=37, kn=(8, 24),  ln=(7, 14),    bm=(2.5, 4.5), cl=0.06, leg=(1.5, 6), turn=10.0, w=2, mid="yacht"),
    "fish":   dict(cls="B", type=30, kn=(2, 5),   ln=(12, 24),   bm=(4, 6),   cl=0.10, leg=(1, 3),   turn=5.0, w=1, mid="yacht"),
}
NAV_UNDERWAY, NAV_ANCHOR, NAV_MOORED, NAV_FISHING, NAV_SAILING = 0, 1, 5, 7, 8


class AisManager:
    def __init__(self, store, use_land=True):
        self.store = store
        self.sim = []
        self.real = {}                       # mmsi -> target dict
        self.rlock = threading.Lock()
        self.status = "off"
        self.rng = random.Random()
        self.land = Land(disabled=not use_land)
        self.clock = 0.0
        self._acc = 0.0
        self.pos_getter = lambda: None
        threading.Thread(target=self._real_loop, daemon=True).start()

    # ---- helpers
    def _water(self, lat, lon, cl):
        m = self.land.mask
        return True if m is None else m.is_water(lat, lon, cl)

    def _path_clear(self, lat1, lon1, lat2, lon2, cl):
        m = self.land.mask
        if m is None:
            return True
        if not m.covers(lat2, lon2, 1.0):
            return False
        _, d = bearing_dist(lat1, lon1, lat2, lon2)
        n = max(2, int(d / 0.05))
        for i in range(1, n + 1):
            f = i / n
            if not m.is_water(lat1 + (lat2 - lat1) * f, lon1 + (lon2 - lon1) * f, cl):
                return False
        return True

    def _new_target(self, kind_key):
        rng, k = self.rng, KINDS[kind_key]
        used = {t["name"] for t in self.sim}
        name = rng.choice([n for n in NAMES[kind_key] if n not in used] or NAMES[kind_key])
        used_mmsi = {t["mmsi"] for t in self.sim}
        mmsi = 0
        while not mmsi or mmsi in used_mmsi:
            mmsi = rng.choice(MIDS[k["mid"]]) * 1000000 + rng.randint(1, 999999)
        return {"mmsi": mmsi, "name": name, "cls": k["cls"], "type": k["type"], "kind": kind_key, "k": k,
                "len": round(rng.uniform(*k["ln"])), "beam": round(rng.uniform(*k["bm"]), 1),
                "lat": 0.0, "lon": 0.0, "cog": 0.0, "sog": 0.0, "hdg": 0.0, "real": False,
                "tx_pos": 0.0, "tx_static": 0.0, "ts": time.time(), "mode": "sail", "dest": None,
                "target_kn": 0.0, "navstatus": NAV_UNDERWAY, "rot": 0.0, "intercept": False, "slot": 0}

    def _pick_dest(self, t):
        rng, k = self.rng, t["k"]
        keep_course = t["kind"] in ("cargo", "tanker", "ferry", "motor")
        for attempt in range(80):
            d = rng.uniform(*k["leg"]) * (1.0 if attempt < 40 else 0.4)
            brg = wrap360(t["hdg"] + rng.uniform(-70, 70)) if keep_course and attempt < 25 else rng.uniform(0, 360)
            lat, lon = offset_pos(t["lat"], t["lon"], brg, d)
            if self._path_clear(t["lat"], t["lon"], lat, lon, k["cl"]):
                t["dest"] = (lat, lon)
                t["target_kn"] = rng.uniform(*k["kn"])
                return True
        t["dest"] = None
        return False

    def _spawn(self, boat, slot):
        rng, m = self.rng, self.land.mask
        anchored = slot % 6 == 5
        if slot == 0:
            t = self._spawn_intercept(boat)
            if t:
                t["slot"] = slot
                return t
        keys = list(KINDS)
        if anchored:
            keys = ["sail", "motor"]
        key = rng.choices(keys, [KINDS[x]["w"] for x in keys])[0]
        t = self._new_target(key)
        t["slot"] = slot
        cl = t["k"]["cl"]
        for _ in range(400):
            lat, lon = offset_pos(boat.lat, boat.lon, rng.uniform(0, 360), rng.uniform(0.8, 7.0))
            if m:
                if not (m.covers(lat, lon, 3.0) and m.is_water(lat, lon, 0.04 if anchored else cl)):
                    continue
                if anchored and m.is_water(lat, lon, 0.3):      # anchored boats lie near a shore
                    continue
            t["lat"], t["lon"], t["hdg"] = lat, lon, rng.uniform(0, 360)
            break
        else:
            return None
        if anchored:
            t.update(mode="anchor", anchor=(t["lat"], t["lon"]), base_hdg=t["hdg"],
                     navstatus=rng.choice([NAV_ANCHOR, NAV_ANCHOR, NAV_MOORED]), sog=0.0)
            return t
        if not self._pick_dest(t):
            return None
        t["hdg"] = t["cog"] = bearing_dist(t["lat"], t["lon"], *t["dest"])[0]
        t["sog"] = t["target_kn"]
        t["navstatus"] = {"sail": NAV_SAILING, "fish": NAV_FISHING}.get(key, NAV_UNDERWAY)
        if key == "ferry":
            t["home"] = (t["lat"], t["lon"])
        return t

    def _spawn_intercept(self, boat):
        """A ship crossing the boat's track with ~0.1 nm closest approach in 10-20 minutes."""
        rng, m = self.rng, self.land.mask
        if boat.sog < 1.0:
            return None
        for _ in range(60):
            key = rng.choice(["ferry", "cargo"])
            t = self._new_target(key)
            t.update(name="TEST CROSSING", intercept=True)
            sog = rng.uniform(*t["k"]["kn"])
            T_h = rng.uniform(10, 20) / 60.0
            side = rng.choice([-90.0, 90.0])
            cog = wrap360(boat.cog + side)
            b_lat, b_lon = offset_pos(boat.lat, boat.lon, boat.cog, boat.sog * T_h)
            lat, lon = offset_pos(b_lat, b_lon, wrap360(cog + 180.0), sog * T_h)
            far = offset_pos(b_lat, b_lon, cog, 3.0)
            if m and not (m.covers(lat, lon, 2.0) and m.is_water(lat, lon, t["k"]["cl"]) and
                          self._path_clear(lat, lon, far[0], far[1], t["k"]["cl"] * 0.6)):
                continue
            t.update(lat=lat, lon=lon, cog=cog, hdg=cog, sog=sog, target_kn=sog, dest=far)
            return t
        return None

    # ---- simulation step (runs at ~1 Hz; positions are only transmitted every few seconds anyway)
    def step(self, dt, boat):
        self._acc += dt
        if self._acc < 1.0:
            return
        dt, self._acc = self._acc, 0.0
        self.clock += dt
        self.land.ensure(boat.lat, boat.lon)
        want = self.store.cfg["ais"]["sim_count"]
        del self.sim[want:]
        if self.land.ready():
            while len(self.sim) < want:
                slot = len(self.sim)
                t = self._spawn(boat, slot)
                if t is None:
                    break
                self.sim.append(t)
        m = self.land.mask
        for i, t in enumerate(self.sim):
            dist = bearing_dist(boat.lat, boat.lon, t["lat"], t["lon"])[1]
            lost = m is not None and not m.covers(t["lat"], t["lon"], 0.5)
            if dist > 10.0 or lost or (m and not m.is_water(t["lat"], t["lon"], 0.0)) or \
                    (t["mode"] != "anchor" and t["dest"] is None):
                n = self._spawn(boat, t["slot"])
                if n:
                    self.sim[i] = n
                continue
            self._move(t, dt)

    def _move(self, t, dt):
        rng, k = self.rng, t["k"]
        t["ts"] = time.time()
        if t["mode"] == "anchor":                              # swing round the anchor with the wind
            t["hdg"] = wrap360(t["base_hdg"] + 35.0 * math.sin(self.clock / 90.0 + t["slot"]))
            t["lat"], t["lon"] = offset_pos(*t["anchor"], wrap360(t["hdg"] + 180.0), 0.012)
            t["sog"], t["cog"], t["rot"] = 0.05 * abs(math.sin(self.clock / 30.0)), t["hdg"], 0.0
            return
        brg, dist = bearing_dist(t["lat"], t["lon"], *t["dest"])
        if dist < (0.2 if k["cls"] == "A" else 0.1):          # arrived: ferries turn back, others go elsewhere
            if t["kind"] == "ferry" and "home" in t:
                t["home"], t["dest"] = t["dest"], t["home"]
                brg = bearing_dist(t["lat"], t["lon"], *t["dest"])[0]
            elif not self._pick_dest(t):
                return
            else:
                brg = bearing_dist(t["lat"], t["lon"], *t["dest"])[0]
        look = clamp(t["sog"] / 60.0 * 2.0, 0.15, 1.0)          # land two minutes ahead? re-plan
        ahead = offset_pos(t["lat"], t["lon"], t["hdg"], look)
        if not self._water(ahead[0], ahead[1], k["cl"] * 0.5):
            if not self._pick_dest(t):
                return
            brg = bearing_dist(t["lat"], t["lon"], *t["dest"])[0]
            t["sog"] *= 0.7
        err = wrap180(brg - t["hdg"])
        step = clamp(err, -k["turn"] * dt, k["turn"] * dt)
        t["rot"] = step / dt
        t["hdg"] = wrap360(t["hdg"] + step)
        tgt = t["target_kn"] * (1.0 - min(abs(err) / 90.0, 0.5))
        if t["kind"] == "sail":
            tgt *= 1.0 + 0.12 * math.sin(self.clock / 37.0 + t["slot"])
        tau = 25.0 if k["cls"] == "A" else 8.0
        t["sog"] += (tgt - t["sog"]) * min(1.0, dt / tau)
        wob = 1.5 * math.sin(self.clock / 11.0 + t["slot"]) if k["cls"] == "B" else 0.0
        t["cog"] = wrap360(t["hdg"] + wob)
        t["lat"], t["lon"] = offset_pos(t["lat"], t["lon"], t["cog"], t["sog"] * dt / 3600.0)

    def targets(self, boat, limit=40):
        now = time.time()
        with self.rlock:
            real = [t for t in self.real.values() if t["lat"] is not None and now - t["ts"] < 600]
        allt = []
        for t in self.sim + real:
            brg, d = bearing_dist(boat.lat, boat.lon, t["lat"], t["lon"])
            allt.append((d, t))
        allt.sort(key=lambda x: x[0])
        return [t for _, t in allt[:limit]]

    # ---- real AIS via aisstream.io websocket
    def _real_loop(self):
        while True:
            a = self.store.cfg["ais"]
            pos = self.pos_getter()
            if not (a["real_enabled"] and a["api_key"] and pos):
                self.status = "off" if not a["real_enabled"] else "needs API key"
                with self.rlock:
                    self.real.clear()
                time.sleep(3)
                continue
            try:
                self._run_stream(a["api_key"], a["radius_nm"], pos)
            except Exception as e:
                self.status = "error: %s" % e
                print("[ais] %s" % self.status, flush=True)
            time.sleep(10)

    def _run_stream(self, key, radius_nm, pos):
        self.status = "connecting"
        dlat = radius_nm / 60.0
        dlon = radius_nm / (60.0 * math.cos(rad(pos[0])))
        sub = {"APIKey": key,
               "BoundingBoxes": [[[pos[0] - dlat, pos[1] - dlon], [pos[0] + dlat, pos[1] + dlon]]],
               "FilterMessageTypes": ["PositionReport", "StandardClassBPositionReport", "ShipStaticData"]}
        ws = MiniWS("stream.aisstream.io", "/v0/stream")
        try:
            ws.send_text(json.dumps(sub))
            self.status = "connected"
            print("[ais] aisstream connected (±%.0f nm)" % radius_nm, flush=True)
            while True:
                cfg = self.store.cfg["ais"]
                cur = self.pos_getter()
                if (not cfg["real_enabled"] or cfg["api_key"] != key or cfg["radius_nm"] != radius_nm or
                        (cur and bearing_dist(*pos, *cur)[1] > radius_nm * 0.4)):
                    return                                   # re-subscribe around the new position
                msg = ws.recv()
                if msg is None:
                    continue
                self._ingest(json.loads(msg))
        finally:
            ws.close()

    def _ingest(self, m):
        if "error" in m:
            self.status = "error: %s" % m["error"]
            raise RuntimeError(m["error"])
        mt, meta, body = m.get("MessageType"), m.get("MetaData", {}), m.get("Message", {})
        mmsi = meta.get("MMSI")
        if not mmsi:
            return
        with self.rlock:
            t = self.real.setdefault(mmsi, {
                "mmsi": int(mmsi), "name": "", "cls": "A", "type": 0, "len": 0, "beam": 0, "real": True,
                "lat": None, "lon": None, "cog": None, "sog": None, "hdg": None, "ts": 0,
                "tx_pos": 0.0, "tx_static": 0.0})
            name = (meta.get("ShipName") or "").strip()
            if name:
                t["name"] = name
            if mt in ("PositionReport", "StandardClassBPositionReport"):
                p = body.get(mt, {})
                t["cls"] = "A" if mt == "PositionReport" else "B"
                t["lat"], t["lon"] = p.get("Latitude", meta.get("latitude")), p.get("Longitude", meta.get("longitude"))
                cog, sog, hdg = p.get("Cog"), p.get("Sog"), p.get("TrueHeading")
                t["cog"] = cog if cog is not None and cog < 360 else None
                t["sog"] = sog if sog is not None and sog < 102.3 else None
                t["hdg"] = hdg if hdg is not None and hdg < 360 else None
                t["ts"] = time.time()
            elif mt == "ShipStaticData":
                s = body.get("ShipStaticData", {})
                t["type"] = s.get("Type", 0) or 0
                d = s.get("Dimension") or {}
                t["len"] = (d.get("A", 0) or 0) + (d.get("B", 0) or 0)
                t["beam"] = (d.get("C", 0) or 0) + (d.get("D", 0) or 0)
                if s.get("Name", "").strip():
                    t["name"] = s["Name"].strip()
                t["destination"] = (s.get("Destination") or "").strip().rstrip("@ ") or None
                t["callsign"] = (s.get("CallSign") or "").strip() or None
                t["imo"] = s.get("ImoNumber") or None
                t["draught"] = s.get("MaximumStaticDraught") or None


class MiniWS:
    """Minimal RFC 6455 client (text frames only) - stdlib has no websocket support."""

    def __init__(self, host, path):
        raw = socket.create_connection((host, 443), timeout=20)
        self.s = ssl.create_default_context().wrap_socket(raw, server_hostname=host)
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall(("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n" % (path, host, key)).encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.s.recv(4096)
            if not chunk:
                raise ConnectionError("closed during handshake")
            buf += chunk
        head, self.buf = buf.split(b"\r\n\r\n", 1)
        if b" 101 " not in head.split(b"\r\n")[0]:
            raise ConnectionError("websocket handshake failed: " + head.split(b"\r\n")[0].decode(errors="replace"))
        self.s.settimeout(60)

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.s.recv(65536)
            if not chunk:
                raise ConnectionError("connection closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _send(self, opcode, payload):
        mask = os.urandom(4)
        n = len(payload)
        hdr = bytes([0x80 | opcode])
        hdr += bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n) if n < 65536 \
            else bytes([0x80 | 127]) + struct.pack(">Q", n)
        self.s.sendall(hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

    def send_text(self, text):
        self._send(1, text.encode())

    def recv(self):
        msg = b""
        while True:
            b1, b2 = self._read(2)
            op, fin, n = b1 & 0x0F, b1 & 0x80, b2 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            data = self._read(n)
            if op == 8:
                raise ConnectionError("server closed websocket")
            if op == 9:
                self._send(10, data)
                continue
            if op == 10:
                continue
            msg += data
            if fin:
                return msg.decode()

    def close(self):
        try:
            self.s.close()
        except OSError:
            pass


# --------------------------------------------------------------------------- PGN encoders
class Encoders:
    def __init__(self):
        self.sid = 0

    def next_sid(self):
        self.sid = (self.sid + 1) % 253
        return self.sid

    def pos_rapid(self, b):
        return 129025, 2, s32(b.lat * 1e7) + s32(b.lon * 1e7)

    def cog_sog(self, b):
        return 129026, 2, (u8(self.next_sid()) + b"\x00" + u16(rad(b.cog) * 1e4) +
                           u16(b.sog * KN * 100) + NA16)

    def gnss(self, b):
        now = datetime.datetime.now(datetime.timezone.utc)
        days = (now.date() - datetime.date(1970, 1, 1)).days
        secs = now.hour * 3600 + now.minute * 60 + now.second + now.microsecond / 1e6
        return 129029, 3, (u8(self.next_sid()) + u16(days) + u32(secs * 1e4) +
                           s64(b.lat * 1e16) + s64(b.lon * 1e16) + s64(2.5 * 1e6) +
                           bytes([(0 & 0x0F) | (1 << 4)]) + b"\xfc" +
                           u8(10) + s16(90) + s16(150) + s32(48 * 100) + b"\x00")

    def heading(self, b):
        return 127250, 2, (u8(self.next_sid()) + u16(rad(b.hdg_mag) * 1e4) + NA16 +
                           s16(rad(b.var) * 1e4) + b"\xfd")

    def variation(self, b):
        days = (datetime.datetime.now(datetime.timezone.utc).date() - datetime.date(1970, 1, 1)).days
        return 127258, 7, (u8(self.next_sid()) + b"\x02" + u16(days) + s16(rad(b.var) * 1e4) + NA16)

    def wind(self, b, ref):
        if ref == "apparent":
            ang, spd, code = b.awa, b.aws, 2
        elif ref == "true_boat":
            ang, spd, code = b.twa, b.tws, 3
        else:
            ang, spd, code = b.twd, b.tws, 0
        return 130306, 2, (u8(self.next_sid()) + u16(spd * KN * 100) + u16(rad(ang) * 1e4) +
                           bytes([0xF8 | code]) + NA16)

    def stw(self, b):
        return 128259, 2, (u8(self.next_sid()) + u16(b.stw * KN * 100) + u16(b.sog * KN * 100) +
                           b"\x00" + b"\xff\xff")

    def depth(self, b):
        return 128267, 3, u8(self.next_sid()) + u32(b.depth_m * 100) + s16(0.5 * 1000) + u8(20)

    def attitude(self, b):
        return 127257, 3, (u8(self.next_sid()) + s16(0) + s16(rad(b.pitch) * 1e4) +
                           s16(rad(b.roll) * 1e4) + NA8)

    def environment(self, b):
        return 130310, 5, (u8(self.next_sid()) + u16((b.water_temp_c + 273.15) * 100) +
                           u16((b.air_temp_c + 273.15) * 100) + u16(b.pressure_hpa))

    def rudder(self, b):
        return 127245, 2, u8(0) + b"\xf8" + NA16 + s16(rad(b.rudder) * 1e4) + NA16

    def engine(self, b):
        return 127488, 2, u8(0) + u16(b.rpm * 4) + NA16 + b"\x7f" + NA16

    def engine_dynamic(self, b):
        """127489 engine parameters, dynamic (fast packet, 26 bytes)."""
        run = b.rpm > 0
        return 127489, 2, (u8(0) + u16(b.eng_oil_kpa * 10) + u16((b.eng_temp + 8.0) * 10 + 2731.5) + u16((b.eng_temp + 273.15) * 100) +
                           s16(b.eng_volts * 100) + s16(b.fuel_lph * 10) + u32(b.eng_hours * 3600) + NA16 + NA16 + b"\xff" +
                           struct.pack("<HH", 0, 0) + struct.pack("<bb", 20 if run else 0, 0x7F))

    def direction_data(self, b):
        """130577: carries set & drift (the current), plus COG/SOG/heading/STW."""
        return 130577, 2, pack_bits([
            (0, 4), (0, 2), (3, 2), (self.next_sid(), 8),
            (rad(b.cog) * 1e4, 16), (b.sog * KN * 100, 16), (rad(b.hdg_true) * 1e4, 16),
            (b.stw * KN * 100, 16), (rad(b.set_deg) * 1e4, 16), (b.drift_kn * KN * 100, 16)])

    def address_claim(self, src):
        name = (1 | (2046 << 21) | (140 << 40) | (60 << 49) | (4 << 60) | (1 << 63))
        return 60928, 6, struct.pack("<Q", name)

    # ---- AIS
    @staticmethod
    def _ais_common(t):
        na16 = 0xFFFF
        cog = rad(t["cog"]) * 1e4 if t.get("cog") is not None else na16
        sog = t["sog"] * KN * 100 if t.get("sog") is not None else na16
        hdg = rad(t["hdg"]) * 1e4 if t.get("hdg") is not None else na16
        return cog, sog, hdg

    def ais_position(self, t):
        cog, sog, hdg = self._ais_common(t)
        common = [(1 if t["cls"] == "A" else 18, 6), (0, 2), (t["mmsi"], 32),
                  (round(t["lon"] * 1e7), 32), (round(t["lat"] * 1e7), 32),
                  (1, 1), (0, 1), (int(time.time()) % 60, 6), (cog, 16), (sog, 16),
                  (0x7FFFF, 19), (0, 5), (hdg, 16)]
        if t["cls"] == "A":
            rot = round(rad(t.get("rot", 0.0)) / 0.00003125) if t.get("rot") is not None else 0x7FFF
            return 129038, 4, pack_bits(common + [(clamp(rot, -0x7FFE, 0x7FFE), 16), (t.get("navstatus", 15), 4),
                                                   (0, 2), (3, 2), (0, 3), (0x1F, 5), (0, 8)])
        return 129039, 4, pack_bits(common + [(0, 8), (0, 2), (1, 1), (0, 1), (0, 1), (1, 1), (0, 1),
                                               (0, 1), (0, 1), (0x7FFF, 15)])

    def ais_static(self, t):
        a = pack_bits([(24, 6), (0, 2), (t["mmsi"], 32)]) + ascii_field(t["name"] or "UNKNOWN", 20) + \
            pack_bits([(0, 5), (7, 3), (0, 8)])
        ln, bm = t.get("len") or 0, t.get("beam") or 0
        b = (pack_bits([(24, 6), (0, 2), (t["mmsi"], 32), (t.get("type") or 0, 8)]) +
             ascii_field("", 7) + ascii_field("", 7) +
             pack_bits([(ln * 10, 16), (bm * 10, 16), (bm * 5, 16), (ln * 5, 16), (0, 32),
                        (3, 2), (0, 6), (0, 5), (7, 3), (0, 8)]))
        return [(129809, 6, a), (129810, 6, b)]


# --------------------------------------------------------------------------- CAN framing
def can_id(pri, pgn, src):
    return (pri << 26) | (pgn << 8) | src


class FrameWriter:
    def __init__(self, src, iface=None, dump=False):
        self.src, self.dump, self.iface = src, dump, iface
        self.fp_seq = {}
        self.sock = None
        if iface:
            self.sock = socket.socket(socket.PF_CAN, socket.SOCK_RAW, socket.CAN_RAW)
            self.sock.bind((iface,))

    def send_frame(self, cid, data):
        data = bytes(data).ljust(8, b"\xff")[:8]
        if self.sock:
            try:
                self.sock.send(struct.pack("=IB3x8s", cid | CAN_EFF_FLAG, 8, data))
            except OSError as e:
                if e.errno not in (105, 11):      # ENOBUFS / EAGAIN: bus full, drop the frame
                    raise
        if self.dump:
            print("  %s  %08X   [8]  %s" % (self.iface or "sim", cid, " ".join("%02X" % x for x in data)))

    def send_pgn(self, pgn, pri, payload):
        cid = can_id(pri, pgn, self.src)
        if len(payload) <= 8:
            self.send_frame(cid, payload)
            return
        seq = self.fp_seq.get(pgn, 0)
        self.fp_seq[pgn] = (seq + 1) % 8
        frames = [bytes([seq << 5, len(payload)]) + payload[:6]]
        rest, n = payload[6:], 1
        while rest:
            frames.append(bytes([(seq << 5) | (n & 0x1F)]) + rest[:7])
            rest, n = rest[7:], n + 1
        for f in frames:
            self.send_frame(cid, f)


# --------------------------------------------------------------------------- NMEA 0183 translation
def nmea(body):
    cs = 0
    for ch in body:
        cs ^= ord(ch)
    return "$%s*%02X\r\n" % (body, cs)


def fmt_lat(v):
    h = "N" if v >= 0 else "S"
    v = abs(v)
    return "%02d%07.4f,%s" % (int(v), (v - int(v)) * 60, h)


def fmt_lon(v):
    h = "E" if v >= 0 else "W"
    v = abs(v)
    return "%03d%07.4f,%s" % (int(v), (v - int(v)) * 60, h)


def sentences(b, which):
    now = datetime.datetime.now(datetime.timezone.utc)
    hms = now.strftime("%H%M%S") + ".%02d" % (now.microsecond // 10000)
    dmy = now.strftime("%d%m%y")
    mv = "%.1f,%s" % (abs(b.var), "E" if b.var >= 0 else "W")
    if which == "pos":
        return [
            nmea("GPGGA,%s,%s,%s,1,10,0.9,2.5,M,48.0,M,," % (hms, fmt_lat(b.lat), fmt_lon(b.lon))),
            nmea("GPRMC,%s,A,%s,%s,%.1f,%.1f,%s,%s,A" % (hms, fmt_lat(b.lat), fmt_lon(b.lon),
                                                          b.sog, b.cog, dmy, mv)),
            nmea("GPVTG,%.1f,T,%.1f,M,%.1f,N,%.1f,K,A" % (b.cog, wrap360(b.cog - b.var), b.sog, b.sog * 1.852)),
            nmea("GPZDA,%s,%02d,%02d,%04d,00,00" % (hms, now.day, now.month, now.year)),
        ]
    if which == "heading":
        return [nmea("HCHDG,%.1f,0.0,E,%s" % (b.hdg_mag, mv)), nmea("HCHDT,%.1f,T" % b.hdg_true),
                nmea("VWVHW,%.1f,T,%.1f,M,%.2f,N,%.2f,K" % (b.hdg_true, b.hdg_mag, b.stw, b.stw * 1.852))]
    if which == "wind":
        return [nmea("WIMWV,%.1f,R,%.1f,N,A" % (b.awa, b.aws)), nmea("WIMWV,%.1f,T,%.1f,N,A" % (b.twa, b.tws))]
    if which == "env":
        return [nmea("SDDPT,%.1f,0.5," % b.depth_m), nmea("WIMTW,%.1f,C" % b.water_temp_c),
                nmea("WIMDA,%.2f,I,%.4f,B,%.1f,C,%.1f,C,,,,,,,,,,," % (
                    b.pressure_hpa * 0.02953, b.pressure_hpa / 1000.0, b.air_temp_c, b.water_temp_c)),
                nmea("YXXDR,A,%.1f,D,ROLL,A,%.1f,D,PITCH" % (b.roll, b.pitch)),
                nmea("ERRSA,%.1f,A,,V" % b.rudder)]
    if which == "engine":
        return [nmea("IIRPM,E,0,%.0f,100.0,A" % b.rpm),
                nmea("IIXDR,C,%.1f,C,ENGTEMP,P,%.0f,P,ENGOIL,U,%.2f,V,ALTV,V,%.1f,L,FUELRATE,V,%.1f,P,FUEL,G,%.3f,H,ENGHRS" % (
                    b.eng_temp, b.eng_oil_kpa * 1000.0, b.eng_volts, b.fuel_lph, b.fuel_pct, b.eng_hours))]
    return []


class TcpBroadcaster:
    def __init__(self, port):
        self.clients, self.lock = [], threading.Lock()
        self.srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.srv.bind(("0.0.0.0", port))
        self.srv.listen(5)
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            c, addr = self.srv.accept()
            c.settimeout(0.5)
            print("[tcp] client connected: %s:%d" % addr, flush=True)
            with self.lock:
                self.clients.append(c)

    def send(self, text):
        data = text.encode("ascii")
        with self.lock:
            for c in list(self.clients):
                try:
                    c.sendall(data)
                except OSError:
                    self.clients.remove(c)
                    c.close()


# --------------------------------------------------------------------------- web UI / API
class Api:
    boat = env = ais = store = polars = None


def snapshot():
    b, env, ais = Api.boat, Api.env, Api.ais
    with LOCK:
        live = None
        if env.live:
            live = {k: v for k, v in env.live.items()}
            live["age_s"] = int(time.time() - live["fetched"])
        twd, tws, _, ck, ct, tide = env.targets()
        tg = ais.targets(b)
        return {
            "boat": {"lat": b.lat, "lon": b.lon, "hdg": b.hdg_mag, "hdg_true": b.hdg_true, "cog": b.cog,
                     "sog": b.sog, "stw": b.stw, "awa": b.awa, "aws": b.aws, "twd": b.twd, "tws": b.tws,
                     "depth": b.depth_m, "rudder": b.rudder, "wp": b.idx, "arrived": b.arrived, "rpm": b.rpm, "eng_temp": b.eng_temp, "fuel_pct": b.fuel_pct,
                     "cur_kn": b.cur_kn, "cur_to": b.cur_to},
            "env": {"source": Api.store.cfg["weather"]["source"], "live": live, "error": env.error},
            "ais": [{"mmsi": t["mmsi"], "name": t["name"], "cls": t["cls"], "type": t["type"], "real": t["real"],
                     "lat": t["lat"], "lon": t["lon"], "cog": t["cog"], "sog": t["sog"], "hdg": t["hdg"],
                     "intercept": t.get("intercept", False), "kind": t.get("kind"),
                     "navstatus": t.get("navstatus"), "len": t.get("len"), "beam": t.get("beam"),
                     "dest_pos": list(t["dest"]) if t.get("dest") else None,
                     "destination": t.get("destination"), "callsign": t.get("callsign"),
                     "imo": t.get("imo"), "draught": t.get("draught")} for t in tg],
            "polar": {k: v for k, v in Api.polars.status().items() if k not in ("twss", "twas")},
            "land": ais.land.status,
            "ais_status": ais.status if Api.store.cfg["ais"]["real_enabled"] else "off",
        }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path in ("/", "/index.html"):
            with open(os.path.join(HERE, "ui.html"), "rb") as f:
                self._send(200, f.read(), "text/html; charset=utf-8")
        elif path == "/api/state":
            self._send(200, snapshot())
        elif path == "/api/config":
            with LOCK:
                self._send(200, Api.store.public())
        elif path == "/api/polar":
            self._send(200, Api.polars.status())
        elif path == "/api/polar/search":
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get("q", [""])[0]
            try:
                self._send(200, polarlib.search(q))
            except OSError as e:
                self._send(502, {"error": "boatpolars.com: %s" % e})
        elif path == "/api/polar/csv":
            p = Api.polars.pol
            self._send(200 if p else 404, p.to_csv().encode() if p else {"error": "no polar"}, "text/csv; charset=utf-8")
        elif path == "/api/core/route":
            try:
                r = json.loads(Api.polars._core_json("/api/route"))
                pts = [{"name": p.get("name", ""), "lat": p["lat"], "lon": p["lon"]} for p in r.get("points", [])]
                self._send(200, {"name": r.get("name", ""), "points": pts, "active": r.get("active", 0),
                                 "core_url": Api.polars.core_url})
            except (OSError, ValueError, KeyError) as e:
                self._send(502, {"error": "cannot read the route from %s (%s)" % (Api.polars.core_url, e)})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        try:
            n = int(self.headers.get("Content-Length", 0))
            if n > 200_000:
                raise ValueError("body too large")
            body = json.loads(self.rfile.read(n) or b"{}")
            if path == "/api/config":
                restart = bool(body.pop("restart", False))
                with LOCK:
                    cur = json.loads(json.dumps(Api.store.cfg))
                    new = deep_merge(cur, body)
                    new.get("ais", {}).pop("api_key_set", None)
                    # lists are replaced wholesale by deep_merge, which is what we want for the route
                    validate_config(new)
                    Api.store.cfg = new
                    Api.store.save()
                    Api.boat.apply_route(reset=restart)
                    if new["weather"]["source"] == "live":
                        Api.env.refresh_flag.set()
                    print("[config] updated (restart=%s) route=%d points mode=%s" % (
                        restart, len(Api.boat.pts), new["route"]["mode"]), flush=True)
                    self._send(200, Api.store.public())
            elif path == "/api/polar/select":
                Api.polars.set(body.get("source", "core"), str(body.get("slug", "")))
                self._send(200, Api.polars.status())
            elif path == "/api/core/route":
                pts = [{"name": str(p.get("name") or "WPT%d" % (i + 1))[:24], "lat": float(p["lat"]), "lon": float(p["lon"])}
                       for i, p in enumerate(body.get("points", []))][:100]
                if not pts:
                    raise ValueError("no route points to send")
                for p in pts:
                    _pt([p["lat"], p["lon"]])
                try:
                    Api.polars.core_post("/api/route", {"name": str(body.get("name") or "Simulator route")[:40],
                                                        "points": pts, "active": 0})
                except OSError as e:
                    self._send(502, {"error": "cannot send the route to %s (%s)" % (Api.polars.core_url, e)})
                    return
                print("[core] sent route of %d points to %s" % (len(pts), Api.polars.core_url), flush=True)
                self._send(200, {"ok": True, "points": len(pts), "core_url": Api.polars.core_url})
            elif path == "/api/weather/refresh":
                Api.env.refresh_flag.set()
                self._send(200, {"ok": True})
            else:
                self._send(404, {"error": "not found"})
        except (ValueError, KeyError, TypeError, json.JSONDecodeError) as e:
            self._send(400, {"error": str(e)})


# --------------------------------------------------------------------------- main loop
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--can", metavar="IFACE", help="SocketCAN interface to write N2K frames to (Linux)")
    ap.add_argument("--tcp", metavar="PORT", type=int, nargs="?", const=10110, default=None,
                    help="serve NMEA 0183 over TCP")
    ap.add_argument("--web", metavar="PORT", type=int, default=8080, help="web UI port (0 = disable)")
    ap.add_argument("--config", default=os.path.join(HERE, "nmea2k_config.json"), help="config file")
    ap.add_argument("--no-land", action="store_true",
                    help="don't fetch coastline data; simulated AIS targets ignore land")
    ap.add_argument("--dump", action="store_true", help="print CAN frames to stdout (candump style)")
    ap.add_argument("--src", type=int, default=42, help="N2K source address (default 42)")
    ap.add_argument("--speedup", type=float, default=1.0, help="simulation time multiplier")
    ap.add_argument("--core-url", default="http://localhost:8090", metavar="URL",
                    help="Cook Navigator core app REST API: source of the boat polar and of routes (default %(default)s)")
    ap.add_argument("--duration", type=float, default=0, help="stop after N seconds (0 = forever)")
    args = ap.parse_args()

    store = ConfigStore(args.config)
    env = Env(store)
    polars = PolarSource(store, args.core_url)
    boat = Boat(store, env, polars)
    ais = AisManager(store, use_land=not args.no_land)
    env.pos_getter = ais.pos_getter = lambda: (boat.lat, boat.lon)
    boat.land = ais.land
    Api.boat, Api.env, Api.ais, Api.store, Api.polars = boat, env, ais, store, polars
    enc = Encoders()
    fw = FrameWriter(args.src, args.can, args.dump)
    tcp = TcpBroadcaster(args.tcp) if args.tcp else None
    if args.web:
        srv = ThreadingHTTPServer(("0.0.0.0", args.web), Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()

    n2k = [
        ("pos", 0.10, enc.pos_rapid), ("cogsog", 0.25, enc.cog_sog), ("heading", 0.10, enc.heading),
        ("wind_app", 0.10, lambda b: enc.wind(b, "apparent")),
        ("wind_tru", 0.50, lambda b: enc.wind(b, "true_boat")),
        ("wind_n", 0.50, lambda b: enc.wind(b, "true")),
        ("attitude", 0.10, enc.attitude), ("rudder", 0.10, enc.rudder), ("engine", 0.10, enc.engine), ("engine2", 1.00, enc.engine_dynamic),
        ("stw", 1.00, enc.stw), ("depth", 1.00, enc.depth), ("gnss", 1.00, enc.gnss),
        ("dirdata", 1.00, enc.direction_data), ("var", 5.00, enc.variation), ("env", 2.50, enc.environment),
    ]
    n0183 = [("pos", 1.0), ("heading", 0.5), ("wind", 0.5), ("env", 1.0), ("engine", 1.0)]
    due = {name: 0.0 for name, _, _ in n2k}
    due.update({"0183:" + n: 0.0 for n, _ in n0183})
    due["claim"] = 0.0

    print("Cook Navigator (NMEA 2000 simulator)  src=%d  can=%s  tcp=%s  web=%s  config=%s" % (
        args.src, args.can, args.tcp, args.web or None, args.config), flush=True)
    start = last = time.monotonic()
    last_report = 0.0
    try:
        while True:
            now = time.monotonic()
            dt = (now - last) * args.speedup
            last = now
            el = now - start
            if args.duration and el >= args.duration:
                break
            with LOCK:
                boat.step(dt)
                ais.step(dt, boat)

                if el >= due["claim"]:
                    pgn, pri, pl = enc.address_claim(args.src)
                    fw.send_pgn(pgn, pri, pl)
                    due["claim"] = el + 30.0
                for name, period, fn in n2k:
                    if el >= due[name]:
                        pgn, pri, pl = fn(boat)
                        fw.send_pgn(pgn, pri, pl)
                        due[name] = max(due[name] + period, el - period)

                for t in ais.targets(boat):
                    if t.get("lat") is None or t.get("lon") is None:
                        continue
                    if el >= t["tx_pos"]:
                        pgn, pri, pl = enc.ais_position(t)
                        fw.send_pgn(pgn, pri, pl)
                        t["tx_pos"] = el + (3.0 if t["cls"] == "A" else 5.0) + random.random() * 0.5
                    if el >= t["tx_static"]:
                        for pgn, pri, pl in enc.ais_static(t):
                            fw.send_pgn(pgn, pri, pl)
                        t["tx_static"] = el + 60.0 + random.random() * 5

                if tcp:
                    for name, period in n0183:
                        key = "0183:" + name
                        if el >= due[key]:
                            for s in sentences(boat, name):
                                tcp.send(s)
                            due[key] = max(due[key] + period, el - period)

                if el - last_report >= 10.0:
                    last_report = el
                    print("[%6.0fs] %.5f %.5f  HDG %5.1f  COG %5.1f  SOG %4.1fkn  STW %4.1fkn  AWA %5.1f AWS %4.1fkn  "
                          "TWD %5.1f TWS %4.1fkn  set %3.0f/%.1fkn  depth %4.1fm  wp%d/%d  ais %d" % (
                              el, boat.lat, boat.lon, boat.hdg_mag, boat.cog, boat.sog, boat.stw, boat.awa,
                              boat.aws, boat.twd, boat.tws, boat.cur_to, boat.cur_kn, boat.depth_m,
                              boat.idx, len(boat.pts) - 1, len(ais.targets(boat))), flush=True)
            time.sleep(0.01)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
