import { useState, type FormEvent } from "react";
import { Link, Navigate, useNavigate } from "react-router-dom";
import { motion } from "motion/react";
import { BrandLink } from "../components/Brand";
import { Icon, type IconName } from "../components/Icons";
import { ErrorNote, Spinner } from "../components/ui";
import { DEMO_ACCOUNTS, roleHome } from "../lib/api";
import { useAuth } from "../state/auth";
import { useToast } from "../state/toast";
import type { Role } from "../lib/types";

const SEATS: Array<{ role: Role; icon: IconName; blurb: string }> = [
  { role: "customer", icon: "bag", blurb: "Order dinner and track it live" },
  { role: "restaurant", icon: "chef", blurb: "Accept, cook, mark ready" },
  { role: "rider", icon: "bike", blurb: "Accept offers, navigate, deliver" },
  { role: "admin", icon: "eye", blurb: "God-View, copilot, chaos drills" },
];

export function Login() {
  const { user, login, register, loginDemo } = useAuth();
  const { toast } = useToast();
  const navigate = useNavigate();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  if (user) return <Navigate to={roleHome(user.role)} replace />;

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (mode === "register" && name.trim().length === 0) {
      setError("Tell us your name so the kitchen knows who is ordering.");
      return;
    }
    if (password.length < 8) {
      setError("Passwords need at least 8 characters.");
      return;
    }
    setBusy("form");
    try {
      const next = mode === "login" ? await login(email.trim(), password) : await register(name.trim(), email.trim(), password);
      toast(`Welcome${mode === "register" ? "" : " back"}, ${(next.name ?? next.email).split(" ")[0]}.`, "ok");
      navigate(roleHome(next.role));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setBusy(null);
    }
  }

  async function enterDemo(role: Role) {
    if (busy) return;
    setBusy(role);
    setError(null);
    try {
      const next = await loginDemo(role);
      toast(`Signed in as ${next.name ?? next.email}.`, "ok");
      navigate(roleHome(next.role));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sign in");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="min-h-screen bg-paper">
      <header className="landing-nav">
        <BrandLink />
        <Link to="/" className="btn btn-ghost btn-sm">
          <Icon name="arrow-left" size={15} />
          Back home
        </Link>
      </header>

      <div className="login-grid">
        <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}>
          <div className="eyebrow">Welcome in</div>
          <h1 className="mt-3 font-display text-[46px] font-semibold leading-[0.98] tracking-[-0.035em] sm:text-[56px]">
            Take your <em className="italic text-tomato">seat.</em>
          </h1>
          <p className="mt-4 max-w-[40ch] text-[14.5px] leading-relaxed text-muted">
            Sign in to your account, or create a customer account in a few seconds. Demo seats are on the right.
          </p>

          <div className="card mt-7 p-6 sm:p-7">
            <div className="flex gap-1 rounded-xl bg-paper-2 p-1" role="tablist" aria-label="Authentication mode">
              {(["login", "register"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={mode === tab}
                  className={`relative flex-1 rounded-lg px-4 py-2.5 text-[13px] font-bold transition-colors ${mode === tab ? "text-ink" : "text-muted hover:text-ink"}`}
                  onClick={() => {
                    setMode(tab);
                    setError(null);
                  }}
                >
                  {mode === tab ? (
                    <motion.span layoutId="auth-tab" className="absolute inset-0 rounded-lg bg-surface shadow-[0_2px_8px_rgba(23,19,15,0.08)]" transition={{ type: "spring", stiffness: 420, damping: 34 }} />
                  ) : null}
                  <span className="relative z-10">{tab === "login" ? "Sign in" : "Create account"}</span>
                </button>
              ))}
            </div>

            <form className="mt-6 space-y-4" onSubmit={(event) => void onSubmit(event)} noValidate>
              {mode === "register" ? (
                <div>
                  <label className="field-label" htmlFor="auth-name">
                    Your name
                  </label>
                  <input id="auth-name" className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder="Asha Rao" autoComplete="name" required />
                </div>
              ) : null}
              <div>
                <label className="field-label" htmlFor="auth-email">
                  Email
                </label>
                <input id="auth-email" className="input" type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" autoComplete="email" required />
              </div>
              <div>
                <label className="field-label" htmlFor="auth-password">
                  Password
                </label>
                <input
                  id="auth-password"
                  className="input"
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder={mode === "register" ? "At least 8 characters" : "Your password"}
                  autoComplete={mode === "register" ? "new-password" : "current-password"}
                  required
                />
              </div>

              {error ? <ErrorNote>{error}</ErrorNote> : null}

              <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={busy !== null}>
                {busy === "form" ? <Spinner size={17} /> : null}
                {mode === "login" ? "Sign in" : "Create account & order"}
                {busy === "form" ? null : <Icon name="arrow-right" size={16} />}
              </button>
            </form>

            <p className="mt-4 text-center text-[12px] leading-relaxed text-muted">
              New accounts are customer accounts. Kitchen, rider and ops seats are provisioned by the operator.
            </p>
          </div>
        </motion.div>

        <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.45, delay: 0.08, ease: [0.22, 1, 0.36, 1] }}>
          <div className="eyebrow">No signup needed</div>
          <h2 className="mt-3 font-display text-[32px] font-semibold leading-[1.05] tracking-[-0.025em]">Walk in with a demo seat.</h2>
          <p className="mt-3 max-w-[44ch] text-[14px] leading-relaxed text-muted">
            These four accounts are seeded by <code className="rounded bg-paper-2 px-1.5 py-0.5 font-mono text-[11.5px]">npm run seed</code>. Pick one and you are in.
          </p>

          <div className="mt-6 space-y-2.5">
            {SEATS.map((seat, index) => {
              const account = DEMO_ACCOUNTS[seat.role];
              return (
                <motion.button
                  key={seat.role}
                  type="button"
                  className="demo-seat"
                  onClick={() => void enterDemo(seat.role)}
                  disabled={busy !== null}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: 0.12 + index * 0.05, duration: 0.35 }}
                >
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-ink text-paper">
                    <Icon name={seat.icon} size={19} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="font-display text-[20px] font-semibold leading-none tracking-[-0.015em]">{account.label}</span>
                      <span className="truncate font-mono text-[10px] text-muted">{account.email}</span>
                    </span>
                    <span className="mt-1 block text-[12.5px] text-muted">{seat.blurb}</span>
                  </span>
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-line text-ink">
                    {busy === seat.role ? <Spinner size={15} /> : <Icon name="arrow-right" size={15} />}
                  </span>
                </motion.button>
              );
            })}
          </div>

          <div className="mt-6 rounded-2xl border border-line bg-paper-2/60 p-4 text-[12px] leading-relaxed text-muted">
            <strong className="font-semibold text-ink">Tip:</strong> open the customer seat in one tab and the kitchen or rider seat in another. Place an order, pay, then watch it move.
          </div>
        </motion.div>
      </div>
    </div>
  );
}
