import React from "react";
import { t } from "../../lib/i18n/i18n.js";

/**
 * Inline SVG of the Lattice brand mark: two M-X2 trigonal layers with an
 * intercalated active ion in the van der Waals gallery. The fixed brand
 * palette keeps the mark legible on both light and dark surfaces.
 */
export function LatticeLogo({
  size = 24,
  className = "",
  title = t("common.piDashboard", undefined, "Lattice"),
}: {
  size?: number;
  className?: string;
  title?: string;
}) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 128 128"
      width={size}
      height={size}
      role="img"
      aria-label={title}
      className={className}
      fill="none"
    >
      <rect x="8" y="8" width="112" height="112" rx="26" fill="#1C1917" stroke="#36302B" strokeWidth="2.5" />
      <g>
        {/* Upper 2D slab (M-X2 trigonal zigzag layer) */}
        <path d="M32 33 H96" stroke="#3A3633" strokeWidth="4" strokeLinecap="round" />
        <path d="M32 33 L48 47 L64 33 L80 47 L96 33" stroke="#F3EFE6" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="miter" />
        {/* Upper chalcogen & metal atoms */}
        <circle cx="32" cy="33" r="4.5" fill="#78716C" />
        <circle cx="64" cy="33" r="4.5" fill="#78716C" />
        <circle cx="96" cy="33" r="4.5" fill="#78716C" />
        <circle cx="48" cy="47" r="5.5" fill="#F3EFE6" />
        <circle cx="80" cy="47" r="5.5" fill="#F3EFE6" />
        {/* Interlayer van der Waals gallery channel */}
        <path d="M26 64 H45 M83 64 H102" stroke="#3A3633" strokeWidth="3.5" strokeLinecap="round" strokeDasharray="5 5" />
        {/* Intercalated Terracotta active ion */}
        <circle cx="64" cy="64" r="9.5" fill="#D97757" />
        {/* Lower 2D slab (mirrored M-X2 layer) */}
        <path d="M32 95 H96" stroke="#3A3633" strokeWidth="4" strokeLinecap="round" />
        <path d="M32 95 L48 81 L64 95 L80 81 L96 95" stroke="#F3EFE6" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="miter" />
        {/* Lower metal & chalcogen atoms */}
        <circle cx="48" cy="81" r="5.5" fill="#F3EFE6" />
        <circle cx="80" cy="81" r="5.5" fill="#F3EFE6" />
        <circle cx="32" cy="95" r="4.5" fill="#78716C" />
        <circle cx="64" cy="95" r="4.5" fill="#78716C" />
        <circle cx="96" cy="95" r="4.5" fill="#78716C" />
      </g>
    </svg>
  );
}

/** @deprecated Use LatticeLogo. Kept for compatibility with existing imports. */
export const PiLogo = LatticeLogo;
