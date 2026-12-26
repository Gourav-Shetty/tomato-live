import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Icon } from "../components/Icons";
import { RiderScene } from "../components/RiderScene";
import { RouteMap } from "../components/RouteMap";
import { EmptyState, LiveDot, Skeleton, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { inr, mmss, shortId, timeAgo } from "../lib/format";
import { formatKm, haversineKm, lerpPoint, nearestArea, RIDER_START, type LatLng } from "../lib/geo";
import { useInterval, useNow } from "../lib/hooks";
import { useAuth } from "../state/auth";
import { useToast } from "../state/toast";
import type { Offer, Order } from "../lib/types";

const ACTIVE = new Set(["PLACED", "ACCEPTED", "READY", "PICKED_UP"]);
const ARRIVE_KM = 0.12;

type Nav = { orderId: string; target: "restaurant" | "customer"; point: LatLng } | null;

function isToday(iso: string): boolean {
  const date = new Date(iso);
  const now = new Date();
  return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
}

export function RiderConsole() {
  const { user, context, refreshContext } = useAuth();
  const { toast } = useToast();
  const now = useNow(500);
  const riderId = context?.rider?.id ?? null;

  const [online, setOnline] = useState(false);
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [offers, setOffers] = useState<Offer[] | null>(null);
  const [riderPos, setRiderPos] = useState<LatLng>(RIDER_START);
  const [nav, setNav] = useState<Nav>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const riderPosRef = useRef<LatLng>(RIDER_START);

  useEffect(() => {
    riderPosRef.current = riderPos;
  }, [riderPos]);

  useEffect(() => {
    if (context?.rider?.online) setOnline(true);
  }, [context?.rider?.online]);

  const ping = useCallback(
    async (lat: number, lng: number) => {
      if (!riderId) return;
      await api(`/api/riders/${riderId}/location`, { method: "POST", body: { lat, lng } });
    },
    [riderId],
  );

  const loadOrders = useCallback(async () => {
    try {
      const res = await api<{ orders: Order[] }>("/api/orders?limit=80");
      setOrders(res.orders);
    } catch {
      // Keep the last good list; the next poll retries.
    }
  }, []);

  const loadOffers = useCallback(async () => {
    if (!riderId) return;
    try {
      const res = await api<{ offers: Offer[] }>(`/api/riders/${riderId}/offer-board`);
      setOffers(res.offers);
    } catch {
      // Keep the last good list; the next poll retries.
    }
  }, [riderId]);

  useEffect(() => {
    void loadOrders();
    void loadOffers();
  }, [loadOrders, loadOffers]);
  useInterval(() => void loadOrders(), 3000);
  useInterval(() => void loadOffers(), 2000);

  // Heartbeat: keeps presence alive while the shift is on.
  useEffect(() => {
    if (!online || !riderId) return;
    const beat = () => {
      const point = riderPosRef.current;
      void ping(point.lat, point.lng).catch(() => undefined);
    };
    beat();
    const id = window.setInterval(beat, 15_000);
    return () => window.clearInterval(id);
  }, [online, riderId, ping]);

  // Navigation simulation: glide toward the target, pinging GPS every 650 ms.
  useEffect(() => {
    if (!nav || !riderId) return;
    let cancelled = false;
    const tick = async () => {
      if (cancelled) return;
      const current = riderPosRef.current;
      const distance = haversineKm(current, nav.point);
      if (distance <= 0.08) {
        riderPosRef.current = nav.point;
        setRiderPos(nav.point);
        setNav(null);
        try {
          await ping(nav.point.lat, nav.point.lng);
        } catch {
          // The arrival toast still helps even if the final ping is throttled.
        }
        toast(nav.target === "customer" ? "You're at the customer's door." : "You're at the kitchen.", "ok");
        return;
      }
      const t = Math.min(1, 0.55 / distance);
      const next = lerpPoint(current, nav.point, t);
      riderPosRef.current = next;
      setRiderPos(next);
      try {
        await ping(next.lat, next.lng);
      } catch {
        // A dropped ping is retried on the next tick.
      }
    };
    const id = window.setInterval(() => void tick(), 650);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [nav, riderId, ping, toast]);

  const active = useMemo(() => (orders ?? []).filter((order) => ACTIVE.has(order.status)), [orders]);
  const completed = useMemo(() => (orders ?? []).filter((order) => order.status === "DELIVERED" || order.status === "CANCELLED").slice(0, 8), [orders]);
  const deliveredToday = useMemo(() => (orders ?? []).filter((order) => order.status === "DELIVERED" && isToday(order.created_at)), [orders]);
  const deliveredValue = deliveredToday.reduce((sum, order) => sum + order.total, 0);

  async function startShift() {
    if (!riderId || busy) return;
    setBusy("shift");
    try {
      await ping(riderPos.lat, riderPos.lng);
      setOnline(true);
      toast("You're online. Offers will ring here.", "ok");
      await refreshContext();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not go online", "error");
    } finally {
      setBusy(null);
    }
  }

  function endShift() {
    setOnline(false);
    setNav(null);
    toast("Shift ended. Your presence expires within a minute.", "info");
  }

  async function acceptOffer(offer: Offer) {
    if (!riderId || busy) return;
    setBusy(offer.offer_id);
    try {
      await api(`/api/riders/${riderId}/offers/${offer.offer_id}/accept`, { method: "POST" });
      toast(`Offer accepted. Head to ${offer.restaurant.name}.`, "ok");
      setOffers((current) => (current ?? []).filter((entry) => entry.offer_id !== offer.offer_id));
      setNav({ orderId: offer.order_id, target: "restaurant", point: { lat: offer.restaurant.lat, lng: offer.restaurant.lng } });
      await loadOrders();
    } catch (err) {
      toast(err instanceof Error ? err.message : "That offer is no longer available", "error");
      await loadOffers();
    } finally {
      setBusy(null);
    }
  }

  function navigateTo(order: Order, target: "restaurant" | "customer") {
    const point =
      target === "customer"
        ? order.delivery ?? { lat: order.restaurant.lat, lng: order.restaurant.lng }
        : { lat: order.restaurant.lat, lng: order.restaurant.lng };
    setNav({ orderId: order.id, target, point });
  }

  async function advance(order: Order, status: "PICKED_UP" | "DELIVERED") {
    if (busy) return;
    setBusy(order.id);
    try {
      await api(`/api/orders/${order.id}/status`, { method: "POST", body: { status } });
      setNav(null);
      if (status === "PICKED_UP") {
        toast(`Picked up ${shortId(order.id)}. Ride safe.`, "ok");
      } else {
        let proofNote = "";
        try {
          const proof = await api<{ distance_m: number | null; geo_match: boolean }>(`/api/orders/${order.id}/proof`);
          if (proof.distance_m !== null) proofNote = ` · proof ${Math.round(proof.distance_m)} m from the door`;
        } catch {
          // The delivery is committed; proof display is a bonus.
        }
        toast(`Delivered ${shortId(order.id)}${proofNote}.`, "ok");
      }
      await loadOrders();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not update the order", "error");
      await loadOrders();
    } finally {
      setBusy(null);
    }
  }

  if (!riderId) {
    return (
      <div className="card">
        <EmptyState icon="bike" title="No rider profile on this account." body="Sign in with the demo rider seat (rider@tomato.test) or run `npm run seed` to create the rider profile." />
      </div>
    );
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <div className="eyebrow">Rider console</div>
          <h1 className="page-title mt-2">
            Ride the <em>city.</em>
          </h1>
        </div>
        <LiveDot label={online ? "On shift · pinging GPS" : "Off shift"} tone={online ? "basil" : "saffron"} />
      </div>

      <section className="rider-hero mb-7">
        <div>
          <div className="font-mono text-[10px] uppercase tracking-[0.2em] text-paper/45">Your shift</div>
          <h2 className="mt-2 max-w-[18ch] font-display text-[34px] font-semibold leading-[1.02] tracking-[-0.03em] sm:text-[40px]">
            {online ? "You're on the road." : "Ready when you are."}
          </h2>
          <p className="mt-3 max-w-[46ch] text-[13.5px] leading-relaxed text-paper/60">
            {online
              ? "Offers ring here the moment a kitchen marks a paid order ready. Accept one, ride to the kitchen, then to the door."
              : "Start your shift to go online at MG Road. Dispatch only offers orders to online riders within the search ring."}
          </p>

          <div className="mt-5 flex flex-wrap items-center gap-2.5">
            {online ? (
              <button type="button" className="btn btn-outline !border-paper/25 !text-paper hover:!bg-paper/10" onClick={endShift}>
                <Icon name="stop" size={15} />
                End shift
              </button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={() => void startShift()} disabled={busy === "shift"}>
                {busy === "shift" ? <Spinner size={16} /> : <Icon name="play" size={15} />}
                Start shift
              </button>
            )}
            <span className="inline-flex items-center gap-2 rounded-full border border-paper/15 px-3 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-paper/60">
              <Icon name="pin" size={13} />
              {nearestArea(riderPos)} · {riderPos.lat.toFixed(3)}, {riderPos.lng.toFixed(3)}
            </span>
          </div>

          <dl className="mt-6 grid max-w-[440px] grid-cols-3 gap-4 border-t border-paper/10 pt-5">
            <div>
              <dt className="font-mono text-[9px] uppercase tracking-[0.16em] text-paper/40">Delivered today</dt>
              <dd className="mt-1 font-display text-[26px] font-semibold leading-none">{deliveredToday.length}</dd>
            </div>
            <div>
              <dt className="font-mono text-[9px] uppercase tracking-[0.16em] text-paper/40">Value carried</dt>
              <dd className="mt-1 font-display text-[26px] font-semibold leading-none">{inr(deliveredValue)}</dd>
            </div>
            <div>
              <dt className="font-mono text-[9px] uppercase tracking-[0.16em] text-paper/40">Active now</dt>
              <dd className="mt-1 font-display text-[26px] font-semibold leading-none">{active.length}</dd>
            </div>
          </dl>
        </div>
        <div className="rider-hero-scene">
          <RiderScene variant="compact" />
        </div>
      </section>

      <section className="mb-8" aria-label="Offers">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="panel-title">Offers for you</h2>
            <p className="mt-1 text-[13px] text-muted">Each offer is one pending offer on one order. Accept before the timer runs out.</p>
          </div>
          <span className="pill pill-muted pill-sm">{offers?.length ?? 0} open</span>
        </div>

        {offers === null ? (
          <div className="grid gap-4 md:grid-cols-2">
            <Skeleton className="h-56" />
            <Skeleton className="h-56" />
          </div>
        ) : offers.length === 0 ? (
          <div className="card-flat">
            <EmptyState
              icon="bike"
              title={online ? "No offers right now." : "Go online to hear the bell."}
              body={online ? "When a kitchen marks a paid order ready, dispatch offers it to the nearest online rider. Keep this tab open." : "Start your shift above. The demo kitchen and customer seats can then send a real order your way."}
            />
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            <AnimatePresence mode="popLayout">
              {offers.map((offer) => {
                const remaining = new Date(offer.expires_at).getTime() - now;
                const totalWindow = Math.max(1, new Date(offer.expires_at).getTime() - new Date(offer.offered_at).getTime());
                const pct = Math.max(0, Math.min(100, (remaining / totalWindow) * 100));
                const expired = remaining <= 0;
                const working = busy === offer.offer_id;
                return (
                  <motion.article key={offer.offer_id} layout initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, scale: 0.97 }} transition={{ type: "spring", stiffness: 360, damping: 32 }} className="offer-card">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted">Offer · {shortId(offer.order_id)}</div>
                        <h3 className="mt-1 font-display text-[25px] font-semibold leading-tight tracking-[-0.02em]">{offer.restaurant.name}</h3>
                        <p className="mt-0.5 text-[12px] text-muted">{nearestArea(offer.restaurant)} · {offer.items.reduce((sum, item) => sum + item.qty, 0)} items</p>
                      </div>
                      <span className={`pill ${expired ? "pill-muted" : remaining < 10_000 ? "pill-tomato" : "pill-saffron"}`}>
                        <Icon name="timer" size={13} />
                        {expired ? "Expired" : mmss(remaining)}
                      </span>
                    </div>

                    <div className="mt-4 grid grid-cols-2 gap-2.5">
                      <div className="rounded-xl bg-paper/70 px-3 py-2.5">
                        <div className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted">To kitchen</div>
                        <div className="mt-1 font-display text-[22px] font-semibold leading-none">{formatKm(offer.pickup_distance_km)}</div>
                      </div>
                      <div className="rounded-xl bg-paper/70 px-3 py-2.5">
                        <div className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted">Then to door</div>
                        <div className="mt-1 font-display text-[22px] font-semibold leading-none">{formatKm(offer.drop_distance_km)}</div>
                      </div>
                    </div>

                    <div className="ticket-items !my-3.5">
                      {offer.items.map((item, index) => (
                        <div key={`${item.name}-${index}`} className="flex justify-between gap-3">
                          <span>
                            <span className="mr-1.5 font-mono text-[11px] text-muted">{item.qty}×</span>
                            {item.name}
                          </span>
                          <span className="font-mono text-[11.5px] text-muted">{inr(item.unit_price * item.qty)}</span>
                        </div>
                      ))}
                    </div>

                    <div className="offer-timer mb-4" aria-hidden="true">
                      <span style={{ width: `${pct}%`, background: remaining < 10_000 ? "#C92A1F" : "#E9A23B" }} />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted">Order value</div>
                        <div className="font-display text-[24px] font-semibold leading-none">{inr(offer.total)}</div>
                      </div>
                      <button type="button" className="btn btn-primary" onClick={() => void acceptOffer(offer)} disabled={expired || busy !== null}>
                        {working ? <Spinner size={16} /> : <Icon name="check" size={16} />}
                        {working ? "Accepting…" : "Accept offer"}
                      </button>
                    </div>
                  </motion.article>
                );
              })}
            </AnimatePresence>
          </div>
        )}
      </section>

      <section className="mb-8" aria-label="Active deliveries">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="panel-title">On your plate</h2>
            <p className="mt-1 text-[13px] text-muted">Navigate, pick up, deliver. GPS pings stream to the customer's map as you move.</p>
          </div>
          <span className="pill pill-muted pill-sm">{active.length} active</span>
        </div>

        {orders === null ? (
          <Skeleton className="h-72" />
        ) : active.length === 0 ? (
          <div className="card-flat">
            <EmptyState icon="route" title="Nothing on your plate." body="Accept an offer above and it will appear here with a live route, pickup and delivery controls." />
          </div>
        ) : (
          <div className="space-y-5">
            {active.map((order) => {
              const restaurantPoint = { lat: order.restaurant.lat, lng: order.restaurant.lng };
              const customerPoint = order.delivery ?? restaurantPoint;
              const atKitchen = haversineKm(riderPos, restaurantPoint) <= ARRIVE_KM;
              const atDoor = haversineKm(riderPos, customerPoint) <= ARRIVE_KM;
              const navigating = nav?.orderId === order.id;
              const working = busy === order.id;
              const nextPoint = order.status === "PICKED_UP" ? customerPoint : restaurantPoint;
              const distanceToNext = haversineKm(riderPos, nextPoint);

              return (
                <article key={order.id} className="panel">
                  <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)]">
                    <div className="relative h-[260px] overflow-hidden rounded-[18px] sm:h-[300px]">
                      <RouteMap restaurant={order.restaurant} delivery={order.delivery} rider={riderPos} status={order.status} compact className="h-full" />
                    </div>

                    <div className="flex flex-col">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-muted">{shortId(order.id)}</span>
                          <StatusPill status={order.status} size="sm" />
                        </div>
                        <span className="font-mono text-[10px] text-muted">{timeAgo(order.created_at, now)}</span>
                      </div>

                      <h3 className="mt-2 font-display text-[26px] font-semibold leading-tight tracking-[-0.02em]">
                        {order.status === "PICKED_UP" ? `To ${order.customer.name}` : order.restaurant.name}
                      </h3>
                      <p className="mt-1 text-[12.5px] text-muted">
                        {order.status === "PICKED_UP"
                          ? `${nearestArea(customerPoint)} · ${formatKm(distanceToNext)} to the door`
                          : `${nearestArea(restaurantPoint)} · ${formatKm(distanceToNext)} to the kitchen`}
                      </p>

                      <div className="ticket-items">
                        {order.items.map((item, index) => (
                          <div key={`${item.name}-${index}`} className="flex justify-between gap-3">
                            <span>
                              <span className="mr-1.5 font-mono text-[11px] text-muted">{item.qty}×</span>
                              {item.name}
                            </span>
                          </div>
                        ))}
                      </div>

                      <div className="mt-auto flex flex-wrap items-center gap-2">
                        {order.status === "READY" ? (
                          <>
                            {!atKitchen ? (
                              <button type="button" className="btn btn-dark" onClick={() => navigateTo(order, "restaurant")} disabled={navigating}>
                                {navigating ? <Spinner size={16} /> : <Icon name="navigation" size={16} />}
                                {navigating ? "Riding to kitchen…" : "Navigate to kitchen"}
                              </button>
                            ) : null}
                            <button type="button" className="btn btn-primary" onClick={() => void advance(order, "PICKED_UP")} disabled={!atKitchen || working || navigating}>
                              {working ? <Spinner size={16} /> : <Icon name="package" size={16} />}
                              Picked up
                            </button>
                            {!atKitchen ? <span className="w-full text-[11.5px] text-muted">Get within {Math.round(ARRIVE_KM * 1000)} m of the kitchen to unlock pickup.</span> : null}
                          </>
                        ) : null}

                        {order.status === "PICKED_UP" ? (
                          <>
                            {!atDoor ? (
                              <button type="button" className="btn btn-dark" onClick={() => navigateTo(order, "customer")} disabled={navigating}>
                                {navigating ? <Spinner size={16} /> : <Icon name="navigation" size={16} />}
                                {navigating ? "Riding to the door…" : "Navigate to customer"}
                              </button>
                            ) : null}
                            <button type="button" className="btn btn-basil" onClick={() => void advance(order, "DELIVERED")} disabled={!atDoor || working || navigating}>
                              {working ? <Spinner size={16} /> : <Icon name="check" size={16} />}
                              Delivered
                            </button>
                            {!atDoor ? <span className="w-full text-[11.5px] text-muted">Get within {Math.round(ARRIVE_KM * 1000)} m of the door to unlock delivery. Geo proof is recorded on handover.</span> : null}
                          </>
                        ) : null}

                        {order.status !== "READY" && order.status !== "PICKED_UP" ? (
                          <span className="text-[12.5px] text-muted">Waiting for the kitchen to mark this order ready.</span>
                        ) : null}

                        {navigating ? (
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNav(null)}>
                            Stop navigating
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {completed.length > 0 ? (
        <section aria-label="Completed deliveries">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="panel-title">Recently delivered</h2>
            <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted">Last {completed.length}</span>
          </div>
          <div className="card-flat divide-y divide-line overflow-hidden">
            {completed.map((order) => (
              <div key={order.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="flex items-center gap-3">
                  <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.12em] text-muted">{shortId(order.id)}</span>
                  <span className="text-[13.5px] font-semibold">{order.restaurant.name}</span>
                  <span className="hidden text-[12px] text-muted sm:inline">to {order.customer.name}</span>
                </div>
                <div className="flex items-center gap-3">
                  <span className="font-mono text-[12px] font-semibold">{inr(order.total)}</span>
                  <StatusPill status={order.status} size="sm" />
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {user ? <p className="mt-8 text-center font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted">Rider {riderId.slice(0, 8)} · capacity {context?.rider?.capacity ?? 2}</p> : null}
    </div>
  );
}
