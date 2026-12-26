import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AnimatePresence, motion } from "motion/react";
import { Icon } from "../components/Icons";
import { EmptyState, PaymentPill, Skeleton, StatusPill } from "../components/ui";
import { api } from "../lib/api";
import { clock, inr, shortId, timeAgo } from "../lib/format";
import { useInterval, useNow } from "../lib/hooks";
import type { Order } from "../lib/types";

type Filter = "all" | "active" | "past";

const ACTIVE = new Set(["PLACED", "ACCEPTED", "READY", "PICKED_UP"]);

export function CustomerOrders() {
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const now = useNow(5000);

  const load = useCallback(async () => {
    try {
      const res = await api<{ orders: Order[] }>("/api/orders?limit=80");
      setOrders(res.orders);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load orders");
    }
  }, []);

  useInterval(() => void load(), 4000);

  // First load
  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const list = orders ?? [];
    if (filter === "active") return list.filter((order) => ACTIVE.has(order.status));
    if (filter === "past") return list.filter((order) => !ACTIVE.has(order.status));
    return list;
  }, [orders, filter]);

  const activeCount = (orders ?? []).filter((order) => ACTIVE.has(order.status)).length;

  return (
    <div>
      <div className="page-head">
        <div>
          <div className="eyebrow">Your receipts</div>
          <h1 className="page-title mt-2">
            My <em>orders.</em>
          </h1>
        </div>
        <Link to="/customer" className="btn btn-primary">
          <Icon name="plus" size={16} />
          Order dinner
        </Link>
      </div>

      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-1.5" role="tablist" aria-label="Filter orders">
          {(
            [
              { id: "all", label: "All" },
              { id: "active", label: `Active${activeCount > 0 ? ` · ${activeCount}` : ""}` },
              { id: "past", label: "Past" },
            ] as Array<{ id: Filter; label: string }>
          ).map((tab) => (
            <button key={tab.id} type="button" role="tab" aria-selected={filter === tab.id} className={`cat-tab ${filter === tab.id ? "cat-tab-active" : ""}`} onClick={() => setFilter(tab.id)}>
              {tab.label}
            </button>
          ))}
        </div>
        <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted">Refreshes every 4s</span>
      </div>

      {error && orders === null ? (
        <div className="card">
          <EmptyState icon="alert" title="Could not load your orders." body={error} action={<button type="button" className="btn btn-dark" onClick={() => void load()}>Try again</button>} />
        </div>
      ) : orders === null ? (
        <div className="space-y-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-28" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="card">
          <EmptyState
            icon="receipt"
            title={filter === "all" ? "No orders yet." : filter === "active" ? "Nothing on the road right now." : "No past orders yet."}
            body={filter === "all" ? "Your first dinner is one tap away. Pick a kitchen and we will handle the rest." : "Try another filter, or place a fresh order."}
            action={
              <Link to="/customer" className="btn btn-primary">
                <Icon name="bag" size={16} />
                Order dinner
              </Link>
            }
          />
        </div>
      ) : (
        <motion.ul layout className="space-y-3">
          <AnimatePresence initial={false}>
            {filtered.map((order) => (
              <motion.li key={order.id} layout initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.22 }}>
                <Link to={`/customer/orders/${order.id}`} className="group block rounded-[20px] border border-line bg-surface p-5 transition-all duration-200 hover:-translate-y-0.5 hover:border-line-strong hover:shadow-[0_22px_44px_-34px_rgba(23,19,15,0.45)]">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted">{shortId(order.id)}</span>
                        <StatusPill status={order.status} size="sm" />
                        {order.payment_status !== "paid" ? <PaymentPill status={order.payment_status} size="sm" /> : null}
                        {order.at_risk ? <span className="pill pill-tomato pill-sm">At risk</span> : null}
                      </div>
                      <h2 className="mt-2 font-display text-[24px] font-semibold leading-tight tracking-[-0.02em]">{order.restaurant.name}</h2>
                      <p className="mt-1 line-clamp-1 text-[13px] text-muted">
                        {order.items.map((item) => `${item.qty}× ${item.name}`).join(" · ") || "No items"}
                      </p>
                    </div>
                    <div className="flex items-center gap-4 sm:gap-6">
                      <div className="text-right">
                        <div className="font-display text-[24px] font-semibold leading-none tracking-[-0.02em]">{inr(order.total)}</div>
                        <div className="mt-1.5 text-[11.5px] text-muted">
                          {clock(order.created_at)} · {timeAgo(order.created_at, now)}
                        </div>
                      </div>
                      <span className="flex h-10 w-10 items-center justify-center rounded-full border border-line text-ink transition-colors group-hover:border-ink group-hover:bg-ink group-hover:text-paper">
                        <Icon name="arrow-right" size={16} />
                      </span>
                    </div>
                  </div>
                </Link>
              </motion.li>
            ))}
          </AnimatePresence>
        </motion.ul>
      )}
    </div>
  );
}
