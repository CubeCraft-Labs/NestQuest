import type { ReactNode } from "react";

function Glyph({ size, children }: { size: number; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

export function SettingsGlyph({ size = 18 }: { size?: number }) {
  return <Glyph size={size}>
    <path d="M10 2h4l.7 2.6 1.7 1 2.6-.7 2 3.5-1.9 1.9v2l1.9 1.9-2 3.5-2.6-.7-1.7 1-.7 2.6h-4l-.7-2.6-1.7-1-2.6.7-2-3.5 1.9-1.9v-2L3 8.4l2-3.5 2.6.7 1.7-1Z"
      transform="translate(0 1)" />
    <circle cx="12" cy="12" r="3" />
  </Glyph>;
}

export function HomeGlyph({ size = 18 }: { size?: number }) {
  return <Glyph size={size}><path d="m3 10 9-7 9 7v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M9 21v-7h6v7"/></Glyph>;
}

export function ActivityGlyph({ size = 18 }: { size?: number }) {
  return <Glyph size={size}><path d="M3 12a9 9 0 1 1 2.7 6.4M3 5v7h7m2-5v5l3 2"/></Glyph>;
}

export function PhoneGlyph({ size = 19 }: { size?: number }) {
  return <Glyph size={size}><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/></Glyph>;
}

export function CalendarGlyph({ size = 19 }: { size?: number }) {
  return <Glyph size={size}>
    <rect x="3" y="5" width="18" height="16" rx="2"/>
    <path d="M8 3v4m8-4v4M3 10h18m-12 5h2m3 0h2"/>
  </Glyph>;
}
