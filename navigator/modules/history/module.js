/* History module: explore the data logged to MariaDB (time-series charts, track map, statistics, events). */
(function () {
  "use strict";
  const CN = window.CN, $ = CN.$, G = CN.geo, LS = CN.LS, T = 256;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const css = n => getComputedStyle(document.body).getPropertyValue(n).trim();
  const PRESETS = [["1h", 3600], ["6h", 6 * 3600], ["24h", 86400], ["3d", 3 * 86400], ["7d", 7 * 86400], ["30d", 30 * 86400], ["90d", 90 * 86400]];
  const COLORS = ["#28c4ff", "#3ddc84", "#ffb020", "#ff5cf0", "#ff6a5a", "#b9a2ff", "#5eead4", "#f0e04a", "#9ad1ff", "#ff9bd2", "#a3e635", "#fb923c"];
  const DEFAULT_SIG = ["sog", "depth", "tws"];

  let host, st, timer, offTheme, ro;
  const S = () => st;

  // ---- units: the core stores kn / m / C; display follows the settings dialog
  const conv = (unit, v) => v === null || v === undefined ? null : unit === "kn" ? v * parseFloat(CN.fmt.speed(1, 6)) : unit === "m" ? v * parseFloat(CN.fmt.depth(1, 6)) : unit === "C" ? parseFloat(CN.fmt.temp(v, 4)) : v;
  const unitLabel = u => u === "kn" ? CN.fmt.speedU() : u === "m" ? CN.fmt.depthU() : u === "C" ? CN.fmt.tempU() : u === "deg" ? "°" : u;
  const fmtV = (f, v) => v === null || v === undefined ? "---" : f.angle ? String(Math.round(((v % 360) + 360) % 360)).padStart(3, "0") + "°" : (f.unit === "h" ? v.toFixed(2) : Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)) + " " + unitLabel(f.unit);

  const tfmt = (t, span) => {
    const d = new Date(t * 1000), p = n => String(n).padStart(2, "0");
    return span > 2 * 86400 ? d.toLocaleDateString([], { day: "numeric", month: "short" }) + (span < 10 * 86400 ? " " + p(d.getHours()) + ":00" : "") : p(d.getHours()) + ":" + p(d.getMinutes());
  };
  const tfull = t => new Date(t * 1000).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const dur = s => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return h ? h + " h " + String(m).padStart(2, "0") + " m" : m + " min"; };
  const toLocalInput = t => { const d = new Date(t * 1000 - new Date().getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };

  // ---- data
  async function api(path, params) {
    const q = Object.entries(params || {}).map(([k, v]) => k + "=" + encodeURIComponent(v)).join("&");
    const r = await fetch("/api/history/" + path + (q ? "?" + q : ""), { cache: "no-store" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.status);
    return j;
  }

  function range() {
    if (st.preset) { const to = Math.floor(Date.now() / 1000); return { from: to - st.preset, to }; }
    return { from: st.from, to: st.to };
  }

  async function load() {
    if (!st) return;
    const r = range(), mine = ++st.req;
    try {
      st.status = await api("status");
      if (!st.status.connected) { st.data = null; render(); return; }
      const fields = st.sig.filter(f => st.status.fields.some(x => x.id === f)).join(",") || "sog";
      const [series, track, stats, events] = await Promise.all([
        api("series", { from: r.from, to: r.to, fields, points: Math.max(200, Math.min(1500, Math.round(st.chartW || 900))) }),
        api("track", { from: r.from, to: r.to, max: 2500 }), api("stats", r), api("events", r)]);
      if (mine !== st.req) return;
      st.data = { series, track, stats, events, r }; st.err = ""; st.hover = null;
    } catch (e) { st.err = e.message; st.data = null; }
    render();
  }

  // ---- UI skeleton
  function mount(el) {
    host = el;
    st = { preset: LS.get("hist.preset", 86400), from: 0, to: 0, sig: LS.get("hist.sig", DEFAULT_SIG), status: null, data: null, req: 0, hover: null, err: "", days: [], sel: null };
    host.innerHTML = `<div class="hi-root">
      <div class="hi-bar"><div class="hi-presets"></div>
        <label>From <input type="datetime-local" class="hi-from"></label><label>To <input type="datetime-local" class="hi-to"></label>
        <span class="hi-nav"><button class="hi-prev" title="Earlier">◀</button><button class="hi-next" title="Later">▶</button><button class="hi-out" title="Zoom out ×2">−</button></span>
        <select class="hi-day" title="Jump to a day"><option value="">Days…</option></select>
        <a class="hi-csv" title="Download the selected signals for this range as CSV">CSV</a>
        <span class="hi-status"></span></div>
      <div class="hi-sig"></div>
      <div class="hi-body">
        <div class="hi-left"><div class="hi-stats"></div><div class="hi-charts"></div></div>
        <div class="hi-right"><div class="hi-map"><canvas class="hi-tiles"></canvas><canvas class="hi-over"></canvas><div class="hi-mapleg"></div><div class="hi-mapnote"></div></div><div class="hi-events"></div></div>
      </div><div class="hi-msg" hidden></div></div>`;
    const pr = $(".hi-presets", host);
    PRESETS.forEach(([l, s]) => { const b = document.createElement("button"); b.textContent = l; b.dataset.s = s; b.onclick = () => { st.preset = s; LS.set("hist.preset", s); load(); syncBar(); }; pr.appendChild(b); });
    $(".hi-from", host).onchange = $(".hi-to", host).onchange = () => { const f = Date.parse($(".hi-from", host).value) / 1000, t = Date.parse($(".hi-to", host).value) / 1000; if (f && t && t > f) setRange(f, t); };
    $(".hi-prev", host).onclick = () => { const r = range(), h = (r.to - r.from) / 2; setRange(r.from - h, r.to - h); };
    $(".hi-next", host).onclick = () => { const r = range(), h = (r.to - r.from) / 2; setRange(r.from + h, r.to + h); };
    $(".hi-out", host).onclick = () => { const r = range(), h = (r.to - r.from) / 2, m = (r.to + r.from) / 2; setRange(m - 2 * h, Math.min(m + 2 * h, Date.now() / 1000)); };
    $(".hi-day", host).onchange = e => { const d = st.days.find(x => x.day === e.target.value); if (d) setRange(d.from - 120, d.to + 120); e.target.value = ""; };
    ro = new ResizeObserver(() => { st.chartW = $(".hi-charts", host).clientWidth; drawAll(); });
    ro.observe(host);
    offTheme = CN.onState((s, why) => { if (why === "theme" || why === "units") { render(); } });
    syncBar(); load();
    api("days").then(d => { st.days = d; const sel = $(".hi-day", host); d.forEach(x => { const o = document.createElement("option"); o.value = x.day; o.textContent = new Date(x.from * 1000).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" }) + " · " + x.n + " samples"; sel.appendChild(o); }); }).catch(() => {});
    timer = setInterval(() => { if (st.preset) load(); }, 30000);
  }
  function unmount() { clearInterval(timer); if (offTheme) offTheme(); if (ro) ro.disconnect(); st = null; }

  function setRange(f, t) { st.preset = 0; st.from = Math.floor(f); st.to = Math.ceil(t); load(); syncBar(); }
  function syncBar() {
    $$(".hi-presets button").forEach(b => b.classList.toggle("on", +b.dataset.s === st.preset));
    const r = range(); $(".hi-from", host).value = toLocalInput(r.from); $(".hi-to", host).value = toLocalInput(r.to);
  }
  const $$ = (s) => [...host.querySelectorAll(s)];

  // ---- rendering
  function render() {
    if (!st) return;
    const s = st.status, msg = $(".hi-msg", host);
    const stat = $(".hi-status", host);
    if (!s) { stat.textContent = st.err ? "⚠ " + st.err : "loading…"; }
    else if (!s.connected) stat.innerHTML = '<b class="bad">● database offline</b>';
    else stat.innerHTML = '<b class="good">●</b> MariaDB · ' + s.samples.toLocaleString() + " samples · " + s.size_mb + " MB · every " + s.interval + " s";
    $(".hi-sig", host).innerHTML = "";
    if (s && s.fields) {
      s.fields.forEach(f => {
        const i = st.sig.indexOf(f.id), b = document.createElement("button");
        b.className = i >= 0 ? "on" : ""; b.textContent = f.label; if (i >= 0) b.style.setProperty("--c", COLORS[i % COLORS.length]);
        b.onclick = () => { const k = st.sig.indexOf(f.id); if (k >= 0) st.sig.splice(k, 1); else if (st.sig.length < 8) st.sig.push(f.id); LS.set("hist.sig", st.sig); load(); };
        $(".hi-sig", host).appendChild(b);
      });
    }
    const csv = $(".hi-csv", host), r = range();
    csv.href = "/api/history/export?from=" + r.from + "&to=" + r.to + "&fields=" + st.sig.join(","); csv.download = "cooknav-history.csv";
    if (!s || !s.connected || !st.data) {
      msg.hidden = false;
      msg.innerHTML = !s ? esc(st.err || "Loading…") : !s.connected ? "<h3>History database not connected</h3><p>" + esc(s.error || "") + "</p><p>Start it with <code>./db.sh start</code> (or run <code>./run.sh</code>); the core reconnects automatically.</p>" : esc(st.err || "No data");
      $(".hi-body", host).style.visibility = "hidden"; return;
    }
    $(".hi-body", host).style.visibility = "visible";
    const d = st.data; msg.hidden = d.stats.samples > 0; if (!msg.hidden) { /* empty range */ }
    if (d.stats.samples === 0) { msg.hidden = false; msg.innerHTML = "<h3>No data in this range</h3><p>" + (s.first ? "Data exists from " + esc(tfull(s.first)) + " to " + esc(tfull(s.last)) + "." : "Nothing has been logged yet.") + "</p>"; }
    renderStats(); renderCharts(); renderEvents(); drawAll();
  }

  function renderStats() {
    const d = st.data.stats, F = CN.fmt, c = (l, v, u, sub) => `<div class="hs"><div class="l">${l}</div><div class="v">${v}<small>${u || ""}</small></div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`;
    const dash = F.dash;
    $(".hi-stats", host).innerHTML =
      c("Distance", d.distance_nm == null ? dash : F.dist(d.distance_nm, 1), F.distU(), "underway " + dur(d.underway_s)) +
      c("Max SOG", F.speed(d.max_sog), F.speedU(), "avg moving " + F.speed(d.avg_sog) + " " + F.speedU()) +
      c("Max wind", F.speed(d.max_tws, 0), F.speedU(), "true · app. " + F.speed(d.max_aws, 0)) +
      c("Min depth", F.depth(d.min_depth), F.depthU(), "max " + F.depth(d.max_depth) + " · avg " + F.depth(d.avg_depth)) +
      c("Water temp", d.min_water == null ? dash : F.temp(d.min_water, 1) + "–" + F.temp(d.max_water, 1), F.tempU()) +
      c("Engine", d.eng_total_h == null ? dash : (d.eng_run_h || 0).toFixed(2), "h", d.eng_total_h == null ? "no engine data" : "run " + dur(d.eng_on_s) + " · total " + d.eng_total_h.toFixed(1) + " h") +
      c("Max heel", d.max_heel == null ? dash : d.max_heel.toFixed(0), "°", d.samples.toLocaleString() + " samples");
  }

  // charts: one panel per selected signal, shared time axis, shared crosshair
  function renderCharts() {
    const box = $(".hi-charts", host), d = st.data.series, fields = st.status.fields;
    const want = st.sig.filter(f => d.f[f]);
    // reuse canvases when the set of signals is unchanged
    if (box.dataset.sig !== want.join()) {
      box.innerHTML = ""; box.dataset.sig = want.join();
      want.forEach((id, i) => {
        const f = fields.find(x => x.id === id), p = document.createElement("div"); p.className = "hi-panel"; p.dataset.id = id;
        p.innerHTML = `<div class="pt"><b style="color:${COLORS[st.sig.indexOf(id) % COLORS.length]}">${esc(f.label)}</b><span class="pn"></span><span class="pv"></span></div><canvas></canvas>`;
        box.appendChild(p); bindPanel(p, id);
      });
    }
    st.chartW = box.clientWidth;
  }

  function bindPanel(p, id) {
    const cv = $("canvas", p), tOf = e => { const r = cv.getBoundingClientRect(), d = st.data.r, x = clamp(e.clientX - r.left, PL, r.width - PR); return d.from + (x - PL) / (r.width - PL - PR) * (d.to - d.from); };
    let drag = null;
    cv.onpointermove = e => {
      const t = tOf(e);
      if (drag) { drag.t1 = t; }
      st.hover = t; drawAll(); if (drag) drawSel(drag);
    };
    cv.onpointerdown = e => { cv.setPointerCapture(e.pointerId); drag = { t0: tOf(e), t1: tOf(e), cv }; };
    cv.onpointerup = e => { if (drag && Math.abs(drag.t1 - drag.t0) * (cv.clientWidth - PL - PR) / (st.data.r.to - st.data.r.from) > 10) setRange(Math.min(drag.t0, drag.t1), Math.max(drag.t0, drag.t1)); drag = null; drawAll(); };
    cv.onpointerleave = () => { if (!drag) { st.hover = null; drawAll(); } };
  }
  const PL = 56, PR = 12;
  function drawSel(dr) {
    const cv = dr.cv, c = cv.getContext("2d"), r = st.data.r, W = cv.clientWidth, X = t => PL + (t - r.from) / (r.to - r.from) * (W - PL - PR);
    c.save(); c.setTransform(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0); c.fillStyle = "rgba(40,196,255,.18)"; c.fillRect(Math.min(X(dr.t0), X(dr.t1)), 0, Math.abs(X(dr.t1) - X(dr.t0)), cv.clientHeight); c.restore();
  }

  function niceStep(span, n) {
    const c = [60, 120, 300, 600, 900, 1800, 3600, 7200, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400, 7 * 86400, 14 * 86400, 30 * 86400];
    return c.find(x => span / x <= n) || c[c.length - 1];
  }

  function drawAll() {
    if (!st || !st.data) return;
    const d = st.data, ser = d.series, r = d.r, fields = st.status.fields, span = r.to - r.from, dpr = window.devicePixelRatio || 1;
    const panels = $$(".hi-panel"), nearest = t => { const a = ser.t; if (!a.length) return -1; let lo = 0, hi = a.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < t) lo = m + 1; else hi = m; } return lo > 0 && Math.abs(a[lo - 1] - t) < Math.abs(a[lo] - t) ? lo - 1 : lo; };
    const hi = st.hover == null ? -1 : nearest(st.hover);
    panels.forEach((p, pi) => {
      const id = p.dataset.id;
      const f = fields.find(x => x.id === id), s = ser.f[id]; if (!f || !s) return;
      const cv = $("canvas", p), W = cv.clientWidth, H = cv.clientHeight; if (!W) return;
      if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
      const c = cv.getContext("2d"); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H);
      const col = COLORS[st.sig.indexOf(id) % COLORS.length], avg = s.avg.map(v => conv(f.unit, v)), mn = s.min ? s.min.map(v => conv(f.unit, v)) : null, mx = s.max ? s.max.map(v => conv(f.unit, v)) : null;
      let lo = Infinity, up = -Infinity;
      (mn || avg).forEach(v => { if (v != null) lo = Math.min(lo, v); }); (mx || avg).forEach(v => { if (v != null) up = Math.max(up, v); });
      if (f.angle) { lo = 0; up = 360; } else if (!isFinite(lo)) { lo = 0; up = 1; } else { if (up - lo < 0.5) { up += 0.25; lo -= 0.25; } const pad = (up - lo) * 0.08; lo -= pad; up += pad; if (id === "depth" || id === "sog" || id === "stw" || id === "tws" || id === "aws") lo = Math.min(lo, Math.max(0, lo)); }
      const pt = 22, pb = 16, X = t => PL + (t - r.from) / span * (W - PL - PR), Y = v => pt + (1 - (v - lo) / (up - lo)) * (H - pt - pb);
      c.font = "11px ui-monospace, Menlo, monospace"; c.lineWidth = 1;
      const ticks = f.angle ? [0, 90, 180, 270, 360] : [0, 1, 2, 3].map(i => lo + (up - lo) * i / 3);
      c.fillStyle = css("--dim"); c.strokeStyle = css("--line"); c.textAlign = "right";
      ticks.forEach(v => { const y = Y(v); c.beginPath(); c.moveTo(PL, y); c.lineTo(W - PR, y); c.stroke(); c.fillText(f.angle ? v + "°" : (Math.abs(up - lo) > 30 ? v.toFixed(0) : v.toFixed(1)), PL - 6, y + 4); });
      const step = niceStep(span, Math.max(3, Math.floor(W / 90))); c.textAlign = "center";
      for (let t = Math.ceil(r.from / step) * step; t <= r.to; t += step) { const x = X(t); c.beginPath(); c.moveTo(x, pt); c.lineTo(x, H - pb); c.strokeStyle = css("--line"); c.globalAlpha = .45; c.stroke(); c.globalAlpha = 1; c.fillStyle = css("--dim"); c.fillText(tfmt(t, span), x, H - 3); }
      const gap = Math.max(ser.bucket * 3, d.series.bucket * 3);
      const runs = (fn) => { let on = false, prev = null; ser.t.forEach((t, i) => { const v = fn(i); if (v == null || (prev !== null && t - prev > gap) || (f.angle && on && Math.abs(v - fn(i - 1)) > 180)) on = false; if (v == null) { prev = null; return; } if (!on) { c.moveTo(X(t), Y(v)); on = true; } else c.lineTo(X(t), Y(v)); prev = t; }); };
      if (mn && mx) {   // min/max envelope, one polygon per continuous stretch
        let up2 = [], dn = [], prev = null;
        const flush = () => { if (up2.length > 1) { c.beginPath(); c.moveTo(up2[0][0], up2[0][1]); up2.forEach(q => c.lineTo(q[0], q[1])); for (let i = dn.length - 1; i >= 0; i--) c.lineTo(dn[i][0], dn[i][1]); c.closePath(); c.fillStyle = col; c.globalAlpha = .16; c.fill(); c.globalAlpha = 1; } up2 = []; dn = []; };
        ser.t.forEach((t, i) => { if (prev !== null && t - prev > gap) flush(); if (mn[i] != null && mx[i] != null) { up2.push([X(t), Y(mx[i])]); dn.push([X(t), Y(mn[i])]); prev = t; } });
        flush();
      }
      c.beginPath(); runs(i => avg[i]); c.strokeStyle = col; c.lineWidth = 1.8; c.lineJoin = "round"; c.stroke();
      if (f.angle && ser.t.length < 400) { c.fillStyle = col; ser.t.forEach((t, i) => { if (avg[i] != null) c.fillRect(X(t) - 1, Y(avg[i]) - 1, 2.5, 2.5); }); }
      // summary in the title, hover read-out
      const vals = avg.filter(v => v != null), mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
      $(".pn", p).textContent = f.angle ? "" : "avg " + fmtV(f, mean) + " · max " + fmtV(f, mx ? Math.max(...mx.filter(v => v != null)) : null) + " · min " + fmtV(f, mn ? Math.min(...mn.filter(v => v != null)) : null);
      $(".pv", p).textContent = hi >= 0 ? fmtV(f, avg[hi]) : "";
      if (hi >= 0 && avg[hi] != null) { const x = X(ser.t[hi]); c.strokeStyle = css("--fg"); c.globalAlpha = .6; c.lineWidth = 1; c.beginPath(); c.moveTo(x, pt); c.lineTo(x, H - pb); c.stroke(); c.globalAlpha = 1; c.fillStyle = col; c.beginPath(); c.arc(x, Y(avg[hi]), 4, 0, 7); c.fill(); }
    });
    drawMap();
    const tt = $(".hi-mapnote", host); tt.textContent = hi >= 0 ? tfull(ser.t[hi]) : "";
  }

  // ---- track map (self-contained slippy map: OSM tiles + speed-coloured track)
  const tileCache = new Map();
  function tile(z, x, y) {
    const k = z + "/" + x + "/" + y; let t = tileCache.get(k);
    if (!t) { t = { img: new Image(), ok: false }; t.img.onload = () => { t.ok = true; if (st) drawMap(); }; t.img.src = "/tiles/osm/" + k + ".png"; tileCache.set(k, t); if (tileCache.size > 300) tileCache.delete(tileCache.keys().next().value); }
    return t;
  }
  const mpx = (lat, lon, z) => { const s = T * Math.pow(2, z), sl = Math.sin(G.rad(clamp(lat, -85, 85))); return [(lon + 180) / 360 * s, (0.5 - Math.log((1 + sl) / (1 - sl)) / (4 * Math.PI)) * s]; };

  function mapView(pts, W, H) {
    let la0 = 90, la1 = -90, lo0 = 180, lo1 = -180;
    pts.forEach(p => { la0 = Math.min(la0, p[1]); la1 = Math.max(la1, p[1]); lo0 = Math.min(lo0, p[2]); lo1 = Math.max(lo1, p[2]); });
    const cLat = (la0 + la1) / 2, cLon = (lo0 + lo1) / 2;
    let z = 16; for (; z > 2; z -= 0.25) { const a = mpx(la1, lo0, z), b = mpx(la0, lo1, z); if (b[0] - a[0] < W - 60 && b[1] - a[1] < H - 60) break; }
    return { z, c: mpx(cLat, cLon, z) };
  }

  function drawMap() {
    if (!st || !st.data) return;
    const box = $(".hi-map", host), tc = $(".hi-tiles", host), oc = $(".hi-over", host), W = box.clientWidth, H = box.clientHeight, dpr = window.devicePixelRatio || 1;
    if (!W || !H) return;
    [tc, oc].forEach(cv => { if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); } });
    const pts = st.data.track.pts, tx = tc.getContext("2d"), c = oc.getContext("2d");
    tx.setTransform(dpr, 0, 0, dpr, 0, 0); c.setTransform(dpr, 0, 0, dpr, 0, 0); tx.clearRect(0, 0, W, H); c.clearRect(0, 0, W, H);
    if (!pts.length) { c.fillStyle = css("--dim"); c.font = "14px sans-serif"; c.textAlign = "center"; c.fillText("No position data in this range", W / 2, H / 2); $(".hi-mapleg", host).innerHTML = ""; return; }
    const v = st.view && st.viewKey === pts.length + ":" + pts[0][0] + ":" + W + "x" + H ? st.view : (st.viewKey = pts.length + ":" + pts[0][0] + ":" + W + "x" + H, st.view = mapView(pts, W, H));
    const zi = Math.floor(v.z + 1e-6), sc = Math.pow(2, v.z - zi), n = Math.pow(2, zi), cz = [v.c[0] / Math.pow(2, v.z - zi), v.c[1] / Math.pow(2, v.z - zi)];
    const x0 = Math.floor((cz[0] - W / 2 / sc) / T), x1 = Math.floor((cz[0] + W / 2 / sc) / T), y0 = Math.max(0, Math.floor((cz[1] - H / 2 / sc) / T)), y1 = Math.min(n - 1, Math.floor((cz[1] + H / 2 / sc) / T));
    for (let ty = y0; ty <= y1; ty++) for (let txi = x0; txi <= x1; txi++) { const t = tile(zi, ((txi % n) + n) % n, ty); if (t.ok) tx.drawImage(t.img, W / 2 + (txi * T - cz[0]) * sc, H / 2 + (ty * T - cz[1]) * sc, T * sc + 0.5, T * sc + 0.5); }
    const P = p => { const m = mpx(p[1], p[2], v.z); return [W / 2 + m[0] - v.c[0], H / 2 + m[1] - v.c[1]]; };
    const maxS = Math.max(1, ...pts.map(p => p[3] || 0)), ramp = s => "hsl(" + Math.round(210 - 210 * clamp((s || 0) / maxS, 0, 1)) + ",90%,55%)", gap = st.data.track.bucket * 6 + 60;
    c.lineCap = c.lineJoin = "round";
    for (let pass = 0; pass < 2; pass++) for (let i = 1; i < pts.length; i++) {
      if (pts[i][0] - pts[i - 1][0] > gap) continue;
      const a = P(pts[i - 1]), b = P(pts[i]); c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]);
      if (pass === 0) { c.lineWidth = 6; c.strokeStyle = "rgba(0,0,0,.55)"; } else { c.lineWidth = 3; c.strokeStyle = ramp(pts[i][3]); } c.stroke();
    }
    const mark = (p, color, txt) => { const q = P(p); c.beginPath(); c.arc(q[0], q[1], 6, 0, 7); c.fillStyle = color; c.fill(); c.lineWidth = 2; c.strokeStyle = "#fff"; c.stroke(); c.fillStyle = "#fff"; c.font = "700 11px sans-serif"; c.textAlign = "left"; c.lineWidth = 3; c.strokeStyle = "#000"; c.strokeText(txt, q[0] + 9, q[1] + 4); c.fillText(txt, q[0] + 9, q[1] + 4); };
    mark(pts[0], "#3ddc84", "start"); if (pts.length > 1) mark(pts[pts.length - 1], "#ff4d4d", "end");
    if (st.hover != null) {   // boat marker at the hovered time
      let k = 0, best = 1e18; pts.forEach((p, i) => { const dd = Math.abs(p[0] - st.hover); if (dd < best) { best = dd; k = i; } });
      const q = P(pts[k]); c.beginPath(); c.arc(q[0], q[1], 8, 0, 7); c.fillStyle = css("--magenta"); c.fill(); c.lineWidth = 2.5; c.strokeStyle = "#fff"; c.stroke();
    }
    const kf = parseFloat(CN.fmt.speed(1, 6));
    $(".hi-mapleg", host).innerHTML = '<i style="background:linear-gradient(90deg,' + [0, .25, .5, .75, 1].map(f => ramp(f * maxS)).join(",") + ')"></i><span>0</span><span>' + (maxS * kf).toFixed(0) + " " + CN.fmt.speedU() + "</span>";
    st.mapGeom = { P, pts };
  }

  function mapHover(e) {
    if (!st || !st.mapGeom) return;
    const r = e.currentTarget.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    let best = 1e9, k = -1; st.mapGeom.pts.forEach((p, i) => { const q = st.mapGeom.P(p), dd = Math.hypot(q[0] - x, q[1] - y); if (dd < best) { best = dd; k = i; } });
    if (k >= 0 && best < 30) { st.hover = st.mapGeom.pts[k][0]; drawAll(); }
  }

  function renderEvents() {
    const box = $(".hi-events", host), ev = st.data.events;
    box.innerHTML = "<h4>Events <small>" + ev.length + "</small></h4>" + (ev.length ? "" : '<div class="none">No events in this range</div>');
    ev.forEach(e => { const row = document.createElement("div"); row.className = "ev " + e.level; row.innerHTML = "<time>" + esc(tfull(e.t)) + "</time><span>" + esc(e.text) + "</span>"; row.onclick = () => { setRange(e.t - 1800, e.t + 1800); setTimeout(() => { if (st) { st.hover = e.t; drawAll(); } }, 600); }; box.appendChild(row); });
    const m = $(".hi-map", host); if (!m.dataset.b) { m.dataset.b = 1; m.onpointermove = mapHover; m.onpointerleave = () => { if (st) { st.hover = null; drawAll(); } }; }
  }

  CN.registerModule({ id: "history", mount, unmount, update() {} });
})();
