// The selected train: where it's going, how fast, when it's there, and its whole run stop by stop.
import { useEffect, useRef } from "react";
import type { TrainInfo, TrainRoute } from "northstack";
import BrandBadge from "./BrandBadge";
import { brandOf } from "../lib/brands";
import { duration, expected, hhmm, km, late, lateClass, stopTime } from "../lib/format";
import type { Row } from "../lib/rows";

type Props = {
  number: string;
  row?: Row;                  // on the map right now
  info?: TrainInfo;           // known to be running today
  route: TrainRoute | null;
  failed: boolean;            // the timetable couldn't be fetched
  left: { m: number; total: number } | null;   // metres of the run still ahead, when on the map
  centered: boolean;
  driver: boolean;
  boards: Set<string>;        // stations that have a board
  shareUrl: string;           // clean direct link for this train
  onCenter: () => void;
  onDriver: () => void;
  onFit: () => void;
  onShare: () => void;
  onClose: () => void;
};

const ageText = (s: number) => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min`);

export default function TrainCard(p: Props) {
  const { number, row, info, route } = p;
  const freight = row?.freight ?? info?.freight ?? false;
  const product = row?.product ?? info?.product ?? (freight ? "Godståg" : "Tåg");
  const brand = row?.brand ?? brandOf(info?.product ?? (freight ? "Godståg" : undefined), info?.owner);
  const stops = route?.stops ?? [];
  const last = stops[stops.length - 1];
  const to = row?.to ?? info?.to ?? last?.name;
  const from = row?.from ?? info?.from ?? stops[0]?.name;
  const next = stops.find(s => s.advertised && !s.passed && !s.canceled);
  const nextTime = next ? stopTime(next) : null;
  const arrived = !!last?.passed;
  const arrival = last?.arrival ?? last?.departure ?? null;
  const arrivalLate = late(arrival);
  // how late it runs now: at its next stop when the timetable is loaded, else as last reported
  const nowLate = freight ? 0 : nextTime ? late(nextTime) : row?.delay ?? info?.delayMin ?? 0;
  const arrivalDelay = arrivalLate > 0 ? arrivalLate : !arrived && nowLate >= 1 ? nowLate : 0;
  const spec = row ?? info;
  const shown = stops.filter((s, i) => s.advertised || i === 0 || i === stops.length - 1);
  const done = p.left && p.left.total > 0
    ? 1 - p.left.m / p.left.total
    : stops.length > 1 ? stops.filter(s => s.passed).length / stops.length : 0;

  // open on the next stop, not at the top of a long run
  const list = useRef<HTMLOListElement>(null);
  const nextSig = next?.sig;
  const loaded = route?.number === number;
  useEffect(() => {
    const el = list.current?.querySelector<HTMLElement>(".next");
    const box = list.current?.parentElement;
    // (on phones the whole card scrolls, and it should open on the speed and arrival, not here)
    if (el && box && getComputedStyle(box).overflowY === "auto") box.scrollTop = Math.max(0, el.offsetTop - box.offsetTop - 80);
  }, [number, loaded, nextSig]);

  return (
    <>
      <header className="card-head" data-grab>
        <div className="eyebrow">
          <BrandBadge brand={brand} size="md" />
          <span className="badge mono">{number}</span>
          <span className="product">{product}</span>
          {freight && <span className="sched-tag" title="Läget räknas ur Trafikverkets tågplan, inte GPS">Tågplan T27</span>}
          <span className="eyebrow-actions">
            <button className="icon-btn" aria-label="Dela länk" title="Kopiera direktlänk" onClick={p.onShare}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10.5 3.5h2a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V5a1.5 1.5 0 0 1 1.5-1.5h2" />
                <path d="M8 9.5V2M5.5 4.5L8 2l2.5 2.5" />
              </svg>
            </button>
            <button className="icon-btn" aria-label="Stäng" onClick={p.onClose}>
              <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7" /></svg>
            </button>
          </span>
        </div>
        <h2 className="dest">{to ?? `Tåg ${number}`}</h2>
        <p className="status">
          {arrived ? <>Framme i {last.name}{arrival ? ` ${hhmm(expected(arrival))}` : ""}</>
            : !row ? (p.failed ? "Tidtabellen kunde inte hämtas" : route ? "Inte på spåren just nu · dagens tidtabell" : "Hämtar tidtabell…")
            : next ? (
              <>
                nästa <b>{next.name}</b>{nextTime ? ` ${hhmm(expected(nextTime))}` : ""}
                {late(nextTime) > 0 && <span className={lateClass(late(nextTime)) || "late"}> +{late(nextTime)} min</span>}
              </>
            ) : from ? <>från {from}</> : null}
          {row && !arrived && <> · {freight ? "enligt tågplan" : `uppdaterad ${ageText(row.age)} sedan`}</>}
        </p>
      </header>

      <div className="card-scroll">
      <div className="card-top">
        <div className="stats">
          <div>
            <small>Fart</small>
            <b className="mono">{row?.speed ?? "–"}</b>
            <span>km/h</span>
          </div>
          <div>
            <small>Framme</small>
            <b className="mono">{arrival ? hhmm(expected(arrival)) : "–"}</b>
            <span className={lateClass(arrivalDelay)}>
              {arrivalLate > 0 ? `+${arrivalLate} min` : nowLate >= 1 && !arrived ? `+${nowLate} min just nu` : last ? last.name : " "}
            </span>
          </div>
          <div>
            <small>Kvar</small>
            <b className="mono">{arrived ? "0 min" : arrival ? duration(Date.parse(expected(arrival)) - Date.now()) : "–"}</b>
            <span>{p.left && !arrived ? km(p.left.m) : " "}</span>
          </div>
        </div>

        <div className="progress" role="progressbar" aria-label="Andel av resan som är körd"
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(done * 100)}>
          <i style={{ width: `${Math.max(0, Math.min(1, done)) * 100}%` }} />
        </div>
        {stops.length > 1 && (
          <div className="ends"><span>{stops[0].name}</span><span>{last.name}</span></div>
        )}

        {freight && (spec?.loco || spec?.lengthM || spec?.weightT || spec?.maxSpeed) && (
          <div className="specs">
            <div><small>Lok</small><b>{spec.loco ?? "–"}</b></div>
            <div><small>Längd</small><b>{spec.lengthM ? `${spec.lengthM} m` : "–"}</b></div>
            <div><small>Vikt</small><b>{spec.weightT ? `${spec.weightT.toLocaleString("sv-SE")} t` : "–"}</b></div>
            <div><small>Max</small><b>{spec.maxSpeed ? `${spec.maxSpeed} km/h` : "–"}</b></div>
          </div>
        )}

        <div className="actions">
          {row && !p.centered && <button onClick={p.onCenter}>Följ tåget</button>}
          {row && <button aria-pressed={p.driver} onClick={p.onDriver}>Förarvy</button>}
          {route && <button onClick={p.onFit}>Hela rutten</button>}
          <button onClick={p.onShare}>Dela länk</button>
        </div>
      </div>

      <div className="card-body">
        {shown.length > 0 && (
          <ol ref={list} className={`timeline${freight ? " sched" : ""}`} aria-label="Hållplatser">
            {shown.map((s, i) => {
              const t = stopTime(s), min = late(t);
              const isNext = s === next;
              return (
                <li key={`${s.sig}${i}`} className={`${s.passed ? "passed" : ""}${isNext ? " next" : ""}${s.canceled ? " canceled" : ""}`}>
                  <span className="when mono">
                    {t && min > 0 && !s.canceled ? <><s>{hhmm(t.time)}</s><b>{hhmm(expected(t))}</b></> : <b>{t ? hhmm(t.time) : ""}</b>}
                  </span>
                  <span className="mark" />
                  <span className="where">
                    {p.boards.has(s.sig) ? <a href={`/station/${encodeURIComponent(s.sig)}${location.search}`}>{s.name}</a> : <span>{s.name}</span>}
                    {s.canceled ? <em className="late very">Inställt</em>
                      : min > 0 ? <em className={lateClass(min) || "late"}>+{min}</em> : null}
                  </span>
                  <span className="track">{s.track ? <>Spår <b className="mono">{s.track}</b></> : null}</span>
                </li>
              );
            })}
          </ol>
        )}
        {p.failed && !route && <p className="empty">Tåget har ingen tidtabell idag, eller så svarar inte Trafikverket.</p>}
        <button type="button" className="link mono" onClick={p.onShare} title="Kopiera direktlänk">
          {p.shareUrl}
        </button>
      </div>
      </div>
    </>
  );
}
