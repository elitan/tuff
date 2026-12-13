//! Trafikverket's open API (https://data.trafikverket.se): stations, timetable
//! announcements and live train positions. Queries are XML, answers JSON.

use std::collections::HashMap;
use std::time::Duration;

use anyhow::{Context, anyhow, bail};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::Value;

use super::types::{BoardRow, StopTime, TrainInfo};

const API_URL: &str = "https://api.trafikinfo.trafikverket.se/v2/data.json";

#[derive(Clone)]
pub struct Trafikverket {
    http: reqwest::Client,
    key: Option<String>,
}

/// A station as Trafikverket describes it.
pub struct RawStation {
    pub sig: String,
    pub name: String,
    pub short_name: String,
    pub advertised: bool,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
}

/// An ongoing disruption as Trafikverket describes it (OperativeEvent).
#[derive(Debug, Clone, PartialEq)]
pub struct RawDisruption {
    pub id: String,
    pub reason: String,
    pub header: Option<String>,
    pub description: Option<String>,
    pub start: DateTime<Utc>,
    /// When the traffic impact in force is expected to end.
    pub end: Option<DateTime<Utc>>,
    pub lat: f64,
    pub lon: f64,
    /// Where it is: a place, or a stretch from one place to another (location signatures).
    pub sections: Vec<(String, Option<String>)>,
}

/// One GPS fix from the position feed.
#[derive(Debug, Clone, PartialEq)]
pub struct RawFix {
    pub train: String,
    pub lat: f64,
    pub lon: f64,
    pub bearing: Option<f64>,
    pub speed: Option<f64>,
    pub ts: i64,
}

impl Trafikverket {
    pub fn new(http: reqwest::Client, key: Option<String>) -> Self {
        Self { http, key }
    }

    async fn query(&self, xml: &str) -> anyhow::Result<Value> {
        let key = self
            .key
            .as_deref()
            .ok_or_else(|| anyhow!("TRAFIKVERKET_API_KEY is not set (see .env.example)"))?;
        let body = format!(
            r#"<REQUEST><LOGIN authenticationkey="{}"/>{xml}</REQUEST>"#,
            xml_attr(key)
        );
        let res = self
            .http
            .post(API_URL)
            .header("Content-Type", "text/xml")
            .body(body)
            .timeout(Duration::from_secs(60))
            .send()
            .await?;
        let status = res.status();
        if !status.is_success() {
            let text = res.text().await.unwrap_or_default();
            bail!(
                "Trafikverket HTTP {status}: {}",
                text.chars().take(300).collect::<String>()
            );
        }
        let mut json: Value = res.json().await?;
        let first = json["RESPONSE"]["RESULT"][0].take();
        if let Some(err) = first.get("ERROR") {
            bail!("Trafikverket: {err}");
        }
        Ok(first)
    }

    /// Every station (passenger or not: timetables name them all).
    pub async fn stations(&self) -> anyhow::Result<Vec<RawStation>> {
        let res = self
            .query(
                r#"<QUERY objecttype="TrainStation" namespace="rail.infrastructure" schemaversion="1.5">
                <INCLUDE>LocationSignature</INCLUDE><INCLUDE>AdvertisedShortLocationName</INCLUDE>
                <INCLUDE>AdvertisedLocationName</INCLUDE><INCLUDE>Advertised</INCLUDE><INCLUDE>Geometry.WGS84</INCLUDE></QUERY>"#,
            )
            .await?;
        let list = res["TrainStation"].as_array().context("TrainStation")?;
        Ok(list
            .iter()
            .filter_map(|s| {
                let sig = s["LocationSignature"].as_str()?.to_string();
                let long = s["AdvertisedLocationName"].as_str();
                let short = s["AdvertisedShortLocationName"].as_str();
                let p = point(s["Geometry"]["WGS84"].as_str());
                Some(RawStation {
                    name: long.or(short).unwrap_or(&sig).to_string(),
                    short_name: short.or(long).unwrap_or(&sig).to_string(),
                    advertised: s["Advertised"].as_bool().unwrap_or(false),
                    lat: p.map(|p| p.0),
                    lon: p.map(|p| p.1),
                    sig,
                })
            })
            .collect())
    }

    /// Advertised trains with a stop between 2 h ago and 1 h from now, by train number.
    /// `names` maps location signatures to short names.
    pub async fn trains(&self, names: &HashMap<String, String>) -> anyhow::Result<Vec<TrainInfo>> {
        let res = self
            .query(
                r#"<QUERY objecttype="TrainAnnouncement" schemaversion="1.9" limit="200000">
                <FILTER><EQ name="Advertised" value="true"/>
                  <GT name="AdvertisedTimeAtLocation" value="$dateadd(-0.02:00:00)"/>
                  <LT name="AdvertisedTimeAtLocation" value="$dateadd(0.01:00:00)"/></FILTER>
                <INCLUDE>AdvertisedTrainIdent</INCLUDE><INCLUDE>ToLocation</INCLUDE><INCLUDE>FromLocation</INCLUDE>
                <INCLUDE>InformationOwner</INCLUDE><INCLUDE>ProductInformation</INCLUDE>
                <INCLUDE>AdvertisedTimeAtLocation</INCLUDE><INCLUDE>EstimatedTimeAtLocation</INCLUDE>
                <INCLUDE>TimeAtLocation</INCLUDE><INCLUDE>Canceled</INCLUDE></QUERY>"#,
            )
            .await?;
        let name = |l: &Value| match l[0]["LocationName"].as_str() {
            Some(sig) => names.get(sig).cloned().unwrap_or_else(|| sig.to_string()),
            None => "?".to_string(),
        };
        let list = res["TrainAnnouncement"]
            .as_array()
            .context("TrainAnnouncement")?;
        let late = delays(list);
        let mut seen = HashMap::new();
        for a in list {
            let Some(number) = a["AdvertisedTrainIdent"].as_str() else {
                continue;
            };
            seen.entry(number.to_string()).or_insert_with(|| {
                let owner = a["InformationOwner"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                TrainInfo {
                    number: number.to_string(),
                    from: name(&a["FromLocation"]),
                    to: name(&a["ToLocation"]),
                    product: a["ProductInformation"][0]["Description"]
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| {
                            if owner.is_empty() {
                                "Tåg".into()
                            } else {
                                owner.clone()
                            }
                        }),
                    owner,
                    freight: false,
                    loco: None,
                    length_m: None,
                    weight_t: None,
                    max_speed: None,
                    delay_min: late.get(number).copied(),
                }
            });
        }
        Ok(seen.into_values().collect())
    }

    /// Railway disruptions going on right now, with a traffic impact in force.
    pub async fn disruptions(&self) -> anyhow::Result<Vec<RawDisruption>> {
        let res = self
            .query(
                r#"<QUERY objecttype="OperativeEvent" namespace="ols.open" schemaversion="1" limit="500">
                <FILTER><EQ name="EventState" value="1"/><EQ name="Deleted" value="false"/></FILTER></QUERY>"#,
            )
            .await?;
        let list = res["OperativeEvent"].as_array().context("OperativeEvent")?;
        Ok(disruptions(list, Utc::now()))
    }

    /// A train's timetable today, in order: one entry per place, with arrival and departure.
    pub async fn calls(&self, number: &str) -> anyhow::Result<Vec<RawCall>> {
        let xml = format!(
            r#"<QUERY objecttype="TrainAnnouncement" schemaversion="1.9" orderby="AdvertisedTimeAtLocation" limit="2000">
            <FILTER><EQ name="AdvertisedTrainIdent" value="{}"/>
              <GT name="AdvertisedTimeAtLocation" value="$dateadd(-0.14:00:00)"/>
              <LT name="AdvertisedTimeAtLocation" value="$dateadd(0.14:00:00)"/></FILTER>
            <INCLUDE>LocationSignature</INCLUDE><INCLUDE>ActivityType</INCLUDE><INCLUDE>Advertised</INCLUDE>
            <INCLUDE>AdvertisedTimeAtLocation</INCLUDE><INCLUDE>EstimatedTimeAtLocation</INCLUDE><INCLUDE>TimeAtLocation</INCLUDE>
            <INCLUDE>TrackAtLocation</INCLUDE><INCLUDE>Canceled</INCLUDE><INCLUDE>ScheduledDepartureDateTime</INCLUDE></QUERY>"#,
            xml_attr(number)
        );
        let res = self.query(&xml).await?;
        let list = res["TrainAnnouncement"]
            .as_array()
            .context("TrainAnnouncement")?;
        Ok(calls(list, Utc::now().timestamp_millis()))
    }

    /// Departures and arrivals at a station: 30 min back to 6 h ahead.
    pub async fn board(
        &self,
        sig: &str,
        names: &HashMap<String, String>,
    ) -> anyhow::Result<(Vec<BoardRow>, Vec<BoardRow>)> {
        let xml = format!(
            r#"<QUERY objecttype="TrainAnnouncement" schemaversion="1.9" orderby="AdvertisedTimeAtLocation" limit="400">
            <FILTER><EQ name="LocationSignature" value="{}"/><EQ name="Advertised" value="true"/>
              <GT name="AdvertisedTimeAtLocation" value="$dateadd(-0.00:30:00)"/>
              <LT name="AdvertisedTimeAtLocation" value="$dateadd(0.06:00:00)"/></FILTER>
            <INCLUDE>ActivityId</INCLUDE><INCLUDE>ActivityType</INCLUDE><INCLUDE>AdvertisedTrainIdent</INCLUDE>
            <INCLUDE>AdvertisedTimeAtLocation</INCLUDE><INCLUDE>EstimatedTimeAtLocation</INCLUDE><INCLUDE>TimeAtLocation</INCLUDE>
            <INCLUDE>TrackAtLocation</INCLUDE><INCLUDE>Canceled</INCLUDE><INCLUDE>Deviation</INCLUDE>
            <INCLUDE>ToLocation</INCLUDE><INCLUDE>FromLocation</INCLUDE><INCLUDE>ViaToLocation</INCLUDE><INCLUDE>ViaFromLocation</INCLUDE>
            <INCLUDE>ProductInformation</INCLUDE><INCLUDE>InformationOwner</INCLUDE><INCLUDE>TypeOfTraffic</INCLUDE></QUERY>"#,
            xml_attr(sig)
        );
        let res = self.query(&xml).await?;
        let nm = |s: &str| names.get(s).cloned().unwrap_or_else(|| s.to_string());
        let ordered = |l: &Value| {
            let mut v: Vec<(i64, String)> = l
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|x| {
                    Some((
                        x["Order"].as_i64().unwrap_or(0),
                        nm(x["LocationName"].as_str()?),
                    ))
                })
                .collect();
            v.sort_by_key(|x| x.0);
            v.into_iter().map(|x| x.1).collect::<Vec<_>>()
        };
        let now = Utc::now().timestamp_millis();
        let recent = now - 3 * 60_000; // keep trains that left in the last few minutes, greyed out
        let (mut departures, mut arrivals) = (Vec::new(), Vec::new());
        for a in res["TrainAnnouncement"]
            .as_array()
            .context("TrainAnnouncement")?
        {
            let dep = a["ActivityType"].as_str() == Some("Avgang");
            let time = a["AdvertisedTimeAtLocation"].as_str().unwrap_or_default();
            let estimated = a["EstimatedTimeAtLocation"].as_str();
            let actual = a["TimeAtLocation"].as_str();
            if actual.and_then(millis).is_some_and(|t| t < recent) {
                continue;
            }
            // no report at all long after its time (typically replacement buses): it's gone
            if actual.is_none()
                && millis(estimated.unwrap_or(time)).is_some_and(|t| t < now - 10 * 60_000)
            {
                continue;
            }
            let (place, via) = if dep {
                (ordered(&a["ToLocation"]), ordered(&a["ViaToLocation"]))
            } else {
                (ordered(&a["FromLocation"]), ordered(&a["ViaFromLocation"]))
            };
            let owner = a["InformationOwner"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let row = BoardRow {
                id: a["ActivityId"].as_str().unwrap_or_default().to_string(),
                train: a["AdvertisedTrainIdent"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
                product: a["ProductInformation"][0]["Description"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| owner.clone()),
                owner,
                time: time.to_string(),
                estimated: estimated.map(str::to_string),
                actual: actual.map(str::to_string),
                track: a["TrackAtLocation"]
                    .as_str()
                    .filter(|t| *t != "x")
                    .map(str::to_string),
                canceled: a["Canceled"].as_bool().unwrap_or(false),
                place: if place.is_empty() {
                    "?".into()
                } else {
                    place.join(", ")
                },
                via: via.into_iter().take(3).collect(),
                notes: a["Deviation"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|d| d["Description"].as_str().map(str::to_string))
                    .collect(),
                bus: a["TypeOfTraffic"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|t| {
                        t["Description"]
                            .as_str()
                            .is_some_and(|d| d.to_lowercase().contains("buss"))
                    }),
            };
            if dep {
                departures.push(row)
            } else {
                arrivals.push(row)
            }
        }
        departures.truncate(60);
        arrivals.truncate(60);
        Ok((departures, arrivals))
    }

    /// Every train's fixes since `since`, plus the URL of the live stream that follows.
    pub async fn position_stream(
        &self,
        since: DateTime<Utc>,
    ) -> anyhow::Result<(Vec<RawFix>, String)> {
        // ($dateadd isn't allowed together with sseurl, so use an absolute time)
        let xml = format!(
            r#"<QUERY objecttype="TrainPosition" namespace="järnväg.trafikinfo" schemaversion="1.1" sseurl="true">
            <FILTER><GT name="TimeStamp" value="{}"/></FILTER></QUERY>"#,
            since.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        );
        let res = self.query(&xml).await?;
        let url = res["INFO"]["SSEURL"]
            .as_str()
            .context("no SSEURL")?
            .to_string();
        Ok((fixes(&res), url))
    }

    /// Open the live position stream (server-sent events).
    pub async fn open_stream(&self, url: &str) -> anyhow::Result<reqwest::Response> {
        let res = self
            .http
            .get(url)
            .header("Accept", "text/event-stream")
            .send()
            .await?;
        if !res.status().is_success() {
            bail!("position stream HTTP {}", res.status());
        }
        Ok(res)
    }
}

/// Fixes in one query result or stream event (`{ "TrainPosition": [...] }`).
pub fn fixes(result: &Value) -> Vec<RawFix> {
    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Raw {
        train: Option<RawTrain>,
        position: Option<RawPoint>,
        bearing: Option<f64>,
        speed: Option<f64>,
        time_stamp: Option<String>,
        #[serde(default)]
        deleted: bool,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct RawTrain {
        advertised_train_number: Option<String>,
    }
    #[derive(Deserialize)]
    struct RawPoint {
        #[serde(rename = "WGS84")]
        wgs84: Option<String>,
    }
    result["TrainPosition"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| {
            let r: Raw = serde_json::from_value(v.clone()).ok()?;
            if r.deleted {
                return None;
            }
            let (lat, lon) = point(r.position?.wgs84.as_deref())?;
            Some(RawFix {
                train: r.train?.advertised_train_number?,
                lat,
                lon,
                bearing: r.bearing,
                speed: r.speed,
                ts: millis(r.time_stamp.as_deref()?)?,
            })
        })
        .collect()
}

/// Stream events: `data:` lines, blocks separated by a blank line (upstream uses CRLF).
#[derive(Default)]
pub struct SseParser {
    buf: String,
}

impl SseParser {
    /// Feed a chunk; returns the data of every complete event.
    pub fn push(&mut self, chunk: &str) -> Vec<String> {
        self.buf
            .push_str(&chunk.replace("\r\n", "\n").replace('\r', "\n"));
        let mut out = Vec::new();
        while let Some(i) = self.buf.find("\n\n") {
            let block: String = self.buf.drain(..i + 2).collect();
            let data: String = block
                .lines()
                .filter_map(|l| l.strip_prefix("data:"))
                .collect::<Vec<_>>()
                .join("");
            if !data.is_empty() {
                out.push(data);
            }
        }
        out
    }
}

/// "POINT (18.05 59.33)" -> (lat, lon)
fn point(wkt: Option<&str>) -> Option<(f64, f64)> {
    let inner = wkt?.split_once('(')?.1.split_once(')')?.0;
    let mut it = inner.split_whitespace().map(|v| v.parse::<f64>());
    let (lon, lat) = (it.next()?.ok()?, it.next()?.ok()?);
    Some((lat, lon))
}

fn millis(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|t| t.timestamp_millis())
}

fn utc(v: &Value) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(v.as_str()?)
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

/// Minutes late per train: the forecast for its next stop if there is one, else how late its
/// latest report was (0: on time). Trains with nothing reported or forecast aren't included.
fn delays(list: &[Value]) -> HashMap<String, i32> {
    #[derive(Default)]
    struct Seen {
        /// (timetable time, minutes late) of the latest stop with a report.
        reported: Option<(i64, i64)>,
        /// (timetable time, minutes late) of stops without a report that have a forecast.
        forecasts: Vec<(i64, i64)>,
    }
    let mut seen: HashMap<&str, Seen> = HashMap::new();
    for a in list {
        if a["Canceled"].as_bool() == Some(true) {
            continue;
        }
        let (Some(number), Some(planned)) = (
            a["AdvertisedTrainIdent"].as_str(),
            a["AdvertisedTimeAtLocation"].as_str().and_then(millis),
        ) else {
            continue;
        };
        let late = |t: i64| ((t - planned) as f64 / 60_000.0).round() as i64;
        let s = seen.entry(number).or_default();
        if let Some(t) = a["TimeAtLocation"].as_str().and_then(millis) {
            if s.reported.is_none_or(|r| planned > r.0) {
                s.reported = Some((planned, late(t)));
            }
        } else if let Some(t) = a["EstimatedTimeAtLocation"].as_str().and_then(millis) {
            s.forecasts.push((planned, late(t)));
        }
    }
    seen.into_iter()
        .filter_map(|(number, s)| {
            // a forecast for a stop the train has already left is out of date
            let forecast = s
                .forecasts
                .into_iter()
                .filter(|(p, _)| s.reported.is_none_or(|r| *p >= r.0))
                .min_by_key(|(p, _)| *p);
            let (_, late) = forecast.or(s.reported)?;
            Some((number.to_string(), late.clamp(0, 999) as i32))
        })
        .collect()
}

/// Operative events that are railway disruptions with a traffic impact in force at `now`.
fn disruptions(list: &[Value], now: DateTime<Utc>) -> Vec<RawDisruption> {
    list.iter()
        .filter_map(|e| {
            // state 1: ongoing; traffic type 0: railway (2 is road)
            if e["Deleted"].as_bool() == Some(true)
                || e["EventState"].as_i64() != Some(1)
                || e["EventTrafficType"].as_i64().unwrap_or(0) != 0
            {
                return None;
            }
            let start = utc(&e["StartDateTime"])?;
            if start > now {
                return None;
            }
            // The impact in force now, ending last. Without one the event is planned work
            // that hasn't begun, or an internal note with nothing for travellers.
            let (end, impact) = e["TrafficImpact"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|t| {
                    let (from, to) = (utc(&t["StartDateTime"])?, utc(&t["EndDateTime"])?);
                    (from <= now && to > now).then_some((to, t))
                })
                .max_by_key(|(to, _)| *to)?;
            let text = |k: &str| {
                impact["PublicMessage"][k]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            };
            let (lat, lon) = point_sweden(e["Geometry"]["WGS84"].as_str())?;
            let sections = e["EventSection"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|s| {
                    let from = s["FromLocation"]["Signature"].as_str()?.to_string();
                    let to = s["ToLocation"]["Signature"]
                        .as_str()
                        .filter(|t| *t != from)
                        .map(str::to_string);
                    Some((from, to))
                })
                .collect();
            Some(RawDisruption {
                id: e["OperativeEventId"].as_str()?.to_string(),
                reason: e["EventType"]["Description"]
                    .as_str()
                    .unwrap_or("Störning")
                    .to_string(),
                header: text("Header"),
                description: text("Description"),
                start,
                end: Some(end),
                lat,
                lon,
                sections,
            })
        })
        .collect()
}

/// "POINT (a b)" in Sweden -> (lat, lon), whichever way round it is written: OperativeEvent
/// writes latitude first, the rest of the API longitude first. In Sweden the latitude
/// (55–69) is always the larger number (longitude is 11–24).
fn point_sweden(wkt: Option<&str>) -> Option<(f64, f64)> {
    let (a, b) = point(wkt)?;
    Some((a.max(b), a.min(b)))
}

/// One place in a train's timetable.
#[derive(Debug, Clone)]
pub struct RawCall {
    pub sig: String,
    pub advertised: bool,
    pub arrival: Option<StopTime>,
    pub departure: Option<StopTime>,
    pub track: Option<String>,
    pub canceled: bool,
}

/// Turn a train's announcements into its timetable. A train number runs again each day, so
/// keep the run (ScheduledDepartureDateTime) under way at `now`, or the nearest one.
fn calls(list: &[Value], now: i64) -> Vec<RawCall> {
    let time = |a: &Value| a["AdvertisedTimeAtLocation"].as_str().and_then(millis);
    let mut runs: HashMap<&str, (i64, i64)> = HashMap::new();
    for a in list {
        let (Some(run), Some(t)) = (a["ScheduledDepartureDateTime"].as_str(), time(a)) else {
            continue;
        };
        let r = runs.entry(run).or_insert((t, t));
        r.0 = r.0.min(t);
        r.1 = r.1.max(t);
    }
    let off = |(a, b): (i64, i64)| if now < a { a - now } else { (now - b).max(0) };
    let Some(run) = runs.iter().min_by_key(|(_, r)| off(**r)).map(|(k, _)| *k) else {
        return vec![];
    };
    let mut rows: Vec<&Value> = list
        .iter()
        .filter(|a| a["ScheduledDepartureDateTime"].as_str() == Some(run) && time(a).is_some())
        .collect();
    // in time order; at the same minute, the arrival before the departure
    rows.sort_by_key(|a| (time(a), a["ActivityType"].as_str() == Some("Avgang")));
    let mut out: Vec<RawCall> = Vec::new();
    for a in rows {
        let Some(sig) = a["LocationSignature"].as_str() else {
            continue;
        };
        let st = StopTime {
            time: a["AdvertisedTimeAtLocation"]
                .as_str()
                .unwrap_or_default()
                .to_string(),
            estimated: a["EstimatedTimeAtLocation"].as_str().map(str::to_string),
            actual: a["TimeAtLocation"].as_str().map(str::to_string),
        };
        let dep = a["ActivityType"].as_str() == Some("Avgang");
        // a departure from the place it just arrived at belongs to the same call
        if dep
            && let Some(last) = out.last_mut()
            && last.sig == sig
            && last.departure.is_none()
        {
            last.departure = Some(st);
            last.advertised |= a["Advertised"].as_bool().unwrap_or(false);
            continue;
        }
        out.push(RawCall {
            sig: sig.to_string(),
            advertised: a["Advertised"].as_bool().unwrap_or(false),
            arrival: (!dep).then(|| st.clone()),
            departure: dep.then_some(st),
            track: a["TrackAtLocation"]
                .as_str()
                .filter(|t| *t != "x" && !t.is_empty())
                .map(str::to_string),
            canceled: a["Canceled"].as_bool().unwrap_or(false),
        });
    }
    out
}

/// Escape a value for an XML attribute.
fn xml_attr(v: &str) -> String {
    v.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timetable_keeps_todays_run_and_joins_arrival_and_departure() {
        let a = |run: &str, sig: &str, kind: &str, t: &str, adv: bool| {
            serde_json::json!({"ScheduledDepartureDateTime": run, "LocationSignature": sig,
              "ActivityType": kind, "AdvertisedTimeAtLocation": t, "Advertised": adv})
        };
        let list = vec![
            // yesterday's run of the same number
            a(
                "2026-11-16T00:00:00+01:00",
                "Cst",
                "Avgang",
                "2026-11-16T10:00:00+01:00",
                true,
            ),
            a(
                "2026-11-17T00:00:00+01:00",
                "U",
                "Ankomst",
                "2026-11-17T10:40:00+01:00",
                true,
            ),
            a(
                "2026-11-17T00:00:00+01:00",
                "Cst",
                "Avgang",
                "2026-11-17T10:00:00+01:00",
                true,
            ),
            a(
                "2026-11-17T00:00:00+01:00",
                "Sod",
                "Avgang",
                "2026-11-17T10:20:00+01:00",
                false,
            ),
            a(
                "2026-11-17T00:00:00+01:00",
                "Sod",
                "Ankomst",
                "2026-11-17T10:20:00+01:00",
                false,
            ),
            a(
                "2026-11-17T00:00:00+01:00",
                "Kn",
                "Ankomst",
                "2026-11-17T10:10:00+01:00",
                true,
            ),
            a(
                "2026-11-17T00:00:00+01:00",
                "Kn",
                "Avgang",
                "2026-11-17T10:12:00+01:00",
                true,
            ),
        ];
        let now = millis("2026-11-17T10:15:00+01:00").unwrap();
        let c = calls(&list, now);
        let sigs: Vec<_> = c.iter().map(|c| c.sig.as_str()).collect();
        assert_eq!(sigs, ["Cst", "Kn", "Sod", "U"]);
        assert!(c[0].arrival.is_none() && c[0].departure.is_some());
        assert!(c[1].arrival.is_some() && c[1].departure.is_some());
        assert!(c[2].arrival.is_some() && c[2].departure.is_some() && !c[2].advertised);
        assert!(c[3].departure.is_none());
    }

    #[test]
    fn parses_points_and_fixes() {
        assert_eq!(
            point(Some("POINT (18.0575 59.3303)")),
            Some((59.3303, 18.0575))
        );
        assert_eq!(point(Some("nonsense")), None);
        let v = serde_json::json!({ "TrainPosition": [
            { "Train": { "AdvertisedTrainNumber": "523" }, "Position": { "WGS84": "POINT (18.05 59.33)" },
              "Bearing": 90, "Speed": 120, "TimeStamp": "2026-11-16T10:00:00.000+01:00" },
            { "Train": { "AdvertisedTrainNumber": "9" }, "Position": { "WGS84": "POINT (18 59)" },
              "TimeStamp": "2026-11-16T10:00:00+01:00", "Deleted": true },
        ]});
        let f = fixes(&v);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].train, "523");
        assert_eq!(
            (f[0].lat, f[0].lon, f[0].speed),
            (59.33, 18.05, Some(120.0))
        );
        assert_eq!(f[0].ts, 1_794_819_600_000);
    }

    #[test]
    fn delay_is_the_next_forecast_or_else_the_latest_report() {
        let a = |n: &str, planned: &str, actual: Option<&str>, est: Option<&str>| {
            serde_json::json!({"AdvertisedTrainIdent": n,
              "AdvertisedTimeAtLocation": format!("2026-12-13T{planned}:00+01:00"),
              "TimeAtLocation": actual.map(|t| format!("2026-12-13T{t}:00+01:00")),
              "EstimatedTimeAtLocation": est.map(|t| format!("2026-12-13T{t}:00+01:00"))})
        };
        let mut canceled = a("9", "10:00", None, Some("10:30"));
        canceled["Canceled"] = true.into();
        let d = delays(&[
            // left 3 min late, now forecast 7 min late at the next stop
            a("1", "10:00", Some("10:03"), None),
            a("1", "10:30", None, Some("10:37")),
            a("1", "11:00", None, Some("11:05")),
            // no forecast: the latest report counts (on time, a minute early is 0)
            a("2", "10:00", Some("10:04"), None),
            a("2", "10:20", Some("10:19"), None),
            // a forecast for a stop it has already left is ignored
            a("3", "10:00", None, Some("10:09")),
            a("3", "10:20", Some("10:22"), None),
            // a stale forecast at an earlier stop must not shadow the next stop's forecast
            a("5", "10:00", None, Some("10:09")),
            a("5", "10:20", Some("10:22"), None),
            a("5", "10:30", None, Some("10:37")),
            // not started and nothing forecast: unknown
            a("4", "12:00", None, None),
            canceled,
        ]);
        assert_eq!(d.get("1"), Some(&7));
        assert_eq!(d.get("2"), Some(&0));
        assert_eq!(d.get("3"), Some(&2));
        assert_eq!(d.get("5"), Some(&7));
        assert_eq!(d.get("4"), None);
        assert_eq!(d.get("9"), None);
    }

    #[test]
    fn disruptions_are_ongoing_railway_events_with_an_impact_in_force() {
        let now = utc(&"2026-12-13T19:00:00+01:00".into()).unwrap();
        let event = |id: &str, state: i64, impact: (&str, &str)| {
            serde_json::json!({"OperativeEventId": id, "EventState": state, "EventTrafficType": 0,
              "Deleted": false, "EventType": {"Description": "Spårväxel"},
              "StartDateTime": "2026-12-13T16:45:00+01:00",
              // latitude first, unlike the rest of the API
              "Geometry": {"WGS84": "POINT (59.395 13.762)"},
              "EventSection": [{"FromLocation": {"Signature": "Ve"}, "ToLocation": {"Signature": "Srr"}},
                               {"FromLocation": {"Signature": "Kil"}}],
              "TrafficImpact": [{"StartDateTime": impact.0, "EndDateTime": impact.1,
                "PublicMessage": {"Header": " Växelfel i Kil ", "Description": ""}}]})
        };
        let mut road = event(
            "road",
            1,
            ("2026-12-13T16:46:00+01:00", "2026-12-13T20:00:00+01:00"),
        );
        road["EventTrafficType"] = 2.into();
        let d = disruptions(
            &[
                event(
                    "now",
                    1,
                    ("2026-12-13T16:46:00+01:00", "2026-12-13T20:00:00+01:00"),
                ),
                event(
                    "over",
                    1,
                    ("2026-12-13T16:46:00+01:00", "2026-12-13T18:30:00+01:00"),
                ),
                event(
                    "closed",
                    0,
                    ("2026-12-13T16:46:00+01:00", "2026-12-13T20:00:00+01:00"),
                ),
                road,
            ],
            now,
        );
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].id, "now");
        assert_eq!((d[0].lat, d[0].lon), (59.395, 13.762));
        assert_eq!(d[0].header.as_deref(), Some("Växelfel i Kil"));
        assert_eq!(d[0].description, None);
        assert_eq!(
            d[0].sections,
            [
                ("Ve".to_string(), Some("Srr".to_string())),
                ("Kil".to_string(), None)
            ]
        );
    }

    #[test]
    fn splits_sse_events() {
        let mut p = SseParser::default();
        assert!(p.push("data: {\"a\":").is_empty());
        let out = p.push("1}\r\n\r\n: comment\r\n\r\ndata: x\r\n");
        assert_eq!(out, vec![" {\"a\":1}".to_string()]);
        assert_eq!(p.push("\r\n"), vec![" x".to_string()]);
    }

    #[test]
    fn escapes_attributes() {
        assert_eq!(xml_attr(r#"a"b<c>&"#), "a&quot;b&lt;c&gt;&amp;");
    }
}
