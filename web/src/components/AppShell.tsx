import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { BrandLink, TomatoMark } from "./Brand";
import { Icon, type IconName } from "./Icons";
import { LiveDot } from "./ui";
import { useScrollLock } from "../lib/hooks";
import { useAuth } from "../state/auth";
import type { Role } from "../lib/types";

type NavItem = { to: string; label: string; icon: IconName; end?: boolean };

const NAV: Record<Role, NavItem[]> = {
  customer: [
    { to: "/customer", label: "Order dinner", icon: "bag", end: true },
    { to: "/customer/orders", label: "My orders", icon: "receipt" },
  ],
  restaurant: [{ to: "/restaurant", label: "Kitchen board", icon: "chef" }],
  rider: [{ to: "/rider", label: "Rider console", icon: "bike" }],
  admin: [{ to: "/ops", label: "City God-View", icon: "eye" }],
};

const ROLE_LABEL: Record<Role, string> = {
  customer: "Customer",
  restaurant: "Kitchen",
  rider: "Rider",
  admin: "Operations",
};

function SidebarContent({ onNavigate }: { onNavigate?: () => void }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  if (!user) return null;
  const items = NAV[user.role];

  return (
    <div className="flex h-full flex-col">
      <div className="px-6 pt-7 pb-5">
        <BrandLink light to="/" />
        <div className="mt-4 inline-flex items-center gap-2 rounded-full border border-paper/15 px-3 py-1 font-mono text-[10px] uppercase tracking-[0.2em] text-paper/70">
          <span className="h-1.5 w-1.5 rounded-full bg-tomato" aria-hidden="true" />
          {ROLE_LABEL[user.role]} seat
        </div>
      </div>

      <nav className="mt-2 flex-1 px-3" aria-label="Primary">
        <ul className="space-y-1">
          {items.map((item) => {
            const active = item.end
              ? location.pathname === item.to
              : location.pathname === item.to || location.pathname.startsWith(`${item.to}/`);
            return (
              <li key={item.to}>
                <NavLink
                  to={item.to}
                  end={item.end}
                  onClick={onNavigate}
                  className={`nav-item ${active ? "nav-item-active" : ""}`}
                  aria-current={active ? "page" : undefined}
                >
                  {active ? (
                    <motion.span layoutId="nav-active-pill" className="nav-item-bg" transition={{ type: "spring", stiffness: 420, damping: 34 }} />
                  ) : null}
                  <span className="relative z-10 flex items-center gap-3">
                    <Icon name={item.icon} size={19} />
                    <span>{item.label}</span>
                  </span>
                </NavLink>
              </li>
            );
          })}
        </ul>

        <div className="mt-8 px-3">
          <div className="font-mono text-[9.5px] uppercase tracking-[0.2em] text-paper/40">Shortcuts</div>
          <div className="mt-2.5 space-y-1">
            <Link to="/" onClick={onNavigate} className="side-link">
              <Icon name="home" size={16} />
              Home page
            </Link>
            <a href="/docs" target="_blank" rel="noreferrer" className="side-link">
              <Icon name="external" size={16} />
              API reference
            </a>
          </div>
        </div>
      </nav>

      <div className="px-5 pb-5">
        <div className="rounded-2xl border border-paper/10 bg-paper/[0.04] p-4">
          <LiveDot label="Dispatch live" tone="basil" />
          <p className="mt-2 text-[12px] leading-relaxed text-paper/55">
            Bengaluru · H3 res 8
            <br />
            Postgres truth, Redis speed.
          </p>
        </div>

        <div className="mt-4 flex items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-tomato font-display text-[18px] font-semibold text-paper" aria-hidden="true">
            {(user.name ?? user.email).slice(0, 1).toUpperCase()}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold text-paper">{user.name ?? user.email}</div>
            <div className="truncate text-[11px] text-paper/50">{user.email}</div>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn-dark"
            aria-label="Sign out"
            title="Sign out"
            onClick={() => {
              logout();
              navigate("/");
            }}
          >
            <Icon name="logout" size={17} />
          </button>
        </div>
      </div>
    </div>
  );
}

export function AppShell() {
  const [menuOpen, setMenuOpen] = useState(false);
  const location = useLocation();
  const flush = location.pathname.startsWith("/ops");
  useScrollLock(menuOpen);

  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>

      <aside className="sidebar-desktop" aria-label="Sidebar">
        <SidebarContent />
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="mobile-topbar">
          <BrandLink />
          <button type="button" className="icon-btn" aria-label="Open menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}>
            <Icon name="menu" size={20} />
          </button>
        </header>

        <AnimatePresence>
          {menuOpen ? (
            <motion.div className="mobile-drawer-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setMenuOpen(false)}>
              <motion.aside
                className="mobile-drawer"
                role="dialog"
                aria-modal="true"
                aria-label="Menu"
                initial={{ x: "-100%" }}
                animate={{ x: 0 }}
                exit={{ x: "-100%" }}
                transition={{ type: "spring", stiffness: 380, damping: 36 }}
                onClick={(event) => event.stopPropagation()}
              >
                <button type="button" className="icon-btn icon-btn-dark absolute right-4 top-5 z-20" aria-label="Close menu" onClick={() => setMenuOpen(false)}>
                  <Icon name="close" size={18} />
                </button>
                <SidebarContent onNavigate={() => setMenuOpen(false)} />
              </motion.aside>
            </motion.div>
          ) : null}
        </AnimatePresence>

        <main id="main-content" className={flush ? "min-w-0 flex-1" : "min-w-0 flex-1 px-5 pb-12 pt-6 md:px-8 md:pt-8 lg:px-10"}>
          {flush ? (
            <Outlet />
          ) : (
            <div className="mx-auto w-full max-w-[1240px]">
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={location.pathname}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                >
                  <Outlet />
                </motion.div>
              </AnimatePresence>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

export function MobileBrandMark() {
  return <TomatoMark size={28} />;
}
