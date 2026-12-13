//! Scheduled freight trains from Trafikverket's public Tågplan 2027
//! (`server/data/freight.json`, built by `scripts/build-freight.mjs`).
//!
//! Trafikverket's open real-time API does not include freight trains. Instead we embed the
//! published annual freight timetables (Tågslag: GT) for Sweden's 15 freight operators and
//! place active runs along the real railway graph (`railway.rs`) according to their schedule.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use chrono::{
    DateTime, Datelike, Duration, FixedOffset, NaiveDate, NaiveTime, TimeZone, Utc, Weekday,
};
use serde::Deserialize;

use super::railway::{LatLon, rail_between};
use super::types::{Fix, RouteStop, StopTime, TrainInfo, TrainRoute};

const AHEAD_M: f64 = 2_000.0;
const PATH_WINDOW_S: f64 = 10.0;
const MAX_SPEED_KMH: f64 = 160.0;
const MY: f64 = 110_540.0;
/// Split a freight schedule into separate trips at stops with a loading/turnaround dwell at
/// least this long (so round-trips like Kiruna -> Pitkäjärvi -> Kiruna become two one-way trips
/// instead of showing "Kiruna – Kiruna" with overlapping tracks and multi-hour 0 km/h dwells).
const SPLIT_DWELL_S: u32 = 60 * 60;

#[derive(Deserialize)]
struct RawFreight {
    start: String,
    ops: Vec<String>,
    locos: Vec<String>,
    sigs: Vec<String>,
    legs: Vec<Vec<u16>>,
    calendars: Vec<String>,
    trains: Vec<RawTrain>,
}

#[derive(Deserialize)]
struct RawTrain {
    id: String,
    op: u16,
    loco: Option<u16>,
    len: Option<u32>,
    wt: Option<u32>,
    sth: Option<u16>,
    cal: u16,
    /// `[sig_idx, arr_sec, dep_sec]`
    stops: Vec<[u32; 3]>,
    /// Index into `legs` for each segment `stops[i] -> stops[i + 1]`.
    legs: Vec<u16>,
}

struct Timetable {
    start: NaiveDate,
    ops: Vec<String>,
    locos: Vec<String>,
    sigs: Vec<String>,
    legs: Vec<Vec<u16>>,
    calendars: Vec<Vec<u8>>,
    trains: Vec<RawTrain>,
    by_id: HashMap<String, Vec<usize>>,
}

struct CachedLeg {
    pts: Vec<LatLon>,
    cum: Vec<f64>,
}

type SegCache = Mutex<HashMap<(u16, u16), Option<Vec<LatLon>>>>;

static TIMETABLE: OnceLock<Timetable> = OnceLock::new();
static LEG_CACHE: OnceLock<Mutex<HashMap<usize, CachedLeg>>> = OnceLock::new();
static SEG_CACHE: OnceLock<SegCache> = OnceLock::new();

fn timetable() -> &'static Timetable {
    TIMETABLE.get_or_init(|| {
        let raw: RawFreight = serde_json::from_str(include_str!("../../../data/freight.json"))
            .expect("server/data/freight.json is valid");
        let start = NaiveDate::parse_from_str(&raw.start, "%Y-%m-%d").expect("valid start date");
        let calendars = raw.calendars.iter().map(|s| decode_b64(s)).collect();
        let trains: Vec<RawTrain> = raw.trains.into_iter().flat_map(split_trips).collect();
        let mut by_id: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, t) in trains.iter().enumerate() {
            by_id.entry(t.id.clone()).or_default().push(i);
        }
        Timetable {
            start,
            ops: raw.ops,
            locos: raw.locos,
            sigs: raw.sigs,
            legs: raw.legs,
            calendars,
            trains,
            by_id,
        }
    })
}

/// Split a freight schedule into one-way trips whenever it dwells for loading/turnaround
/// (`>= SPLIT_DWELL_S`) or reverses back to a station already visited in the current trip.
fn split_trips(t: RawTrain) -> Vec<RawTrain> {
    let n = t.stops.len();
    if n < 3 {
        return vec![t];
    }
    let mut cuts: Vec<usize> = vec![0];
    let mut visited: HashSet<u32> = HashSet::from([t.stops[0][0]]);
    for i in 1..n - 1 {
        let dwell = t.stops[i][2].saturating_sub(t.stops[i][1]);
        let next_repeats = visited.contains(&t.stops[i + 1][0]);
        if dwell >= SPLIT_DWELL_S || next_repeats {
            cuts.push(i);
            visited.clear();
            visited.insert(t.stops[i][0]);
        } else {
            visited.insert(t.stops[i][0]);
        }
    }
    if cuts.len() == 1 {
        return vec![t];
    }
    cuts.push(n - 1);
    cuts.windows(2)
        .filter_map(|w| {
            let (a, b) = (w[0], w[1]);
            if b <= a {
                return None;
            }
            let mut stops = t.stops[a..=b].to_vec();
            // First stop of a sub-trip starts at its departure; last stop ends at its arrival.
            stops[0][1] = stops[0][2];
            let last = stops.len() - 1;
            stops[last][2] = stops[last][1];
            Some(RawTrain {
                id: t.id.clone(),
                op: t.op,
                loco: t.loco,
                len: t.len,
                wt: t.wt,
                sth: t.sth,
                cal: t.cal,
                stops,
                legs: t.legs[a..b].to_vec(),
            })
        })
        .collect()
}

fn leg_cache() -> &'static Mutex<HashMap<usize, CachedLeg>> {
    LEG_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn seg_cache() -> &'static SegCache {
    SEG_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

impl Timetable {
    fn runs_on(&self, cal_idx: u16, date: NaiveDate) -> bool {
        let off = (date - self.start).num_days();
        if off < 0 {
            return false;
        }
        let off = off as usize;
        let bits = &self.calendars[cal_idx as usize];
        let byte = off >> 3;
        byte < bits.len() && (bits[byte] & (1 << (off & 7))) != 0
    }
}

/// Active scheduled freight runs at `now`, returning `(train_index, departure_date, sec_since_dep_midnight)`.
fn active_runs(
    tt: &Timetable,
    now: DateTime<Utc>,
    margin_before_s: i64,
    margin_after_s: i64,
) -> Vec<(usize, NaiveDate, i64)> {
    let (local_date, local_sec, _) = stockholm_local(now);
    let mut seen: HashSet<&str> = HashSet::new();
    let mut out = Vec::new();
    // Check runs starting today, yesterday, and 2 days ago (some freight runs span two midnights).
    for delta in 0..=2_i64 {
        let dep_date = local_date - Duration::days(delta);
        let s = local_sec + delta * 86_400;
        for (idx, t) in tt.trains.iter().enumerate() {
            if !tt.runs_on(t.cal, dep_date) {
                continue;
            }
            let first_dep = t.stops[0][2] as i64;
            let last_arr = t.stops[t.stops.len() - 1][1] as i64;
            if s >= first_dep - margin_before_s
                && s <= last_arr + margin_after_s
                && seen.insert(t.id.as_str())
            {
                out.push((idx, dep_date, s));
            }
        }
    }
    out
}

/// Whether `number` matches a scheduled freight train active around `now`.
pub fn has_run(number: &str, now: DateTime<Utc>) -> bool {
    find_run(timetable(), number, now).is_some()
}

/// Find the scheduled run of `number` active at (or nearest to) `now` on today's date window.
fn find_run(tt: &Timetable, number: &str, now: DateTime<Utc>) -> Option<(usize, NaiveDate, i64)> {
    let indices = tt.by_id.get(number)?;
    let (local_date, local_sec, _) = stockholm_local(now);
    let mut best: Option<(i64, usize, NaiveDate, i64)> = None;
    for delta in -1..=2_i64 {
        let dep_date = local_date - Duration::days(delta);
        let s = local_sec + delta * 86_400;
        for &idx in indices {
            let t = &tt.trains[idx];
            if !tt.runs_on(t.cal, dep_date) {
                continue;
            }
            let first_dep = t.stops[0][2] as i64;
            let last_arr = t.stops[t.stops.len() - 1][1] as i64;
            let dist = if s < first_dep {
                first_dep - s
            } else if s > last_arr {
                s - last_arr
            } else {
                0
            };
            // Only match runs within 12 hours of now
            if dist <= 12 * 3600 && best.is_none_or(|b| dist < b.0) {
                best = Some((dist, idx, dep_date, s));
            }
        }
    }
    best.map(|(_, idx, dep_date, s)| (idx, dep_date, s))
}

/// Metadata (`TrainInfo`) for scheduled freight trains active near `now` (skipping IDs in `skip`).
pub fn infos(
    names: &HashMap<String, String>,
    skip: &HashSet<String>,
    now: DateTime<Utc>,
) -> Vec<TrainInfo> {
    if names.is_empty() {
        return vec![];
    }
    let tt = timetable();
    // Include trains starting within 30 min or finished within 15 min so the browser has info ready.
    let runs = active_runs(tt, now, 30 * 60, 15 * 60);
    runs.into_iter()
        .filter_map(|(idx, _, _)| {
            let t = &tt.trains[idx];
            if skip.contains(&t.id) {
                return None;
            }
            let from_sig = &tt.sigs[t.stops[0][0] as usize];
            let to_sig = &tt.sigs[t.stops[t.stops.len() - 1][0] as usize];
            let owner = tt.ops[t.op as usize].clone();
            Some(TrainInfo {
                number: t.id.clone(),
                from: names
                    .get(from_sig)
                    .cloned()
                    .unwrap_or_else(|| from_sig.clone()),
                to: names.get(to_sig).cloned().unwrap_or_else(|| to_sig.clone()),
                product: "Godståg".to_string(),
                owner,
                freight: true,
                loco: t.loco.map(|i| tt.locos[i as usize].clone()),
                length_m: t.len,
                weight_t: t.wt,
                max_speed: t.sth,
                delay_min: None,
            })
        })
        .collect()
}

/// Scheduled freight train positions at `now`, snapped and interpolated along the rails.
pub fn fixes(
    places: &HashMap<String, (String, f64, f64)>,
    skip: &HashSet<String>,
    now: DateTime<Utc>,
) -> Vec<Fix> {
    if places.is_empty() {
        return vec![];
    }
    let tt = timetable();
    let now_ms = now.timestamp_millis();
    let runs = active_runs(tt, now, 0, 0);
    let mut out = Vec::with_capacity(runs.len());

    for (idx, _, s) in runs {
        let t = &tt.trains[idx];
        if skip.contains(&t.id) {
            continue;
        }
        if let Some(fix) = position_of(tt, t, s, now_ms, places) {
            out.push(fix);
        }
    }
    out
}

/// Full planned route for one freight train today.
pub fn route(
    number: &str,
    places: &HashMap<String, (String, f64, f64)>,
    now: DateTime<Utc>,
) -> Option<TrainRoute> {
    let tt = timetable();
    let (idx, dep_date, now_s) = find_run(tt, number, now)?;
    let t = &tt.trains[idx];
    let last_i = t.stops.len() - 1;
    let mut stops = Vec::with_capacity(t.stops.len());
    let mut leg_ids = Vec::with_capacity(t.legs.len());

    for (i, st) in t.stops.iter().enumerate() {
        let sig = &tt.sigs[st[0] as usize];
        let Some((name, lat, lon)) = places.get(sig) else {
            continue;
        };
        let arr_s = st[1] as i64;
        let dep_s = st[2] as i64;
        let arrival = (i > 0).then(|| StopTime {
            time: format_stockholm_iso(dep_date, arr_s),
            estimated: None,
            actual: None,
        });
        let departure = (i < last_i).then(|| StopTime {
            time: format_stockholm_iso(dep_date, dep_s),
            estimated: None,
            actual: None,
        });
        let passed = if i < last_i {
            now_s >= dep_s
        } else {
            now_s >= arr_s
        };
        stops.push(RouteStop {
            sig: sig.clone(),
            name: name.clone(),
            lat: *lat,
            lon: *lon,
            advertised: true,
            arrival,
            departure,
            track: None,
            canceled: false,
            passed,
        });
        if i < t.legs.len() {
            leg_ids.push(t.legs[i] as usize);
        }
    }

    if stops.len() < 2 {
        return None;
    }

    let legs = if stops.len() == t.stops.len() {
        leg_ids
            .iter()
            .map(|&lid| get_leg_pts(tt, lid, places))
            .collect()
    } else {
        stops
            .windows(2)
            .map(|w| {
                rail_between([w[0].lat, w[0].lon], [w[1].lat, w[1].lon])
                    .unwrap_or_else(|| vec![[w[0].lat, w[0].lon], [w[1].lat, w[1].lon]])
            })
            .collect()
    };

    Some(TrainRoute {
        number: t.id.clone(),
        stops,
        legs,
    })
}

fn position_of(
    tt: &Timetable,
    t: &RawTrain,
    s: i64,
    now_ms: i64,
    places: &HashMap<String, (String, f64, f64)>,
) -> Option<Fix> {
    // Stopped at a scheduled stop?
    for (i, st) in t.stops.iter().enumerate() {
        let arr = st[1] as i64;
        let dep = st[2] as i64;
        if s >= arr && s <= dep {
            let sig = &tt.sigs[st[0] as usize];
            let (_, lat, lon) = *places.get(sig)?;
            let bearing = if i < t.legs.len() {
                leg_heading(tt, t.legs[i] as usize, true, places)
            } else if i > 0 {
                leg_heading(tt, t.legs[i - 1] as usize, false, places)
            } else {
                None
            };
            return Some(Fix {
                n: t.id.clone(),
                lat,
                lon,
                bearing,
                speed: Some(0.0),
                ts: now_ms,
                path: None,
                ahead: None,
                freight: true,
            });
        }
    }

    // Moving along leg i (between stops[i].dep and stops[i+1].arr)?
    for i in 0..t.legs.len() {
        let dep = t.stops[i][2] as i64;
        let arr = t.stops[i + 1][1] as i64;
        if s >= dep && s <= arr && arr > dep {
            let lid = t.legs[i] as usize;
            let (lat, lon, bearing, speed_kmh, path, ahead) =
                sample_leg(tt, lid, (s - dep) as f64, (arr - dep) as f64, t.sth, places)?;
            return Some(Fix {
                n: t.id.clone(),
                lat,
                lon,
                bearing,
                speed: Some(speed_kmh),
                ts: now_ms,
                path,
                ahead,
                freight: true,
            });
        }
    }
    None
}

type Sampled = (
    f64,
    f64,
    Option<f64>,
    f64,
    Option<Vec<LatLon>>,
    Option<Vec<LatLon>>,
);

fn sample_leg(
    tt: &Timetable,
    leg_idx: usize,
    elapsed_s: f64,
    dur_s: f64,
    sth: Option<u16>,
    places: &HashMap<String, (String, f64, f64)>,
) -> Option<Sampled> {
    ensure_leg_cached(tt, leg_idx, places);
    let cache = leg_cache().lock().unwrap_or_else(|e| e.into_inner());
    let leg = cache.get(&leg_idx)?;
    if leg.pts.len() < 2 {
        return None;
    }
    let total_m = *leg.cum.last().unwrap_or(&0.0);
    if total_m <= 1.0 {
        let p = leg.pts[0];
        return Some((p[0], p[1], None, 0.0, None, None));
    }

    let frac = (elapsed_s / dur_s).clamp(0.0, 1.0);
    let d = frac * total_m;
    let (at, bearing) = point_at(leg, d);
    let raw_kmh = (total_m / dur_s) * 3.6;
    let cap = sth.map_or(MAX_SPEED_KMH, |v| (v as f64).max(MAX_SPEED_KMH));
    let speed_kmh = raw_kmh.clamp(0.0, cap).round();
    let v_ms = speed_kmh / 3.6;

    // Small trailing rail path so curved legs stay locked on the tracks between polls.
    let prev_d = (d - v_ms * PATH_WINDOW_S).max(0.0);
    let path = if d - prev_d > 5.0 {
        Some(slice_polyline(leg, prev_d, d))
    } else {
        None
    };
    let end_d = (d + AHEAD_M).min(total_m);
    let ahead = if end_d - d > 5.0 {
        Some(slice_polyline(leg, d, end_d))
    } else {
        None
    };

    Some((at[0], at[1], bearing, speed_kmh, path, ahead))
}

fn leg_heading(
    tt: &Timetable,
    leg_idx: usize,
    at_start: bool,
    places: &HashMap<String, (String, f64, f64)>,
) -> Option<f64> {
    ensure_leg_cached(tt, leg_idx, places);
    let cache = leg_cache().lock().unwrap_or_else(|e| e.into_inner());
    let leg = cache.get(&leg_idx)?;
    let total = *leg.cum.last()?;
    if total <= 1.0 {
        return None;
    }
    let d = if at_start { 0.0 } else { total };
    point_at(leg, d).1
}

fn get_leg_pts(
    tt: &Timetable,
    leg_idx: usize,
    places: &HashMap<String, (String, f64, f64)>,
) -> Vec<LatLon> {
    ensure_leg_cached(tt, leg_idx, places);
    let cache = leg_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.get(&leg_idx).map_or_else(Vec::new, |l| l.pts.clone())
}

fn ensure_leg_cached(tt: &Timetable, leg_idx: usize, places: &HashMap<String, (String, f64, f64)>) {
    {
        let cache = leg_cache().lock().unwrap_or_else(|e| e.into_inner());
        if cache.contains_key(&leg_idx) {
            return;
        }
    }
    let seq = &tt.legs[leg_idx];
    let waypoints: Vec<(u16, LatLon)> = seq
        .iter()
        .filter_map(|&si| {
            let sig = &tt.sigs[si as usize];
            places.get(sig).map(|(_, lat, lon)| (si, [*lat, *lon]))
        })
        .collect();
    let mut pts: Vec<LatLon> = Vec::new();
    if let Some(&(mut cur_id, mut cur_pt)) = waypoints.first() {
        let last_i = waypoints.len() - 1;
        for (i, &(next_id, next_pt)) in waypoints.iter().enumerate().skip(1) {
            match rail_segment(cur_id, cur_pt, next_id, next_pt) {
                Some(seg) => {
                    if pts.is_empty() {
                        pts.extend(seg);
                    } else {
                        pts.extend(seg.into_iter().skip(1));
                    }
                    cur_id = next_id;
                    cur_pt = next_pt;
                }
                // Skip unroutable intermediate via waypoints so the line stays on the rails.
                None if i < last_i => continue,
                None => {
                    if pts.is_empty() {
                        pts.push(cur_pt);
                    }
                    pts.push(next_pt);
                    cur_id = next_id;
                    cur_pt = next_pt;
                }
            }
        }
    }
    let mut cum = Vec::with_capacity(pts.len());
    let mut acc = 0.0;
    for (i, p) in pts.iter().enumerate() {
        if i > 0 {
            acc += dist_m(pts[i - 1], *p);
        }
        cum.push(acc);
    }
    let mut cache = leg_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.entry(leg_idx).or_insert(CachedLeg { pts, cum });
}

/// Railway polyline between two adjacent stations, cached symmetrically by signature index.
fn rail_segment(a_id: u16, a: LatLon, b_id: u16, b: LatLon) -> Option<Vec<LatLon>> {
    let (key, flip) = if a_id <= b_id {
        ((a_id, b_id), false)
    } else {
        ((b_id, a_id), true)
    };
    {
        let cache = seg_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = cache.get(&key) {
            return entry.as_ref().map(|pts| {
                if flip {
                    pts.iter().copied().rev().collect()
                } else {
                    pts.clone()
                }
            });
        }
    }
    let (p0, p1) = if flip { (b, a) } else { (a, b) };
    let pts = rail_between(p0, p1);
    let mut cache = seg_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.entry(key).or_insert_with(|| pts.clone());
    pts.map(|pts| {
        if flip {
            pts.into_iter().rev().collect()
        } else {
            pts
        }
    })
}

fn point_at(leg: &CachedLeg, d: f64) -> (LatLon, Option<f64>) {
    let n = leg.pts.len();
    if n == 1 {
        return (leg.pts[0], None);
    }
    let idx = leg.cum.partition_point(|&c| c < d).clamp(1, n - 1);
    let a = leg.pts[idx - 1];
    let b = leg.pts[idx];
    let len = leg.cum[idx] - leg.cum[idx - 1];
    let f = if len > 0.0 {
        ((d - leg.cum[idx - 1]) / len).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let at = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
    let dir = (len > 1.0).then(|| heading_deg(a, b));
    (at, dir)
}

fn slice_polyline(leg: &CachedLeg, d0: f64, d1: f64) -> Vec<LatLon> {
    let n = leg.pts.len();
    let mut out = Vec::new();
    out.push(point_at(leg, d0).0);
    let start_i = leg.cum.partition_point(|&c| c <= d0);
    let end_i = leg.cum.partition_point(|&c| c < d1).min(n);
    if start_i < end_i {
        out.extend_from_slice(&leg.pts[start_i..end_i]);
    }
    out.push(point_at(leg, d1).0);
    out
}

fn dist_m(a: LatLon, b: LatLon) -> f64 {
    let cos = ((a[0] + b[0]) * std::f64::consts::PI / 360.0).cos();
    let dx = (b[1] - a[1]) * 111_320.0 * cos;
    let dy = (b[0] - a[0]) * MY;
    dx.hypot(dy)
}

fn heading_deg(a: LatLon, b: LatLon) -> f64 {
    let cos = ((a[0] + b[0]) * std::f64::consts::PI / 360.0).cos();
    let deg = ((b[1] - a[1]) * cos).atan2(b[0] - a[0]).to_degrees();
    (deg + 360.0) % 360.0
}

/// Convert `Utc` to Europe/Stockholm local `(NaiveDate, seconds_since_midnight, offset_hours)`.
/// Uses the EU DST rule: CEST (+02:00) from last Sunday of March 01:00 UTC to last Sunday of October 01:00 UTC.
fn stockholm_local(utc: DateTime<Utc>) -> (NaiveDate, i64, i32) {
    let off_h = stockholm_offset_hours(utc);
    let local = utc + Duration::hours(off_h as i64);
    let t = local.time();
    let sec = t.hour_sec();
    (local.date_naive(), sec, off_h)
}

trait TimeSec {
    fn hour_sec(&self) -> i64;
}
impl TimeSec for NaiveTime {
    fn hour_sec(&self) -> i64 {
        use chrono::Timelike;
        self.hour() as i64 * 3600 + self.minute() as i64 * 60 + self.second() as i64
    }
}

fn last_sunday(year: i32, month: u32) -> NaiveDate {
    let last_day = if month == 12 {
        NaiveDate::from_ymd_opt(year + 1, 1, 1).unwrap() - Duration::days(1)
    } else {
        NaiveDate::from_ymd_opt(year, month + 1, 1).unwrap() - Duration::days(1)
    };
    let back = match last_day.weekday() {
        Weekday::Sun => 0,
        Weekday::Mon => 1,
        Weekday::Tue => 2,
        Weekday::Wed => 3,
        Weekday::Thu => 4,
        Weekday::Fri => 5,
        Weekday::Sat => 6,
    };
    last_day - Duration::days(back)
}

fn stockholm_offset_hours(utc: DateTime<Utc>) -> i32 {
    let year = utc.year();
    let dst_start = Utc.from_utc_datetime(&last_sunday(year, 3).and_hms_opt(1, 0, 0).unwrap());
    let dst_end = Utc.from_utc_datetime(&last_sunday(year, 10).and_hms_opt(1, 0, 0).unwrap());
    if utc >= dst_start && utc < dst_end {
        2
    } else {
        1
    }
}

fn format_stockholm_iso(dep_date: NaiveDate, sec_from_dep_midnight: i64) -> String {
    let days = sec_from_dep_midnight.div_euclid(86_400);
    let rem = sec_from_dep_midnight.rem_euclid(86_400);
    let date = dep_date + Duration::days(days);
    let h = rem / 3600;
    let m = (rem % 3600) / 60;
    let s = rem % 60;
    let naive = date.and_hms_opt(h as u32, m as u32, s as u32).unwrap();
    // Approximate offset by checking UTC-1h against DST boundaries
    let approx_utc = Utc.from_utc_datetime(&naive) - Duration::hours(1);
    let off_h = stockholm_offset_hours(approx_utc);
    let offset = FixedOffset::east_opt(off_h * 3600).unwrap();
    offset.from_local_datetime(&naive).earliest().map_or_else(
        || format!("{date}T{h:02}:{m:02}:{s:02}+0{off_h}:00"),
        |dt| dt.to_rfc3339(),
    )
}

/// Minimal standard base64 decoder (for the 46-byte T27 day bitsets).
fn decode_b64(input: &str) -> Vec<u8> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u8;
    for b in input.bytes() {
        let Some(v) = val(b) else {
            continue;
        };
        buf = (buf << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_timetable_and_finds_active_freight_trains() {
        let tt = timetable();
        assert!(tt.trains.len() > 5_000);
        assert!(tt.ops.contains(&"Green Cargo".to_string()));
        assert!(tt.ops.contains(&"LKAB Malmtrafik".to_string()));

        // Sun 2026-12-13 18:45 CET = 17:45 UTC
        let now = Utc.with_ymd_and_hms(2026, 12, 13, 17, 45, 0).unwrap();
        let active = active_runs(tt, now, 0, 0);
        assert!(
            active.len() >= 30,
            "expected >=30 active freight trains, got {}",
            active.len()
        );
    }

    #[test]
    fn stockholm_dst_transitions() {
        // Winter: 2026-12-13 -> CET (+1)
        assert_eq!(
            stockholm_offset_hours(Utc.with_ymd_and_hms(2026, 12, 13, 12, 0, 0).unwrap()),
            1
        );
        // Summer: 2027-07-15 -> CEST (+2)
        assert_eq!(
            stockholm_offset_hours(Utc.with_ymd_and_hms(2027, 7, 15, 12, 0, 0).unwrap()),
            2
        );
        // Last Sunday of March 2027 is March 28
        assert_eq!(
            last_sunday(2027, 3),
            NaiveDate::from_ymd_opt(2027, 3, 28).unwrap()
        );
        assert_eq!(
            stockholm_offset_hours(Utc.with_ymd_and_hms(2027, 3, 28, 0, 59, 0).unwrap()),
            1
        );
        assert_eq!(
            stockholm_offset_hours(Utc.with_ymd_and_hms(2027, 3, 28, 1, 0, 0).unwrap()),
            2
        );
        // Last Sunday of October 2027 is October 31
        assert_eq!(
            last_sunday(2027, 10),
            NaiveDate::from_ymd_opt(2027, 10, 31).unwrap()
        );
        assert_eq!(
            stockholm_offset_hours(Utc.with_ymd_and_hms(2027, 10, 31, 0, 59, 0).unwrap()),
            2
        );
        assert_eq!(
            stockholm_offset_hours(Utc.with_ymd_and_hms(2027, 10, 31, 1, 0, 0).unwrap()),
            1
        );
    }

    #[test]
    fn builds_fix_and_route_for_real_freight_train() {
        // LKAB 9982 runs daily 261213-270516: Svv 08:22 -> Kmb 09:33 (CET = 07:22..08:33 UTC)
        let mut places = HashMap::new();
        places.insert("Svv".into(), ("Svappavaara".into(), 67.646, 21.050));
        places.insert("Kmb".into(), ("Kiruna malmbangård".into(), 67.855, 20.200));
        let mut names = HashMap::new();
        names.insert("Svv".into(), "Svappavaara".into());
        names.insert("Kmb".into(), "Kiruna".into());
        let now = Utc.with_ymd_and_hms(2026, 12, 13, 8, 0, 0).unwrap(); // 09:00 CET
        assert!(has_run("9982", now));

        let info_list = infos(&names, &HashSet::new(), now);
        let lkab = info_list
            .iter()
            .find(|t| t.number == "9982")
            .expect("9982 in infos");
        assert!(lkab.freight);
        assert_eq!(lkab.owner, "LKAB Malmtrafik");
        assert_eq!(lkab.from, "Svappavaara");
        assert_eq!(lkab.to, "Kiruna");
        assert_eq!(lkab.loco.as_deref(), Some("IORE"));
        assert_eq!(lkab.length_m, Some(701));
        assert_eq!(lkab.weight_t, Some(8160));
        assert_eq!(lkab.max_speed, Some(60));

        // Passenger numbers in `skip` are excluded
        let skip = HashSet::from(["9982".to_string()]);
        assert!(!infos(&names, &skip, now).iter().any(|t| t.number == "9982"));

        let fix_list = fixes(&places, &HashSet::new(), now);
        let f = fix_list
            .iter()
            .find(|f| f.n == "9982")
            .expect("9982 in fixes");
        assert!(f.freight);
        assert!(f.speed.is_some_and(|v| v > 10.0));
        assert!(f.bearing.is_some());
        assert!(f.ahead.as_ref().is_some_and(|a| a.len() >= 2));

        let r = route("9982", &places, now).expect("route for 9982");
        assert_eq!(r.number, "9982");
        assert_eq!(r.stops.len(), 2);
        assert!(r.stops[0].passed);
        assert!(!r.stops[1].passed);
        assert_eq!(r.legs.len(), 1);
        assert!(r.legs[0].len() >= 2);
    }

    #[test]
    fn handles_overnight_freight_runs_after_midnight() {
        let tt = timetable();
        // Monday 2026-12-14 02:00 CET = 01:00 UTC (includes trains that departed Sunday evening)
        let now = Utc.with_ymd_and_hms(2026, 12, 14, 1, 0, 0).unwrap();
        let active = active_runs(tt, now, 0, 0);
        let overnight = active.iter().filter(|(_, _, s)| *s >= 86_400).count();
        assert!(
            overnight > 0,
            "expected overnight trains active at 02:00 CET"
        );
    }

    #[test]
    fn splits_round_trip_shuttles_into_one_way_trips() {
        let tt = timetable();
        // No trip should start and end at the same station anymore
        for t in &tt.trains {
            assert_ne!(
                t.stops.first().unwrap()[0],
                t.stops.last().unwrap()[0],
                "train {} still starts and ends at the same station",
                t.id
            );
        }
        // LKABKMB (Kmb 17:15 -> Pii 18:08, dwell 3h20m, Pii 21:28 -> Kmb 22:29)
        let mut names = HashMap::new();
        names.insert("Kmb".into(), "Kiruna".into());
        names.insert("Pii".into(), "Pitkäjärvi".into());

        // 17:40 CET = 16:40 UTC -> outbound Kiruna -> Pitkäjärvi
        let outbound = Utc.with_ymd_and_hms(2026, 12, 13, 16, 40, 0).unwrap();
        let out_info = infos(&names, &HashSet::new(), outbound)
            .into_iter()
            .find(|t| t.number == "LKABKMB")
            .expect("LKABKMB outbound");
        assert_eq!(
            (out_info.from.as_str(), out_info.to.as_str()),
            ("Kiruna", "Pitkäjärvi")
        );

        // 19:30 CET = 18:30 UTC -> parked loading at mine, not shown on map
        let parked = Utc.with_ymd_and_hms(2026, 12, 13, 18, 30, 0).unwrap();
        assert!(
            !active_runs(tt, parked, 0, 0)
                .iter()
                .any(|&(i, _, _)| tt.trains[i].id == "LKABKMB")
        );

        // 21:50 CET = 20:50 UTC -> return Pitkäjärvi -> Kiruna
        let ret = Utc.with_ymd_and_hms(2026, 12, 13, 20, 50, 0).unwrap();
        let ret_info = infos(&names, &HashSet::new(), ret)
            .into_iter()
            .find(|t| t.number == "LKABKMB")
            .expect("LKABKMB return");
        assert_eq!(
            (ret_info.from.as_str(), ret_info.to.as_str()),
            ("Pitkäjärvi", "Kiruna")
        );
    }
}
