import { useEffect, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Icon, type IconName } from "./Icons";
import { PAYMENT_META, STATUS_META, type Tone } from "../lib/format";
import { useCountUp, useScrollLock } from "../lib/hooks";
import type { OrderStatus, PaymentStatus } from "../lib/types";

const TONE_CLASS: Record<Tone, string> = {
  tomato: "pill-tomato",
  basil: "pill-basil",
  saffron: "pill-saffron",
  ink: "pill-ink",
  muted: "pill-muted",
  blue: "pill-blue",
};

export function StatusPill({ status, size = "md" }: { status: OrderStatus; size?: "sm" | "md" }) {
  const meta = STATUS_META[status];
  return (
    <span className={`pill ${TONE_CLASS[meta.tone]} ${size === "sm" ? "pill-sm" : ""}`}>
      <span className="pill-dot" aria-hidden="true" />
      {meta.label}
    </span>
  );
}

export function PaymentPill({ status, size = "md" }: { status: PaymentStatus; size?: "sm" | "md" }) {
  const meta = PAYMENT_META[status];
  return (
    <span className={`pill ${TONE_CLASS[meta.tone]} ${size === "sm" ? "pill-sm" : ""}`}>
      <Icon name={status === "paid" ? "check" : status === "failed" ? "alert" : "clock"} size={12} strokeWidth={2} />
      {meta.label}
    </span>
  );
}

export function LiveDot({ label = "Live", tone = "tomato" }: { label?: string; tone?: "tomato" | "basil" | "saffron" | "paper" }) {
  return (
    <span className={`live-dot live-dot-${tone}`}>
      <span className="live-dot-pulse" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

export function Mono({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <span className={`font-mono text-[10.5px] uppercase tracking-[0.18em] ${className}`}>{children}</span>;
}

export function Spinner({ size = 18, className = "" }: { size?: number; className?: string }) {
  return (
    <svg className={`spinner ${className}`} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2.6" />
      <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
    </svg>
  );
}

export function Skeleton({ className = "" }: { className?: string }) {
  return <div className={`skeleton ${className}`} aria-hidden="true" />;
}

export function EmptyState({
  icon,
  title,
  body,
  action,
}: {
  icon: IconName;
  title: string;
  body: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <span className="empty-icon" aria-hidden="true">
        <Icon name={icon} size={26} />
      </span>
      <h3 className="font-display text-[24px] leading-tight tracking-[-0.01em]">{title}</h3>
      <p className="mt-1.5 max-w-[38ch] text-[14px] leading-relaxed text-muted">{body}</p>
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}

export function CountUp({ value, decimals = 0, suffix = "" }: { value: number; decimals?: number; suffix?: string }) {
  const animated = useCountUp(value);
  return (
    <>
      {animated.toLocaleString("en-IN", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}
      {suffix}
    </>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  width = 460,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  width?: number;
}) {
  useScrollLock(open);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          className="modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) onClose();
          }}
        >
          <motion.div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label={title}
            style={{ maxWidth: width }}
            initial={{ opacity: 0, y: 18, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.98 }}
            transition={{ type: "spring", stiffness: 380, damping: 30 }}
          >
            <div className="flex items-start justify-between gap-4">
              <h2 className="font-display text-[26px] leading-tight tracking-[-0.015em]">{title}</h2>
              <button type="button" className="icon-btn" onClick={onClose} aria-label="Close dialog">
                <Icon name="close" size={18} />
              </button>
            </div>
            <div className="mt-4">{children}</div>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <div className="error-note" role="alert">
      <Icon name="alert" size={16} />
      <span>{children}</span>
    </div>
  );
}
