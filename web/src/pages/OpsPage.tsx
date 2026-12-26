import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as L from "leaflet";
import "leaflet/dist/leaflet.css";
import { AnimatePresence, motion } from "motion/react";
import { Icon, type IconName } from "../components/Icons";
import { Timeline } from "../components/Timeline";
import { CountUp, LiveDot, PaymentPill, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { clock, inr, mmss, shortId, timeAgo } from "../lib/format";
import { useInterval, useNow } from "../lib/hooks";
import { useAuth } from "../state/auth";
import { useToast } from "../state/toast";
import type { AgentAnswer, Approval, DiagnoseResult, OpsState, TimelineEvent } from "../lib/types";

type Tab = "orders" | "copilot" | "approvals" | "simulate";
type OrderFilter = "all" | "active" | "risk";

type AgentMessage = { id: number; role: "user" | "agent"; text: string; answer?: AgentAnswer };
type WireEvent = { id: number; type: string; text: string; at: string };

const STREAM_TYPES = [
  "order.status",
  "order.ready",
  "offer.created",
  "offer.accepted",
  "offer.expired",
  "rider.assigned",
  "payment.paid",
  "order.at_risk",
  "incident.opened",
  "incident.resolved",
  "approval.created",
  "approval.executed",
  "approval.rejected",
  "sla.credit_issued",
  "zombie_rider_revoked",
  "delivery.proof_recorded",
  "rider_heartbeat_lost",
  "ai_policy_action",
];

const SUGGESTED_PROMPTS = [
  "Why is this order late?",
  "Which zone has the highest surge?",
  "Re-dispatch stalled riders",
  "Issue SLA credit for the latest delivered order",
];

function surgeColor(surge: number): string {
  if (surge >= 2.2) return "#EF4444";
  if (surge >= 1.6) return "#F97316";
  if (surge >= 1.25) return "#F59E0B";
  return "#22C55E";
}

function statusColor(status: string): string {
  switch (status) {
    case "PLACED":
      return "#E9A23B";
    case "ACCEPTED":
      return "#F97316";
    case "READY":
      return "#38BDF8";
    case "PICKED_UP":
      return "#E63B2E";
    case "DELIVERED":
      return "#22C55E";
    default:
      return "#64748B";
  }
}

function describeEvent(type: string, payload: Record<string, unknown> | null): string {
  const orderId = typeof payload?.order_id === "string" ? shortId(payload.order_id) : null;
  switch (type) {
    case "order.status":
      return `Order ${orderId ?? ""} → ${String(payload?.status ?? "updated")}`;
    case "order.ready":
      return `Order ${orderId ?? ""} ready for dispatch`;
    case "offer.created":
      return `Offer sent${orderId ? ` for ${orderId}` : ""}`;
    case "offer.accepted":
      return `Rider accepted${orderId ? ` ${orderId}` : " an offer"}`;
    case "offer.expired":
      return `Offer expired${orderId ? ` for ${orderId}` : ""}`;
    case "rider.assigned":
      return `Rider assigned${orderId ? ` to ${orderId}` : ""}`;
    case "payment.paid":
      return `Payment settled${orderId ? ` for ${orderId}` : ""}`;
    default:
      return `${type.replaceAll(".", " ").replaceAll("_", " ")}${orderId ? ` · ${orderId}` : ""}`;
  }
}

function Kpi({ label, value, suffix = "", tone = "paper" }: { label: string; value: number; suffix?: string; tone?: "paper" | "tomato" | "basil" | "saffron" }) {
  const color = tone === "tomato" ? "text-[#ff8a7e]" : tone === "basil" ? "text-[#7fd3a6]" : tone === "saffron" ? "text-[#f4c57a]" : "text-paper";
  return (
    <div className="ops-kpi">
      <div className="font-mono text-[9px] uppercase tracking-[0.16em] text-paper/40">{label}</div>
      <div className={`ops-kpi-value mt-1.5 ${color}`}>
        <CountUp value={value} decimals={suffix === "×" ? 2 : 0} suffix={suffix} />
      </div>
    </div>
  );
}

function TabButton({ active, onClick, icon, label, badge }: { active: boolean; onClick: () => void; icon: IconName; label: string; badge?: number }) {
  return (
    <button type="button" role="tab" aria-selected={active} className={`ops-tab ${active ? "ops-tab-active" : ""}`} onClick={onClick}>
      {active ? <motion.span layoutId="ops-tab-bg" className="ops-tab-bg" transition={{ type: "spring", stiffness: 420, damping: 34 }} /> : null}
      <span className="relative z-10 inline-flex items-center gap-1.5">
        <Icon name={icon} size={15} />
        {label}
        {badge !== undefined && badge > 0 ? <span className="rounded-full bg-tomato px-1.5 py-0.5 font-mono text-[9px] font-semibold text-white">{badge}</span> : null}
      </span>
    </button>
  );
}

export function OpsPage() {
  const { token } = useAuth();
  const { toast } = useToast();
  const now = useNow(1000);

  const [state, setState] = useState<OpsState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("orders");
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [orderFilter, setOrderFilter] = useState<OrderFilter>("all");
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [diagnose, setDiagnose] = useState<DiagnoseResult | null>(null);
  const [diagnoseBusy, setDiagnoseBusy] = useState(false);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [approvalBusy, setApprovalBusy] = useState<string | null>(null);
  const [agentMessages, setAgentMessages] = useState<AgentMessage[]>([]);
  const [agentInput, setAgentInput] = useState("");
  const [agentBusy, setAgentBusy] = useState(false);
  const [wire, setWire] = useState<WireEvent[]>([]);
  const [simRiders, setSimRiders] = useState(20);
  const [simOrders, setSimOrders] = useState(40);
  const [simDuration, setSimDuration] = useState(30);
  const [simBusy, setSimBusy] = useState<string | null>(null);
  const [chaosResult, setChaosResult] = useState<{ ok: boolean; text: string } | null>(null);

  const mapEl = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layersRef = useRef<{ hexes: L.LayerGroup; riders: L.LayerGroup; orders: L.LayerGroup; route: L.LayerGroup } | null>(null);
  const refreshTimer = useRef<number | null>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  const nextMessageId = useRef(1);
  const nextWireId = useRef(1);

  const loadState = useCallback(async () => {
    try {
      const res = await api<OpsState>("/api/ops/state");
      setState(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the city snapshot");
    }
  }, []);

  const loadApprovals = useCallback(async () => {
    try {
      const res = await api<{ approvals: Approval[] }>("/api/ops/approvals");
      setApprovals(res.approvals);
    } catch {
      // Keep the last known list; the next poll retries.
    }
  }, []);

  useEffect(() => {
    void loadState();
    void loadApprovals();
  }, [loadState, loadApprovals]);
  useInterval(() => void loadState(), 3000);
  useInterval(() => void loadApprovals(), 6000);

  // Live wire: every outbox event lands on /api/ops/stream.
  useEffect(() => {
    if (!token) return;
    const es = new EventSource(`/api/ops/stream?token=${encodeURIComponent(token)}`);
    const onEvent = (type: string) => (event: Event) => {
      let payload: Record<string, unknown> | null = null;
      try {
        const envelope = JSON.parse((event as MessageEvent).data as string) as { data?: Record<string, unknown> };
        payload = envelope?.data ?? null;
      } catch {
        payload = null;
      }
      const item: WireEvent = {
        id: nextWireId.current++,
        type,
        text: describeEvent(type, payload),
        at: new Date().toISOString(),
      };
      setWire((current) => [item, ...current].slice(0, 10));
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
      refreshTimer.current = window.setTimeout(() => {
        void loadState();
        void loadApprovals();
      }, 500);
    };
    const listeners = STREAM_TYPES.map((type) => {
      const handler = onEvent(type);
      es.addEventListener(type, handler);
      return { type, handler };
    });
    return () => {
      for (const { type, handler } of listeners) es.removeEventListener(type, handler);
      es.close();
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    };
  }, [token, loadState, loadApprovals]);

  // Leaflet map lifecycle. The map div only exists once the first snapshot
  // has loaded, so this effect must rerun when `hasState` flips to true.
  const hasState = state !== null;
  useEffect(() => {
    if (!hasState || !mapEl.current || mapRef.current) return;
    const map = L.map(mapEl.current, { zoomControl: true, attributionControl: true, preferCanvas: true }).setView([12.9716, 77.5946], 13);
    // Esri's Dark Gray Canvas is a keyless dark basemap; CARTO's dark tiles now
    // answer with an API-key watermark on public embeds.
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 16,
      attribution: "Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ",
    }).addTo(map);
    mapRef.current = map;
    layersRef.current = {
      hexes: L.layerGroup().addTo(map),
      riders: L.layerGroup().addTo(map),
      orders: L.layerGroup().addTo(map),
      route: L.layerGroup().addTo(map),
    };
    // The container may have been laid out after the map was created.
    window.setTimeout(() => map.invalidateSize(), 60);
    return () => {
      map.remove();
      mapRef.current = null;
      layersRef.current = null;
    };
  }, [hasState]);

  // Paint layers whenever the snapshot or selection changes.
  useEffect(() => {
    if (!state || !layersRef.current) return;
    const { hexes, riders, orders, route } = layersRef.current;

    hexes.clearLayers();
    for (const hex of state.hexes) {
      const color = surgeColor(hex.surge);
      L.polygon(
        hex.boundary.map((point) => [point.lat, point.lng] as [number, number]),
        {
          color,
          weight: 1.2,
          opacity: 0.85,
          fillColor: color,
          fillOpacity: 0.14 + Math.min(0.3, Math.max(0, hex.surge - 1) * 0.24),
        },
      )
        .bindTooltip(`${hex.cell} · surge ${hex.surge.toFixed(2)}× · demand ${hex.demand} · supply ${hex.supply}`, { sticky: true })
        .addTo(hexes);
    }

    riders.clearLayers();
    for (const rider of state.riders) {
      if (rider.lat === null || rider.lng === null) continue;
      L.circleMarker([rider.lat, rider.lng], {
        radius: 5,
        color: "#F6F1E7",
        weight: 1.5,
        fillColor: rider.online ? "#38BDF8" : "#64748B",
        fillOpacity: 0.95,
      })
        .bindTooltip(`${rider.name} · ${rider.online ? "online" : "offline"} · ${rider.active} active`, { direction: "top" })
        .addTo(riders);
    }

    orders.clearLayers();
    for (const order of state.orders) {
      if (order.status === "DELIVERED" || order.status === "CANCELLED") continue;
      const lat = order.delivery_lat ?? order.restaurant_lat;
      const lng = order.delivery_lng ?? order.restaurant_lng;
      const selected = order.id === selectedOrderId;
      L.circleMarker([lat, lng], {
        radius: selected ? 8 : 5,
        color: selected ? "#F6F1E7" : statusColor(order.status),
        weight: selected ? 2.5 : 1.5,
        fillColor: statusColor(order.status),
        fillOpacity: 0.92,
      })
        .bindTooltip(`${shortId(order.id)} · ${order.status} · ${inr(order.total_cents / 100)}`, { direction: "top" })
        .on("click", () => setSelectedOrderId(order.id))
        .addTo(orders);
    }

    route.clearLayers();
    const selectedOrder = state.orders.find((order) => order.id === selectedOrderId);
    if (selectedOrder) {
      const restaurant: [number, number] = [selectedOrder.restaurant_lat, selectedOrder.restaurant_lng];
      L.circleMarker(restaurant, { radius: 6, color: "#F6F1E7", weight: 2, fillColor: "#17130F", fillOpacity: 1 })
        .bindTooltip("Kitchen", { direction: "top" })
        .addTo(route);
      if (selectedOrder.delivery_lat !== null && selectedOrder.delivery_lng !== null) {
        const delivery: [number, number] = [selectedOrder.delivery_lat, selectedOrder.delivery_lng];
        L.polyline([restaurant, delivery], { color: "#E63B2E", weight: 2.5, dashArray: "6 8", opacity: 0.9 }).addTo(route);
        L.circleMarker(delivery, { radius: 6, color: "#F6F1E7", weight: 2, fillColor: "#E63B2E", fillOpacity: 1 })
          .bindTooltip("Drop-off", { direction: "top" })
          .addTo(route);
      }
    }
  }, [state, selectedOrderId]);

  const selectedOrder = useMemo(() => state?.orders.find((order) => order.id === selectedOrderId) ?? null, [state, selectedOrderId]);

  // Timeline for the selected order (refetch when its status changes).
  useEffect(() => {
    if (!selectedOrderId) {
      setTimeline([]);
      setDiagnose(null);
      return;
    }
    let cancelled = false;
    setDiagnose(null);
    (async () => {
      try {
        const res = await api<{ events: TimelineEvent[] }>(`/api/orders/${selectedOrderId}/timeline?limit=40`);
        if (!cancelled) setTimeline(res.events);
      } catch {
        if (!cancelled) setTimeline([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedOrderId, selectedOrder?.status]);

  useEffect(() => {
    const el = chatRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [agentMessages, agentBusy]);

  const filteredOrders = useMemo(() => {
    const list = state?.orders ?? [];
    if (orderFilter === "active") return list.filter((order) => order.status !== "DELIVERED" && order.status !== "CANCELLED");
    if (orderFilter === "risk") return list.filter((order) => order.at_risk);
    return list;
  }, [state, orderFilter]);

  const kpis = useMemo(() => {
    const orders = state?.orders ?? [];
    const riders = state?.riders ?? [];
    const hexes = state?.hexes ?? [];
    return {
      activeOrders: orders.filter((order) => order.status !== "DELIVERED" && order.status !== "CANCELLED").length,
      ridersOnline: riders.filter((rider) => rider.online).length,
      ridersTotal: riders.length,
      maxSurge: hexes.reduce((max, hex) => Math.max(max, hex.surge), 1),
      pendingOffers: state?.invariants.pending_offers ?? 0,
      openIncidents: state?.invariants.open_incidents ?? 0,
      pendingApprovals: state?.invariants.pending_approvals ?? 0,
      ok: state?.invariants.ok ?? true,
    };
  }, [state]);

  async function runDiagnose() {
    if (!selectedOrderId || diagnoseBusy) return;
    setDiagnoseBusy(true);
    try {
      const res = await api<DiagnoseResult>("/api/ops/diagnose", { method: "POST", body: { order_id: selectedOrderId } });
      setDiagnose(res);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Diagnosis failed", "error");
    } finally {
      setDiagnoseBusy(false);
    }
  }

  async function askAgent(question: string) {
    const trimmed = question.trim();
    if (trimmed === "" || agentBusy) return;
    setAgentInput("");
    setAgentMessages((current) => [...current, { id: nextMessageId.current++, role: "user", text: trimmed }]);
    setAgentBusy(true);
    try {
      const body: Record<string, unknown> = { question: trimmed };
      if (selectedOrderId) body.order_id = selectedOrderId;
      const answer = await api<AgentAnswer>("/api/ops/agent", { method: "POST", body });
      setAgentMessages((current) => [...current, { id: nextMessageId.current++, role: "agent", text: answer.answer, answer }]);
      if (answer.hitl_tickets.length > 0 || answer.policy_actions.some((action) => action.executed)) {
        void loadApprovals();
        void loadState();
      }
    } catch (err) {
      setAgentMessages((current) => [
        ...current,
        { id: nextMessageId.current++, role: "agent", text: err instanceof Error ? `I could not finish that: ${err.message}` : "I could not finish that." },
      ]);
    } finally {
      setAgentBusy(false);
    }
  }

  async function decideApproval(approval: Approval, decision: "confirm" | "reject") {
    if (approvalBusy) return;
    setApprovalBusy(approval.approval_id);
    try {
      await api(`/api/ops/approvals/${approval.approval_id}/${decision}`, {
        method: "POST",
        body: { reason: decision === "confirm" ? "Confirmed in God-View" : "Rejected in God-View" },
      });
      toast(decision === "confirm" ? "Approval confirmed. Force-cancel executed once." : "Approval rejected. The order is untouched.", "ok");
      await loadApprovals();
      await loadState();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not decide the approval", "error");
      await loadApprovals();
    } finally {
      setApprovalBusy(null);
    }
  }

  async function proposeApproval() {
    if (!selectedOrderId || approvalBusy) return;
    setApprovalBusy("propose");
    try {
      await api("/api/ops/approvals", {
        method: "POST",
        body: { order_id: selectedOrderId, reason: "Force-cancel proposed from God-View" },
      });
      toast("Approval ticket created. A second confirmation is required.", "ok");
      await loadApprovals();
      await loadState();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not create the approval", "error");
    } finally {
      setApprovalBusy(null);
    }
  }

  async function simAction(action: "start" | "stop") {
    if (simBusy) return;
    setSimBusy(action);
    try {
      if (action === "start") {
        await api("/api/sim/start", { method: "POST", body: { riders: simRiders, orders: simOrders, duration_sec: simDuration } });
        toast("City simulator started.", "ok");
      } else {
        await api("/api/sim/stop", { method: "POST" });
        toast("City simulator stopped.", "info");
      }
      await loadState();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Simulator action failed", "error");
    } finally {
      setSimBusy(null);
    }
  }

  async function chaos(kind: "race" | "kill" | "rain" | "spoof") {
    if (simBusy) return;
    setSimBusy(kind);
    setChaosResult(null);
    try {
      let res: Record<string, unknown>;
      if (kind === "race") res = await api("/api/sim/chaos/race-accept", { method: "POST", body: {} });
      else if (kind === "kill") res = await api("/api/sim/chaos/kill-rider-gps", { method: "POST", body: {} });
      else if (kind === "rain") res = await api("/api/sim/chaos/rain-surge", { method: "POST", body: { orders: 12 } });
      else res = await api("/api/sim/chaos/spoof-far-delivery", { method: "POST", body: {} });
      setChaosResult({ ok: true, text: JSON.stringify(res, null, 2) });
      toast("Chaos drill finished. Check the result.", "ok");
      await loadState();
    } catch (err) {
      setChaosResult({ ok: false, text: err instanceof Error ? err.message : "Chaos drill failed" });
      toast(err instanceof Error ? err.message : "Chaos drill failed", "error");
    } finally {
      setSimBusy(null);
    }
  }

  const sim = state?.sim;
  const lastWire = wire[0] ?? null;

  return (
    <div className="ops-root">
      <div className="mx-auto w-full max-w-[1500px]">
        <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="font-display text-[30px] font-semibold leading-none tracking-[-0.025em] text-paper sm:text-[36px]">
              City <span className="italic text-tomato">God-View.</span>
            </h1>
            <LiveDot label={state ? `Live · ${clock(state.generated_at)}` : "Connecting"} tone="basil" />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.12em] ${kpis.ok ? "border-basil/40 bg-basil/10 text-[#8fe0b4]" : "border-tomato/50 bg-tomato/15 text-[#ff9c92]"}`}>
              <Icon name={kpis.ok ? "shield" : "alert"} size={13} />
              {kpis.ok ? "Invariants I1–I5 · 0 violations" : "Invariant violation"}
            </span>
            <span className="inline-flex items-center gap-2 rounded-full border border-night-line bg-night-2 px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.12em] text-paper/60">
              <span className={`h-1.5 w-1.5 rounded-full ${sim?.running ? "bg-[#7fd3a6]" : "bg-paper/30"}`} aria-hidden="true" />
              Sim {sim?.running ? `running · ${sim.orders_assigned}/${sim.orders_target} assigned` : "idle"}
            </span>
            <a href="/ops" target="_blank" rel="noreferrer" className="ops-btn !min-h-[34px] !px-3 !text-[11px]">
              Classic view
              <Icon name="external" size={13} />
            </a>
          </div>
        </header>

        {error && !state ? (
          <div className="ops-card flex flex-col items-center gap-3 p-10 text-center">
            <Icon name="alert" size={26} className="text-[#ff8a7e]" />
            <div className="font-display text-[24px] font-semibold">The city snapshot is not answering.</div>
            <p className="max-w-[46ch] text-[13px] text-paper/55">{error}</p>
            <button type="button" className="ops-btn ops-btn-primary" onClick={() => void loadState()}>
              Try again
            </button>
          </div>
        ) : !state ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="h-[74px] animate-pulse rounded-[14px] border border-night-line bg-night-2" />
              ))}
            </div>
            <div className="h-[520px] animate-pulse rounded-[18px] border border-night-line bg-night-2" />
          </div>
        ) : (
          <>
            <div className="mb-3 grid grid-cols-2 gap-2.5 md:grid-cols-3 xl:grid-cols-6">
              <Kpi label="Active orders" value={kpis.activeOrders} />
              <Kpi label="Riders online" value={kpis.ridersOnline} suffix={`/${kpis.ridersTotal}`} tone="basil" />
              <Kpi label="Max H3 surge" value={kpis.maxSurge} suffix="×" tone="saffron" />
              <Kpi label="Pending offers" value={kpis.pendingOffers} />
              <Kpi label="Open incidents" value={kpis.openIncidents} tone={kpis.openIncidents > 0 ? "tomato" : "paper"} />
              <Kpi label="Pending approvals" value={kpis.pendingApprovals} tone={kpis.pendingApprovals > 0 ? "saffron" : "paper"} />
            </div>

            <div className="ops-wire mb-3" aria-live="polite">
              <span className="shrink-0 font-semibold uppercase tracking-[0.14em] text-[#ff8a7e]">Live wire</span>
              <AnimatePresence mode="popLayout" initial={false}>
                <motion.span key={lastWire?.id ?? "idle"} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.2 }} className="truncate">
                  {lastWire ? `${clock(lastWire.at)} · ${lastWire.text}` : "Waiting for the next outbox event…"}
                </motion.span>
              </AnimatePresence>
              <span className="ml-auto hidden shrink-0 text-paper/35 sm:inline">{wire.length} events this session</span>
            </div>

            <div className="ops-grid">
              <div className="ops-map">
                <div ref={mapEl} className="h-full w-full" aria-label="Bengaluru live map" />
                <div className="ops-legend">
                  <span><i style={{ background: "#22C55E" }} />1.0×</span>
                  <span><i style={{ background: "#F59E0B" }} />1.25×</span>
                  <span><i style={{ background: "#F97316" }} />1.6×</span>
                  <span><i style={{ background: "#EF4444" }} />2.2×+</span>
                  <span><i style={{ background: "#38BDF8", borderRadius: "999px" }} />rider online</span>
                  <span><i style={{ background: "#E63B2E", borderRadius: "999px" }} />order</span>
                </div>
                {selectedOrder ? (
                  <div className="absolute right-3 top-3 z-[500] flex items-center gap-2 rounded-xl border border-night-line bg-night/90 px-3 py-2 font-mono text-[10px] uppercase tracking-[0.1em] text-paper/75 backdrop-blur">
                    <Icon name="route" size={13} className="text-tomato" />
                    {shortId(selectedOrder.id)} · {selectedOrder.status}
                    <button type="button" className="ml-1 text-paper/45 hover:text-paper" aria-label="Clear selected order" onClick={() => setSelectedOrderId(null)}>
                      <Icon name="close" size={13} />
                    </button>
                  </div>
                ) : null}
              </div>

              <aside className="ops-card flex min-h-[520px] flex-col p-3">
                <div className="flex flex-wrap items-center gap-1 border-b border-night-line px-1 pb-2" role="tablist" aria-label="God-View panels">
                  <TabButton active={tab === "orders"} onClick={() => setTab("orders")} icon="receipt" label="Orders" />
                  <TabButton active={tab === "copilot"} onClick={() => setTab("copilot")} icon="sparkles" label="Copilot" />
                  <TabButton active={tab === "approvals"} onClick={() => setTab("approvals")} icon="shield" label="Approvals" badge={kpis.pendingApprovals} />
                  <TabButton active={tab === "simulate"} onClick={() => setTab("simulate")} icon="bolt" label="Simulate" />
                </div>

                <div className="mt-3 min-h-0 flex-1">
                  {tab === "orders" ? (
                    <div className="flex h-full flex-col">
                      {selectedOrder ? (
                        <div className="mb-3 rounded-2xl border border-night-line bg-night p-3.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-paper/70">{shortId(selectedOrder.id)}</span>
                              <StatusPill status={selectedOrder.status} size="sm" />
                              {selectedOrder.at_risk ? <span className="pill pill-tomato pill-sm">At risk</span> : null}
                            </div>
                            <span className="font-mono text-[11px] text-paper/55">{inr(selectedOrder.total_cents / 100)}</span>
                          </div>
                          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-paper/50">
                            <span>Placed {timeAgo(selectedOrder.created_at, now)}</span>
                            <span>Rider {selectedOrder.rider_id ? shortId(selectedOrder.rider_id) : "unassigned"}</span>
                            <PaymentPill status={selectedOrder.payment_status} size="sm" />
                          </div>

                          <div className="mt-3 flex flex-wrap gap-2">
                            <button type="button" className="ops-btn !min-h-[34px] !px-3 !text-[11.5px]" onClick={() => void runDiagnose()} disabled={diagnoseBusy}>
                              {diagnoseBusy ? <Spinner size={13} /> : <Icon name="activity" size={14} />}
                              Diagnose
                            </button>
                            <button
                              type="button"
                              className="ops-btn !min-h-[34px] !px-3 !text-[11.5px]"
                              onClick={() => {
                                setTab("copilot");
                                setAgentInput("Why is this order late?");
                              }}
                            >
                              <Icon name="sparkles" size={14} />
                              Ask Copilot
                            </button>
                            <button type="button" className="ops-btn ops-btn-warn !min-h-[34px] !px-3 !text-[11.5px]" onClick={() => setTab("approvals")}>
                              <Icon name="shield" size={14} />
                              Approvals
                            </button>
                          </div>

                          {diagnose ? (
                            <div className="mt-3 rounded-xl border border-night-line bg-night-2 p-3">
                              <div className="text-[12px] leading-relaxed text-paper/80">{diagnose.summary}</div>
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                {diagnose.findings.map((finding) => (
                                  <span key={finding.leg} className={`ops-chip ${finding.status === "ok" ? "!text-[#8fe0b4]" : finding.status === "degraded" ? "!text-[#f4c57a]" : "!text-[#ff9c92]"}`}>
                                    {finding.leg.replaceAll("_", " ")} · {finding.elapsed_ms.toFixed(1)} ms
                                  </span>
                                ))}
                              </div>
                              <div className="mt-2 font-mono text-[9.5px] uppercase tracking-[0.1em] text-paper/35">
                                {diagnose.execution_metrics.parallel_tasks} parallel legs · {diagnose.execution_metrics.wall_ms.toFixed(1)} ms wall · {diagnose.execution_metrics.speedup_ratio.toFixed(1)}× faster than serial
                              </div>
                            </div>
                          ) : null}

                          <div className="mt-3 max-h-[190px] overflow-y-auto pr-1 ops-scroll">
                            <Timeline events={timeline} limit={8} dark />
                          </div>
                        </div>
                      ) : (
                        <div className="mb-3 rounded-2xl border border-dashed border-night-line px-4 py-5 text-center text-[12.5px] text-paper/45">
                          Select an order on the map or in the list to see its timeline, diagnosis and Copilot shortcuts.
                        </div>
                      )}

                      <div className="mb-2 flex items-center justify-between gap-2 px-1">
                        <div className="flex gap-1">
                          {(["all", "active", "risk"] as const).map((filter) => (
                            <button
                              key={filter}
                              type="button"
                              className={`rounded-full px-2.5 py-1 font-mono text-[9.5px] uppercase tracking-[0.1em] transition-colors ${orderFilter === filter ? "bg-paper/12 text-paper" : "text-paper/40 hover:text-paper/75"}`}
                              onClick={() => setOrderFilter(filter)}
                            >
                              {filter === "all" ? "All" : filter === "active" ? "Active" : "At risk"}
                            </button>
                          ))}
                        </div>
                        <span className="font-mono text-[9.5px] uppercase tracking-[0.1em] text-paper/35">{filteredOrders.length} orders</span>
                      </div>

                      <div className="ops-scroll min-h-0 flex-1 space-y-1.5 pr-1">
                        {filteredOrders.length === 0 ? (
                          <div className="rounded-xl border border-dashed border-night-line px-4 py-6 text-center text-[12px] text-paper/40">No orders match this filter.</div>
                        ) : (
                          filteredOrders.map((order) => {
                            const selected = order.id === selectedOrderId;
                            return (
                              <button
                                key={order.id}
                                type="button"
                                onClick={() => setSelectedOrderId(order.id)}
                                className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors ${selected ? "border-tomato/50 bg-tomato/10" : "border-transparent bg-paper/[0.03] hover:border-night-line hover:bg-paper/[0.06]"}`}
                              >
                                <span className="flex min-w-0 items-center gap-2.5">
                                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: statusColor(order.status) }} aria-hidden="true" />
                                  <span className="font-mono text-[10.5px] font-semibold text-paper/80">{shortId(order.id)}</span>
                                  <span className="truncate text-[11.5px] text-paper/50">{order.status.replaceAll("_", " ").toLowerCase()}</span>
                                  {order.at_risk ? <span className="rounded-full bg-tomato/20 px-1.5 py-0.5 font-mono text-[8.5px] uppercase tracking-[0.08em] text-[#ff9c92]">risk</span> : null}
                                </span>
                                <span className="flex shrink-0 items-center gap-2.5 font-mono text-[10px] text-paper/45">
                                  {inr(order.total_cents / 100)}
                                  <span className="hidden sm:inline">{timeAgo(order.created_at, now)}</span>
                                </span>
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  ) : null}

                  {tab === "copilot" ? (
                    <div className="flex h-full min-h-[460px] flex-col">
                      <div ref={chatRef} className="ops-scroll min-h-0 flex-1 space-y-3 pr-1">
                        {agentMessages.length === 0 ? (
                          <div className="rounded-2xl border border-dashed border-night-line p-4">
                            <div className="flex items-center gap-2 text-[13px] font-semibold text-paper">
                              <Icon name="sparkles" size={16} className="text-tomato" />
                              Grounded Ops &amp; Triage Agent
                            </div>
                            <p className="mt-2 text-[12.5px] leading-relaxed text-paper/55">
                              I read live tools — order health, timeline, rider telemetry, H3 surge, offer cascade — and I can run guardrailed actions. Every tool call is written to the order timeline. I never invent a number.
                            </p>
                            <div className="mt-3 flex flex-wrap gap-1.5">
                              {SUGGESTED_PROMPTS.map((prompt) => (
                                <button key={prompt} type="button" className="ops-chip !py-1.5 hover:!text-paper" onClick={() => void askAgent(prompt)}>
                                  {prompt}
                                </button>
                              ))}
                            </div>
                            {selectedOrderId ? <div className="mt-3 font-mono text-[9.5px] uppercase tracking-[0.1em] text-paper/35">Context: order {shortId(selectedOrderId)}</div> : null}
                          </div>
                        ) : (
                          agentMessages.map((message) => (
                            <div key={message.id} className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}>
                              <div className={`max-w-[92%] ops-chat-bubble ${message.role === "user" ? "ops-chat-user" : "ops-chat-agent"}`}>
                                <p>{message.text}</p>
                                {message.answer ? (
                                  <>
                                    {message.answer.tool_calls.length > 0 ? (
                                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                                        {message.answer.tool_calls.map((call, index) => (
                                          <span key={`${call.tool}-${index}`} className={`ops-chip ${call.ok ? "!text-[#8fe0b4]" : "!text-[#ff9c92]"}`} title={call.summary}>
                                            <Icon name={call.ok ? "check" : "alert"} size={10} />
                                            {call.tool}
                                          </span>
                                        ))}
                                      </div>
                                    ) : null}
                                    {message.answer.policy_actions.length > 0 ? (
                                      <div className="mt-2 space-y-1">
                                        {message.answer.policy_actions.map((action, index) => (
                                          <div key={index} className={`rounded-lg border px-2.5 py-1.5 text-[11px] ${action.executed ? "border-basil/35 bg-basil/10 text-[#9fe5bd]" : "border-saffron/30 bg-saffron/10 text-[#f4c57a]"}`}>
                                            <strong className="font-semibold">{action.action}</strong> · {action.executed ? "executed" : "guardrail refused"} — {action.detail}
                                          </div>
                                        ))}
                                      </div>
                                    ) : null}
                                    {message.answer.hitl_tickets.length > 0 ? (
                                      <div className="mt-2 font-mono text-[9.5px] uppercase tracking-[0.08em] text-paper/45">
                                        HITL ticket{message.answer.hitl_tickets.length > 1 ? "s" : ""}: {message.answer.hitl_tickets.map((ticket) => ticket.approval_id).join(", ")}
                                      </div>
                                    ) : null}
                                    <div className="mt-2 font-mono text-[9px] uppercase tracking-[0.1em] text-paper/30">
                                      {message.answer.citations.length} citations · grounded
                                    </div>
                                  </>
                                ) : null}
                              </div>
                            </div>
                          ))
                        )}
                        {agentBusy ? (
                          <div className="flex justify-start">
                            <div className="ops-chat-bubble ops-chat-agent inline-flex items-center gap-2 text-paper/60">
                              <Spinner size={14} />
                              Running grounded tools…
                            </div>
                          </div>
                        ) : null}
                      </div>

                      {agentMessages.length > 0 ? (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {SUGGESTED_PROMPTS.slice(0, 3).map((prompt) => (
                            <button key={prompt} type="button" className="ops-chip !py-1.5 hover:!text-paper" onClick={() => void askAgent(prompt)} disabled={agentBusy}>
                              {prompt}
                            </button>
                          ))}
                        </div>
                      ) : null}

                      <form
                        className="mt-3 flex items-center gap-2"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void askAgent(agentInput);
                        }}
                      >
                        <label htmlFor="ops-agent-input" className="sr-only">
                          Ask the ops agent
                        </label>
                        <input id="ops-agent-input" className="ops-input" value={agentInput} onChange={(event) => setAgentInput(event.target.value)} placeholder={selectedOrderId ? `Ask about ${shortId(selectedOrderId)} or the city…` : "Ask about an order, a zone, or a rider…"} maxLength={2000} />
                        <button type="submit" className="ops-btn ops-btn-primary !px-3.5" disabled={agentBusy || agentInput.trim() === ""} aria-label="Send to ops agent">
                          <Icon name="send" size={15} />
                        </button>
                      </form>
                    </div>
                  ) : null}

                  {tab === "approvals" ? (
                    <div className="flex h-full flex-col">
                      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-night-line bg-night p-3">
                        <div className="text-[12px] leading-relaxed text-paper/55">
                          Risky actions need a second human. {selectedOrderId ? <>Selected: <strong className="font-semibold text-paper">{shortId(selectedOrderId)}</strong>.</> : "Select an order first."}
                        </div>
                        <button type="button" className="ops-btn ops-btn-warn !min-h-[34px] !px-3 !text-[11.5px]" onClick={() => void proposeApproval()} disabled={!selectedOrderId || approvalBusy !== null}>
                          {approvalBusy === "propose" ? <Spinner size={13} /> : <Icon name="shield" size={14} />}
                          Propose force-cancel
                        </button>
                      </div>

                      <div className="ops-scroll min-h-0 flex-1 space-y-2 pr-1">
                        {approvals.length === 0 ? (
                          <div className="rounded-2xl border border-dashed border-night-line px-4 py-8 text-center text-[12.5px] text-paper/40">
                            No approval tickets yet. Propose a force-cancel for a READY or PICKED_UP order, or ask the Copilot to propose one.
                          </div>
                        ) : (
                          approvals.map((approval) => {
                            const pending = approval.status === "pending";
                            const remaining = new Date(approval.expires_at).getTime() - now;
                            const working = approvalBusy === approval.approval_id;
                            return (
                              <div key={approval.approval_id} className="rounded-2xl border border-night-line bg-night p-3.5">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex items-center gap-2">
                                    <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-paper/75">{approval.action.replaceAll("_", " ")}</span>
                                    <span className={`pill pill-sm ${pending ? "pill-saffron" : approval.status === "confirmed" || approval.status === "executed" ? "pill-basil" : "pill-muted"}`}>{approval.status}</span>
                                  </div>
                                  <span className="font-mono text-[10px] text-paper/45">{shortId(approval.order_id)}</span>
                                </div>
                                {approval.reason ? <p className="mt-2 text-[12px] leading-relaxed text-paper/60">{approval.reason}</p> : null}
                                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-mono text-[9.5px] uppercase tracking-[0.1em] text-paper/35">
                                    {pending ? (remaining > 0 ? `expires in ${mmss(remaining)}` : "expired") : `created ${timeAgo(approval.created_at, now)}`}
                                  </span>
                                  {pending ? (
                                    <div className="flex gap-2">
                                      <button type="button" className="ops-btn !min-h-[32px] !px-3 !text-[11px]" onClick={() => void decideApproval(approval, "reject")} disabled={approvalBusy !== null}>
                                        Reject
                                      </button>
                                      <button type="button" className="ops-btn ops-btn-primary !min-h-[32px] !px-3 !text-[11px]" onClick={() => void decideApproval(approval, "confirm")} disabled={approvalBusy !== null || remaining <= 0}>
                                        {working ? <Spinner size={12} /> : <Icon name="check" size={13} />}
                                        Confirm
                                      </button>
                                    </div>
                                  ) : null}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  ) : null}

                  {tab === "simulate" ? (
                    <div className="ops-scroll h-full space-y-3 pr-1">
                      <div className="rounded-2xl border border-night-line bg-night p-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <div className="text-[13px] font-semibold text-paper">Bengaluru city simulator</div>
                            <p className="mt-0.5 text-[11.5px] leading-relaxed text-paper/50">Spawns riders and orders across the city and drives the real dispatch pipeline.</p>
                          </div>
                          <span className={`pill pill-sm ${sim?.running ? "pill-basil" : "pill-muted"}`}>{sim?.running ? "Running" : "Idle"}</span>
                        </div>

                        <div className="mt-3 grid grid-cols-3 gap-2">
                          <div>
                            <label className="mb-1 block font-mono text-[9px] uppercase tracking-[0.12em] text-paper/40" htmlFor="sim-riders">
                              Riders
                            </label>
                            <input id="sim-riders" className="ops-input" type="number" min={1} max={150} value={simRiders} onChange={(event) => setSimRiders(Math.max(1, Math.min(150, Number(event.target.value) || 1)))} />
                          </div>
                          <div>
                            <label className="mb-1 block font-mono text-[9px] uppercase tracking-[0.12em] text-paper/40" htmlFor="sim-orders">
                              Orders
                            </label>
                            <input id="sim-orders" className="ops-input" type="number" min={1} max={500} value={simOrders} onChange={(event) => setSimOrders(Math.max(1, Math.min(500, Number(event.target.value) || 1)))} />
                          </div>
                          <div>
                            <label className="mb-1 block font-mono text-[9px] uppercase tracking-[0.12em] text-paper/40" htmlFor="sim-duration">
                              Seconds
                            </label>
                            <input id="sim-duration" className="ops-input" type="number" min={5} max={600} value={simDuration} onChange={(event) => setSimDuration(Math.max(5, Math.min(600, Number(event.target.value) || 5)))} />
                          </div>
                        </div>

                        <div className="mt-3 flex flex-wrap gap-2">
                          {sim?.running ? (
                            <button type="button" className="ops-btn" onClick={() => void simAction("stop")} disabled={simBusy !== null}>
                              {simBusy === "stop" ? <Spinner size={13} /> : <Icon name="stop" size={14} />}
                              Stop simulator
                            </button>
                          ) : (
                            <button type="button" className="ops-btn ops-btn-primary" onClick={() => void simAction("start")} disabled={simBusy !== null}>
                              {simBusy === "start" ? <Spinner size={13} /> : <Icon name="play" size={14} />}
                              Start simulator
                            </button>
                          )}
                        </div>

                        {sim ? (
                          <div className="mt-3 grid grid-cols-3 gap-2">
                            {[
                              { label: "Created", value: `${sim.orders_created}/${sim.orders_target}` },
                              { label: "Ready", value: String(sim.orders_ready) },
                              { label: "Assigned", value: String(sim.orders_assigned) },
                              { label: "Delivered", value: String(sim.orders_delivered) },
                              { label: "Riders", value: String(sim.riders) },
                              { label: "Duration", value: sim.duration_sec ? `${sim.duration_sec}s` : "—" },
                            ].map((item) => (
                              <div key={item.label} className="rounded-lg border border-night-line bg-night-2 px-2.5 py-2">
                                <div className="font-mono text-[8.5px] uppercase tracking-[0.12em] text-paper/35">{item.label}</div>
                                <div className="mt-0.5 font-mono text-[12px] font-semibold text-paper/85">{item.value}</div>
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>

                      <div className="rounded-2xl border border-night-line bg-night p-3.5">
                        <div className="text-[13px] font-semibold text-paper">Chaos drills</div>
                        <p className="mt-0.5 text-[11.5px] leading-relaxed text-paper/50">Each button attacks the real pipeline. The invariants badge and the live wire show what happened.</p>
                        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                          {(
                            [
                              { id: "race", icon: "bolt", title: "50-Rider Race", copy: "50 riders accept one offer at once" },
                              { id: "kill", icon: "wifi-off", title: "Kill Rider GPS", copy: "Silence a rider mid-order" },
                              { id: "rain", icon: "rain", title: "Rain Surge", copy: "Flood one H3 cell with 12 orders" },
                              { id: "spoof", icon: "pin", title: "Spoof Far Delivery", copy: "Try DELIVERED from 1.2 km away" },
                            ] as Array<{ id: "race" | "kill" | "rain" | "spoof"; icon: IconName; title: string; copy: string }>
                          ).map((drill) => (
                            <button key={drill.id} type="button" className="ops-btn ops-btn-warn !h-auto !items-start !justify-start !gap-2.5 !px-3 !py-2.5 !text-left" onClick={() => void chaos(drill.id)} disabled={simBusy !== null}>
                              <span className="mt-0.5 shrink-0">{simBusy === drill.id ? <Spinner size={14} /> : <Icon name={drill.icon} size={15} />}</span>
                              <span>
                                <span className="block text-[12px] font-bold">{drill.title}</span>
                                <span className="mt-0.5 block text-[10.5px] font-medium leading-snug text-paper/50">{drill.copy}</span>
                              </span>
                            </button>
                          ))}
                        </div>

                        {chaosResult ? (
                          <div className={`mt-3 rounded-xl border p-3 ${chaosResult.ok ? "border-basil/30 bg-basil/10" : "border-tomato/40 bg-tomato/10"}`}>
                            <div className={`font-mono text-[9.5px] uppercase tracking-[0.12em] ${chaosResult.ok ? "text-[#8fe0b4]" : "text-[#ff9c92]"}`}>{chaosResult.ok ? "Drill result" : "Drill refused"}</div>
                            <pre className="mt-1.5 max-h-[180px] overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px] leading-relaxed text-paper/75">{chaosResult.text}</pre>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              </aside>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
