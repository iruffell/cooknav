/* Minimal Mapbox Vector Tile decoder (point layers only): decodeMvtPoints(arrayBuffer, layerName) ->
 * { extent, points: [{x, y, props}] } with x/y in tile units (0..extent). Used for Seascape spot soundings. */
(function (root) {
  "use strict";
  function varint(b, st) { let r = 0, m = 1, x; do { x = b[st.p++]; r += (x & 127) * m; m *= 128; } while (x & 128); return r; }
  function skip(b, st, w) { if (w === 0) varint(b, st); else if (w === 1) st.p += 8; else if (w === 5) st.p += 4; else if (w === 2) st.p += varint(b, st); else throw new Error("bad wire type"); }
  const td = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;
  function str(b, s, e) { return td.decode(b.subarray(s, e)); }

  function parseValue(b, s, e) {
    const st = { p: s }, dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    while (st.p < e) {
      const key = varint(b, st), f = key >> 3, w = key & 7;
      if (f === 1 && w === 2) { const l = varint(b, st), v = str(b, st.p, st.p + l); st.p += l; return v; }
      if (f === 2 && w === 5) { const v = dv.getFloat32(st.p, true); st.p += 4; return v; }
      if (f === 3 && w === 1) { const v = dv.getFloat64(st.p, true); st.p += 8; return v; }
      if (f === 4 && w === 0) return varint(b, st);
      if (f === 5 && w === 0) return varint(b, st);
      if (f === 6 && w === 0) { const z = varint(b, st); return (z % 2 ? -(z + 1) / 2 : z / 2); }
      if (f === 7 && w === 0) return !!varint(b, st);
      skip(b, st, w);
    }
    return null;
  }

  function parseLayer(b, s, e, want) {
    const st = { p: s }, feats = [], keys = [], vals = []; let name = "", extent = 4096;
    while (st.p < e) {
      const key = varint(b, st), f = key >> 3, w = key & 7;
      if (w === 2) {
        const l = varint(b, st), a = st.p; st.p += l;
        if (f === 1) name = str(b, a, a + l); else if (f === 2) feats.push([a, a + l]);
        else if (f === 3) keys.push(str(b, a, a + l)); else if (f === 4) vals.push(parseValue(b, a, a + l));
      } else if (f === 5 && w === 0) extent = varint(b, st); else skip(b, st, w);
    }
    if (name !== want) return null;
    const points = [];
    for (const [a, z] of feats) {
      const fs = { p: a }; let type = 0, tags = [], geom = [];
      while (fs.p < z) {
        const key = varint(b, fs), f = key >> 3, w = key & 7;
        if (w === 2 && (f === 2 || f === 4)) {                       // packed uint32 arrays
          const l = varint(b, fs), end = fs.p + l, arr = [];
          while (fs.p < end) arr.push(varint(b, fs));
          if (f === 2) tags = arr; else geom = arr;
        } else if (f === 3 && w === 0) type = varint(b, fs); else skip(b, fs, w);
      }
      if (type !== 1) continue;
      const props = {}; for (let i = 0; i + 1 < tags.length; i += 2) props[keys[tags[i]]] = vals[tags[i + 1]];
      let x = 0, y = 0, i = 0;
      while (i < geom.length) {
        const cmd = geom[i++], id = cmd & 7, n = cmd >> 3;
        if (id === 7) continue;
        for (let k = 0; k < n; k++) {
          const dx = geom[i++], dy = geom[i++];
          x += (dx % 2 ? -(dx + 1) / 2 : dx / 2); y += (dy % 2 ? -(dy + 1) / 2 : dy / 2);
          if (id === 1) points.push({ x, y, props });
        }
      }
    }
    return { extent, points };
  }

  root.decodeMvtPoints = function (buf, layerName) {
    const b = new Uint8Array(buf), st = { p: 0 };
    while (st.p < b.length) {
      const key = varint(b, st), f = key >> 3, w = key & 7;
      if (w === 2) {
        const l = varint(b, st), a = st.p; st.p += l;
        if (f === 3) { const r = parseLayer(b, a, a + l, layerName); if (r) return r; }
      } else skip(b, st, w);
    }
    return { extent: 4096, points: [] };
  };
  if (typeof module !== "undefined") module.exports = root.decodeMvtPoints;
})(typeof window !== "undefined" ? window : globalThis);
