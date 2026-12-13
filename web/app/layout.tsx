// The root layout: fonts and styles. The map fills the window, so there's no chrome around pages.
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "maplibre-gl/dist/maplibre-gl.css";
import "./styles.css";
import "./lib/theme";   // light or dark, on every page
import type { LayoutProps } from "northstack";

export default function RootLayout({ children }: LayoutProps) {
  return <>{children}</>;
}
