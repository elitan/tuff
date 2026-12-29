// The whole app: the map with every train on it, and the panels around it. What's selected (a
// train, a station) and how the list is filtered and sorted live in the URL, so every view is a
// link: /tag/538, /station/Cst, ?visa=gods&sort=sena.
import { useEffect, useMemo, useRef, useState } from "react";
import { LngLatBounds, Map as GlMap, Marker, Popup, setWorkerUrl, type GeoJSONSource, type PaddingOptions } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import type { Feature, FeatureCollection } from "geojson";
import {
  api, navigate, useSearchParams,
  type Disruption, type Fix, type MapStation, type RouteStop, type TrainInfo, type TrainRoute,
} from "northstack";
import { badgeBg, brandOf, logoUrl, textOn, type Brand } from "../lib/brands";
import { expected, hhmm, km, late, LATE_MIN, lateClass, stopTime, VERY_LATE_MIN } from "../lib/format";
import { ATTRIBUTION, mapStyle } from "../lib/mapStyle";
import { metres, Track, type LatLon } from "../lib/motion";
import type { Row, Sort, Traffic } from "../lib/rows";
import { isDark, nextTheme, onTheme, setTheme, useTheme, type Theme } from "../lib/theme";
import { trainEl, type TrainEl } from "../lib/trainIcon";
import BrandBadge from "./BrandBadge";
import Chips from "./Chips";
import DisruptionCard from "./DisruptionCard";
import Sheet, { isPhone, sheetHeights, useViewport, type Snap } from "./Sheet";
import StationBoard from "./StationBoard";
import TrainCard from "./TrainCard";

setWorkerUrl(workerUrl);   // MapLibre's tile worker is a file of its own; Vite gives us its URL

const MAX_AGE_MS = 10 * 60_000;   // drop silent passenger trains after this long
const FREIGHT_MAX_AGE_MS = 60_000;// drop scheduled freight trains shortly after their run ends
const STALE_MS = 2 * 60_000;      // fade trains silent for this long
const TURN_MS = 350;              // how quickly a train turns to a new heading
const FOLLOW_ZOOM = 10;           // zoom in to at least this when a train is selected
const STATION_ZOOM = 11;          // ...and when a station is
const DRIVER_ZOOM = 13.6;         // the driver's view: close, tilted, heading up
const DRIVER_PITCH = 62;
const LABEL_ZOOM = 10;            // show train numbers from this zoom
const FAR_ZOOM = 8;               // below this: smaller trains, fewer position updates
const LIST_LIMIT = 200;           // rows rendered in the train list (search narrows it)
const POLL_MS = 2_000;            // how often to ask the server for new positions
const INFO_REFRESH_MS = 2 * 60_000; // refresh which trains run, and how late (the server reloads them every 5 min)
const ROUTE_REFRESH_MS = 60_000;  // refresh the selected train's timetable (delays)
const DISRUPTIONS_REFRESH_MS = 2 * 60_000;
const SWEDEN: [[number, number], [number, number]] = [[10.6, 55.2], [24.3, 69.1]];
const PANEL_W = 340, CARD_W = 384; // the side panel and the detail card on wide screens (styles.css)

type TrainState = TrainEl & {
  track: Track;           // buffered GPS fixes along the rails, played back smoothly
  angle: number;          // drawn heading (degrees, cumulative so turns take the short way)
  target: number | null;  // heading we're turning towards (null = unknown → show a dot)
  p: Fix;
  at: LatLon;             // where it's drawn now
  // what was last written to the DOM, to skip unchanged trains
  x: number; y: number; r: number; known: boolean | null; shown: boolean | null;
  on: boolean;            // inside the view
  off: boolean;           // filtered away
  brandKey: string; tail: number;
  delay: number | null | undefined;   // minutes late (null: unknown, undefined: not drawn yet)
};

type Filter = { traffic: Traffic; brand: string | null; lateOnly: boolean };
type Features = FeatureCollection;
const fc = (features: Feature[]): Features => ({ type: "FeatureCollection", features });
const lngLat = (p: LatLon): [number, number] => [p[1], p[0]];
const lineOf = (pts: LatLon[], properties: Record<string, string>): Feature =>
  ({ type: "Feature", properties, geometry: { type: "LineString", coordinates: pts.map(lngLat) } });
const pointOf = (lat: number, lon: number, properties: Record<string, string>): Feature =>
  ({ type: "Feature", properties, geometry: { type: "Point", coordinates: [lon, lat] } });

/** Go to a path, keeping list filters and sorting in the URL (dropping per-selection params). */
const go = (path: string) => {
  const p = new URLSearchParams(location.search);
  p.delete("tab");
  p.delete("vy");
  const s = p.toString();
  navigate(path + (s ? `?${s}` : ""));
};
const setParams = (changes: Record<string, string | null>) => {
  const p = new URLSearchParams(location.search);
  for (const [k, v] of Object.entries(changes)) if (v) p.set(k, v); else p.delete(k);
  const s = p.toString();
  navigate(location.pathname + (s ? `?${s}` : ""), { replace: true });
};

/** Copy text to the clipboard, falling back to a hidden textarea on non-HTTPS origins. */
async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

const THEME: Record<Theme, { name: string; toast: string }> = {
  system: { name: "följer systemet", toast: "Temat följer systemet" },
  light: { name: "ljust", toast: "Ljust tema" },
  dark: { name: "mörkt", toast: "Mörkt tema" },
};

const NOOP_CTL = {
  select: (_n: string | null) => {}, recenter: () => {}, station: (_sig: string | null) => {},
  disruption: (_id: string | null) => {}, focusDisruption: () => {},
  applyFilter: () => {}, zoom: (_d: number) => {}, fitAll: () => {}, fitRoute: () => {},
  driver: (_on: boolean) => {}, north: () => {}, locate: (_at: LatLon) => {},
  insets: () => {}, showDisruptions: () => {},
};

export default function TrainMap({ train, station, disruption }: { train?: string; station?: string; disruption?: string }) {
  const mapEl = useRef<HTMLDivElement>(null);
  const searchEl = useRef<HTMLInputElement>(null);
  const followedRef = useRef<string | null>(null);   // the selected train
  const centerRef = useRef(false);                   // keep the selected train in the middle
  const driverRef = useRef(false);                   // ...seen from the driver's seat
  const wantDriverRef = useRef(false);               // ?vy=forare requested in the URL
  const filterRef = useRef<Filter>({ traffic: "all", brand: null, lateOnly: false });
  const insetsRef = useRef<PaddingOptions>({ top: 0, bottom: 0, left: 0, right: 0 });
  const ctl = useRef(NOOP_CTL);                      // map actions, for the React UI below
  const act = useRef({ train: (_n: string) => {}, station: (_sig: string) => {}, disruption: (_id: string) => {} });   // ...and the other way

  const [live, setLive] = useState(false);
  const [broken, setBroken] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [stations, setStations] = useState<MapStation[]>([]);
  const [info, setInfo] = useState<Record<string, TrainInfo>>({});
  const [route, setRoute] = useState<TrainRoute | null>(null);
  const [routeFailed, setRouteFailed] = useState(false);
  const [left, setLeft] = useState<{ m: number; total: number } | null>(null);
  const [centered, setCentered] = useState(false);
  const [driver, setDriver] = useState(false);
  const [tilted, setTilted] = useState(false);
  const [centre, setCentre] = useState<LatLon>([62.5, 16]);
  const [me, setMe] = useState<LatLon | null>(null);
  const [disruptionList, setDisruptionList] = useState<Disruption[]>([]);
  const [disruptionsLoaded, setDisruptionsLoaded] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [listSnap, setListSnap] = useState<Snap>("peek");
  const [cardSnap, setCardSnap] = useState<Snap>("half");
  const [toast, setToast] = useState<string | null>(null);
  const theme = useTheme();

  // filters, sorting and view modes, from the URL
  const sp = useSearchParams();
  const traffic: Traffic = sp.get("visa") === "gods" ? "freight" : sp.get("visa") === "person" ? "passenger" : "all";
  const brandKey = sp.get("bolag");
  const sort: Sort = sp.get("sort") === "snabbast" ? "fast" : sp.get("sort") === "sena" ? "late" : "near";
  const lateOnly = sp.get("sena") === "1";
  const stationTab: "departures" | "arrivals" = sp.get("tab") === "ankomster" ? "arrivals" : "departures";
  const urlDriver = !!train && sp.get("vy") === "forare";

  useEffect(() => {
    // a fresh map starts with nothing selected (React mounts twice in development)
    followedRef.current = null;
    centerRef.current = false;
    driverRef.current = false;
    let dark = isDark();
    let map: GlMap;
    try {
      map = new GlMap({
        container: mapEl.current!, style: mapStyle(dark),
        bounds: SWEDEN, minZoom: 3, maxZoom: 17.5, maxPitch: 70,
        maxBounds: [[-14, 47], [50, 74]], attributionControl: false,
      });
    } catch (e) {
      console.error("map:", e);   // no WebGL
      setBroken(true);
      return;
    }
    map.on("error", e => console.warn("map:", e.error?.message ?? e));
    map.setPadding(insetsRef.current);
    map.fitBounds(SWEDEN, { padding: 24, animate: false });

    // ----- Tuff's own layers: their data survives a style switch (light ↔ dark) -----
    const data: Record<string, Features> = {};
    const source = (id: string) => { try { return map.getSource<GeoJSONSource>(id); } catch { return undefined; } };
    const put = (id: string, d: Features) => { data[id] = d; source(id)?.setData(d); };
    const dimStations = () => {
      const o = followedRef.current ? 0.35 : 1;
      try {
        map.setPaintProperty("stations", "circle-opacity", o);
        map.setPaintProperty("stations", "circle-stroke-opacity", o);
        map.setPaintProperty("station-name", "text-opacity", o);
      } catch { /* the style isn't loaded yet: style.load does it */ }
    };
    map.on("style.load", () => {
      for (const id in data) source(id)?.setData(data[id]);
      dimStations();
    });
    const offTheme = onTheme(() => {
      if (isDark() === dark) return;   // system → the same look chosen by hand: nothing to redraw
      dark = isDark();
      map.setStyle(mapStyle(dark));
      map.once("styledata", dimStations);
    });

    // ----- trains: DOM markers in one layer over the map, positioned by us every frame -----
    const layer = document.createElement("div");
    layer.className = "trains";
    map.getCanvasContainer().appendChild(layer);
    const trains = new Map<string, TrainState>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (import.meta.env.DEV) (window as any).tuff = { trains, map };
    let info: Record<string, TrainInfo> = {};
    let lastEvent = 0, raf = 0, stopped = false, polled = false;
    let W = map.getContainer().clientWidth, H = map.getContainer().clientHeight;
    map.on("resize", () => { W = map.getContainer().clientWidth; H = map.getContainer().clientHeight; });

    // a click on a train selects it; a drag that happens to start on one pans the map
    let downAt: [number, number] = [0, 0];
    layer.addEventListener("pointerdown", e => { downAt = [e.clientX, e.clientY]; });
    layer.addEventListener("click", e => {
      const tw = (e.target as Element).closest<HTMLElement>(".tw");
      if (!tw) return;
      e.stopPropagation();
      if (Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) < 6) act.current.train(tw.dataset.n!);
    });

    const loadInfo = () =>
      api.trains.list.call(null)
        .then(list => {
          if (stopped) return;
          info = Object.fromEntries(list.map(t => [t.number, t]));
          setInfo(info);
          applyFilter();
        })
        .catch(e => console.warn("trains:", e));

    // ----- drawing -----
    const show = (t: TrainState) => {
      const shown = t.on && !t.off;
      if (t.shown !== shown) { t.shown = shown; t.el.style.display = shown ? "" : "none"; }
    };
    // Ease the drawn heading towards the target heading (per frame, no CSS transition,
    // so rotation and movement stay in lockstep).
    const turn = (t: TrainState, dt: number) => {
      const known = t.target != null;
      if (t.known !== known) {
        t.known = known;
        t.dir.style.display = known ? "" : "none";
        t.nodir.style.display = known ? "none" : "";
        t.tm.classList.toggle("heading", known);
      }
      if (t.target == null) return;
      const delta = ((t.target - t.angle) % 360 + 540) % 360 - 180;
      if (Math.abs(delta) > 0.05) t.angle += delta * Math.min(1, dt / TURN_MS);
    };
    // The part of the world on screen (with a margin), and the map's rotation: read once per pass.
    let view = { s: -90, n: 90, w: -180, e: 180 }, bearing = 0;
    const look = () => {
      const b = map.getBounds();
      const py = (b.getNorth() - b.getSouth()) * 0.12, px = (b.getEast() - b.getWest()) * 0.12;
      view = { s: b.getSouth() - py, n: b.getNorth() + py, w: b.getWest() - px, e: b.getEast() + px };
      bearing = map.getBearing();
    };
    const place = (t: TrainState) => {
      const [lat, lon] = t.at;
      let on = lat > view.s && lat < view.n && lon > view.w && lon < view.e;
      if (on) {
        const pt = map.project([lon, lat]);
        on = pt.x > -60 && pt.x < W + 60 && pt.y > -60 && pt.y < H + 60;
        if (on) {
          const x = Math.round(pt.x * 10) / 10 - 22, y = Math.round(pt.y * 10) / 10 - 22;
          if (x !== t.x || y !== t.y) { t.x = x; t.y = y; t.el.style.transform = `translate3d(${x}px,${y}px,0)`; }
          const r = Math.round((t.angle - bearing) * 10) / 10;
          if (r !== t.r) { t.r = r; t.rot.style.transform = `rotate(${r}deg)`; }
        }
      }
      if (on !== t.on) { t.on = on; show(t); }
    };
    const placeAll = () => { look(); for (const t of trains.values()) place(t); };
    // The map moved (a drag, a zoom, or us following a train): every train moves on screen.
    map.on("move", placeAll);
    const zoomUI = () => {
      const z = map.getZoom();
      layer.classList.toggle("labels", z >= LABEL_ZOOM);
      layer.classList.toggle("far", z < FAR_ZOOM);
    };
    map.on("zoom", zoomUI);
    zoomUI();

    // ----- the part of the map the panels leave free -----
    // The map's padding is what the panels cover, so "the middle" is the middle of what shows.
    // Every camera move carries it; when only the panels change, the map eases over.
    const pad = (): PaddingOptions => {
      const p = insetsRef.current;
      // from the driver's seat the train sits low on the screen, with the track ahead above it
      return driverRef.current ? { ...p, top: (p.top ?? 0) + Math.round(H * 0.3) } : p;
    };
    const padded = () => {
      const now = map.getPadding(), want = pad();
      return (["top", "bottom", "left", "right"] as const).every(k => Math.abs((now[k] ?? 0) - (want[k] ?? 0)) < 1);
    };
    const syncPadding = () => {
      if (padded()) return;
      // a move under way carries the padding itself, or gets it when it's done
      if (map.isMoving()) map.once("moveend", syncPadding);
      else map.easeTo({ padding: pad(), duration: 300 });
    };
    /** Show all of `b`, north up, in the free part of the map. */
    const fit = (b: LngLatBounds | typeof SWEDEN, o: { padding: number; maxZoom?: number }) => {
      if (!padded()) map.setPadding(pad());   // fitBounds adds its padding to the map's
      map.fitBounds(b, { ...o, bearing: 0, pitch: 0, duration: 1000 });
    };

    // ----- operator, delay and filter -----
    const brandFor = (n: string, freight?: boolean) =>
      brandOf(info[n]?.product ?? (freight ? "Godståg" : undefined), info[n]?.owner);
    // colour each train by company, attach its logo and its delay, and hide excluded ones
    const styleTrain = (n: string, t: TrainState) => {
      const b = brandFor(n, t.p.freight);
      if (t.brandKey !== b.key) {
        t.brandKey = b.key;
        t.tm.dataset.brand = b.key;
        t.tm.style.setProperty("--brand", b.color);
        const src = logoUrl(b), bg = badgeBg(b);
        t.logoEl.className = `tlogo${src ? " has-logo" : ""}${textOn(bg) === "#14110a" ? " light-bg" : ""}`;
        t.logoEl.style.background = bg;
        t.logoEl.style.color = textOn(bg);
        t.logoEl.textContent = "";
        if (src) {
          const img = document.createElement("img");
          img.src = src; img.alt = ""; img.decoding = "async";
          t.logoEl.appendChild(img);
        } else t.logoEl.textContent = b.short;
      }
      const delay = t.p.freight ? null : info[n]?.delayMin ?? null;
      if (delay !== t.delay) {
        t.delay = delay;
        t.tm.classList.toggle("late", delay != null && delay >= LATE_MIN);
        t.tm.classList.toggle("very", delay != null && delay >= VERY_LATE_MIN);
        t.delayEl.textContent = delay != null && delay >= LATE_MIN ? `+${delay}` : "";
      }
      const f = filterRef.current, sel = followedRef.current;
      t.off = n !== sel && !(
        (f.traffic === "all" || (f.traffic === "freight") === t.p.freight)
        && (!f.brand || b.key === f.brand)
        && (!f.lateOnly || (delay ?? 0) >= LATE_MIN));
      show(t);
      // with a train selected, the others step back so its route reads
      t.el.classList.toggle("dim", sel != null && n !== sel);
    };
    const applyFilter = () => { for (const [n, t] of trains) styleTrain(n, t); };

    // ----- stations -----
    let stationList: MapStation[] = [], stationSig: string | null = null;
    const openStation = (sig: string | null) => {
      stationSig = sig;
      const s = sig ? stationList.find(x => x.sig === sig) : undefined;
      put("picked", fc(s ? [pointOf(s.lat, s.lon, {})] : []));
      if (s) {
        map.flyTo({
          center: [s.lon, s.lat], zoom: Math.max(map.getZoom(), STATION_ZOOM),
          pitch: 0, bearing: 0, padding: pad(), duration: 1000,
        });
      }
    };
    api.trains.stations.call(null).then(list => {
      if (stopped) return;
      stationList = list;
      setStations(list);
      put("stations", fc(list.map(s => pointOf(s.lat, s.lon, { sig: s.sig, name: s.name }))));
      if (stationSig) openStation(stationSig);
    }).catch(e => console.warn("stations:", e));

    // ----- disruptions -----
    let disruptionItems: Disruption[] = [], disruptionId: string | null = null, disruptionFocused = false;
    const focusDisruptionItem = (d: Disruption) => {
      wantFly = false;
      setCenter(false);
      leaveDriver();
      const b = new LngLatBounds();
      for (const line of d.lines) for (const pt of line) b.extend(lngLat(pt as LatLon));
      if (!b.isEmpty()) {
        b.extend([d.lon, d.lat]);
        fit(b, { padding: 64, maxZoom: STATION_ZOOM });
      } else {
        map.flyTo({
          center: [d.lon, d.lat], zoom: Math.max(map.getZoom(), STATION_ZOOM),
          pitch: 0, bearing: 0, padding: pad(), duration: 1000,
        });
      }
    };
    const openDisruption = (id: string | null) => {
      disruptionId = id;
      disruptionFocused = false;
      const d = id ? disruptionItems.find(x => x.id === id) : undefined;
      if (d) { disruptionFocused = true; focusDisruptionItem(d); }
    };
    const loadDisruptions = () =>
      api.trains.disruptions.call(null).then(list => {
        if (stopped) return;
        disruptionItems = list;
        setDisruptionList(list);
        setDisruptionsLoaded(true);
        put("disruptions", fc(list.flatMap(d => [
          ...d.lines.map(l => lineOf(l as LatLon[], { id: d.id })),
          pointOf(d.lat, d.lon, { id: d.id, reason: d.reason }),
        ])));
        if (disruptionId && !disruptionFocused) {
          const d = list.find(x => x.id === disruptionId);
          if (d) { disruptionFocused = true; focusDisruptionItem(d); }
        }
      }).catch(e => {
        console.warn("disruptions:", e);
        if (!stopped) setDisruptionsLoaded(true);
      });
    loadDisruptions();
    const disruptionTimer = setInterval(loadDisruptions, DISRUPTIONS_REFRESH_MS);
    const showDisruptions = () => {
      if (!disruptionItems.length) return;
      if (disruptionItems.length === 1) {
        act.current.disruption(disruptionItems[0].id);
        return;
      }
      const b = new LngLatBounds();
      for (const d of disruptionItems) b.extend([d.lon, d.lat]);
      wantFly = false;
      setCenter(false);
      leaveDriver();
      fit(b, { padding: 60, maxZoom: 9 });
    };

    // ----- clicks and hover on the map's own layers -----
    const CLICKABLE = ["disruption-point", "stations", "disruption-line"];
    map.on("click", e => {
      if ((e.originalEvent.target as Element | null)?.closest?.(".tw")) return;
      const { x, y } = e.point;
      let hits: ReturnType<GlMap["queryRenderedFeatures"]> = [];
      try { hits = map.queryRenderedFeatures([[x - 7, y - 7], [x + 7, y + 7]], { layers: CLICKABLE }); } catch { return; }
      const hit = CLICKABLE.map(id => hits.find(f => f.layer.id === id)).find(Boolean);
      if (!hit) return;
      if (hit.layer.id === "stations") act.current.station(String(hit.properties.sig));
      else act.current.disruption(String(hit.properties.id));
    });
    const tip = new Popup({ className: "stip", closeButton: false, closeOnClick: false, offset: 10 });
    map.on("mousemove", "stations", e => {
      const f = e.features?.[0];
      if (!f || f.geometry.type !== "Point") return;
      map.getCanvas().style.cursor = "pointer";
      tip.setLngLat(f.geometry.coordinates as [number, number]).setText(String(f.properties.name)).addTo(map);
    });
    map.on("mouseleave", "stations", () => { map.getCanvas().style.cursor = ""; tip.remove(); });
    map.on("mouseenter", ["disruption-point", "disruption-line"], () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", ["disruption-point", "disruption-line"], () => { map.getCanvas().style.cursor = ""; });

    // ----- the selected train's route: the railway it runs on, with its stops -----
    let routeFor: string | null = null, routeTimer = 0, wantFly = false;
    let routeStops: RouteStop[] = [];
    // The whole run is drawn: what's run already dashed, what's left solid. The part still to
    // run is split at the train every second.
    let doneLegs: LatLon[][] = [], remaining: LatLon[] = [], cum: number[] = [];
    let totalM = 0, leftM = -1;
    let labels: { el: HTMLElement; prio: number; marker: Marker }[] = [];
    const pathLength = (pts: LatLon[]) => pts.reduce((s, p, i) => (i ? s + metres(pts[i - 1], p) : 0), 0);
    const splitRoute = () => {
      if (!routeFor) return;
      const t = trains.get(routeFor);
      let behind: LatLon[] = [], ahead = remaining, left = cum[cum.length - 1] ?? 0;
      if (t && remaining.length >= 2) {
        const [plat, plon] = t.at, k = Math.cos((plat * Math.PI) / 180);
        let best = Infinity, at = 1, cut: LatLon = remaining[0];
        for (let i = 1; i < remaining.length; i++) {
          const [ay, ax] = remaining[i - 1], [by, bx] = remaining[i];
          const vx = (bx - ax) * k, vy = by - ay, px = (plon - ax) * k, py = plat - ay;
          const l2 = vx * vx + vy * vy, f = l2 > 0 ? Math.max(0, Math.min(1, (px * vx + py * vy) / l2)) : 0;
          const d = (px - f * vx) ** 2 + (py - f * vy) ** 2;
          if (d < best) { best = d; at = i; cut = [ay + f * (by - ay), ax + f * (bx - ax)]; }
        }
        behind = [...remaining.slice(0, at), cut];
        ahead = [cut, ...remaining.slice(at)];
        left = Math.max(0, cum[cum.length - 1] - cum[at - 1] - metres(remaining[at - 1], cut));
      }
      put("route", fc([
        ...doneLegs.map(l => lineOf(l, { part: "done" })),
        ...(behind.length > 1 ? [lineOf(behind, { part: "behind" })] : []),
        ...(ahead.length > 1 ? [lineOf(ahead, { part: "ahead" })] : []),
      ]));
      const now = t ? Math.round(left / 100) * 100 : -1;
      if (now !== leftM) { leftM = now; setLeft(t ? { m: now, total: totalM } : null); }
    };
    // Every stop is named at every zoom, as long as names don't overlap: the first and last
    // stop and the next one always win, then the stops still ahead, then the ones passed.
    // A name that would cover the train's own card (the train is at that stop) goes below the stop.
    const declutter = () => {
      const over = (r: DOMRect, t: DOMRect) => r.left < t.right + 4 && r.right + 4 > t.left && r.top < t.bottom && r.bottom > t.top;
      const card = trains.get(followedRef.current ?? "")?.tm.querySelector(".tlabel")?.getBoundingClientRect();
      const taken: DOMRect[] = [];
      for (const l of labels) { l.el.style.visibility = ""; l.el.classList.remove("below"); }
      for (const l of [...labels].sort((a, b) => a.prio - b.prio)) {
        const span = l.el.firstElementChild as HTMLElement | null;
        let r = span?.getBoundingClientRect();
        if (!span || !r) continue;
        if (card && card.width && over(r, card)) { l.el.classList.add("below"); r = span.getBoundingClientRect(); }
        const hit = l.prio > 1000 && taken.some(t => over(r, t));
        if (hit) l.el.style.visibility = "hidden"; else taken.push(r);
      }
    };
    const declutterSoon = () => requestAnimationFrame(declutter);
    map.on("zoomend", declutterSoon);
    const clearLabels = () => { for (const l of labels) l.marker.remove(); labels = []; };
    const drawRoute = (r: TrainRoute) => {
      clearLabels();
      routeStops = r.stops;
      const last = r.stops.length - 1;
      const named = (i: number) => r.stops[i].advertised || i === 0 || i === last;
      const next = r.stops.findIndex((s, i) => !s.passed && !s.canceled && named(i));
      doneLegs = [];
      remaining = [];
      r.legs.forEach((leg, i) => {
        // a leg is done once the train has passed its far end
        if (r.stops[i + 1]?.passed) doneLegs.push(leg as LatLon[]);
        else remaining.push(...(remaining.length ? leg.slice(1) : leg) as LatLon[]);
      });
      cum = [0];
      for (let i = 1; i < remaining.length; i++) cum.push(cum[i - 1] + metres(remaining[i - 1], remaining[i]));
      totalM = doneLegs.reduce((s, l) => s + pathLength(l), 0) + (cum[cum.length - 1] ?? 0);
      leftM = -1;
      splitRoute();
      const stops: Feature[] = [];
      r.stops.forEach((s, i) => {
        if (!named(i)) return;
        const end = i === 0 || i === last, isNext = i === next;
        stops.push(pointOf(s.lat, s.lon, { kind: isNext ? "next" : end ? "end" : s.passed ? "passed" : "stop" }));
        const el = document.createElement("div");
        el.className = "rlabel";
        const span = document.createElement("span");
        span.className = `${s.passed ? "passed" : ""}${isNext ? " next" : ""}${end ? " end" : ""}`;
        const part = (tag: string, text: string) => { const n = document.createElement(tag); n.textContent = text; span.appendChild(n); };
        const t = stopTime(s), min = late(t);
        part("b", s.name);
        if (t) part("em", hhmm(expected(t)));
        if (s.canceled) part("i", "inställt"); else if (min > 0) part("i", `+${min}`);
        el.appendChild(span);
        const marker = new Marker({ element: el, anchor: "top-left", subpixelPositioning: true })
          .setLngLat([s.lon, s.lat]).addTo(map);
        const prio = end || isNext ? 0 : s.passed ? 3 : 2;
        labels.push({ el, marker, prio: prio * 1000 + (s.passed ? last - i : i) });
      });
      put("stops", fc(stops));
      declutterSoon();
    };
    const fitRoute = () => {
      if (!routeStops.length) return;
      const b = new LngLatBounds();
      for (const s of routeStops) b.extend([s.lon, s.lat]);
      wantFly = false;
      setCenter(false);
      leaveDriver();
      fit(b, { padding: 56, maxZoom: 12 });
    };
    const loadRoute = (n: string) => {
      api.trains.route.call({ number: n }).then(r => {
        if (stopped || routeFor !== n) return;   // another train was selected meanwhile
        drawRoute(r);
        setRoute(r);
        setRouteFailed(false);
        // a train that isn't out on the tracks: show its whole run instead
        if (wantFly && polled && !trains.has(n)) fitRoute();
      }).catch(e => {
        console.warn("route:", e);
        if (!stopped && routeFor === n) setRouteFailed(true);
      });
    };
    const clearRoute = () => {
      routeFor = null;
      window.clearInterval(routeTimer);
      clearLabels();
      doneLegs = []; remaining = []; cum = []; routeStops = []; leftM = -1;
      put("route", fc([]));
      put("stops", fc([]));
      setRoute(null);
      setRouteFailed(false);
      setLeft(null);
    };
    const showRoute = (n: string) => {
      clearRoute();
      routeFor = n;
      loadRoute(n);
      routeTimer = window.setInterval(() => loadRoute(n), ROUTE_REFRESH_MS);
    };
    const splitTimer = setInterval(() => { splitRoute(); if (labels.length) declutter(); }, 1000);

    // ----- the selected train -----
    // A selected train stays selected (route, card) until it's closed; moving the map only
    // stops keeping it in the middle. Selecting it again centres it again.
    const setCenter = (on: boolean) => {
      if (centerRef.current === on) return;
      centerRef.current = on;
      setCentered(on);
      // while it's kept in the middle, zooming keeps it there too
      for (const h of [map.scrollZoom, map.touchZoomRotate]) { h.disable(); h.enable(on ? { around: "center" } : undefined); }
    };
    const leaveDriver = () => {
      if (!driverRef.current) return false;
      driverRef.current = false;
      setDriver(false);
      if (new URLSearchParams(location.search).has("vy")) setParams({ vy: null });
      return true;
    };
    const setDriverView = (on: boolean) => {
      const t = trains.get(followedRef.current ?? "");
      if (on && t) {
        driverRef.current = true;
        setDriver(true);
        setCenter(true);
        map.easeTo({
          center: lngLat(t.at), zoom: Math.max(map.getZoom(), DRIVER_ZOOM), pitch: DRIVER_PITCH,
          bearing: t.target ?? map.getBearing(), padding: pad(), duration: 1400,
        });
      } else if (leaveDriver()) {
        map.easeTo({ pitch: 0, bearing: 0, padding: pad(), duration: 900 });
      }
    };
    const focus = (t: TrainState, level = false) => {
      wantFly = false;
      setCenter(true);
      map.flyTo({
        center: lngLat(t.at), zoom: Math.max(map.getZoom(), FOLLOW_ZOOM), padding: pad(), duration: 1200,
        ...(level ? { pitch: 0, bearing: 0 } : {}),
      });
    };
    const mark = (t: TrainState | undefined, on: boolean) => {
      t?.tm.classList.toggle("followed", on);
      t?.el.classList.toggle("top", on);
    };
    const select = (n: string | null) => {
      if (followedRef.current === n) return;
      mark(trains.get(followedRef.current ?? ""), false);
      followedRef.current = n;
      layer.classList.toggle("sel", n != null);
      // another train (or none): back from the driver's seat to north up
      const level = leaveDriver();
      applyFilter();
      dimStations();
      const t = n ? trains.get(n) : undefined;
      if (level && !t) map.easeTo({ pitch: 0, bearing: 0, padding: pad(), duration: 600 });
      if (!n) { setCenter(false); wantFly = false; clearRoute(); return; }
      showRoute(n);
      mark(t, true);
      if (t) {
        if (wantDriverRef.current) setDriverView(true);
        else focus(t, level);
      } else { setCenter(false); wantFly = true; }
    };
    const fitAll = () => {
      const b = new LngLatBounds();
      for (const t of trains.values()) if (!t.off) b.extend(lngLat(t.at));
      wantFly = false;
      setCenter(false);
      leaveDriver();
      fit(b.isEmpty() ? SWEDEN : b, { padding: 40 });
    };
    // where the user is: a blue dot
    let meMarker: Marker | null = null;
    const locate = (at: LatLon) => {
      if (!meMarker) {
        const el = document.createElement("div");
        el.className = "me";
        meMarker = new Marker({ element: el, subpixelPositioning: true });
      }
      meMarker.setLngLat(lngLat(at)).addTo(map);
      wantFly = false;
      setCenter(false);
      const level = leaveDriver();
      map.flyTo({
        center: lngLat(at), zoom: Math.max(map.getZoom(), FOLLOW_ZOOM), padding: pad(), duration: 1200,
        ...(level ? { pitch: 0, bearing: 0 } : {}),
      });
    };
    ctl.current = {
      select, fitAll, fitRoute, applyFilter, locate, showDisruptions,
      recenter: () => { const t = trains.get(followedRef.current ?? ""); if (t) focus(t); else fitRoute(); },
      station: openStation,
      disruption: openDisruption,
      focusDisruption: () => {
        const d = disruptionId ? disruptionItems.find(x => x.id === disruptionId) : undefined;
        if (d) focusDisruptionItem(d);
      },
      zoom: d => (d > 0 ? map.zoomIn() : map.zoomOut()),
      driver: setDriverView,
      north: () => { leaveDriver(); map.easeTo({ bearing: 0, pitch: 0, padding: pad(), duration: 600 }); },
      insets: syncPadding,
    };
    // the user takes over the map → stop centring; turning it by hand ends the driver's view
    map.on("dragstart", () => { setCenter(false); leaveDriver(); });
    map.on("rotatestart", e => { if (e.originalEvent) leaveDriver(); });
    let wasTilted = false;
    map.on("moveend", () => {
      const now = Math.abs(map.getBearing()) > 1 || map.getPitch() > 1;
      if (now !== wasTilted) { wasTilted = now; setTilted(now); }
    });

    // the number card next to each train also shows its speed, and its tail is as long as it's fast
    const speedUI = (t: TrainState) => {
      const text = t.p.speed != null ? `${t.p.speed} km/h` : "";
      if (t.speedEl.textContent !== text) t.speedEl.textContent = text;
      const tail = t.p.speed ? Math.min(46, Math.round(t.p.speed * 0.24)) : 0;
      if (tail !== t.tail) { t.tail = tail; t.tm.style.setProperty("--tail", `${tail}px`); }
    };

    // ----- positions -----
    const upsert = (p: Fix) => {
      if (Date.now() - p.ts > (p.freight ? FREIGHT_MAX_AGE_MS : MAX_AGE_MS)) return;
      const ll: LatLon = [p.lat, p.lon];
      const t = trains.get(p.n);
      if (!t) {
        const parts = trainEl(p.n, p.freight);
        const state: TrainState = {
          ...parts,
          track: new Track(ll, p.ts, p.speed, p.ahead), angle: p.bearing ?? 0, target: p.bearing, p, at: ll,
          x: NaN, y: NaN, r: NaN, known: null, shown: null, on: false, off: false,
          brandKey: "", tail: -1, delay: undefined,
        };
        state.el.style.display = "none";
        layer.appendChild(state.el);
        trains.set(p.n, state);
        turn(state, TURN_MS);
        styleTrain(p.n, state);
        speedUI(state);
        place(state);
        if (p.n === followedRef.current) {
          mark(state, true);
          if (wantDriverRef.current && !driverRef.current) setDriverView(true);
          else if (wantFly) focus(state);
        }
      } else {
        if (p.ts <= t.p.ts) return;          // replayed / out-of-order event
        t.track.add(ll, p.ts, p.path, p.speed, p.ahead);
        if (!p.path && p.bearing != null) t.target = p.bearing;
        t.p = p;
        speedUI(t);
      }
    };

    let lastFrame = performance.now(), lastFar = 0;
    const animate = (frame: number) => {
      const dt = Math.min(250, frame - lastFrame);   // cap: tab was in the background
      lastFrame = frame;
      // Zoomed out, motion is sub-pixel anyway: update the DOM ~5×/s instead of every frame.
      const far = map.getZoom() < FAR_ZOOM;
      const drawAll = !far || frame - lastFar > 200;
      if (drawAll) lastFar = frame;
      for (const t of trains.values()) {
        const { at, dir } = t.track.step(dt);
        if (dir != null) t.target = dir;
        t.at = at;
        if (drawAll) turn(t, far ? 1000 : dt);
      }
      // Keep the selected train in the middle: move the map to it, a little at a time so a
      // correction after a zoom doesn't jump. Not while the map is busy with something else.
      const ft = trains.get(followedRef.current ?? "");
      let moved = false;
      if (ft && centerRef.current && !map.isMoving()) {
        const c = map.getCenter(), k = Math.min(1, dt / 160);
        const lng = c.lng + (ft.at[1] - c.lng) * k, lat = c.lat + (ft.at[0] - c.lat) * k;
        let turnTo: number | undefined;
        if (driverRef.current && ft.target != null) {
          const b = map.getBearing(), d = ((ft.angle - b) % 360 + 540) % 360 - 180;
          if (Math.abs(d) > 0.03) turnTo = b + d * Math.min(1, dt / 700);
        }
        if (turnTo != null || Math.abs(lng - c.lng) > 2e-8 || Math.abs(lat - c.lat) > 1e-8) {
          map.jumpTo(turnTo != null ? { center: [lng, lat], bearing: turnTo } : { center: [lng, lat] });
          moved = true;   // "move" placed every train
        }
      }
      if (!moved && drawAll) placeAll();
      raf = requestAnimationFrame(animate);
    };
    raf = requestAnimationFrame(animate);

    // once a second: fade/remove silent trains and refresh the UI
    const tick = setInterval(() => {
      const now = Date.now();
      for (const [n, t] of trains) {
        if (now - t.p.ts > (t.p.freight ? FREIGHT_MAX_AGE_MS : MAX_AGE_MS)) {
          if (n === followedRef.current) {
            setCenter(false);
            if (leaveDriver()) map.easeTo({ pitch: 0, bearing: 0, padding: pad(), duration: 600 });
          }
          t.el.remove();
          trains.delete(n);
          continue;
        }
        t.tm.classList.toggle("stale", !t.p.freight && now - t.p.ts > STALE_MS);
      }
      setLive(now - lastEvent < 30_000);
      const c = map.getCenter();
      setCentre(prev => (Math.abs(prev[0] - c.lat) < 1e-3 && Math.abs(prev[1] - c.lng) < 1e-3 ? prev : [c.lat, c.lng]));
      setRows([...trains.values()].map(({ p, at }) => {
        const inf = info[p.n];
        return {
          n: p.n,
          from: inf?.from ?? "–",
          to: inf?.to ?? "–",
          product: inf?.product ?? (p.freight ? "Godståg" : "Tåg"),
          brand: brandFor(p.n, p.freight),
          speed: p.speed,
          age: Math.round((now - p.ts) / 1000),
          freight: p.freight,
          lat: at[0], lon: at[1],
          delay: p.freight ? undefined : inf?.delayMin,
          loco: inf?.loco, lengthM: inf?.lengthM, weightT: inf?.weightT, maxSpeed: inf?.maxSpeed,
        };
      }));
    }, 1000);

    // Positions: the server follows Trafikverket's live stream and stores every train's
    // latest fix; we poll for what's new since the last answer. The first answer is every
    // train seen in the last 10 minutes.
    let cursor: number | undefined, pollTimer = 0;
    const poll = async () => {
      try {
        const res = await api.trains.positions.call(cursor === undefined ? {} : { since: cursor });
        if (stopped) return;   // the map was taken down while we waited
        cursor = res.cursor;
        lastEvent = Date.now();
        res.fixes.sort((a, b) => a.ts - b.ts).forEach(upsert);
        if (!polled) {
          polled = true;
          if (wantFly && routeStops.length && !trains.has(followedRef.current ?? "")) fitRoute();
        }
      } catch (e) {
        console.warn("positions:", e);
      }
      if (!stopped) pollTimer = window.setTimeout(poll, POLL_MS);
    };
    poll();

    loadInfo();
    const infoTimer = setInterval(loadInfo, INFO_REFRESH_MS);

    return () => {
      stopped = true;
      ctl.current = NOOP_CTL;
      offTheme();
      clearTimeout(pollTimer);
      clearInterval(tick);
      clearInterval(infoTimer);
      clearInterval(routeTimer);
      clearInterval(splitTimer);
      clearInterval(disruptionTimer);
      cancelAnimationFrame(raf);
      map.remove();
    };
  }, []);

  // ----- the URL drives the map -----
  wantDriverRef.current = urlDriver;
  useEffect(() => { ctl.current.select(train ?? null); }, [train]);
  useEffect(() => { ctl.current.station(station ?? null); }, [station]);
  useEffect(() => { ctl.current.disruption(disruption ?? null); }, [disruption]);
  useEffect(() => {
    if (train && urlDriver !== driverRef.current) ctl.current.driver(urlDriver);
  }, [train, urlDriver]);
  useEffect(() => {
    filterRef.current = { traffic, brand: brandKey, lateOnly };
    ctl.current.applyFilter();
  }, [traffic, brandKey, lateOnly]);
  useEffect(() => { setCardSnap("half"); }, [train, station, disruption]);
  act.current = {
    train: n => { if (n === train) ctl.current.recenter(); else go(`/tag/${encodeURIComponent(n)}`); },
    station: sig => { if (sig !== station) go(`/station/${encodeURIComponent(sig)}`); },
    disruption: id => { if (id === disruption) ctl.current.focusDisruption(); else go(`/storning/${encodeURIComponent(id)}`); },
  };
  const pickTrain = (n: string) => { act.current.train(n); setQ(""); searchEl.current?.blur(); if (isPhone()) setListSnap("peek"); };
  const pickStation = (sig: string) => { act.current.station(sig); setQ(""); searchEl.current?.blur(); if (isPhone()) setListSnap("peek"); };
  const close = () => go("/");

  // ----- the panels tell the map how much of it they cover -----
  const detail = train ?? station ?? disruption;
  const { w, h } = useViewport();
  const phone = w <= 700;
  const sheet = Math.min(sheetHeights(detail ? 132 : 118, h)[detail ? cardSnap : listSnap], Math.round(h * 0.5));
  const insets = useMemo<PaddingOptions>(() => (phone
    ? { top: 56, left: 0, right: 0, bottom: sheet }
    // (the bottom: the "right now" cards, when there's room for them: see .pulse.float in styles.css)
    : { top: 12, left: PANEL_W + 24, right: detail ? CARD_W + 24 : 0, bottom: w > (detail ? 1640 : 1240) ? 96 : 12 }),
  [phone, sheet, w, !!detail]);   // eslint-disable-line react-hooks/exhaustive-deps
  insetsRef.current = insets;   // read by every camera move (also the ones this render's effects start)
  useEffect(() => { ctl.current.insets(); }, [insets]);

  // ----- keys: "/" searches, Esc backs out -----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as Element | null)?.tagName ?? "");
      if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        searchEl.current?.focus();
        searchEl.current?.select();
      } else if (e.key === "Escape" && !typing && detail) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [detail]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  // ----- the list -----
  const passengerCount = useMemo(() => rows.filter(r => !r.freight).length, [rows]);
  const freightCount = rows.length - passengerCount;
  const trafficRows = useMemo(
    () => (traffic === "all" ? rows : rows.filter(r => (traffic === "freight" ? r.freight : !r.freight))),
    [rows, traffic],
  );
  // companies by number of trains running, for the filter chips (doubles as the colour legend)
  const brands = useMemo(() => {
    const count = new Map<string, { brand: Brand; n: number }>();
    for (const r of trafficRows) {
      const c = count.get(r.brand.key);
      if (c) c.n++; else count.set(r.brand.key, { brand: r.brand, n: 1 });
    }
    return [...count.values()].sort((a, b) => b.n - a.n);
  }, [trafficRows]);
  const lateCount = useMemo(() => trafficRows.filter(r => (r.delay ?? 0) >= LATE_MIN).length, [trafficRows]);

  const origin = me ?? centre;
  const s = q.trim().toLowerCase();
  const listed = useMemo(() => {
    // a search looks through every train, also the ones the filters hide
    const list = (s
      ? rows.filter(r => `${r.n} ${r.from} ${r.to} ${r.product} ${r.brand.name} ${r.loco ?? ""}`.toLowerCase().includes(s))
      : trafficRows.filter(r => (!brandKey || r.brand.key === brandKey) && (!lateOnly || (r.delay ?? 0) >= LATE_MIN)))
      .map(r => ({ ...r, dist: metres(origin, [r.lat, r.lon]) }));
    const by: Record<Sort, (a: typeof list[number], b: typeof list[number]) => number> = {
      near: (a, b) => a.dist - b.dist,
      fast: (a, b) => (b.speed ?? -1) - (a.speed ?? -1) || a.dist - b.dist,
      late: (a, b) => (b.delay ?? -1) - (a.delay ?? -1) || a.dist - b.dist,
    };
    return list.sort(by[sort]);
  }, [rows, trafficRows, brandKey, lateOnly, s, sort, origin]);
  const liveTrains = useMemo(() => new Set(rows.map(r => r.n)), [rows]);
  const boards = useMemo(() => new Set(stations.map(x => x.sig)), [stations]);
  const stationHits = useMemo(
    () => (s.length >= 2 ? stations.filter(st => st.name.toLowerCase().includes(s)).slice(0, 6) : []),
    [stations, s],
  );
  // trains running today that aren't out on the tracks right now: their route can still be shown
  const idleHits = useMemo(() => {
    if (s.length < 2) return [];
    const hits = Object.values(info)
      .filter(t => !liveTrains.has(t.number) && `${t.number} ${t.from} ${t.to} ${t.product}`.toLowerCase().includes(s))
      .slice(0, 8);
    // any train number can be looked up, also one that runs later today
    if (/^\d{1,6}$/.test(s) && !liveTrains.has(s) && !hits.some(t => t.number === s)) {
      hits.unshift({ number: s, from: "", to: "", product: "", owner: "", freight: false });
    }
    return hits;
  }, [info, liveTrains, s]);
  const nearest = useMemo(() => {
    if (!me || !stations.length) return null;
    return stations.reduce((best, st) => (metres(me, [st.lat, st.lon]) < metres(me, [best.lat, best.lon]) ? st : best));
  }, [me, stations]);

  // everything Enter can open, in the order it's shown: for the arrow keys
  const shownRows = listed.slice(0, LIST_LIMIT);
  const options = [
    ...stationHits.map(st => ({ id: `s${st.sig}`, open: () => pickStation(st.sig) })),
    ...shownRows.map(r => ({ id: `t${r.n}`, open: () => pickTrain(r.n) })),
    ...idleHits.map(t => ({ id: `i${t.number}`, open: () => pickTrain(t.number) })),
  ];
  const activeId = s ? options[Math.min(active, options.length - 1)]?.id : undefined;
  useEffect(() => { setActive(0); }, [s]);
  useEffect(() => {
    if (activeId) document.getElementById(`opt-${activeId}`)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);
  const onSearchKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive(a => Math.max(0, Math.min(options.length - 1, a + (e.key === "ArrowDown" ? 1 : -1))));
    } else if (e.key === "Enter") {
      options[Math.min(active, options.length - 1)]?.open();
    } else if (e.key === "Escape") {
      if (q) setQ(""); else searchEl.current?.blur();
    }
  };

  // ----- right now, in four numbers -----
  const pulse = useMemo(() => {
    let fastest: Row | undefined, heaviest: Row | undefined, known = 0, onTime = 0;
    for (const r of rows) {
      if (r.speed != null && (!fastest || r.speed > fastest.speed!)) fastest = r;
      if (r.weightT && (!heaviest || r.weightT > heaviest.weightT!)) heaviest = r;
      if (!r.freight && r.delay != null) { known++; if (r.delay < LATE_MIN) onTime++; }
    }
    return { fastest, heaviest, punctual: known ? Math.round((onTime / known) * 100) : null, late: known - onTime };
  }, [rows]);

  const hud = train ? rows.find(r => r.n === train) : undefined;
  const openStation = station ? stations.find(x => x.sig === station) : undefined;
  const openDisruption = disruption ? disruptionList.find(x => x.id === disruption) : undefined;
  const trainPath = train ? `/tag/${encodeURIComponent(train)}${driver ? "?vy=forare" : ""}` : "";
  const stationPath = station ? `/station/${encodeURIComponent(station)}${stationTab === "arrivals" ? "?tab=ankomster" : ""}` : "";
  const disruptionPath = disruption ? `/storning/${encodeURIComponent(disruption)}` : "";
  const share = async (title: string, path: string) => {
    const url = location.origin + path;
    if (phone && navigator.share) {
      try { await navigator.share({ title, url }); return; }
      catch (e) { if (e instanceof DOMException && e.name === "AbortError") return; }
    }
    const ok = await copyText(url);
    setToast(ok ? "Länken är kopierad" : url);
  };
  const switchTheme = () => {
    const t = nextTheme();
    setTheme(t);
    setToast(THEME[t].toast);
  };

  const nearMe = () => {
    if (!navigator.geolocation) { setToast("Webbläsaren kan inte ge din position"); return; }
    navigator.geolocation.getCurrentPosition(
      pos => {
        const at: LatLon = [pos.coords.latitude, pos.coords.longitude];
        setMe(at);
        ctl.current.locate(at);
        setParams({ sort: null });
        if (!phone || !detail) setToast("Visar tågen närmast dig");
      },
      () => setToast("Kunde inte hämta din position"),
      { timeout: 10_000, maximumAge: 60_000 },
    );
  };
  const title = train
    ? `Tåg ${train}${hud && hud.to !== "–" ? ` mot ${hud.to}` : info[train]?.to ? ` mot ${info[train].to}` : ""} · Tuff`
    : station ? `${openStation?.name ?? station} · Tuff`
    : disruption ? `${openDisruption ? `Störning: ${openDisruption.reason}` : `Störning ${disruption}`} · Tuff`
    : "Tuff — Sveriges tåg live";

  const pulseCards = (
    <>
      <button onClick={() => { if (detail) close(); ctl.current.fitAll(); }}>
        <small>På spåren nu</small>
        <b className="mono">{rows.length || "–"}</b>
        <span>{passengerCount} person · {freightCount} gods</span>
      </button>
      <button disabled={!pulse.fastest} onClick={() => pulse.fastest && pickTrain(pulse.fastest.n)}>
        <small>Snabbast</small>
        <b className="mono">{pulse.fastest?.speed ?? "–"}<i>km/h</i></b>
        <span>{pulse.fastest ? `Tåg ${pulse.fastest.n}${pulse.fastest.to !== "–" ? ` mot ${pulse.fastest.to}` : ""}` : " "}</span>
      </button>
      <button disabled={pulse.punctual == null} aria-pressed={lateOnly}
        onClick={() => setParams(lateOnly ? { sena: null, sort: null } : { sena: "1", sort: "sena", visa: null, bolag: null })}>
        <small>I tid</small>
        <b className="mono">{pulse.punctual ?? "–"}<i>%</i></b>
        <span>{pulse.punctual == null ? " " : `${pulse.late} försenade`}</span>
      </button>
      <button disabled={!pulse.heaviest} onClick={() => pulse.heaviest && pickTrain(pulse.heaviest.n)}>
        <small>Tyngst</small>
        <b className="mono">{pulse.heaviest?.weightT?.toLocaleString("sv-SE") ?? "–"}<i>ton</i></b>
        <span>{pulse.heaviest ? `Tåg ${pulse.heaviest.n} · ${pulse.heaviest.brand.name}` : " "}</span>
      </button>
      {disruptionList.length > 0 && (
        <button className="alert" onClick={() => ctl.current.showDisruptions()}>
          <small>Störningar</small>
          <b className="mono">{disruptionList.length}</b>
          <span>visa på kartan</span>
        </button>
      )}
    </>
  );

  return (
    <div
      className={`app${train ? " sel" : ""}${detail ? " has-detail" : ""}${driver ? " driving" : ""}`}
      style={{ "--sheet": `${sheet}px` } as React.CSSProperties}
    >
      <title>{title}</title>
      <div ref={mapEl} className="map" role="application" aria-label="Karta" />
      {broken && (
        <div className="page-state glass">
          <h2>Kartan kunde inte starta</h2>
          <p>Webbläsaren saknar WebGL, som kartan ritas med.</p>
        </div>
      )}

      <header className="brand glass">
        <Logo />
        <div>
          <h1 className="word">Tuff</h1>
          <div className="sub">Sveriges tåg i realtid</div>
        </div>
        <span className={`dot${live ? " live" : ""}`} title={live ? "Live" : "Ansluter…"} />
        <Clock />
      </header>

      <Sheet className="side glass" label="Tåg i trafik" snap={listSnap} onSnap={setListSnap} peek={118}>
        <div className="side-head" data-grab>
          <label className="search">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" /></svg>
            <input
              ref={searchEl} value={q} type="search" enterKeyHint="search" autoComplete="off" spellCheck={false}
              placeholder="Sök tåg, station eller bolag" aria-label="Sök tåg, station eller bolag"
              role="combobox" aria-expanded={!!s} aria-controls="results" aria-activedescendant={activeId ? `opt-${activeId}` : undefined}
              onChange={e => setQ(e.target.value)} onKeyDown={onSearchKey}
              onFocus={() => { if (isPhone()) setListSnap("full"); }}
            />
            {q ? <button className="clear" aria-label="Rensa sökningen" onClick={() => { setQ(""); searchEl.current?.focus(); }}>×</button> : <kbd>/</kbd>}
          </label>
          <div className="pulse inline">{pulseCards}</div>
          <div className="seg seg-3" role="tablist" aria-label="Trafikslag">
            <button role="tab" aria-selected={traffic === "all"} onClick={() => setParams({ visa: null, bolag: null })}>
              Alla <i>{rows.length}</i>
            </button>
            <button role="tab" aria-selected={traffic === "passenger"} onClick={() => setParams({ visa: "person", bolag: null })}>
              Persontåg <i>{passengerCount}</i>
            </button>
            <button role="tab" aria-selected={traffic === "freight"} onClick={() => setParams({ visa: "gods", bolag: null })}>
              Godståg <i>{freightCount}</i>
            </button>
          </div>
          <Chips className="sorts" label="Sortering">
            <button aria-pressed={sort === "near"} onClick={() => setParams({ sort: null })}
              title={me ? "Närmast dig" : "Närmast kartans mitt"}>Närmast</button>
            <button aria-pressed={sort === "fast"} onClick={() => setParams({ sort: "snabbast" })}>Snabbast</button>
            <button aria-pressed={sort === "late"} onClick={() => setParams({ sort: "sena" })}>Mest sena</button>
            <button className="toggle" aria-pressed={lateOnly} onClick={() => setParams({ sena: lateOnly ? null : "1" })}>
              <span className="ringmark" /> Bara försenade <i>{lateCount}</i>
            </button>
          </Chips>
          <Chips label="Filtrera på tågbolag">
            <button aria-pressed={!brandKey} onClick={() => setParams({ bolag: null })}>Alla bolag</button>
            {brands.map(({ brand: b, n }) => (
              <button key={b.key} aria-pressed={brandKey === b.key}
                onClick={() => setParams({ bolag: brandKey === b.key ? null : b.key })}>
                <BrandBadge brand={b} size="xs" /><span>{b.name}</span> <i>{n}</i>
              </button>
            ))}
          </Chips>
        </div>

        <ul className="rows" id="results" role="listbox" aria-label="Tåg och stationer">
          {nearest && !s && (
            <li>
              <button className="row station near" onClick={() => pickStation(nearest.sig)}>
                <span className="badge station-badge"><StationIcon /></span>
                <span className="route"><b>{nearest.name}</b><small>Närmaste station · {km(metres(me!, [nearest.lat, nearest.lon]))} bort</small></span>
                <span className="go">Tavla</span>
              </button>
            </li>
          )}
          {stationHits.length > 0 && <li className="group" role="presentation">Stationer</li>}
          {stationHits.map(st => (
            <li key={st.sig} role="presentation">
              <button id={`opt-s${st.sig}`} role="option" aria-selected={activeId === `s${st.sig}`}
                className="row station" onClick={() => pickStation(st.sig)}>
                <span className="badge station-badge"><StationIcon /></span>
                <span className="route"><b>{st.name}</b><small>Avgångar och ankomster</small></span>
                <span className="go">Tavla</span>
              </button>
            </li>
          ))}
          {stationHits.length > 0 && listed.length > 0 && <li className="group" role="presentation">På spåren nu</li>}
          {shownRows.map(r => (
            <li key={r.n} role="presentation">
              <button
                id={`opt-t${r.n}`} role="option" aria-selected={s ? activeId === `t${r.n}` : r.n === train}
                className={`row${r.n === train ? " active" : ""}${r.age * 1000 > STALE_MS && !r.freight ? " stale" : ""}`}
                onClick={() => pickTrain(r.n)}
              >
                <span className="badge-pair"><BrandBadge brand={r.brand} /><span className="num mono">{r.n}</span></span>
                <span className="route">
                  <b>{r.to}</b>
                  <small>
                    {r.freight ? `Godståg · från ${r.from}${r.loco ? ` · ${r.loco}` : ""}` : `${r.product} · från ${r.from}`}
                  </small>
                </span>
                <span className="side-nums mono">
                  <b>{r.speed != null ? <>{r.speed}<i>km/h</i></> : "–"}</b>
                  <small>
                    {(r.delay ?? 0) >= LATE_MIN && <em className={lateClass(r.delay)}>+{r.delay}</em>}
                    {km(r.dist)}
                  </small>
                </span>
              </button>
            </li>
          ))}
          {listed.length > LIST_LIMIT && (
            <li className="empty">Visar {LIST_LIMIT} av {listed.length} – sök för att hitta fler</li>
          )}
          {idleHits.length > 0 && <li className="group" role="presentation">Inte på spåren just nu</li>}
          {idleHits.map(t => (
            <li key={t.number} role="presentation">
              <button id={`opt-i${t.number}`} role="option" aria-selected={activeId === `i${t.number}`}
                className="row idle" onClick={() => pickTrain(t.number)}>
                <span className="badge-pair">
                  {t.product ? <BrandBadge product={t.product} owner={t.owner} /> : <span className="badge station-badge"><StationIcon /></span>}
                  <span className="num mono">{t.number}</span>
                </span>
                <span className="route">
                  <b>{t.to || `Tåg ${t.number}`}</b>
                  <small>{t.product ? `${t.product} · från ${t.from}` : "Dagens tidtabell"}</small>
                </span>
                <span className="go">Visa rutt</span>
              </button>
            </li>
          ))}
          {!listed.length && !stationHits.length && !idleHits.length && (
            <li className="empty">{rows.length ? "Inga träffar" : live ? "Inga tåg just nu" : "Ansluter…"}</li>
          )}
        </ul>

        <footer className="legend" aria-label="Teckenförklaring">
          <span><i className="lg gps" />GPS live</span>
          <span><i className="lg plan" />Enligt tågplan</span>
          <span><i className="lg ring" />Försenat</span>
          <span><i className="lg stop" />Störning</span>
        </footer>
      </Sheet>

      {train && (
        <Sheet className="detail glass" label={`Tåg ${train}`} snap={cardSnap} onSnap={setCardSnap} peek={132}>
          <TrainCard
            number={train} row={hud} info={info[train]}
            route={route?.number === train ? route : null} failed={routeFailed} left={left}
            centered={centered} driver={driver} boards={boards}
            shareUrl={`${location.host}${trainPath}`}
            onCenter={() => ctl.current.recenter()}
            onDriver={() => { const next = !driver; setParams({ vy: next ? "forare" : null }); ctl.current.driver(next); }}
            onFit={() => { ctl.current.fitRoute(); if (phone) setCardSnap("peek"); }}
            onShare={() => share(`Tåg ${train}`, trainPath)}
            onClose={close}
          />
        </Sheet>
      )}
      {station && !train && (
        <Sheet className="detail glass" label={`Station ${openStation?.name ?? station}`} snap={cardSnap} onSnap={setCardSnap} peek={132}>
          <StationBoard
            sig={station} name={openStation?.name} tab={stationTab} liveTrains={liveTrains}
            away={me && openStation ? metres(me, [openStation.lat, openStation.lon]) : null}
            nearest={!!nearest && nearest.sig === station}
            shareUrl={`${location.host}${stationPath}`}
            onTab={t => setParams({ tab: t === "arrivals" ? "ankomster" : null })}
            onTrain={pickTrain}
            onShare={() => share(openStation?.name ?? station, stationPath)}
            onClose={close}
          />
        </Sheet>
      )}
      {disruption && !train && !station && (
        <Sheet className="detail glass" label={`Störning ${openDisruption?.reason ?? disruption}`} snap={cardSnap} onSnap={setCardSnap} peek={132}>
          <DisruptionCard
            id={disruption} disruption={openDisruption} loaded={disruptionsLoaded}
            shareUrl={`${location.host}${disruptionPath}`}
            onZoom={() => ctl.current.focusDisruption()}
            onShare={() => share(openDisruption ? `Störning: ${openDisruption.reason}` : `Störning ${disruption}`, disruptionPath)}
            onClose={close}
          />
        </Sheet>
      )}

      <div className="pulse float" aria-label="Just nu">{pulseCards}</div>

      <div className="controls glass">
        <button aria-label="Nära mig" title="Nära mig" className={me ? "on" : ""} onClick={nearMe}>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M13.5 2.5L2.5 7l4.6 1.9L9 13.5z" /></svg>
        </button>
        {(tilted || driver) && (
          <button aria-label="Norr upp" title="Norr upp" onClick={() => ctl.current.north()}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M8 2l3 6H5z" fill="currentColor" /><path d="M5 8l3 6 3-6" /></svg>
          </button>
        )}
        <button aria-label="Zooma in" onClick={() => ctl.current.zoom(1)}>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M8 3v10M3 8h10" /></svg>
        </button>
        <button aria-label="Zooma ut" onClick={() => ctl.current.zoom(-1)}>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M3 8h10" /></svg>
        </button>
        <button aria-label="Visa alla tåg" title="Visa alla tåg" onClick={() => { if (train) close(); ctl.current.fitAll(); }}>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" /></svg>
        </button>
        <button aria-label={`Tema: ${THEME[theme].name}`} title={`Tema: ${THEME[theme].name}. Klicka för att byta.`} onClick={switchTheme}>
          <ThemeIcon theme={theme} />
        </button>
      </div>

      <div className="attribution" dangerouslySetInnerHTML={{ __html: ATTRIBUTION }} />
      {toast && <div className="toast glass" role="status">{toast}</div>}
    </div>
  );
}

function ThemeIcon({ theme }: { theme: Theme }) {
  const svg = { viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" } as const;
  if (theme === "light") return (
    <svg {...svg}><circle cx="8" cy="8" r="2.8" /><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" /></svg>
  );
  if (theme === "dark") return <svg {...svg}><path d="M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8z" /></svg>;
  // following the system: half light, half dark
  return <svg {...svg}><circle cx="8" cy="8" r="5.6" /><path d="M8 2.4a5.6 5.6 0 0 1 0 11.2z" fill="currentColor" /></svg>;
}

function StationIcon() {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="8" cy="8" r="3.5" /></svg>;
}

// Swedish time, to the second: what the timetable times and delays are measured against.
const clockFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Stockholm", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer = 0;
    // tick on the second boundary so the seconds change with the system clock
    const tick = () => { setNow(new Date()); timer = window.setTimeout(tick, 1000 - (Date.now() % 1000) + 5); };
    tick();
    return () => clearTimeout(timer);
  }, []);
  return <time className="clock mono" dateTime={now.toISOString()}>{clockFormat.format(now)}</time>;
}

function Logo() {
  // two rails and a train, drawn as a single mark
  return (
    <svg viewBox="0 0 28 28" aria-hidden="true">
      <rect width="28" height="28" rx="8" fill="var(--ink)" />
      <path d="M7 19.5C11 15.5 13.5 13 21 8.5" stroke="var(--bg)" strokeOpacity=".35" strokeWidth="1.6" strokeLinecap="round" fill="none" />
      <path d="M7 22.5C12 18 15 15.5 21 12" stroke="var(--bg)" strokeOpacity=".35" strokeWidth="1.6" strokeLinecap="round" fill="none" />
      <circle cx="15" cy="14.6" r="3.2" fill="var(--accent)" stroke="var(--ink)" strokeWidth="1.5" />
    </svg>
  );
}
