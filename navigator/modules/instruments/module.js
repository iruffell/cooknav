/* Instruments module: tabbed instrument pages (Overview, Wind, Steer, Depth, Boat). */
(function () {
  "use strict";
  const CN = window.CN, $ = CN.$, G = CN.geo, LS = CN.LS, F = CN.fmt;
  const NS = "http://www.w3.org/2000/svg";
  let hist = [], lastHist = 0;

  const el = (cls, html) => { const d = document.createElement("div"); d.className = cls; if (html) d.innerHTML = html; return d; };
  const css = n => getComputedStyle(document.body).getPropertyValue(n).trim();

  /** Rolling line chart on a canvas.  specs: [{k, color, map?}], o: {min,max,fmt,lines:[{v,color}],fixed} */
  function series(cv, specs, o) {
    const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(r.width * dpr)) { cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr); }
    const c = cv.getContext("2d"), W = r.width, H = r.height, pl = 44, pr = 10, pt = 24, pb = 18;
    c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H);
    const span = (o.minutes || 10) * 60, now = hist.length ? hist[hist.length - 1].t : Date.now() / 1000, t0 = now - span;
    const pts = hist.filter(h => h.t >= t0);
    let lo = Infinity, hi = -Infinity;
    for (const s of specs) for (const h of pts) { const v = h[s.k]; if (v !== null && v !== undefined) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }
    if (o.min !== undefined) lo = o.min; if (o.max !== undefined) hi = o.max;
    if (!isFinite(lo)) { lo = 0; hi = 1; }
    if (hi - lo < (o.minSpan || 1)) { const m = (hi + lo) / 2; lo = m - (o.minSpan || 1) / 2; hi = m + (o.minSpan || 1) / 2; }
    const pad = (hi - lo) * 0.1; if (o.min === undefined) lo -= pad; if (o.max === undefined) hi += pad;
    const X = t => pl + (t - t0) / span * (W - pl - pr), Y = v => pt + (1 - (v - lo) / (hi - lo)) * (H - pt - pb);
    c.font = "11px ui-monospace, Menlo, monospace"; c.fillStyle = css("--dim"); c.strokeStyle = css("--line"); c.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const v = lo + (hi - lo) * i / 4, y = Y(v); c.beginPath(); c.moveTo(pl, y); c.lineTo(W - pr, y); c.stroke();
      c.textAlign = "right"; c.fillText(o.fmt ? o.fmt(v) : v.toFixed(1), pl - 5, y + 4);
    }
    c.textAlign = "center"; for (let m = 0; m <= (o.minutes || 10); m += 2) c.fillText(m === (o.minutes || 10) ? "now" : "-" + ((o.minutes || 10) - m) + "m", X(t0 + m * 60), H - 4);
    for (const l of o.lines || []) { if (l.v < lo || l.v > hi) continue; c.strokeStyle = l.color; c.setLineDash([6, 4]); c.beginPath(); c.moveTo(pl, Y(l.v)); c.lineTo(W - pr, Y(l.v)); c.stroke(); c.setLineDash([]); }
    for (const s of specs) {
      c.beginPath(); c.strokeStyle = s.color; c.lineWidth = s.w || 2; let on = false;
      for (const h of pts) { const v = h[s.k]; if (v === null || v === undefined) { on = false; continue; } if (!on) { c.moveTo(X(h.t), Y(v)); on = true; } else c.lineTo(X(h.t), Y(v)); }
      c.stroke();
    }
  }

  // ------------------------------------------------------------------ pages
  function overview() {
    const root = el("in-page in-grid");
    const T = (label, fn) => { const t = CN.tile(label); root.appendChild(t.el); return { t, fn }; };
    const defs = [
      T("SOG", s => [F.speed(s.d.sog), F.speedU()]),
      T("COG", s => [F.ang(s.d.cog), "°T"]),
      T("STW", s => [F.speed(s.d.stw), F.speedU()]),
      T("HDG", s => [F.ang(s.d.hdg_mag), "°M", s.d.hdg_true === null ? "" : "true " + F.ang(s.d.hdg_true) + "°"]),
      T("Depth", s => [F.depth(s.d.depth), F.depthU(), "", s.d.depth !== null && s.settings.depth_alarm_m > 0 && s.d.depth < s.settings.depth_alarm_m ? "bad" : ""]),
      T("AWS", s => [F.windSpeed(s.d.aws), F.speedU(), "AWA " + F.relDeg(s.d.awa)]),
      T("TWS", s => [F.windSpeed(s.d.tws), F.speedU(), "TWA " + F.relDeg(s.d.twa)]),
      T("TWD", s => [F.ang(s.d.twd), "°T"]),
      T("Water temp", s => [F.temp(s.d.water_temp), F.tempU()]),
      T("Air temp", s => [F.temp(s.d.air_temp), F.tempU(), s.d.pressure === null ? "" : s.d.pressure.toFixed(0) + " hPa"]),
      T("Trip", s => [F.dist(s.trip_nm), F.distU()]),
      T("Position", null),
    ];
    // position tile shows latitude and longitude as two centred lines
    const pos = defs[11].t.el, pv = pos.querySelector(".val");
    pv.style.cssText = "font-size:min(22cqh,8cqw);line-height:1.35;white-space:nowrap";
    return { el: root, update(s) {
      for (const d of defs) { if (!d.fn) continue; const [v, u, sub, st] = d.fn(s); d.t.set(v, u, sub, st); }
      const html = "<div>" + F.lat(s.d.lat) + "</div><div>" + F.lon(s.d.lon) + "</div>";
      if (pv.innerHTML !== html) pv.innerHTML = html;
      pos.classList.toggle("stale", s.d.lat === null);
    } };
  }

  function wind() {
    const root = el("in-page in-wind"), dial = el("dial");
    const sv = (n, a, p) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); (p || sv.cur).appendChild(e); return e; };
    const svg = document.createElementNS(NS, "svg"); svg.setAttribute("viewBox", "0 0 400 400"); sv.cur = svg;
    // port / starboard arcs
    const arc = (a0, a1, col) => { const p = a => [200 + 172 * Math.sin(G.rad(a)), 200 - 172 * Math.cos(G.rad(a))]; const [x0, y0] = p(a0), [x1, y1] = p(a1);
      sv("path", { d: `M${x0} ${y0} A172 172 0 0 1 ${x1} ${y1}`, fill: "none", stroke: col, "stroke-width": 9, opacity: 0.8 }); };
    arc(-150, -30, "#e03a3a"); arc(30, 150, "#2ec36a");
    sv("circle", { cx: 200, cy: 200, r: 160, fill: "none", stroke: "var(--line)", "stroke-width": 2 });
    for (let a = 0; a < 360; a += 10) {
      const big = a % 30 === 0, r0 = big ? 142 : 150, x = Math.sin(G.rad(a)), y = -Math.cos(G.rad(a));
      sv("line", { x1: 200 + x * r0, y1: 200 + y * r0, x2: 200 + x * 160, y2: 200 + y * 160, stroke: "var(--dim)", "stroke-width": big ? 2.5 : 1.2 });
      if (big && a !== 0 && a !== 180) { const t = sv("text", { x: 200 + x * 124, y: 200 + y * 124 + 6, "text-anchor": "middle", fill: "var(--fg)", "font-size": 17, "font-family": "ui-monospace,Menlo,monospace" }); t.textContent = a <= 180 ? a : 360 - a; }
    }
    sv("path", { d: "M200 120 C232 150 236 230 228 290 L172 290 C164 230 168 150 200 120Z", fill: "var(--panel2)", stroke: "var(--dim)", "stroke-width": 2 });
    const tw = sv("g", {}); sv("path", { d: "M200 40 L214 120 L200 108 L186 120Z", fill: "var(--acc)", stroke: "#000", "stroke-width": 1 }, tw);
    sv("circle", { cx: 200, cy: 36, r: 9, fill: "var(--acc)" }, tw);
    const tx = sv("text", { x: 200, y: 41, "text-anchor": "middle", "font-size": 12, "font-weight": 700, fill: "#001018" }, tw); tx.textContent = "T";
    const aw = sv("g", {}); sv("path", { d: "M200 52 L212 190 L200 178 L188 190Z", fill: "var(--val)", stroke: "#000", "stroke-width": 1 }, aw);
    sv("circle", { cx: 200, cy: 200, r: 7, fill: "var(--bg)", stroke: "var(--dim)", "stroke-width": 2 });
    dial.appendChild(svg); root.appendChild(dial);

    const side = el("side"); root.appendChild(side);
    const mk = l => { const t = CN.tile(l); side.appendChild(t.el); return t; };
    const aws = mk("AWS"), awa = mk("AWA"), tws = mk("TWS"), twa = mk("TWA"), twd = mk("TWD"), vmg = mk("VMG wind");
    const ch = el("in-chart", '<div class="ct">True wind speed &amp; direction</div><canvas></canvas>'); root.appendChild(ch);
    return {
      el: root,
      update(s) {
        const d = s.d;
        if (d.awa !== null) aw.setAttribute("transform", `rotate(${d.awa} 200 200)`); aw.style.opacity = d.awa === null ? 0.2 : 1;
        if (d.twa !== null) tw.setAttribute("transform", `rotate(${d.twa} 200 200)`); tw.style.opacity = d.twa === null ? 0.2 : 1;
        aws.set(F.windSpeed(d.aws), F.speedU()); awa.set(F.relDeg(d.awa), "");
        tws.set(F.windSpeed(d.tws), F.speedU()); twa.set(F.relDeg(d.twa), "");
        twd.set(F.ang(d.twd), "°T"); vmg.set(F.speed(d.vmg_wind), F.speedU());
        series($("canvas", ch), [{ k: "tws", color: css("--acc") }], { min: 0, minSpan: 6, fmt: v => F.speed(v, 0) + F.speedU() });
      },
    };
  }

  function steer() {
    const root = el("in-page in-steer");
    const wp = el("wp", "<div></div><span></span>"); root.appendChild(wp);
    const tape = el("tile wide", '<canvas style="position:absolute;inset:0;width:100%;height:100%"></canvas>'); root.appendChild(tape);
    const cdi = el("tile wide", '<canvas style="position:absolute;inset:0;width:100%;height:100%"></canvas>'); root.appendChild(cdi);
    const mk = l => { const t = CN.tile(l); root.appendChild(t.el); return t; };
    const turn = mk("Steer"), btw = mk("BTW"), dtw = mk("DTW"), xte = mk("XTE"), ttg = mk("TTG"), eta = mk("ETA"), vmg = mk("VMG to WP"), rem = mk("Route remaining");

    function sized(cv) { const r = cv.getBoundingClientRect(), d = window.devicePixelRatio || 1; if (cv.width !== Math.round(r.width * d)) { cv.width = Math.round(r.width * d); cv.height = Math.round(r.height * d); } const c = cv.getContext("2d"); c.setTransform(d, 0, 0, d, 0, 0); c.clearRect(0, 0, r.width, r.height); return [c, r.width, r.height]; }
    function drawTape(s) {
      const [c, W, H] = sized($("canvas", tape)), hd = s.d.hdg_true !== null ? s.d.hdg_true : s.d.cog, span = 90;
      c.font = "600 13px ui-monospace,Menlo,monospace"; c.textAlign = "center";
      if (hd === null) { c.fillStyle = css("--dim"); c.fillText("NO HEADING", W / 2, H / 2); return; }
      const X = a => W / 2 + G.wrap180(a - hd) / span * W, base = H * 0.62;
      c.strokeStyle = css("--dim"); c.fillStyle = css("--fg"); c.lineWidth = 1.5;
      for (let a = Math.floor((hd - span / 2) / 5) * 5; a <= hd + span / 2; a += 5) {
        const x = X(a), big = G.wrap360(a) % 10 === 0; c.beginPath(); c.moveTo(x, base); c.lineTo(x, base - (big ? 16 : 8)); c.stroke();
        if (G.wrap360(a) % 30 === 0) { const n = G.wrap360(a); c.fillText(n === 0 ? "N" : n === 90 ? "E" : n === 180 ? "S" : n === 270 ? "W" : String(n).padStart(3, "0"), x, base + 18); }
      }
      const mark = (a, col, up) => { if (a === null || a === undefined) return; const x = clampX(X(a), W); c.fillStyle = col; c.beginPath(); if (up) { c.moveTo(x, base); c.lineTo(x - 8, base - 22); c.lineTo(x + 8, base - 22); } else { c.moveTo(x, base + 2); c.lineTo(x - 7, base + 20); c.lineTo(x + 7, base + 20); } c.fill(); };
      mark(s.nav.btw, css("--magenta"), true); mark(s.d.cog, css("--acc"), false);
      c.fillStyle = css("--fg"); c.beginPath(); c.moveTo(W / 2, 4); c.lineTo(W / 2 - 8, 18); c.lineTo(W / 2 + 8, 18); c.fill();
      c.font = "700 20px ui-monospace,Menlo,monospace"; c.fillText(String(Math.round(G.wrap360(hd))).padStart(3, "0") + "°T", W / 2, 38);
    }
    const clampX = (x, W) => Math.max(8, Math.min(W - 8, x));
    function drawCdi(s) {
      const [c, W, H] = sized($("canvas", cdi)), x = s.nav.xte, mid = W / 2, y = H / 2;
      c.font = "600 12px ui-monospace,Menlo,monospace"; c.textAlign = "center";
      if (x === undefined) { c.fillStyle = css("--dim"); c.fillText(s.nav.active ? "NO CROSS-TRACK DATA" : "NO ACTIVE ROUTE  -  tap the chart to go to a point", mid, y + 4); return; }
      const ranges = [0.05, 0.1, 0.25, 0.5, 1, 2, 5], full = ranges.find(r => Math.abs(x) <= r) || 5, k = (W / 2 - 30) / full;
      c.strokeStyle = css("--line"); c.lineWidth = 2; c.beginPath(); c.moveTo(20, y); c.lineTo(W - 20, y); c.stroke();
      for (let i = -4; i <= 4; i++) { const px = mid + i * k * full / 4; c.beginPath(); c.moveTo(px, y - (i % 2 ? 6 : 12)); c.lineTo(px, y + (i % 2 ? 6 : 12)); c.stroke(); }
      c.fillStyle = css("--dim"); c.fillText("◄ " + F.dist(full) + F.distU(), 46, H - 8); c.fillText(F.dist(full) + F.distU() + " ►", W - 46, H - 8);
      c.strokeStyle = css("--magenta"); c.lineWidth = 3; c.beginPath(); c.moveTo(mid, 6); c.lineTo(mid, H - 6); c.stroke();
      const bx = mid + x * k; c.fillStyle = Math.abs(x) > s.settings.xte_alarm_nm && s.settings.xte_alarm_nm > 0 ? css("--warn") : css("--acc");
      c.beginPath(); c.moveTo(bx, y - 14); c.lineTo(bx + 11, y + 11); c.lineTo(bx - 11, y + 11); c.closePath(); c.fill();
    }
    return {
      el: root,
      update(s) {
        const n = s.nav;
        wp.children[0].textContent = n.active ? "→ " + n.wp.name + (n.arrived ? "  (ARRIVED)" : "") : "No active waypoint";
        wp.children[1].textContent = n.active ? "leg " + (n.idx + 1) : "";
        drawTape(s); drawCdi(s);
        const rel = n.btw !== undefined && s.d.cog !== null ? G.wrap180(n.btw - s.d.cog) : null;
        turn.set(rel === null ? F.dash : Math.abs(rel).toFixed(0), rel === null ? "" : (rel < 0 ? "° ◄ PORT" : "° STBD ►"), "", rel !== null && Math.abs(rel) > 20 ? "warn" : "");
        btw.set(n.btw === undefined ? F.dash : F.ang(n.btw), "°T"); dtw.set(n.dtw === undefined ? F.dash : F.dist(n.dtw), F.distU());
        xte.set(n.xte === undefined ? F.dash : F.dist(Math.abs(n.xte)), F.distU(), n.xte === undefined ? "" : n.xte > 0 ? "right of track" : "left of track");
        ttg.set(F.dur(n.ttg), "", n.ttg_est ? "estimated from SOG" : "hh:mm"); eta.set(n.eta ? F.clock(n.eta) : "--:--", "");
        vmg.set(n.vmg_wp === undefined || n.vmg_wp === null ? F.dash : F.speed(n.vmg_wp), F.speedU());
        rem.set(n.route_dtw === undefined ? F.dash : F.dist(n.route_dtw), F.distU(), n.route_eta ? "ETA " + F.clock(n.route_eta) : "");
      },
    };
  }

  function depth() {
    const root = el("in-page in-depth"), big = CN.tile("Depth below transducer"), ch = el("in-chart chart", '<div class="ct">Depth</div><canvas></canvas>');
    big.el.classList.add("big"); root.append(big.el, ch);
    return {
      el: root,
      update(s) {
        const d = s.d, lim = s.settings.depth_alarm_m, low = d.depth !== null && lim > 0 && d.depth < lim;
        big.set(F.depth(d.depth), F.depthU(), lim > 0 ? "alarm " + F.depth(lim) + " " + F.depthU() : "", low ? "bad" : "");
        series($("canvas", ch), [{ k: "depth", color: css("--acc"), w: 2.5 }], { minutes: 10, minSpan: 4, fmt: v => F.depth(v, 1),
          lines: lim > 0 ? [{ v: lim, color: css("--bad") }] : [] });
      },
    };
  }

  function boat() {
    const root = el("in-page in-boat"), heel = el("heel");
    heel.innerHTML = `<svg viewBox="0 0 400 240"><line x1="20" y1="170" x2="380" y2="170" stroke="var(--line)" stroke-width="2"/>
      <g id="bh"><path d="M110 150 L290 150 L260 205 L140 205Z" fill="var(--panel2)" stroke="var(--fg)" stroke-width="3"/>
      <line x1="200" y1="150" x2="200" y2="30" stroke="var(--fg)" stroke-width="4"/><path d="M204 38 L204 140 L275 140Z" fill="var(--dim)" opacity=".5"/></g>
      <path d="M20 190 q30 -14 60 0 t60 0 t60 0 t60 0 t60 0 t60 0" fill="none" stroke="var(--acc)" stroke-width="3" opacity=".6"/>
      <text id="bt" x="200" y="232" text-anchor="middle" fill="var(--fg)" font-size="22" font-family="ui-monospace,Menlo,monospace"></text></svg>`;
    root.appendChild(heel);
    const mk = l => { const t = CN.tile(l); root.appendChild(t.el); return t; };
    const pitch = mk("Pitch"), rud = mk("Rudder"), water = mk("Water temp"), air = mk("Air temp"), pres = mk("Pressure"), sats = mk("GPS");
    const bh = $("#bh", heel), bt = $("#bt", heel);
    return {
      el: root,
      update(s) {
        const d = s.d;
        bh.setAttribute("transform", `rotate(${d.roll === null ? 0 : d.roll} 200 170)`);
        bt.textContent = d.roll === null ? "HEEL ---" : "HEEL " + Math.abs(d.roll).toFixed(1) + "° " + (d.roll < 0 ? "PORT" : d.roll > 0 ? "STBD" : "");
        pitch.set(d.pitch === null ? F.dash : d.pitch.toFixed(1), "°", d.pitch === null ? "" : d.pitch > 0 ? "bow up" : "bow down");
        rud.set(d.rudder === null ? F.dash : Math.abs(d.rudder).toFixed(1), "°", d.rudder === null ? "" : d.rudder < 0 ? "port" : d.rudder > 0 ? "starboard" : "midships");
        water.set(F.temp(d.water_temp), F.tempU()); air.set(F.temp(d.air_temp), F.tempU());
        pres.set(d.pressure === null ? F.dash : d.pressure.toFixed(0), "hPa");
        sats.set(d.sats === null ? F.dash : String(d.sats), "sat", d.hdop === null ? "" : "HDOP " + d.hdop.toFixed(1));
      },
    };
  }

  function engine() {
    const root = el("in-page in-boat in-engine"), g = el("heel rpm");
    const MAX = 3600, ang = v => -120 + 240 * Math.min(1, Math.max(0, v / MAX));            // needle angle, degrees from 12 o'clock
    const pt = (a, r) => [200 + r * Math.sin(a * Math.PI / 180), 150 - r * Math.cos(a * Math.PI / 180)];
    const arc = (a0, a1, r) => { const [x0, y0] = pt(a0, r), [x1, y1] = pt(a1, r); return `M${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`; };
    let ticks = "";
    for (let v = 0; v <= MAX; v += 400) { const a = ang(v), [x0, y0] = pt(a, 112), [x1, y1] = pt(a, 126), [tx, ty] = pt(a, 98); ticks += `<line x1="${x0}" y1="${y0}" x2="${x1}" y2="${y1}" stroke="var(--dim)" stroke-width="2"/><text x="${tx}" y="${ty + 4}" text-anchor="middle" fill="var(--dim)" font-size="12">${v / 100}</text>`; }
    g.innerHTML = `<svg viewBox="0 0 400 250"><path d="${arc(-120, 120, 119)}" fill="none" stroke="var(--line)" stroke-width="10" stroke-linecap="round"/>
      <path d="${arc(ang(3000), 120, 119)}" fill="none" stroke="var(--bad)" stroke-width="10" opacity=".7"/>${ticks}
      <line id="en-n" x1="200" y1="150" x2="200" y2="44" stroke="var(--acc)" stroke-width="5" stroke-linecap="round"/><circle cx="200" cy="150" r="9" fill="var(--panel2)" stroke="var(--acc)" stroke-width="3"/>
      <text id="en-v" x="200" y="200" text-anchor="middle" fill="var(--fg)" font-size="38" font-weight="700" font-family="ui-monospace,Menlo,monospace"></text>
      <text id="en-s" x="200" y="232" text-anchor="middle" fill="var(--dim)" font-size="15" letter-spacing="2"></text></svg>`;
    root.appendChild(g);
    const mk = l => { const t = CN.tile(l); root.appendChild(t.el); return t; };
    const cool = mk("Coolant temp"), oil = mk("Oil pressure"), volt = mk("Alternator"), rate = mk("Fuel rate"), fuel = mk("Fuel level"), hrs = mk("Engine hours");
    const nd = $("#en-n", g), ev = $("#en-v", g), es = $("#en-s", g);
    return {
      el: root,
      update(s) {
        const d = s.d, has = d.rpm !== null && d.rpm !== undefined, run = has && d.rpm > 0;
        nd.setAttribute("transform", `rotate(${ang(has ? d.rpm : 0)} 200 150)`);
        ev.textContent = has ? d.rpm.toFixed(0) + " rpm" : "--- rpm";
        es.textContent = !has ? "NO ENGINE DATA" : run ? "RUNNING" : "STOPPED";
        const hot = run && d.eng_temp !== null && d.eng_temp > 95, low = run && d.eng_oil !== null && d.eng_oil < 100;
        cool.set(F.temp(d.eng_temp, 0), F.tempU(), hot ? "HIGH" : "", hot ? "bad" : "");
        oil.set(d.eng_oil === null ? F.dash : d.eng_oil.toFixed(0), "kPa", low ? "LOW" : "", low ? "bad" : "");
        volt.set(d.eng_volts === null ? F.dash : d.eng_volts.toFixed(1), "V", d.eng_volts !== null && d.eng_volts < 12.0 ? "LOW" : "", d.eng_volts !== null && d.eng_volts < 12.0 ? "warn" : "");
        rate.set(d.fuel_rate === null ? F.dash : d.fuel_rate.toFixed(1), "L/h");
        fuel.set(d.fuel_pct === null ? F.dash : d.fuel_pct.toFixed(0), "%", d.fuel_pct !== null && d.fuel_rate > 0.1 ? "~" + (d.fuel_pct * 2 / d.fuel_rate).toFixed(0) + " h left (200 L tank)" : "", d.fuel_pct !== null && d.fuel_pct < 15 ? "warn" : "");
        hrs.set(d.eng_hours === null ? F.dash : d.eng_hours.toFixed(1), "h");
      },
    };
  }

  const PAGES = [["overview", "Overview", overview], ["wind", "Wind", wind], ["steer", "Steer", steer], ["depth", "Depth", depth], ["boat", "Boat", boat], ["engine", "Engine", engine]];
  let page = null, tabs = null, host = null, unUnits = null;

  function showPage(id) {
    const def = PAGES.find(p => p[0] === id) || PAGES[0];
    if (page) page.el.remove();
    page = def[2](); page.id = def[0]; host.appendChild(page.el); LS.set("instr.page", def[0]);
    tabs.querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.id === def[0]));
    if (CN.state) page.update(CN.state);
  }

  CN.registerModule({
    id: "instruments",
    mount(h) {
      h.innerHTML = '<div class="in-root"><div class="in-tabs"></div><div class="in-host" style="display:grid;min-height:0"></div></div>';
      tabs = $(".in-tabs", h); host = $(".in-host", h);
      tabs.innerHTML = PAGES.map(p => `<button data-id="${p[0]}">${p[1]}</button>`).join("");
      tabs.onclick = e => { const b = e.target.closest("button"); if (b) showPage(b.dataset.id); };
      showPage(LS.get("instr.page", "overview"));
      CN.get("/api/history").then(h2 => { hist = h2; }).catch(() => {});
      unUnits = CN.onState((s, kind) => { if (kind && page && CN.state) page.update(CN.state); });
    },
    update(s) {
      if (s.t - lastHist >= 2) { lastHist = s.t; hist.push({ t: s.t, sog: s.d.sog, stw: s.d.stw, depth: s.d.depth, tws: s.d.tws, twd: s.d.twd, awa: s.d.awa, aws: s.d.aws }); if (hist.length > 900) hist.shift(); }
      if (page) page.update(s);
    },
    unmount() { if (unUnits) unUnits(); page = null; },
  });
})();
