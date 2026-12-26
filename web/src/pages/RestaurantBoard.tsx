import { useCallback, useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Icon, type IconName } from "../components/Icons";
import { EmptyState, ErrorNote, LiveDot, PaymentPill, Skeleton, Spinner, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { clock, inr, shortId, timeAgo } from "../lib/format";
import { nearestArea } from "../lib/geo";
import { useInterval, useNow } from "../lib/hooks";
import { useAuth } from "../state/auth";
import { useToast } from "../state/toast";
import type { Order, OrderStatus } from "../lib/types";

const COLUMNS: Array<{ status: OrderStatus; title: string; hint: string; icon: IconName; accent: string }> = [
  { status: "PLACED", title: "New", hint: "Accept paid orders", icon: "receipt", accent: "#E9A23B" },
  { status: "ACCEPTED", title: "Preparing", hint: "On the stove", icon: "flame", accent: "#E63B2E" },
  { status: "READY", title: "Ready", hint: "Waiting for a rider", icon: "package", accent: "#3B6E8F" },
  { status: "PICKED_UP", title: "On the road", hint: "Handed to a rider", icon: "bike", accent: "#2F6B4F" },
];

function isToday(iso: string): boolean {
  const date = new Date(iso);
  const now = new Date();
  return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
}

export function RestaurantBoard() {
  const { context, refreshContext } = useAuth();
  const { toast } = useToast();
  const now = useNow(5000);
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kitchenId, setKitchenId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const kitchens = context?.restaurants ?? [];

  useEffect(() => {
    void refreshContext();
  }, [refreshContext]);

  useEffect(() => {
    if (kitchenId === null && kitchens.length > 0) setKitchenId(kitchens[0].id);
  }, [kitchens, kitchenId]);

  const load = useCallback(async () => {
    try {
      const res = await api<{ orders: Order[] }>("/api/orders?limit=120");
      setOrders(res.orders);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load orders");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  useInterval(() => void load(), 3000);

  const scoped = useMemo(() => {
    const list = orders ?? [];
    return kitchenId ? list.filter((order) => order.restaurant.id === kitchenId) : list;
  }, [orders, kitchenId]);

  const byStatus = useMemo(() => {
    const map = new Map<OrderStatus, Order[]>();
    for (const column of COLUMNS) map.set(column.status, []);
    for (const order of scoped) {
      const list = map.get(order.status);
      if (list) list.push(order);
    }
    return map;
  }, [scoped]);

  const done = useMemo(() => scoped.filter((order) => order.status === "DELIVERED" || order.status === "CANCELLED").slice(0, 8), [scoped]);

  const stats = useMemo(() => {
    const todays = scoped.filter((order) => isToday(order.created_at) && order.status !== "CANCELLED");
    return {
      live: scoped.filter((order) => order.status !== "DELIVERED" && order.status !== "CANCELLED").length,
      delivered: todays.filter((order) => order.status === "DELIVERED").length,
      revenue: todays.reduce((sum, order) => sum + order.total, 0),
      awaitingPayment: (byStatus.get("PLACED") ?? []).filter((order) => order.payment_status !== "paid").length,
    };
  }, [scoped, byStatus]);

  async function advance(order: Order, status: "ACCEPTED" | "READY") {
    if (busy) return;
    setBusy(order.id);
    try {
      await api(`/api/orders/${order.id}/status`, { method: "POST", body: { status } });
      toast(status === "ACCEPTED" ? `Order ${shortId(order.id)} accepted.` : `Order ${shortId(order.id)} is packed and ready.`, "ok");
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not update the order", "error");
    } finally {
      setBusy(null);
    }
  }

  const activeKitchen = kitchens.find((k) => k.id === kitchenId) ?? kitchens[0] ?? null;

  return (
    <div>
      <div className="page-head">
        <div>
          <div className="eyebrow">Kitchen board</div>
          <h1 className="page-title mt-2">
            The pass, <em>live.</em>
          </h1>
          <p className="mt-3 max-w-[52ch] text-[14px] leading-relaxed text-muted">
            Paid orders land here first. Accept, pack, mark ready — dispatch finds the rider and the customer watches every step.
          </p>
        </div>
        <div className="flex flex-col items-start gap-2 sm:items-end">
          <LiveDot label="Auto-refresh · 3s" tone="basil" />
          {activeKitchen ? (
            <div className="inline-flex items-center gap-2 rounded-full border border-line bg-surface px-4 py-2 text-[12.5px] font-semibold">
              <Icon name="store" size={15} className="text-tomato" />
              {activeKitchen.name}
              <span className="font-mono text-[10px] font-medium uppercase tracking-[0.12em] text-muted">· {nearestArea(activeKitchen)}</span>
            </div>
          ) : null}
        </div>
      </div>

      {kitchens.length > 1 ? (
        <div className="kitchen-rail mb-6" role="tablist" aria-label="Choose a kitchen">
          {kitchens.map((kitchen) => (
            <button key={kitchen.id} type="button" role="tab" aria-selected={kitchen.id === kitchenId} className={`kitchen-pill ${kitchen.id === kitchenId ? "kitchen-pill-active" : ""}`} onClick={() => setKitchenId(kitchen.id)}>
              <Icon name="store" size={16} />
              <span className="flex flex-col items-start leading-tight">
                <span>{kitchen.name}</span>
                <small>{nearestArea(kitchen)}</small>
              </span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="stat-strip mb-7">
        <div className="stat-card">
          <div className="font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted">Live orders</div>
          <div className="stat-value mt-2">{stats.live}</div>
        </div>
        <div className="stat-card">
          <div className="font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted">Delivered today</div>
          <div className="stat-value mt-2">{stats.delivered}</div>
        </div>
        <div className="stat-card">
          <div className="font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted">Revenue today</div>
          <div className="stat-value mt-2">{inr(stats.revenue)}</div>
        </div>
        <div className="stat-card">
          <div className="font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted">Awaiting payment</div>
          <div className="stat-value mt-2">{stats.awaitingPayment}</div>
        </div>
      </div>

      {error && orders === null ? (
        <div className="card">
          <EmptyState icon="alert" title="Could not load the pass." body={error} action={<button type="button" className="btn btn-dark" onClick={() => void load()}>Try again</button>} />
        </div>
      ) : orders === null ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-64" />
          ))}
        </div>
      ) : scoped.length === 0 ? (
        <div className="card">
          <EmptyState
            icon="chef"
            title="The pass is quiet."
            body="No orders for this kitchen yet. Open the customer seat in another tab, place an order and pay — it will appear in New within three seconds."
          />
        </div>
      ) : (
        <>
          <div className="board">
            {COLUMNS.map((column) => {
              const list = byStatus.get(column.status) ?? [];
              return (
                <section key={column.status} className="board-col" aria-label={`${column.title} orders`}>
                  <div className="board-col-head">
                    <div className="flex items-center gap-2">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg" style={{ background: `${column.accent}1f`, color: column.accent }}>
                        <Icon name={column.icon} size={15} />
                      </span>
                      <div>
                        <div className="text-[13.5px] font-bold leading-none">{column.title}</div>
                        <div className="mt-1 text-[10.5px] text-muted">{column.hint}</div>
                      </div>
                    </div>
                    <span className="rounded-full bg-paper-2 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-ink">{list.length}</span>
                  </div>

                  <div className="min-h-[40px]">
                    <AnimatePresence mode="popLayout" initial={false}>
                      {list.map((order) => {
                        const paid = order.payment_status === "paid";
                        const working = busy === order.id;
                        return (
                          <motion.article
                            key={order.id}
                            layout
                            layoutId={order.id}
                            initial={{ opacity: 0, y: 10, scale: 0.98 }}
                            animate={{ opacity: 1, y: 0, scale: 1 }}
                            exit={{ opacity: 0, scale: 0.97 }}
                            transition={{ type: "spring", stiffness: 380, damping: 34 }}
                            className="ticket"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-muted">{shortId(order.id)}</span>
                              <span className="font-mono text-[10px] text-muted">{timeAgo(order.created_at, now)}</span>
                            </div>
                            <div className="mt-1.5 flex items-center justify-between gap-2">
                              <h3 className="font-display text-[20px] font-semibold leading-tight tracking-[-0.015em]">{order.customer.name}</h3>
                              <span className="font-mono text-[12px] font-semibold">{inr(order.total)}</span>
                            </div>
                            <div className="ticket-items">
                              {order.items.map((item, index) => (
                                <div key={`${item.name}-${index}`} className="flex justify-between gap-3">
                                  <span className="text-ink">
                                    <span className="mr-1.5 font-mono text-[11px] text-muted">{item.qty}×</span>
                                    {item.name}
                                  </span>
                                </div>
                              ))}
                            </div>

                            {!paid ? (
                              <div className="mb-2.5 flex items-center gap-2 rounded-lg bg-saffron-soft px-2.5 py-2 text-[11.5px] font-semibold text-[#85560f]">
                                <Icon name="clock" size={14} />
                                Awaiting payment — the customer pays on the tracking page.
                              </div>
                            ) : null}

                            {column.status === "PLACED" ? (
                              <button type="button" className="btn btn-primary btn-sm btn-block" disabled={!paid || working} onClick={() => void advance(order, "ACCEPTED")}>
                                {working ? <Spinner size={15} /> : <Icon name="check" size={15} />}
                                {paid ? "Accept order" : "Waiting for payment"}
                              </button>
                            ) : null}

                            {column.status === "ACCEPTED" ? (
                              <button type="button" className="btn btn-dark btn-sm btn-block" disabled={working} onClick={() => void advance(order, "READY")}>
                                {working ? <Spinner size={15} /> : <Icon name="package" size={15} />}
                                Mark ready for pickup
                              </button>
                            ) : null}

                            {column.status === "READY" ? (
                              <div className="flex items-center gap-2 rounded-lg bg-blue-soft px-2.5 py-2 text-[11.5px] font-semibold text-[#2c5a78]">
                                <Icon name="bike" size={14} />
                                {order.rider ? `${order.rider.name ?? "A rider"} is on the way to collect.` : "Packed. Dispatch is offering it to nearby riders."}
                              </div>
                            ) : null}

                            {column.status === "PICKED_UP" ? (
                              <div className="flex items-center gap-2 rounded-lg bg-basil-soft px-2.5 py-2 text-[11.5px] font-semibold text-basil-deep">
                                <Icon name="route" size={14} />
                                {order.rider ? `${order.rider.name ?? "Rider"} picked up · heading to ${order.delivery ? nearestArea(order.delivery) : "the door"}.` : "Picked up and on the road."}
                              </div>
                            ) : null}
                          </motion.article>
                        );
                      })}
                    </AnimatePresence>
                    {list.length === 0 ? <div className="rounded-xl border border-dashed border-line px-3 py-6 text-center text-[11.5px] text-muted">Nothing here.</div> : null}
                  </div>
                </section>
              );
            })}
          </div>

          {done.length > 0 ? (
            <section className="mt-8" aria-label="Recently finished">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="panel-title">Recently finished</h2>
                <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted">Last {done.length}</span>
              </div>
              <div className="card-flat divide-y divide-line overflow-hidden">
                {done.map((order) => (
                  <div key={order.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.12em] text-muted">{shortId(order.id)}</span>
                      <span className="text-[13.5px] font-semibold">{order.customer.name}</span>
                      <span className="hidden text-[12px] text-muted sm:inline">{order.items.map((item) => `${item.qty}× ${item.name}`).join(" · ")}</span>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-[12px] font-semibold">{inr(order.total)}</span>
                      <StatusPill status={order.status} size="sm" />
                      <span className="hidden font-mono text-[10px] text-muted sm:inline">{clock(order.created_at)}</span>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
