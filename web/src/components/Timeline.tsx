import { motion } from "motion/react";
import { clock, timelineLabel } from "../lib/format";
import type { TimelineEvent } from "../lib/types";

const HIGHLIGHT = new Set([
  "order_placed",
  "order_accepted",
  "order_ready",
  "order_picked_up",
  "order_delivered",
  "order_cancelled",
  "payment_paid",
  "rider_assigned",
]);

export function Timeline({ events, limit, dark = false }: { events: TimelineEvent[]; limit?: number; dark?: boolean }) {
  const ordered = [...events].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  const shown = limit ? ordered.slice(-limit) : ordered;

  if (shown.length === 0) {
    return <p className={`text-[13px] ${dark ? "text-paper/45" : "text-muted"}`}>No timeline events yet.</p>;
  }

  return (
    <ol className={`timeline ${dark ? "timeline-dark" : ""}`}>
      {shown.map((event, index) => {
        const highlight = HIGHLIGHT.has(event.kind);
        return (
          <motion.li
            key={`${event.kind}-${event.at}-${index}`}
            initial={{ opacity: 0, x: -6 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ delay: Math.min(index * 0.035, 0.3), duration: 0.25 }}
            className={`timeline-item ${highlight ? "timeline-item-strong" : ""}`}
          >
            <span className="timeline-dot" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-3">
                <span className={`text-[13px] leading-snug ${highlight ? `font-semibold ${dark ? "text-paper" : "text-ink"}` : dark ? "text-paper/75" : "text-ink/80"}`}>
                  {timelineLabel(event.kind)}
                </span>
                <time className={`shrink-0 font-mono text-[10px] ${dark ? "text-paper/40" : "text-muted"}`} dateTime={event.at}>
                  {clock(event.at)}
                </time>
              </div>
              {typeof event.status === "string" && event.kind === "order_placed" ? (
                <div className={`mt-0.5 text-[11.5px] ${dark ? "text-paper/45" : "text-muted"}`}>Status: {event.status}</div>
              ) : null}
            </div>
          </motion.li>
        );
      })}
    </ol>
  );
}
