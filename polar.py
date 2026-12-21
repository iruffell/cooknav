"""Boat polars for Cook Navigator (shared by the simulator and the navigator core).

A polar gives the speed a boat can reach for every true wind speed (TWS) and true wind angle (TWA).  This module
parses/writes polar CSV files (";"-separated, TWA down the side and TWS across the top, the usual .pol layout),
interpolates them, finds the best VMG angles, and looks boats up on boatpolars.com (ORC certificate data).

Pure standard library.
"""
import bisect
import json
import math
import os
import re
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
POLAR_DIR = os.path.join(HERE, "polars")
ACTIVE = os.path.join(POLAR_DIR, "active.json")        # {"slug", "name", "csv"}: written by the core, read by both
DEFAULT_CSV = os.path.join(POLAR_DIR, "first-407.csv")
SITE = "https://www.boatpolars.com"
UA = "CookNavigator/0.1 (personal chartplotter)"


def _cr(p0, p1, p2, p3, t):
    """Catmull-Rom between p1 and p2, kept inside their range so it never overshoots."""
    t2, t3 = t * t, t * t * t
    v = 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
    return max(min(p1, p2), min(max(p1, p2), v))


class Polar:
    def __init__(self, twss, rows, name="", slug="", meta=None):
        """twss: ascending wind speeds (kn); rows: {twa: [speed per tws]} for 0 < twa < 180 (kn)."""
        if not twss or not rows:
            raise ValueError("empty polar")
        self.name, self.slug, self.meta = name, slug, meta or {}
        self.twss = [float(x) for x in twss]
        angles = sorted(rows)
        self.twas = [float(a) for a in angles]
        self.rows = {float(a): [max(0.0, float(v)) for v in rows[a]] for a in angles}
        # grid with 0 and 180 added so every angle is covered
        a0, a1 = self.twas[0], self.twas[-1]
        self._a = [0.0] + self.twas + [180.0]
        z = [0.0] * len(self.twss)
        last = self.rows[a1]
        self._g = [z] + [self.rows[a] for a in self.twas] + [[v * 0.78 for v in last]]
        self._best = {}

    # ---- lookup
    def _col(self, ci, twa):
        a, g = self._a, self._g
        j = max(1, min(len(a) - 1, bisect.bisect_right(a, twa)))
        i = j - 1
        t = (twa - a[i]) / (a[j] - a[i])
        p0 = g[max(0, i - 1)][ci] if i > 0 else g[i][ci]
        p3 = g[min(len(a) - 1, j + 1)][ci] if j < len(a) - 1 else g[j][ci]
        return _cr(p0, g[i][ci], g[j][ci], p3, t)

    def speed(self, tws, twa):
        """Boat speed (kn) for true wind speed tws (kn) and angle twa (degrees, any sign / wrap)."""
        twa = abs((twa + 180.0) % 360.0 - 180.0)
        ws = self.twss
        if tws <= 0:
            return 0.0
        if tws <= ws[0]:
            return self._col(0, twa) * tws / ws[0]
        if tws >= ws[-1]:
            return self._col(len(ws) - 1, twa)
        j = bisect.bisect_right(ws, tws)
        i = j - 1
        f = (tws - ws[i]) / (ws[j] - ws[i])
        return self._col(i, twa) * (1 - f) + self._col(j, twa) * f

    def best(self, tws):
        """Optimal VMG: {"up": (twa, speed, vmg), "down": (twa, speed, vmg)} at this wind speed."""
        key = round(tws * 2) / 2.0
        if key in self._best:
            return self._best[key]
        up = dn = (0.0, 0.0, 0.0)
        # only angles the table really covers (no extrapolation closer to the wind than its tightest angle, which
        # would make the boat point impossibly high), in 0.5 degree steps
        lo, hi = int(math.ceil(self.twas[0] * 2)), int(self.twas[-1] * 2)
        for k in range(lo, max(lo, hi) + 1):
            a = k / 2.0
            s = self.speed(key, a)
            c = s * math.cos(math.radians(a))
            if c > up[2]:
                up = (a, s, c)
            if -c > dn[2]:
                dn = (a, s, -c)
        self._best[key] = {"up": up, "down": dn}
        return self._best[key]

    def curve(self, tws, step=2.0):
        n = int(180 / step)
        return [[round(i * step, 1), round(self.speed(tws, i * step), 3)] for i in range(n + 1)]

    def compare(self, tws, twa, stw):
        """Current performance against the polar: target speed, percentage, VMG against optimum VMG."""
        if None in (tws, twa, stw):
            return None
        a = abs((twa + 180.0) % 360.0 - 180.0)
        tgt = self.speed(tws, a)
        b = self.best(tws)
        up = a < 90.0
        o = b["up"] if up else b["down"]
        vmg = stw * math.cos(math.radians(a)) * (1 if up else -1)
        tvmg = tgt * math.cos(math.radians(a)) * (1 if up else -1)
        return {"tws": tws, "twa": a, "stw": stw, "target": tgt, "pct": (stw / tgt * 100.0) if tgt > 0.2 else None,
                "mode": "up" if up else "down", "vmg": vmg, "vmg_target": tvmg,
                "opt_angle": o[0], "opt_speed": o[1], "opt_vmg": o[2],
                "vmg_pct": (vmg / o[2] * 100.0) if o[2] > 0.2 else None,
                "beat": {"twa": b["up"][0], "speed": b["up"][1], "vmg": b["up"][2]},
                "run": {"twa": b["down"][0], "speed": b["down"][1], "vmg": b["down"][2]}}

    # ---- (de)serialise
    def to_csv(self):
        lines = ["twa/tws;" + ";".join(_n(w) for w in self.twss)]
        for a in self.twas:
            lines.append(_n(a) + ";" + ";".join("%.2f" % v for v in self.rows[a]))
        return "\n".join(lines) + "\n"

    def to_json(self):
        return {"name": self.name, "slug": self.slug, "meta": self.meta, "twss": self.twss, "twas": self.twas,
                "table": [self.rows[a] for a in self.twas]}


def _n(x):
    return str(int(x)) if float(x).is_integer() else str(x)


def parse_csv(text, name="", slug="", meta=None):
    """Parse a polar CSV: first row = wind speeds, first column = wind angles; ';' ',' tab or space separated."""
    rows = [ln.strip() for ln in text.replace("\r", "").split("\n") if ln.strip() and not ln.lstrip().startswith("#")]
    if len(rows) < 3:
        raise ValueError("polar CSV needs a header row and at least two angle rows")
    sep = ";" if ";" in rows[0] else "\t" if "\t" in rows[0] else "," if "," in rows[0] else None
    split = (lambda s: [x.strip() for x in s.split(sep)]) if sep else (lambda s: s.split())
    head = split(rows[0])
    twss = []
    for x in head[1:]:
        try:
            twss.append(float(x))
        except ValueError:
            raise ValueError("bad wind speed header %r" % x)
    out = {}
    for r in rows[1:]:
        c = split(r)
        try:
            a = float(c[0])
            vals = [float(x) if x not in ("", "-") else 0.0 for x in c[1:1 + len(twss)]]
        except ValueError:
            raise ValueError("bad polar row %r" % r[:40])
        if len(vals) < len(twss):
            vals += [vals[-1] if vals else 0.0] * (len(twss) - len(vals))
        if 0 < a < 180:
            out[a] = vals
    if twss != sorted(twss) or len(set(twss)) != len(twss):
        raise ValueError("wind speeds must increase")
    return Polar(twss, out, name, slug, meta)


def load_file(path, name="", slug=""):
    with open(path, encoding="utf-8") as f:
        return parse_csv(f.read(), name, slug)


def load_active():
    """The polar selected in the core's settings (polars/active.json), else the bundled default.  -> (Polar, mtime)."""
    try:
        with open(ACTIVE) as f:
            a = json.load(f)
        p = os.path.join(POLAR_DIR, os.path.basename(a["csv"]))
        meta = {}
        if os.path.exists(p[:-4] + ".json"):
            meta = json.load(open(p[:-4] + ".json")).get("meta", {})
        pol = load_file(p, a.get("name", ""), a.get("slug", ""))
        pol.meta = meta
        return pol, os.path.getmtime(ACTIVE)
    except (OSError, ValueError, KeyError):
        pass
    try:
        pol = load_file(DEFAULT_CSV, "First 40.7", "first-407")
        pol.meta = {"loa": "11.92", "type": "Racer/Cruiser", "source": "ORC VPP (boatpolars.com)", "url": SITE + "/boats/first-407"}
        return pol, 0.0
    except (OSError, ValueError):
        return None, 0.0


def active_mtime():
    try:
        return os.path.getmtime(ACTIVE)
    except OSError:
        return 0.0


def save_polar(pol):
    """Save pol under polars/<slug>.csv (+ .json) without making it the active polar.  -> slug"""
    slug = re.sub(r"[^a-z0-9-]", "", pol.slug.lower()) or "custom"
    os.makedirs(POLAR_DIR, exist_ok=True)
    with open(os.path.join(POLAR_DIR, slug + ".csv"), "w", encoding="utf-8") as f:
        f.write(pol.to_csv())
    with open(os.path.join(POLAR_DIR, slug + ".json"), "w", encoding="utf-8") as f:
        json.dump({"name": pol.name, "slug": slug, "meta": pol.meta}, f)
    return slug


def set_active(pol):
    """Save pol and make it the active polar for the core (and a simulator on the same machine)."""
    slug = save_polar(pol)
    tmp = ACTIVE + ".tmp"
    with open(tmp, "w") as f:
        json.dump({"slug": slug, "name": pol.name, "csv": slug + ".csv"}, f)
    os.replace(tmp, ACTIVE)
    return slug


# --------------------------------------------------------------------------- boatpolars.com lookup
_cache = {"t": 0.0, "boats": []}


def _get(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return r.read(8_000_000).decode("utf-8", "replace")


def boat_list():
    """All boats on boatpolars.com: [{slug, name, loa, type}] (cached for a day)."""
    if _cache["boats"] and time.time() - _cache["t"] < 86400:
        return _cache["boats"]
    h = _get(SITE + "/boats")
    out, seen = [], set()
    for m in re.finditer(r'href="/boats/([a-z0-9-]+)"><div><h3[^>]*>([^<]+)</h3><p[^>]*>([\d.]+)<!-- -->m(?: • <!-- -->([^<]*))?', h):
        slug = m.group(1)
        if slug in seen or slug == "compare":
            continue
        seen.add(slug)
        out.append({"slug": slug, "name": _unhtml(m.group(2)), "loa": float(m.group(3)), "type": _unhtml(m.group(4) or "")})
    if not out:
        raise OSError("boatpolars.com list format changed")
    _cache.update(t=time.time(), boats=out)
    return out


def _unhtml(s):
    return s.replace("&amp;", "&").replace("&#x27;", "'").replace("&quot;", '"').strip()


def search(q, limit=30):
    toks = [t for t in re.split(r"[\s_-]+", q.lower()) if t]
    norm = lambda s: re.sub(r"[^a-z0-9]", "", s.lower())
    res = []
    for b in boat_list():
        hay = norm(b["name"] + b["slug"])
        if all(norm(t) in hay for t in toks):
            res.append(b)
    return res[:limit]


def fetch_boat(slug):
    """Download one boat's polar from its boatpolars.com page -> Polar."""
    if not re.fullmatch(r"[a-z0-9-]{1,80}", slug or ""):
        raise ValueError("bad boat id")
    h = _get(SITE + "/boats/" + slug).replace('\\"', '"')
    i = h.find('"polars":[')
    if i < 0:
        raise ValueError("no polar data on that page")
    j, depth = i + 9, 0
    for k in range(j, len(h)):
        c = h[k]
        depth += c == "["
        depth -= c == "]"
        if depth == 0:
            break
    pts = json.loads(h[j:k + 1])
    pre, post = h[max(0, i - 600):i], h[k:k + 1500]
    pick = lambda rx, s: (re.findall(rx, s) or [None])[-1]
    name = pick(r'"(?:name|boat)":"([^"]+)"', pre)
    if not name:
        name = next((b["name"] for b in boat_list() if b["slug"] == slug), slug)
    meta = {"loa": pick(r'"loa":([\d.]+)', pre), "type": pick(r'"type":"([^"]*)"', pre),
            "source": pick(r'"source":"([^"]*)"', post), "url": SITE + "/boats/" + slug}
    twss = sorted({p["tws"] for p in pts})
    rows = {}
    for p in pts:
        rows.setdefault(float(p["twa"]), {})[p["tws"]] = float(p["speed"])
    table = {a: [r.get(w, 0.0) for w in twss] for a, r in rows.items()}
    return Polar(twss, table, _unhtml(name), slug, meta)
