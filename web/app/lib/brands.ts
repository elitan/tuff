/**
 * Train companies/brands: a colour for the map, a short monogram fallback, and an SVG logo
 * in `web/public/logos/<key>.svg`.
 *
 * `color` is picked so operators can be told apart on the monochrome map (light and dark).
 * `logoBg` is the badge surface behind the operator's SVG mark so each logo has crisp contrast.
 */

export type Brand = {
  key: string;
  name: string;     // shown in filters and legends
  short: string;    // fallback monogram when no logo is configured
  color: string;    // map train colour
  logo?: boolean;
  logoBg?: string;  // badge background behind the logo (defaults to `color`)
};

const BRANDS: (Brand & { match: RegExp })[] = [
  { key: "sj",           name: "SJ",               short: "SJ",  color: "#3f4a56", logo: true, logoBg: "#009543", match: /^SJ\b/i },
  { key: "sl",           name: "SL Pendeltåg",     short: "SL",  color: "#e5489a", logo: true, logoBg: "#0077c8", match: /^SL\b|pendeltåg$/i },
  { key: "pagatag",      name: "Pågatågen",        short: "PÅ",  color: "#8b3fb0", logo: true, logoBg: "#8b3fb0", match: /pågatåg|skånetrafiken/i },
  { key: "vasttagen",    name: "Västtågen",        short: "VT",  color: "#1e6fd9", logo: true, logoBg: "#009ee0", match: /västtåg|v[aä]sttrafik/i },
  { key: "malartag",     name: "Mälartåg",         short: "MT",  color: "#d93a3a", logo: true, logoBg: "#00204c", match: /mälartåg|mälardalstrafik/i },
  { key: "krosatag",     name: "Krösatågen",       short: "KT",  color: "#ef8a17", logo: true, logoBg: "#cc0f2f", match: /krösatåg/i },
  { key: "oresundstag",  name: "Öresundståg",      short: "ÖT",  color: "#0e8c8c", logo: true, logoBg: "#ffffff", match: /[öø]resundståg/i },
  { key: "norrtag",      name: "Norrtåg",          short: "NT",  color: "#3e9b4f", logo: true, logoBg: "#005196", match: /norrtåg/i },
  { key: "tib",          name: "Tåg i Bergslagen", short: "TiB", color: "#c99a06", logo: true, logoBg: "#1b4d3e", match: /^tib$|tåg i bergslagen/i },
  { key: "ostgota",      name: "Östgötapendeln",   short: "ÖG",  color: "#6d5bd0", logo: true, logoBg: "#ffffff", match: /östgöta/i },
  { key: "upptaget",     name: "Upptåget",         short: "UL",  color: "#0098d8", logo: true, logoBg: "#ffde00", match: /upptåg|^UL\b/i },
  { key: "arlanda",      name: "Arlanda Express",  short: "AE",  color: "#e6b800", logo: true, logoBg: "#ffdf33", match: /arlanda express/i },
  { key: "xtaget",       name: "X-Tåget",          short: "X",   color: "#8c6d46", logo: true, logoBg: "#ffffff", match: /x-tåg|x-trafik/i },
  { key: "vr",           name: "VR",               short: "VR",  color: "#5ba829", logo: true, logoBg: "#00b451", match: /^VR\b/i },
  { key: "vy",           name: "Vy",               short: "Vy",  color: "#0b7a55", logo: true, logoBg: "#0a9578", match: /^vy\b/i },
  { key: "snalltaget",   name: "Snälltåget",       short: "SN",  color: "#b5179e", logo: true, logoBg: "#e84c3d", match: /snälltåg/i },
  { key: "tagab",        name: "Tågab",            short: "TÅ",  color: "#7c8a99", logo: true, logoBg: "#23272e", match: /tågab/i },
  { key: "varmland",     name: "Värmlandstrafik",  short: "VT",  color: "#e68a00", logo: true, logoBg: "#e68a00", match: /värmlandstrafik|tåg i värmland/i },
  { key: "inlandsbanan", name: "Inlandsbanan",     short: "IB",  color: "#d94e1f", logo: true, logoBg: "#ffffff", match: /inlandsbanan|inlandståget/i },
  { key: "museum",       name: "Museitåg",         short: "M",   color: "#a68a64", logo: true, logoBg: "#ffffff", match: /museitåg|järnvägsmuseet/i },
  // Freight operators (Tågplan T27)
  { key: "greencargo",   name: "Green Cargo",      short: "GC",  color: "#2d8a34", logo: true, logoBg: "#ffffff", match: /green cargo/i },
  { key: "hectorrail",   name: "Hector Rail",      short: "HR",  color: "#d49000", logo: true, logoBg: "#1f2329", match: /hector rail/i },
  { key: "dbcargo",      name: "DB Cargo",         short: "DB",  color: "#e01a1a", logo: true, logoBg: "#f01414", match: /^DB\b|db cargo/i },
  { key: "lkab",         name: "LKAB Malmtrafik",  short: "LK",  color: "#0072b2", logo: true, logoBg: "#0d0d0d", match: /lkab/i },
  { key: "grenlandrail", name: "Grenland Rail",    short: "GR",  color: "#c22d2e", logo: true, logoBg: "#ffffff", match: /grenland rail/i },
  { key: "txlogistik",   name: "TX Logistik",      short: "TX",  color: "#c8102e", match: /tx logistik/i },
  { key: "railcare",     name: "RailCare",         short: "RC",  color: "#4a6fa5", match: /railcare/i },
  { key: "protrain",     name: "Pro Train",        short: "PT",  color: "#3d7a7a", match: /pro ?train/i },
  { key: "vaterail",     name: "VÄTE Rail",        short: "VR",  color: "#e06d06", match: /väte rail/i },
  { key: "realrail",     name: "Real Rail",        short: "RR",  color: "#5c6b73", match: /real rail/i },
  { key: "tagfrakt",     name: "Tågfrakt",         short: "TF",  color: "#7a5c43", match: /tågfrakt/i },
  { key: "shncargo",     name: "SHN Cargo",        short: "SH",  color: "#6b5b95", match: /shn cargo/i },
  { key: "hitachi",      name: "Hitachi Energy",   short: "HE",  color: "#b8292f", match: /hitachi/i },
];

const cache = new Map<string, Brand>();

/** Brand for a train, from its product name (e.g. "SJ Snabbtåg") and/or operator name. */
export function brandOf(product?: string, owner?: string): Brand {
  const id = `${product ?? ""}|${owner ?? ""}`;
  let b = cache.get(id);
  if (!b) {
    const hit = BRANDS.find(x => x.match.test(product ?? "")) ?? BRANDS.find(x => x.match.test(owner ?? ""));
    b = hit
      ? { key: hit.key, name: hit.name, short: hit.short, color: hit.color, logo: hit.logo, logoBg: hit.logoBg }
      : fallback(product || owner || "Tåg");
    cache.set(id, b);
  }
  return b;
}

/** Public path to the operator's SVG logo, if configured. */
export function logoUrl(b: Brand): string | null {
  return b.logo ? `/logos/${b.key}.svg` : null;
}

/** Badge background colour for a brand. */
export function badgeBg(b: Brand): string {
  return b.logo ? (b.logoBg ?? b.color) : b.color;
}

function fallback(name: string): Brand {
  const short = name.replace(/[^A-Za-zÅÄÖåäö ]/g, "").split(/\s+/).filter(Boolean)
    .map(w => w[0]).join("").slice(0, 2).toUpperCase() || "T";
  return { key: `other:${name}`, name, short, color: "#64748b" };
}

/** Readable text colour (white or near-black) on top of a brand colour. */
export function textOn(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.42 ? "#14110a" : "#ffffff";
}
