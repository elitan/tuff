/**
 * The map's look: a quiet basemap where the railway is the one thing drawn with weight.
 *
 * Vector tiles (OpenMapTiles schema) come from OpenFreeMap; the style is ours, so light and dark
 * are both real styles (not a filter on someone else's tiles). Everything Tuff draws on the map
 * besides the trains themselves is a source in this style: the nationwide railway overview, the
 * stations, the selected train's route and the ongoing disruptions. Their data is set from
 * TrainMap, and a style switch (light ↔ dark) keeps the same sources.
 */
import type { FilterSpecification, LayerSpecification, StyleSpecification } from "maplibre-gl";

const TILES = "https://tiles.openfreemap.org/planet";
const GLYPHS = "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf";
export const ATTRIBUTION =
  '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> · '
  + '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> · Trafikverket';

type Look = {
  bg: string; water: string; wood: string; park: string; urban: string; building: string;
  road: string; border: string; rail: string; railDash: string; siding: string;
  label: string; labelMinor: string; waterLabel: string; halo: string;
  ink: string; route: string; alert: string;
};

const LIGHT: Look = {
  bg: "#eef0f3", water: "#cdd8e3", wood: "#e2e8e1", park: "#dfe8dc", urban: "#e6e8ed", building: "#dadde4",
  road: "#ffffff", border: "#aeb5c1", rail: "#3d4553", railDash: "#eef0f3", siding: "#9299a6",
  label: "#2b313c", labelMinor: "#6a7280", waterLabel: "#7d8fa3", halo: "#eef0f3",
  ink: "#0e1116", route: "#2f5bff", alert: "#e5484d",
};
const DARK: Look = {
  bg: "#0b0d11", water: "#111a26", wood: "#0e1312", park: "#0f1513", urban: "#10131a", building: "#191d26",
  road: "#1c212b", border: "#3b4250", rail: "#9aa3b2", railDash: "#0b0d11", siding: "#4f5766",
  label: "#c9cfda", labelMinor: "#8b93a1", waterLabel: "#5f7590", halo: "#0b0d11",
  ink: "#f2f4f7", route: "#5b8cff", alert: "#ff6166",
};

const EMPTY = { type: "FeatureCollection" as const, features: [] };
const name = ["coalesce", ["get", "name:sv"], ["get", "name"]] as unknown as string;
const cls = (...c: string[]) => ["match", ["get", "class"], c, true, false] as unknown as FilterSpecification;
const all = (...f: unknown[]) => ["all", ...f] as unknown as FilterSpecification;
const zoomed = (...stops: number[]) => ["interpolate", ["linear"], ["zoom"], ...stops] as unknown as number;
const grow = (...stops: number[]) => ["interpolate", ["exponential", 1.5], ["zoom"], ...stops] as unknown as number;
const railway = all(["==", ["get", "class"], "rail"], ["!", ["has", "service"]]);

/** The zoom where the tiles' own railway takes over from the nationwide overview. */
const HANDOVER = [8.4, 9.4] as const;

export function mapStyle(dark: boolean): StyleSpecification {
  const c = dark ? DARK : LIGHT;
  const base = (id: string, layer: string, rest: Record<string, unknown>) =>
    ({ id, source: "base", "source-layer": layer, ...rest }) as LayerSpecification;
  const line = { "line-cap": "round", "line-join": "round" } as const;
  const text = (size: number | unknown, color: string, font = "Noto Sans Regular") => ({
    layout: { "text-field": name, "text-font": [font], "text-size": size, "text-max-width": 8, "text-padding": 6 },
    paint: { "text-color": color, "text-halo-color": c.halo, "text-halo-width": 1.4 },
  });

  return {
    version: 8,
    name: dark ? "Tuff mörk" : "Tuff ljus",
    glyphs: GLYPHS,
    sources: {
      base: { type: "vector", url: TILES, attribution: ATTRIBUTION },
      network: { type: "geojson", data: new URL("/network.geojson", location.origin).href },
      disruptions: { type: "geojson", data: EMPTY },
      route: { type: "geojson", data: EMPTY },
      stations: { type: "geojson", data: EMPTY },
      stops: { type: "geojson", data: EMPTY },
      picked: { type: "geojson", data: EMPTY },
    },
    layers: [
      { id: "bg", type: "background", paint: { "background-color": c.bg } },
      base("wood", "landcover", { type: "fill", minzoom: 7, filter: cls("wood", "forest"),
        paint: { "fill-color": c.wood, "fill-opacity": zoomed(7, 0, 10, 1) } }),
      base("urban", "landuse", { type: "fill", minzoom: 8, filter: cls("residential", "commercial", "industrial", "retail"),
        paint: { "fill-color": c.urban, "fill-opacity": zoomed(8, 0, 11, 1) } }),
      base("park", "park", { type: "fill", minzoom: 9, paint: { "fill-color": c.park, "fill-opacity": 0.7 } }),
      base("water", "water", { type: "fill", filter: ["!=", ["get", "brunnel"], "tunnel"], paint: { "fill-color": c.water } }),
      base("river", "waterway", { type: "line", minzoom: 9, layout: line,
        paint: { "line-color": c.water, "line-width": grow(9, 0.6, 14, 2.4) } }),
      base("building", "building", { type: "fill", minzoom: 13.5,
        paint: { "fill-color": c.building, "fill-opacity": zoomed(13.5, 0, 15, 0.9) } }),
      base("road-minor", "transportation", { type: "line", minzoom: 12.5, layout: line,
        filter: cls("minor", "service", "tertiary", "secondary"),
        paint: { "line-color": c.road, "line-width": grow(12.5, 0.5, 16, 5), "line-opacity": zoomed(12.5, 0, 13.5, 1) } }),
      base("road-major", "transportation", { type: "line", minzoom: 7, layout: line,
        filter: cls("motorway", "trunk", "primary"),
        paint: { "line-color": c.road, "line-width": grow(7, 0.6, 12, 1.8, 16, 8), "line-opacity": zoomed(7, 0, 8.5, 0.9) } }),
      base("border", "boundary", { type: "line", layout: line,
        filter: all(["==", ["get", "admin_level"], 2], ["!=", ["get", "maritime"], 1]),
        paint: { "line-color": c.border, "line-width": zoomed(3, 0.7, 8, 1.3), "line-dasharray": [3, 2] } }),

      // the railway: the nationwide overview far out, the tiles' own tracks closer in
      { id: "network", type: "line", source: "network", maxzoom: HANDOVER[1], layout: line,
        paint: { "line-color": c.rail, "line-width": zoomed(3, 0.7, 6, 1.1, 9, 1.4),
          "line-opacity": zoomed(3, 0.6, 6, 0.8, HANDOVER[0], 0.9, HANDOVER[1], 0) } },
      base("siding", "transportation", { type: "line", minzoom: 12, layout: line,
        filter: all(["==", ["get", "class"], "rail"], ["has", "service"]),
        paint: { "line-color": c.siding, "line-width": grow(12, 0.5, 16, 1.6) } }),
      base("transit", "transportation", { type: "line", minzoom: 12, layout: line, filter: cls("transit"),
        paint: { "line-color": c.siding, "line-width": grow(12, 0.6, 16, 2) } }),
      base("rail", "transportation", { type: "line", minzoom: HANDOVER[0], layout: line, filter: railway,
        paint: { "line-color": c.rail, "line-width": grow(8, 1.1, 12, 1.7, 16, 4.2),
          "line-opacity": ["interpolate", ["linear"], ["zoom"], HANDOVER[0], 0,
            HANDOVER[1], ["case", ["==", ["get", "brunnel"], "tunnel"], 0.45, 0.9]] } }),
      base("rail-ties", "transportation", { type: "line", minzoom: 14, filter: railway,
        paint: { "line-color": c.railDash, "line-width": grow(14, 0.7, 16, 2.2), "line-dasharray": [2.5, 2.5],
          "line-opacity": zoomed(14, 0, 15, 0.9) } }),

      // ongoing disruptions: the affected railway in red
      { id: "disruption-glow", type: "line", source: "disruptions", filter: ["==", ["geometry-type"], "LineString"], layout: line,
        paint: { "line-color": c.alert, "line-width": zoomed(4, 5, 10, 11), "line-opacity": 0.18 } },
      { id: "disruption-line", type: "line", source: "disruptions", filter: ["==", ["geometry-type"], "LineString"], layout: line,
        paint: { "line-color": c.alert, "line-width": zoomed(4, 1.8, 10, 3.2) } },

      // the selected train's route: what's run dashed, what's left solid
      { id: "route-done", type: "line", source: "route", filter: ["!=", ["get", "part"], "ahead"], layout: { "line-join": "round" },
        paint: { "line-color": c.route, "line-width": 2.5, "line-opacity": 0.6, "line-dasharray": [2, 2] } },
      { id: "route-casing", type: "line", source: "route", filter: ["==", ["get", "part"], "ahead"], layout: line,
        paint: { "line-color": c.bg, "line-width": 7.5, "line-opacity": 0.9 } },
      { id: "route-ahead", type: "line", source: "route", filter: ["==", ["get", "part"], "ahead"], layout: line,
        paint: { "line-color": c.route, "line-width": 3.6 } },

      { id: "stations", type: "circle", source: "stations", minzoom: 7.5,
        paint: { "circle-radius": zoomed(7.5, 1.6, 10, 3.2, 12, 4.6), "circle-color": c.bg,
          "circle-stroke-color": c.ink, "circle-stroke-width": zoomed(7.5, 0.9, 11, 1.6) } },
      { id: "stops", type: "circle", source: "stops",
        paint: {
          "circle-radius": ["match", ["get", "kind"], "next", 7, "end", 6.5, 4.5],
          "circle-color": ["match", ["get", "kind"], ["next", "end"], c.route, c.bg],
          "circle-stroke-color": ["match", ["get", "kind"], ["next", "end"], c.bg, c.route],
          "circle-stroke-width": 2.2,
          "circle-opacity": ["match", ["get", "kind"], "passed", 0.75, 1],
          "circle-stroke-opacity": ["match", ["get", "kind"], "passed", 0.55, 1],
        } },
      { id: "picked", type: "circle", source: "picked",
        paint: { "circle-radius": 11, "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": c.route, "circle-stroke-width": 2.5 } },
      { id: "disruption-point", type: "circle", source: "disruptions", filter: ["==", ["geometry-type"], "Point"],
        paint: { "circle-radius": zoomed(4, 5, 9, 8), "circle-color": c.alert, "circle-stroke-color": c.bg, "circle-stroke-width": 2 } },
      { id: "disruption-mark", type: "symbol", source: "disruptions", filter: ["==", ["geometry-type"], "Point"],
        layout: { "text-field": "!", "text-font": ["Noto Sans Bold"], "text-size": zoomed(4, 9, 9, 12),
          "text-allow-overlap": true, "text-ignore-placement": true },
        paint: { "text-color": "#ffffff" } },

      // names: places from the tiles, stations and disruptions from Tuff
      base("water-name", "water_name", { type: "symbol", minzoom: 6, filter: cls("lake", "sea"),
        layout: { "text-field": name, "text-font": ["Noto Sans Italic"], "text-size": 11, "text-max-width": 6 },
        paint: { "text-color": c.waterLabel, "text-halo-color": c.water, "text-halo-width": 1 } }),
      base("village", "place", { type: "symbol", minzoom: 10.5, maxzoom: 14, filter: cls("village", "suburb"),
        ...text(11, c.labelMinor) }),
      base("town", "place", { type: "symbol", minzoom: 7, maxzoom: 13, filter: cls("town"),
        ...text(zoomed(7, 10.5, 11, 13), c.labelMinor) }),
      base("city", "place", { type: "symbol", minzoom: 3.5, maxzoom: 12, filter: cls("city"),
        ...text(zoomed(4, 10.5, 7, 13, 11, 17), c.label, "Noto Sans Bold") }),
      { id: "station-name", type: "symbol", source: "stations", minzoom: 11.3,
        layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Bold"], "text-size": 11.5, "text-anchor": "left",
          "text-offset": [0.8, 0], "text-max-width": 10, "text-padding": 4, "text-optional": true },
        paint: { "text-color": c.ink, "text-halo-color": c.halo, "text-halo-width": 1.6 } },
      { id: "disruption-name", type: "symbol", source: "disruptions", minzoom: 6, filter: ["==", ["geometry-type"], "Point"],
        layout: { "text-field": ["get", "reason"], "text-font": ["Noto Sans Bold"], "text-size": 11, "text-anchor": "top",
          "text-offset": [0, 0.9], "text-max-width": 9, "text-optional": true },
        paint: { "text-color": c.alert, "text-halo-color": c.halo, "text-halo-width": 1.6 } },
    ],
  };
}
