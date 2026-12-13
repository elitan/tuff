// How times, delays and distances are written, shared by the map, the train card and the boards.
import type { RouteStop, StopTime } from "northstack";

/** A train counts as late from this many minutes (amber), and as very late from the next (red). */
export const LATE_MIN = 3;
export const VERY_LATE_MIN = 10;

const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm", hour: "2-digit", minute: "2-digit" });
/** Swedish wall-clock time, "14:32". */
export const hhmm = (iso?: string | null) => (iso ? clock.format(new Date(iso)) : "");

/** When it really happened or is expected, else the timetable. */
export const expected = (t: StopTime) => t.actual ?? t.estimated ?? t.time;
/** Minutes behind the timetable (0 when on time or nothing is known). */
export const late = (t?: StopTime | null) => {
  const real = t?.actual ?? t?.estimated;
  return t && real ? Math.max(0, Math.round((Date.parse(real) - Date.parse(t.time)) / 60_000)) : 0;
};
/** The time that matters at a stop: the departure, or the arrival at the last one. */
export const stopTime = (s: RouteStop) => s.departure ?? s.arrival;

export const km = (m: number) =>
  m < 950 ? `${Math.round(m / 50) * 50} m` : m < 9_950 ? `${(m / 1000).toFixed(1).replace(".", ",")} km` : `${Math.round(m / 1000)} km`;

export const duration = (ms: number) => {
  const min = Math.max(0, Math.round(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
};

export const lateClass = (min?: number | null) =>
  min == null || min < LATE_MIN ? "" : min < VERY_LATE_MIN ? "late" : "late very";
