import { motion } from "motion/react";
import { etaText } from "../lib/format";
import type { EtaBreakdown } from "../lib/types";

const SEGMENTS: Array<{ key: keyof Pick<EtaBreakdown, "o2a_seconds" | "fm_seconds" | "wt_seconds" | "lm_seconds">; label: string; color: string }> = [
  { key: "o2a_seconds", label: "Order → accept", color: "#8A7F72" },
  { key: "fm_seconds", label: "Rider → kitchen", color: "#3B6E8F" },
  { key: "wt_seconds", label: "Kitchen prep", color: "#E9A23B" },
  { key: "lm_seconds", label: "Last mile", color: "#2F6B4F" },
];

export function EtaBar({
  etaSeconds,
  breakdown,
  compact = false,
}: {
  etaSeconds: number | null;
  breakdown: EtaBreakdown | null;
  compact?: boolean;
}) {
  const total = breakdown?.total_seconds ?? etaSeconds;
  const parts = breakdown
    ? SEGMENTS.map((segment) => ({ ...segment, seconds: breakdown[segment.key] })).filter((segment) => segment.seconds > 0)
    : [];
  const sum = parts.reduce((acc, part) => acc + part.seconds, 0);

  return (
    <div className="eta">
      <div className="flex items-end justify-between gap-3">
        <div>
          <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted">Live ETA</div>
          <div className="mt-0.5 flex items-baseline gap-2">
            <span className="font-display text-[34px] leading-none tracking-[-0.02em] text-ink">{etaText(total)}</span>
            {breakdown ? (
              <span className="font-mono text-[9.5px] uppercase tracking-[0.14em] text-muted">
                {breakdown.source === "osrm" ? "OSRM roads" : "haversine"}
              </span>
            ) : null}
          </div>
        </div>
        {!compact && total !== null && total > 0 ? (
          <span className="mb-1 text-right text-[12px] leading-snug text-muted">
            arriving around
            <br />
            <strong className="font-semibold text-ink">
              {new Date(Date.now() + total * 1000).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}
            </strong>
          </span>
        ) : null}
      </div>

      {parts.length > 0 && sum > 0 ? (
        <>
          <div className="eta-track" role="img" aria-label="ETA breakdown">
            {parts.map((part) => (
              <motion.span
                key={part.key}
                layout
                initial={{ width: 0 }}
                animate={{ width: `${(part.seconds / sum) * 100}%` }}
                transition={{ type: "spring", stiffness: 120, damping: 24 }}
                style={{ background: part.color }}
                title={`${part.label}: ${etaText(part.seconds)}`}
              />
            ))}
          </div>
          {!compact ? (
            <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5">
              {parts.map((part) => (
                <div key={part.key} className="flex items-center justify-between gap-2 text-[11.5px]">
                  <span className="flex items-center gap-1.5 text-muted">
                    <span className="h-2 w-2 rounded-full" style={{ background: part.color }} aria-hidden="true" />
                    {part.label}
                  </span>
                  <span className="font-mono text-[10.5px] text-ink">{etaText(part.seconds)}</span>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <p className="mt-3 text-[12.5px] leading-relaxed text-muted">
          {total === null
            ? "The ETA appears as soon as a rider is assigned and sends a location ping."
            : "This order has reached its destination."}
        </p>
      )}
    </div>
  );
}
