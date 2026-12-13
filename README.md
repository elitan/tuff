# Tuff

Every train in Sweden, live on the map, with live station boards: https://tuff.apps.j4labs.se

Trains move along the real rails as Trafikverket reports their positions. Click a train to follow
it: its whole run stop by stop, how late it is, when it arrives, or the view from the driver's seat.
Search for a train, station or operator (`/`), sort by nearest, fastest or most delayed, see what's
late and where traffic is disrupted, or open a station for its departures and arrivals.

Every view is a link: `/tag/538`, `/station/Cst`, `/?visa=gods&sort=sena`.

Built on [northstack](https://github.com/elitan/northstack) (Rust + SQLite + React in one binary).

## Run it

You need Rust, Bun and `just`, and a free Trafikverket API key from
https://data.trafikverket.se (or via Trafiklab).

```bash
cp .env.example .env    # then set TRAFIKVERKET_API_KEY
just dev
```

Then open http://localhost:5300.

## How it works

```
Trafikverket position stream ──▶ trains.follow_positions job ──▶ positions (SQLite) ──▶ trains.positions ◀── browser, every 2 s
                                  snaps each fix to the rails
                                  (server/data/railway.json)
```

- **Live positions.** A background job follows Trafikverket's live position stream, snaps every
  GPS fix onto the nearest track, routes it along the rails from the train's previous fix, and
  stores the latest fix per train. Cron starts a new follower every 5 minutes (they overlap by
  30 s), and a visit starts one right away if none is running, so it also works after a deploy
  or when the app wakes from sleep. Browsers poll `trains.positions` with a cursor and get only
  what's new; the map plays the routes back smoothly a few seconds behind real time.
- **Trains and stations** are cached in SQLite: running trains (origin, destination, operator)
  are refreshed every 5 minutes, stations daily.
- **Freight trains.** Trafikverket's open real-time API omits freight, so Tuff embeds Sweden's
  published annual freight timetables (Tågplan 2027, built by `scripts/build-freight.mjs` into
  `server/data/freight.json`) and interpolates active freight runs along `railway.json` with their
  operator, locomotive, length and weight.
- **Delays** come with the running trains: for each, the forecast at its next stop, or else its
  latest report. Late trains get a ring on the map (amber from 3 minutes, red from 10).
- **Disruptions** are Trafikverket's ongoing railway events (`OperativeEvent`), refreshed every
  5 minutes and drawn in red along the affected railway.
- **Station boards** come live from Trafikverket when a board is open.
- **The map** is MapLibre GL with a style of our own (`web/app/lib/mapStyle.ts`, light and dark) on
  [OpenFreeMap](https://openfreemap.org)'s vector tiles. Those have no railways when zoomed out, so
  the nationwide view draws `web/public/network.geojson`, a simplified copy of `railway.json`
  (`node scripts/build-network.mjs`). Trains are DOM markers positioned every frame.
- **Light and dark** follow the system until the reader picks one with the button among the map
  controls (`web/app/lib/theme.ts`; the choice is kept in the browser).

```
server/src/features/trains/   procedures, jobs, SQL, the Trafikverket client, rail snapping, freight
server/data/railway.json      Sweden's railway graph from OpenStreetMap (scripts/build-railway.mjs)
server/data/freight.json      Scheduled freight trains from Trafikverket Tågplan 2027 (scripts/build-freight.mjs)
web/app/(map)/                the URLs: /, /tag/<number>, /station/<sig> (one map, kept alive across them)
web/app/components/           the map, the train card, the station board, the bottom sheet
web/app/lib/                  smooth motion along the rails, the map style, operator colours
web/public/network.geojson    the railway overview drawn when zoomed out (scripts/build-network.mjs)
```

The framework guide is in [docs/northstack.md](docs/northstack.md); [AGENTS.md](AGENTS.md) has the
rules for coding agents.

## Running in production

`docker build -t tuff .` gives one small image. It needs `TRAFIKVERKET_API_KEY`, and a persistent
volume at `/data` for the SQLite file (local disk, not a network file system).

It runs on frost (project and service `tuff`, volume `tuff-data` at `/data`, the key as a service
variable); every push to `main` deploys.

## Data

Positions, timetables, delays, disruptions and stations © Trafikverket (open data). Railway
geometry and map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors; map
tiles served by [OpenFreeMap](https://openfreemap.org).
