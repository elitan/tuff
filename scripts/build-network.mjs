// Builds the map's nationwide railway overview (web/public/network.geojson) from the railway
// graph in server/data/railway.json. The map's vector tiles have no railways below zoom 8, so
// the zoomed-out map draws this instead: every line once (double tracks and yards merged),
// simplified to what a screen shows at that zoom.
//   node scripts/build-network.mjs
// Railway data © OpenStreetMap contributors, ODbL.
import { readFileSync, writeFileSync } from "node:fs";

const TOLERANCE_M = 120; // no dropped point is further than this off the drawn line
const CELL_M = 250;      // two tracks closer than this are one line
const MIN_NEW = 0.35;    // keep a stretch only if this much of it isn't drawn already
const MIN_LEN_M = 1500;  // dead-end stubs shorter than this are dropped

const { coords, ways } = JSON.parse(readFileSync(new URL("../server/data/railway.json", import.meta.url), "utf8"));
const MY = 110_540, MX = 111_320 * Math.cos((62 * Math.PI) / 180);
const x = i => coords[2 * i + 1] * MX, y = i => coords[2 * i] * MY;
const dist = (a, b) => Math.hypot(x(a) - x(b), y(a) - y(b));

// stretches between junctions: follow the track through every node that only continues one way
const adj = new Map();
const link = (a, b) => { if (!adj.has(a)) adj.set(a, new Set()); adj.get(a).add(b); };
for (const w of ways) for (let i = 1; i < w.length; i++) if (w[i] !== w[i - 1]) { link(w[i], w[i - 1]); link(w[i - 1], w[i]); }
const seen = new Set();
const key = (a, b) => (a < b ? `${a},${b}` : `${b},${a}`);
const chains = [];
const walk = (from, to) => {
  const chain = [from];
  let prev = from, at = to;
  for (;;) {
    seen.add(key(prev, at));
    chain.push(at);
    const next = adj.get(at);
    if (next.size !== 2) break;
    const [p, q] = next, on = p === prev ? q : p;
    if (seen.has(key(at, on))) break;
    prev = at; at = on;
  }
  return chain;
};
for (const [n, next] of adj) if (next.size !== 2) for (const m of next) if (!seen.has(key(n, m))) chains.push(walk(n, m));
for (const [n, next] of adj) for (const m of next) if (!seen.has(key(n, m))) chains.push(walk(n, m)); // loops

const length = c => c.reduce((s, n, i) => (i ? s + dist(c[i - 1], n) : 0), 0);
const simplify = c => {
  const keep = new Uint8Array(c.length);
  keep[0] = keep[c.length - 1] = 1;
  const stack = [[0, c.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    const ax = x(c[i]), ay = y(c[i]), vx = x(c[j]) - ax, vy = y(c[j]) - ay, len = Math.hypot(vx, vy);
    let far = -1, worst = TOLERANCE_M;
    for (let m = i + 1; m < j; m++) {
      const px = x(c[m]) - ax, py = y(c[m]) - ay;
      const d = len ? Math.abs(px * vy - py * vx) / len : Math.hypot(px, py);
      if (d > worst) { worst = d; far = m; }
    }
    if (far > 0) { keep[far] = 1; stack.push([i, far], [far, j]); }
  }
  return c.filter((_, i) => keep[i]);
};

// longest first, so a main line is drawn once and its second track and sidings are left out
const drawn = new Set();
const cellsOf = c => {
  const cells = new Set();
  for (let i = 1; i < c.length; i++) {
    const steps = Math.max(1, Math.ceil(dist(c[i - 1], c[i]) / (CELL_M / 2)));
    for (let s = 0; s <= steps; s++) {
      const f = s / steps;
      cells.add(`${Math.round((x(c[i - 1]) + (x(c[i]) - x(c[i - 1])) * f) / CELL_M)},${Math.round((y(c[i - 1]) + (y(c[i]) - y(c[i - 1])) * f) / CELL_M)}`);
    }
  }
  return cells;
};
const lines = [];
let points = 0;
for (const c of chains.map(c => ({ c, len: length(c) })).sort((a, b) => b.len - a.len)) {
  const ends = adj.get(c.c[0]).size === 1 || adj.get(c.c[c.c.length - 1]).size === 1;
  if (ends && c.len < MIN_LEN_M) continue;
  const cells = cellsOf(c.c);
  let fresh = 0;
  for (const cell of cells) if (!drawn.has(cell)) fresh++;
  if (fresh / cells.size < MIN_NEW) continue;
  for (const cell of cells) {
    const [cx, cy] = cell.split(",").map(Number);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) drawn.add(`${cx + dx},${cy + dy}`);
  }
  const line = simplify(c.c).map(n => [+coords[2 * n + 1].toFixed(4), +coords[2 * n].toFixed(4)]);
  points += line.length;
  lines.push(line);
}

const out = new URL("../web/public/network.geojson", import.meta.url);
writeFileSync(out, JSON.stringify({ type: "Feature", properties: {}, geometry: { type: "MultiLineString", coordinates: lines } }));
console.log(`Wrote web/public/network.geojson: ${lines.length} lines, ${points} points (from ${chains.length} stretches)`);
