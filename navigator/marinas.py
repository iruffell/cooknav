"""Marinas and harbours from OpenStreetMap (Overpass API), cached on disk in 0.5 degree cells.

OSM carries marina positions and, where mappers have added them, VHF channel, phone, website and facilities.  It does
not hold approach instructions: those are kept as the user's own notes (see Core.marina_notes).  Data (c) OpenStreetMap
contributors, ODbL.  Not for navigation.
"""
import json
import math
import os
import threading
import time
import urllib.parse
import urllib.request

OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]
CELL = 0.5                      # degrees
TTL = 7 * 86400                 # a marina rarely changes; refresh each block once a week (stale data is shown while it refreshes)
MAX_CELLS = 12                  # more than this and the view is too wide to be useful

# tag -> facility label (value is shown when it is more than a plain yes)
FACILITIES = [("fuel", "Fuel"), ("water", "Water"), ("electricity", "Electricity"), ("power_supply", "Electricity"),
              ("toilets", "Toilets"), ("shower", "Showers"), ("laundry", "Laundry"), ("internet_access", "Wi-Fi"),
              ("sanitary_dump_station", "Pump-out"), ("boat_lift", "Boat lift"), ("slipway", "Slipway"),
              ("crane", "Crane"), ("restaurant", "Restaurant"), ("chandlery", "Chandlery"), ("repair", "Repairs")]
VHF_KEYS = ["vhf", "contact:vhf", "radio:vhf", "vhf_channel", "marina:vhf", "seamark:radio_station:channel",
            "seamark:calling-in_point:channel", "communication:vhf", "seamark:harbour:channel"]


def _first(tags, keys):
    for k in keys:
        v = tags.get(k)
        if v:
            return v
    return None


def _item(el):
    tags = el.get("tags") or {}
    lat = el.get("lat", (el.get("center") or {}).get("lat"))
    lon = el.get("lon", (el.get("center") or {}).get("lon"))
    b = el.get("bounds")                                  # exports made with "out geom" / "out bb" carry bounds, not a centre
    if (lat is None or lon is None) and b:
        lat, lon = (b["minlat"] + b["maxlat"]) / 2, (b["minlon"] + b["maxlon"]) / 2
    if lat is None or lon is None:
        return None
    fac = []
    for k, label in FACILITIES:
        v = tags.get(k)
        if v and v not in ("no", "none") and label not in fac:
            fac.append(label)
    cats = tags.get("seamark:small_craft_facility:category", "")
    for c, label in (("fuel", "Fuel"), ("water", "Water"), ("electricity", "Electricity"), ("toilets", "Toilets"),
                     ("showers", "Showers"), ("pump-out", "Pump-out"), ("visitors_berth", "Visitor berths")):
        if c in cats and label not in fac:
            fac.append(label)
    visitors = _first(tags, ["capacity:visitor", "capacity:visitors", "berths:visitor", "visitor_berths"])
    kind = "marina" if tags.get("leisure") == "marina" else "harbour"
    return {
        "id": el["type"][0] + str(el["id"]),
        "name": tags.get("name") or tags.get("seamark:name") or ("Marina" if kind == "marina" else "Harbour"),
        "lat": round(lat, 5), "lon": round(lon, 5), "kind": kind,
        "vhf": _first(tags, VHF_KEYS),
        "phone": _first(tags, ["phone", "contact:phone", "contact:mobile"]),
        "web": _first(tags, ["website", "contact:website", "url"]),
        "email": _first(tags, ["email", "contact:email"]),
        "operator": tags.get("operator"),
        "berths": tags.get("capacity") or tags.get("berths"),
        "visitors": visitors,
        "fac": fac,
        "desc": _first(tags, ["description", "note", "seamark:information"]),
        "access": tags.get("access") if tags.get("access") not in (None, "yes", "permissive") else None,
    }


def _dedupe(items):
    """A marina is often mapped as an area plus a harbour node: keep the entry with most detail per name and place."""
    out = []
    for it in sorted(items, key=lambda i: -sum(1 for v in i.values() if v)):
        if any(o["name"].lower() == it["name"].lower() and abs(o["lat"] - it["lat"]) < 0.02 and abs(o["lon"] - it["lon"]) < 0.03
               for o in out):
            continue
        out.append(it)
    return out


def from_overpass(data):
    """Overpass JSON (as exported from overpass-turbo.eu or the API) -> de-duplicated marina items."""
    return _dedupe([i for i in map(_item, data.get("elements", [])) if i])


class Marinas:
    def __init__(self, ua, data_dir, seed=None):
        self.seed = []                                   # shipped/imported marinas: always shown, no Overpass round trip
        try:
            if seed:
                with open(seed) as f:
                    self.seed = json.load(f)
        except (OSError, ValueError):
            pass
        self.ua = ua
        self.dir = os.path.join(data_dir, "marinas")
        os.makedirs(self.dir, exist_ok=True)
        self.mem = {}            # (i, j) -> (ts, [items])
        self.busy = set()
        self.fail = {}           # (i, j) -> ts of last failure
        self.lock = threading.Lock()

    def _path(self, c):
        return os.path.join(self.dir, "%d_%d.json" % c)

    def _load(self, c):
        if c in self.mem:
            return self.mem[c]
        try:
            with open(self._path(c)) as f:
                d = json.load(f)
            self.mem[c] = (d["ts"], d["items"])
            return self.mem[c]
        except (OSError, ValueError, KeyError):
            return None

    def _fetch(self, c):
        try:
            s, w = c[0] * CELL, c[1] * CELL
            n, e = s + CELL, w + CELL
            bb = "(%.4f,%.4f,%.4f,%.4f)" % (s, w, n, e)
            q = '[out:json][timeout:60];(nwr["leisure"="marina"]%s;nwr["seamark:type"="harbour"]%s;);out center tags;' % (bb, bb)
            last = None
            for url in OVERPASS:
                try:
                    req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": q}).encode(), headers={"User-Agent": self.ua})
                    with urllib.request.urlopen(req, timeout=45) as r:
                        data = json.loads(r.read())
                    if not isinstance(data, dict) or "elements" not in data or data.get("remark"):
                        raise ValueError("incomplete response")
                    items = _dedupe([i for i in map(_item, data["elements"]) if i])
                    rec = {"ts": time.time(), "items": items}
                    tmp = self._path(c) + ".tmp"
                    with open(tmp, "w") as f:
                        json.dump(rec, f)
                    os.replace(tmp, self._path(c))
                    self.mem[c] = (rec["ts"], items)
                    return
                except Exception as ex:          # noqa: BLE001 - try the next server
                    last = ex
            raise OSError(str(last))
        except Exception:                        # noqa: BLE001
            self.fail[c] = time.time()
        finally:
            with self.lock:
                self.busy.discard(c)

    def query(self, bbox):
        """bbox = 's,w,n,e' in degrees.  Returns {items, pending}; missing cells are fetched in the background."""
        try:
            s, w, n, e = [float(x) for x in bbox.split(",")]
        except ValueError:
            raise ValueError("bbox must be south,west,north,east")
        if not (-90 <= s < n <= 90 and -180 <= w < e <= 180):
            raise ValueError("bad bbox")
        i0, i1 = int(math.floor(s / CELL)), int(math.floor((n - 1e-9) / CELL))
        j0, j1 = int(math.floor(w / CELL)), int(math.floor((e - 1e-9) / CELL))
        cells = [(i, j) for i in range(i0, i1 + 1) for j in range(j0, j1 + 1)]
        inside = lambda i: s <= i["lat"] <= n and w <= i["lon"] <= e
        if len(cells) > MAX_CELLS:                     # too wide to fetch: show what is already known (the seed)
            return {"items": [i for i in self.seed if inside(i)], "pending": False, "partial": True}
        items, pending = list(self.seed), False
        for c in cells:
            rec = self._load(c)
            stale = rec is None or time.time() - rec[0] > TTL
            if rec:
                items += rec[1]
            if stale and time.time() - self.fail.get(c, 0) > 120:
                with self.lock:
                    if c not in self.busy:
                        self.busy.add(c)
                        threading.Thread(target=self._fetch, args=(c,), daemon=True).start()
            if rec is None and (c in self.busy):
                pending = True
        seen, out = set(), []
        for i in items:                                # seed and fetched cells overlap: one entry per OSM id
            if i["id"] not in seen and inside(i):
                seen.add(i["id"])
                out.append(i)
        return {"items": out, "pending": pending}


if __name__ == "__main__":                              # python3 marinas.py export.json marinas_seed.json
    import sys
    if len(sys.argv) != 3:
        sys.exit("usage: marinas.py <overpass-export.json> <seed-out.json>")
    with open(sys.argv[1]) as f:
        items = from_overpass(json.load(f))
    with open(sys.argv[2], "w") as f:
        json.dump(items, f, separators=(",", ":"))
    print("%d marinas/harbours -> %s" % (len(items), sys.argv[2]))
