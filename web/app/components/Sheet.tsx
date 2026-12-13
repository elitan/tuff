// A panel that is a card on wide screens and a bottom sheet on phones: dragged by its header
// between three heights (peek, half, full). Which one it is comes from CSS (styles.css, the
// phone breakpoint); this component only adds the dragging.
import { useEffect, useRef, useState } from "react";

export type Snap = "peek" | "half" | "full";
export const PHONE = "(max-width: 700px)";
export const isPhone = () => window.matchMedia(PHONE).matches;

// The notch and home-indicator insets, in px (env() can't be read from JS directly).
let safe: { top: number; bottom: number } | null = null;
export function safeArea() {
  if (!safe) {
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;visibility:hidden;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom)";
    document.body.appendChild(probe);
    const s = getComputedStyle(probe);
    safe = { top: parseFloat(s.paddingTop) || 0, bottom: parseFloat(s.paddingBottom) || 0 };
    probe.remove();
  }
  return safe;
}

export function useViewport() {
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const on = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return size;
}

/** How much of a sheet shows at each height, in px. */
export function sheetHeights(peek: number, h: number) {
  const s = safeArea();
  const full = Math.max(240, h - 60 - s.top);
  return { peek: Math.min(full, peek + s.bottom), half: Math.min(full, Math.round(h * 0.46)), full };
}

const ORDER: Snap[] = ["peek", "half", "full"];

type Props = {
  className: string;
  label: string;
  snap: Snap;
  onSnap: (s: Snap) => void;
  peek: number;               // px shown when collapsed (plus the home-indicator inset)
  children: React.ReactNode;
};

export default function Sheet({ className, label, snap, onSnap, peek, children }: Props) {
  const el = useRef<HTMLElement>(null);
  const { h } = useViewport();
  const heights = sheetHeights(peek, h);
  const vis = heights[snap];
  // The content is as tall as what shows. When the sheet shrinks, it keeps its height until the
  // slide is over, so the part sliding out of view isn't blank.
  const [inner, setInner] = useState(vis);
  useEffect(() => {
    if (vis >= inner) { setInner(vis); return; }
    const t = setTimeout(() => setInner(vis), 340);
    return () => clearTimeout(t);
  }, [vis, inner]);

  const drag = useRef<{ id: number; y: number; from: number; at: number; t: number; v: number; moved: boolean; grabber: boolean } | null>(null);
  const dragged = useRef(false);
  const cycle = () => onSnap(ORDER[(ORDER.indexOf(snap) + 1) % ORDER.length]);
  const offset = (s: Snap) => heights.full - heights[s];

  const down = (e: React.PointerEvent) => {
    if (!isPhone() || e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (!target.closest("[data-grab]") || target.closest("input, a, label, button:not(.grabber)")) return;
    drag.current = {
      id: e.pointerId, y: e.clientY, from: offset(snap), at: offset(snap), t: e.timeStamp, v: 0, moved: false,
      grabber: !!target.closest(".grabber"),
    };
    // keep getting the pointer's moves when it leaves the sheet (a mouse moves faster than the sheet follows)
    el.current!.setPointerCapture(e.pointerId);
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    const at = Math.max(0, Math.min(offset("peek"), d.from + e.clientY - d.y));
    if (!d.moved && Math.abs(e.clientY - d.y) < 5) return;
    if (!d.moved) { d.moved = true; el.current!.classList.add("dragging"); }
    const dt = e.timeStamp - d.t;
    if (dt > 0) d.v = 0.7 * d.v + 0.3 * ((at - d.at) / dt);
    d.at = at; d.t = e.timeStamp;
    el.current!.style.transform = `translateY(${at}px)`;
  };
  const up = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    drag.current = null;
    const node = el.current!;
    node.classList.remove("dragging");
    node.style.transform = "";
    if (!d.moved) {
      if (d.grabber && e.type === "pointerup") cycle();   // a tap on the handle: the next height
      return;
    }
    dragged.current = true;                         // the click that ends a drag isn't a click
    setTimeout(() => { dragged.current = false; }, 0);
    // where a flick would land, then the nearest height
    const land = d.at + d.v * 220;
    const next = ORDER.reduce((best, s) => (Math.abs(offset(s) - land) < Math.abs(offset(best) - land) ? s : best));
    if (next !== snap) onSnap(next);
  };

  return (
    <section
      ref={el}
      className={`sheet ${snap} ${className}`}
      aria-label={label}
      style={{ "--full": `${heights.full}px`, "--vis": `${vis}px`, "--inner": `${Math.max(inner, vis)}px` } as React.CSSProperties}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
      onClickCapture={e => { if (dragged.current) { e.stopPropagation(); e.preventDefault(); } }}
    >
      <div className="sheet-in">
        <button
          className="grabber" data-grab aria-label="Ändra panelens höjd"
          onClick={e => { if (e.detail === 0) cycle(); }}   // the keyboard; a tap is handled with the drag
        />
        {children}
      </div>
    </section>
  );
}
