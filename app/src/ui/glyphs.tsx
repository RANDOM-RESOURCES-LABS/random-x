// Line icons (24 x 24, stroked with currentColor). Agent glyphs follow the agents in config/agents.

import type { JSX } from "solid-js";
import type { AvatarGlyph } from "../settings/settings";

const PATHS = {
  spark: "M12 3v5M12 16v5M3 12h5M16 12h5M6.5 6.5l3 3M14.5 14.5l3 3M17.5 6.5l-3 3M9.5 14.5l-3 3",
  bolt: "M13 2 4 14h7l-1 8 9-12h-7l1-8z",
  leaf: "M5 19c0-8 6-14 14-14 0 8-6 14-14 14zM5 19l7-7",
  moon: "M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z",
  cube: "M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zM12 12l8-4.5M12 12v9M12 12 4 7.5",
  pen: "M4 20l4-1L19 8l-3-3L5 16l-1 4zM14 7l3 3",
  list: "M9 6h11M9 12h11M9 18h11M4 6h1M4 12h1M4 18h1",
  arrange: "M8 20V4M4 8l4-4 4 4M16 4v16M12 16l4 4 4-4",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z",
  shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3zM8.5 12l2.5 2.5 4.5-5",
  branch: "M6 4v10M6 14a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM18 4a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM18 10c0 4-8 3-12 5",
  wrench: "M14.5 6.5a4 4 0 0 0 5 5L12 19a2.1 2.1 0 0 1-3-3l7.5-7.5zM14.5 6.5 17 4l3 3-2.5 2.5",
  home: "M4 11l8-7 8 7M6 9.5V20h12V9.5M10 20v-5h4v5",
  palette:
    "M12 3a9 9 0 0 0 0 18c1.2 0 2-.8 2-1.8 0-1.2-1-1.6-1-2.7 0-1 .8-1.5 1.8-1.5H17a4 4 0 0 0 4-4C21 6.5 17 3 12 3zM7.5 11.5h.01M10 7.5h.01M14.5 7.5h.01",
  check: "M5 12.5l4.5 4.5L19 7.5",
  play: "M7 4.5v15l12-7.5-12-7.5z",
  stop: "M7 7h10v10H7z",
  inbox: "M4 13l2.5-8h11L20 13v6H4v-6zM4 13h5l1 2h4l1-2h5",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z",
  server: "M4 5h16v6H4zM4 13h16v6H4zM8 8h.01M8 16h.01",
  plus: "M12 5v14M5 12h14",
  back: "M15 5l-7 7 7 7",
  send: "M4 12l16-8-6 16-2-7-8-1z",
  chevron: "M9 6l6 6-6 6",
  terminal: "M4 5h16v14H4zM7 9l3 3-3 3M12 15h5",
  file: "M6 3h8l4 4v14H6zM14 3v4h4",
  voice: "M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4",
  mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7",
  gauge: "M4 17a8 8 0 1 1 16 0M12 17l4-5M12 17h.01",
  search: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM15.5 15.5 20 20",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  pin: "M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7",
  star: "M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9L12 3.5z",
  archive: "M4 5h16v4H4zM5.5 9v10h13V9M10 13h4",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  panel: "M4 5h16v14H4zM9.5 5v14",
  chat: "M5 5h14v10H9l-4 4V5z",
  mail: "M4 6h16v12H4zM4 7l8 6 8-6",
  sliders: "M4 7h10M18 7h2M4 17h4M12 17h8M14 5v4M8 15v4",
  menu: "M4 7h16M4 12h16M4 17h16",
  close: "M6 6l12 12M18 6 6 18",
  waves:
    "M2 12c0-1.71 1.35-2.84 3-3v-2c-2.65 0-4 2.35-4 4s1.35 4 4 4v2c-1.65 0-3-1.13-3-3zM6 12c0-1.71 1.35-2.84 3-3v-2c-2.65 0-4 2.35-4 4s1.35 4 4 4v2c-1.65 0-3-1.13-3-3zM10 12c0-1.71 1.35-2.84 3-3v-2c-2.65 0-4 2.35-4 4s1.35 4 4 4v2c-1.65 0-3-1.13-3-3zM14 12c0-1.71 1.35-2.84 3-3v-2c-2.65 0-4 2.35-4 4s1.35 4 4 4v2c-1.65 0-3-1.13-3-3zM18 12c0-1.71 1.35-2.84 3-3v-2c-2.65 0-4 2.35-4 4s1.35 4 4 4v2c-1.65 0-3-1.13-3-3z",
  download: "M12 4v11M7.5 10.5 12 15l4.5-4.5M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2",
  target: "M12 21a9 9 0 1 1 9-9M12 16a4 4 0 1 1 4-4M13 13l7 7M13 13l2 6 2-2 2-2-6-2z",
  camera:
    "M4 8h3l2-2.5h6L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1zM12 16.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z",
  external: "M14 4h6v6M20 4 10 14M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18",
  smartphone: "M7 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM11 17.5h2",
  brain:
    "M9.5 4A3.5 3.5 0 0 0 6 7.5a3.5 3.5 0 0 0-2 3.2A3.5 3.5 0 0 0 5.5 14a3.5 3.5 0 0 0 3.5 5.5h.5V4zM14.5 4A3.5 3.5 0 0 1 18 7.5a3.5 3.5 0 0 1 2 3.2A3.5 3.5 0 0 1 18.5 14a3.5 3.5 0 0 1-3.5 5.5h-.5V4z",
  copy: "M8 8h11v11H8zM5 15H4V4h11v1",
  bell: "M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0",
} as const;

export type GlyphName = keyof typeof PATHS;

export const AGENT_GLYPHS: Record<string, GlyphName> = {
  auto: "spark",
  build: "wrench",
  plan: "list",
  designer: "pen",
  "design-critic": "eye",
  reviewer: "shield",
  github: "branch",
};

export function Glyph(props: { name: GlyphName | AvatarGlyph; size?: number; label?: string }): JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      width={props.size ?? 20}
      height={props.size ?? 20}
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      role={props.label ? "img" : undefined}
      aria-label={props.label}
      aria-hidden={props.label ? undefined : "true"}
    >
      <path d={PATHS[props.name]} />
    </svg>
  );
}
