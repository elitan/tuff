// A train in the list, the train card and the pulse: its latest fix joined with what's known about it.
import type { Brand } from "./brands";

export type Row = {
  n: string; from: string; to: string; product: string; brand: Brand;
  speed: number | null;   // km/h
  age: number;            // seconds since its latest fix
  freight: boolean;       // positioned from the timetable (Tågplan), not GPS
  lat: number; lon: number;
  delay?: number;         // minutes behind the timetable, when known
  loco?: string; lengthM?: number; weightT?: number; maxSpeed?: number;
};

export type Sort = "near" | "fast" | "late";
export type Traffic = "all" | "passenger" | "freight";
