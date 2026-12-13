import { badgeBg, brandOf, logoUrl, textOn, type Brand } from "../lib/brands";

/** Rounded badge with the operator's SVG logo (or a monogram fallback for unknown operators). */
export default function BrandBadge({ brand, product, owner, size = "md" }: {
  brand?: Brand; product?: string; owner?: string; size?: "xs" | "sm" | "md" | "lg";
}) {
  const b = brand ?? brandOf(product, owner);
  const src = logoUrl(b);
  const bg = badgeBg(b);
  const light = textOn(bg) === "#14110a";
  return (
    <span
      className={`brand-badge ${size}${src ? " has-logo" : ""}${light ? " light-bg" : ""}`}
      style={{ background: bg, color: textOn(bg) }}
      title={b.name}
      aria-label={b.name}
    >
      {src
        ? <img src={src} alt="" decoding="async" />
        : b.short}
    </span>
  );
}
