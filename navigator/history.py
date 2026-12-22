"""MariaDB history store for Cook Navigator.

The core hands this module one sample of the boat's data every few seconds plus every event; a background thread
writes them to MariaDB (batched, reconnecting, never blocking the core).  The query helpers serve the History page.

Tables (database `cooknav`, all times UTC):
  samples(ts PK, lat, lon, sog, cog, hdg, stw, awa, aws, twa, tws, twd, depth, water_temp, air_temp, pressure, ...)
  events(id, ts, level, text)

The driver is PyMySQL (pure Python), expected in ./vendor (pip install --target vendor -r requirements.txt) or on
the normal path.  Without a driver or a server the core still runs; the History page then reports why.
"""

import math
import os
import queue
import sys
import threading
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))
try:
    import pymysql
except ImportError:                       # pragma: no cover
    pymysql = None

# column, SQL type, label, unit, is_angle
FIELDS = [
    ("lat", "DOUBLE", "Latitude", "deg", False),
    ("lon", "DOUBLE", "Longitude", "deg", False),
    ("sog", "FLOAT", "Speed over ground", "kn", False),
    ("cog", "FLOAT", "Course over ground", "deg", True),
    ("hdg", "FLOAT", "Heading", "deg", True),
    ("stw", "FLOAT", "Speed through water", "kn", False),
    ("awa", "FLOAT", "Apparent wind angle", "deg", True),
    ("aws", "FLOAT", "Apparent wind speed", "kn", False),
    ("twa", "FLOAT", "True wind angle", "deg", True),
    ("tws", "FLOAT", "True wind speed", "kn", False),
    ("twd", "FLOAT", "True wind direction", "deg", True),
    ("depth", "FLOAT", "Depth", "m", False),
    ("water_temp", "FLOAT", "Water temperature", "C", False),
    ("air_temp", "FLOAT", "Air temperature", "C", False),
    ("pressure", "FLOAT", "Barometric pressure", "hPa", False),
    ("roll", "FLOAT", "Heel", "deg", False),
    ("pitch", "FLOAT", "Pitch", "deg", False),
    ("sats", "TINYINT", "Satellites", "", False),
    ("hdop", "FLOAT", "HDOP", "", False),
    ("rpm", "SMALLINT", "Engine speed", "rpm", False),
    ("eng_temp", "FLOAT", "Engine coolant temperature", "C", False),
    ("eng_oil", "FLOAT", "Engine oil pressure", "kPa", False),
    ("eng_volts", "FLOAT", "Alternator voltage", "V", False),
    ("fuel_rate", "FLOAT", "Fuel rate", "L/h", False),
    ("fuel_pct", "FLOAT", "Fuel level", "%", False),
    ("eng_hours", "DOUBLE", "Engine hours (total)", "h", False),
]
COLS = [f[0] for f in FIELDS]
ANGLE = {f[0] for f in FIELDS if f[4]}
SERIES = [c for c in COLS if c not in ("lat", "lon")]      # what the explorer can plot


def _nm(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 2 * 3440.065 * math.asin(math.sqrt(a))


class History:
    def __init__(self, args):
        self.args = args
        self.interval = max(1, int(args.db_interval))
        self.retain_days = args.db_retain_days
        self.q = queue.Queue(maxsize=5000)
        self.ok = False
        self.error = "starting" if pymysql else "PyMySQL not installed (pip install --target vendor -r requirements.txt)"
        self.last_put = 0.0
        self.written = 0
        self._rd = None
        self._rd_lock = threading.Lock()
        self.last_purge = 0.0
        if pymysql:
            threading.Thread(target=self._worker, daemon=True, name="history").start()

    # ---- connection
    def _connect(self):
        a = self.args
        kw = dict(user=a.db_user, password=a.db_pass, database=a.db_name, autocommit=True, charset="utf8mb4",
                  connect_timeout=5, read_timeout=60, init_command="SET time_zone='+00:00'")
        if a.db_host:
            return pymysql.connect(host=a.db_host, port=a.db_port, **kw)
        return pymysql.connect(unix_socket=a.db_socket, **kw)

    def _schema(self, c):
        cur = c.cursor()
        cols = ",\n  ".join("%s %s NULL" % (n, t) for n, t, *_ in FIELDS)
        cur.execute("CREATE TABLE IF NOT EXISTS samples (ts DATETIME NOT NULL PRIMARY KEY,\n  %s) ENGINE=InnoDB" % cols)
        for n, t, *_ in FIELDS:                                   # tables made by older versions: add columns that are new
            cur.execute("ALTER TABLE samples ADD COLUMN IF NOT EXISTS %s %s NULL" % (n, t))
        cur.execute("CREATE TABLE IF NOT EXISTS events (id INT AUTO_INCREMENT PRIMARY KEY, ts DATETIME NOT NULL, "
                    "level VARCHAR(8) NOT NULL, text VARCHAR(300) NOT NULL, KEY (ts)) ENGINE=InnoDB")

    # ---- writer
    def offer(self, now, d):
        """Called from the core's tick (cheap, never blocks): keeps one sample per interval."""
        if now - self.last_put < self.interval or not self.ok:
            return
        row = dict(d)
        row["hdg"] = d.get("hdg_true") if d.get("hdg_true") is not None else d.get("hdg_mag")
        if all(row.get(k) is None for k in COLS):
            return
        self.last_put = now
        try:
            self.q.put_nowait(("s", now, [row.get(k) for k in COLS]))
        except queue.Full:
            pass

    def event(self, now, level, text):
        try:
            self.q.put_nowait(("e", now, level, text[:300]))
        except queue.Full:
            pass

    @staticmethod
    def _ts(t):
        return time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(t))

    def _worker(self):
        while True:
            try:
                conn = self._connect()
                self._schema(conn)
                self.ok, self.error = True, ""
                print("[history] connected to MariaDB, logging every %d s" % self.interval, flush=True)
                ins = "INSERT IGNORE INTO samples (ts, %s) VALUES (%%s, %s)" % (",".join(COLS), ",".join(["%s"] * len(COLS)))
                while True:
                    batch = [self.q.get()]
                    time.sleep(0.5)
                    while True:
                        try:
                            batch.append(self.q.get_nowait())
                        except queue.Empty:
                            break
                    cur = conn.cursor()
                    rows = [(self._ts(b[1]), *b[2]) for b in batch if b[0] == "s"]
                    if rows:
                        cur.executemany(ins, rows)
                        self.written += len(rows)
                    for b in batch:
                        if b[0] == "e":
                            cur.execute("INSERT INTO events (ts, level, text) VALUES (%s, %s, %s)", (self._ts(b[1]), b[2], b[3]))
                    if time.time() - self.last_purge > 3600 and self.retain_days > 0:
                        self.last_purge = time.time()
                        cur.execute("DELETE FROM samples WHERE ts < UTC_TIMESTAMP() - INTERVAL %s DAY", (self.retain_days,))
                        cur.execute("DELETE FROM events WHERE ts < UTC_TIMESTAMP() - INTERVAL %s DAY", (self.retain_days,))
            except Exception as e:           # server down or restarting: back off and reconnect
                self.ok = False
                self.error = "%s: %s" % (type(e).__name__, e)
                time.sleep(10)

    # ---- queries (a separate connection, serialised)
    def _query(self, sql, args=()):
        if not pymysql:
            raise OSError(self.error)
        with self._rd_lock:
            for attempt in (0, 1):
                try:
                    if self._rd is None:
                        self._rd = self._connect()
                    cur = self._rd.cursor()
                    cur.execute(sql, args)
                    return cur.fetchall()
                except pymysql.err.OperationalError as e:
                    self._rd = None
                    if attempt:
                        raise OSError("database unavailable: %s" % e)
                except pymysql.err.Error as e:
                    raise OSError("database error: %s" % e)

    @staticmethod
    def _range(q, default_s=3600):
        now = time.time()
        to = float(q.get("to") or now)
        frm = float(q.get("from") or (to - default_s))
        if not (0 < frm < to):
            raise ValueError("bad time range")
        return int(frm), int(to)

    def status(self, q=None):
        out = {"enabled": True, "connected": self.ok, "error": self.error, "interval": self.interval,
               "retain_days": self.retain_days, "queued": self.q.qsize(), "now": time.time(),
               "fields": [{"id": c, "label": l, "unit": u, "angle": a} for c, _, l, u, a in FIELDS if c in SERIES]}
        if self.ok:
            r = self._query("SELECT COUNT(*), UNIX_TIMESTAMP(MIN(ts)), UNIX_TIMESTAMP(MAX(ts)) FROM samples")[0]
            e = self._query("SELECT COUNT(*) FROM events")[0][0]
            sz = self._query("SELECT COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables "
                             "WHERE table_schema = DATABASE()")[0][0]
            out.update({"samples": r[0], "first": r[1], "last": r[2], "events": e, "size_mb": round(float(sz) / 1048576, 2)})
        return out

    def series(self, q):
        frm, to = self._range(q)
        want = [f for f in (q.get("fields") or "sog").split(",") if f in SERIES][:12]
        if not want:
            raise ValueError("no valid fields")
        points = max(50, min(2000, int(q.get("points") or 600)))
        b = max(1, int(math.ceil((to - frm) / points)))
        sel = []
        for f in want:
            if f in ANGLE:       # circular mean
                sel.append("MOD(360 + DEGREES(ATAN2(AVG(SIN(RADIANS(%s))), AVG(COS(RADIANS(%s))))), 360)" % (f, f))
            else:
                sel.append("AVG(%s), MIN(%s), MAX(%s)" % (f, f, f))
        rows = self._query("SELECT FLOOR(UNIX_TIMESTAMP(ts) / %%s) * %%s AS t, %s FROM samples WHERE ts >= FROM_UNIXTIME(%%s) "
                           "AND ts < FROM_UNIXTIME(%%s) GROUP BY t ORDER BY t" % ", ".join(sel), (b, b, frm, to))
        r2 = lambda v: None if v is None else round(float(v), 2)
        out = {"from": frm, "to": to, "bucket": b, "t": [int(r[0]) for r in rows], "f": {}}
        k = 1
        for f in want:
            if f in ANGLE:
                out["f"][f] = {"avg": [r2(r[k]) for r in rows]}
                k += 1
            else:
                out["f"][f] = {"avg": [r2(r[k]) for r in rows], "min": [r2(r[k + 1]) for r in rows], "max": [r2(r[k + 2]) for r in rows]}
                k += 3
        return out

    def track(self, q):
        frm, to = self._range(q)
        pts = max(100, min(6000, int(q.get("max") or 3000)))
        b = max(1, int(math.ceil((to - frm) / pts)))
        rows = self._query("SELECT FLOOR(UNIX_TIMESTAMP(ts) / %s) * %s AS t, AVG(lat), AVG(lon), AVG(sog) FROM samples "
                           "WHERE ts >= FROM_UNIXTIME(%s) AND ts < FROM_UNIXTIME(%s) AND lat IS NOT NULL GROUP BY t ORDER BY t",
                           (b, b, frm, to))
        return {"from": frm, "to": to, "bucket": b,
                "pts": [[int(r[0]), round(r[1], 6), round(r[2], 6), None if r[3] is None else round(float(r[3]), 1)] for r in rows]}

    def stats(self, q):
        frm, to = self._range(q)
        r = self._query("SELECT COUNT(*), UNIX_TIMESTAMP(MIN(ts)), UNIX_TIMESTAMP(MAX(ts)), MAX(sog), AVG(CASE WHEN sog > 0.5 THEN sog END), "
                        "SUM(sog > 0.5), MAX(tws), MAX(aws), MIN(depth), MAX(depth), AVG(depth), MIN(water_temp), MAX(water_temp), "
                        "MAX(ABS(roll)), MIN(eng_hours), MAX(eng_hours), SUM(rpm > 0) FROM samples WHERE ts >= FROM_UNIXTIME(%s) AND ts < FROM_UNIXTIME(%s)", (frm, to))[0]
        n = r[0] or 0
        f = lambda v, d=1: None if v is None else round(float(v), d)
        tk = self.track({"from": frm, "to": to, "max": 6000})
        trk, gap = tk["pts"], 5 * max(tk["bucket"], self.interval)     # ignore jumps across logging gaps
        dist = sum(_nm(a[1], a[2], b[1], b[2]) for a, b in zip(trk, trk[1:]) if b[0] - a[0] <= gap)
        return {"from": frm, "to": to, "samples": n, "first": r[1], "last": r[2], "max_sog": f(r[3]), "avg_sog": f(r[4]),
                "underway_s": int((r[5] or 0) * self.interval), "max_tws": f(r[6]), "max_aws": f(r[7]), "min_depth": f(r[8]),
                "max_depth": f(r[9]), "avg_depth": f(r[10]), "min_water": f(r[11]), "max_water": f(r[12]), "max_heel": f(r[13]),
                "eng_run_h": None if r[14] is None else round(float(r[15] - r[14]), 2), "eng_total_h": f(r[15], 1),
                "eng_on_s": int((r[16] or 0) * self.interval),
                "distance_nm": round(dist, 1)}

    def events_in(self, q):
        frm, to = self._range(q)
        rows = self._query("SELECT UNIX_TIMESTAMP(ts), level, text FROM events WHERE ts >= FROM_UNIXTIME(%s) AND ts < FROM_UNIXTIME(%s) "
                           "ORDER BY ts DESC LIMIT 500", (frm, to))
        return [{"t": int(r[0]), "level": r[1], "text": r[2]} for r in rows]

    def export_csv(self, q):
        frm, to = self._range(q)
        want = [f for f in (q.get("fields") or ",".join(SERIES)).split(",") if f in SERIES]
        cols = ["lat", "lon"] + [f for f in want if f not in ("lat", "lon")]
        rows = self._query("SELECT ts, %s FROM samples WHERE ts >= FROM_UNIXTIME(%%s) AND ts < FROM_UNIXTIME(%%s) ORDER BY ts LIMIT 500000"
                           % ", ".join(cols), (frm, to))
        out = ["time_utc," + ",".join(cols)]
        for r in rows:
            out.append(r[0].strftime("%Y-%m-%dT%H:%M:%SZ") + "," + ",".join("" if v is None else repr(round(float(v), 6)) for v in r[1:]))
        return ("\n".join(out) + "\n").encode()

    def days(self, q=None):
        """Per-day summary for the whole database (date picker and overview strip)."""
        rows = self._query("SELECT DATE(ts), UNIX_TIMESTAMP(MIN(ts)), UNIX_TIMESTAMP(MAX(ts)), COUNT(*), MAX(sog), MAX(tws) "
                           "FROM samples GROUP BY DATE(ts) ORDER BY DATE(ts) DESC LIMIT 400")
        return [{"day": str(r[0]), "from": int(r[1]), "to": int(r[2]), "n": r[3], "max_sog": None if r[4] is None else round(float(r[4]), 1),
                 "max_tws": None if r[5] is None else round(float(r[5]), 1)} for r in rows]
