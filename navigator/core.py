#!/usr/bin/env python3
"""
Cook Navigator core.

Gathers sensor data (NMEA 0183 over TCP today - the simulator is one source),
keeps the vessel state, does the navigation maths (BTW/DTW/XTE/ETA/VMG, AIS CPA,
alarms, track log, routes, waypoints) and serves everything to web "modules":

    modules/<id>/module.json + module.js [+ module.css]     (one directory per screen)

HTTP API (JSON):
    GET  /api/state            latest snapshot          GET  /api/stream      same, as server-sent events
    GET  /api/modules          installed modules        GET  /api/history     recent sensor history
    GET  /api/track            recorded track           GET  /api/route       active route
    GET  /api/lite             /api/state without AIS/events (small, for microcontroller displays)
    GET  /api/waypoints        saved waypoints          GET  /tiles/<layer>/<z>/<x>/<y>.png   cached tile proxy
    POST /api/route            {points:[{lat,lon,name}], active}
    POST /api/route/goto|add|remove|move|active|clear         POST /api/waypoints | /api/waypoints/delete
    GET  /api/marinas?bbox=s,w,n,e   marinas/harbours (OpenStreetMap)    GET/POST /api/marinas/notes   your own marina notes
    POST /api/mob              POST /api/settings        POST /api/track/clear

Pure standard library.  Python 3.8+.
AIS sources: Open Waters (https://openwaters.io/ais/, anonymous, polled) and optionally the simulator.
"""
import argparse
import collections
import datetime
import calendar
import http.client
import json
import math
import os
import socket
import threading
import time
import urllib.error
import urllib.request
import sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))   # shared polar.py in the repo root
import history
import marinas as marinalib
import polar as polarlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, "web")
MODULES = os.path.join(HERE, "modules")
R_NM = 3440.065            # earth radius, nautical miles
STALE_S = 10.0             # sensor value older than this is reported as missing
# engine values carried in $--XDR by the simulator: transducer name -> (field, scale to the unit shown in the UI)
ENGINE_XDR = {"ENGTEMP": ("eng_temp", 1.0), "ENGOIL": ("eng_oil", 0.001), "ALTV": ("eng_volts", 1.0),
              "FUELRATE": ("fuel_rate", 1.0), "FUEL": ("fuel_pct", 1.0), "ENGHRS": ("eng_hours", 1.0)}
POS_STALE_S = 5.0

TILE_LAYERS = {
    "osm": "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    "seamark": "https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png",
    # Open Waters Seascape bathymetry: Terrarium-encoded raster DEM (512 px WebP); see https://openwaters.io/charts/seascape/
    "depth": "https://tiles.openwaters.io/seascape/{z}/{x}/{y}.webp",
    # Seascape vector tiles; the client reads the 'soundings' layer (spot depths)
    "soundings": "https://tiles.openwaters.io/seascape/{z}/{x}/{y}.pbf",
}
TILE_CT = {"depth": "image/webp", "soundings": "application/x-protobuf"}
TILE_UA = "CookNavigator/0.1 (personal chartplotter; tile cache)"


# --------------------------------------------------------------------------- maths
def wrap360(a): return a % 360.0
def wrap180(a): return (a + 180.0) % 360.0 - 180.0


def dist_nm(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R_NM * math.asin(min(1.0, math.sqrt(a)))


def bearing(lat1, lon1, lat2, lon2):
    p1, p2, dl = math.radians(lat1), math.radians(lat2), math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return wrap360(math.degrees(math.atan2(y, x)))


def xte_nm(a, b, p):
    """Cross-track distance of p from the great circle a->b; positive = right of track."""
    d13 = dist_nm(a[0], a[1], p[0], p[1]) / R_NM
    t13 = math.radians(bearing(a[0], a[1], p[0], p[1]))
    t12 = math.radians(bearing(a[0], a[1], b[0], b[1]))
    return math.asin(max(-1.0, min(1.0, math.sin(d13) * math.sin(t13 - t12)))) * R_NM


def fnum(s):
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


def parse_lat(v, h):
    x = fnum(v)
    if x is None or not h:
        return None
    d = int(x // 100)
    r = d + (x - d * 100) / 60.0
    return -r if h == "S" else r


def parse_lon(v, h):
    x = fnum(v)
    if x is None or not h:
        return None
    d = int(x // 100)
    r = d + (x - d * 100) / 60.0
    return -r if h == "W" else r


class JsonFile:
    def __init__(self, name, default):
        self.path = os.path.join(Core.data_dir, name)
        self.default = default

    def load(self):
        try:
            with open(self.path) as f:
                return json.load(f)
        except (OSError, ValueError):
            return json.loads(json.dumps(self.default))

    def save(self, obj):
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(obj, f)
        os.replace(tmp, self.path)


# --------------------------------------------------------------------------- tides & currents
class _V4HTTPS(http.client.HTTPSConnection):
    """HTTPS connection that tries IPv4 addresses before IPv6, with a short per-address connect timeout."""

    def connect(self):
        last = OSError("no address")
        for fam in (socket.AF_INET, socket.AF_INET6):
            try:
                infos = socket.getaddrinfo(self.host, self.port, fam, socket.SOCK_STREAM)
            except OSError as e:
                last = e
                continue
            for af, st, pr, _, sa in infos:
                s = socket.socket(af, st, pr)
                try:
                    s.settimeout(min(6.0, self.timeout or 6.0))
                    s.connect(sa)
                    s.settimeout(self.timeout)
                    self.sock = self._context.wrap_socket(s, server_hostname=self.host)
                    return
                except OSError as e:
                    last = e
                    s.close()
        raise last


class MarineData:
    """Tide stations + predictions and tidal currents for the chart layers.

    Tides:    Open Waters Tides API   (https://openwaters.io/api/tides/, harmonic predictions, free non-commercial)
    Currents: Open Waters Currents API stations where they exist (mainly NOAA), plus Open-Meteo Marine model
              currents on a ~9 km grid everywhere else (https://open-meteo.com/, CC BY 4.0).
    Everything is cached so the Pi makes few requests; clients ask by bounding box.
    """
    OW = "https://api.openwaters.io"
    OM = "https://marine-api.open-meteo.com/v1/marine"

    def __init__(self, ua):
        self.ua = ua
        self.lock = threading.Lock()
        self.stations = {}        # (kind, lat_cell, lon_cell) -> (ts, [station])
        self.extremes = {}        # station id -> (ts, record)
        self.cur_samples = {}     # station id -> (ts, sample)
        self.grid = {}            # (i, j) -> (ts, sample or None)
        self.wgrid = {}           # wave grid, 1/6 degree cells
        self.xgrid = {4: {}, 2: {}, 1: {}}
        self.pgrid = {}           # pressure-only grids for isobars, keyed by cells-per-degree   # weather grids: 1/4 degree, or 1/2 degree for wide views
        self.sem = threading.Semaphore(4)

    def _get(self, url, timeout=20):
        """GET JSON.  Connects over IPv4 first (some hosts publish an IPv6 address that blackholes here, which made
        urllib wait out its whole timeout) and returns as soon as the body parses as complete JSON (Open-Meteo's
        chunked response otherwise stalls until the read times out)."""
        u = urlparse(url)
        with self.sem:
            conn = _V4HTTPS(u.hostname, u.port or 443, timeout=timeout)
            try:
                conn.request("GET", u.path + ("?" + u.query if u.query else ""),
                             headers={"User-Agent": self.ua, "Accept": "application/json"})
                r = conn.getresponse()
                if r.status >= 400:
                    raise OSError("HTTP %d from %s" % (r.status, u.hostname))
                buf = b""
                while True:
                    chunk = r.read1(65536)
                    if not chunk:
                        break
                    buf += chunk
                    if buf.rstrip()[-1:] in (b"}", b"]"):
                        try:
                            return json.loads(buf)
                        except ValueError:
                            pass
                return json.loads(buf)
            finally:
                conn.close()

    @staticmethod
    def _bbox(q):
        minlon, minlat, maxlon, maxlat = [float(v) for v in q.split(",")]
        if not (-90 <= minlat <= maxlat <= 90 and -180 <= minlon <= maxlon <= 180):
            raise ValueError("bad bbox")
        return minlon, minlat, maxlon, maxlat

    def _stations_in(self, kind, bb, limit):
        """Stations of kind 'tides'|'currents' inside bb, fetched per 1-degree cell and cached 12 h."""
        minlon, minlat, maxlon, maxlat = bb
        out, now = {}, time.time()
        for la in range(int(math.floor(minlat)), int(math.floor(maxlat)) + 1):
            for lo in range(int(math.floor(minlon)), int(math.floor(maxlon)) + 1):
                key = (kind, la, lo)
                hit = self.stations.get(key)
                if not hit or now - hit[0] > 12 * 3600:
                    try:
                        d = self._get("%s/%s/stations?bbox=%d,%d,%d,%d&maxResults=100" % (self.OW, kind, lo, la, lo + 1, la + 1))
                        hit = (now, [x for x in d if x.get("predictions")] if isinstance(d, list) else [])
                    except (OSError, ValueError):
                        hit = (now - 11 * 3600, hit[1] if hit else [])       # retry in an hour
                    self.stations[key] = hit
                for st in hit[1]:
                    if minlon <= st["longitude"] <= maxlon and minlat <= st["latitude"] <= maxlat:
                        out[st["id"]] = st
        cx, cy = (minlon + maxlon) / 2, (minlat + maxlat) / 2
        return sorted(out.values(), key=lambda st: (st["longitude"] - cx) ** 2 + (st["latitude"] - cy) ** 2)[:limit]

    def tides(self, q):
        out, now = [], time.time()
        for st in self._stations_in("tides", self._bbox(q), 12):
            hit = self.extremes.get(st["id"])
            if not hit or now - hit[0] > 3 * 3600:
                iso = lambda t: datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                try:
                    src, _, sid = st["id"].partition("/")
                    d = self._get("%s/tides/stations/%s/%s/extremes?start=%s&end=%s" % (
                        self.OW, src, sid, iso(now - 86400), iso(now + 4 * 86400)))
                    hit = (now, {"datum": d.get("datum"), "units": d.get("units"),
                                 "extremes": [{"t": e["time"], "h": round(e["level"], 2), "high": bool(e.get("high"))}
                                              for e in d.get("extremes", [])],
                                 "credit": (d.get("station", {}).get("source", {}).get("name") or "")})
                except (OSError, ValueError, KeyError):
                    continue
                self.extremes[st["id"]] = hit
            out.append({"id": st["id"], "name": st["name"], "lat": st["latitude"], "lon": st["longitude"],
                        "type": st.get("type"), **hit[1]})
        return out

    def _stream_sample(self, st):
        now = time.time()
        hit = self.cur_samples.get(st["id"])
        if not hit or now - hit[0] > 600:
            iso = lambda t: datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            src, _, sid = st["id"].partition("/")
            d = self._get("%s/currents/stations/%s/%s/timeline?start=%s&end=%s" % (
                self.OW, src, sid, iso(now - 600), iso(now + 3600)))
            pts = d.get("timeline") or []
            if not pts:
                return None
            def tt(p):
                return datetime.datetime.fromisoformat(p["time"].replace("Z", "+00:00")).timestamp()
            p = min(pts, key=lambda p: abs(tt(p) - now))
            dr = p.get("direction")
            if dr is None:
                dr = d.get("floodDirection") if p.get("speed", 0) >= 0 else d.get("ebbDirection")
            hit = (now, {"kn": round(p.get("magnitude", abs(p.get("speed", 0))), 2), "dir": dr,
                         "phase": "flood" if p.get("speed", 0) >= 0 else "ebb"})
            self.cur_samples[st["id"]] = hit
        return hit[1]

    def currents(self, q):
        bb = self._bbox(q)
        minlon, minlat, maxlon, maxlat = bb
        stations = []
        for st in self._stations_in("currents", bb, 14):
            try:
                smp = self._stream_sample(st)
            except (OSError, ValueError, KeyError):
                continue
            if smp and smp["dir"] is not None:
                stations.append({"id": st["id"], "name": st["name"], "lat": st["latitude"], "lon": st["longitude"], **smp})
        # model grid (cells are 1/12 degree, queried at their centres)
        cells, now = [], time.time()
        for i in range(int(math.floor(minlat * 12)), int(math.floor(maxlat * 12)) + 1):
            for j in range(int(math.floor(minlon * 12)), int(math.floor(maxlon * 12)) + 1):
                cells.append((i, j))
        if len(cells) > 220:
            raise ValueError("area too large for the current grid; zoom in")
        todo = [c for c in cells if c not in self.grid or now - self.grid[c][0] > 1800]
        for k in range(0, len(todo), 40):
            chunk = todo[k:k + 40]
            la = ",".join("%.4f" % ((i + 0.5) / 12) for i, _ in chunk)
            lo = ",".join("%.4f" % ((j + 0.5) / 12) for _, j in chunk)
            try:
                d = self._get("%s?latitude=%s&longitude=%s&current=ocean_current_velocity,ocean_current_direction"
                              "&timezone=UTC" % (self.OM, la, lo))
            except (OSError, ValueError):
                break
            for c, r in zip(chunk, d if isinstance(d, list) else [d]):
                cur = r.get("current") or {}
                v, dr = cur.get("ocean_current_velocity"), cur.get("ocean_current_direction")
                self.grid[c] = (now, {"lat": r.get("latitude"), "lon": r.get("longitude"), "kn": round(v / 1.852, 2),
                                      "dir": dr} if v is not None and dr is not None else None)
        model = [self.grid[c][1] for c in cells if c in self.grid and self.grid[c][1]]
        return {"stations": stations, "model": model}

    FORECAST_H = 73   # hours of forecast kept per cell (now .. +72 h)

    def _fc_grid(self, url, store, res, fields, bb, ttl, cap=200):
        """Hourly Open-Meteo forecast for every 1/res degree cell in bb, cached per cell.  Returns the cell keys."""
        minlon, minlat, maxlon, maxlat = bb
        cells, now = [], time.time()
        for i in range(int(math.floor(minlat * res)), int(math.floor(maxlat * res)) + 1):
            for j in range(int(math.floor(minlon * res)), int(math.floor(maxlon * res)) + 1):
                cells.append((i, j))
        if len(cells) > cap:
            raise ValueError("area too large for the forecast grid; zoom in")
        todo = [c for c in cells if c not in store or now - store[c][0] > ttl]
        for k in range(0, len(todo), 25 if cap <= 200 else 50):
            chunk = todo[k:k + (25 if cap <= 200 else 50)]
            la = ",".join("%.4f" % ((i + 0.5) / res) for i, _ in chunk)
            lo = ",".join("%.4f" % ((j + 0.5) / res) for _, j in chunk)
            try:
                d = self._get("%s?latitude=%s&longitude=%s&hourly=%s&forecast_hours=%d&wind_speed_unit=kn&timezone=UTC"
                              % (url, la, lo, fields, self.FORECAST_H))
            except (OSError, ValueError):
                break
            for c, r in zip(chunk, d if isinstance(d, list) else [d]):
                h = r.get("hourly") or {}
                store[c] = (now, h if h.get("time") else None)
        return cells

    @staticmethod
    def _at(h, t):
        """Index of the forecast hour t hours from now in a cell's hourly block."""
        t0 = calendar.timegm(time.strptime(h["time"][0], "%Y-%m-%dT%H:%M"))
        idx = int(round((time.time() - t0) / 3600.0)) + t
        return max(0, min(len(h["time"]) - 1, idx))

    def _fc(self, q, url, store, res, fields, ttl, build, cap=200):
        qs = q.split("&")
        bb = self._bbox(qs[0])
        kv = dict(x.split("=", 1) for x in qs[1:] if "=" in x)
        if isinstance(res, tuple):   # finest grid that keeps the view within the cell budget
            for res in res:
                if (int(math.floor(bb[3] * res)) - int(math.floor(bb[1] * res)) + 2) * (int(math.floor(bb[2] * res)) - int(math.floor(bb[0] * res)) + 2) <= cap:
                    break
            store = store.setdefault(res, {})
        try:
            hrs = max(0, min(self.FORECAST_H - 1, int(kv.get("t", 0))))
        except ValueError:
            hrs = 0
        cells = self._fc_grid(url, store, res, fields, bb, ttl, cap)
        out, when = [], None
        for c in cells:
            h = store.get(c, (0, None))[1]
            if not h:
                continue
            i = self._at(h, hrs)
            when = h["time"][i]
            v = build(c, h, i, res)
            if v:
                out.append(v)
        return {"time": when, "items": out, "res": res}

    def waves(self, q):
        """Open-Meteo wave model, 1/6 degree grid: height, period, direction (coming FROM), swell.  q = bbox[&t=hours]"""
        def build(c, h, i, res):
            g = lambda k: (h.get(k) or [None] * (i + 1))[i]
            if g("wave_height") is None:
                return None
            return {"lat": (c[0] + 0.5) / 6, "lon": (c[1] + 0.5) / 6, "hs": g("wave_height"), "dir": g("wave_direction"),
                    "tp": g("wave_period"), "sw": g("swell_wave_height"), "swdir": g("swell_wave_direction"),
                    "swtp": g("swell_wave_period"), "ww": g("wind_wave_height")}
        return self._fc(q, self.OM, self.wgrid, 6, "wave_height,wave_direction,wave_period,swell_wave_height,"
                        "swell_wave_direction,swell_wave_period,wind_wave_height", 1800, build)

    def pressure(self, q):
        """Mean sea level pressure only, on the coarsest grid that covers the view (for isobars)."""
        def build(c, h, i, res):
            v = (h.get("pressure_msl") or [None] * (i + 1))[i]
            return None if v is None else {"lat": (c[0] + 0.5) / res, "lon": (c[1] + 0.5) / res, "hpa": v}
        return self._fc(q, "https://api.open-meteo.com/v1/forecast", self.pgrid, (1, 0.5, 0.25, 0.125), "pressure_msl", 3600, build, 300)

    def weather(self, q):
        """Open-Meteo forecast, 1/4 degree grid: wind (kn), gusts, pressure, temperature, cloud, rain, visibility."""
        def build(c, h, i, res):
            g = lambda k: (h.get(k) or [None] * (i + 1))[i]
            if g("wind_speed_10m") is None:
                return None
            return {"lat": (c[0] + 0.5) / res, "lon": (c[1] + 0.5) / res, "kn": g("wind_speed_10m"), "dir": g("wind_direction_10m"),
                    "gust": g("wind_gusts_10m"), "hpa": g("pressure_msl"), "t": g("temperature_2m"), "cloud": g("cloud_cover"),
                    "rain": g("precipitation"), "vis": g("visibility"), "code": g("weather_code")}
        return self._fc(q, "https://api.open-meteo.com/v1/forecast", self.xgrid, (4, 2, 1), "wind_speed_10m,wind_direction_10m,"
                        "wind_gusts_10m,pressure_msl,temperature_2m,cloud_cover,precipitation,visibility,weather_code", 1800, build)


# --------------------------------------------------------------------------- core
class Core:
    data_dir = os.path.join(HERE, "data")

    DEFAULT_SETTINGS = {"arrival_nm": 0.05, "depth_alarm_m": 2.0, "xte_alarm_nm": 0.25,
                        "ais_cpa_nm": 0.5, "ais_tcpa_min": 20.0, "damping_s": 4.0}

    def __init__(self, args):
        os.makedirs(self.data_dir, exist_ok=True)
        self.args = args
        self.lock = threading.RLock()
        self.cond = threading.Condition()
        self.seq = 0
        self.payload = b"{}"
        self.lite = b"{}"
        self.f = {}                                   # sensor key -> (value, monotonic ts)
        self.src = {"nmea0183": {"connected": False, "sentences": 0, "last": 0.0,
                                 "host": "%s:%d" % (args.nmea_host, args.nmea_port)}}
        self._file = {n: JsonFile(n + ".json", d) for n, d in
                      (("settings", self.DEFAULT_SETTINGS), ("route", {"name": "", "points": [], "active": 0}),
                       ("waypoints", []), ("track", {"pts": [], "trip_nm": 0.0}), ("marina_notes", {}))}
        self.settings = dict(self.DEFAULT_SETTINGS, **self._file["settings"].load())
        self.polar, self._polar_mt = polarlib.load_active()
        r = self._file["route"].load()
        self.route = {"name": r.get("name", ""), "points": r.get("points", []), "active": r.get("active", 0)}
        self.origin = None                            # (lat, lon) start of the active leg
        self.arrived = False
        self.waypoints = self._file["waypoints"].load()
        t = self._file["track"].load()
        self.track, self.trip_nm = t.get("pts", []), t.get("trip_nm", 0.0)
        self.route_rev = self.wpt_rev = self.track_rev = 1
        self.events = collections.deque(maxlen=6)
        self.event_id = 0
        self.hist = collections.deque(maxlen=900)     # 1 sample / 2 s = 30 min
        self.ais_src = {"sim": {}, "openwaters": {}}      # per-source targets, merged in ais_list()
        self.ais_status = {}
        self.ais_attr = {}
        if args.sim_http:
            self.ais_status["sim"] = "waiting"
        if args.openwaters:
            self.ais_status["openwaters"] = "waiting for position"
        self.nav = {"active": False}
        self.alarms = []
        self.last_hist = 0.0
        self.started = time.time()
        self.marine = MarineData(args.ua)
        self.marinas = marinalib.Marinas(args.ua, self.data_dir, os.path.join(HERE, "marinas_seed.json"))
        self.marina_notes = self._file["marina_notes"].load()      # marina id -> {name, lat, lon, vhf, text, user}
        self.history = history.History(args) if args.history else None
        self.alarm_seen = set()

    # ---- sensor store
    def put(self, key, val):
        if val is not None:
            self.f[key] = (val, time.monotonic())

    def get(self, key, maxage=STALE_S):
        v = self.f.get(key)
        if v and time.monotonic() - v[1] <= maxage:
            return v[0]
        return None

    def event(self, text, level="info"):
        self.event_id += 1
        self.events.append({"id": self.event_id, "t": time.time(), "text": text, "level": level})
        if getattr(self, "history", None):
            self.history.event(time.time(), level, text)

    # ---- NMEA 0183 ingest
    def feed(self, line):
        line = line.strip()
        if not line.startswith("$") or len(line) < 8:
            return
        body, _, cs = line[1:].partition("*")
        if cs:
            calc = 0
            for ch in body:
                calc ^= ord(ch)
            try:
                if calc != int(cs[:2], 16):
                    return
            except ValueError:
                return
        f = body.split(",")
        typ = f[0][-3:]
        with self.lock:
            self.src["nmea0183"]["sentences"] += 1
            self.src["nmea0183"]["last"] = time.time()
            fn = getattr(self, "_s_" + typ, None)
            if fn:
                try:
                    fn(f[1:])
                except (IndexError, ValueError):
                    pass

    def _pos(self, lat, lon):
        if lat is not None and lon is not None:
            self.put("lat", lat)
            self.put("lon", lon)

    def _s_GGA(self, f):
        if f[5] not in ("", "0"):
            self._pos(parse_lat(f[1], f[2]), parse_lon(f[3], f[4]))
            self.put("sats", int(f[6] or 0))
            self.put("hdop", fnum(f[7]))
            self.put("fix", int(f[5]))

    def _s_RMC(self, f):
        if f[1] != "A":
            return
        self._pos(parse_lat(f[2], f[3]), parse_lon(f[4], f[5]))
        self.put("sog", fnum(f[6]))
        self.put("cog", fnum(f[7]))
        if f[9]:
            v = fnum(f[9])
            if v is not None:
                self.put("var", -v if f[10] == "W" else v)
        if len(f[0]) >= 6 and len(f[8]) == 6:
            try:
                self.put("utc", datetime.datetime(2000 + int(f[8][4:6]), int(f[8][2:4]), int(f[8][0:2]),
                                                  int(f[0][0:2]), int(f[0][2:4]), int(f[0][4:6]),
                                                  tzinfo=datetime.timezone.utc).timestamp())
            except ValueError:
                pass

    def _s_VTG(self, f):
        self.put("cog", fnum(f[0]))
        self.put("sog", fnum(f[4]))

    def _s_HDG(self, f):
        self.put("hdg_mag", fnum(f[0]))

    def _s_HDT(self, f):
        self.put("hdg_true", fnum(f[0]))

    def _s_HDM(self, f):
        self.put("hdg_mag", fnum(f[0]))

    def _s_VHW(self, f):
        self.put("stw", fnum(f[4]))

    def _s_MWV(self, f):
        a, s = fnum(f[0]), fnum(f[2])
        if a is None or s is None or f[4] != "A":
            return
        if f[3] == "M":
            s /= 1.94384
        elif f[3] == "K":
            s /= 1.852
        a = wrap180(a)
        if f[1] == "R":
            self.put("awa", a)
            self.put("aws", s)
        else:
            self.put("twa", a)
            self.put("tws", s)

    def _s_DPT(self, f):
        self.put("depth", fnum(f[0]))

    def _s_DBT(self, f):
        self.put("depth", fnum(f[2]))

    def _s_MTW(self, f):
        self.put("water_temp", fnum(f[0]))

    def _s_MDA(self, f):
        bar = fnum(f[2])
        if bar is not None:
            self.put("pressure", bar * 1000.0)
        self.put("air_temp", fnum(f[4]))

    def _s_XDR(self, f):
        for i in range(0, len(f) - 3, 4):
            name, v = f[i + 3].upper(), fnum(f[i + 1])
            if name == "ROLL":
                self.put("roll", v)
            elif name == "PITCH":
                self.put("pitch", v)
            elif name in ENGINE_XDR and v is not None:      # engine data carried in XDR (name -> key, scale)
                self.put(ENGINE_XDR[name][0], v * ENGINE_XDR[name][1])

    def _s_RPM(self, f):                                  # $--RPM,E,<n>,<rpm>,<pitch %>,A
        if len(f) > 2 and f[0] == "E" and (f[4:5] != ["V"]):
            self.put("rpm", fnum(f[2]))

    def _s_RSA(self, f):
        self.put("rudder", fnum(f[0]))

    # ---- NMEA source thread
    def nmea_thread(self):
        host, port = self.args.nmea_host, self.args.nmea_port
        while True:
            try:
                with socket.create_connection((host, port), timeout=5) as s:
                    s.settimeout(5)
                    self.src["nmea0183"]["connected"] = True
                    self.event("NMEA source connected (%s:%d)" % (host, port))
                    buf = b""
                    while True:
                        d = s.recv(4096)
                        if not d:
                            break
                        buf += d
                        *lines, buf = buf.split(b"\n")
                        for ln in lines:
                            self.feed(ln.decode("ascii", "ignore"))
            except OSError:
                pass
            if self.src["nmea0183"]["connected"]:
                self.event("NMEA source lost", "warn")
            self.src["nmea0183"]["connected"] = False
            time.sleep(2)

    # ---- AIS (temporary: polled from the simulator's HTTP API until a real AIS feed exists)
    def ais_thread(self):
        url = self.args.sim_http.rstrip("/") + "/api/state"
        while True:
            try:
                with urllib.request.urlopen(url, timeout=4) as r:
                    st = json.load(r)
                now = time.time()
                with self.lock:
                    for t in st.get("ais", []):
                        self.ais_src["sim"][t["mmsi"]] = dict(t, seen=now, real=False)
                    self.ais_status["sim"] = "ok"
            except (OSError, ValueError):
                self.ais_status["sim"] = "waiting"
            time.sleep(2)

    # ---- AIS from Open Waters (https://openwaters.io/ais/): anonymous GeoJSON snapshot of an area, polled
    def ow_thread(self):
        base, a = self.args.openwaters_url.rstrip("/"), self.args
        while True:
            wait = 15
            pos = self._pos_now()
            if pos is None:
                time.sleep(3)
                continue
            dlat = a.openwaters_radius / 60.0
            dlon = dlat / max(0.1, math.cos(math.radians(pos[0])))
            url = "%s/v1/vessels?bbox=%.4f,%.4f,%.4f,%.4f&max_age=30m" % (
                base, pos[0] - dlat, pos[1] - dlon, pos[0] + dlat, pos[1] + dlon)
            try:
                req = urllib.request.Request(url, headers={"User-Agent": a.ua, "Accept": "application/geo+json"})
                with urllib.request.urlopen(req, timeout=25) as r:
                    data = json.load(r)
                targets = {}
                for ft in data.get("features", []):
                    p = ft.get("properties") or {}
                    if p.get("kind") != "vessel":                # skip base stations / aids to navigation
                        continue
                    try:
                        lon, lat = ft["geometry"]["coordinates"][:2]
                        seen = datetime.datetime.fromisoformat(p["seen"].replace("Z", "+00:00")).timestamp()
                        mmsi = int(p["mmsi"])
                    except (KeyError, TypeError, ValueError):
                        continue
                    hdg = p.get("heading")
                    targets[mmsi] = {
                        "mmsi": mmsi, "name": (p.get("name") or "").strip(), "cls": None, "type": p.get("type") or 0,
                        "lat": lat, "lon": lon, "cog": p.get("cog"), "sog": p.get("sog"),
                        "hdg": hdg if hdg is not None and hdg < 360 else None,
                        "navstatus": p.get("nav_status"), "len": p.get("length"), "beam": p.get("beam"),
                        "draught": p.get("draught"), "callsign": p.get("callsign"), "imo": p.get("imo"),
                        "destination": (p.get("destination") or "").strip() or None, "eta_text": p.get("eta"),
                        "flag": p.get("flag"), "source": p.get("source"), "real": True, "seen": seen,
                        "reported": seen}
                with self.lock:
                    self.ais_src["openwaters"] = targets
                    self.ais_attr = data.get("attribution") or {}
                    self.ais_status["openwaters"] = "ok (%d)" % len(targets)
            except urllib.error.HTTPError as e:
                if e.code == 429:
                    wait = max(wait, int(e.headers.get("Retry-After") or 60))
                self.ais_status["openwaters"] = "error: HTTP %d" % e.code
            except (OSError, ValueError) as e:
                self.ais_status["openwaters"] = "error: %s" % str(e)[:60]
            time.sleep(wait)

    def ais_list(self, lat, lon, sog, cog):
        out, now = [], time.time()
        sim = self.ais_src["sim"]
        for m in list(sim):
            if now - sim[m]["seen"] > 60:
                del sim[m]
        merged = dict(self.ais_src["openwaters"])
        merged.update(sim)                                  # simulator targets win on a duplicate MMSI
        for m, t in merged.items():
            age = now - t["seen"]
            if age > 1800 or (t.get("real") and age > 600 and (t.get("sog") or 0) > 0.5):
                continue                                    # too old to trust a moving vessel's position
            o = {k: t.get(k) for k in ("mmsi", "name", "cls", "type", "lat", "lon", "cog", "sog", "hdg", "kind",
                                       "navstatus", "len", "beam", "dest_pos", "destination", "callsign", "imo",
                                       "draught", "real", "flag", "eta_text", "source")}
            if t.get("real") and age > 2 and (t.get("sog") or 0) > 0.3 and t.get("cog") is not None and o["lat"] is not None:
                a = min(age, 600.0)                         # dead-reckon forward from the last report
                dd, c = t["sog"] * a / 3600.0, math.radians(t["cog"])
                o["lat"] = t["lat"] + dd * math.cos(c) / 60.0
                o["lon"] = t["lon"] + dd * math.sin(c) / (60.0 * max(0.1, math.cos(math.radians(t["lat"]))))
            t = dict(t, lat=o["lat"], lon=o["lon"])
            o["age"] = round(age, 1)
            o["range"] = o["brg"] = o["cpa"] = o["tcpa"] = o["pass"] = None
            o["level"] = 0
            if lat is not None and t.get("lat") is not None:
                o["range"] = dist_nm(lat, lon, t["lat"], t["lon"])
                o["brg"] = bearing(lat, lon, t["lat"], t["lon"])
                kx = math.cos(math.radians(lat)) * 60.0
                rx, ry = (t["lon"] - lon) * kx, (t["lat"] - lat) * 60.0
                def vel(s, c):
                    s, c = (s or 0) / 60.0, math.radians(c or 0)
                    return s * math.sin(c), s * math.cos(c)
                tx, ty = vel(t.get("sog"), t.get("cog"))
                ox, oy = vel(sog or 0, cog or 0)
                vx, vy = tx - ox, ty - oy
                vv = vx * vx + vy * vy
                if vv > 1e-9:
                    tc = -(rx * vx + ry * vy) / vv
                    if tc > 0:
                        o["tcpa"] = tc
                        cx, cy = rx + vx * tc, ry + vy * tc           # target relative to us at closest approach
                        o["cpa"] = math.hypot(cx, cy)
                        if o["cpa"] > 1e-4 and (sog or 0) > 0.3:
                            rel = wrap180(math.degrees(math.atan2(cx, cy)) - (cog or 0))
                            o["pass"] = ("ahead" if abs(rel) < 90 else "astern") + (" to port" if rel < 0 else " to starboard")
                if o["cpa"] is None:
                    o["cpa"] = o["range"]
                s = self.settings
                if o["tcpa"] is not None and o["tcpa"] < s["ais_tcpa_min"]:
                    if o["cpa"] < s["ais_cpa_nm"] * 0.4 and o["tcpa"] < s["ais_tcpa_min"] / 2:
                        o["level"] = 2
                    elif o["cpa"] < s["ais_cpa_nm"]:
                        o["level"] = 1
            out.append(o)
        out.sort(key=lambda o: (-o["level"], o["range"] if o["range"] is not None else 1e9))
        out = out[:80]                                     # keep the stream light in busy waters
        for o in out:
            for k in ("lat", "lon"):
                if o[k] is not None:
                    o[k] = round(o[k], 5)
            for k in ("range", "brg", "cpa", "tcpa", "cog", "sog"):
                if o.get(k) is not None:
                    o[k] = round(o[k], 3)
        return out

    # ---- routes / waypoints
    def _new_id(self):
        return os.urandom(4).hex()

    def _clean_pt(self, p, default_name):
        lat, lon = float(p["lat"]), float(p["lon"])
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            raise ValueError("position out of range")
        return {"id": p.get("id") or self._new_id(), "name": str(p.get("name") or default_name)[:24],
                "lat": lat, "lon": lon}

    def _pos_now(self):
        lat, lon = self.get("lat", POS_STALE_S), self.get("lon", POS_STALE_S)
        return (lat, lon) if lat is not None and lon is not None else None

    def _set_active(self, idx):
        pts = self.route["points"]
        self.route["active"] = max(0, min(idx, len(pts) - 1)) if pts else 0
        i = self.route["active"]
        self.origin = (pts[i - 1]["lat"], pts[i - 1]["lon"]) if i > 0 else self._pos_now()
        self.arrived = False

    def _route_changed(self):
        self.route_rev += 1
        self._file["route"].save(self.route)

    def api_route_set(self, body):
        with self.lock:
            pts = [self._clean_pt(p, "WPT%d" % (i + 1)) for i, p in enumerate(body.get("points", []))][:200]
            self.route = {"name": str(body.get("name", ""))[:40], "points": pts, "active": 0}
            self._set_active(int(body.get("active", 0)))
            self._route_changed()

    def api_goto(self, body):
        with self.lock:
            self.route = {"name": "", "points": [self._clean_pt(body, "GOTO")], "active": 0}
            self._set_active(0)
            self._route_changed()
            self.event("Going to %s" % self.route["points"][0]["name"])

    def api_route_add(self, body):
        with self.lock:
            pts = self.route["points"]
            if len(pts) >= 200:
                raise ValueError("route full")
            pts.append(self._clean_pt(body, "WPT%d" % (len(pts) + 1)))
            if len(pts) == 1:
                self._set_active(0)
            self._route_changed()

    def api_route_remove(self, body):
        with self.lock:
            pts, act = self.route["points"], self.route["active"]
            idx = next((i for i, p in enumerate(pts) if p["id"] == body.get("id")), None)
            if idx is None:
                raise ValueError("no such route point")
            del pts[idx]
            self._set_active(act - 1 if idx < act else act)
            self._route_changed()

    def api_route_move(self, body):
        with self.lock:
            lat, lon = float(body["lat"]), float(body["lon"])
            if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                raise ValueError("position out of range")
            p = next((p for p in self.route["points"] if p["id"] == body.get("id")), None)
            if p is None:
                raise ValueError("no such route point")
            p["lat"], p["lon"] = lat, lon
            self._set_active(self.route["active"])
            self._route_changed()

    def api_wpt_move(self, body):
        with self.lock:
            lat, lon = float(body["lat"]), float(body["lon"])
            if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                raise ValueError("position out of range")
            w = next((w for w in self.waypoints if w["id"] == body.get("id")), None)
            if w is None:
                raise ValueError("no such waypoint")
            w["lat"], w["lon"] = lat, lon
            self.wpt_rev += 1
            self._file["waypoints"].save(self.waypoints)

    def api_route_active(self, body):
        with self.lock:
            self._set_active(int(body["index"]))
            self._route_changed()

    def api_route_clear(self, body=None):
        with self.lock:
            self.route = {"name": "", "points": [], "active": 0}
            self.origin, self.arrived = None, False
            self._route_changed()

    def api_wpt_add(self, body):
        with self.lock:
            w = self._clean_pt(body, "WPT")
            w["mob"] = bool(body.get("mob"))
            self.waypoints.append(w)
            self.wpt_rev += 1
            self._file["waypoints"].save(self.waypoints)
            return w

    def api_wpt_delete(self, body):
        with self.lock:
            self.waypoints = [w for w in self.waypoints if w["id"] != body.get("id")]
            self.wpt_rev += 1
            self._file["waypoints"].save(self.waypoints)

    def api_marina_note(self, body):
        """Save the user's own notes for a marina (OSM id, or a user-made one 'u...').  Empty text and VHF removes it."""
        mid = str(body.get("id") or "")[:40]
        if not mid:
            raise ValueError("id required")
        text, vhf = str(body.get("text") or "").strip()[:4000], str(body.get("vhf") or "").strip()[:60]
        with self.lock:
            if not text and not vhf and not (mid.startswith("u") and body.get("keep")):
                self.marina_notes.pop(mid, None)
            else:
                old = self.marina_notes.get(mid, {})
                n = {"name": str(body.get("name") or old.get("name") or "Marina")[:80], "text": text, "vhf": vhf, "t": int(time.time())}
                lat, lon = fnum(body.get("lat", old.get("lat"))), fnum(body.get("lon", old.get("lon")))
                if lat is not None and lon is not None:
                    n["lat"], n["lon"] = round(lat, 5), round(lon, 5)
                if mid.startswith("u"):
                    n["user"] = True
                self.marina_notes[mid] = n
            self._file["marina_notes"].save(self.marina_notes)
            return self.marina_notes

    def api_mob(self, body=None):
        with self.lock:
            pos = self._pos_now()
            if not pos:
                raise ValueError("no position fix")
            t = datetime.datetime.now().strftime("%H:%M")
            w = self.api_wpt_add({"lat": pos[0], "lon": pos[1], "name": "MOB " + t, "mob": True})
            self.api_goto(w)
            self.event("MAN OVERBOARD marked at %s" % t, "danger")

    def api_settings(self, body):
        with self.lock:
            for k, v in body.items():
                if k in self.DEFAULT_SETTINGS:
                    v = float(v)
                    if v < 0 or v > 1e4:
                        raise ValueError("bad value for " + k)
                    self.settings[k] = v
            self._file["settings"].save(self.settings)

    def api_polar_select(self, body):
        """Look the boat up on boatpolars.com, store its polar CSV and make it the active polar (the simulator follows)."""
        try:
            pol = polarlib.fetch_boat(str(body.get("slug", "")))
        except OSError as e:
            raise ValueError("boatpolars.com: %s" % e)
        polarlib.set_active(pol)
        self.polar, self._polar_mt = polarlib.load_active()
        self.event("Boat polar set to %s" % pol.name)
        return {"name": pol.name}

    def api_track_clear(self, body=None):
        with self.lock:
            self.track, self.trip_nm = [], 0.0
            self.track_rev += 1
            self._file["track"].save({"pts": [], "trip_nm": 0.0})

    # ---- periodic work
    SMOOTH_LIN = ("sog", "stw", "aws", "tws")
    SMOOTH_ANG = ("awa", "twa")

    def damp(self, d):
        """Instrument damping: time-based exponential smoothing of speeds and wind (angles via sin/cos) so noisy
        sensors read steadily.  tau = settings.damping_s seconds, 0 turns it off."""
        tau = float(self.settings.get("damping_s", 0) or 0)
        now = time.monotonic()
        st = self.__dict__.setdefault("_sm", {})
        for k in self.SMOOTH_LIN + self.SMOOTH_ANG:
            v = d.get(k)
            if v is None or tau <= 0:
                st.pop(k, None)
                continue
            old = st.get(k)
            if old is None or now - old[2] > 3.0:               # first value, or the sensor went quiet: restart
                st[k] = (v, 0.0, now) if k in self.SMOOTH_LIN else (math.sin(math.radians(v)), math.cos(math.radians(v)), now)
            else:
                a = 1.0 - math.exp(-(now - old[2]) / tau)
                if k in self.SMOOTH_LIN:
                    st[k] = (old[0] + (v - old[0]) * a, 0.0, now)
                else:
                    r = math.radians(v)
                    st[k] = (old[0] + (math.sin(r) - old[0]) * a, old[1] + (math.cos(r) - old[1]) * a, now)
            o = st[k]
            d[k] = o[0] if k in self.SMOOTH_LIN else math.degrees(math.atan2(o[0], o[1]))

    def derived(self):
        g = self.get
        d = {k: g(k, POS_STALE_S if k in ("lat", "lon", "sog", "cog") else STALE_S) for k in
             ("lat", "lon", "sog", "cog", "hdg_mag", "hdg_true", "stw", "awa", "aws", "twa", "tws",
              "depth", "water_temp", "air_temp", "pressure", "roll", "pitch", "rudder", "var", "sats",
              "rpm", "eng_temp", "eng_oil", "eng_volts", "fuel_rate", "fuel_pct", "eng_hours",
              "hdop", "fix", "utc")}
        self.damp(d)
        if d["hdg_true"] is None and d["hdg_mag"] is not None and d["var"] is not None:
            d["hdg_true"] = wrap360(d["hdg_mag"] + d["var"])
        if d["hdg_mag"] is None and d["hdg_true"] is not None and d["var"] is not None:
            d["hdg_mag"] = wrap360(d["hdg_true"] - d["var"])
        # true wind from apparent when no true wind sentence is arriving
        if d["twa"] is None and None not in (d["awa"], d["aws"], d["stw"]):
            ar = math.radians(d["awa"])
            x, y = d["aws"] * math.cos(ar) - d["stw"], d["aws"] * math.sin(ar)
            d["tws"], d["twa"] = math.hypot(x, y), math.degrees(math.atan2(y, x))
        d["twd"] = wrap360(d["hdg_true"] + d["twa"]) if None not in (d["hdg_true"], d["twa"]) else None
        d["vmg_wind"] = d["stw"] * math.cos(math.radians(d["twa"])) if None not in (d["stw"], d["twa"]) else None
        return d

    def _passed_to(self, pts, i, pos, d):
        """If the boat is moving away from the active waypoint and is on a later leg of the route (within 0.25 nm of it),
        return that leg's end index: the boat has passed the waypoints in between without 'arriving' at them (e.g. the
        route was set while the boat was already part-way along it).  Otherwise None."""
        sog, cog = d["sog"], d["cog"]
        if i >= len(pts) - 1 or sog is None or cog is None or sog < 0.5:
            return None
        if abs(wrap180(cog - bearing(pos[0], pos[1], pts[i]["lat"], pts[i]["lon"]))) <= 90.0:
            return None                                        # still closing on the active mark
        cl = math.cos(math.radians(pos[0]))
        best = None
        for k in range(i, len(pts) - 1):                       # leg k runs pts[k] -> pts[k + 1]
            ax, ay = (pts[k]["lon"] - pos[1]) * 60 * cl, (pts[k]["lat"] - pos[0]) * 60
            bx, by = (pts[k + 1]["lon"] - pos[1]) * 60 * cl, (pts[k + 1]["lat"] - pos[0]) * 60
            dx, dy = bx - ax, by - ay
            L2 = dx * dx + dy * dy
            t = 0.0 if L2 == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / L2))
            dist = math.hypot(ax + t * dx, ay + t * dy)
            if dist < 0.25 and (best is None or dist < best[0]):
                best = (dist, k + 1)
        return best[1] if best and best[1] > i else None

    def compute_nav(self, d):
        pts, i = self.route["points"], self.route["active"]
        pos = (d["lat"], d["lon"]) if d["lat"] is not None else None
        if pos and pts and i < len(pts):
            k = self._passed_to(pts, i, pos, d)
            if k is not None:                                  # the boat has moved on along the route: skip what it passed
                self.event("Passed %s, now heading for %s" % (pts[k - 1]["name"], pts[k]["name"]))
                self._set_active(k)
                self._route_changed()
                i = self.route["active"]
        nav = {"active": bool(pts and i < len(pts)), "idx": i, "arrived": self.arrived}
        if not nav["active"]:
            return nav
        wp = pts[i]
        nav["wp"] = wp
        nav["from"] = {"lat": self.origin[0], "lon": self.origin[1]} if self.origin else None
        if not pos:
            return nav
        if self.origin is None:
            self.origin = pos
        nav["dtw"] = dist_nm(pos[0], pos[1], wp["lat"], wp["lon"])
        nav["btw"] = bearing(pos[0], pos[1], wp["lat"], wp["lon"])
        if dist_nm(self.origin[0], self.origin[1], wp["lat"], wp["lon"]) > 0.01:
            nav["xte"] = xte_nm(self.origin, (wp["lat"], wp["lon"]), pos)
        sog, cog = d["sog"], d["cog"]
        vmg = sog * math.cos(math.radians(wrap180(cog - nav["btw"]))) if None not in (sog, cog) else None
        nav["vmg_wp"] = vmg
        rem = nav["dtw"] + sum(dist_nm(pts[k]["lat"], pts[k]["lon"], pts[k + 1]["lat"], pts[k + 1]["lon"])
                               for k in range(i, len(pts) - 1))
        nav["route_dtw"] = rem
        # TTG / ETA from a smoothed speed towards the mark (the instantaneous VMG swings about while beating, tacking or
        # turning and would blank the figures); if the boat is not making ground towards it, estimate from SOG instead
        now = time.time()
        if getattr(self, "_vmg_leg", None) != (i, wp["lat"], wp["lon"]):
            self._vmg_leg, self._vmg_s, self._sog_s, self._vmg_t = (i, wp["lat"], wp["lon"]), None, None, now
        dtv = max(0.0, min(now - self._vmg_t, 5.0)); self._vmg_t = now
        a = 1.0 - math.exp(-dtv / 30.0)
        if vmg is not None:
            self._vmg_s = vmg if self._vmg_s is None else self._vmg_s + (vmg - self._vmg_s) * a
        if sog is not None:
            self._sog_s = sog if self._sog_s is None else self._sog_s + (sog - self._sog_s) * a
        spd, est = None, False
        if self._vmg_s is not None and self._vmg_s > 0.2:
            spd = self._vmg_s
        elif self._sog_s is not None and self._sog_s > 0.5:
            spd, est = self._sog_s, True
        if spd is not None and nav["dtw"] / spd < 99:
            nav["ttg"] = nav["dtw"] / spd * 3600
            nav["eta"] = now + nav["ttg"]
            nav["route_ttg"] = rem / spd * 3600
            nav["route_eta"] = now + nav["route_ttg"]
            nav["ttg_est"] = est
        if not self.arrived and nav["dtw"] < self.settings["arrival_nm"]:
            if i < len(pts) - 1:
                self.event("Arrived at %s, next: %s" % (wp["name"], pts[i + 1]["name"]))
                self._set_active(i + 1)
                self._route_changed()
            else:
                self.arrived = True
                nav["arrived"] = True
                self.event("Arrived at %s" % wp["name"])
        return nav

    def compute_alarms(self, d, nav, ais):
        out, s = [], self.settings
        if d["lat"] is None:
            out.append({"id": "gps", "level": "warn", "text": "NO GPS POSITION"})
        if d["depth"] is not None and s["depth_alarm_m"] > 0 and d["depth"] < s["depth_alarm_m"]:
            out.append({"id": "depth", "level": "danger", "text": "SHALLOW WATER  %.1f m" % d["depth"]})
        if nav.get("xte") is not None and s["xte_alarm_nm"] > 0 and abs(nav["xte"]) > s["xte_alarm_nm"] \
                and not nav["arrived"]:
            out.append({"id": "xte", "level": "warn", "text": "OFF COURSE  XTE %.2f nm" % abs(nav["xte"])})
        for t in ais:
            if t["level"]:
                out.append({"id": "ais%s" % t["mmsi"], "level": "danger" if t["level"] == 2 else "warn",
                            "text": "AIS %s  CPA %.2f nm in %.0f min" % (t["name"] or t["mmsi"], t["cpa"], t["tcpa"])})
        return out

    def tick(self):
        with self.lock:
            now = time.time()
            d = self.derived()
            nav = self.compute_nav(d)
            ais = self.ais_list(d["lat"], d["lon"], d["sog"], d["cog"])
            alarms = self.compute_alarms(d, nav, ais)
            if d["lat"] is not None:
                last = self.track[-1] if self.track else None
                if last is None or dist_nm(last[0], last[1], d["lat"], d["lon"]) > 0.005:   # ~10 m
                    if last is not None:
                        self.trip_nm += dist_nm(last[0], last[1], d["lat"], d["lon"])
                    self.track.append([round(d["lat"], 6), round(d["lon"], 6)])
                    if len(self.track) > 20000:
                        del self.track[:2000]
                        self.track_rev += 1
            if self.history:
                self.history.offer(now, d)
                ids = {a["id"] for a in alarms}
                for a in alarms:       # log each alarm when it first appears
                    if a["id"] not in self.alarm_seen:
                        self.history.event(now, "alarm" if a["level"] == "danger" else "warn", a["text"])
                self.alarm_seen = ids
            if now - self.last_hist >= 2.0:
                self.last_hist = now
                self.hist.append({"t": now, **{k: d[k] for k in ("sog", "stw", "depth", "tws", "twd", "awa", "aws")}})
            n = self.src["nmea0183"]
            if polarlib.active_mtime() != self._polar_mt:
                self.polar, self._polar_mt = polarlib.load_active()
            pc = self.polar.compare(d["tws"], d["twa"], d["stw"]) if self.polar else None
            snap = {
                "t": now, "d": d, "nav": nav, "alarms": alarms, "ais": ais, "events": list(self.events),
                "trip_nm": self.trip_nm, "settings": self.settings, "polar": pc,
                "rev": {"route": self.route_rev, "wpt": self.wpt_rev, "track": self.track_rev},
                "src": {"nmea0183": {"connected": n["connected"], "host": n["host"], "sentences": n["sentences"],
                                      "age": round(now - n["last"], 1) if n["last"] else None},
                        "ais": "  ".join("%s: %s" % kv for kv in self.ais_status.items()) or "off",
                        "ais_attr": self.ais_attr},
            }
            payload = json.dumps(snap, separators=(",", ":")).encode()
            # small copy for tiny clients (e.g. the ESP32 instrument display): no AIS list, events or source info
            lite = json.dumps({"t": now, "d": d, "nav": nav, "alarms": alarms[:3], "trip_nm": self.trip_nm,
                               "settings": self.settings, "polar": pc}, separators=(",", ":")).encode()
        with self.cond:
            self.seq += 1
            self.payload = payload
            self.lite = lite
            self.cond.notify_all()

    def run_forever(self):
        threading.Thread(target=self.nmea_thread, daemon=True).start()
        if self.args.sim_http:
            threading.Thread(target=self.ais_thread, daemon=True).start()
        if self.args.openwaters:
            threading.Thread(target=self.ow_thread, daemon=True).start()
        last_save = time.time()
        while True:
            t0 = time.time()
            try:
                self.tick()
            except Exception as e:                       # keep the hub alive whatever a sensor sends
                print("[core] tick error: %r" % e, flush=True)
            if time.time() - last_save > 60:
                last_save = time.time()
                self.save_track()
            time.sleep(max(0.01, 0.2 - (time.time() - t0)))

    def save_track(self):
        with self.lock:
            self._file["track"].save({"pts": self.track, "trip_nm": self.trip_nm})


# --------------------------------------------------------------------------- HTTP
MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml",
        ".png": "image/png", ".ico": "image/x-icon"}
TILE_SEM = threading.Semaphore(4)


def safe_join(root, rel):
    p = os.path.realpath(os.path.join(root, rel))
    return p if p == os.path.realpath(root) or p.startswith(os.path.realpath(root) + os.sep) else None


class Handler(BaseHTTPRequestHandler):
    core = None
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json", cache="no-store"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        self.wfile.write(data)

    def _file(self, path):
        if not path or not os.path.isfile(path):
            return self._send(404, {"error": "not found"})
        with open(path, "rb") as f:
            self._send(200, f.read(), MIME.get(os.path.splitext(path)[1], "application/octet-stream"))

    def do_GET(self):
        c, path = self.core, urlparse(self.path).path
        q = {k: unquote(v) for k, v in (kv.split("=", 1) for kv in urlparse(self.path).query.split("&") if "=" in kv)}
        if path in ("/", "/index.html"):
            self._file(os.path.join(WEB, "shell.html"))
        elif path.startswith("/static/"):
            self._file(safe_join(WEB, path[8:]))
        elif path.startswith("/modules/"):
            self._file(safe_join(MODULES, path[9:]))
        elif path == "/api/state":
            self._send(200, c.payload)
        elif path == "/api/lite":
            self._send(200, c.lite)
        elif path == "/api/stream":
            self._stream()
        elif path == "/api/modules":
            self._send(200, self._modules())
        elif path == "/api/route":
            with c.lock:
                self._send(200, c.route)
        elif path == "/api/waypoints":
            with c.lock:
                self._send(200, c.waypoints)
        elif path == "/api/track":
            with c.lock:
                self._send(200, {"pts": c.track[-int(q.get("n", 5000)):], "trip_nm": c.trip_nm})
        elif path == "/api/history":
            with c.lock:
                self._send(200, list(c.hist))
        elif path == "/api/history/export" and c.history:
            try:
                self._send(200, c.history.export_csv(q), "text/csv")
            except ValueError as e:
                self._send(400, {"error": str(e)})
            except OSError as e:
                self._send(503, {"error": str(e)})
        elif path.startswith("/api/history/"):
            h = c.history
            fn = {"status": "status", "series": "series", "track": "track", "stats": "stats", "events": "events_in",
                  "days": "days"}.get(path[13:])
            if not fn:
                self._send(404, {"error": "not found"})
            elif h is None:
                self._send(200 if fn == "status" else 503, {"enabled": False, "connected": False, "fields": [],
                                                            "error": "history logging is disabled (--no-history)"})
            else:
                try:
                    self._send(200, getattr(h, fn)(q))
                except ValueError as e:
                    self._send(400, {"error": str(e)})
                except OSError as e:
                    self._send(503, {"error": str(e)})
        elif path.startswith("/api/polar"):
            self._polar(path, q)
        elif path.startswith("/tiles/"):
            self._tile(path[7:])
        elif path == "/api/marinas/notes":
            self._send(200, c.marina_notes)
        elif path == "/api/marinas":
            try:
                self._send(200, c.marinas.query(q.get("bbox", "").replace("%2C", ",")))
            except ValueError as e:
                self._send(400, {"error": str(e)})
        elif path in ("/api/tides", "/api/currents", "/api/waves", "/api/weather", "/api/pressure"):
            try:
                fn = {"/api/tides": c.marine.tides, "/api/currents": c.marine.currents, "/api/waves": c.marine.waves, "/api/weather": c.marine.weather, "/api/pressure": c.marine.pressure}[path]
                self._send(200, fn(q.get("bbox", "").replace("%2C", ",") + ("&t=" + q["t"] if q.get("t") else "")))
            except ValueError as e:
                self._send(400, {"error": str(e)})
            except OSError as e:
                self._send(502, {"error": "upstream: %s" % e})
        else:
            self._send(404, {"error": "not found"})

    def _polar(self, path, q):
        p = self.core.polar
        try:
            if path == "/api/polar/search":
                self._send(200, polarlib.search(q.get("q", "")))
            elif p is None:
                self._send(404, {"error": "no polar loaded"})
            elif path == "/api/polar":
                self._send(200, p.to_json())
            elif path == "/api/polar/csv":
                self._send(200, p.to_csv().encode(), "text/csv; charset=utf-8")
            elif path == "/api/polar/curves":
                ws = [float(x) for x in q.get("tws", "").split(",") if x][:12]
                self._send(200, {"%g" % w: p.curve(w) for w in ws})
            else:
                self._send(404, {"error": "not found"})
        except ValueError as e:
            self._send(400, {"error": str(e)})
        except OSError as e:
            self._send(502, {"error": "boatpolars.com: %s" % e})

    def _modules(self):
        out = []
        for name in sorted(os.listdir(MODULES)) if os.path.isdir(MODULES) else []:
            try:
                with open(os.path.join(MODULES, name, "module.json")) as f:
                    m = json.load(f)
                m["id"] = name
                m["css"] = os.path.isfile(os.path.join(MODULES, name, "module.css"))
                out.append(m)
            except (OSError, ValueError):
                pass
        return sorted(out, key=lambda m: m.get("order", 99))

    def _stream(self):
        c = self.core
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        last = 0
        try:
            while True:
                with c.cond:
                    c.cond.wait_for(lambda: c.seq != last, timeout=10)
                    seq, payload = c.seq, c.payload
                if seq == last:
                    self.wfile.write(b": ping\n\n")
                else:
                    last = seq
                    self.wfile.write(b"data: " + payload + b"\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            return

    def _tile(self, rest):
        try:
            layer, z, x, y = rest.split("/")
            z, x, y = int(z), int(x), int(y[:-4] if y.endswith(".png") else y)
            if layer not in TILE_LAYERS or not (0 <= z <= 19) or not (0 <= x < 2 ** z) or not (0 <= y < 2 ** z):
                raise ValueError
        except ValueError:
            return self._send(404, {"error": "bad tile"})
        ct = TILE_CT.get(layer, "image/png")
        cache = os.path.join(Core.data_dir, "tiles", layer, str(z), str(x), "%d.png" % y)
        if os.path.isfile(cache) and time.time() - os.path.getmtime(cache) < 30 * 86400:
            if os.path.getsize(cache) == 0:
                return self._send(404, b"", ct, "max-age=86400")
            return self._send(200, open(cache, "rb").read(), ct, "max-age=86400")
        data, missing = None, False
        with TILE_SEM:
            try:
                req = urllib.request.Request(TILE_LAYERS[layer].format(z=z, x=x, y=y), headers={"User-Agent": TILE_UA})
                with urllib.request.urlopen(req, timeout=10) as r:
                    data = r.read()
            except urllib.error.HTTPError as e:
                missing = e.code == 404
            except OSError:
                pass
        if data is None and not missing and os.path.isfile(cache) and os.path.getsize(cache):
            data = open(cache, "rb").read()                  # offline: stale tile beats no tile
        if data is not None or missing:
            os.makedirs(os.path.dirname(cache), exist_ok=True)
            with open(cache + ".tmp", "wb") as f:
                f.write(data or b"")
            os.replace(cache + ".tmp", cache)
        if data:
            return self._send(200, data, ct, "max-age=86400")
        self._send(404, b"", ct, "max-age=60")

    POST = {"/api/route": "api_route_set", "/api/route/goto": "api_goto", "/api/route/add": "api_route_add",
            "/api/route/remove": "api_route_remove", "/api/route/move": "api_route_move", "/api/waypoints/move": "api_wpt_move", "/api/route/active": "api_route_active",
            "/api/route/clear": "api_route_clear", "/api/waypoints": "api_wpt_add",
            "/api/waypoints/delete": "api_wpt_delete", "/api/marinas/notes": "api_marina_note", "/api/mob": "api_mob", "/api/settings": "api_settings",
            "/api/track/clear": "api_track_clear", "/api/polar/select": "api_polar_select"}

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            n = int(self.headers.get("Content-Length", 0))
            if n > 200_000:
                raise ValueError("body too large")
            body = json.loads(self.rfile.read(n) or b"{}")
            fn = self.POST.get(path)
            if not fn:
                return self._send(404, {"error": "not found"})
            res = getattr(self.core, fn)(body)
            self._send(200, res if isinstance(res, (dict, list)) else {"ok": True})
        except (ValueError, KeyError, TypeError) as e:
            self._send(400, {"error": str(e)})


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--nmea-host", default="127.0.0.1", help="NMEA 0183 TCP source host (default: simulator)")
    ap.add_argument("--nmea-port", type=int, default=10110, help="NMEA 0183 TCP source port")
    ap.add_argument("--sim-http", metavar="URL", default="",
                    help="simulator web API, used only for simulated AIS targets (e.g. http://127.0.0.1:8080)")
    ap.add_argument("--no-openwaters", dest="openwaters", action="store_false",
                    help="disable the Open Waters AIS source (https://openwaters.io/ais/)")
    ap.add_argument("--openwaters-url", default="https://ais.openwaters.io", help="Open Waters AIS API base URL")
    ap.add_argument("--openwaters-radius", type=float, default=15.0, metavar="NM",
                    help="AIS query box half-size around the boat, nautical miles (default 15)")
    ap.add_argument("--ua", default="CookNavigator/0.1 (personal chartplotter)",
                    help="User-Agent for Open Waters; their policy asks for app, version and a contact URL/email")
    ap.add_argument("--web", type=int, default=8090, help="UI port (default 8090)")
    ap.add_argument("--no-history", dest="history", action="store_false", help="do not log to MariaDB")
    ap.add_argument("--db-socket", default=os.path.join(Core.data_dir, "mariadb.sock"), help="MariaDB unix socket (see db.sh)")
    ap.add_argument("--db-host", default="", help="MariaDB host (TCP) instead of the socket")
    ap.add_argument("--db-port", type=int, default=3306)
    ap.add_argument("--db-user", default="cooknav")
    ap.add_argument("--db-pass", default="")
    ap.add_argument("--db-name", default="cooknav")
    ap.add_argument("--db-interval", type=int, default=5, metavar="S", help="seconds between logged samples (default 5)")
    ap.add_argument("--db-retain-days", type=int, default=365, help="delete history older than this (0 = keep forever)")
    ap.add_argument("--data", default=Core.data_dir, help="directory for track/route/tile cache")
    args = ap.parse_args()
    Core.data_dir = os.path.abspath(args.data)
    core = Core(args)
    Handler.core = core
    srv = ThreadingHTTPServer(("0.0.0.0", args.web), Handler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    print("Cook Navigator core  nmea=%s:%d  ais=%s  ui=http://localhost:%d/" % (
        args.nmea_host, args.nmea_port,
        ",".join(n for n, on in (("openwaters", args.openwaters), ("sim", args.sim_http)) if on) or "off",
        args.web), flush=True)
    try:
        core.run_forever()
    except KeyboardInterrupt:
        core.save_track()


if __name__ == "__main__":
    main()
