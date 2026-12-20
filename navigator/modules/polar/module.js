/* Polar module: the boat's polar diagram for the current true wind speed, with the live speed plotted against the
 * target (optimal) speed, performance %, VMG against optimum VMG, and a short history of speed vs target. */
(function () {
  "use strict";
  const CN = window.CN, $ = CN.$;
  const css = n => getComputedStyle(document.body).getPropertyValue(n).trim();
  const rad = d => d * Math.PI / 180;
  const HIST_S = 300;

  let host, cv, hv, cx, hx, ro, polar = null, curves = {}, curTws = null, last = null, trace = [], hist = [], timer, offTheme, state = null;

  const spd = kn => parseFloat(CN.fmt.speed(kn, 6));
  const fmtS = kn => kn === null || kn === undefined ? "---" : CN.fmt.speed(kn, 1);
  const pctClass = p => p === null || p === undefined ? "" : p >= 95 ? "good" : p >= 85 ? "warn" : "bad";
  const pctCol = p => p === null || p === undefined ? css("--dim") : p >= 95 ? css("--good") : p >= 85 ? css("--warn") : css("--bad");

  async function loadPolar() {
    try {
      const r = await fetch("/api/polar", { cache: "no-store" }); if (!r.ok) throw 0;
      const p = await r.json();
      if (!polar || polar.slug !== p.slug || polar.name !== p.name) {
        polar = p; curves = {}; curTws = null;
        const q = await fetch("/api/polar/curves?tws=" + p.twss.join(","), { cache: "no-store" });
        const c = await q.json(); curves = {}; p.twss.forEach(w => curves[w] = c[String(w)]);
        $(".po-name", host).textContent = p.name;
      }
    } catch (e) { polar = null; }
    draw();
  }

  async function loadCurve(tws) {
    const k = Math.round(tws * 2) / 2;
    if (k === curTws || k <= 0) return;
    curTws = k;
    try {
      const j = await (await fetch("/api/polar/curves?tws=" + k, { cache: "no-store" })).json();
      if (curTws === k) { curves.cur = j[String(k)]; draw(); }
    } catch (e) { /* keep the old curve */ }
  }

  function mount(el) {
    host = el; trace = []; hist = []; polar = null; curves = {}; curTws = null; last = null;
    host.innerHTML = `<div class="po-root">
      <div class="po-main"><div class="po-title">POLAR · true wind angle, boat speed</div><div class="po-name"></div><canvas></canvas><div class="po-msg" hidden></div></div>
      <div class="po-side">
        <div class="po-big"><div class="l">Performance vs polar</div><div class="v">---</div><div class="sub"></div></div>
        <div class="po-cards"></div>
        <div class="po-hist"><div class="po-title">SPEED VS TARGET · last 5 min</div><canvas></canvas></div>
      </div></div>`;
    cv = $(".po-main canvas", host); hv = $(".po-hist canvas", host);
    cx = cv.getContext("2d"); hx = hv.getContext("2d");
    ro = new ResizeObserver(() => draw()); ro.observe(cv.parentElement); ro.observe(hv.parentElement);
    offTheme = CN.onState((st, why) => { if (why === "theme" || why === "units") draw(); });
    loadPolar(); timer = setInterval(loadPolar, 15000);
    if (CN.state) update(CN.state);
  }

  function unmount() {
    clearInterval(timer); if (ro) ro.disconnect();
    if (offTheme) offTheme();
    host = null;
  }

  function update(s) {
    if (!host) return;
    state = s; last = s.polar || null;
    const d = s.d, now = s.t;
    if (last) {
      loadCurve(last.tws);
      if (!trace.length || now - trace[trace.length - 1].t >= 1) {
        trace.push({ t: now, twa: d.twa === null ? null : ((d.twa + 540) % 360) - 180, stw: last.stw, pct: last.pct });
        hist.push({ t: now, stw: last.stw, target: last.target });
        while (trace.length && now - trace[0].t > 60) trace.shift();
        while (hist.length && now - hist[0].t > HIST_S) hist.shift();
      }
    }
    cards(); draw();
  }

  function cards() {
    const p = last, big = $(".po-big", host);
    const v = $(".v", big);
    if (!p) { v.className = "v"; v.textContent = "---"; $(".sub", big).textContent = polar ? "waiting for speed and wind data" : "no polar loaded"; $(".po-cards", host).innerHTML = ""; return; }
    v.className = "v " + pctClass(p.pct);
    v.innerHTML = p.pct === null ? "---" : Math.round(p.pct) + "<small>%</small>";
    $(".sub", big).textContent = p.pct === null ? "" : "doing " + fmtS(p.stw) + " of " + fmtS(p.target) + " " + CN.fmt.speedU();
    const up = p.mode === "up", u = CN.fmt.speedU();
    const card = (l, val, unit, sub) => `<div class="pc"><div class="l">${l}</div><div class="v">${val}<small>${unit}</small></div><div class="sub">${sub || "&nbsp;"}</div></div>`;
    $(".po-cards", host).innerHTML =
      card("Boat speed", fmtS(p.stw), u, "STW") + card("Target speed", fmtS(p.target), u, "polar at " + Math.round(p.twa) + "° / " + fmtS(p.tws) + " " + u) +
      card(up ? "VMG upwind" : "VMG downwind", fmtS(p.vmg), u, p.vmg_pct === null ? "" : Math.round(p.vmg_pct) + "% of best (" + fmtS(p.opt_vmg) + ")") +
      card("Best angle", Math.round(p.opt_angle), "°", (up ? "beat " : "run ") + fmtS(p.opt_speed) + " " + u + " · you: " + Math.round(p.twa) + "°") +
      card("True wind", fmtS(p.tws), u, "TWA " + Math.round(p.twa) + "°" + (state && state.d.twa !== null ? (((state.d.twa + 540) % 360) - 180 < 0 ? " port" : " stbd") : "")) +
      card("Best VMG", fmtS(p.beat.vmg) + " / " + fmtS(p.run.vmg), "", "beat " + Math.round(p.beat.twa) + "° · run " + Math.round(p.run.twa) + "°");
  }

  function size(c) {
    const r = c.parentElement.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    const w = Math.max(10, Math.round(r.width)), h = Math.max(10, Math.round(r.height));
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    return [g, w, h];
  }

  const niceMax = v => { for (const m of [4, 6, 8, 10, 12, 14, 16, 20, 25, 30, 40]) if (v <= m) return m; return Math.ceil(v / 10) * 10; };

  function draw() {
    if (!host) return;
    drawPolar(); drawHist();
  }

  function drawPolar() {
    const [c, w, h] = size(cv), msg = $(".po-msg", host);
    if (!polar) { msg.hidden = false; msg.textContent = "No boat polar loaded. Pick a boat in Settings → Boat polar."; return; }
    msg.hidden = true;
    const f = spd(1), maxKn = Math.max(...polar.table.map(r => Math.max(...r)), last ? last.stw * 1.05 : 0);
    const top = niceMax(maxKn), ringStep = top <= 8 ? 1 : top <= 16 ? 2 : 5;
    const cxp = w / 2, cyp = h / 2 + 6, R = Math.max(40, Math.min(w / 2 - 34, h / 2 - 30));
    const P = (kn, twa, side) => { const r = kn / top * R, a = rad(twa); return [cxp + side * r * Math.sin(a), cyp - r * Math.cos(a)]; };
    const dim = css("--dim"), line = css("--line"), acc = css("--acc"), fg = css("--fg");
    c.font = "600 11px " + css("--mono"); c.textAlign = "center"; c.textBaseline = "middle";
    // rings + angle spokes
    c.lineWidth = 1;
    for (let k = ringStep; k <= top; k += ringStep) {
      c.strokeStyle = line; c.beginPath(); c.arc(cxp, cyp, k / top * R, 0, 7); c.stroke();
      c.fillStyle = dim; c.fillText((k * f).toFixed(0), cxp + 3 + 8, cyp - k / top * R + 8);
    }
    for (let a = 0; a < 360; a += 30) {
      const t = rad(a), x = cxp + R * Math.sin(t), y = cyp - R * Math.cos(t);
      c.strokeStyle = line; c.beginPath(); c.moveTo(cxp, cyp); c.lineTo(x, y); c.stroke();
      const lx = cxp + (R + 16) * Math.sin(t), ly = cyp - (R + 16) * Math.cos(t);
      c.fillStyle = dim; c.fillText(a <= 180 ? a + "°" : (360 - a) + "°", lx, ly);
    }
    c.fillStyle = dim; c.fillText(CN.fmt.speedU(), cxp + 22, cyp + 12);
    // curves for the table wind speeds
    const ws = polar.twss, cur = last ? last.tws : null;
    const stroke = (pts, side) => { c.beginPath(); pts.forEach(([a, s], i) => { const [x, y] = P(s, a, side); i ? c.lineTo(x, y) : c.moveTo(x, y); }); c.stroke(); };
    ws.forEach(wv => {
      const pts = curves[wv]; if (!pts) return;
      c.strokeStyle = acc; c.globalAlpha = cur !== null && Math.abs(wv - cur) < 1 ? 0.55 : 0.22; c.lineWidth = 1.2;
      stroke(pts, 1); stroke(pts, -1);
    });
    c.globalAlpha = 1;
    c.textAlign = "left"; c.fillStyle = dim; c.fillText("Wind speed curves (" + CN.fmt.speedU() + "):  " + ws.map(x => (x * f).toFixed(0)).join("  "), 12, 30);
    c.textAlign = "center";
    // curve for the live true wind speed
    const cc = curves.cur;
    if (cc && cur !== null) {
      c.lineWidth = 3; c.strokeStyle = fg; c.globalAlpha = 0.95; stroke(cc, 1); stroke(cc, -1);
      c.globalAlpha = 1;
      // optimal VMG angles
      const mk = (b, lbl) => {
        [1, -1].forEach(sd => {
          const [x, y] = P(b.speed, b.twa, sd);
          c.fillStyle = css("--good"); c.strokeStyle = css("--panel"); c.lineWidth = 2;
          c.beginPath(); c.moveTo(x, y - 7); c.lineTo(x + 7, y); c.lineTo(x, y + 7); c.lineTo(x - 7, y); c.closePath(); c.fill(); c.stroke();
        });
        const [x, y] = P(b.speed, b.twa, 1); c.fillStyle = css("--good"); c.textAlign = "left";
        c.fillText(lbl + " " + Math.round(b.twa) + "°", x + 11, y); c.textAlign = "center";
      };
      mk(last.beat, "beat"); mk(last.run, "run");
    }
    // live point
    if (last && state && state.d.twa !== null) {
      const sw = ((state.d.twa + 540) % 360) - 180, side = sw < 0 ? -1 : 1;
      // trace
      trace.forEach((p, i) => { if (p.twa === null) return; const [x, y] = P(p.stw, Math.abs(p.twa), p.twa < 0 ? -1 : 1); c.fillStyle = pctCol(p.pct); c.globalAlpha = 0.1 + 0.5 * i / trace.length; c.beginPath(); c.arc(x, y, 2.5, 0, 7); c.fill(); });
      c.globalAlpha = 1;
      const [tx, ty] = P(last.target, last.twa, side), [px, py] = P(last.stw, last.twa, side);
      c.strokeStyle = pctCol(last.pct); c.lineWidth = 2; c.setLineDash([5, 4]); c.beginPath(); c.moveTo(cxp, cyp); c.lineTo(px, py); c.stroke(); c.setLineDash([]);
      c.lineWidth = 2; c.strokeStyle = fg; c.beginPath(); c.arc(tx, ty, 7, 0, 7); c.stroke();            // target ring
      c.fillStyle = pctCol(last.pct); c.strokeStyle = css("--panel"); c.beginPath(); c.arc(px, py, 6, 0, 7); c.fill(); c.stroke(); // you
      c.fillStyle = fg; c.textAlign = side > 0 ? "left" : "right";
      c.fillText((side > 0 ? "" : "") + fmtS(last.stw) + " / " + fmtS(last.target), px + side * 12, py - 12); c.textAlign = "center";
    }
    c.fillStyle = dim; c.textAlign = "left"; c.font = "600 11px " + css("--mono");
    c.fillText("◯ target   ● you   ◆ best VMG angle", 10, h - 12);
    c.textAlign = "right"; c.fillText("PORT ◀   ▶ STBD", w - 10, h - 12);
  }

  function drawHist() {
    const [c, w, h] = size(hv);
    if (hist.length < 2) { c.fillStyle = css("--dim"); c.font = "600 13px " + css("--font"); c.textAlign = "center"; c.fillText("collecting data…", w / 2, h / 2); return; }
    const L = 36, Rr = 10, T = 44, B = 18, f = spd(1);
    const t1 = hist[hist.length - 1].t, t0 = t1 - HIST_S;
    let mx = 0; hist.forEach(p => { mx = Math.max(mx, p.stw, p.target); });
    const top = Math.max(2, Math.ceil(mx * 1.1 * f)), X = t => L + (t - t0) / HIST_S * (w - L - Rr), Y = v => T + (1 - v * f / top) * (h - T - B);
    c.font = "600 10px " + css("--mono"); c.fillStyle = css("--dim"); c.strokeStyle = css("--line"); c.lineWidth = 1; c.textAlign = "right"; c.textBaseline = "middle";
    const step = top <= 6 ? 1 : top <= 12 ? 2 : 5;
    for (let v = 0; v <= top; v += step) { const y = T + (1 - v / top) * (h - T - B); c.beginPath(); c.moveTo(L, y); c.lineTo(w - Rr, y); c.stroke(); c.fillText(v, L - 4, y); }
    c.textAlign = "center"; for (let m = 0; m <= 5; m++) c.fillText(m === 5 ? "now" : "-" + (5 - m) + "m", X(t0 + m * 60), h - 7);
    // gap fill, target, actual
    c.beginPath(); hist.forEach((p, i) => { const x = X(p.t), y = Y(p.target); i ? c.lineTo(x, y) : c.moveTo(x, y); });
    for (let i = hist.length - 1; i >= 0; i--) c.lineTo(X(hist[i].t), Y(hist[i].stw));
    c.closePath(); c.fillStyle = css("--warn"); c.globalAlpha = 0.18; c.fill(); c.globalAlpha = 1;
    const ln = (k, col, wd, dash) => { c.beginPath(); hist.forEach((p, i) => { const x = X(p.t), y = Y(p[k]); i ? c.lineTo(x, y) : c.moveTo(x, y); }); c.strokeStyle = col; c.lineWidth = wd; c.setLineDash(dash || []); c.stroke(); c.setLineDash([]); };
    ln("target", css("--fg"), 1.5, [5, 4]); ln("stw", css("--acc"), 2.2);
    c.textAlign = "left"; c.font = "700 11px " + css("--font");
    c.fillStyle = css("--acc"); c.fillText("— boat speed", L + 6, 28);
    c.fillStyle = css("--fg"); c.fillText("- - target", L + 100, 28);
  }

  CN.registerModule({ id: "polar", mount, unmount, update });
})();
