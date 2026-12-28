const shapes = {
  close: <path d="m6 6 12 12M18 6 6 18" />,
  more: <><circle cx="12" cy="5" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="12" cy="19" r="1" /></>,
  left: <path d="m15 6-6 6 6 6" />,
  right: <path d="m9 6 6 6-6 6" />,
  down: <path d="m6 9 6 6 6-6" />,
  up: <path d="m6 15 6-6 6 6" />,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7h.01" /></>,
  tag: <><path d="M3 3h8l10 10-8 8L3 11Z" /><circle cx="7.5" cy="7.5" r=".5" /></>,
  check: <path d="m5 12 4 4L19 6" />,
  plus: <path d="M12 5v14M5 12h14" />,
  grid: <><rect x="4" y="4" width="6" height="6" rx="1.5" /><rect x="14" y="4" width="6" height="6" rx="1.5" /><rect x="4" y="14" width="6" height="6" rx="1.5" /><rect x="14" y="14" width="6" height="6" rx="1.5" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  folder: <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.2l2 2h7.8A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" />,
  "folder-plus": <><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.2l2 2h7.8A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" /><path d="M12 10.5v5M9.5 13h5" /></>,
  queue: <><rect x="4" y="4" width="16" height="5" rx="1.5" /><path d="M4 14h16M4 19h10" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  palette: <><path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.8-.9 1.8-1.9 0-.5-.2-.9-.5-1.3-.3-.3-.5-.8-.5-1.3 0-1 .8-1.8 1.9-1.8H17a4 4 0 0 0 4-4C21 6.6 17 3 12 3Z" /><circle cx="7.5" cy="11" r="1" /><circle cx="10" cy="7" r="1" /><circle cx="15" cy="7.5" r="1" /></>,
  settings: <><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></>,
  logout: <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />,
  image: <><rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="9" cy="10" r="1.5" /><path d="m21 16-5-5-9 9" /></>,
  flip: <><path d="M12 3v18" strokeDasharray="2 2.5" /><path d="M9 7 4 17h5zM15 7l5 10h-5z" /></>,
  contrast: <><circle cx="12" cy="12" r="9" /><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" /></>,
  blur: <><circle cx="12" cy="12" r="2" /><circle cx="12" cy="12" r="5.5" opacity=".6" /><circle cx="12" cy="12" r="9" opacity=".3" /></>,
  steps: <><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M9 4v16M15 4v16" /><path d="M3 4h6v16H3z" fill="currentColor" stroke="none" opacity=".9" /><path d="M9 4h6v16H9z" fill="currentColor" stroke="none" opacity=".4" /></>,
  board: <><rect x="3" y="4" width="9" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="10" rx="1.5" /><rect x="6" y="14" width="11" height="7" rx="1.5" /></>,
  undo: <path d="M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />,
  redo: <path d="m15 14 5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />,
  cursor: <path d="M5 3.5 18.5 10l-6 1.8L10 18z" />,
  text: <path d="M5 6V4.5h14V6M12 4.5v15M9 19.5h6" />,
  arrow: <path d="M5 19 19 5M10 5h9v9" />,
  "align-left": <path d="M4 6h16M4 10h10M4 14h16M4 18h10" />,
  "align-center": <path d="M4 6h16M7 10h10M4 14h16M7 18h10" />,
  "align-right": <path d="M4 6h16M10 10h10M4 14h16M10 18h10" />,
  heart: <path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z" />,
  duplicate: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></>,
  popout: <><path d="M14 4h6v6M20 4l-8 8" /><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" /></>,
  gridlines: <><rect x="3" y="3" width="18" height="18" rx="2.5" /><path d="M9 3v18M15 3v18M3 9h18M3 15h18" /></>,
  clusters: <><circle cx="7" cy="7.5" r="3" /><circle cx="17" cy="6.5" r="2.5" /><circle cx="15.5" cy="16.5" r="3.5" /><circle cx="6.5" cy="17" r="2" /><path d="M9.6 8.8 12.6 13.8M14.7 8 9.9 7.6" opacity=".45" /></>,
  pencil: <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />,
  crop: <><path d="M6 2v14a2 2 0 0 0 2 2h14" /><path d="M18 22V8a2 2 0 0 0-2-2H2" /></>,
  magnet: <><path d="m6 15-4-4 6.75-6.77a7.79 7.79 0 0 1 11 11L13 22l-4-4 6.39-6.36a2.14 2.14 0 0 0-3-3L6 15Z" /><path d="m5 8 4 4M12 15l4 4" /></>,
  pack: <><rect x="3" y="3" width="8" height="10" rx="1.5" /><rect x="13" y="3" width="8" height="6" rx="1.5" /><rect x="13" y="11" width="8" height="10" rx="1.5" /><rect x="3" y="15" width="8" height="6" rx="1.5" /></>,
  "edge-left": <><path d="M4 4v16" /><rect x="8" y="6" width="12" height="4" rx="1" /><rect x="8" y="14" width="8" height="4" rx="1" /></>,
  "edge-cx": <><path d="M12 3v18" /><rect x="5" y="6" width="14" height="4" rx="1" /><rect x="7" y="14" width="10" height="4" rx="1" /></>,
  "edge-right": <><path d="M20 4v16" /><rect x="4" y="6" width="12" height="4" rx="1" /><rect x="8" y="14" width="8" height="4" rx="1" /></>,
  "edge-top": <><path d="M4 4h16" /><rect x="6" y="8" width="4" height="12" rx="1" /><rect x="14" y="8" width="4" height="8" rx="1" /></>,
  "edge-cy": <><path d="M3 12h18" /><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="7" width="4" height="10" rx="1" /></>,
  "edge-bottom": <><path d="M4 20h16" /><rect x="6" y="4" width="4" height="12" rx="1" /><rect x="14" y="8" width="4" height="8" rx="1" /></>,
  "dist-x": <><path d="M4 4v16M20 4v16" /><rect x="9.5" y="7" width="5" height="10" rx="1" /></>,
  "dist-y": <><path d="M4 4h16M4 20h16" /><rect x="7" y="9.5" width="10" height="5" rx="1" /></>,
  "match-w": <><path d="M4 7h16M4 17h16M7 4l-3 3 3 3M17 4l3 3-3 3M7 14l-3 3 3 3M17 14l3 3-3 3" /></>,
  "match-h": <><path d="M7 4v16M17 4v16M4 7l3-3 3 3M4 17l3 3 3-3M14 7l3-3 3 3M14 17l3 3 3-3" /></>,
  download: <><path d="M12 3v12m0 0-4-4m4 4 4-4" /><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" /></>,
  play: <path d="m7 4 13 8-13 8V4Z" />,
  sliders: <><path d="M4 6h16M4 12h16M4 18h16" /><circle cx="9" cy="6" r="2" fill="var(--surface-2, currentColor)" /><circle cx="15" cy="12" r="2" fill="var(--surface-2, currentColor)" /><circle cx="10" cy="18" r="2" fill="var(--surface-2, currentColor)" /></>,
  eye: <><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" /><circle cx="12" cy="12" r="2.5" /></>,
  "eye-off": <><path d="M3 3l18 18" /><path d="M10.6 10.6a2.5 2.5 0 0 0 3.5 3.5" /><path d="M9.4 5.2A10.7 10.7 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-4.1 4.9" /><path d="M6.6 6.6A17.6 17.6 0 0 0 2 12s3.5 7 10 7a10.4 10.4 0 0 0 4.6-1" /></>,
  shield: <path d="M12 21s7-3.5 7-9V5.5L12 3 5 5.5V12c0 5.5 7 9 7 9Z" />,
  database: <><ellipse cx="12" cy="5.5" rx="8" ry="2.8" /><path d="M4 5.5v13c0 1.55 3.58 2.8 8 2.8s8-1.25 8-2.8v-13" /><path d="M4 12c0 1.55 3.58 2.8 8 2.8s8-1.25 8-2.8" /></>,
  send: <><path d="m21 3-6.5 18-3.5-7.5L3.5 10 21 3Z" /><path d="M21 3 11 13.5" /></>,
  sparkles: <path d="m12 3-1.8 5.4a2 2 0 0 1-1.3 1.3L3.5 11.5l5.4 1.8a2 2 0 0 1 1.3 1.3L12 20l1.8-5.4a2 2 0 0 1 1.3-1.3l5.4-1.8-5.4-1.8a2 2 0 0 1-1.3-1.3Z" />,
  chart: <path d="M5 19v-7M12 19V5M19 19v-9" />,
};

export type IconName = keyof typeof shapes;

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return <svg className="ui-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{shapes[name]}</svg>;
}

/** refr mark: monogram "r" with minimalist camera lens and flash dot. */
export function BrandMark({ size = 26 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="10 10 44 44" fill="none" aria-hidden="true" focusable="false">
      <path d="M18.5 47.5 V26.5 C18.5 20 23 16.5 29.5 16.5 H32.5" stroke="var(--accent, currentColor)" strokeWidth="8.2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="44.5" cy="18.5" r="4.6" fill="currentColor" />
      <circle cx="38.5" cy="39" r="8.2" stroke="currentColor" strokeWidth="4" opacity=".52" />
      <circle cx="38.5" cy="39" r="2.8" fill="currentColor" opacity=".42" />
    </svg>
  );
}
