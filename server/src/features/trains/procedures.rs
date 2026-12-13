//! RPC handlers for trains.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use northstack::{Ctx, EnqueueOptions, ErrorCode, Job, RpcError, RpcResult};

use super::db;
use super::freight;
use super::jobs::{self, FollowPositions, RefreshDisruptions, RefreshStations, RefreshTrains};
use super::railway::rail_between;
use super::types::*;
use crate::AppState;

/// Trains with a fix in the last 10 minutes are on the map.
const WINDOW_MS: i64 = 10 * 60_000;
/// Overlap between polls, so a fix stored while a poll was being answered isn't missed
/// (the browser ignores fixes it already has).
const OVERLAP_MS: i64 = 2_000;
/// How often scheduled freight positions refresh (the browser glides smoothly along `ahead` in between).
const FREIGHT_STEP_MS: i64 = 10_000;

/// Fixes for the map: every train seen in the last 10 minutes, or only what's new since `since`.
pub async fn positions(ctx: Ctx<AppState>, input: PositionsInput) -> RpcResult<Positions> {
    let state = &ctx.state;
    let now_dt = Utc::now();
    let now = now_dt.timestamp_millis();
    // Someone is watching: make sure the live feed is being followed (after a deploy, or when
    // the app wakes up from sleep, the next cron slot can be minutes away) and trains are fresh.
    let latest = db::latest_received(&state.db).await?;
    if latest.is_none_or(|t| t < now - 60_000) {
        enqueue_once(state, &FollowPositions, format!("follow:{}", now / 60_000)).await?;
    }
    ensure_trains(state, false).await?;

    let received_after = input.since.map_or(0, |s| s - OVERLAP_MS);
    let (mut fixes, mut cursor) = db::fixes(&state.db, now - WINDOW_MS, received_after).await?;

    let want_freight = input
        .since
        .is_none_or(|s| s / FREIGHT_STEP_MS < now / FREIGHT_STEP_MS);
    if want_freight {
        let places = db::station_points(&state.db).await?;
        if !places.is_empty() {
            let skip = db::passenger_numbers(&state.db).await?;
            let freight_fixes =
                northstack::cpu::spawn(move || freight::fixes(&places, &skip, now_dt)).await?;
            if !freight_fixes.is_empty() {
                fixes.extend(freight_fixes);
                cursor = cursor.max(now);
            }
        }
    }

    Ok(Positions {
        fixes,
        cursor: cursor.max(input.since.unwrap_or(0)),
    })
}

/// How well silent trains' positions are being guessed, and how much speed data is learned.
pub async fn prediction_stats(ctx: Ctx<AppState>, _input: ()) -> RpcResult<PredictionStats> {
    let since = (Utc::now() - chrono::Duration::days(13))
        .format("%Y-%m-%d")
        .to_string();
    let (learned_cells, samples) = db::speed_coverage(&ctx.state.db, 5).await?;
    Ok(PredictionStats {
        learned_cells,
        samples,
        rows: db::prediction_rows(&ctx.state.db, &since).await?,
    })
}

/// A train's run today: its timetable places, and the railway between them.
pub async fn route(ctx: Ctx<AppState>, input: RouteInput) -> RpcResult<TrainRoute> {
    let number = input.number.trim().to_string();
    northstack::ensure!(
        !number.is_empty()
            && number.len() <= 8
            && number.chars().all(|c| c.is_ascii_alphanumeric()),
        "invalid train number"
    );
    ensure_stations(&ctx.state).await?;
    let places = db::station_points(&ctx.state.db).await?;
    let now = Utc::now();
    // Freight trains come from the embedded Tågplan 2027 timetable (no Trafikverket call needed).
    if !db::has_train(&ctx.state.db, &number).await? && freight::has_run(&number, now) {
        let num = number.clone();
        let places_clone = places.clone();
        if let Some(r) =
            northstack::cpu::spawn(move || freight::route(&num, &places_clone, now)).await?
        {
            return Ok(r);
        }
    }
    let calls = ctx
        .state
        .trafikverket
        .calls(&number)
        .await
        .map_err(upstream)?;
    let stops: Vec<RouteStop> = calls
        .into_iter()
        .filter_map(|c| {
            let (name, lat, lon) = places.get(&c.sig)?.clone();
            let passed = c
                .departure
                .as_ref()
                .or(c.arrival.as_ref())
                .is_some_and(|t| t.actual.is_some());
            Some(RouteStop {
                sig: c.sig,
                name,
                lat,
                lon,
                advertised: c.advertised,
                arrival: c.arrival,
                departure: c.departure,
                track: c.track,
                canceled: c.canceled,
                passed,
            })
        })
        .collect();
    if stops.is_empty() {
        return Err(RpcError::not_found("no timetable for this train today"));
    }
    // Not every place reports a time: everything before the last reported one is passed too.
    let mut stops = stops;
    if let Some(last) = stops.iter().rposition(|s| s.passed) {
        for s in &mut stops[..last] {
            s.passed = true;
        }
    }
    let points: Vec<[f64; 2]> = stops.iter().map(|s| [s.lat, s.lon]).collect();
    let legs = northstack::cpu::spawn(move || {
        points
            .windows(2)
            .map(|w| rail_between(w[0], w[1]).unwrap_or_else(|| vec![w[0], w[1]]))
            .collect::<Vec<_>>()
    })
    .await?;
    Ok(TrainRoute {
        number,
        stops,
        legs,
    })
}

/// Trains running now (advertised passenger trains + scheduled Tågplan 2027 freight trains).
pub async fn list(ctx: Ctx<AppState>, _input: ()) -> RpcResult<Vec<TrainInfo>> {
    ensure_trains(&ctx.state, true).await?;
    let mut list = db::trains(&ctx.state.db).await?;
    let names = db::station_names(&ctx.state.db).await?;
    if !names.is_empty() {
        let skip: HashSet<String> = list.iter().map(|t| t.number.clone()).collect();
        list.extend(freight::infos(&names, &skip, Utc::now()));
    }
    Ok(list)
}

/// Railway disruptions going on now, for the map. Loaded on first use, then refreshed every
/// 5 minutes in the background. If Trafikverket can't be reached the map just has none.
pub async fn disruptions(ctx: Ctx<AppState>, _input: ()) -> RpcResult<Vec<Disruption>> {
    let state = &ctx.state;
    match db::refreshed_at(&state.db, "disruptions").await? {
        None => {
            if let Err(e) = jobs::refresh_disruptions(state).await {
                tracing::warn!(error = %format!("{e:#}"), "disruptions not loaded");
            }
        }
        Some(at) if older_than(at, 5 * 60) => {
            let slot = Utc::now().timestamp() / 300;
            enqueue_once(state, &RefreshDisruptions, format!("disruptions:{slot}")).await?;
        }
        Some(_) => {}
    }
    Ok(db::disruptions(&state.db).await?)
}

/// Passenger stations, for the map.
pub async fn stations(ctx: Ctx<AppState>, _input: ()) -> RpcResult<Vec<MapStation>> {
    ensure_stations(&ctx.state).await?;
    Ok(db::map_stations(&ctx.state.db).await?)
}

/// Departures and arrivals at a station, live from Trafikverket.
pub async fn board(ctx: Ctx<AppState>, input: BoardInput) -> RpcResult<Board> {
    let sig = input.sig.trim();
    northstack::ensure!(
        !sig.is_empty() && sig.len() <= 10 && sig.chars().all(|c| c.is_alphanumeric() || c == ' '),
        "invalid station"
    );
    ensure_stations(&ctx.state).await?;
    let station = db::map_station(&ctx.state.db, sig)
        .await?
        .ok_or_else(|| RpcError::not_found("unknown station"))?;
    let names = db::station_names(&ctx.state.db).await?;
    let (departures, arrivals) = ctx
        .state
        .trafikverket
        .board(sig, &names)
        .await
        .map_err(upstream)?;
    Ok(Board {
        station,
        departures,
        arrivals,
    })
}

/// Stations: loaded on first use, then refreshed daily in the background.
async fn ensure_stations(state: &AppState) -> RpcResult<()> {
    match db::refreshed_at(&state.db, "stations").await? {
        None => jobs::refresh_stations(state).await.map_err(upstream)?,
        Some(at) if older_than(at, 24 * 3600) => {
            enqueue_once(
                state,
                &RefreshStations,
                format!("stations:{}", Utc::now().date_naive()),
            )
            .await?
        }
        Some(_) => {}
    }
    Ok(())
}

/// Running trains: loaded on first use (`wait`) or in the background, refreshed every 5 minutes.
async fn ensure_trains(state: &AppState, wait: bool) -> RpcResult<()> {
    let at = db::refreshed_at(&state.db, "trains").await?;
    if at.is_none() && wait {
        jobs::refresh_trains(state).await.map_err(upstream)?;
    } else if at.is_none_or(|at| older_than(at, 5 * 60)) {
        let slot = Utc::now().timestamp() / 300;
        enqueue_once(state, &RefreshTrains, format!("trains:{slot}")).await?;
    }
    Ok(())
}

fn older_than(at: DateTime<Utc>, secs: i64) -> bool {
    Utc::now() - at > chrono::Duration::seconds(secs)
}

/// Enqueue a job unless one with this key was already enqueued.
async fn enqueue_once<J: Job>(state: &AppState, job: &J, key: String) -> RpcResult<()> {
    let opts = EnqueueOptions {
        run_key: Some(key),
        ..Default::default()
    };
    northstack::enqueue_with(&state.db, job, opts).await?;
    Ok(())
}

/// Trafikverket is down or slow: say so (the browser retries), and log the cause.
fn upstream(e: anyhow::Error) -> RpcError {
    tracing::warn!(error = %format!("{e:#}"), "Trafikverket request failed");
    RpcError::new(
        ErrorCode::Internal,
        "Trafikverket svarar inte just nu. Försök igen om en stund.",
    )
}
