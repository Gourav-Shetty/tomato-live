import { Link } from "react-router-dom";

export function TomatoMark({ size = 34 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <circle cx="32" cy="37" r="20" fill="#E63B2E" />
      <path
        d="M32 19c-3.5-6-9.5-7-13-6 2.4 3.6 4.8 6 8.4 7.2-4.8 0-8.4 1.2-10.8 3.6 4.8 1.2 9.6 1.2 13.2 0 2.4 1.2 4.8 1.2 7.2 0 3.6 1.2 8.4 1.2 13.2 0-2.4-2.4-6-3.6-10.8-3.6 3.6-1.2 6-3.6 8.4-7.2-3.5-1-9.5 0-13 6z"
        fill="#2F6B4F"
      />
      <path d="M24 34c1.2-2.4 3.2-3.6 5.6-3.8" stroke="#F6F1E7" strokeWidth="2.6" strokeLinecap="round" fill="none" opacity="0.85" />
    </svg>
  );
}

export function Wordmark({ compact = false, light = false }: { compact?: boolean; light?: boolean }) {
  return (
    <span className={`inline-flex items-center gap-2.5 ${light ? "text-paper" : "text-ink"}`}>
      <TomatoMark size={compact ? 28 : 34} />
      <span className="flex items-baseline gap-2">
        <span className={`font-display leading-none tracking-[-0.02em] ${compact ? "text-[22px]" : "text-[27px]"}`} style={{ fontWeight: 600 }}>
          Tomato
        </span>
        <span
          className={`font-mono text-[10px] uppercase tracking-[0.22em] ${light ? "text-paper/60" : "text-muted"}`}
        >
          Live
        </span>
      </span>
    </span>
  );
}

export function BrandLink({ light = false, to = "/" }: { light?: boolean; to?: string }) {
  return (
    <Link to={to} className="inline-flex items-center rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-tomato" aria-label="Tomato Live home">
      <Wordmark light={light} />
    </Link>
  );
}
