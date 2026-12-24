/* Chart module: slippy-map chart plotter on a canvas (rotatable), OpenSeaMap seamarks,
 * route / waypoints / track / AIS overlays.  Tiles come through the core's caching proxy. */
(function () {
  "use strict";
  const CN = window.CN, $ = CN.$, G = CN.geo, LS = CN.LS, T = 256;
  const css = n => getComputedStyle(document.body).getPropertyValue(n).trim();
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function px(lat, lon, z) {
    const s = T * Math.pow(2, z), sl = Math.sin(G.rad(clamp(lat, -85.05, 85.05)));
    return [(lon + 180) / 360 * s, (0.5 - Math.log((1 + sl) / (1 - sl)) / (4 * Math.PI)) * s];
  }
  function unpx(x, y, z) {
    const s = T * Math.pow(2, z);
    return [G.deg(Math.atan(Math.sinh(Math.PI * (1 - 2 * y / s)))), x / s * 360 - 180];
  }

  // ---- persistent module state (survives switching screens)
  const view = Object.assign({ lat: 50.8, lon: -1.3, zoom: 12, follow: true, center: false, mode: "course", rot: 0 }, LS.get("chart.view", {}));
  view.rot = 0;
  const opts = Object.assign({ osm: true, seamark: true, track: true, ais: true, route: true, marinas: true, depth: false, soundings: false, tides: false, currents: false, waves: false, wind: false, weather: false, isobars: false }, LS.get("chart.opts", {}));
  const tiles = new Map();
  let track = [], route = { points: [], active: 0 }, wpts = [], revSeen = {}, lastCourse = null;

  const MAR_MINZ = 8;
  const NAVSTAT = ["Under way (engine)", "At anchor", "Not under command", "Restricted manoeuvrability", "Constrained by draught", "Moored", "Aground", "Fishing", "Under way sailing"];
  function typeName(t, kind) {
    const K = { cargo: "Cargo ship", tanker: "Tanker", ferry: "Passenger ferry", sail: "Sailing vessel", motor: "Motor / pleasure craft", fish: "Fishing vessel", tug: "Tug" };
    if (t >= 20 && t < 30) return "Wing in ground"; if (t === 30) return "Fishing"; if (t === 31 || t === 32) return "Towing"; if (t === 33) return "Dredging"; if (t === 34) return "Diving ops";
    if (t === 35) return "Military"; if (t === 36) return "Sailing"; if (t === 37) return "Pleasure craft"; if (t >= 40 && t < 50) return "High-speed craft"; if (t === 50) return "Pilot vessel";
    if (t === 51) return "Search & rescue"; if (t === 52) return "Tug"; if (t === 53) return "Port tender"; if (t === 55) return "Law enforcement"; if (t >= 60 && t < 70) return "Passenger";
    if (t >= 70 && t < 80) return "Cargo"; if (t >= 80 && t < 90) return "Tanker"; if (t >= 90 && t < 100) return "Other"; return K[kind] || "Unknown type";
  }
  // ---- AIS vessel icons: one silhouette per vessel type (bow up, drawn in a +-12 box); `f` details are light, `s` are dark strokes
  const AIS_SHAPES = {
    cargo:  { main: "M0-11 L4-6 L4 10 L-4 10 L-4-6Z", det: [{ d: "M-3 4 h6 v5 h-6z", f: 1 }, { d: "M-4-1 h8 M-4-5 h8", s: 1 }] },
    tanker: { main: "M0-11 C5-8 5-4 5 0 L5 9 Q5 11 3 11 L-3 11 Q-5 11 -5 9 L-5 0 C-5-4 -5-8 0-11Z", det: [{ d: "M-5-2 h10 M-5 3 h10", s: 1 }, { d: "M-2.5 6.5 h5 v3.5 h-5z", f: 1 }] },
    passenger: { main: "M0-10 L5-5 L5 10 L-5 10 L-5-5Z", det: [{ d: "M-3-2 h6 v9 h-6z", f: 1 }, { d: "M-3 1 h6 M-3 4 h6", s: 1 }] },
    sail:   { main: "M0-9 C3-4 3 4 2 9 L-2 9 C-3 4 -3-4 0-9Z", det: [{ d: "M1-8 L8 5 L1 5Z", f: 1 }, { d: "M1-8 L8 5 L1 5Z", s: 1 }] },
    motor:  { main: "M0-8 C4-4 4 6 3 8 L-3 8 C-4 6 -4-4 0-8Z", det: [{ d: "M-2.2 0 h4.4 v3.4 h-4.4z", f: 1 }] },
    fish:   { main: "M0-9 L4-3 L3 9 L-3 9 L-4-3Z", det: [{ d: "M0-3 L-10-10 M0-3 L10-10", s: 1 }, { d: "M0 2 m-1.8 0 a1.8 1.8 0 1 0 3.6 0 a1.8 1.8 0 1 0-3.6 0", f: 1 }] },
    tug:    { main: "M0-8 L6-4 L6 8 L-6 8 L-6-4Z", det: [{ d: "M0 3 m-2.4 0 a2.4 2.4 0 1 0 4.8 0 a2.4 2.4 0 1 0-4.8 0", f: 1 }, { d: "M-6-4 L6-4", s: 1 }] },
    fast:   { main: "M0-11 L8 9 L0 5 L-8 9Z", det: [{ d: "M0-5 L0 3", s: 1 }] },
    service: { main: "M0-10 L8 0 L0 10 L-8 0Z", det: [{ d: "M0-4 V4 M-4 0 H4", s: 1 }] },
    other:  { main: "M0-9 L6 7 L0 4 L-6 7Z", det: [] },
  };
  const AIS_CATS = { cargo: "Cargo", tanker: "Tanker", passenger: "Passenger / ferry", sail: "Sailing", motor: "Pleasure / motor", fish: "Fishing", tug: "Tug / towing", fast: "High-speed craft", service: "Pilot / SAR / military / law", other: "Other / unknown" };
  const AIS_PATHS = {};
  for (const k in AIS_SHAPES) AIS_PATHS[k] = { main: new Path2D(AIS_SHAPES[k].main), det: AIS_SHAPES[k].det.map(x => Object.assign({ p: new Path2D(x.d) }, x)) };
  function aisCat(t, kind) {
    if (t >= 70 && t < 80 || kind === "cargo") return "cargo";
    if (t >= 80 && t < 90 || kind === "tanker") return "tanker";
    if (t >= 60 && t < 70 || kind === "ferry") return "passenger";
    if (t === 36 || kind === "sail") return "sail";
    if (t === 37 || kind === "motor") return "motor";
    if (t === 30 || kind === "fish") return "fish";
    if (t === 31 || t === 32 || t === 52 || kind === "tug") return "tug";
    if (t >= 40 && t < 50 || (t >= 20 && t < 30)) return "fast";
    if (t === 35 || t === 50 || t === 51 || t === 53 || t === 55) return "service";
    return "other";
  }
  function drawAisIcon(c, cat, col, sc, alpha) {
    const P = AIS_PATHS[cat] || AIS_PATHS.other;
    c.save(); c.scale(sc, sc); c.globalAlpha = alpha; c.fillStyle = col; c.fill(P.main);
    c.globalAlpha = 1; c.lineWidth = 1.5 / sc; c.strokeStyle = "#000"; c.stroke(P.main);
    c.lineJoin = "round"; c.lineCap = "round";
    for (const x of P.det) { if (x.f) { c.fillStyle = "rgba(255,255,255,.88)"; c.fill(x.p); c.lineWidth = 0.8 / sc; c.strokeStyle = "rgba(0,0,0,.6)"; c.stroke(x.p); } else { c.lineWidth = 1.2; c.strokeStyle = "rgba(0,0,0,.65)"; c.stroke(x.p); } }
    c.restore();
  }
  function aisSvg(cat, col) {
    const S = AIS_SHAPES[cat] || AIS_SHAPES.other;
    return `<svg class="ais-ic" viewBox="-12 -12 24 24" width="18" height="18"><path d="${S.main}" style="fill:${col}" stroke="#000" stroke-width="1.5"/>` +
      S.det.map(x => x.f ? `<path d="${x.d}" fill="rgba(255,255,255,.88)" stroke="rgba(0,0,0,.6)" stroke-width=".8"/>` : `<path d="${x.d}" fill="none" stroke="rgba(0,0,0,.65)" stroke-width="1.2" stroke-linecap="round"/>`).join("") + "</svg>";
  }
  function advance(lat, lon, sog, cog, min) {   // dead-reckon a position forward
    const d = (sog || 0) * min / 60, c = G.rad(cog || 0);
    return [lat + d * Math.cos(c) / 60, lon + d * Math.sin(c) / (60 * Math.cos(G.rad(lat)))];
  }
  let selected = null, lastList = 0;

  // ---- depth layer: Open Waters Seascape Terrarium DEM tiles, decoded and shaded in the browser
  // pixel value v = R*256 + G + B/256 - 32768 (metres): v<0 depth below datum, 0 water of unknown depth, 1 drying, 2 land.
  const DEPTH_PX = 512, DEPTH_MAXZ = 14, depthTiles = new Map();
  const CODE_UNKNOWN = 65533, CODE_DRYING = 65534, CODE_LAND = 65535;
  const BANDS = [[0.55, "255,70,70"], [0.55, "60,150,230"], [0.5, "110,185,240"], [0.4, "170,215,245"], [0.3, "215,235,250"], [0.15, "255,255,255"]];
  function depthBandsM(safety) { return [...new Set([Math.max(0.5, safety || 2), 5, 10, 20, 50])].sort((a, b) => a - b); }
  function shadeDepth(t, safety) {
    const th = depthBandsM(safety), n = DEPTH_PX, dm = t.dm, bandOf = new Int8Array(n * n);
    for (let i = 0; i < dm.length; i++) {
      const c = dm[i];
      if (c === CODE_DRYING) bandOf[i] = -2; else if (c >= CODE_UNKNOWN) bandOf[i] = -1;
      else { const d = c / 4; let b = 0; while (b < th.length && d >= th[b]) b++; bandOf[i] = b; }
    }
    const img = t.ctx.createImageData(n, n), o = img.data;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const i = y * n + x, b = bandOf[i], p = i * 4;
      if (b === -1) continue;
      if (b === -2) { o[p] = 190; o[p + 1] = 200; o[p + 2] = 90; o[p + 3] = 130; continue; }
      const [a, rgb] = BANDS[Math.min(b, BANDS.length - 1)], [r, g, bl] = rgb.split(",");
      const edge = (x < n - 1 && bandOf[i + 1] >= 0 && bandOf[i + 1] !== b) || (y < n - 1 && bandOf[i + n] >= 0 && bandOf[i + n] !== b);
      if (edge) { o[p] = 20; o[p + 1] = 70; o[p + 2] = 140; o[p + 3] = 210; } else { o[p] = +r; o[p + 1] = +g; o[p + 2] = +bl; o[p + 3] = Math.round(a * 255); }
    }
    t.ctx.putImageData(img, 0, 0); t.safety = safety;
  }
  function getDepthTile(z, x, y, request) {
    const k = z + "/" + x + "/" + y; let t = depthTiles.get(k);
    if (!t && request) {
      t = { ok: false, fail: false, size: DEPTH_PX, img: document.createElement("canvas") };
      t.img.width = t.img.height = DEPTH_PX; t.ctx = t.img.getContext("2d", { willReadFrequently: true });
      const im = new Image();
      im.onload = () => {
        try {
          const c = document.createElement("canvas"); c.width = c.height = DEPTH_PX;
          const cx = c.getContext("2d", { willReadFrequently: true }); cx.drawImage(im, 0, 0, DEPTH_PX, DEPTH_PX);
          const px = cx.getImageData(0, 0, DEPTH_PX, DEPTH_PX).data, dm = new Uint16Array(DEPTH_PX * DEPTH_PX);
          for (let i = 0; i < dm.length; i++) {
            const v = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
            dm[i] = v < -0.001 ? Math.min(65000, Math.round(-v * 4)) : v < 0.5 ? CODE_UNKNOWN : v < 1.5 ? CODE_DRYING : CODE_LAND;
          }
          t.dm = dm; shadeDepth(t, CN.state ? CN.state.settings.depth_alarm_m : 2); t.ok = true; Chart.redraw();
        } catch (e) { t.fail = true; }
      };
      im.onerror = () => { t.fail = true; };
      im.src = "/tiles/depth/" + k + ".png";
      depthTiles.set(k, t);
      if (depthTiles.size > 70) { let n = 0; for (const key of depthTiles.keys()) { depthTiles.delete(key); if (++n > 20) break; } }
    }
    return t;
  }
  // ---- spot soundings: Seascape vector tiles ('soundings' point layer), decoded by web/mvt.js
  const SOUND_MAXZ = 15, soundTiles = new Map(), SUBFM = "₀₁₂₃₄₅";
  function getSoundTile(z, x, y) {
    const k = z + "/" + x + "/" + y; let t = soundTiles.get(k);
    if (t) return t;
    t = { ok: false, pts: [] }; soundTiles.set(k, t);
    fetch("/tiles/soundings/" + k + ".png").then(r => r.ok ? r.arrayBuffer() : null).then(buf => {
      if (buf) {
        const r = window.decodeMvtPoints(buf, "soundings"), n = Math.pow(2, z), E = r.extent;
        for (const p of r.points) {
          if (p.x < 0 || p.y < 0 || p.x >= E || p.y >= E || p.props.depth_m === undefined) continue;   // skip neighbour buffer
          const lon = (x + p.x / E) / n * 360 - 180, lat = G.deg(Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + p.y / E) / n))));
          t.pts.push({ lat, lon, m: p.props.depth_m, ft: p.props.depth_ft, fm: p.props.depth_fm, prime: !!p.props.prime });
        }
        t.pts.sort((a, b) => (b.prime - a.prime) || (a.m - b.m));   // shoals and prime soundings win label collisions
      }
      t.ok = true; Chart.redraw();
    }).catch(() => { t.ok = true; });
    if (soundTiles.size > 150) { let n = 0; for (const key of soundTiles.keys()) { soundTiles.delete(key); if (++n > 40) break; } }
    return t;
  }
  function soundText(p) {
    const u = CN.units.depth;
    if (u === "ft") return String(p.ft);
    if (u === "fm") return p.ft < 66 && p.ft % 6 ? Math.floor(p.ft / 6) + SUBFM[p.ft % 6] : String(p.fm);
    return p.m < 21 ? p.m.toFixed(1) : String(Math.round(p.m));
  }

  // ---- tide heights (stations) and tidal currents (stations + model grid), served by the core
  const mar = { items: [], notes: {}, key: "", at: 0, busy: false, wantAt: 0, wantKey: "", retryAt: 0, seq: 0 };   // marinas from OpenStreetMap + the user's own notes
  const marine = { tides: [], cur: { stations: [], model: [] }, tideKey: "", curKey: "", tideAt: 0, curAt: 0, want: "", wantAt: 0, busy: false, credit: "", fail: {}, waves: [], waveKey: "", waveAt: 0, wx: [], wxKey: "", wxAt: 0, xRes: 4, iso: [], isoRes: 1, isoKey: "", isoAt: 0, fh: 0, wTime: "", xTime: "" };
  const TIDE_MINZ = 7, CUR_MINZ = 10, WAVE_MINZ = 9, WX_MINZ = 8, ISO_MINZ = 3;
  const WIND_COL = kn => kn < 7 ? "#8ec5ff" : kn < 17 ? "#34c97a" : kn < 22 ? "#d6d63a" : kn < 28 ? "#ffb020" : kn < 34 ? "#ff5a4d" : "#e0309a";
  const WX = c => c == null ? ["❔", "—"] : c === 0 ? ["☀️", "Clear"] : c <= 2 ? ["🌤️", "Partly cloudy"] : c === 3 ? ["☁️", "Overcast"] : c <= 48 ? ["🌫️", "Fog"] : c <= 57 ? ["🌦️", "Drizzle"] : c <= 67 ? ["🌧️", "Rain"] : c <= 77 ? ["❄️", "Snow"] : c <= 82 ? ["🌦️", "Showers"] : c <= 86 ? ["🌨️", "Snow showers"] : ["⛈️", "Thunderstorm"];
  const visTxt = m => m == null ? "—" : m >= 18520 ? ">10 nm" : (m / 1852).toFixed(m < 9260 ? 1 : 0) + " nm";
  // Douglas sea state from significant wave height (m)
  const SEA = [[0.1, 1, "Calm (rippled)"], [0.5, 2, "Smooth"], [1.25, 3, "Slight"], [2.5, 4, "Moderate"], [4, 5, "Rough"], [6, 6, "Very rough"], [9, 7, "High"], [14, 8, "Very high"], [1e9, 9, "Phenomenal"]];
  const seaState = h => h < 0.01 ? [0, "Calm (glassy)"] : (SEA.find(x => h < x[0]) || SEA[8]).slice(1);
  const SEA_COL = ["#4fd0ff", "#4fd0ff", "#34c97a", "#9ad63a", "#ffb020", "#ff7a30", "#ff4d4d", "#e0309a", "#b04dff", "#b04dff"];
  function tideState(st, t) {   // cosine interpolation between the surrounding high/low waters
    const ex = st.ex; if (!ex || ex.length < 2) return null;
    for (let i = 0; i < ex.length - 1; i++) {
      if (ex[i].t <= t && t < ex[i + 1].t) {
        const f = (t - ex[i].t) / (ex[i + 1].t - ex[i].t);
        return { h: ex[i].h + (ex[i + 1].h - ex[i].h) * (1 - Math.cos(Math.PI * f)) / 2, rising: ex[i + 1].high, next: ex[i + 1], i };
      }
    }
    return null;
  }
  const waveFt = () => CN.units.depth === "ft";
  const waveH = (m, n = 1) => (waveFt() ? (m * 3.28084).toFixed(n) : m.toFixed(n)) + (waveFt() ? " ft" : " m");
  const hhmm = t => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const curColor = kn => kn < 1 ? "#34c97a" : kn < 2 ? "#ffb020" : "#ff4d4d";

  /** Charted depth in metres at a position from the loaded tiles: number, "drying", "land" or null (not available). */
  function depthAt(lat, lon) {
    for (let z = Math.min(Math.floor(view.zoom), DEPTH_MAXZ); z >= 4; z--) {
      const w = px(lat, lon, z), wx = w[0] * 2, wy = w[1] * 2, tx = Math.floor(wx / DEPTH_PX), ty = Math.floor(wy / DEPTH_PX);
      const t = getDepthTile(z, tx, ty, false);
      if (t && t.ok) {
        const c = t.dm[Math.min(DEPTH_PX - 1, Math.floor(wy - ty * DEPTH_PX)) * DEPTH_PX + Math.min(DEPTH_PX - 1, Math.floor(wx - tx * DEPTH_PX))];
        return c === CODE_LAND ? "land" : c === CODE_DRYING ? "drying" : c === CODE_UNKNOWN ? null : c / 4;
      }
    }
    return null;
  }
  function depthLine(ll) {
    if (!opts.depth) return "";
    const d = depthAt(ll[0], ll[1]);
    if (d === null) return "";
    return `<div>Charted depth <b>${typeof d === "number" ? "≈ " + CN.fmt.depth(d) + " " + CN.fmt.depthU() : d}</b></div>`;
  }

  function getTile(layer, z, x, y, request) {
    const k = layer + "/" + z + "/" + x + "/" + y;
    let t = tiles.get(k);
    if (!t && request) {
      t = { ok: false, fail: false, img: new Image() };
      t.img.onload = () => { t.ok = true; Chart.redraw(); };
      t.img.onerror = () => { t.fail = true; };
      t.img.src = "/tiles/" + k + ".png";
      tiles.set(k, t);
      if (tiles.size > 700) { let n = 0; for (const key of tiles.keys()) { tiles.delete(key); if (++n > 150) break; } }
    }
    return t;
  }

  const Chart = {
    id: "chart",
    redraw() { if (Chart._raf || !Chart._mounted) return; Chart._raf = requestAnimationFrame(() => { Chart._raf = 0; Chart.draw(); }); },

    mount(host) {
      Chart._mounted = true;
      Chart._windSet = false;
      host.innerHTML = `<div class="ch-root">
        <canvas class="ch-tiles"></canvas><canvas class="ch-over"></canvas>
        <div class="ch-bar"><div class="ch-wind" title="Wind: apparent (white) and true (blue)"><svg viewBox="0 0 400 400"></svg><div class="cw-t"><div><b>AWS</b><span class="cw-aws">---</span><i class="cw-awa"></i></div><div class="cw-true"><b>TWS</b><span class="cw-tws">---</span><i class="cw-twa"></i></div></div></div></div>
        <div class="ch-ctl">
          <button class="btn icon" data-a="zin" title="Zoom in">＋</button>
          <button class="btn icon" data-a="zout" title="Zoom out">－</button>
          <button class="btn icon" data-a="mode" title="Orientation">N</button>
          <button class="btn icon" data-a="follow" title="Centre on boat">⌖</button>
          <button class="btn icon" data-a="lock" title="Keep boat centred"><svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3.5" fill="currentColor"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5"/></svg></button>
          <button class="btn icon" data-a="layers" title="Layers">☰</button>
          <button class="btn icon" data-a="route" title="Route">⚑</button>
          <button class="btn icon" data-a="ais" title="AIS targets">⛴</button>
          <button class="btn icon mob" data-a="mob" title="Man overboard">MOB</button>
        </div>
        <div class="ch-panel ch-layers" hidden></div>
        <div class="ch-panel ch-route" hidden></div>
        <div class="ch-panel ch-ais" hidden></div>
        <div class="ch-panel ch-tgt" hidden></div>
        <div class="ch-panel ch-pop" hidden></div>
        <div class="ch-time" hidden><button class="ch-t-now" title="Now">Now</button><button class="ch-t-m" title="-3 h">−3h</button><input class="ch-t-r" type="range" min="0" max="72" step="1" value="0"><button class="ch-t-p" title="+3 h">+3h</button><span class="ch-t-l">Now</span></div>
        <div class="ch-legends"><div class="ch-mlegend ch-legend" hidden></div><div class="ch-legend ch-dlegend" hidden></div></div>
        <div class="ch-nopos" hidden>NO POSITION</div>
        <div class="ch-eng" hidden></div>
        <div class="ch-move" hidden><span></span><button class="btn sm">Cancel</button></div>
        <div class="ch-attr">© OpenStreetMap contributors · © OpenSeaMap</div>
      </div>`;
      const q = s => $(s, host);
      Chart.host = host; Chart.tc = q(".ch-tiles"); Chart.oc = q(".ch-over"); Chart.pop = q(".ch-pop");
      Chart.aisEl = q(".ch-ais"); Chart.tgtEl = q(".ch-tgt"); Chart.layersEl = q(".ch-layers"); Chart.routeEl = q(".ch-route"); Chart.ctl = q(".ch-ctl"); Chart.nopos = q(".ch-nopos"); Chart.eng = q(".ch-eng"); Chart.moveEl = q(".ch-move"); Chart.moveEl.querySelector("button").onclick = () => Chart.endMove();
      Chart.tctx = Chart.tc.getContext("2d"); Chart.octx = Chart.oc.getContext("2d");
      Chart.W = 0;

      // data bar
      const defs = [
        ["SOG", s => [CN.fmt.speed(s.d.sog), CN.fmt.speedU()]],
        ["COG", s => [CN.fmt.ang(s.d.cog), "°T"]],
        ["Depth", s => [CN.fmt.depth(s.d.depth), CN.fmt.depthU(), "", s.d.depth !== null && s.settings.depth_alarm_m > 0 && s.d.depth < s.settings.depth_alarm_m ? "bad" : ""]],
        ["TWD", s => [CN.fmt.ang(s.d.twd), "°T", s.d.tws === null ? "" : "TWS " + CN.fmt.windSpeed(s.d.tws)]],
        ["BTW", s => [s.nav.btw === undefined ? CN.fmt.dash : CN.fmt.ang(s.nav.btw), "°T", s.nav.wp ? s.nav.wp.name : ""]],
        ["DTW", s => [s.nav.dtw === undefined ? CN.fmt.dash : CN.fmt.dist(s.nav.dtw), CN.fmt.distU()]],
        ["VMG", s => s.nav.vmg_wp == null ? [CN.fmt.dash, CN.fmt.speedU(), "to waypoint"] : [CN.fmt.speed(s.nav.vmg_wp), CN.fmt.speedU(), "to waypoint"]],
        ["TTG", s => [CN.fmt.dur(s.nav.ttg), "", s.nav.eta ? "ETA " + CN.fmt.clock(s.nav.eta) : ""]],
      ];
      Chart.bar = defs.map(([label, fn]) => ({ t: CN.tile(label), fn }));
      Chart.bar.forEach((b, i) => { const e = b.t.el, side = i < 4 ? 0 : 3; e.style.gridColumn = String(side + (i % 2) + 1); e.style.gridRow = String(((i % 4) >> 1) + 1); q(".ch-bar").appendChild(e); });
      Chart.buildWind(q(".ch-wind svg"));

      Chart.ctl.onclick = e => {
        const b = e.target.closest("button"); if (!b) return;
        const a = b.dataset.a;
        if (a === "zin") Chart.zoomBy(1); else if (a === "zout") Chart.zoomBy(-1);
        else if (a === "mode") { view.mode = { north: "course", course: "head", head: "north" }[view.mode]; Chart.syncCtl(); Chart.redraw(); }
        else if (a === "follow") { view.follow = true; Chart.syncCtl(); Chart.redraw(); }
        else if (a === "lock") { view.center = !view.center; if (view.center) view.follow = true; Chart.syncCtl(); Chart.redraw(); }
        else if (a === "layers") { Chart.layersEl.hidden = !Chart.layersEl.hidden; Chart.routeEl.hidden = Chart.aisEl.hidden = true; Chart.renderLayers(); }
        else if (a === "route") { Chart.routeEl.hidden = !Chart.routeEl.hidden; Chart.layersEl.hidden = Chart.aisEl.hidden = true; Chart.renderRoute(); }
        else if (a === "ais") { Chart.aisEl.hidden = !Chart.aisEl.hidden; Chart.layersEl.hidden = Chart.routeEl.hidden = true; Chart.renderAisList(true); }
        else if (a === "mob") {
          if (!b.classList.contains("arm")) { b.classList.add("arm"); b.textContent = "CONFIRM"; setTimeout(() => { b.classList.remove("arm"); b.textContent = "MOB"; }, 3000); }
          else { b.classList.remove("arm"); b.textContent = "MOB"; CN.post("/api/mob").catch(() => {}); }
        }
      };
      { const tb = $(".ch-time", Chart.host);
        $(".ch-t-r", tb).oninput = e => Chart.setForecast(+e.target.value);
        $(".ch-t-now", tb).onclick = () => Chart.setForecast(0);
        $(".ch-t-m", tb).onclick = () => Chart.setForecast(marine.fh - 3);
        $(".ch-t-p", tb).onclick = () => Chart.setForecast(marine.fh + 3);
        tb.addEventListener("pointerdown", e => e.stopPropagation()); }
      Chart.syncCtl(); Chart.syncLegend(); Chart.syncTime();
      Chart.bindPointer(Chart.oc);
      Chart.ro = new ResizeObserver(() => Chart.resize()); Chart.ro.observe(host);
      Chart.unTheme = CN.onState((s, kind) => { if (kind) Chart.redraw(); });
      Chart.resize();
      Chart.loadTrack(); Chart.loadRoute(); Chart.loadWpts(); Chart.loadNotes();
      if (selected) Chart.buildTgt();
    },

    unmount() {
      Chart._mounted = false;
      cancelAnimationFrame(Chart._raf); Chart._raf = 0;
      if (Chart.ro) Chart.ro.disconnect();
      if (Chart.unTheme) Chart.unTheme();
      LS.set("chart.view", { lat: view.lat, lon: view.lon, zoom: view.zoom, follow: view.follow, center: view.center, mode: view.mode });
    },

    syncCtl() {
      const m = $('[data-a="mode"]', Chart.ctl), f = $('[data-a="follow"]', Chart.ctl);
      m.textContent = { north: "N", course: "C", head: "H" }[view.mode];
      m.title = { north: "North up", course: "Course up", head: "Heading up" }[view.mode];
      f.style.display = view.follow ? "none" : "";
      const k = $('[data-a="lock"]', Chart.ctl); k.classList.toggle("on", !!view.center);
      k.title = view.center ? "Boat locked to centre (tap to release)" : "Keep boat centred";
    },

    syncLegend() {
      Chart.syncMarineLegend(); Chart.syncTime();
      const el = $(".ch-dlegend", Chart.host); if (!el) return;
      el.hidden = !opts.depth; if (!opts.depth) return;
      const th = depthBandsM(CN.state ? CN.state.settings.depth_alarm_m : 2), f = v => CN.fmt.depth(v, CN.units.depth === "m" ? (v < 1 ? 1 : 0) : 0), u = CN.fmt.depthU(), cols = BANDS.map(b => `rgba(${b[1]},${Math.max(b[0], 0.5)})`);
      const lbl = ["< " + f(th[0]), f(th[0]) + "–" + f(th[1]), f(th[1]) + "–" + f(th[2]), f(th[2]) + "–" + f(th[3]), f(th[3]) + "–" + f(th[4]), "> " + f(th[4])];
      el.innerHTML = `<b>Depth (${u})</b>` + lbl.map((l, i) => `<div><i style="background:${cols[i]}"></i>${l}</div>`).join("") + `<small>approximate · not for navigation</small>`;
      Chart._legendKey = th.join() + CN.units.depth;
    },

    // forecast time slider (waves, wind, weather): hours from now, 0..72
    syncTime() {
      const el = $(".ch-time", Chart.host); if (!el) return;
      const on = opts.waves || opts.wind || opts.weather || opts.isobars; el.hidden = !on; if (!on) return;
      const iso = (opts.waves && !opts.wind && !opts.weather ? marine.wTime : marine.xTime) || marine.xTime || marine.wTime;
      const t = iso ? new Date(iso + ":00Z") : new Date(Date.now() + marine.fh * 3600e3);
      $(".ch-t-r", el).value = marine.fh;
      $(".ch-t-l", el).textContent = (marine.fh ? "+" + marine.fh + " h · " : "Now · ") + t.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
      $(".ch-t-now", el).disabled = !marine.fh;
    },
    setForecast(h) {
      marine.fh = clamp(Math.round(h), 0, 72); Chart.syncTime();
      clearTimeout(Chart._fcT); Chart._fcT = setTimeout(() => Chart.refreshMarine(true), 150);
    },

    syncAttr() {
      const at = Chart._ais_at || "", akey = at + "|" + opts.depth + opts.soundings + opts.tides + opts.currents + opts.waves + opts.wind + opts.weather + opts.isobars + marine.credit;
      if (akey === Chart._attr) return; Chart._attr = akey;
      $(".ch-attr", Chart.host).textContent = "© OpenStreetMap contributors · © OpenSeaMap" + (opts.depth || opts.soundings ? " · Depth: © Open Waters Seascape" : "") +
        (opts.tides ? " · Tides: Open Waters" + (marine.credit ? " / " + marine.credit : "") : "") + (opts.currents ? " · Currents: Open-Meteo.com, Open Waters" : "") + (opts.waves ? " · Waves: Open-Meteo.com (model)" : "") + (opts.wind || opts.weather || opts.isobars ? " · Weather: Open-Meteo.com" : "") +
        (at ? " · AIS: " + at.replace(/https?:\/\//g, "") : "");
    },

    syncMarineLegend() {
      const el = $(".ch-mlegend", Chart.host); if (!el) return;
      const parts = [];
      if (opts.currents) parts.push(`<b>Current (${CN.fmt.speedU()})</b>` + [["<1", 0.5], ["1–2", 1.5], [">2", 2.5]].map(([l, v]) => `<div><i style="background:${curColor(v)}"></i>${l.replace(/[\d.]+/g, m => CN.fmt.speed(+m, 0))}</div>`).join("") + `<small>arrow = flows towards · thin = model</small>`);
      if (opts.waves) parts.push(`<b>Sea state (Hs, ${waveFt() ? "ft" : "m"})</b>` + [[0.3, "1–2 <0.5"], [0.9, "3 0.5–1.25"], [1.9, "4 1.25–2.5"], [3.2, "5 2.5–4"], [5, "6 4–6"], [7, "7+ >6"]].map(([v, l]) => `<div><i style="background:${SEA_COL[seaState(v)[0]]}"></i>${l}</div>`).join("") + `<small>arrow = direction waves travel · model</small>`);
      if (opts.wind) parts.push(`<b>Wind (kn)</b>` + [[3, "<7"], [12, "7–16"], [19, "17–21"], [25, "22–27"], [31, "28–33"], [38, "34+"]].map(([v, l]) => `<div><i style="background:${WIND_COL(v)}"></i>${l}</div>`).join("") + `<small>barb: pennant 50 · long 10 · short 5 · points into the wind · forecast</small>`);
      if (opts.tides) parts.push(`<b>Tide height</b><div>↑ rising  ↓ falling</div><small>above chart datum · predicted</small>`);
      el.hidden = !parts.length; el.innerHTML = parts.join("<hr>");
    },

    // fetch tide/current data for the visible area (debounced; the core caches upstream requests)
    refreshMarine(fast) {
      if (!Chart._mounted || !Chart.W || (!opts.tides && !opts.currents && !opts.waves && !opts.wind && !opts.weather && !opts.isobars)) return;
      const c = [[0, 0], [Chart.W, 0], [0, Chart.H], [Chart.W, Chart.H]].map(p => Chart.screenToLatLon(p[0], p[1]));
      let la0 = Math.min(...c.map(p => p[0])), la1 = Math.max(...c.map(p => p[0])), lo0 = Math.min(...c.map(p => p[1])), lo1 = Math.max(...c.map(p => p[1]));
      const mla = (la1 - la0) * 0.08, mlo = (lo1 - lo0) * 0.08;
      const bb = [clamp(lo0 - mlo, -180, 180), clamp(la0 - mla, -90, 90), clamp(lo1 + mlo, -180, 180), clamp(la1 + mla, -90, 90)].map((v, i) => i < 2 ? Math.floor(v * 10) / 10 : Math.ceil(v * 10) / 10).join(",");
      const now = Date.now(), want = (opts.tides && view.zoom >= TIDE_MINZ ? "t" : "") + (opts.currents && view.zoom >= CUR_MINZ ? "c" : "") + (opts.waves && view.zoom >= WAVE_MINZ ? "w" : "") + ((opts.wind || opts.weather) && view.zoom >= WX_MINZ ? "x" : "") + (opts.isobars && view.zoom >= ISO_MINZ ? "i" : "");
      if (!want) return;
      const key = bb + "|" + want + "|" + marine.fh;
      if (key !== marine.want) { marine.want = key; marine.wantAt = fast ? now - 1000 : now; if (!fast) { setTimeout(() => Chart.refreshMarine(), 800); return; } }   // wait for the view to settle
      if (now - marine.wantAt < 700 || marine.busy) return;
      const lat0 = (la0 + la1) / 2, lon0 = (lo0 + lo1) / 2, hLat = clamp(Math.max((la1 - la0) / 2, 2), 2, 40), hLon = clamp(Math.max((lo1 - lo0) / 2, 3), 3, 60);
      const ibb = [clamp(Math.floor(lon0 - hLon), -180, 180), clamp(Math.floor(lat0 - hLat), -90, 90), clamp(Math.ceil(lon0 + hLon), -180, 180), clamp(Math.ceil(lat0 + hLat), -90, 90)].join(",");   // isobars need a wide area
      const tag = k => k === "isoKey" ? ibb + "|" + marine.fh : (k === "waveKey" || k === "wxKey") ? bb + "|" + marine.fh : bb;
      const need = (f, k, at) => f && !(marine.fail[k] && marine.fail[k][0] === tag(k) && now - marine.fail[k][1] < 60000) && (marine[k] !== tag(k) || now - marine[at] > 300000);
      const go = (url, k, at, apply) => { const tg = tag(k); marine.busy = true; CN.get(url).then(d => { apply(d); marine[k] = tg; marine[at] = Date.now(); Chart.syncAttr && Chart.syncAttr(); Chart.redraw(); }).catch(() => { marine.fail[k] = [tg, Date.now()]; if (k === "curKey") marine.cur = { stations: [], model: [] }; if (k === "waveKey") marine.waves = []; if (k === "wxKey") marine.wx = []; if (k === "isoKey") marine.iso = []; Chart.redraw(); }).finally(() => { marine.busy = false; setTimeout(() => Chart.refreshMarine(), 50); }); };
      if (need(want.includes("t"), "tideKey", "tideAt")) go("/api/tides?bbox=" + bb, "tideKey", "tideAt", d => { marine.tides = d.map(st => Object.assign(st, { ex: st.extremes.map(e => ({ t: Date.parse(e.t), h: e.h, high: e.high })) })); marine.credit = [...new Set(d.map(x => x.credit).filter(Boolean))].join(", "); });
      else if (need(want.includes("c"), "curKey", "curAt")) go("/api/currents?bbox=" + bb, "curKey", "curAt", d => { marine.cur = d; });
      else if (need(want.includes("x"), "wxKey", "wxAt")) go("/api/weather?bbox=" + bb + "&t=" + marine.fh, "wxKey", "wxAt", d => { marine.wx = d.items; marine.xRes = d.res || 4; marine.xTime = d.time; Chart.syncTime(); });
      else if (need(want.includes("i"), "isoKey", "isoAt")) go("/api/pressure?bbox=" + ibb + "&t=" + marine.fh, "isoKey", "isoAt", d => { marine.iso = d.items; marine.isoRes = d.res || 1; if (!opts.wind && !opts.weather) marine.xTime = d.time; Chart.syncTime(); })
      else if (need(want.includes("w"), "waveKey", "waveAt")) go("/api/waves?bbox=" + bb + "&t=" + marine.fh, "waveKey", "waveAt", d => { marine.waves = d.items; marine.wTime = d.time; Chart.syncTime(); });
    },

    tidePopup(st) {
      const now = Date.now(), ts = tideState(st, now), D = CN.fmt;
      const rows = st.ex.filter(e => e.t > now).slice(0, 4).map(e => `<div>${e.high ? "High" : "Low"} <b>${hhmm(e.t)}</b> · ${D.depth(e.h, 1)} ${D.depthU()}</div>`).join("");
      return { title: esc(st.name) + " (tide)", html: `<div>Height now <b>${ts ? D.depth(ts.h, 1) + " " + D.depthU() + (ts.rising ? " ↑ rising" : " ↓ falling") : "---"}</b></div><div>Datum <b>${esc(st.datum || "?")}</b> · predicted</div>${rows}<canvas class="tide-curve" width="460" height="150"></canvas>`,
        after(pop) {
          const cv = $(".tide-curve", pop), c = cv.getContext("2d"), W = cv.width, H = cv.height, t0 = now - 6 * 3600e3, t1 = now + 18 * 3600e3, pts = [];
          for (let t = t0; t <= t1; t += 600e3) { const v = tideState(st, t); if (v) pts.push([t, v.h]); }
          if (pts.length < 2) return;
          const lo = Math.min(...pts.map(p => p[1])) - 0.2, hi = Math.max(...pts.map(p => p[1])) + 0.2, X = t => (t - t0) / (t1 - t0) * (W - 10) + 5, Y = h => H - 18 - (h - lo) / (hi - lo) * (H - 30);
          c.fillStyle = "rgba(80,160,230,.25)"; c.beginPath(); c.moveTo(X(pts[0][0]), H - 18); pts.forEach(p => c.lineTo(X(p[0]), Y(p[1]))); c.lineTo(X(pts[pts.length - 1][0]), H - 18); c.fill();
          c.strokeStyle = "#4aa8ff"; c.lineWidth = 3; c.beginPath(); pts.forEach((p, i) => i ? c.lineTo(X(p[0]), Y(p[1])) : c.moveTo(X(p[0]), Y(p[1]))); c.stroke();
          c.strokeStyle = "#ff5cf0"; c.lineWidth = 2; c.beginPath(); c.moveTo(X(now), 6); c.lineTo(X(now), H - 18); c.stroke();
          c.fillStyle = css("--dim"); c.font = "20px ui-monospace,Menlo,monospace"; c.textAlign = "center";
          for (let t = Math.ceil(t0 / 3 / 3600e3) * 3 * 3600e3; t <= t1; t += 3 * 3600e3) c.fillText(new Date(t).getHours() + "h", X(t), H - 2);
        } };
    },

    resize() {
      const r = Chart.host.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
      Chart.W = r.width; Chart.H = r.height; Chart.dpr = dpr;
      for (const c of [Chart.tc, Chart.oc]) { c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr); }
      Chart.redraw();
    },

    // ---- marinas: positions/details from OpenStreetMap (via the core), approach notes and VHF are the user's own
    async loadNotes() { try { mar.notes = await CN.get("/api/marinas/notes"); Chart.redraw(); } catch (e) { /* ignore */ } },
    marinaList() {
      const out = mar.items.slice(), have = new Set(out.map(m => m.id));
      for (const id in mar.notes) { const n = mar.notes[id]; if (n.user && !have.has(id) && n.lat != null) out.push({ id, name: n.name, lat: n.lat, lon: n.lon, kind: "marina", user: true, fac: [] }); }
      return out;
    },
    refreshMarinas() {
      if (!Chart._mounted || !Chart.W || !opts.marinas || view.zoom < MAR_MINZ) return;
      const c = [[0, 0], [Chart.W, 0], [0, Chart.H], [Chart.W, Chart.H]].map(p => Chart.screenToLatLon(p[0], p[1]));
      const la0 = Math.min(...c.map(p => p[0])), la1 = Math.max(...c.map(p => p[0])), lo0 = Math.min(...c.map(p => p[1])), lo1 = Math.max(...c.map(p => p[1]));
      const bb = [Math.floor((la0 - 0.02) * 20) / 20, Math.floor((lo0 - 0.03) * 20) / 20, Math.ceil((la1 + 0.02) * 20) / 20, Math.ceil((lo1 + 0.03) * 20) / 20].map(v => Math.max(-180, Math.min(180, v))).join(",");
      const now = Date.now();
      if (bb !== mar.wantKey) { mar.wantKey = bb; mar.wantAt = now; setTimeout(() => Chart.refreshMarinas(), 700); return; }   // let the view settle
      if (now - mar.wantAt < 600 || mar.busy || now < mar.retryAt || (mar.key === bb && now - mar.at < 600000)) return;
      mar.busy = true;
      const seq = ++mar.seq;
      CN.get("/api/marinas?bbox=" + bb).then(d => {
        if (seq !== mar.seq || bb !== mar.wantKey) return;   // the view moved on while this was in flight
        mar.items = d.items; mar.key = bb; mar.at = Date.now();
        mar.retryAt = d.pending ? Date.now() + 5000 : 0;      // blocks still being fetched by the core: look again in 5 s, not on every update
        if (d.pending) mar.at = 0;
        Chart.redraw();
      }).catch(() => { mar.retryAt = Date.now() + 15000; }).finally(() => { mar.busy = false; });
    },
    marinaPopup(m, me) {
      const n = mar.notes[m.id] || {}, D = CN.fmt, vhf = n.vhf || m.vhf, link = u => /^https?:\/\//i.test(u) ? u : "https://" + u;
      const rows = [];
      if (vhf) rows.push(`<div>VHF <b>${esc(/^[\d;,/ ]+$/.test(vhf) ? "Ch " + vhf.replace(/[;,]/g, " / ") : vhf)}</b>${n.vhf ? "" : " <i>(OSM)</i>"}</div>`);
      if (m.phone) rows.push(`<div>Tel <b><a href="tel:${esc(m.phone.replace(/[^+\d]/g, ""))}">${esc(m.phone)}</a></b></div>`);
      if (m.web) rows.push(`<div><a href="${esc(link(m.web))}" target="_blank" rel="noopener">website</a>${m.email ? " · " + esc(m.email) : ""}</div>`);
      rows.push(`<div><a href="https://www.google.com/search?q=${encodeURIComponent("site:marinas.com " + m.name)}" target="_blank" rel="noopener">Look up on marinas.com ↗</a></div>`);
      if (m.operator) rows.push(`<div>Operator <b>${esc(m.operator)}</b></div>`);
      if (m.berths || m.visitors) rows.push(`<div>Berths <b>${esc(m.berths || "?")}</b>${m.visitors ? " · visitors <b>" + esc(m.visitors) + "</b>" : ""}</div>`);
      if (m.fac && m.fac.length) rows.push(`<div>${m.fac.map(esc).join(" · ")}</div>`);
      if (m.access) rows.push(`<div>Access <b>${esc(m.access)}</b></div>`);
      if (m.desc) rows.push(`<div>${esc(m.desc)}</div>`);
      return { title: esc(m.name) + (m.kind === "harbour" ? " (harbour)" : " (marina)"), html: (me ? `<div>BRG <b>${D.ang(G.brg(me, [m.lat, m.lon]))}°T</b> · DST <b>${D.dist(G.dist(me, [m.lat, m.lon]))} ${D.distU()}</b></div>` : "") + rows.join("") +
        `<div class="mar-notes"></div><div style="color:var(--dim)">${m.user ? "your marina" : "OpenStreetMap, often incomplete"} · not for navigation</div>`,
        after: pop => Chart.marinaNotes(m, pop) };
    },
    marinaNotes(m, pop) {
      const box = $(".mar-notes", pop), n = mar.notes[m.id] || {};
      const place = () => { pop.style.top = clamp(parseFloat(pop.style.top) || 134, 134, Math.max(134, Chart.H - pop.offsetHeight - 8)) + "px"; };
      const show = () => {
        box.innerHTML = (n.text ? `<div class="mar-txt">${esc(n.text)}</div>` : `<div style="font-style:italic">No notes yet: add approach instructions, VHF, berth info.</div>`) +
          `<button class="btn sm mar-edit">${n.text || n.vhf ? "Edit notes" : "Add notes"}</button>`;
        $(".mar-edit", box).onclick = edit; place();
      };
      const edit = () => {
        box.innerHTML = `<label>VHF channel <input class="mar-vhf" maxlength="20" placeholder="e.g. 80" value="${esc(n.vhf || "")}"></label>` +
          `<textarea class="mar-ta" rows="6" placeholder="Approach, hazards, berthing, harbour master…">${esc(n.text || "")}</textarea>` +
          `<div class="acts"><button class="btn sm mar-save">Save</button><button class="btn sm mar-cancel">Cancel</button></div>`;
        $(".mar-cancel", box).onclick = show;
        $(".mar-save", box).onclick = async () => {
          try {
            mar.notes = await CN.post("/api/marinas/notes", { id: m.id, name: m.name, lat: m.lat, lon: m.lon, vhf: $(".mar-vhf", box).value, text: $(".mar-ta", box).value, keep: !!m.user });
          } catch (e) { return; }
          Chart.closePop(); Chart.redraw();
        };
        place();
      };
      show();
    },

    // ---- data
    async loadTrack() { try { const t = await CN.get("/api/track"); track = t.pts; Chart.redraw(); } catch (e) { /* ignore */ } },
    async loadRoute() { try { route = await CN.get("/api/route"); Chart.renderRoute(); Chart.redraw(); } catch (e) { /* ignore */ } },
    async loadWpts() { try { wpts = await CN.get("/api/waypoints"); Chart.redraw(); } catch (e) { /* ignore */ } },

    // compact wind dial (same look as the Instruments wind page): apparent wind white, true wind blue
    buildWind(svg) {
      const NS = "http://www.w3.org/2000/svg", add = (n, a, p) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); (p || svg).appendChild(e); return e; };
      const arc = (a0, a1, col) => { const p = a => [200 + 172 * Math.sin(G.rad(a)), 200 - 172 * Math.cos(G.rad(a))]; const [x0, y0] = p(a0), [x1, y1] = p(a1);
        add("path", { d: `M${x0} ${y0} A172 172 0 0 1 ${x1} ${y1}`, fill: "none", stroke: col, "stroke-width": 14, opacity: 0.85 }); };
      arc(-150, -30, "#e03a3a"); arc(30, 150, "#2ec36a");
      add("circle", { cx: 200, cy: 200, r: 160, fill: "color-mix(in srgb, var(--panel) 88%, transparent)", stroke: "var(--line)", "stroke-width": 3 });
      for (let a = 0; a < 360; a += 30) { const x = Math.sin(G.rad(a)), y = -Math.cos(G.rad(a));
        add("line", { x1: 200 + x * 138, y1: 200 + y * 138, x2: 200 + x * 160, y2: 200 + y * 160, stroke: "var(--dim)", "stroke-width": 5 }); }
      add("path", { d: "M200 120 C232 150 236 230 228 290 L172 290 C164 230 168 150 200 120Z", fill: "var(--panel2)", stroke: "var(--dim)", "stroke-width": 4 });
      Chart._tw = add("g", {}); add("path", { d: "M200 30 L222 124 L200 108 L178 124Z", fill: "var(--acc)", stroke: "#000", "stroke-width": 2 }, Chart._tw);
      Chart._aw = add("g", {}); add("path", { d: "M200 50 L218 192 L200 176 L182 192Z", fill: "var(--val)", stroke: "#000", "stroke-width": 2 }, Chart._aw);
      add("circle", { cx: 200, cy: 200, r: 10, fill: "var(--bg)", stroke: "var(--dim)", "stroke-width": 3 });
    },
    updateWind(d) {
      const F = CN.fmt, h = Chart.host, w = $(".ch-wind", h); if (!w) return;
      const setSpd = (e, v, u) => { e.textContent = v; const m = document.createElement("small"); m.textContent = u; e.appendChild(m); };
      if (d.awa !== null) Chart._aw.setAttribute("transform", `rotate(${d.awa} 200 200)`); Chart._aw.style.opacity = d.awa === null ? 0.2 : 1;
      if (d.twa !== null) Chart._tw.setAttribute("transform", `rotate(${d.twa} 200 200)`); Chart._tw.style.opacity = d.twa === null ? 0.2 : 1;
      setSpd($(".cw-aws", w), F.windSpeed(d.aws), F.speedU()); $(".cw-awa", w).textContent = d.awa === null ? "" : F.relDeg(d.awa);
      setSpd($(".cw-tws", w), F.windSpeed(d.tws), F.speedU()); $(".cw-twa", w).textContent = d.twa === null ? "" : F.relDeg(d.twa);
      w.querySelectorAll("b").forEach((b, i) => b.textContent = i ? "TWS" : "AWS");
    },

    update(s) {
      const d = s.d;
      Chart.updateWind(d);
      for (const b of Chart.bar) { const [v, u, sub, st] = b.fn(s); b.t.set(v, u, sub, st); }
      if (s.rev.route !== revSeen.route) { revSeen.route = s.rev.route; Chart.loadRoute(); }
      if (s.rev.wpt !== revSeen.wpt) { revSeen.wpt = s.rev.wpt; Chart.loadWpts(); }
      if (s.rev.track !== revSeen.track) { revSeen.track = s.rev.track; Chart.loadTrack(); }
      if (d.lat !== null) {
        const l = track[track.length - 1];
        if (!l || G.dist(l, [d.lat, d.lon]) > 0.005) { track.push([d.lat, d.lon]); if (track.length > 20000) track.splice(0, 2000); }
      }
      if (s.nav.idx !== Chart._act || s.nav.active !== Chart._navOn) { Chart._act = s.nav.idx; Chart._navOn = s.nav.active; Chart.renderRoute(); }
      Chart.nopos.hidden = d.lat !== null || view.lat === null;
      { // engine readout: shown while the engine is running
        const e = Chart.eng, run = d.rpm !== null && d.rpm !== undefined && d.rpm > 0;
        e.hidden = !run;
        if (run) {
          const hot = d.eng_temp !== null && d.eng_temp > 95, lowOil = d.eng_oil !== null && d.eng_oil < 100;
          e.classList.toggle("bad", hot || lowOil);
          e.innerHTML = `<b>⚙ ENGINE</b> <span>${d.rpm.toFixed(0)} <i>rpm</i></span>` +
            (d.eng_temp !== null ? `<span class="${hot ? "bad" : ""}">${CN.fmt.temp(d.eng_temp, 0)}<i>${CN.fmt.tempU()}</i></span>` : "") +
            (d.eng_oil !== null ? `<span class="${lowOil ? "bad" : ""}">${d.eng_oil.toFixed(0)} <i>kPa</i></span>` : "") +
            (d.fuel_rate !== null ? `<span>${d.fuel_rate.toFixed(1)} <i>L/h</i></span>` : "") +
            (d.fuel_pct !== null ? `<span>⛽ ${d.fuel_pct.toFixed(0)}<i>%</i></span>` : "");
        }
      }
      Chart.refreshAis(s);
      if (opts.depth && Chart._legendKey !== depthBandsM(s.settings.depth_alarm_m).join() + CN.units.depth) Chart.syncLegend();
      Chart._ais_at = [...new Set(Object.values(s.src.ais_attr || {}))].join(" · "); Chart.syncAttr();
      Chart.refreshMarine(); Chart.refreshMarinas();
      Chart.redraw();
    },

    // ---- view maths
    anchor() { return [Chart.W / 2, Chart.H / 2 + ((view.follow && !view.center && view.mode !== "north") ? Chart.H * 0.15 : 0)]; },
    toLocal(sx, sy) {   // screen -> pixel offset from view centre (at current zoom)
      const [ax, ay] = Chart.anchor(), r = G.rad(view.rot), c = Math.cos(r), s = Math.sin(r), x = sx - ax, y = sy - ay;
      return [x * c - y * s, x * s + y * c];
    },
    toScreen(lat, lon) {
      const C = px(view.lat, view.lon, view.zoom), p = px(lat, lon, view.zoom), [ax, ay] = Chart.anchor();
      const dx = p[0] - C[0], dy = p[1] - C[1], r = G.rad(view.rot), c = Math.cos(r), s = Math.sin(r);
      return [ax + dx * c + dy * s, ay - dx * s + dy * c];
    },
    screenToLatLon(sx, sy) {
      const C = px(view.lat, view.lon, view.zoom), L = Chart.toLocal(sx, sy);
      return unpx(C[0] + L[0], C[1] + L[1], view.zoom);
    },
    setZoom(z) { view.zoom = clamp(z, 3, 19); },
    zoomBy(dz) { Chart.zoomAt(Chart.W / 2, Chart.H / 2, Math.round(view.zoom) + dz, true); },
    zoomAt(sx, sy, nz, center) {
      nz = clamp(nz, 3, 19);
      if (view.follow || center) { view.zoom = nz; Chart.redraw(); return; }
      const ll = Chart.screenToLatLon(sx, sy), L = Chart.toLocal(sx, sy);
      view.zoom = nz;
      const P = px(ll[0], ll[1], nz), c = unpx(P[0] - L[0], P[1] - L[1], nz);
      view.lat = c[0]; view.lon = c[1]; Chart.redraw();
    },

    // ---- interaction
    bindPointer(cv) {
      const ptrs = new Map(); let moved = false, t0 = 0, pinch = 0, startZoom = 0, start = [0, 0];
      cv.onpointerdown = e => {
        cv.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, [e.offsetX, e.offsetY]);
        if (ptrs.size === 1) { moved = false; t0 = Date.now(); start = [e.offsetX, e.offsetY]; Chart.closePop(); }
        if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); startZoom = view.zoom; moved = true; }
      };
      cv.onpointermove = e => {
        if (!ptrs.has(e.pointerId)) return;
        const prev = ptrs.get(e.pointerId); ptrs.set(e.pointerId, [e.offsetX, e.offsetY]);
        if (ptrs.size === 2) {
          const [a, b] = [...ptrs.values()], dd = Math.hypot(a[0] - b[0], a[1] - b[1]);
          Chart.zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, startZoom + Math.log2(dd / pinch)); return;
        }
        const dx = e.offsetX - prev[0], dy = e.offsetY - prev[1];
        if (!moved) { if (Math.hypot(e.offsetX - start[0], e.offsetY - start[1]) < 6) return; moved = true; }
        if (view.center) return;   // boat locked to the centre: the chart scrolls, dragging doesn't
        view.follow = false; Chart.syncCtl();
        const L = Chart.toLocal(Chart.anchor()[0] - dx, Chart.anchor()[1] - dy), C = px(view.lat, view.lon, view.zoom);
        const c = unpx(C[0] + L[0], C[1] + L[1], view.zoom); view.lat = c[0]; view.lon = c[1];
        Chart.redraw();
      };
      const up = e => {
        const was = ptrs.has(e.pointerId); ptrs.delete(e.pointerId);
        if (was && ptrs.size === 0 && !moved && Date.now() - t0 < 700) Chart.tap(e.offsetX, e.offsetY);
        if (ptrs.size === 0) moved = false;
      };
      cv.onpointerup = up; cv.onpointercancel = up;
      cv.onwheel = e => { e.preventDefault(); Chart.zoomAt(e.offsetX, e.offsetY, view.zoom - e.deltaY * 0.0025); };
    },

    hit(sx, sy) {
      const S = CN.state, near = (lat, lon) => { const p = Chart.toScreen(lat, lon); return Math.hypot(p[0] - sx, p[1] - sy) < 18; };
      if (S && opts.ais) for (const t of S.ais) if (t.lat !== null && near(t.lat, t.lon)) return { type: "ais", t };
      if (opts.route) for (let i = S && S.nav.active ? S.nav.idx : 0; i < route.points.length; i++) { const p = route.points[i]; if (near(p.lat, p.lon)) return { type: "rpt", p }; }   // passed points are hidden
      for (const w of wpts) if (near(w.lat, w.lon)) return { type: "wpt", p: w };
      if (opts.marinas && view.zoom >= MAR_MINZ) for (const m of Chart.marinaList()) if (near(m.lat, m.lon)) return { type: "mar", m };
      if (opts.tides && view.zoom >= TIDE_MINZ) for (const st of marine.tides) if (near(st.lat, st.lon)) return { type: "tide", st };
      if (opts.currents && view.zoom >= CUR_MINZ) for (const c of marine.cur.stations.concat(marine.cur.model)) if (near(c.lat, c.lon)) return { type: "cur", c };
      if ((opts.wind || opts.weather) && view.zoom >= WX_MINZ) for (const w of marine.wx) if (near(w.lat, w.lon)) return { type: "wx", w };
      if (opts.waves && view.zoom >= WAVE_MINZ) for (const w of marine.waves) if (near(w.lat, w.lon)) return { type: "wave", w };
      return null;
    },

    // move a route point / saved waypoint: pick "Move" in its popup, then tap the new position
    startMove(kind, p) { Chart.moving = { kind, id: p.id, name: p.name }; Chart.moveEl.firstChild.textContent = "Tap the chart to place " + p.name; Chart.moveEl.hidden = false; Chart.redraw(); },
    endMove() { Chart.moving = null; if (Chart.moveEl) Chart.moveEl.hidden = true; Chart.redraw(); },
    tap(sx, sy) {
      if (Chart.moving) {
        const m = Chart.moving, ll = Chart.screenToLatLon(sx, sy); Chart.endMove();
        CN.post(m.kind === "rpt" ? "/api/route/move" : "/api/waypoints/move", { id: m.id, lat: ll[0], lon: ll[1] }).catch(() => {});
        return;
      }
      const h = Chart.hit(sx, sy), S = CN.state, d = S ? S.d : {};
      const me = d.lat !== null && d.lat !== undefined ? [d.lat, d.lon] : null;
      let ll = Chart.screenToLatLon(sx, sy), title = "Position", extra = "", acts = [];
      const rb = (p) => me ? `<div>BRG <b>${CN.fmt.ang(G.brg(me, p))}°T</b> · DST <b>${CN.fmt.dist(G.dist(me, p))} ${CN.fmt.distU()}</b></div>` : "";
      if (h && h.type === "ais") { Chart.select(h.t.mmsi); return; }
      let after = null;
      if (h && h.type === "mar") {
        const mp = Chart.marinaPopup(h.m, me); ll = [h.m.lat, h.m.lon]; title = mp.title; extra = mp.html; after = mp.after;
        acts = [["Go to", () => CN.post("/api/route/goto", { lat: ll[0], lon: ll[1], name: h.m.name })], ["Add to route", () => CN.post("/api/route/add", { lat: ll[0], lon: ll[1], name: h.m.name })]];
        if (h.m.user) acts.push(["Delete", () => CN.post("/api/marinas/notes", { id: h.m.id, text: "", vhf: "" }).then(d => { mar.notes = d; })]);
      } else if (h && h.type === "tide") {
        const tp = Chart.tidePopup(h.st); ll = [h.st.lat, h.st.lon]; title = tp.title; extra = tp.html; after = tp.after;
        acts = [["Go to", () => CN.post("/api/route/goto", { lat: ll[0], lon: ll[1], name: h.st.name })]];
      } else if (h && h.type === "wx") {
        const w = h.w, wx = WX(w.code); ll = [w.lat, w.lon]; title = wx[0] + " " + wx[1];
        extra = `<div>Wind <b>${CN.fmt.speed(w.kn, 0)} ${CN.fmt.speedU()}</b> from <b>${CN.fmt.ang(w.dir)}°T</b>${w.gust ? " · gusts <b>" + CN.fmt.speed(w.gust, 0) + "</b>" : ""}</div>` +
          `<div>Pressure <b>${w.hpa == null ? "---" : w.hpa.toFixed(0) + " hPa"}</b> · Temp <b>${w.t == null ? "---" : w.t.toFixed(0) + " °C"}</b></div>` +
          `<div>Cloud <b>${w.cloud == null ? "---" : w.cloud + "%"}</b> · Rain <b>${(w.rain || 0).toFixed(1)} mm/h</b></div><div>Visibility <b>${visTxt(w.vis)}</b></div>` +
          `<div style="color:var(--dim)">model forecast, ~28 km grid · not for navigation</div>`;
        acts = [];
      } else if (h && h.type === "wave") {
        const w = h.w, ss = seaState(w.hs); ll = [w.lat, w.lon]; title = "Sea state " + ss[0] + " · " + ss[1];
        extra = `<div>Significant height <b>${waveH(w.hs)}</b>${w.tp ? " · period <b>" + w.tp.toFixed(0) + " s</b>" : ""}</div><div>Waves from <b>${w.dir == null ? "---" : CN.fmt.ang(w.dir) + "°T"}</b></div>` +
          (w.sw != null ? `<div>Swell <b>${waveH(w.sw)}</b>${w.swdir != null ? " from " + CN.fmt.ang(w.swdir) + "°" : ""}${w.swtp ? " · " + w.swtp.toFixed(0) + " s" : ""}</div>` : "") +
          (w.ww != null ? `<div>Wind waves <b>${waveH(w.ww)}</b></div>` : "") + `<div style="color:var(--dim)">model forecast, ~18 km grid · not for navigation</div>`;
        acts = [];
      } else if (h && h.type === "cur") {
        const c = h.c; ll = [c.lat, c.lon]; title = c.name ? esc(c.name) + " (current)" : "Tidal current (model)";
        extra = `<div>Flowing towards <b>${CN.fmt.ang(c.dir)}°T</b></div><div>Rate <b>${CN.fmt.speed(c.kn, 1)} ${CN.fmt.speedU()}</b>${c.phase ? " · " + c.phase : ""}</div><div style="color:var(--dim)">${c.name ? "harmonic prediction" : "model estimate, ~9 km grid"}</div>`;
        acts = [];
      } else if (h) {
        ll = [h.p.lat, h.p.lon]; title = esc(h.p.name) + (h.type === "wpt" ? (h.p.mob ? " (MOB)" : " (waypoint)") : " (route)");
        extra = rb(ll);
        acts.push(["Go to", () => CN.post("/api/route/goto", { lat: h.p.lat, lon: h.p.lon, name: h.p.name })]);
        acts.push(["Move", () => Chart.startMove(h.type, h.p)]);
        if (h.type === "rpt") acts.push(["Remove", () => CN.post("/api/route/remove", { id: h.p.id })]);
        else { acts.push(["Add to route", () => CN.post("/api/route/add", h.p)]); acts.push(["Delete", () => CN.post("/api/waypoints/delete", { id: h.p.id })]); }
      } else {
        extra = rb(ll) + depthLine(ll);
        acts = [["Go to", () => CN.post("/api/route/goto", { lat: ll[0], lon: ll[1], name: "GOTO" })],
          ["Add to route", () => CN.post("/api/route/add", { lat: ll[0], lon: ll[1] })],
          ["Add marina", () => { const n = prompt("Marina name", "Marina"); if (n !== null) return CN.post("/api/marinas/notes", { id: "u" + Date.now().toString(36), name: n || "Marina", lat: ll[0], lon: ll[1], vhf: "", text: "", keep: true }).then(d => { mar.notes = d; Chart.redraw(); }); }],
          ["Save waypoint", () => { const n = prompt("Waypoint name", "WPT"); if (n !== null) return CN.post("/api/waypoints", { lat: ll[0], lon: ll[1], name: n || "WPT" }); }]];
      }
      const pop = Chart.pop;
      pop.innerHTML = `<h5>${title}</h5><div class="kv"><div>${CN.fmt.lat(ll[0])}  ${CN.fmt.lon(ll[1])}</div>${extra}</div><div class="acts"></div>`;
      const box = $(".acts", pop);
      for (const [label, fn] of acts) { const b = document.createElement("button"); b.className = "btn sm"; b.textContent = label; b.onclick = async () => { Chart.closePop(); try { await fn(); } catch (e) { /* toast shown */ } }; box.appendChild(b); }
      const x = $(".acts", pop).appendChild(document.createElement("button")); x.className = "btn sm"; x.textContent = "✕"; x.onclick = Chart.closePop;
      pop.hidden = false; if (after) after(pop);
      pop.style.left = clamp(sx + 14, 6, Chart.W - 262) + "px"; pop.style.top = clamp(sy - 20, 134, Math.max(134, Chart.H - pop.offsetHeight - 8)) + "px";
      Chart._popLL = ll; Chart.redraw();
    },
    closePop() { Chart.pop.hidden = true; Chart._popLL = null; Chart.redraw(); },

    // ---- AIS selection, details panel, target list
    select(mmsi, centre) {
      selected = mmsi; Chart.closePop();
      const t = CN.state && CN.state.ais.find(x => x.mmsi === mmsi);
      if (centre && t) { view.follow = false; view.center = false; view.lat = t.lat; view.lon = t.lon; Chart.syncCtl(); }
      Chart.buildTgt(); Chart.renderAisList(true); Chart.redraw();
    },
    deselect() { selected = null; Chart.tgtEl.hidden = true; Chart.renderAisList(true); Chart.redraw(); },

    buildTgt() {
      const el = Chart.tgtEl; if (!el) return;
      if (selected === null) { el.hidden = true; return; }
      const rows = [["Status", "status"], ["Speed / course", "motion"], ["Heading", "hdg"], ["Size", "size"], ["Range / bearing", "rb"], ["CPA", "cpa"], ["TCPA", "tcpa"],
        ["Passes", "pass"], ["Destination", "dest"], ["Dest. ETA", "eta"], ["MMSI / flag", "mmsi"], ["Call sign / IMO", "ids"], ["Last report", "age"], ["Source", "source"]];
      el.innerHTML = `<div class="tg-h"><div><div class="tg-name"></div><div class="tg-sub"></div></div><button class="btn sm" data-x="close">✕</button></div>` +
        `<div class="tg-grid">${rows.map(([l, k]) => `<span>${l}</span><b data-f="${k}">–</b>`).join("")}</div>` +
        `<div class="acts"><button class="btn sm" data-x="centre">Centre</button><button class="btn sm" data-x="goto">Go to</button></div>`;
      el.onclick = e => {
        const b = e.target.closest("button"); if (!b) return;
        const t = CN.state && CN.state.ais.find(x => x.mmsi === selected);
        if (b.dataset.x === "close") Chart.deselect();
        else if (t && b.dataset.x === "centre") { view.follow = false; view.center = false; view.lat = t.lat; view.lon = t.lon; Chart.syncCtl(); Chart.redraw(); }
        else if (t && b.dataset.x === "goto") CN.post("/api/route/goto", { lat: t.lat, lon: t.lon, name: t.name || "AIS" });
      };
      el.hidden = false; Chart._tgtKey = ""; if (CN.state) Chart.fillTgt(CN.state);
    },

    fillTgt(s) {
      const el = Chart.tgtEl, t = s.ais.find(x => x.mmsi === selected);
      if (!t) { Chart.deselect(); CN.toast("AIS target lost", "warn"); return; }
      const f = k => $(`[data-f="${k}"]`, el), set = (k, v) => { const n = f(k); if (n.textContent !== v) n.textContent = v; };
      const D = CN.fmt, du = D.distU(), su = D.speedU(), nm = v => v === null || v === undefined ? D.dash : D.dist(v) + " " + du;
      $(".tg-name", el).textContent = t.name || ("MMSI " + t.mmsi);
      $(".tg-sub", el).textContent = typeName(t.type, t.kind) + (t.cls ? " · class " + t.cls : "") + (t.real ? "" : " · simulated");
      el.style.borderColor = t.level === 2 ? "var(--bad)" : t.level === 1 ? "var(--warn)" : "var(--line)";
      set("status", t.navstatus === null || t.navstatus === undefined ? D.dash : (NAVSTAT[t.navstatus] || "Status " + t.navstatus));
      set("motion", D.speed(t.sog) + " " + su + "  /  " + D.ang(t.cog) + "°T");
      set("hdg", t.hdg === null || t.hdg >= 360 ? D.dash : D.ang(t.hdg) + "°T");
      set("size", t.len ? t.len + " × " + (t.beam || "?") + " m" + (t.draught ? "  ·  draught " + t.draught + " m" : "") : D.dash);
      set("rb", nm(t.range) + "  /  " + D.ang(t.brg) + "°T");
      set("cpa", nm(t.cpa));
      set("tcpa", t.tcpa === null ? "diverging / n.a." : t.tcpa.toFixed(1) + " min");
      set("pass", t.pass || D.dash);
      let dest = D.dash, eta = D.dash;
      if (t.destination) dest = t.destination;
      if (t.dest_pos) {
        const dd = G.dist([t.lat, t.lon], t.dest_pos);
        if (!t.destination) dest = "→ " + D.lat(t.dest_pos[0]) + " " + D.lon(t.dest_pos[1]);
        dest += "  (" + nm(dd) + ")";
        if ((t.sog || 0) > 0.5) eta = D.dur(dd / t.sog * 3600) + " h:m  (" + D.clock(s.t + dd / t.sog * 3600) + ")";
      }
      if (eta === D.dash && t.eta_text) eta = "reported " + t.eta_text;
      set("dest", dest); set("eta", eta); set("mmsi", t.mmsi + (t.flag ? "  /  " + t.flag : ""));
      set("source", t.real ? (t.source ? String(t.source).replace(/^station:.*/, "Open Waters station") : "AIS") : "simulator");
      set("ids", (t.callsign || D.dash) + "  /  " + (t.imo || D.dash)); set("age", t.age >= 120 ? Math.round(t.age / 60) + " min ago" : t.age.toFixed(0) + " s ago");
    },

    refreshAis(s) {
      if (selected !== null) Chart.fillTgt(s);
      if (!Chart.aisEl.hidden && Date.now() - lastList > 1000) Chart.renderAisList();
    },

    renderAisList(force) {
      const el = Chart.aisEl, S = CN.state; if (!el || el.hidden) return;
      lastList = Date.now();
      const list = (S ? S.ais : []).slice().sort((a, b) => (b.level - a.level) || ((a.cpa === null ? 99 : a.cpa) - (b.cpa === null ? 99 : b.cpa)) || ((a.range || 99) - (b.range || 99)));
      const col = l => l === 2 ? "var(--bad)" : l === 1 ? "var(--warn)" : "var(--acc)";
      const html = `<div class="rh"><b>AIS targets (${list.length})</b><span style="color:var(--dim);font:12px var(--mono)">sorted by CPA</span></div><div class="rl">` +
        (list.map(t => `<div class="row ais ${t.mmsi === selected ? "act" : ""}" data-m="${t.mmsi}"><span>${aisSvg(aisCat(t.type, t.kind), col(t.level))}</span><div>${esc(t.name || t.mmsi)}<small>${CN.fmt.dist(t.range)} ${CN.fmt.distU()} · ${CN.fmt.speed(t.sog)} ${CN.fmt.speedU()}</small></div>` +
          `<small style="text-align:right">CPA ${t.cpa === null ? "---" : CN.fmt.dist(t.cpa)}<br>${t.tcpa === null ? "" : t.tcpa.toFixed(0) + " min"}</small></div>`).join("") || '<div class="empty">No AIS targets in range.</div>') + "</div>";
      if (html !== Chart._aisHtml || force) { el.innerHTML = html; Chart._aisHtml = html; }
      el.onclick = e => { const r = e.target.closest("[data-m]"); if (r) Chart.select(+r.dataset.m, true); };
    },

    renderLayers() {
      const el = Chart.layersEl; if (el.hidden) return;
      const rows = [["osm", "Chart base (OpenStreetMap)"], ["seamark", "Seamarks (OpenSeaMap)"], ["track", "Track"], ["route", "Route & waypoints"], ["ais", "AIS targets"], ["marinas", "Marinas & harbours (OSM + your notes)"], ["depth", "Depth shading & contours"], ["soundings", "Depth soundings"], ["tides", "Tide height"], ["currents", "Tidal currents"], ["waves", "Wave height / sea state"], ["wind", "Wind barbs (forecast)"], ["weather", "Weather (forecast)"], ["isobars", "Isobars (forecast)"]];
      el.innerHTML = rows.map(([k, t]) => `<label><input type="checkbox" data-k="${k}" ${opts[k] ? "checked" : ""}> ${t}</label>`).join("");
      el.onchange = e => { opts[e.target.dataset.k] = e.target.checked; LS.set("chart.opts", opts); Chart.syncLegend(); Chart.syncAttr(); Chart.syncTime(); Chart.refreshMarine(); Chart.refreshMarinas(); Chart.redraw(); };
    },

    renderRoute() {
      const el = Chart.routeEl, S = CN.state; if (!el || el.hidden) return;
      const pts = route.points, act = S ? S.nav.idx : route.active;
      let total = 0, rows = "";
      pts.forEach((p, i) => {
        const prev = i ? pts[i - 1] : (S && S.d.lat !== null ? { lat: S.d.lat, lon: S.d.lon } : null);
        const leg = prev ? G.dist([prev.lat, prev.lon], [p.lat, p.lon]) : null; if (leg !== null && i >= act) total += leg;
        rows += `<div class="row ${i === act ? "act" : ""}"><span>${i + 1}</span><div>${esc(p.name)}<small>${leg === null ? "" : CN.fmt.ang(G.brg([prev.lat, prev.lon], [p.lat, p.lon])) + "°T  " + CN.fmt.dist(leg) + " " + CN.fmt.distU()}</small></div>` +
          `<button class="btn sm" data-act="${i}" title="Make active">▶</button><button class="btn sm" data-del="${p.id}" title="Remove">✕</button></div>`;
      });
      el.innerHTML = `<div class="rh"><b>Route</b><span style="color:var(--dim);font:12px var(--mono)">${pts.length ? "remaining " + CN.fmt.dist(total) + " " + CN.fmt.distU() : ""}</span><button class="btn sm" data-clear="1">Clear</button></div>` +
        `<div class="rl">${rows || '<div class="empty">No route. Tap the chart and choose “Add to route” or “Go to”.</div>'}</div>`;
      el.onclick = e => {
        const b = e.target.closest("button"); if (!b) return;
        if (b.dataset.act) CN.post("/api/route/active", { index: +b.dataset.act });
        else if (b.dataset.del) CN.post("/api/route/remove", { id: b.dataset.del });
        else if (b.dataset.clear) CN.post("/api/route/clear");
      };
    },

    // ---- rendering
    draw() {
      if (!Chart.W) return;
      const S = CN.state, d = S ? S.d : {}, me = d.lat != null ? [d.lat, d.lon] : null;
      if (view.follow && me) { view.lat = me[0]; view.lon = me[1]; }
      let target = 0;
      if (view.mode === "course") { if (d.cog != null && (d.sog || 0) > 0.8) lastCourse = d.cog; target = lastCourse != null ? lastCourse : (d.hdg_true || 0); }
      else if (view.mode === "head") target = d.hdg_true != null ? d.hdg_true : (d.cog || 0);
      const diff = G.wrap180(target - view.rot);
      if (Math.abs(diff) < 0.05) view.rot = target; else { view.rot = G.wrap360(view.rot + diff * 0.3); Chart.redraw(); }
      Chart.drawTiles();
      Chart.drawOverlay(S, d, me);
    },

    drawTiles() {
      const c = Chart.tctx, W = Chart.W, H = Chart.H, [ax, ay] = Chart.anchor();
      c.setTransform(Chart.dpr, 0, 0, Chart.dpr, 0, 0); c.clearRect(0, 0, W, H);
      const zt = Math.min(Math.floor(view.zoom + 1e-9), 18), sc = Math.pow(2, view.zoom - zt), size = T * sc, n = Math.pow(2, zt);
      const C = px(view.lat, view.lon, view.zoom);
      let minx = 1e12, miny = 1e12, maxx = -1e12, maxy = -1e12;
      for (const [sx, sy] of [[0, 0], [W, 0], [0, H], [W, H]]) { const L = Chart.toLocal(sx, sy); minx = Math.min(minx, C[0] + L[0]); maxx = Math.max(maxx, C[0] + L[0]); miny = Math.min(miny, C[1] + L[1]); maxy = Math.max(maxy, C[1] + L[1]); }
      const x0 = Math.floor(minx / size), x1 = Math.floor(maxx / size), y0 = Math.max(0, Math.floor(miny / size)), y1 = Math.min(n - 1, Math.floor(maxy / size));
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 150) return;
      c.save(); c.translate(ax, ay); c.rotate(-G.rad(view.rot));
      const layers = []; if (opts.osm) layers.push("osm"); if (opts.depth) layers.push("depth"); if (opts.seamark) layers.push("seamark");
      const safety = CN.state ? CN.state.settings.depth_alarm_m : 2;
      for (const layer of layers) {
        if (layer === "depth") {
          const zd = Math.min(zt, DEPTH_MAXZ), k0 = zt - zd, m0 = 1 << k0;
          for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
            const ix = ((tx % n) + n) % n, dx = tx * size - C[0], dy = ty * size - C[1];
            let drawn = false;
            for (let k = 0; k <= 3 && zd - k >= 0 && !drawn; k++) {      // exact tile first, then coarser ones while loading
              const sh = k0 + k, t = getDepthTile(zd - k, ix >> sh, ty >> sh, k === 0);
              if (!t || !t.ok) { if (t && t.fail) break; continue; }
              if (t.safety !== safety) shadeDepth(t, safety);
              const f = DEPTH_PX >> sh, sx = (ix % (1 << sh)) * f, sy = (ty % (1 << sh)) * f;
              c.drawImage(t.img, sx, sy, f, f, dx, dy, size + 0.6, size + 0.6); drawn = true;
            }
          }
          continue;
        }
        for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
          const ix = ((tx % n) + n) % n, dx = tx * size - C[0], dy = ty * size - C[1], t = getTile(layer, zt, ix, ty, true);
          if (t.ok) { c.drawImage(t.img, dx, dy, size + 0.6, size + 0.6); continue; }
          if (t.fail) continue;
          for (let k = 1; k <= 3 && zt - k >= 0; k++) {   // show a coarser tile until the real one arrives
            const p = getTile(layer, zt - k, ix >> k, ty >> k, false);
            if (p && p.ok) { const f = T >> k, sxp = (ix % (1 << k)) * f, syp = (ty % (1 << k)) * f; c.drawImage(p.img, sxp, syp, f, f, dx, dy, size + 0.6, size + 0.6); break; }
          }
        }
      }
      c.restore();
    },

    drawOverlay(S, d, me) {
      const c = Chart.octx, W = Chart.W, H = Chart.H, [ax, ay] = Chart.anchor(), z = view.zoom, rot = G.rad(view.rot);
      c.setTransform(Chart.dpr, 0, 0, Chart.dpr, 0, 0); c.clearRect(0, 0, W, H);
      const day = CN.theme === "day", fg = day ? "#10202e" : "#ffffff", halo = day ? "rgba(255,255,255,.9)" : "rgba(0,0,0,.85)";
      const C = px(view.lat, view.lon, z), L = (lat, lon) => { const p = px(lat, lon, z); return [p[0] - C[0], p[1] - C[1]]; };
      const mpp = 40075016.686 * Math.cos(G.rad(view.lat)) / (T * Math.pow(2, z)), nmPx = 1852 / mpp;   // metres/px, px per nm
      const css = getComputedStyle(document.body), mag = css.getPropertyValue("--magenta").trim() || "#f0f", acc = css.getPropertyValue("--acc").trim() || "#0af";
      const label = (txt, x, y, color) => { c.save(); c.translate(x, y); c.rotate(rot); c.font = "600 12px -apple-system, Segoe UI, sans-serif"; c.lineWidth = 3.5; c.strokeStyle = halo; c.strokeText(txt, 10, 4); c.fillStyle = color || fg; c.fillText(txt, 10, 4); c.restore(); };
      c.save(); c.translate(ax, ay); c.rotate(-rot);

      // spot soundings (upright labels, thinned so they never overlap; shallow ones in red)
      if (opts.soundings && z >= 11) {
        const zs = Math.min(Math.floor(z + 1e-9), SOUND_MAXZ), n = Math.pow(2, zs), sc = Math.pow(2, z - zs), size = T * sc;
        let minx = 1e12, miny = 1e12, maxx = -1e12, maxy = -1e12;
        for (const [sx, sy] of [[0, 0], [W, 0], [0, H], [W, H]]) { const l = Chart.toLocal(sx, sy); minx = Math.min(minx, C[0] + l[0]); maxx = Math.max(maxx, C[0] + l[0]); miny = Math.min(miny, C[1] + l[1]); maxy = Math.max(maxy, C[1] + l[1]); }
        const x0 = Math.floor(minx / size), x1 = Math.floor(maxx / size), y0 = Math.max(0, Math.floor(miny / size)), y1 = Math.min(n - 1, Math.floor(maxy / size));
        if ((x1 - x0 + 1) * (y1 - y0 + 1) <= 36) {
          const placed = [], cr = Math.cos(rot), sr = Math.sin(rot), safety = S ? S.settings.depth_alarm_m : 2, primeOnly = z < 12.5;
          c.font = "600 11px -apple-system, Segoe UI, sans-serif"; c.textAlign = "center"; c.lineJoin = "round";
          const tiles = [];
          for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) { const t = getSoundTile(zs, ((tx % n) + n) % n, ty); if (t.ok) tiles.push(...t.pts); }
          tiles.sort((a, b) => (b.prime - a.prime) || (a.m - b.m));
          for (const p of tiles) {
            if (primeOnly && !p.prime) continue;
            const q = L(p.lat, p.lon), ox = q[0] * cr + q[1] * sr, oy = -q[0] * sr + q[1] * cr;   // screen offset from anchor
            if (Math.abs(ox) > W / 2 + 20 || Math.abs(oy) > H) continue;
            const txt = soundText(p), w = c.measureText(txt).width + 6;
            if (placed.some(r => Math.abs(r[0] - ox) < (r[2] + w) / 2 + 22 && Math.abs(r[1] - oy) < 26)) continue;   // ~chartlike spacing
            placed.push([ox, oy, w]);
            c.save(); c.translate(q[0], q[1]); c.rotate(rot);
            c.lineWidth = 3; c.strokeStyle = halo; c.strokeText(txt, 0, 4);
            c.fillStyle = p.m < safety ? "#ff3b3b" : (day ? "#0a2a5a" : "#cfe3ff"); c.fillText(txt, 0, 4); c.restore();
          }
          c.textAlign = "start";
        }
      }

      // tidal currents: arrows pointing the way the water flows (thin = model grid, bold = predicted station)
      if (opts.currents && z >= CUR_MINZ) {
        const arrow = (m, bold) => {
          const q = L(m.lat, m.lon), len = clamp(12 + m.kn * 20, 14, 60), col = curColor(m.kn), a = G.rad(m.dir);
          c.save(); c.translate(q[0], q[1]); c.rotate(a);
          c.globalAlpha = bold ? 1 : 0.7; c.lineCap = "round"; c.lineJoin = "round";
          c.beginPath(); c.moveTo(0, len / 2); c.lineTo(0, -len / 2); c.moveTo(-6, -len / 2 + 9); c.lineTo(0, -len / 2); c.lineTo(6, -len / 2 + 9);
          c.lineWidth = bold ? 6 : 4.5; c.strokeStyle = halo; c.stroke(); c.lineWidth = bold ? 3.2 : 2.2; c.strokeStyle = col; c.stroke(); c.restore(); c.globalAlpha = 1;
          label(CN.fmt.speed(m.kn, 1) + (bold && z >= 11 && m.name ? "  " + m.name : ""), q[0] + 6 * Math.cos(rot), q[1] + 6 * Math.sin(rot), col);
        };
        for (const m of marine.cur.model) arrow(m, false);
        for (const st of marine.cur.stations) arrow(st, true);
      }

      // isobars: marching squares over the forecast pressure grid (smoothed with a bicubic upsample), H/L at local extremes
      if (opts.isobars && z >= ISO_MINZ && marine.iso.length > 3) {
        const R = marine.isoRes, G4 = new Map(); let i0 = 1e9, i1 = -1e9, j0 = 1e9, j1 = -1e9;
        for (const w of marine.iso) if (w.hpa != null) { const i = Math.round(w.lat * R - 0.5), j = Math.round(w.lon * R - 0.5); G4.set(i + "," + j, w.hpa); i0 = Math.min(i0, i); i1 = Math.max(i1, i); j0 = Math.min(j0, j); j1 = Math.max(j1, j); }
        const gv = (i, j) => G4.get(i + "," + j), ll = (i, j) => [(i + 0.5) / R, (j + 0.5) / R];
        const step = z < 5.5 ? 8 : z < 9 ? 4 : z < 10.5 ? 2 : 1, F = R <= 1 ? 4 : R <= 2 ? 2 : 1;   // F = upsample factor
        const ni = i1 - i0 + 1, nj = j1 - j0 + 1, dense = [];
        let complete = true;
        for (let i = i0; i <= i1 && complete; i++) { const row = []; for (let j = j0; j <= j1; j++) { const v = gv(i, j); if (v == null) { complete = false; break; } row.push(v); } dense.push(row); }
        // grid used for contouring: (ui, uj) -> value, position (lat, lon)
        let NI = ni, NJ = nj, val = (ui, uj) => dense[ui][uj], pos = (ui, uj) => ll(i0 + ui, j0 + uj);
        if (complete && F > 1 && ni > 1 && nj > 1) {
          const cr = (p0, p1, p2, p3, t) => p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
          const at = (i, j) => dense[clamp(i, 0, ni - 1)][clamp(j, 0, nj - 1)];
          NI = (ni - 1) * F + 1; NJ = (nj - 1) * F + 1;
          const up = []; for (let ui = 0; ui < NI; ui++) { const i = Math.floor(ui / F), ti = (ui % F) / F, row = new Float32Array(NJ);
            for (let uj = 0; uj < NJ; uj++) { const j = Math.floor(uj / F), tj = (uj % F) / F, rr = [];
              for (let di = -1; di <= 2; di++) rr.push(cr(at(i + di, j - 1), at(i + di, j), at(i + di, j + 1), at(i + di, j + 2), tj));
              row[uj] = cr(rr[0], rr[1], rr[2], rr[3], ti); }
            up.push(row); }
          val = (ui, uj) => up[ui][uj]; pos = (ui, uj) => [(i0 + ui / F + 0.5) / R, (j0 + uj / F + 0.5) / R];
        }
        const col = day ? "#7a2a9a" : "#d79bff";
        c.save(); c.lineJoin = "round"; c.lineCap = "round"; c.font = "700 11px ui-monospace,Menlo,monospace"; c.textAlign = "center";
        const labels = [];
        let lo = 1e9, hi = -1e9; for (const v of G4.values()) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
        for (let lv = Math.ceil(lo / step) * step; lv <= hi; lv += step) {
          const segs = [];
          const cross = (a, b, va, vb) => { const f = (lv - va) / (vb - va); return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]; };
          for (let i = 0; i < NI - 1; i++) for (let j = 0; j < NJ - 1; j++) {
            if (!complete && (gv(i0 + Math.floor(i / F), j0 + Math.floor(j / F)) == null)) continue;
            const v00 = val(i, j), v01 = val(i, j + 1), v11 = val(i + 1, j + 1), v10 = val(i + 1, j);
            if (v00 == null || v01 == null || v11 == null || v10 == null) continue;
            if (Math.max(v00, v01, v11, v10) < lv || Math.min(v00, v01, v11, v10) >= lv) continue;
            const p00 = pos(i, j), p01 = pos(i, j + 1), p11 = pos(i + 1, j + 1), p10 = pos(i + 1, j);
            const pts = [];   // edge crossings: bottom, right, top, left
            if ((v00 < lv) !== (v01 < lv)) pts.push(cross(p00, p01, v00, v01));
            if ((v01 < lv) !== (v11 < lv)) pts.push(cross(p01, p11, v01, v11));
            if ((v11 < lv) !== (v10 < lv)) pts.push(cross(p11, p10, v11, v10));
            if ((v10 < lv) !== (v00 < lv)) pts.push(cross(p10, p00, v10, v00));
            if (pts.length === 2) segs.push([pts[0], pts[1]]); else if (pts.length === 4) { segs.push([pts[0], pts[1]], [pts[2], pts[3]]); }
          }
          if (!segs.length) continue;
          const strong = lv % 20 === 0;
          c.beginPath();
          segs.forEach(sg => { const a = L(sg[0][0], sg[0][1]), b = L(sg[1][0], sg[1][1]); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); });
          c.lineWidth = strong ? 4.5 : 3.6; c.strokeStyle = halo; c.globalAlpha = 0.55; c.stroke();
          c.lineWidth = strong ? 2.2 : 1.4; c.strokeStyle = col; c.globalAlpha = 0.95; c.stroke();
          let nv = 0;   // label the visible stretches of each line
          for (let k = 0; k < segs.length; k++) { const a = L(segs[k][0][0], segs[k][0][1]); if (Math.hypot(a[0], a[1]) > Math.hypot(W, H) * 0.42) continue; if (nv++ % 24 === 12) labels.push([a[0], a[1], String(lv)]); }
        }
        c.globalAlpha = 1;
        for (const [x, y, t] of labels) { c.save(); c.translate(x, y); c.rotate(rot); const w2 = c.measureText(t).width + 6; c.fillStyle = day ? "rgba(255,255,255,.88)" : "rgba(8,20,36,.85)"; c.fillRect(-w2 / 2, -8, w2, 15); c.fillStyle = col; c.fillText(t, 0, 3); c.restore(); }
        // pressure centres: local extremes against all 8 neighbours, kept away from the grid edge
        for (const [key, v] of G4) {
          const [i, j] = key.split(",").map(Number); let isH = true, isL = true, n = 0;
          for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) { if (!di && !dj) continue; const o = gv(i + di, j + dj); if (o == null) { n = -99; continue; } n++; if (o >= v) isH = false; if (o <= v) isL = false; }
          if (n < 8 || (!isH && !isL)) continue;
          const q = L(...ll(i, j)); c.save(); c.translate(q[0], q[1]); c.rotate(rot);
          c.font = "800 26px -apple-system, Segoe UI, sans-serif"; c.lineWidth = 4; c.strokeStyle = halo; c.fillStyle = isH ? "#3fa7ff" : "#ff5a5a"; c.strokeText(isH ? "H" : "L", 0, 4); c.fillText(isH ? "H" : "L", 0, 4);
          c.font = "700 11px ui-monospace,Menlo,monospace"; c.lineWidth = 3; c.strokeText(String(Math.round(v)), 0, 20); c.fillStyle = col; c.fillText(String(Math.round(v)), 0, 20); c.restore();
        }
        c.restore();
      }

      // wind barbs and weather pills from the forecast grid (shown over land too, like a weather chart)
      if ((opts.wind || opts.weather) && z >= WX_MINZ) {
        const thin = Math.max(1, Math.round((z < 9.6 ? (z < 8.6 ? 4 : 2) : 1) * marine.xRes / 4));   // thin the grid when zoomed out so symbols don't pile up
        for (const w of marine.wx) {
          if (thin > 1 && (Math.floor(w.lat * marine.xRes) % thin || Math.floor(w.lon * marine.xRes) % thin)) continue;
          const q = L(w.lat, w.lon), col = WIND_COL(w.kn);
          if (opts.wind) {
            c.save(); c.translate(q[0], q[1]); c.rotate(G.rad(w.dir)); c.lineCap = "round"; c.lineJoin = "round";
            const path = () => {
              c.beginPath();
              if (w.kn < 2.5) { c.arc(0, 0, 6, 0, 7); return; }
              const len = 34; c.moveTo(0, 0); c.lineTo(0, -len);
              let n = Math.round(w.kn / 5) * 5, y = -len;
              while (n >= 50) { c.moveTo(0, y); c.lineTo(13, y + 3); c.lineTo(0, y + 8); y += 9; n -= 50; }
              while (n >= 10) { c.moveTo(0, y); c.lineTo(13, y - 6); y += 6; n -= 10; }
              if (n >= 5) { if (y === -len) y += 6; c.moveTo(0, y); c.lineTo(7, y - 3); }
            };
            c.globalAlpha = 0.95; path(); c.lineWidth = 5.5; c.strokeStyle = halo; c.stroke(); c.fillStyle = col; c.fill();
            path(); c.lineWidth = 2.6; c.strokeStyle = col; c.stroke(); c.restore();
            label(CN.fmt.speed(w.kn, 0) + (w.gust && w.gust - w.kn >= 5 ? "g" + CN.fmt.speed(w.gust, 0) : ""), q[0] - 14 * Math.cos(rot), q[1] - 14 * Math.sin(rot), col);
          }
          if (opts.weather) {
            const wx = WX(w.code), l1 = wx[0] + " " + (w.t == null ? "--" : Math.round(w.t) + "°"), l2 = (w.hpa == null ? "---" : Math.round(w.hpa)) + " hPa", l3 = "vis " + visTxt(w.vis);
            c.save(); c.translate(q[0], q[1]); c.rotate(rot); c.translate(0, opts.wind ? 34 : 0);
            c.font = "700 12px -apple-system, Segoe UI, sans-serif"; const w1 = Math.max(c.measureText(l1).width, c.measureText(l2).width, c.measureText(l3).width) + 12;
            c.fillStyle = day ? "rgba(255,255,255,.93)" : "rgba(8,20,36,.9)"; c.strokeStyle = "#8aa"; c.lineWidth = 1.2;
            c.beginPath(); c.roundRect ? c.roundRect(-w1 / 2, -6, w1, 46, 6) : c.rect(-w1 / 2, -6, w1, 46); c.fill(); c.stroke();
            c.textAlign = "center"; c.fillStyle = day ? "#10202e" : "#fff"; c.fillText(l1, 0, 8);
            c.font = "600 11px ui-monospace,Menlo,monospace"; c.fillStyle = day ? "#345" : "#cfe0f0"; c.fillText(l2, 0, 22);
            c.font = "600 10px -apple-system, Segoe UI, sans-serif"; c.fillStyle = day ? "#567" : "#9ab"; c.fillText(l3, 0, 34); c.restore();
          }
        }
      }

      // waves: model grid, upright pill with height, arrow showing travel direction, colour = Douglas sea state
      if (opts.waves && z >= WAVE_MINZ) {
        for (const w of marine.waves) {
          const q = L(w.lat, w.lon), ss = seaState(w.hs), col = SEA_COL[ss[0]], txt = waveH(w.hs).replace(/ (m|ft)$/, "");
          if (w.dir != null) {
            c.save(); c.translate(q[0], q[1]); c.rotate(G.rad(w.dir + 180)); c.globalAlpha = 0.85; c.lineCap = "round";
            c.beginPath(); c.moveTo(0, 22); c.lineTo(0, -22); c.moveTo(-5, -14); c.lineTo(0, -22); c.lineTo(5, -14);
            c.lineWidth = 4.5; c.strokeStyle = halo; c.stroke(); c.lineWidth = 2.2; c.strokeStyle = col; c.stroke(); c.restore();
          }
          c.save(); c.translate(q[0], q[1]); c.rotate(rot); c.font = "700 12px ui-monospace,Menlo,monospace";
          const w1 = c.measureText(txt).width + 12;
          c.fillStyle = day ? "rgba(255,255,255,.92)" : "rgba(8,20,36,.9)"; c.strokeStyle = col; c.lineWidth = 2;
          c.beginPath(); c.roundRect ? c.roundRect(-w1 / 2, -10, w1, 20, 10) : c.rect(-w1 / 2, -10, w1, 20); c.fill(); c.stroke();
          c.fillStyle = day ? "#10202e" : "#fff"; c.textAlign = "center"; c.fillText(txt, 0, 4);
          if (w.tp) { c.font = "600 10px -apple-system, Segoe UI, sans-serif"; c.fillStyle = day ? "#4a6580" : "#9ab"; c.fillText(w.tp.toFixed(0) + "s", 0, 22 + 10); }
          c.restore();
        }
      }

      // tide stations: height now, rising/falling
      if (opts.marinas && z >= MAR_MINZ) {
        for (const m of Chart.marinaList()) {
          const q = L(m.lat, m.lon); if (Math.hypot(q[0] - Chart.W / 2, q[1] - Chart.H / 2) > Math.hypot(Chart.W, Chart.H)) continue;   // far off screen (the frame may be rotated, so test the distance, not the box)
          const n = mar.notes[m.id], vhf = (n && n.vhf) || m.vhf;
          c.save(); c.translate(q[0], q[1]); c.rotate(rot);
          c.beginPath(); c.arc(0, 0, 8, 0, 7); c.fillStyle = "#8a5cff"; c.fill(); c.lineWidth = 2; c.strokeStyle = "#fff"; c.stroke();
          c.fillStyle = "#fff"; c.font = "800 10px -apple-system, Segoe UI, sans-serif"; c.textAlign = "center"; c.fillText("M", 0, 3.5);
          if (n && n.text) { c.beginPath(); c.arc(7, -7, 3.5, 0, 7); c.fillStyle = "#37d67a"; c.fill(); c.lineWidth = 1.5; c.strokeStyle = "#fff"; c.stroke(); }   // has your notes
          if (z >= 11) {
            const l1 = m.name, l2 = vhf ? "VHF " + vhf.replace(/[;,]/g, "/") : "";
            c.font = "700 12px -apple-system, Segoe UI, sans-serif"; c.textAlign = "left"; c.lineJoin = "round"; c.lineWidth = 3.5; c.strokeStyle = day ? "rgba(255,255,255,.9)" : "rgba(8,20,36,.9)";
            c.strokeText(l1, 13, 4); c.fillStyle = day ? "#3a1f8f" : "#d6c7ff"; c.fillText(l1, 13, 4);
            if (l2) { c.font = "700 11px ui-monospace,Menlo,monospace"; c.strokeText(l2, 13, 17); c.fillStyle = day ? "#3a1f8f" : "#d6c7ff"; c.fillText(l2, 13, 17); }
          }
          c.restore();
        }
      }
      if (opts.tides && z >= TIDE_MINZ) {
        const now = Date.now();
        for (const st of marine.tides) {
          const q = L(st.lat, st.lon), ts = tideState(st, now);
          c.beginPath(); c.arc(q[0], q[1], 7, 0, 7); c.fillStyle = "#2f8fff"; c.fill(); c.lineWidth = 2.5; c.strokeStyle = "#fff"; c.stroke();
          if (z >= 9) {
            const l1 = st.name, l2 = ts ? CN.fmt.depth(ts.h, 1) + " " + CN.fmt.depthU() + (ts.rising ? " ↑" : " ↓") : "---", l3 = ts ? (ts.next.high ? "HW " : "LW ") + hhmm(ts.next.t) : "";
            c.save(); c.translate(q[0], q[1]); c.rotate(rot); c.font = "700 12px -apple-system, Segoe UI, sans-serif";
            const w = Math.max(c.measureText(l1).width, c.measureText(l2).width + 6, c.measureText(l3).width) + 12;
            c.fillStyle = day ? "rgba(255,255,255,.92)" : "rgba(8,20,36,.88)"; c.strokeStyle = "#2f8fff"; c.lineWidth = 1.5;
            c.beginPath(); c.roundRect ? c.roundRect(12, -22, w, 44, 6) : c.rect(12, -22, w, 44); c.fill(); c.stroke();
            c.fillStyle = day ? "#12324f" : "#cfe6ff"; c.fillText(l1, 18, -7); c.font = "700 14px ui-monospace,Menlo,monospace"; c.fillStyle = ts && ts.rising ? "#37d67a" : "#ffb020"; c.fillText(l2, 18, 8);
            c.font = "600 11px -apple-system, Segoe UI, sans-serif"; c.fillStyle = day ? "#4a6580" : "#8fb0d0"; c.fillText(l3, 18, 20); c.restore();
          }
        }
      }

      // track
      if (opts.track && track.length > 1) {
        c.beginPath(); c.lineWidth = 2; c.strokeStyle = day ? "rgba(0,60,200,.75)" : "rgba(60,180,255,.85)"; c.lineJoin = "round";
        let started = false;
        for (let i = 0; i < track.length; i++) { const p = L(track[i][0], track[i][1]); if (Math.abs(p[0]) > W * 2 || Math.abs(p[1]) > H * 2) { started = false; continue; } if (!started) { c.moveTo(p[0], p[1]); started = true; } else c.lineTo(p[0], p[1]); }
        c.stroke();
      }

      // route + waypoints
      const nav = S ? S.nav : {}, act = nav.active ? nav.idx : -1;
      if (opts.route && route.points.length) {
        const pts = route.points;
        for (let i = 0; i < pts.length - 1; i++) {   // legs between route points
          if (i + 1 < act) continue;                  // already sailed: the track shows it
          const a = L(pts[i].lat, pts[i].lon), b = L(pts[i + 1].lat, pts[i + 1].lon);
          const lw = i + 1 === act ? 7 : 5, al = i + 1 === act ? 0.95 : 0.8;
          c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.lineCap = "round"; c.lineWidth = lw + 3; c.strokeStyle = day ? "rgba(255,255,255,.6)" : "rgba(0,0,0,.5)"; c.globalAlpha = al; c.stroke();   // casing for contrast
          c.lineWidth = lw; c.strokeStyle = mag; c.stroke(); c.globalAlpha = 1; c.lineCap = "butt";
        }
        if (act === 0 && nav.from) { const a = L(nav.from.lat, nav.from.lon), b = L(pts[0].lat, pts[0].lon); c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.lineWidth = 7; c.strokeStyle = mag; c.globalAlpha = 0.95; c.stroke(); c.globalAlpha = 1; }
        if (me && act >= 0) { const a = L(me[0], me[1]), b = L(pts[act].lat, pts[act].lon); c.beginPath(); c.setLineDash([8, 6]); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.lineWidth = 2.5; c.strokeStyle = mag; c.stroke(); c.setLineDash([]);
          // layline: carry the boat→waypoint line on to the edge of the screen (both ways, so it also reaches the edge behind the boat)
          const dx = b[0] - a[0], dy = b[1] - a[1], dl = Math.hypot(dx, dy);
          if (dl > 1) { const ext = (W + H) * 2 / dl; c.beginPath(); c.moveTo(a[0] - dx * ext, a[1] - dy * ext); c.lineTo(a[0] + dx * ext, a[1] + dy * ext); c.lineWidth = 2; c.strokeStyle = mag; c.globalAlpha = 0.9; c.setLineDash([12, 8]); c.stroke(); c.setLineDash([]); c.globalAlpha = 1; } }
        pts.forEach((p, i) => {
          if (i < act) return;                          // passed waypoints are not shown
          const q = L(p.lat, p.lon); c.beginPath(); c.arc(q[0], q[1], i === act ? 11 : 9, 0, 7); c.fillStyle = i === act ? mag : halo; c.fill(); c.lineWidth = 3; c.strokeStyle = mag; c.stroke();
          if (z >= 8) label(p.name, q[0], q[1], mag);
        });
      }
      if (opts.route) for (const w of wpts) {
        const q = L(w.lat, w.lon); c.save(); c.translate(q[0], q[1]); c.rotate(Math.PI / 4);
        c.fillStyle = w.mob ? "#ff2a2a" : "#ffb020"; c.strokeStyle = "#000"; c.lineWidth = 1.5; c.fillRect(-6, -6, 12, 12); c.strokeRect(-6, -6, 12, 12); c.restore();
        if (z >= 9 || w.mob) label(w.name, q[0], q[1], w.mob ? "#ff4040" : fg);
      }

      // AIS
      if (S && opts.ais) for (const t of S.ais) {
        if (t.lat === null) continue;
        const q = L(t.lat, t.lon), col = t.level === 2 ? "#ff3030" : t.level === 1 ? "#ffa020" : (day ? "#2a5a8a" : "#7fc4ff"), moving = (t.sog || 0) > 0.3;
        const ang = G.rad(t.hdg != null && t.hdg < 360 ? t.hdg : (t.cog || 0));
        if (moving && t.cog != null) { const len = t.sog * 0.1 * nmPx, cg = G.rad(t.cog); c.beginPath(); c.moveTo(q[0], q[1]); c.lineTo(q[0] + Math.sin(cg) * len, q[1] - Math.cos(cg) * len); c.lineWidth = 1.5; c.strokeStyle = col; c.stroke(); }
        c.save(); c.translate(q[0], q[1]);
        if (t.hdg != null && t.hdg < 360 || moving) c.rotate(ang);
        drawAisIcon(c, aisCat(t.type, t.kind), col, 1.2, moving ? 0.92 : 0.6); c.restore();
        if ((moving ? z >= 11 : z >= 14) || t.level || t.mmsi === selected) label(t.name || String(t.mmsi), q[0], q[1], col);
      }

      // selected AIS target: highlight ring and closest-point-of-approach line
      if (S && selected !== null) {
        const t = S.ais.find(x => x.mmsi === selected);
        if (t && t.lat !== null) {
          const q = L(t.lat, t.lon); c.beginPath(); c.setLineDash([5, 4]); c.arc(q[0], q[1], 17, 0, 7); c.lineWidth = 2.5; c.strokeStyle = acc; c.stroke(); c.setLineDash([]);
          if (t.tcpa !== null && me && d.sog != null && d.cog != null) {
            const mp = advance(me[0], me[1], d.sog, d.cog, t.tcpa), tp = advance(t.lat, t.lon, t.sog, t.cog, t.tcpa), a = L(mp[0], mp[1]), b = L(tp[0], tp[1]);
            const col = t.level === 2 ? "#ff3030" : t.level === 1 ? "#ffa020" : acc;
            c.beginPath(); c.moveTo(q[0], q[1]); c.lineTo(b[0], b[1]); c.moveTo(L(me[0], me[1])[0], L(me[0], me[1])[1]); c.lineTo(a[0], a[1]);
            c.lineWidth = 1.5; c.strokeStyle = col; c.setLineDash([3, 5]); c.stroke(); c.setLineDash([]);
            c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.lineWidth = 2.5; c.strokeStyle = col; c.stroke();
            for (const p of [a, b]) { c.beginPath(); c.arc(p[0], p[1], 4, 0, 7); c.fillStyle = col; c.fill(); }
            label("CPA " + CN.fmt.dist(t.cpa) + " " + CN.fmt.distU() + " / " + t.tcpa.toFixed(0) + " min", (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, col);
          }
          if (t.dest_pos && (t.sog || 0) > 0.5) { const e = L(t.dest_pos[0], t.dest_pos[1]); c.beginPath(); c.setLineDash([2, 6]); c.moveTo(q[0], q[1]); c.lineTo(e[0], e[1]); c.lineWidth = 1.5; c.strokeStyle = acc; c.stroke(); c.setLineDash([]); c.beginPath(); c.arc(e[0], e[1], 5, 0, 7); c.stroke(); }
        }
      }

      // popup marker
      if (Chart._popLL) { const q = L(Chart._popLL[0], Chart._popLL[1]); c.beginPath(); c.arc(q[0], q[1], 14, 0, 7); c.lineWidth = 2; c.strokeStyle = acc; c.stroke(); }

      // own boat: COG vector, heading line, hull
      if (me) {
        const q = L(me[0], me[1]);
        if (d.sog != null && d.cog != null && d.sog > 0.3) {
          const len = d.sog * 0.1 * nmPx, cg = G.rad(d.cog);
          c.beginPath(); c.setLineDash([10, 6]); c.moveTo(q[0], q[1]); c.lineTo(q[0] + Math.sin(cg) * len, q[1] - Math.cos(cg) * len);
          c.lineWidth = 2.5; c.strokeStyle = acc; c.stroke(); c.setLineDash([]);
        }
        const hd = d.hdg_true != null ? d.hdg_true : d.cog;
        if (hd != null) {
          c.save(); c.translate(q[0], q[1]); c.rotate(G.rad(hd));
          c.beginPath(); c.moveTo(0, -18); c.lineTo(0, -70); c.lineWidth = 1.5; c.strokeStyle = fg; c.stroke();
          c.beginPath(); c.moveTo(0, -18); c.lineTo(8, -4); c.lineTo(7, 14); c.lineTo(-7, 14); c.lineTo(-8, -4); c.closePath();
          c.fillStyle = acc; c.globalAlpha = 0.9; c.fill(); c.globalAlpha = 1; c.lineWidth = 2; c.strokeStyle = fg; c.stroke(); c.restore();
        } else { c.beginPath(); c.arc(q[0], q[1], 8, 0, 7); c.fillStyle = acc; c.fill(); }
      }
      c.restore();

      // HUD in screen space: scale bar, compass, own position
      const f = { nm: 1, km: 1.852, mi: 1.15078 }[CN.units.dist], uName = CN.fmt.distU(), pxPerUnit = nmPx / f;
      let len = 1; const steps = [1, 2, 5];
      for (let e = -3; e < 4; e++) for (const s of steps) { const v = s * Math.pow(10, e); if (v * pxPerUnit <= 140) len = v; }
      const bx = 14, by = H - 34, bw = len * pxPerUnit;
      c.lineWidth = 4; c.strokeStyle = halo; c.beginPath(); c.moveTo(bx, by); c.lineTo(bx + bw, by); c.moveTo(bx, by - 6); c.lineTo(bx, by + 6); c.moveTo(bx + bw, by - 6); c.lineTo(bx + bw, by + 6); c.stroke();
      c.lineWidth = 1.8; c.strokeStyle = fg; c.stroke();
      c.font = "600 12px -apple-system, Segoe UI, sans-serif"; c.lineWidth = 3.5; c.strokeStyle = halo;
      const lt = (len < 1 ? len.toFixed(len < 0.1 ? 2 : 1) : len) + " " + uName; c.strokeText(lt, bx, by - 10); c.fillStyle = fg; c.fillText(lt, bx, by - 10);
      if (me) { const pt = CN.fmt.lat(me[0]) + "  " + CN.fmt.lon(me[1]); c.strokeText(pt, bx, by + 20); c.fillText(pt, bx, by + 20); }
      c.save(); c.translate(38, 170); c.rotate(-rot); c.beginPath(); c.arc(0, 0, 20, 0, 7); c.fillStyle = "rgba(0,0,0,.55)"; c.fill();
      c.beginPath(); c.moveTo(0, -16); c.lineTo(6, 4); c.lineTo(-6, 4); c.closePath(); c.fillStyle = "#ff5050"; c.fill();
      c.beginPath(); c.moveTo(0, 16); c.lineTo(6, 4); c.lineTo(-6, 4); c.closePath(); c.fillStyle = "#cfd8e0"; c.fill(); c.restore();
    },
  };

  CN.registerModule(Chart);
})();
