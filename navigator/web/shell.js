/* Cook Navigator shell.
 *
 * Module contract (modules/<id>/module.js):
 *   CN.registerModule({ id, mount(el), update(state), unmount() })
 * The shell loads every module listed by /api/modules, streams state from the core (server-sent events)
 * and calls update(state) on the active module for every frame.  Shared helpers live on window.CN.
 */
(function () {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const LS = {
    get(k, d) { try { const v = localStorage.getItem("cn." + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem("cn." + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
  };

  const CN = window.CN = {
    state: null, modules: {}, active: null, order: [], LS, $,
    listeners: new Set(),
    units: Object.assign({ speed: "kn", depth: "m", dist: "nm", temp: "C", sound: true }, LS.get("units", {})),
    registerModule(m) { CN.modules[m.id] = m; },
    onState(fn) { CN.listeners.add(fn); return () => CN.listeners.delete(fn); },
    async get(url) { const r = await fetch(url); if (!r.ok) throw new Error(url + " " + r.status); return r.json(); },
    async post(url, body) {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { CN.toast(j.error || ("Request failed: " + url), "warn"); throw new Error(j.error || r.status); }
      return j;
    },
    toast(text, level) {
      const t = document.createElement("div");
      t.className = "toast " + (level || ""); t.textContent = text;
      $("#toasts").appendChild(t); setTimeout(() => t.remove(), 6000);
    },
  };

  // ---------------------------------------------------------------- geometry helpers shared by modules
  CN.geo = {
    R: 3440.065,
    rad: d => d * Math.PI / 180, deg: r => r * 180 / Math.PI,
    wrap360: a => ((a % 360) + 360) % 360, wrap180: a => ((a + 180) % 360 + 360) % 360 - 180,
    dist(a, b) {
      const p1 = CN.geo.rad(a[0]), p2 = CN.geo.rad(b[0]), dp = p2 - p1, dl = CN.geo.rad(b[1] - a[1]);
      const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
      return 2 * CN.geo.R * Math.asin(Math.min(1, Math.sqrt(h)));
    },
    brg(a, b) {
      const p1 = CN.geo.rad(a[0]), p2 = CN.geo.rad(b[0]), dl = CN.geo.rad(b[1] - a[1]);
      return CN.geo.wrap360(CN.geo.deg(Math.atan2(Math.sin(dl) * Math.cos(p2),
        Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl))));
    },
  };

  // ---------------------------------------------------------------- unit formatting
  const U = {
    speed: { kn: [1, "kn"], kmh: [1.852, "km/h"], mph: [1.15078, "mph"], ms: [0.514444, "m/s"] },
    depth: { m: [1, "m"], ft: [3.28084, "ft"], fm: [0.546807, "fm"] },
    dist: { nm: [1, "nm"], km: [1.852, "km"], mi: [1.15078, "mi"] },
  };
  const dash = "---";
  const fx = (v, n) => (v === null || v === undefined || Number.isNaN(v)) ? dash : v.toFixed(n);
  CN.fmt = {
    dash,
    speed(kn, n = 1) { const u = U.speed[CN.units.speed]; return fx(kn === null ? null : kn * u[0], n); },
    speedU() { return U.speed[CN.units.speed][1]; },
    windSpeed(kn, n = 1) { return CN.fmt.speed(kn, n); },
    depth(m, n) {
      const u = U.depth[CN.units.depth]; if (n === undefined) n = u[1] === "m" ? 1 : u[1] === "ft" ? 0 : 1;
      return fx(m === null ? null : m * u[0], n);
    },
    depthU() { return U.depth[CN.units.depth][1]; },
    dist(nm, n) {
      const u = U.dist[CN.units.dist]; if (nm === null || nm === undefined) return dash;
      const v = nm * u[0]; return v.toFixed(n !== undefined ? n : v < 10 ? 2 : v < 100 ? 1 : 0);
    },
    distU() { return U.dist[CN.units.dist][1]; },
    temp(c, n = 1) { return fx(c === null ? null : (CN.units.temp === "F" ? c * 1.8 + 32 : c), n); },
    tempU() { return "°" + CN.units.temp; },
    ang(d, n = 0) { return d === null || d === undefined ? dash : CN.geo.wrap360(d).toFixed(n).padStart(3, "0"); },
    relDeg(d, n = 0) { return d === null || d === undefined ? dash : Math.abs(d).toFixed(n) + "°" + (d < 0 ? "P" : d > 0 ? "S" : ""); },   // 77°S
    rel(d, n = 0) { return d === null || d === undefined ? dash : Math.abs(d).toFixed(n) + (d < 0 ? "P" : d > 0 ? "S" : ""); },
    num(v, n = 1) { return fx(v, n); },
    lat(v) { return v === null ? dash : CN.fmt._dm(Math.abs(v), 2) + (v < 0 ? " S" : " N"); },
    lon(v) { return v === null ? dash : CN.fmt._dm(Math.abs(v), 3) + (v < 0 ? " W" : " E"); },
    _dm(a, w) { const d = Math.floor(a); return String(d).padStart(w, "0") + "°" + ((a - d) * 60).toFixed(3).padStart(6, "0") + "'"; },
    dur(sec) {
      if (sec === null || sec === undefined || !isFinite(sec)) return "--:--";
      const m = Math.round(sec / 60), h = Math.floor(m / 60);
      return h >= 100 ? Math.floor(h / 24) + "d " + (h % 24) + "h" : String(h).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
    },
    clock(epoch) { return epoch ? new Date(epoch * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "--:--"; },
  };

  /** Create a standard instrument tile.  Returns {el, set(valueText, unit, sub, cls)}. */
  CN.tile = function (label, cls) {
    const el = document.createElement("div");
    el.className = "tile " + (cls || "");
    el.innerHTML = '<div class="lbl"><span></span><span class="u"></span></div><div class="val"></div><div class="sub"></div>';
    const l = el.children[0].children, v = el.children[1], s = el.children[2];
    l[0].textContent = label;
    let last = "";
    return {
      el,
      set(text, unit, sub, state) {
        const key = text + "|" + unit + "|" + sub + "|" + state;
        if (key === last) return; last = key;
        v.innerHTML = ""; v.append(text); if (unit) { const sm = document.createElement("small"); sm.textContent = unit; v.append(sm); }
        s.textContent = sub || "";
        el.classList.toggle("stale", text === dash);
        for (const c of ["warn", "bad", "good"]) el.classList.toggle(c, state === c);
      },
      label(t) { l[0].textContent = t; },
    };
  };

  // ---------------------------------------------------------------- themes
  const themes = ["night", "day", "red"];
  function setTheme(t) { document.body.dataset.theme = t; LS.set("theme", t); CN.theme = t; CN.listeners.forEach(f => f(CN.state, "theme")); }
  CN.theme = LS.get("theme", "night"); setTheme(CN.theme);
  $("#btn-theme").onclick = () => setTheme(themes[(themes.indexOf(CN.theme) + 1) % themes.length]);

  // ---------------------------------------------------------------- settings dialog
  function openSettings() {
    const d = $("#settings"), st = (CN.state && CN.state.settings) || {};
    const seg = (key, opts) => '<span class="seg" data-key="' + key + '">' + opts.map(([v, t]) =>
      '<button data-v="' + v + '" class="' + (CN.units[key] === v ? "on" : "") + '">' + t + "</button>").join("") + "</span>";
    const num = (k, step) => '<input type="number" min="0" step="' + step + '" data-set="' + k + '" value="' + (st[k] ?? "") + '">';
    d.innerHTML = '<div class="dh"><span>Settings</span><button class="btn sm" id="set-close">Close</button></div><div class="db">' +
      "<h4>Units</h4>" +
      "<div>Speed</div>" + seg("speed", [["kn", "kn"], ["kmh", "km/h"], ["mph", "mph"], ["ms", "m/s"]]) +
      "<div>Depth</div>" + seg("depth", [["m", "m"], ["ft", "ft"], ["fm", "fm"]]) +
      "<div>Distance</div>" + seg("dist", [["nm", "nm"], ["km", "km"], ["mi", "mi"]]) +
      "<div>Temperature</div>" + seg("temp", [["C", "°C"], ["F", "°F"]]) +
      "<h4>Instruments</h4><div>Speed / wind damping (s, 0 = off)</div>" + num("damping_s", 1) +
      "<h4>Boat polar</h4><div class='polar-box'><div id='pol-cur' class='muted'>loading…</div>" +
      "<div class='pol-find'><input id='pol-q' type='search' placeholder='Find a boat, e.g. First 40, Bavaria, J/109' autocomplete='off'>" +
      "<button class='btn sm' id='pol-go'>Search</button></div><div id='pol-res'></div>" +
      "<div class='muted sm'>Polars from boatpolars.com (ORC certificate data). The simulator sails to the selected polar.</div></div>" +
      "<h4>Alarms (0 = off)</h4>" +
      "<div>Shallow water (m)</div>" + num("depth_alarm_m", 0.5) +
      "<div>Cross-track error (nm)</div>" + num("xte_alarm_nm", 0.05) +
      "<div>Waypoint arrival radius (nm)</div>" + num("arrival_nm", 0.01) +
      "<div>AIS CPA limit (nm)</div>" + num("ais_cpa_nm", 0.1) +
      "<div>AIS TCPA limit (min)</div>" + num("ais_tcpa_min", 1) +
      "<div>Alarm sound</div>" + seg("sound", [[true, "On"], [false, "Off"]]) +
      "<h4>Data</h4><div>Recorded track / trip log</div><button class='btn sm' id='set-track'>Clear track</button></div>";
    d.querySelectorAll(".seg").forEach(s => s.onclick = e => {
      const b = e.target.closest("button"); if (!b) return;
      const k = s.dataset.key, v = b.dataset.v === "true" ? true : b.dataset.v === "false" ? false : b.dataset.v;
      CN.units[k] = v; LS.set("units", CN.units);
      s.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
      CN.listeners.forEach(f => f(CN.state, "units"));
    });
    const esc = t => String(t).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const showPolar = () => fetch("/api/polar", { cache: "no-store" }).then(r => r.json()).then(p => {
      $("#pol-cur", d).innerHTML = p.name ? "Active: <b>" + esc(p.name) + "</b> · " + p.twss.length + " wind speeds · <a href='/api/polar/csv' download='" + esc(p.slug || "polar") + ".csv'>Download CSV</a>" : "No polar loaded";
    }).catch(() => { $("#pol-cur", d).textContent = "No polar loaded"; });
    showPolar();
    const res = $("#pol-res", d);
    const search = () => {
      res.textContent = "Searching…";
      fetch("/api/polar/search?q=" + encodeURIComponent($("#pol-q", d).value), { cache: "no-store" }).then(r => r.json()).then(list => {
        if (!Array.isArray(list)) throw new Error(list.error || "failed");
        res.innerHTML = list.length ? list.map(b => "<button class='btn sm pol-item' data-slug='" + esc(b.slug) + "'><b>" + esc(b.name) + "</b> <span class='muted'>" + b.loa + " m " + esc(b.type) + "</span></button>").join("") : "<div class='muted'>No boats found</div>";
      }).catch(e => { res.textContent = "Lookup failed: " + e.message; });
    };
    $("#pol-go", d).onclick = search;
    $("#pol-q", d).onkeydown = e => { if (e.key === "Enter") search(); };
    res.onclick = e => {
      const b = e.target.closest(".pol-item"); if (!b) return;
      res.textContent = "Downloading polar…";
      fetch("/api/polar/select", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ slug: b.dataset.slug }) })
        .then(r => r.json().then(j => { if (!r.ok) throw new Error(j.error); return j; }))
        .then(j => { res.textContent = "Polar set to " + j.name; showPolar(); })
        .catch(err => { res.textContent = "Failed: " + err.message; });
    };
    d.querySelectorAll("[data-set]").forEach(i => i.onchange = () => CN.post("/api/settings", { [i.dataset.set]: i.value }));
    $("#set-close", d).onclick = () => d.close();
    $("#set-track", d).onclick = () => { if (confirm("Clear the recorded track and trip log?")) CN.post("/api/track/clear"); };
    d.showModal();
  }
  $("#btn-settings").onclick = openSettings;

  // ---------------------------------------------------------------- state stream, top bar, alarms
  let audio = null, lastBeep = 0, seenEvent = 0, firstFrame = true, lastFrameAt = 0;
  function beep(level) {
    if (!CN.units.sound) return;
    const now = Date.now(); if (now - lastBeep < (level === "danger" ? 1200 : 4000)) return; lastBeep = now;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const o = audio.createOscillator(), g = audio.createGain();
      o.frequency.value = level === "danger" ? 880 : 520; g.gain.value = 0.08;
      o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.18);
    } catch (e) { /* audio blocked until first interaction */ }
  }

  function frame(s) {
    CN.state = s; lastFrameAt = Date.now();
    const gps = $("#chip-gps"), d = s.d;
    gps.textContent = d.lat === null ? "NO FIX" : "GPS " + (d.sats ?? "-") + "sat";
    gps.className = "chip " + (d.lat === null ? "bad" : "ok");
    const src = $("#chip-src"), n = s.src.nmea0183;
    src.textContent = n.connected ? "DATA OK" : "NO DATA"; src.className = "chip " + (n.connected ? "ok" : "bad");
    src.title = "NMEA 0183 " + n.host + (n.connected ? "" : " (disconnected)") + "  AIS: " + s.src.ais;
    $("#chip-clock").textContent = new Date((d.utc || s.t) * 1000).toLocaleTimeString([], { hour12: false, timeZone: "UTC" }) + " UTC";
    const al = $("#alarm"), worst = s.alarms.find(a => a.level === "danger") || s.alarms[0];
    if (worst) { al.hidden = false; al.className = "alarm " + worst.level; al.textContent = worst.text + (s.alarms.length > 1 ? "  (+" + (s.alarms.length - 1) + ")" : ""); beep(worst.level); }
    else al.hidden = true;
    for (const e of s.events) if (e.id > seenEvent) { if (!firstFrame) CN.toast(e.text, e.level); seenEvent = e.id; }
    firstFrame = false;
    CN.listeners.forEach(f => f(s));
    for (const id of CN.mounted || []) { const m = CN.modules[id]; if (m && m.update) m.update(s); }
  }

  function connect() {
    const es = new EventSource("/api/stream");
    es.onmessage = e => frame(JSON.parse(e.data));
    es.onerror = () => { const c = $("#chip-src"); c.textContent = "CORE OFFLINE"; c.className = "chip bad"; };
  }
  setInterval(() => { if (lastFrameAt && Date.now() - lastFrameAt > 3000) { const c = $("#chip-src"); c.textContent = "CORE OFFLINE"; c.className = "chip bad"; } }, 1000);

  // ---------------------------------------------------------------- module loading / navigation
  function loadScript(src) { return new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = () => rej(new Error(src)); document.head.appendChild(s); }); }

  // One module fills the view; in split screen a second module sits beside it (stacked on narrow / portrait screens).
  CN.sec = null;                                   // id of the second module, or null
  CN.mounted = [];
  function layout() {
    for (const id of CN.mounted) { const m = CN.modules[id]; if (m && m.unmount) m.unmount(); }
    const view = $("#view"); view.innerHTML = "";
    if (CN.sec && (CN.sec === CN.active || !CN.modules[CN.sec])) CN.sec = null;
    view.classList.toggle("split", !!CN.sec);
    const ids = [CN.active].concat(CN.sec ? [CN.sec] : []);
    CN.mounted = ids;
    ids.forEach((id, k) => {
      if (k === 1) {                                 // draggable divider between the two panes
        const sp = document.createElement("div"); sp.id = "splitter"; sp.tabIndex = 0; sp.setAttribute("role", "separator");
        sp.title = "Drag to resize (double-click: 50/50)"; view.appendChild(sp); wireSplitter(sp);
      }
      const pane = document.createElement("div"); pane.className = "pane"; pane.dataset.id = id; view.appendChild(pane);
      const host = document.createElement("div"); host.style.cssText = "position:absolute;inset:0"; pane.appendChild(host);
      CN.modules[id].mount(host);
    });
    view.style.setProperty("--r", CN.ratio);
    for (const id of ids) { const m = CN.modules[id]; if (CN.state && m.update) m.update(CN.state); }
    LS.set("module", CN.active); LS.set("split", CN.sec || "");
    history.replaceState(null, "", "#" + CN.active + (CN.sec ? "+" + CN.sec : ""));
    document.querySelectorAll("#rail button").forEach(b => { b.classList.toggle("active", b.dataset.id === CN.active); b.classList.toggle("also", b.dataset.id === CN.sec); });
    const sl = $("#split-l"), sr = $("#split-r"), sb = $("#btn-split");
    sb.classList.toggle("on", !!CN.sec); sl.hidden = sr.hidden = !CN.sec;
    document.body.classList.toggle("is-split", !!CN.sec);
    if (CN.sec) {
      const opts = CN.order.map(x => `<option value="${x}">${(CN.titles[x] || x)}</option>`).join("");
      sl.innerHTML = sr.innerHTML = opts; sl.value = CN.active; sr.value = CN.sec;
    }
  }
  CN.ratio = Math.min(0.8, Math.max(0.2, +LS.get("splitRatio", 0.5) || 0.5));     // share of the view taken by the first pane
  function setRatio(r, save) {
    CN.ratio = Math.min(0.8, Math.max(0.2, r)); $("#view").style.setProperty("--r", CN.ratio);
    if (save) LS.set("splitRatio", CN.ratio);
  }
  function wireSplitter(sp) {
    const stacked = () => matchMedia("(max-width:900px), (max-aspect-ratio:1/1)").matches;
    sp.onpointerdown = e => {
      e.preventDefault(); sp.setPointerCapture(e.pointerId); sp.classList.add("drag");
      const view = $("#view");
      sp.onpointermove = ev => {
        const b = view.getBoundingClientRect();
        setRatio(stacked() ? (ev.clientY - b.top) / b.height : (ev.clientX - b.left) / b.width, false);
      };
      sp.onpointerup = sp.onpointercancel = () => { sp.onpointermove = sp.onpointerup = sp.onpointercancel = null; sp.classList.remove("drag"); LS.set("splitRatio", CN.ratio); };
    };
    sp.ondblclick = () => setRatio(0.5, true);
    sp.onkeydown = e => {
      const k = stacked() ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
      if (e.key === k[0]) { setRatio(CN.ratio - 0.03, true); e.preventDefault(); }
      else if (e.key === k[1]) { setRatio(CN.ratio + 0.03, true); e.preventDefault(); }
      else if (e.key === "Home" || e.key === "Enter") { setRatio(0.5, true); e.preventDefault(); }
    };
  }
  function show(id) {
    if (!CN.modules[id]) return;
    if (CN.sec === id) CN.sec = CN.active;       // picking the other pane's page swaps them
    CN.active = id; layout();
  }
  function setSplit(on, id) {
    if (!on) CN.sec = null;
    else {
      CN.sec = (id && CN.modules[id] && id !== CN.active) ? id
        : CN.sec && CN.sec !== CN.active ? CN.sec
        : (CN.active === "chart" ? "polar" : "chart");
      if (CN.sec === CN.active || !CN.modules[CN.sec]) CN.sec = CN.order.find(x => x !== CN.active) || null;
    }
    layout();
  }
  CN.show = show; CN.setSplit = setSplit; CN.titles = {};

  async function boot() {
    let mods = [];
    try { mods = await CN.get("/api/modules"); } catch (e) { CN.toast("Cannot reach core: " + e.message, "danger"); }
    for (const m of mods) {
      try {
        if (m.css) { const l = document.createElement("link"); l.rel = "stylesheet"; l.href = "/modules/" + m.id + "/module.css"; document.head.appendChild(l); }
        await loadScript("/modules/" + m.id + "/module.js");
        const b = document.createElement("button"); b.dataset.id = m.id;
        b.innerHTML = '<span class="ico">' + (m.icon || "▣") + "</span><span>" + (m.title || m.id) + "</span>";
        CN.titles[m.id] = m.title || m.id; b.onclick = e => { if (e.shiftKey && CN.sec) setSplit(true, m.id); else show(m.id); }; $("#rail").appendChild(b); CN.order.push(m.id);
      } catch (e) { CN.toast("Module " + m.id + " failed to load", "warn"); }
    }
    connect();
    const [want, want2] = (location.hash.slice(1) || LS.get("module", "")).split("+");
    CN.active = CN.modules[want] ? want : CN.order[0];
    const sec = want2 !== undefined ? want2 : (location.hash ? "" : LS.get("split", ""));
    CN.sec = CN.modules[sec] && sec !== CN.active ? sec : null;
    layout();
    $("#btn-split").onclick = () => setSplit(!CN.sec);
    $("#split-l").onchange = e => show(e.target.value);              // swaps if it is the other pane's page
    $("#split-r").onchange = e => { if (e.target.value === CN.active) show(CN.sec); else setSplit(true, e.target.value); };   // same page as the left: swap
  }
  boot();
})();
