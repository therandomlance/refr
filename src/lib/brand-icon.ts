import { ACCENTS, type Accent } from "refr/lib/themes";

/** Matches the `--accent-dark` design tokens in `src/styles/globals.css`. */
export const ACCENT_DARK_HEX: Record<Accent, string> = {
  blue: "#4f8cff",
  violet: "#9b7bff",
  rose: "#f2668b",
  amber: "#f0a43a",
  lime: "#9fd255",
  teal: "#2fc4a8",
  cyan: "#3cc3e6",
  mono: "#e8e8ea",
};

export function isAccent(value: string | null | undefined): value is Accent {
  return value != null && (ACCENTS as readonly string[]).includes(value);
}

/**
 * refr website icon: Dark Tile monogram "r" + minimalist camera lens + flash dot,
 * with the accent-colored "r" and crisp white flash dot / muted lens.
 */
export function renderFaviconSvg(accent: Accent = "violet"): string {
  const accentHex = ACCENT_DARK_HEX[accent];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" fill="none">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#18181f"/>
      <stop offset="100%" stop-color="#101014"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="60" height="60" rx="15" fill="url(#bg)" stroke="rgba(255,255,255,0.14)" stroke-width="1.5"/>
  <path d="M18.5 47.5 V26.5 C18.5 20 23 16.5 29.5 16.5 H32.5" stroke="${accentHex}" stroke-width="8.2" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="44.5" cy="18.5" r="4.6" fill="#ededef"/>
  <circle cx="38.5" cy="39" r="8.2" stroke="#ededef" stroke-width="4" opacity="0.52"/>
  <circle cx="38.5" cy="39" r="2.8" fill="#ededef" opacity="0.42"/>
</svg>
`;
}
