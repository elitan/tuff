// Light or dark. The system decides until the reader picks one; the choice is kept in localStorage.
// The look in use is on <html data-theme>, which the CSS tokens follow, and the map style asks
// isDark(). index.html sets the same attribute before the first paint.
import { useSyncExternalStore } from "react";

export type Theme = "system" | "light" | "dark";

const KEY = "tuff-theme";   // also read by the script in index.html
const BAR = { light: "#eef0f3", dark: "#0b0d11" };   // --bg, for the browser's own chrome
const system = window.matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

function stored(): Theme {
  try {
    const t = localStorage.getItem(KEY);
    return t === "light" || t === "dark" ? t : "system";
  } catch {
    return "system";   // storage can be blocked: the choice then lasts for this visit
  }
}

let choice = stored();

export const getTheme = () => choice;
export const isDark = () => (choice === "system" ? system.matches : choice === "dark");

function apply() {
  const look = isDark() ? "dark" : "light";
  document.documentElement.dataset.theme = look;
  for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) m.content = BAR[look];
  for (const fn of listeners) fn();
}

export function setTheme(t: Theme) {
  choice = t;
  try {
    if (t === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch { /* blocked storage */ }
  apply();
}

/** The next choice when the button is pressed: always the other look first, then back to the system's. */
export function nextTheme(): Theme {
  if (choice === "system") return system.matches ? "light" : "dark";
  if (choice === (system.matches ? "light" : "dark")) return system.matches ? "dark" : "light";
  return "system";
}

/** Runs `fn` whenever the choice or the system's look changes. Returns the unsubscribe. */
export function onTheme(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export const useTheme = () => useSyncExternalStore(onTheme, getTheme);

system.addEventListener("change", apply);
// another tab changed it
window.addEventListener("storage", e => {
  if (e.key !== KEY && e.key !== null) return;
  choice = stored();
  apply();
});
apply();
