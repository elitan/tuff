// A station's departures and arrivals. Every row opens its train: followed on the map when it's
// out on the tracks, or its route and timetable when it isn't yet.
import { useEffect, useState } from "react";
import { api, type Board, type BoardRow } from "northstack";
import BrandBadge from "./BrandBadge";
import { hhmm, km } from "../lib/format";

const REFRESH_MS = 30_000;
const minutesUntil = (iso: string) => Math.round((Date.parse(iso) - Date.now()) / 60_000);

type Props = {
  sig: string;
  name?: string;                      // known from the map before the board has loaded
  tab: "departures" | "arrivals";
  liveTrains: Set<string>;            // trains on the map right now
  away?: number | null;               // metres from the user, when they've shared where they are
  nearest?: boolean;                  // ...and this is the station closest to them
  shareUrl: string;                   // clean direct link for this station
  onTab: (tab: "departures" | "arrivals") => void;
  onTrain: (train: string) => void;
  onShare: () => void;
  onClose: () => void;
};

export default function StationBoard({ sig, name, tab, liveTrains, away, nearest, shareUrl, onTab, onTrain, onShare, onClose }: Props) {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState(false);
  const [, setNow] = useState(0);     // re-render every 15 s for countdowns

  useEffect(() => {
    let alive = true;
    setBoard(null);
    setError(false);
    // polled while open; an error shows inside the board, not over the whole map
    const load = () =>
      api.trains.board.call({ sig })
        .then(d => { if (alive) { setBoard(d); setError(false); } })
        .catch(() => { if (alive) setError(true); });
    load();
    const t = setInterval(load, REFRESH_MS);
    const c = setInterval(() => setNow(n => n + 1), 15_000);
    return () => { alive = false; clearInterval(t); clearInterval(c); };
  }, [sig]);

  const rows = board?.[tab] ?? [];

  return (
    <>
      <header className="card-head board-head" data-grab>
        <div className="eyebrow">
          <span>{nearest ? "Närmaste station" : "Station"}{away != null && <> · {km(away)} bort</>}</span>
          <span className="eyebrow-actions">
            <button className="icon-btn" aria-label="Dela länk" title="Kopiera direktlänk" onClick={onShare}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10.5 3.5h2a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V5a1.5 1.5 0 0 1 1.5-1.5h2" />
                <path d="M8 9.5V2M5.5 4.5L8 2l2.5 2.5" />
              </svg>
            </button>
            <button className="icon-btn" aria-label="Stäng" onClick={onClose}>
              <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7" /></svg>
            </button>
          </span>
        </div>
        <h2 className="dest">{board?.station.name ?? name ?? sig}</h2>
        <div className="seg" role="tablist">
          <button role="tab" aria-selected={tab === "departures"} onClick={() => onTab("departures")}>Avgångar</button>
          <button role="tab" aria-selected={tab === "arrivals"} onClick={() => onTab("arrivals")}>Ankomster</button>
        </div>
      </header>

      <div className="card-body">
        <ul className="board-rows">
          {!board && !error && Array.from({ length: 6 }, (_, i) => <li key={i} className="brow skeleton" />)}
          {error && !board && <li className="empty">Kunde inte hämta tavlan</li>}
          {board && !rows.length && <li className="empty">Inga {tab === "departures" ? "avgångar" : "ankomster"} de närmaste timmarna</li>}
          {rows.map(r => (
            <BoardLine key={r.id} r={r} dep={tab === "departures"} live={liveTrains.has(r.train)} onTrain={onTrain} />
          ))}
        </ul>
        <div className="actions">
          <button onClick={onShare}>Dela station</button>
        </div>
        <button type="button" className="link mono" onClick={onShare} title="Kopiera direktlänk">
          {shareUrl}
        </button>
      </div>
    </>
  );
}

function BoardLine({ r, dep, live, onTrain }: { r: BoardRow; dep: boolean; live: boolean; onTrain: (t: string) => void }) {
  const late = r.estimated && Date.parse(r.estimated) - Date.parse(r.time) >= 60_000;
  const done = !!r.actual;
  const expected = r.actual ?? r.estimated ?? r.time;
  const mins = minutesUntil(expected);

  let status: string | null = null;
  if (r.canceled) status = "Inställt";
  else if (done) status = `${dep ? "Avgick" : "Ankom"} ${hhmm(r.actual)}`;
  else if (mins <= 0) status = "Nu";
  else if (mins < 20) status = `om ${mins} min`;

  return (
    <li>
      <button
        className={`brow${done ? " done" : ""}${r.canceled ? " canceled" : ""}${live ? " live" : ""}`}
        onClick={() => onTrain(r.train)}
        title={live ? "Följ tåget på kartan" : "Visa tågets rutt och tidtabell"}
      >
        <span className="btime mono">
          <b className={late || r.canceled ? "struck" : ""}>{hhmm(r.time)}</b>
          {late && !r.canceled && <em>{hhmm(r.estimated)}</em>}
        </span>
        <span className="bmain">
          <b>{r.place}</b>
          {r.via.length > 0 && <small className="via">via {r.via.join(", ")}</small>}
          <small className="meta">
            <BrandBadge product={r.product} owner={r.owner} size="sm" />
            <span className="meta-text">
              {r.bus ? "Buss · " : ""}{r.product} {r.train}
              {status && <> · <span className={r.canceled ? "bad" : late ? "warn" : ""}>{status}</span></>}
            </span>
          </small>
          {r.notes.length > 0 && (
            <span className="notes">{r.notes.map((n, i) => <span key={`${n}-${i}`} className="note">{n}</span>)}</span>
          )}
        </span>
        <span className="bside">
          <span className="btrack"><small>Spår</small><b className="mono">{r.track ?? "–"}</b></span>
          <span className={`bgo${live ? " live" : ""}`}>{live && <i className="livedot" />}{live ? "Följ" : "Visa rutt"}</span>
        </span>
      </button>
    </li>
  );
}
