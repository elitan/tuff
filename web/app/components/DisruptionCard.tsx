// The selected railway disruption: what happened, where, when it started and when it's expected
// to clear, with a direct link to share.
import type { Disruption } from "northstack";
import { hhmm } from "../lib/format";

type Props = {
  id: string;
  disruption?: Disruption;
  loaded: boolean;
  shareUrl: string;
  onZoom: () => void;
  onShare: () => void;
  onClose: () => void;
};

export default function DisruptionCard({ id, disruption, loaded, shareUrl, onZoom, onShare, onClose }: Props) {
  return (
    <>
      <header className="card-head" data-grab>
        <div className="eyebrow">
          <span className="disruption-kind">Störning</span>
          <span className="eyebrow-actions">
            <button className="icon-btn" aria-label="Dela länk" title="Kopiera direktlänk" onClick={onShare}>
              <ShareIcon />
            </button>
            <button className="icon-btn" aria-label="Stäng" onClick={onClose}>
              <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7" /></svg>
            </button>
          </span>
        </div>
        <h2 className="dest">{disruption?.reason ?? `Störning ${id}`}</h2>
        <p className="status">
          {disruption
            ? (disruption.place || `Sedan ${hhmm(disruption.startedAt)}`)
            : loaded ? "Störningen är inte längre aktiv" : "Hämtar störning…"}
        </p>
      </header>

      <div className="card-body">
        {disruption ? (
          <div className="disruption-detail">
            <p className="disruption-time">
              Sedan <b>{hhmm(disruption.startedAt)}</b>
              {disruption.endsAt && <> · beräknas klart <b>{hhmm(disruption.endsAt)}</b></>}
            </p>
            {disruption.header && <p className="disruption-head">{disruption.header}</p>}
            {disruption.description && disruption.description !== disruption.header && (
              <p className="disruption-desc">{disruption.description}</p>
            )}
            <div className="actions">
              <button onClick={onZoom}>Visa på kartan</button>
              <button onClick={onShare}>Dela länk</button>
            </div>
          </div>
        ) : loaded ? (
          <p className="empty">Störningen är inte längre aktiv eller har avslutats.</p>
        ) : (
          <p className="empty">Hämtar uppgifter…</p>
        )}
        <button type="button" className="link mono" onClick={onShare} title="Kopiera direktlänk">
          {shareUrl}
        </button>
      </div>
    </>
  );
}

function ShareIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M10.5 3.5h2a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V5a1.5 1.5 0 0 1 1.5-1.5h2" />
      <path d="M8 9.5V2M5.5 4.5L8 2l2.5 2.5" />
    </svg>
  );
}
