import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { EtaBar } from "../components/EtaBar";
import { Icon } from "../components/Icons";
import { RouteMap } from "../components/RouteMap";
import { SupportDrawer } from "../components/SupportDrawer";
import { Timeline } from "../components/Timeline";
import { EmptyState, ErrorNote, LiveDot, Modal, PaymentPill, Skeleton, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { runDemoConductor } from "../lib/conductor";
import { clock, inr, ORDER_STEPS, shortId, stepIndex, timeAgo } from "../lib/format";
import { formatKm, haversineKm, nearestArea, type LatLng } from "../lib/geo";
import { useInterval, useNow } from "../lib/hooks";
import { useAuth } from "../state/auth";
import { useToast } from "../state/toast";
import type { EtaBreakdown, Order, Proof, Snapshot, TimelineEvent } from "../lib/types";

const ACTIVE_STATUSES = new Set(["PLACED", "ACCEPTED", "READY", "PICKED_UP"]);

export function TrackOrder() {
  const { id } = useParams<{ id: string }>();
  const { token } = useAuth();
  const { toast } = useToast();
  const now = useNow(1000);

  const [order, setOrder] = useState<Order | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [proof, setProof] = useState<Proof | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [riderPos, setRiderPos] = useState<LatLng | null>(null);
  const [riderAt, setRiderAt] = useState<string | null>(null);
  const [eta, setEta] = useState<{ seconds: number | null; breakdown: EtaBreakdown | null }>({ seconds: null, breakdown: null });
  const [streamState, setStreamState] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const [paying, setPaying] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [supportOpen, setSupportOpen] = useState(false);
  const [conductorRunning, setConductorRunning] = useState(false);
  const [conductorLog, setConductorLog] = useState<string[]>([]);
  const abortRef = useRef<AbortController | null>(null);

  const loadOrder = useCallback(async () => {
    if (!id) return;
    try {
      const next = await api<Order>(`/api/orders/${id}/detail`);
      setOrder(next);
      setError(null);
      if (next.status === "DELIVERED") {
        try {
          const latestProof = await api<Proof>(`/api/orders/${id}/proof`);
          setProof(latestProof);
        } catch {
          // Proof is optional in the UI; a missing one never blocks tracking.
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load this order");
    }
  }, [id]);

  const loadTimeline = useCallback(async () => {
    if (!id) return;
    try {
      const res = await api<{ events: TimelineEvent[] }>(`/api/orders/${id}/timeline?limit=60`);
      setTimeline(res.events);
    } catch {
      // Timeline is an audit aid; keep the last good copy on failure.
    }
  }, [id]);

  useEffect(() => {
    void loadOrder();
    void loadTimeline();
  }, [loadOrder, loadTimeline]);

  useInterval(() => void loadOrder(), 5000);
  useInterval(() => void loadTimeline(), 6000);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  // Live tracking stream: snapshot, status, rider_location, eta, order_paid.
  useEffect(() => {
    if (!id || !token) return;
    const es = new EventSource(`/api/orders/${id}/track?token=${encodeURIComponent(token)}`);
    setStreamState("connecting");

    const parse = <T,>(event: Event): T | null => {
      try {
        return JSON.parse((event as MessageEvent).data as string) as T;
      } catch {
        return null;
      }
    };

    es.addEventListener("snapshot", (event) => {
      const data = parse<Snapshot>(event);
      if (!data) return;
      setSnapshot(data);
      setStreamState("live");
      setEta({ seconds: data.eta_seconds, breakdown: data.eta_breakdown });
      if (data.rider && data.rider.lat !== null && data.rider.lng !== null) {
        setRiderPos({ lat: data.rider.lat, lng: data.rider.lng });
        setRiderAt(data.rider.at);
      }
      setOrder((prev) => (prev ? { ...prev, status: data.status } : prev));
    });

    es.addEventListener("status", (event) => {
      const data = parse<{ status?: Order["status"] }>(event);
      if (data?.status) {
        setOrder((prev) => (prev ? { ...prev, status: data.status as Order["status"] } : prev));
      }
      void loadOrder();
      void loadTimeline();
    });

    es.addEventListener("rider_location", (event) => {
      const data = parse<{ lat?: number; lng?: number; at?: string }>(event);
      if (typeof data?.lat === "number" && typeof data?.lng === "number") {
        setRiderPos({ lat: data.lat, lng: data.lng });
        setRiderAt(data.at ?? new Date().toISOString());
      }
    });

    es.addEventListener("eta", (event) => {
      const data = parse<{ eta_seconds?: number | null; eta_breakdown?: EtaBreakdown | null }>(event);
      if (data) setEta({ seconds: data.eta_seconds ?? null, breakdown: data.eta_breakdown ?? null });
    });

    es.addEventListener("order_paid", () => {
      setOrder((prev) => (prev ? { ...prev, payment_status: "paid" } : prev));
      void loadOrder();
    });

    es.addEventListener("rider_assigned", () => void loadOrder());
    es.addEventListener("offer_accepted", () => void loadOrder());

    es.onopen = () => setStreamState("live");
    es.onerror = () => setStreamState("reconnecting");
    return () => es.close();
  }, [id, token, loadOrder, loadTimeline]);

  // DELIVERED completes every step (no step stays "current" with a number).
  const currentStep = order ? (order.status === "DELIVERED" ? ORDER_STEPS.length : stepIndex(order.status)) : -1;
  const isActive = order ? ACTIVE_STATUSES.has(order.status) : false;
  const displayEta = useMemo(() => {
    if (!order) return { seconds: null as number | null, breakdown: null as EtaBreakdown | null };
    if (order.status === "DELIVERED") return { seconds: 0, breakdown: null };
    if (order.status === "CANCELLED") return { seconds: null, breakdown: null };
    return eta;
  }, [order, eta]);

  const nextStop = order
    ? order.status === "PICKED_UP"
      ? order.delivery
      : order.status === "DELIVERED" || order.status === "CANCELLED"
        ? null
        : { lat: order.restaurant.lat, lng: order.restaurant.lng }
    : null;
  const distanceToNext = riderPos && nextStop ? haversineKm(riderPos, nextStop) : null;
  const riderOnline = Boolean(snapshot?.rider?.online) || (riderAt !== null && now - new Date(riderAt).getTime() < 60_000);

  async function payNow() {
    if (!id || paying) return;
    setPaying(true);
    try {
      await api(`/api/orders/${id}/pay`, { method: "POST", body: { outcome: "paid" } });
      toast("Payment settled. The kitchen can accept now.", "ok");
      await loadOrder();
      await loadTimeline();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Payment failed", "error");
    } finally {
      setPaying(false);
    }
  }

  async function cancelOrder() {
    if (!id || cancelling) return;
    setCancelling(true);
    try {
      await api(`/api/orders/${id}/status`, { method: "POST", body: { status: "CANCELLED" } });
      toast("Order cancelled.", "ok");
      setCancelOpen(false);
      await loadOrder();
      await loadTimeline();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not cancel the order", "error");
    } finally {
      setCancelling(false);
    }
  }

  async function runConductor() {
    if (!id || !token || conductorRunning) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setConductorRunning(true);
    setConductorLog([]);
    const log = (line: string) => setConductorLog((prev) => [...prev, line]);
    try {
      await runDemoConductor(id, { customerToken: token, signal: controller.signal, log });
      toast("Demo complete — dinner is at the door.", "ok");
      await loadOrder();
      await loadTimeline();
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        log("Demo stopped.");
      } else {
        const message = err instanceof Error ? err.message : "Demo failed";
        toast(message, "error");
        log(`Stopped: ${message}`);
      }
    } finally {
      setConductorRunning(false);
      abortRef.current = null;
    }
  }

  if (error && !order) {
    return (
      <div className="card">
        <EmptyState
          icon="alert"
          title="We could not find that order."
          body={error}
          action={
            <Link to="/customer/orders" className="btn btn-dark">
              <Icon name="arrow-left" size={15} />
              Back to my orders
            </Link>
          }
        />
      </div>
    );
  }

  if (!order) {
    return (
      <div className="space-y-5">
        <Skeleton className="h-16 w-72" />
        <Skeleton className="h-28" />
        <div className="grid gap-5 lg:grid-cols-[1.35fr_0.65fr]">
          <Skeleton className="h-[480px]" />
          <Skeleton className="h-[480px]" />
        </div>
      </div>
    );
  }

  const title =
    order.status === "DELIVERED" ? (
      <>
        Dinner is <em>served.</em>
      </>
    ) : order.status === "CANCELLED" ? (
      <>
        Order <em>cancelled.</em>
      </>
    ) : (
      <>
        Your order, <em>live.</em>
      </>
    );

  const canCancel = order.status === "PLACED" || order.status === "ACCEPTED";

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <Link to="/customer/orders" className="inline-flex items-center gap-2 rounded-lg py-1 text-[13px] font-semibold text-muted transition-colors hover:text-ink">
          <Icon name="arrow-left" size={15} />
          All orders
        </Link>
        <div className="flex items-center gap-2">
          {streamState === "live" ? <LiveDot label="Live stream" tone="basil" /> : streamState === "reconnecting" ? <LiveDot label="Reconnecting" tone="saffron" /> : <LiveDot label="Connecting" tone="saffron" />}
        </div>
      </div>

      <div className="page-head !mb-6">
        <div>
          <div className="eyebrow">
            Order {shortId(order.id)} · placed {clock(order.created_at)}
          </div>
          <h1 className="page-title mt-2">{title}</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill status={order.status} />
          <PaymentPill status={order.payment_status} />
          {order.at_risk ? <span className="pill pill-tomato">At risk</span> : null}
        </div>
      </div>

      {order.status === "CANCELLED" ? (
        <div className="mb-6 flex flex-wrap items-center justify-between gap-4 rounded-[20px] border border-line bg-surface p-5">
          <div className="flex items-start gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-paper-2 text-muted">
              <Icon name="info" size={19} />
            </span>
            <div>
              <div className="font-semibold">This order was cancelled.</div>
              <p className="mt-0.5 text-[13px] text-muted">Nothing is on the road. You can place a fresh order whenever you are ready.</p>
            </div>
          </div>
          <Link to="/customer" className="btn btn-dark">
            Order again
            <Icon name="arrow-right" size={15} />
          </Link>
        </div>
      ) : (
        <div className="panel mb-6 !py-6">
          <div className="stepper" role="list" aria-label="Order progress">
            {ORDER_STEPS.map((step, index) => {
              const state = index < currentStep ? "done" : index === currentStep ? "current" : "upcoming";
              return (
                <div key={step.status} role="listitem" className={`step ${state === "done" ? "step-done" : state === "current" ? "step-current" : ""}`} aria-current={state === "current" ? "step" : undefined}>
                  <span className="step-dot">
                    {state === "done" ? <Icon name="check" size={15} strokeWidth={2.4} /> : String(index + 1).padStart(2, "0")}
                  </span>
                  <span className="step-label">{step.label}</span>
                  <span className="step-hint">{step.hint}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="track-grid">
        <div className="space-y-5">
          <section className="panel !p-3 sm:!p-4" aria-label="Live map">
            <div className="relative h-[300px] overflow-hidden rounded-[18px] sm:h-[380px]">
              <RouteMap restaurant={order.restaurant} delivery={order.delivery} rider={riderPos} status={order.status} className="h-full" />
              <div className="pointer-events-none absolute left-3 top-3 flex flex-col gap-2">
                <span className="scene-chip !static !shadow-none">
                  <Icon name="bike" size={14} />
                  {order.status === "DELIVERED"
                    ? `${order.rider?.name ?? "Rider"} · delivered`
                    : order.status === "CANCELLED"
                      ? "Order cancelled"
                      : order.rider
                        ? `${order.rider.name ?? "Rider"} · ${order.status === "PICKED_UP" ? "to your door" : "to the kitchen"}`
                        : order.status === "READY"
                          ? "Finding a rider…"
                          : "Kitchen side"}
                </span>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 px-1 pb-1 sm:px-2 lg:grid-cols-[1.1fr_0.9fr] lg:items-center">
              <EtaBar etaSeconds={displayEta.seconds} breakdown={displayEta.breakdown} />
              <div className="rounded-2xl border border-line bg-paper/60 p-4">
                {order.rider ? (
                  <div className="flex items-center gap-3">
                    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-ink font-display text-[19px] font-semibold text-paper" aria-hidden="true">
                      {(order.rider.name ?? "R").slice(0, 1).toUpperCase()}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[14px] font-bold">{order.rider.name ?? "Your rider"}</div>
                      <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-muted">
                        <span className={`inline-block h-1.5 w-1.5 rounded-full ${order.status === "DELIVERED" ? "bg-basil" : riderOnline ? "bg-basil" : "bg-line-strong"}`} aria-hidden="true" />
                        {order.status === "DELIVERED" ? "Handed over at your door" : riderOnline ? "Online" : "Waiting for a ping"}
                        {order.status !== "DELIVERED" && riderAt ? ` · pinged ${timeAgo(riderAt, now)}` : ""}
                      </div>
                    </div>
                    {distanceToNext !== null ? (
                      <div className="text-right">
                        <div className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted">{order.status === "PICKED_UP" ? "To you" : "To kitchen"}</div>
                        <div className="font-display text-[22px] font-semibold leading-none">{formatKm(distanceToNext)}</div>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="flex items-center gap-3">
                    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-paper-2 text-muted">
                      <Icon name="bike" size={20} />
                    </span>
                    <div>
                      <div className="text-[13.5px] font-bold">
                        {order.status === "READY" ? "Dispatch is offering this order to nearby riders." : "A rider appears here once the kitchen marks the order ready."}
                      </div>
                      <div className="mt-0.5 text-[11.5px] text-muted">Offers are atomic: one pending offer per order, one winner.</div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </section>

          <section className="panel" aria-label="Order timeline">
            <div className="mb-4 flex items-center justify-between gap-3">
              <h2 className="panel-title">The night so far</h2>
              <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted">{timeline.length} events</span>
            </div>
            <Timeline events={timeline} limit={14} />
          </section>
        </div>

        <div className="space-y-5">
          <section className="panel" aria-label="Order summary">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="eyebrow">From the kitchen</div>
                <h2 className="mt-1.5 font-display text-[26px] font-semibold leading-tight tracking-[-0.02em]">{order.restaurant.name}</h2>
                <p className="mt-0.5 text-[12.5px] text-muted">{nearestArea(order.restaurant)} · Bengaluru</p>
              </div>
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-paper-2 text-ink">
                <Icon name="chef" size={20} />
              </span>
            </div>

            <ul className="mt-4 space-y-2 border-t border-line pt-4">
              {order.items.map((item, index) => (
                <li key={`${item.name}-${index}`} className="flex items-baseline justify-between gap-3 text-[13.5px]">
                  <span className="text-ink">
                    <span className="mr-2 font-mono text-[11px] text-muted">{item.qty}×</span>
                    {item.name}
                  </span>
                  <span className="font-mono text-[12px] text-muted">{inr(item.unit_price * item.qty)}</span>
                </li>
              ))}
            </ul>

            <div className="mt-4 flex items-baseline justify-between border-t border-line pt-4">
              <span className="font-semibold">Total</span>
              <span className="font-display text-[30px] font-semibold leading-none tracking-[-0.02em]">{inr(order.total)}</span>
            </div>

            <div className="mt-4 space-y-2 rounded-2xl bg-paper/70 p-4 text-[12.5px]">
              <div className="flex items-start gap-2.5">
                <Icon name="pin" size={15} className="mt-0.5 shrink-0 text-tomato" />
                <div>
                  <div className="font-semibold">{order.delivery ? nearestArea(order.delivery) : "Bengaluru"}</div>
                  <div className="text-muted">{order.delivery ? `${order.delivery.lat.toFixed(4)}, ${order.delivery.lng.toFixed(4)}` : "Address on file"}</div>
                </div>
              </div>
              {order.promised_at ? (
                <div className="flex items-center gap-2.5 text-muted">
                  <Icon name="timer" size={15} className="shrink-0" />
                  Promised by {clock(order.promised_at)} · just-in-time dispatch
                </div>
              ) : null}
            </div>
          </section>

          {order.payment_status !== "paid" && order.status !== "CANCELLED" ? (
            <section className="panel border-tomato/30" aria-label="Payment">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="eyebrow">Payment gate</div>
                  <h2 className="mt-1.5 font-display text-[24px] font-semibold leading-tight tracking-[-0.02em]">{order.payment_status === "failed" ? "Payment failed." : "Pay to unlock the kitchen."}</h2>
                </div>
                <PaymentPill status={order.payment_status} />
              </div>
              <p className="mt-2 text-[13px] leading-relaxed text-muted">
                The kitchen can only accept once the payment ledger says <strong className="font-semibold text-ink">paid</strong>. This demo checkout settles through the same transaction as the signed webhook.
              </p>
              <button type="button" className="btn btn-primary btn-lg btn-block mt-4" onClick={() => void payNow()} disabled={paying}>
                {paying ? <Spinner size={17} /> : <Icon name="card" size={17} />}
                {paying ? "Settling payment…" : `Pay ${inr(order.total)} now`}
              </button>
            </section>
          ) : null}

          {order.payment_status === "paid" && order.status !== "CANCELLED" ? (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-basil/25 bg-basil-soft px-4 py-3">
              <div className="flex items-center gap-2.5 text-[13px] font-semibold text-basil-deep">
                <Icon name="shield" size={17} />
                Paid {inr(order.total)} · settled in the ledger
              </div>
              <Icon name="check" size={17} className="text-basil-deep" />
            </div>
          ) : null}

          {proof ? (
            <section className="panel" aria-label="Delivery proof">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="eyebrow">Proof of delivery</div>
                  <h2 className="mt-1.5 font-display text-[24px] font-semibold leading-tight tracking-[-0.02em]">Geo-verified handover.</h2>
                </div>
                <span className={`pill ${proof.geo_match ? "pill-basil" : "pill-saffron"}`}>
                  <Icon name={proof.geo_match ? "check" : "alert"} size={13} strokeWidth={2.2} />
                  {proof.geo_match ? "Within radius" : "Audit only"}
                </span>
              </div>
              <dl className="mt-4 grid grid-cols-3 gap-2.5">
                <div className="rounded-xl bg-paper/70 p-2.5">
                  <dt className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted">Distance</dt>
                  <dd className="mt-1 whitespace-nowrap font-display text-[20px] font-semibold leading-none">{proof.distance_m === null ? "—" : `${Math.round(proof.distance_m)} m`}</dd>
                </div>
                <div className="rounded-xl bg-paper/70 p-2.5">
                  <dt className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted">Radius</dt>
                  <dd className="mt-1 whitespace-nowrap font-display text-[20px] font-semibold leading-none">{proof.radius_m} m</dd>
                </div>
                <div className="rounded-xl bg-paper/70 p-2.5">
                  <dt className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted">Captured</dt>
                  <dd className="mt-1 whitespace-nowrap font-display text-[20px] font-semibold leading-none">{clock(proof.captured_at)}</dd>
                </div>
              </dl>
              {Object.keys(proof.flags).length > 0 ? (
                <p className="mt-3 text-[11.5px] text-muted">Flags: {Object.keys(proof.flags).join(", ")}</p>
              ) : null}
            </section>
          ) : null}

          {isActive ? (
            <section className="conductor" aria-label="Demo conductor">
              <div className="flex items-center justify-between gap-3">
                <div className="eyebrow">
                  <Icon name="sparkles" size={14} className="text-tomato" />
                  Demo conductor
                </div>
                <span className="pill pill-muted pill-sm">Demo mode</span>
              </div>
              <p className="mt-2.5 text-[13px] leading-relaxed text-muted">
                No second tab? Let the demo kitchen and demo rider run this order end to end through the real API — pay, accept, pack, offer, accept, ride, deliver.
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                {conductorRunning ? (
                  <button type="button" className="btn btn-outline" onClick={() => abortRef.current?.abort()}>
                    <Icon name="stop" size={15} />
                    Stop demo
                  </button>
                ) : (
                  <button type="button" className="btn btn-dark" onClick={() => void runConductor()}>
                    <Icon name="play" size={15} />
                    Run the full night
                  </button>
                )}
                <button type="button" className="btn btn-ghost" onClick={() => setSupportOpen(true)}>
                  <Icon name="chat" size={15} />
                  Ask Concierge
                </button>
              </div>
              {conductorLog.length > 0 ? (
                <div className="conductor-log" aria-live="polite">
                  {conductorLog.map((line, index) => (
                    <div key={index} className="conductor-log-line">
                      <span className="text-tomato">›</span>
                      <span>{line}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          ) : (
            <section className="panel" aria-label="Help">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-[22px] font-semibold leading-tight tracking-[-0.015em]">Questions about this order?</h2>
                  <p className="mt-1 text-[12.5px] text-muted">The concierge answers from your real order data.</p>
                </div>
                <button type="button" className="btn btn-dark btn-sm shrink-0" onClick={() => setSupportOpen(true)}>
                  <Icon name="chat" size={15} />
                  Ask
                </button>
              </div>
            </section>
          )}

          {canCancel ? (
            <div className="flex justify-center">
              <button type="button" className="btn btn-danger btn-sm" onClick={() => setCancelOpen(true)}>
                Cancel this order
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <Modal open={cancelOpen} onClose={() => setCancelOpen(false)} title="Cancel this order?">
        <p className="text-[13.5px] leading-relaxed text-muted">
          {order.payment_status === "paid"
            ? "The order will be cancelled and the payment is refunded through the ledger. This cannot be undone."
            : "The order will be cancelled before any payment is taken. This cannot be undone."}
        </p>
        <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button type="button" className="btn btn-outline" onClick={() => setCancelOpen(false)} disabled={cancelling}>
            Keep my order
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void cancelOrder()} disabled={cancelling}>
            {cancelling ? <Spinner size={16} /> : <Icon name="close" size={15} />}
            {cancelling ? "Cancelling…" : "Yes, cancel it"}
          </button>
        </div>
      </Modal>

      <SupportDrawer open={supportOpen} onClose={() => setSupportOpen(false)} orderId={order.id} />
    </div>
  );
}
