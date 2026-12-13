/**
 * A train on the map: a top-down train pointing up (north), turned to its heading from JS.
 *
 * Passenger trains have a rounded nose and a coach; freight trains a boxy locomotive and two
 * wagons, drawn dashed because their position comes from the timetable, not GPS. Behind every
 * moving train is a tail whose length is its speed. The number card, the delay ring and the
 * operator logo are part of the marker, so they move with its transform.
 */

const PASSENGER = `
  <g class="dir">
    <path class="body" d="M16.5 21 V9.5 C16.5 5 19 2.5 22 2.5 C25 2.5 27.5 5 27.5 9.5 V21 Q27.5 22.5 26 22.5 H18 Q16.5 22.5 16.5 21 Z"/>
    <path class="glass" d="M18.6 8.6 C19.2 6 20.4 4.9 22 4.9 C23.6 4.9 24.8 6 25.4 8.6 Z"/>
    <rect class="body" x="16.5" y="24" width="11" height="17.5" rx="1.6"/>
    <path class="roof" d="M22 11.5 V20.5 M22 26 V39.5"/>
  </g>
  <circle class="body nodir" cx="22" cy="22" r="6.5"/>`;

const FREIGHT = `
  <g class="dir">
    <rect class="body" x="16.5" y="3" width="11" height="12.5" rx="2"/>
    <rect class="glass" x="18.3" y="4.8" width="7.4" height="2.6" rx="0.8"/>
    <rect class="body" x="16.5" y="17.2" width="11" height="11" rx="1.2"/>
    <path class="roof" d="M18.5 20.5 H25.5 M18.5 24.5 H25.5"/>
    <rect class="body" x="16.5" y="29.9" width="11" height="11" rx="1.2"/>
    <path class="roof" d="M18.5 33.2 H25.5 M18.5 37.2 H25.5"/>
  </g>
  <rect class="body nodir" x="16" y="16" width="12" height="12" rx="2.5"/>`;

export type TrainEl = {
  el: HTMLElement;       // positioned on the map
  tm: HTMLElement;       // the marker itself (scaled when zoomed out, classes for its state)
  rot: HTMLElement;      // turns with the heading
  dir: SVGElement;       // the train shape, shown when the heading is known
  nodir: SVGElement;     // a dot, shown when it isn't
  logoEl: HTMLElement;
  speedEl: HTMLElement;  // "142 km/h" on the number card
  delayEl: HTMLElement;  // "+7" on the number card
};

export function trainEl(n: string, freight: boolean): TrainEl {
  const el = document.createElement("div");
  el.className = "tw";
  el.dataset.n = n;
  el.innerHTML = `<div class="tm${freight ? " freight" : ""}">`
    + `<span class="halo"></span><span class="ring"></span>`
    + `<span class="rot"><span class="tail"></span><svg viewBox="0 0 44 44">${freight ? FREIGHT : PASSENGER}</svg></span>`
    + `<span class="tlabel"><span class="tlogo"></span><b class="tnum"></b><i></i><em></em></span></div>`;
  const q = <T extends Element>(s: string) => el.querySelector<T>(s)!;
  q<HTMLElement>(".tnum").textContent = n;
  return {
    el, tm: q(".tm"), rot: q(".rot"), dir: q(".dir"), nodir: q(".nodir"),
    logoEl: q(".tlogo"), speedEl: q(".tlabel i"), delayEl: q(".tlabel em"),
  };
}
