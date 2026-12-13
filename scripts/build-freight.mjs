// Downloads Trafikverket's public Tågplan 2027 (Fastställd tågplan 2027 → Tidtabell) PDFs
// for Sweden's freight operators, parses all scheduled freight trains (Tågslag: GT), and
// writes a compact schedule file to server/data/freight.json.
//
// Requires `pdftotext` (poppler) in PATH.
//   node scripts/build-freight.mjs                  (download from Trafikverket + build)
//   node scripts/build-freight.mjs /path/to/pdfs    (build from already-downloaded PDFs)
//
// Timetable data © Trafikverket (public Tågplan 2027, 2026-12-13 – 2027-12-11).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE_URL =
  "https://bransch.trafikverket.se/TrvSeFiler/Tagplaner/Tagplan%202027/Tidtabell/";
const START_DATE = "2026-12-13";
const NUM_DAYS = 364; // 2026-12-13 .. 2027-12-11 inclusive
const BITSET_BYTES = Math.ceil(NUM_DAYS / 8); // 46 bytes

const OPERATORS = [
  ["DB Cargo Scandinavia.pdf", "DB Cargo"],
  ["Green Cargo AB.pdf", "Green Cargo"],
  ["Grenland Rail AB.pdf", "Grenland Rail"],
  ["Hector Rail AB.pdf", "Hector Rail"],
  ["Hitachi Energy Sweden AB.pdf", "Hitachi Energy"],
  ["Inlandståget AB.pdf", "Inlandståget"],
  ["LKAB Malmtrafik AB.pdf", "LKAB Malmtrafik"],
  ["Pro Train Trafik AB.pdf", "Pro Train"],
  ["RailCare T AB.pdf", "RailCare"],
  ["Real Rail Sweden.pdf", "Real Rail"],
  ["SHN Cargo AB.pdf", "SHN Cargo"],
  ["TX-Logistik AB.pdf", "TX Logistik"],
  ["Tågfrakt i Sverige AB.pdf", "Tågfrakt"],
  ["Tågåkeriet i Bergslagen AB.pdf", "Tågab"],
  ["VÄTE Rail AB.pdf", "VÄTE Rail"],
];

const START_MS = Date.parse(`${START_DATE}T00:00:00Z`);
const DAY_MS = 86_400_000;

/** Parse YYMMDD (e.g. "261213") to day offset from START_DATE, or null if out of range. */
function yymmddToOffset(s) {
  if (!/^\d{6}$/.test(s)) return null;
  const yy = Number(s.slice(0, 2));
  const mm = Number(s.slice(2, 4));
  const dd = Number(s.slice(4, 6));
  const ms = Date.UTC(2000 + yy, mm - 1, dd);
  const off = Math.round((ms - START_MS) / DAY_MS);
  return off >= 0 && off < NUM_DAYS ? off : null;
}

/** JS UTC weekday for day offset: 0 = Monday .. 6 = Sunday. */
function offsetWeekday(off) {
  const dow = new Date(START_MS + off * DAY_MS).getUTCDay(); // 0=Sun..6=Sat
  return (dow + 6) % 7; // 0=Mon..6=Sun
}

/** Parse Swedish weekday tokens like "D", "M-F", "MTiOToF", "TiToLS" into a 7-bit mask (bit 0=Mon..6=Sun). */
function parseWeekdayMask(token) {
  if (token === "D") return 0b1111111;
  if (token === "M-F") return 0b0011111;
  let mask = 0;
  let i = 0;
  while (i < token.length) {
    if (token.startsWith("Ti", i)) { mask |= 1 << 1; i += 2; }
    else if (token.startsWith("To", i)) { mask |= 1 << 3; i += 2; }
    else if (token[i] === "M") { mask |= 1 << 0; i += 1; }
    else if (token[i] === "O") { mask |= 1 << 2; i += 1; }
    else if (token[i] === "F") { mask |= 1 << 4; i += 1; }
    else if (token[i] === "L") { mask |= 1 << 5; i += 1; }
    else if (token[i] === "S") { mask |= 1 << 6; i += 1; }
    else { i += 1; }
  }
  return mask;
}

/** Parse Trafikverket `Gånguppgifter` string into a 46-byte bitset (base64) + active day count. */
function parseDays(raw) {
  // Rejoin hyphenated wraps (e.g. "270426-\n270502" or "M-\nF") and remove form feeds.
  const norm = raw
    .replace(/\x0c/g, " ")
    .replace(/-\s*\n\s*/g, "-")
    .replace(/\s+/g, " ")
    .trim();

  const bytes = new Uint8Array(BITSET_BYTES);
  const setDay = (off, on) => {
    if (off == null || off < 0 || off >= NUM_DAYS) return;
    if (on) bytes[off >> 3] |= 1 << (off & 7);
    else bytes[off >> 3] &= ~(1 << (off & 7));
  };

  for (const part of norm.split("/")) {
    const s = part.trim();
    if (!s) continue;
    if (s.startsWith("Även:")) {
      for (const d of s.slice(5).matchAll(/\b\d{6}\b/g)) setDay(yymmddToOffset(d[0]), true);
    } else if (s.startsWith("Ej:")) {
      for (const d of s.slice(3).matchAll(/\b\d{6}\b/g)) setDay(yymmddToOffset(d[0]), false);
    } else {
      for (const m of s.matchAll(/(\d{6})-(\d{6})\s+([A-Za-z-]+)/g)) {
        const a = yymmddToOffset(m[1]);
        const b = yymmddToOffset(m[2]);
        const mask = parseWeekdayMask(m[3]);
        if (a == null || b == null || mask === 0) continue;
        for (let off = a; off <= b; off++) {
          if (mask & (1 << offsetWeekday(off))) setDay(off, true);
        }
      }
    }
  }

  let count = 0;
  for (let i = 0; i < NUM_DAYS; i++) {
    if (bytes[i >> 3] & (1 << (i & 7))) count++;
  }
  return { b64: Buffer.from(bytes).toString("base64"), count };
}

/** Parse "HH:MM:SS" or "1.HH:MM:SS" into seconds since departure day 00:00:00. */
function parseTimeSec(str) {
  const m = /^(?:(\d+)\.)?(\d{2}):(\d{2}):(\d{2})$/.exec(str);
  if (!m) return null;
  const day = m[1] ? Number(m[1]) : 0;
  return day * 86400 + Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

const TIME_RE = /(?:(\d+)\.)?(\d{2}):(\d{2}):(\d{2})/g;
const VIA_LINE_RE = /^[A-ZÅÄÖ][A-Za-zÅÄÖåäö0-9]{0,6}(?:,\s*[A-ZÅÄÖ][A-Za-zÅÄÖåäö0-9]{0,6})*,?$/;

/** Parse one operator's `pdftotext -layout` output into raw freight schedules. */
function parseOperatorText(text, opName) {
  const clean = text.replace(/\x0c/g, "\n");
  const blocks = clean.split(/(?=^TågId:\s)/m);
  const out = [];

  for (const block of blocks) {
    if (!block.startsWith("TågId:")) continue;
    // Keep only freight trains (Tågslag: GT).
    if (!/Tågslag:\s*GT\b/.test(block)) continue;

    const idMatch = /^TågId:\s*(\S+)/m.exec(block);
    const gangMatch = /^Gånguppgifter:\s*([\s\S]+?)(?=\nOperatör:)/m.exec(block);
    if (!idMatch || !gangMatch) continue;

    const id = idMatch[1];
    const { b64: days, count } = parseDays(gangMatch[1]);
    if (count === 0) continue;

    // Extract stops, intermediate passing signatures (via), and vehicle specs.
    const stops = []; // { sig, arr, dep }
    const vias = [];  // vias[i] is array of signatures passed after stops[i]
    let loco = null;
    let maxLen = null;
    let maxWt = null;
    let maxSth = null;

    for (const line of block.split("\n")) {
      if (!line.trim()) continue;
      if (/^(TågId:|Gånguppgifter:|Operatör:|Plats\s|Fastställd:)/.test(line)) continue;

      // Indented spec/metadata lines
      if (/^\s/.test(line)) {
        const lm = /Längd:\s*(\d+)/.exec(line);
        if (lm) maxLen = Math.max(maxLen ?? 0, Number(lm[1]));
        const wm = /Vikt:\s*(\d+)/.exec(line);
        if (wm) maxWt = Math.max(maxWt ?? 0, Number(wm[1]));
        const sm = /STH:\s*(\d+)/.exec(line);
        if (sm) maxSth = Math.max(maxSth ?? 0, Number(sm[1]));
        continue;
      }

      // Column-0 lines: either a timed stop or a comma-separated via-list.
      const head = line.slice(0, 38);
      const times = [...head.matchAll(TIME_RE)].map(m => parseTimeSec(m[0])).filter(x => x != null);
      if (times.length > 0) {
        const sig = line.split(/\s+/)[0];
        const arr = times[0];
        const dep = times[times.length - 1];
        stops.push({ sig, arr, dep });
        vias.push([]);
        // Locomotive type sits in the right column of the first stop line
        if (!loco) {
          const rest = line.slice(head.lastIndexOf(":") + 3).trim();
          const tok = rest.split(/\s+/)[0]?.replace(/,+$/, "");
          if (tok && tok !== "Längd:" && !/^\d+$/.test(tok)) loco = tok;
        }
        continue;
      }

      const trimmed = line.trim();
      if (stops.length > 0 && VIA_LINE_RE.test(trimmed)) {
        const parts = trimmed.split(",").map(s => s.trim()).filter(Boolean);
        vias[vias.length - 1].push(...parts);
      }
    }

    if (stops.length < 2) continue;
    // Drop trailing via slot (after last stop)
    vias.length = stops.length - 1;

    // Ensure times are monotonic (guard against malformed records)
    let ok = true;
    for (let i = 0; i < stops.length; i++) {
      if (stops[i].dep < stops[i].arr) ok = false;
      if (i > 0 && stops[i].arr < stops[i - 1].dep) ok = false;
    }
    if (!ok) continue;

    out.push({ id, opName, loco, len: maxLen, wt: maxWt, sth: maxSth, days, stops, vias });
  }
  return out;
}

const pdfDirArg = process.argv[2];
const workDir = pdfDirArg || mkdtempSync(join(tmpdir(), "tuff-freight-"));
const cleanup = !pdfDirArg;

try {
  const ops = [];
  const opIdx = new Map();
  const internOp = s => {
    if (!opIdx.has(s)) { opIdx.set(s, ops.length); ops.push(s); }
    return opIdx.get(s);
  };

  const locos = [];
  const locoIdx = new Map();
  const internLoco = s => {
    if (!s) return null;
    if (!locoIdx.has(s)) { locoIdx.set(s, locos.length); locos.push(s); }
    return locoIdx.get(s);
  };

  const sigs = [];
  const sigIdx = new Map();
  const internSig = s => {
    if (!sigIdx.has(s)) { sigIdx.set(s, sigs.length); sigs.push(s); }
    return sigIdx.get(s);
  };

  const legs = [];
  const legIdx = new Map();
  const internLeg = seq => {
    const key = seq.join(",");
    if (!legIdx.has(key)) { legIdx.set(key, legs.length); legs.push(seq); }
    return legIdx.get(key);
  };

  const calendars = [];
  const calIdx = new Map();
  const internCal = b64 => {
    if (!calIdx.has(b64)) { calIdx.set(b64, calendars.length); calendars.push(b64); }
    return calIdx.get(b64);
  };

  const trains = [];
  for (const [filename, opName] of OPERATORS) {
    const filePath = join(workDir, filename);
    if (!existsSync(filePath)) {
      const url = BASE_URL + encodeURIComponent(filename);
      console.log(`Downloading ${filename}...`);
      const res = await fetch(url, { headers: { "User-Agent": "tuff-train-map/0.1" } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      writeFileSync(filePath, Buffer.from(await res.arrayBuffer()));
    }
    const text = execFileSync("pdftotext", ["-layout", filePath, "-"], {
      maxBuffer: 256 * 1024 * 1024,
      encoding: "utf8",
    });
    const parsed = parseOperatorText(text, opName);
    console.log(`  ${opName.padEnd(18)} ${String(parsed.length).padStart(5)} trains`);
    for (const t of parsed) {
      const stopRows = t.stops.map(s => [internSig(s.sig), s.arr, s.dep]);
      const legIds = [];
      for (let i = 0; i < stopRows.length - 1; i++) {
        legIds.push(internLeg([stopRows[i][0], ...t.vias[i].map(internSig), stopRows[i + 1][0]]));
      }
      trains.push({
        id: t.id,
        op: internOp(t.opName),
        ...(t.loco ? { loco: internLoco(t.loco) } : {}),
        ...(t.len ? { len: t.len } : {}),
        ...(t.wt ? { wt: t.wt } : {}),
        ...(t.sth ? { sth: t.sth } : {}),
        cal: internCal(t.days),
        // stops: [sigIdx, arrSec, depSec]
        stops: stopRows,
        // legs: index into `legs` table for each segment stops[i] -> stops[i+1]
        legs: legIds,
      });
    }
  }

  const data = { start: START_DATE, ops, locos, sigs, legs, calendars, trains };
  const outUrl = new URL("../server/data/freight.json", import.meta.url);
  mkdirSync(new URL("../server/data/", import.meta.url), { recursive: true });
  const json = JSON.stringify(data);
  writeFileSync(outUrl, json);
  console.log(
    `\nWrote server/data/freight.json: ${trains.length} trains, ${ops.length} operators, ${sigs.length} sigs, ${legs.length} unique legs, ${calendars.length} calendars, ${(json.length / 1024 / 1024).toFixed(2)} MB`,
  );
} finally {
  if (cleanup) rmSync(workDir, { recursive: true, force: true });
}
