import { lazy, Suspense, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { motion, useReducedMotion } from "motion/react";
import { BrandLink } from "../components/Brand";
import { Icon, type IconName } from "../components/Icons";
import { LiveDot } from "../components/ui";

// Three.js + the rider model load as their own chunk after the hero paints.
const RiderScene = lazy(() => import("../components/RiderScene").then((m) => ({ default: m.RiderScene })));
import { roleHome } from "../lib/api";
import { useAuth } from "../state/auth";
import { useToast } from "../state/toast";
import type { Role } from "../lib/types";

function TicketArt() {
  return (
    <svg viewBox="0 0 260 112" className="h-full w-full" aria-hidden="true">
      <rect width="260" height="112" rx="14" fill="#F7EBDD" />
      <circle cx="212" cy="24" r="46" fill="#F3B39C" opacity="0.55" />
      <g transform="translate(22 18) rotate(-3)">
        <rect width="132" height="78" rx="10" fill="#FFFDF8" stroke="#E2D7C6" />
        <circle cx="16" cy="18" r="5" fill="#E63B2E" />
        <rect x="28" y="14" width="58" height="7" rx="3.5" fill="#17130F" />
        <rect x="16" y="34" width="96" height="5" rx="2.5" fill="#DCCFBB" />
        <rect x="16" y="46" width="72" height="5" rx="2.5" fill="#DCCFBB" />
        <rect x="16" y="60" width="42" height="7" rx="3.5" fill="#2F6B4F" />
      </g>
      <g transform="translate(150 30) rotate(5)">
        <rect width="86" height="58" rx="10" fill="#17130F" />
        <circle cx="18" cy="19" r="6" fill="#E63B2E" />
        <rect x="30" y="15" width="40" height="7" rx="3.5" fill="#F6F1E7" />
        <rect x="14" y="34" width="58" height="5" rx="2.5" fill="#F6F1E7" opacity="0.4" />
        <rect x="14" y="44" width="34" height="5" rx="2.5" fill="#F6F1E7" opacity="0.4" />
      </g>
    </svg>
  );
}

function RailArt() {
  return (
    <svg viewBox="0 0 260 112" className="h-full w-full" aria-hidden="true">
      <rect width="260" height="112" rx="14" fill="#F7EBDD" />
      <path d="M18 30h224" stroke="#D3C5B0" strokeWidth="2" strokeDasharray="4 6" />
      {[0, 1, 2].map((i) => (
        <g key={i} transform={`translate(${22 + i * 76} ${22 + (i === 1 ? 6 : 0)})`}>
          <rect width="64" height="70" rx="9" fill="#FFFDF8" stroke="#E2D7C6" />
          <rect x="10" y="12" width="28" height="6" rx="3" fill={i === 1 ? "#E63B2E" : "#17130F"} />
          <rect x="10" y="26" width="44" height="4" rx="2" fill="#DCCFBB" />
          <rect x="10" y="36" width="36" height="4" rx="2" fill="#DCCFBB" />
          <rect x="10" y="52" width="26" height="8" rx="4" fill={i === 1 ? "#2F6B4F" : "#EFE7D8"} />
        </g>
      ))}
    </svg>
  );
}

function RouteArt() {
  return (
    <svg viewBox="0 0 260 112" className="h-full w-full" aria-hidden="true">
      <rect width="260" height="112" rx="14" fill="#F7EBDD" />
      <path d="M28 82 C 70 82, 74 34, 118 34 S 176 82, 226 36" fill="none" stroke="#E63B2E" strokeWidth="3.5" strokeLinecap="round" />
      <path d="M28 82 C 70 82, 74 34, 118 34 S 176 82, 226 36" fill="none" stroke="#FFFDF8" strokeWidth="1.2" strokeDasharray="2 10" strokeLinecap="round" />
      <circle cx="28" cy="82" r="10" fill="#17130F" />
      <path d="M24 82h8M28 78v8" stroke="#F6F1E7" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="226" cy="36" r="11" fill="#FFFDF8" stroke="#E63B2E" strokeWidth="2.6" />
      <circle cx="226" cy="36" r="4" fill="#E63B2E" />
      <circle cx="118" cy="34" r="12" fill="#E63B2E" stroke="#FFFDF8" strokeWidth="3" />
      <path d="M113 37h3l2-6h-3M116 37h4" stroke="#FFFDF8" strokeWidth="1.5" strokeLinecap="round" fill="none" />
    </svg>
  );
}

function HexArt() {
  return (
    <svg viewBox="0 0 260 112" className="h-full w-full" aria-hidden="true">
      <rect width="260" height="112" rx="14" fill="#1F1A16" />
      {[
        { x: 44, y: 56, c: "#2F6B4F", o: 0.9 },
        { x: 86, y: 32, c: "#E9A23B", o: 0.9 },
        { x: 86, y: 80, c: "#2F6B4F", o: 0.7 },
        { x: 128, y: 56, c: "#E63B2E", o: 0.95 },
        { x: 170, y: 32, c: "#E9A23B", o: 0.85 },
        { x: 170, y: 80, c: "#2F6B4F", o: 0.8 },
        { x: 212, y: 56, c: "#E63B2E", o: 0.7 },
      ].map((hex, i) => (
        <polygon
          key={i}
          points="0,-22 19,-11 19,11 0,22 -19,11 -19,-11"
          transform={`translate(${hex.x} ${hex.y})`}
          fill={hex.c}
          fillOpacity={0.22}
          stroke={hex.c}
          strokeOpacity={hex.o}
          strokeWidth="1.6"
        />
      ))}
      <circle cx="128" cy="56" r="4.5" fill="#F6F1E7" />
      <circle cx="170" cy="32" r="3.5" fill="#F6F1E7" />
      <circle cx="86" cy="80" r="3.5" fill="#F6F1E7" />
    </svg>
  );
}

type Seat = {
  role: Role;
  index: string;
  title: string;
  copy: string;
  cta: string;
  icon: IconName;
  art: ReactNode;
  dark?: boolean;
};

const SEATS: Seat[] = [
  {
    role: "customer",
    index: "01",
    title: "Customer",
    copy: "Order from a Bengaluru kitchen and watch every turn of the ride on a live map.",
    cta: "Order dinner",
    icon: "bag",
    art: <TicketArt />,
  },
  {
    role: "restaurant",
    index: "02",
    title: "Kitchen",
    copy: "Accept paid orders, pack them, mark them ready. Dispatch finds the rider.",
    cta: "Open kitchen board",
    icon: "chef",
    art: <RailArt />,
  },
  {
    role: "rider",
    index: "03",
    title: "Rider",
    copy: "See offers with distance, accept in one tap, navigate and deliver with proof.",
    cta: "Open rider console",
    icon: "bike",
    art: <RouteArt />,
  },
  {
    role: "admin",
    index: "04",
    title: "Operations",
    copy: "Watch the city live, ask the grounded agent, approve risky actions, run chaos drills.",
    cta: "Enter God-View",
    icon: "eye",
    art: <HexArt />,
    dark: true,
  },
];

const MOVES = [
  { n: "01", title: "Order placed", copy: "Idempotent by key. The kitchen sees it the moment it commits." },
  { n: "02", title: "Paid, then accepted", copy: "The payment gate holds the state machine: no payment, no acceptance." },
  { n: "03", title: "Packed and ready", copy: "A just-in-time hold waits until a rider would arrive as the food is packed." },
  { n: "04", title: "Rider offered, rider accepts", copy: "H3 surge, expanding rings, row-locked capacity. One offer, one winner." },
  { n: "05", title: "Tracked to the door", copy: "SSE carries every status, ping and decomposed ETA. Proof is geo-checked." },
];

const INVARIANTS = [
  { id: "I1", text: "One pending offer per order" },
  { id: "I2", text: "Rider capacity held under a row lock" },
  { id: "I3", text: "Two accepts, one winner" },
  { id: "I4", text: "Expiry checked inside the transaction" },
  { id: "I5", text: "Order rider re-checked before commit" },
];

export function Landing() {
  const { user, loginDemo } = useAuth();
  const { toast } = useToast();
  const navigate = useNavigate();
  const reduce = useReducedMotion() ?? false;
  const [busy, setBusy] = useState<Role | null>(null);

  async function enter(role: Role) {
    if (busy) return;
    if (user?.role === role) {
      navigate(roleHome(role));
      return;
    }
    setBusy(role);
    try {
      const next = await loginDemo(role);
      navigate(roleHome(next.role));
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not sign in", "error");
    } finally {
      setBusy(null);
    }
  }

  const rise = (delay: number) =>
    reduce
      ? {}
      : {
          initial: { opacity: 0, y: 22 },
          animate: { opacity: 1, y: 0 },
          transition: { duration: 0.7, delay, ease: [0.22, 1, 0.36, 1] as const },
        };

  return (
    <div className="landing">
      <header className="landing-nav">
        <BrandLink />
        <div className="flex items-center gap-2 sm:gap-3">
          <a href="/docs" target="_blank" rel="noreferrer" className="hidden items-center gap-1.5 rounded-lg px-3 py-2 text-[13px] font-semibold text-muted transition-colors hover:text-ink sm:inline-flex">
            API docs
            <Icon name="arrow-up-right" size={14} />
          </a>
          {user ? (
            <Link to={roleHome(user.role)} className="btn btn-dark btn-sm sm:btn">
              Open dashboard
              <Icon name="arrow-right" size={15} />
            </Link>
          ) : (
            <Link to="/login" className="btn btn-outline btn-sm sm:btn">
              Sign in
            </Link>
          )}
        </div>
      </header>

      <section className="landing-wrap hero">
        <div>
          <motion.div {...rise(0.02)} className="eyebrow">
            <LiveDot label="Bengaluru · live dispatch" />
          </motion.div>

          <motion.h1 {...rise(0.08)} className="hero-title mt-5">
            Dinner,
            <br />
            <em>dispatched.</em>
          </motion.h1>

          <motion.p {...rise(0.16)} className="mt-6 max-w-[46ch] text-[16px] leading-relaxed text-muted sm:text-[17px]">
            Tomato Live sends every order to the right rider in seconds, then shows you every turn. H3 surge, just-in-time dispatch and a live map from kitchen to doorstep.
          </motion.p>

          <motion.div {...rise(0.22)} className="mt-8 flex flex-col gap-3 sm:flex-row">
            <button type="button" className="btn btn-primary btn-lg" onClick={() => void enter("customer")} disabled={busy !== null}>
              {busy === "customer" ? "Opening the kitchen…" : "Order dinner"}
              <Icon name="arrow-right" size={17} />
            </button>
            <button type="button" className="btn btn-outline btn-lg" onClick={() => void enter("admin")} disabled={busy !== null}>
              <Icon name="eye" size={17} />
              {busy === "admin" ? "Tuning in…" : "See the city live"}
            </button>
          </motion.div>

          <motion.p {...rise(0.26)} className="mt-4 text-[12.5px] text-muted">
            One click signs you in with a demo seat. No signup, no card.
          </motion.p>

          <motion.dl {...rise(0.32)} className="mt-10 grid max-w-[520px] grid-cols-3 gap-4 border-t border-line pt-6">
            {[
              { k: "H3 res 8", v: "surge-aware dispatch" },
              { k: "SSE", v: "live tracking stream" },
              { k: "0", v: "double assignments, by design" },
            ].map((fact) => (
              <div key={fact.k}>
                <dt className="font-display text-[24px] font-semibold leading-none tracking-[-0.02em] text-ink">{fact.k}</dt>
                <dd className="mt-1.5 text-[11.5px] leading-snug text-muted">{fact.v}</dd>
              </div>
            ))}
          </motion.dl>
        </div>

        <motion.div
          className="hero-scene"
          initial={reduce ? false : { opacity: 0, scale: 0.97, y: 18 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          transition={{ duration: 0.8, delay: 0.12, ease: [0.22, 1, 0.36, 1] }}
        >
          <Suspense fallback={<div className="h-full w-full" aria-hidden="true" />}>
            <RiderScene variant="hero" />
          </Suspense>

          <motion.div className="scene-chip left-4 top-4" animate={reduce ? undefined : { y: [0, -4, 0] }} transition={{ duration: 5, repeat: Infinity, ease: "easeInOut" }}>
            <span className="h-1.5 w-1.5 rounded-full bg-tomato" aria-hidden="true" />
            Live · Bengaluru
          </motion.div>
          <motion.div className="scene-chip right-4 top-4 hidden sm:inline-flex" animate={reduce ? undefined : { y: [0, 4, 0] }} transition={{ duration: 6, repeat: Infinity, ease: "easeInOut", delay: 0.6 }}>
            Surge 1.4× · Indiranagar
          </motion.div>

          <motion.div
            className="absolute bottom-4 left-4 z-10 w-[210px] rounded-2xl border border-ink/8 bg-surface/90 p-3.5 shadow-[0_18px_40px_-24px_rgba(23,19,15,0.55)] backdrop-blur-md"
            animate={reduce ? undefined : { y: [0, -5, 0] }}
            transition={{ duration: 5.6, repeat: Infinity, ease: "easeInOut", delay: 0.3 }}
          >
            <div className="flex items-center justify-between">
              <span className="font-mono text-[9px] uppercase tracking-[0.16em] text-muted">Order #T-2048</span>
              <span className="pill pill-tomato pill-sm">On the way</span>
            </div>
            <div className="mt-2.5 flex items-baseline justify-between">
              <span className="font-display text-[22px] font-semibold leading-none tracking-[-0.02em]">12 min</span>
              <span className="text-[11px] text-muted">to your door</span>
            </div>
            <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-paper-2">
              <motion.div className="h-full rounded-full bg-tomato" initial={{ width: "18%" }} animate={{ width: "72%" }} transition={{ duration: 2.4, delay: 0.6, ease: [0.22, 1, 0.36, 1] }} />
            </div>
          </motion.div>

          <motion.div
            className="scene-chip bottom-4 right-4 hidden sm:inline-flex"
            animate={reduce ? undefined : { y: [0, 4, 0] }}
            transition={{ duration: 5.2, repeat: Infinity, ease: "easeInOut", delay: 0.9 }}
          >
            <Icon name="bike" size={14} />
            Arjun · 0.8 km away
          </motion.div>

          <div className="pointer-events-none absolute left-1/2 top-[62px] hidden -translate-x-1/2 font-mono text-[9px] uppercase tracking-[0.18em] text-ink/35 lg:block">
            Move your cursor — the rider leans
          </div>
        </motion.div>
      </section>

      <section id="seats" className="landing-wrap pb-20 pt-6 md:pb-28">
        <div className="flex flex-col justify-between gap-4 md:flex-row md:items-end">
          <div>
            <div className="eyebrow">Four seats at the table</div>
            <h2 className="mt-3 max-w-[16ch] font-display text-[38px] font-semibold leading-[1.02] tracking-[-0.03em] sm:text-[48px]">
              Pick a side of the city.
            </h2>
          </div>
          <p className="max-w-[40ch] text-[14.5px] leading-relaxed text-muted">
            Every seat is a real login against the live API. Open two tabs, take two seats, and watch one order move through the whole night.
          </p>
        </div>

        <div className="mt-9 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {SEATS.map((seat, index) => (
            <motion.article
              key={seat.role}
              className={`role-card ${seat.dark ? "role-card-dark" : ""}`}
              initial={reduce ? false : { opacity: 0, y: 24 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true, margin: "-60px" }}
              transition={{ duration: 0.55, delay: index * 0.07, ease: [0.22, 1, 0.36, 1] }}
            >
              <div className="flex items-center justify-between">
                <span className={`font-mono text-[10px] uppercase tracking-[0.2em] ${seat.dark ? "text-paper/45" : "text-muted"}`}>{seat.index}</span>
                <span className={`inline-flex h-9 w-9 items-center justify-center rounded-full border ${seat.dark ? "border-paper/15 text-paper/80" : "border-line text-ink"}`}>
                  <Icon name={seat.icon} size={17} />
                </span>
              </div>
              <div className="role-art mt-5">{seat.art}</div>
              <h3 className="font-display text-[27px] font-semibold leading-none tracking-[-0.02em]">{seat.title}</h3>
              <p className={`mt-2.5 flex-1 text-[13.5px] leading-relaxed ${seat.dark ? "text-paper/65" : "text-muted"}`}>{seat.copy}</p>
              <button
                type="button"
                className={`btn mt-5 w-full ${seat.dark ? "btn-primary" : "btn-dark"}`}
                onClick={() => void enter(seat.role)}
                disabled={busy !== null}
              >
                {busy === seat.role ? "Signing in…" : seat.cta}
                <Icon name="arrow-right" size={15} />
              </button>
            </motion.article>
          ))}
        </div>
      </section>

      <section className="border-t border-line bg-paper-2/60">
        <div className="landing-wrap grid grid-cols-1 gap-12 py-20 lg:grid-cols-[0.8fr_1.2fr] lg:gap-20">
          <div>
            <div className="eyebrow">The night, in five moves</div>
            <h2 className="mt-3 max-w-[13ch] font-display text-[38px] font-semibold leading-[1.02] tracking-[-0.03em] sm:text-[46px]">
              From tap to doorstep.
            </h2>
            <p className="mt-4 max-w-[36ch] text-[14.5px] leading-relaxed text-muted">
              No step is held together by timing alone. Every transition is a transaction, every notification is staged in an outbox, and every number on screen comes from the database.
            </p>
          </div>

          <ol className="relative">
            <div className="absolute left-[19px] top-2 bottom-2 w-px bg-line" aria-hidden="true" />
            {MOVES.map((move, index) => (
              <motion.li
                key={move.n}
                className="relative flex gap-5 pb-8 last:pb-0"
                initial={reduce ? false : { opacity: 0, x: 14 }}
                whileInView={{ opacity: 1, x: 0 }}
                viewport={{ once: true, margin: "-40px" }}
                transition={{ duration: 0.45, delay: index * 0.06 }}
              >
                <span className="relative z-10 flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-line bg-surface font-mono text-[10px] font-semibold tracking-[0.08em] text-ink">
                  {move.n}
                </span>
                <div className="pt-1.5">
                  <h3 className="text-[15px] font-bold tracking-[-0.01em] text-ink">{move.title}</h3>
                  <p className="mt-1 max-w-[52ch] text-[13.5px] leading-relaxed text-muted">{move.copy}</p>
                </div>
              </motion.li>
            ))}
          </ol>
        </div>
      </section>

      <section className="landing-wrap py-16 md:py-20">
        <div className="grain relative overflow-hidden rounded-[28px] bg-ink px-6 py-10 text-paper sm:px-10 sm:py-12">
          <div className="relative z-10 grid grid-cols-1 gap-8 lg:grid-cols-[0.9fr_1.1fr] lg:items-center">
            <div>
              <div className="font-mono text-[10px] uppercase tracking-[0.2em] text-paper/45">Correctness, not vibes</div>
              <h2 className="mt-3 max-w-[15ch] font-display text-[34px] font-semibold leading-[1.04] tracking-[-0.03em] sm:text-[42px]">
                Trust is a database constraint.
              </h2>
              <p className="mt-4 max-w-[42ch] text-[14px] leading-relaxed text-paper/60">
                Five invariants hold under a 50-rider race, a silent GPS and a flooded H3 cell. The God-View shows them live, and the chaos buttons try to break them.
              </p>
            </div>
            <div className="flex flex-wrap gap-2.5">
              {INVARIANTS.map((inv) => (
                <span key={inv.id} className="invariant-chip">
                  <span className="text-tomato">{inv.id}</span>
                  {inv.text}
                </span>
              ))}
            </div>
          </div>
          <div className="pointer-events-none absolute -right-20 -top-24 h-72 w-72 rounded-full bg-tomato/25 blur-3xl" aria-hidden="true" />
          <div className="pointer-events-none absolute -bottom-24 left-1/3 h-64 w-64 rounded-full bg-basil/20 blur-3xl" aria-hidden="true" />
        </div>
      </section>

      <footer className="border-t border-line">
        <div className="landing-wrap flex flex-col items-start justify-between gap-4 py-8 sm:flex-row sm:items-center">
          <div className="flex items-center gap-3">
            <BrandLink />
            <span className="hidden text-[12px] text-muted sm:inline">Dinner, dispatched.</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px] text-muted">
            <a href="/docs" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-ink">
              API docs <Icon name="arrow-up-right" size={13} />
            </a>
            <Link to="/ops" className="hover:text-ink">
              Classic God-View
            </Link>
            <span>Built for India AI Open · Round 2</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
