import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { Link, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AppShell } from "./components/AppShell";
import { BrandLink } from "./components/Brand";
import { Spinner } from "./components/ui";
import { roleHome } from "./lib/api";
import { Landing } from "./pages/Landing";
import { useAuth } from "./state/auth";
import type { Role } from "./lib/types";

// Route-level code splitting keeps the landing hero light: Three.js loads with
// it, while Leaflet (Ops), the dashboards and the tracking screen load on
// demand.
const Login = lazy(() => import("./pages/Login").then((m) => ({ default: m.Login })));
const CustomerOrder = lazy(() => import("./pages/CustomerOrder").then((m) => ({ default: m.CustomerOrder })));
const CustomerOrders = lazy(() => import("./pages/CustomerOrders").then((m) => ({ default: m.CustomerOrders })));
const TrackOrder = lazy(() => import("./pages/TrackOrder").then((m) => ({ default: m.TrackOrder })));
const RestaurantBoard = lazy(() => import("./pages/RestaurantBoard").then((m) => ({ default: m.RestaurantBoard })));
const RiderConsole = lazy(() => import("./pages/RiderConsole").then((m) => ({ default: m.RiderConsole })));
const OpsPage = lazy(() => import("./pages/OpsPage").then((m) => ({ default: m.OpsPage })));

function FullScreenLoader() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-paper text-muted">
      <div className="flex items-center gap-3 text-[13px] font-semibold">
        <Spinner size={18} />
        Setting the table…
      </div>
    </div>
  );
}

function Protected({ children }: { children: ReactNode }) {
  const { user, ready } = useAuth();
  if (!ready) return <FullScreenLoader />;
  if (!user) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

function RoleGate({ role, children }: { role: Role; children: ReactNode }) {
  const { user } = useAuth();
  if (!user) return null;
  if (user.role !== role) return <Navigate to={roleHome(user.role)} replace />;
  return <>{children}</>;
}

function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "auto" });
  }, [pathname]);
  return null;
}

function NotFound() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-paper px-6 text-center">
      <BrandLink />
      <div className="mt-8 font-mono text-[10px] uppercase tracking-[0.2em] text-muted">404 · off the map</div>
      <h1 className="mt-3 font-display text-[52px] font-semibold leading-none tracking-[-0.04em]">
        Wrong <em className="italic text-tomato">turn.</em>
      </h1>
      <p className="mt-4 max-w-[36ch] text-[14px] leading-relaxed text-muted">This page is not on the route. Head back to the kitchen and start again.</p>
      <Link to="/" className="btn btn-dark mt-6">
        Back home
      </Link>
    </div>
  );
}

export function App() {
  return (
    <>
      <ScrollToTop />
      <Suspense fallback={<FullScreenLoader />}>
        <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/login" element={<Login />} />
        <Route
          element={
            <Protected>
              <AppShell />
            </Protected>
          }
        >
          <Route
            path="/customer"
            element={
              <RoleGate role="customer">
                <CustomerOrder />
              </RoleGate>
            }
          />
          <Route
            path="/customer/orders"
            element={
              <RoleGate role="customer">
                <CustomerOrders />
              </RoleGate>
            }
          />
          <Route
            path="/customer/orders/:id"
            element={
              <RoleGate role="customer">
                <TrackOrder />
              </RoleGate>
            }
          />
          <Route
            path="/restaurant"
            element={
              <RoleGate role="restaurant">
                <RestaurantBoard />
              </RoleGate>
            }
          />
          <Route
            path="/rider"
            element={
              <RoleGate role="rider">
                <RiderConsole />
              </RoleGate>
            }
          />
          <Route
            path="/ops"
            element={
              <RoleGate role="admin">
                <OpsPage />
              </RoleGate>
            }
          />
        </Route>
        <Route path="*" element={<NotFound />} />
        </Routes>
      </Suspense>
    </>
  );
}
