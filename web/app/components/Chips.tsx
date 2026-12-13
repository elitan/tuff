// A row of chips that scrolls sideways when they don't fit. A finger swipes it; with a mouse the
// wheel scrolls it, and an arrow shows at each edge that has more.
import { useEffect, useRef, useState, type ReactNode } from "react";

export default function Chips({ label, className = "", children }: { label: string; className?: string; children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ left: false, right: false });

  const measure = () => {
    const el = row.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setMore(m => (m.left === left && m.right === right ? m : { left, right }));
  };
  useEffect(measure);   // the chips change with the traffic

  useEffect(() => {
    const el = row.current;
    if (!el) return;
    // a mouse wheel turns down, not sideways
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX) || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("scroll", measure, { passive: true });
    const sized = new ResizeObserver(measure);
    sized.observe(el);
    return () => {
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("scroll", measure);
      sized.disconnect();
    };
  }, []);

  const step = (dir: 1 | -1) => {
    const el = row.current;
    el?.scrollBy({ left: dir * el.clientWidth * 0.7, behavior: "smooth" });
  };

  // the arrows are for the mouse: the keyboard tabs through the chips, which scrolls them into view
  return (
    <div className={`chips-wrap${more.left ? " more-left" : ""}${more.right ? " more-right" : ""}`}>
      <div ref={row} className={`chips ${className}`} role="group" aria-label={label}>{children}</div>
      <button className="chips-arrow left" tabIndex={-1} aria-hidden="true" onClick={() => step(-1)}><Chevron /></button>
      <button className="chips-arrow right" tabIndex={-1} aria-hidden="true" onClick={() => step(1)}><Chevron /></button>
    </div>
  );
}

function Chevron() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 3.5L10.5 8 6 12.5" />
    </svg>
  );
}
