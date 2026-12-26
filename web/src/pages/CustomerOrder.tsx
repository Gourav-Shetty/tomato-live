import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "motion/react";
import { Icon } from "../components/Icons";
import { EmptyState, ErrorNote, Skeleton, Spinner } from "../components/ui";
import { api } from "../lib/api";
import { inr, greeting } from "../lib/format";
import { DELIVERY_SPOTS, nearestArea } from "../lib/geo";
import { useAuth } from "../state/auth";
import { useToast } from "../state/toast";
import type { MenuItem, Order, Restaurant } from "../lib/types";

type Carts = Record<string, Record<string, number>>;

const CART_KEY = "tomato_carts_v1";

function loadCarts(): Carts {
  try {
    const raw = localStorage.getItem(CART_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Carts) : {};
  } catch {
    return {};
  }
}

const PROMISED_OPTIONS = [
  { id: "asap", label: "As soon as possible", minutes: 0 },
  { id: "30", label: "In about 30 minutes", minutes: 30 },
  { id: "45", label: "In about 45 minutes", minutes: 45 },
  { id: "60", label: "In about 1 hour", minutes: 60 },
];

export function CustomerOrder() {
  const { user } = useAuth();
  const { toast } = useToast();
  const navigate = useNavigate();

  const [restaurants, setRestaurants] = useState<Restaurant[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [kitchenId, setKitchenId] = useState<string | null>(null);
  const [category, setCategory] = useState("All");
  const [carts, setCarts] = useState<Carts>(() => loadCarts());
  const [spotId, setSpotId] = useState(DELIVERY_SPOTS[0].id);
  const [promised, setPromised] = useState("asap");
  const [placing, setPlacing] = useState(false);
  const [placeError, setPlaceError] = useState<string | null>(null);
  const idemRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api<{ restaurants: Restaurant[] }>("/api/restaurants");
        if (cancelled) return;
        setRestaurants(res.restaurants);
        const firstWithMenu = res.restaurants.find((r) => r.menu.length > 0) ?? res.restaurants[0];
        setKitchenId(firstWithMenu?.id ?? null);
      } catch (error) {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : "Could not load kitchens");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(CART_KEY, JSON.stringify(carts));
    } catch {
      // Storage is a convenience; the in-memory cart still works.
    }
  }, [carts]);

  const kitchen = restaurants.find((r) => r.id === kitchenId) ?? null;
  const cart = kitchenId ? carts[kitchenId] ?? {} : {};
  const spot = DELIVERY_SPOTS.find((s) => s.id === spotId) ?? DELIVERY_SPOTS[0];

  const categories = useMemo(() => {
    if (!kitchen) return ["All"];
    return ["All", ...Array.from(new Set(kitchen.menu.map((item) => item.category)))];
  }, [kitchen]);

  const visibleMenu = useMemo(() => {
    if (!kitchen) return [];
    return category === "All" ? kitchen.menu : kitchen.menu.filter((item) => item.category === category);
  }, [kitchen, category]);

  const lines = useMemo(() => {
    if (!kitchen) return [];
    return kitchen.menu
      .filter((item) => (cart[item.id] ?? 0) > 0)
      .map((item) => ({ item, qty: cart[item.id] }));
  }, [kitchen, cart]);

  const itemCount = lines.reduce((sum, line) => sum + line.qty, 0);
  const subtotal = lines.reduce((sum, line) => sum + line.qty * line.item.price, 0);

  useEffect(() => {
    idemRef.current = null;
    setPlaceError(null);
  }, [kitchenId, spotId, promised, carts]);

  function setQty(item: MenuItem, qty: number) {
    if (!kitchenId) return;
    setCarts((current) => {
      const nextKitchen = { ...(current[kitchenId] ?? {}) };
      if (qty <= 0) delete nextKitchen[item.id];
      else nextKitchen[item.id] = Math.min(20, qty);
      return { ...current, [kitchenId]: nextKitchen };
    });
  }

  async function placeOrder() {
    if (!kitchen || lines.length === 0 || placing) return;
    setPlacing(true);
    setPlaceError(null);
    if (idemRef.current === null) {
      idemRef.current = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `order-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
    const promisedMinutes = PROMISED_OPTIONS.find((option) => option.id === promised)?.minutes ?? 0;
    const body: Record<string, unknown> = {
      restaurant_id: kitchen.id,
      items: lines.map((line) => ({ name: line.item.name, qty: line.qty, unit_price: line.item.price })),
      delivery: { lat: spot.lat, lng: spot.lng },
    };
    if (promisedMinutes > 0) body.promised_at = new Date(Date.now() + promisedMinutes * 60_000).toISOString();

    try {
      const order = await api<Order>("/api/orders", {
        method: "POST",
        body,
        headers: { "Idempotency-Key": idemRef.current },
      });
      idemRef.current = null;
      setCarts((current) => ({ ...current, [kitchen.id]: {} }));
      toast("Order placed. The kitchen has it.", "ok");
      navigate(`/customer/orders/${order.id}`);
    } catch (error) {
      setPlaceError(error instanceof Error ? error.message : "Could not place the order");
    } finally {
      setPlacing(false);
    }
  }

  return (
    <div className="pb-20 lg:pb-0">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            {greeting()}, {(user?.name ?? "friend").split(" ")[0]}
          </div>
          <h1 className="page-title mt-2">
            What's cooking <em>tonight?</em>
          </h1>
        </div>
        <div className="hidden items-center gap-2 rounded-full border border-line bg-surface px-4 py-2 text-[12px] text-muted sm:flex">
          <Icon name="pin" size={15} className="text-tomato" />
          Delivering around {nearestArea(spot)}
        </div>
      </div>

      {loading ? (
        <div className="space-y-5">
          <div className="flex gap-2">
            <Skeleton className="h-12 w-44" />
            <Skeleton className="h-12 w-44" />
            <Skeleton className="h-12 w-44" />
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-40" />
            ))}
          </div>
        </div>
      ) : loadError ? (
        <div className="card">
          <EmptyState icon="alert" title="The kitchens are not answering." body={loadError} action={<button type="button" className="btn btn-dark" onClick={() => window.location.reload()}>Try again</button>} />
        </div>
      ) : restaurants.length === 0 ? (
        <div className="card">
          <EmptyState icon="store" title="No kitchens on the map yet." body="Run `npm run seed` and `npm run seed:demo` against the API database, then refresh this page." />
        </div>
      ) : (
        <>
          <div className="kitchen-rail" role="tablist" aria-label="Choose a kitchen">
            {restaurants.map((r) => {
              const active = r.id === kitchenId;
              const count = Object.values(carts[r.id] ?? {}).reduce((sum, qty) => sum + qty, 0);
              return (
                <button
                  key={r.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`kitchen-pill ${active ? "kitchen-pill-active" : ""}`}
                  onClick={() => {
                    setKitchenId(r.id);
                    setCategory("All");
                  }}
                >
                  <Icon name="store" size={16} />
                  <span className="flex flex-col items-start leading-tight">
                    <span>{r.name}</span>
                    <small>{nearestArea(r)} · {r.menu.length} dishes</small>
                  </span>
                  {count > 0 ? <span className={`ml-1 rounded-full px-1.5 py-0.5 font-mono text-[10px] ${active ? "bg-paper text-ink" : "bg-tomato text-paper"}`}>{count}</span> : null}
                </button>
              );
            })}
          </div>

          <div className="mt-7 grid grid-cols-1 gap-7 lg:grid-cols-[minmax(0,1fr)_360px]">
            <div>
              {kitchen && kitchen.menu.length === 0 ? (
                <div className="card">
                  <EmptyState icon="chef" title="This kitchen has not published a menu." body="Run `npm run seed:demo` to load the demo menus, or pick another kitchen above." />
                </div>
              ) : (
                <>
                  <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Menu categories">
                      {categories.map((cat) => (
                        <button key={cat} type="button" role="tab" aria-selected={category === cat} className={`cat-tab ${category === cat ? "cat-tab-active" : ""}`} onClick={() => setCategory(cat)}>
                          {cat}
                        </button>
                      ))}
                    </div>
                    <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted">{visibleMenu.length} dishes</span>
                  </div>

                  <motion.div layout className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <AnimatePresence mode="popLayout">
                      {visibleMenu.map((item) => {
                        const qty = cart[item.id] ?? 0;
                        return (
                          <motion.article
                            key={item.id}
                            layout
                            initial={{ opacity: 0, y: 10 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, scale: 0.97 }}
                            transition={{ duration: 0.22 }}
                            className="dish-card"
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="flex items-start gap-2.5">
                                <span className={`veg-mark mt-1 ${item.veg ? "" : "veg-mark-nonveg"}`} title={item.veg ? "Vegetarian" : "Non-vegetarian"} aria-label={item.veg ? "Vegetarian" : "Non-vegetarian"} />
                                <div>
                                  <h3 className="font-display text-[21px] font-semibold leading-tight tracking-[-0.015em]">{item.name}</h3>
                                  <p className="mt-1 text-[12.5px] leading-relaxed text-muted">{item.description}</p>
                                </div>
                              </div>
                              <span className="shrink-0 font-mono text-[12.5px] font-semibold text-ink">{inr(item.price)}</span>
                            </div>

                            <div className="mt-auto flex items-center justify-between pt-2">
                              <span className="font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted">{item.category}</span>
                              {qty === 0 ? (
                                <button type="button" className="btn btn-dark btn-sm" onClick={() => setQty(item, 1)}>
                                  <Icon name="plus" size={14} />
                                  Add
                                </button>
                              ) : (
                                <div className="qty-control" role="group" aria-label={`Quantity for ${item.name}`}>
                                  <button type="button" className="qty-btn" aria-label={`Remove one ${item.name}`} onClick={() => setQty(item, qty - 1)}>
                                    <Icon name="minus" size={15} />
                                  </button>
                                  <span className="w-7 text-center font-mono text-[12.5px] font-semibold" aria-live="polite">
                                    {qty}
                                  </span>
                                  <button type="button" className="qty-btn qty-btn-add" aria-label={`Add one ${item.name}`} onClick={() => setQty(item, qty + 1)}>
                                    <Icon name="plus" size={15} />
                                  </button>
                                </div>
                              )}
                            </div>
                          </motion.article>
                        );
                      })}
                    </AnimatePresence>
                  </motion.div>
                </>
              )}
            </div>

            <aside id="cart" className="cart-panel scroll-mt-24" aria-label="Your bag">
              <div className="flex items-center justify-between">
                <h2 className="panel-title">Your bag</h2>
                <span className="pill pill-muted pill-sm">{itemCount} {itemCount === 1 ? "item" : "items"}</span>
              </div>
              {kitchen ? (
                <p className="mt-1 text-[12.5px] text-muted">
                  from <strong className="font-semibold text-ink">{kitchen.name}</strong> · {nearestArea(kitchen)}
                </p>
              ) : null}

              {lines.length === 0 ? (
                <div className="mt-4 rounded-2xl border border-dashed border-line-strong bg-paper/50 px-4 py-8 text-center">
                  <span className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-paper-2 text-tomato-deep">
                    <Icon name="bag" size={22} />
                  </span>
                  <p className="font-display text-[20px] font-semibold leading-tight">Your bag is empty.</p>
                  <p className="mx-auto mt-1 max-w-[26ch] text-[12.5px] leading-relaxed text-muted">Add a dosa, a coffee, or both. The kitchen is right there.</p>
                </div>
              ) : (
                <>
                  <div className="mt-4">
                    {lines.map((line) => (
                      <div key={line.item.id} className="cart-line">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className={`veg-mark ${line.item.veg ? "" : "veg-mark-nonveg"}`} aria-hidden="true" />
                            <span className="truncate text-[13.5px] font-semibold">{line.item.name}</span>
                          </div>
                          <div className="mt-1.5 flex items-center gap-2">
                            <div className="qty-control" role="group" aria-label={`Quantity for ${line.item.name}`}>
                              <button type="button" className="qty-btn !h-7 !w-7" aria-label={`Remove one ${line.item.name}`} onClick={() => setQty(line.item, line.qty - 1)}>
                                <Icon name="minus" size={13} />
                              </button>
                              <span className="w-6 text-center font-mono text-[11.5px] font-semibold">{line.qty}</span>
                              <button type="button" className="qty-btn !h-7 !w-7" aria-label={`Add one ${line.item.name}`} onClick={() => setQty(line.item, line.qty + 1)}>
                                <Icon name="plus" size={13} />
                              </button>
                            </div>
                            <span className="font-mono text-[10.5px] text-muted">{inr(line.item.price)} each</span>
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-[12.5px] font-semibold">{inr(line.item.price * line.qty)}</span>
                      </div>
                    ))}
                  </div>

                  <div className="mt-4 space-y-3">
                    <div>
                      <label className="field-label" htmlFor="deliver-to">
                        Deliver to
                      </label>
                      <select id="deliver-to" className="select" value={spotId} onChange={(event) => setSpotId(event.target.value)}>
                        {DELIVERY_SPOTS.map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.label} · {option.address}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="field-label" htmlFor="promised">
                        When
                      </label>
                      <select id="promised" className="select" value={promised} onChange={(event) => setPromised(event.target.value)}>
                        {PROMISED_OPTIONS.map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                      {promised !== "asap" ? (
                        <p className="mt-1.5 text-[11.5px] leading-relaxed text-muted">A just-in-time hold keeps the rider from arriving before the food is packed.</p>
                      ) : null}
                    </div>
                  </div>

                  <div className="mt-5 space-y-1.5 border-t border-line pt-4 text-[13px]">
                    <div className="flex justify-between text-muted">
                      <span>Subtotal</span>
                      <span className="font-mono text-ink">{inr(subtotal)}</span>
                    </div>
                    <div className="flex justify-between text-muted">
                      <span>Delivery</span>
                      <span className="font-mono text-basil-deep">Free</span>
                    </div>
                    <div className="flex items-baseline justify-between pt-2">
                      <span className="font-semibold text-ink">Total</span>
                      <span className="font-display text-[28px] font-semibold leading-none tracking-[-0.02em]">{inr(subtotal)}</span>
                    </div>
                  </div>

                  {placeError ? (
                    <div className="mt-3">
                      <ErrorNote>{placeError}</ErrorNote>
                    </div>
                  ) : null}

                  <button type="button" className="btn btn-primary btn-lg btn-block mt-4" onClick={() => void placeOrder()} disabled={placing}>
                    {placing ? <Spinner size={17} /> : <Icon name="bag" size={17} />}
                    {placing ? "Sending to the kitchen…" : `Place order · ${inr(subtotal)}`}
                  </button>
                  <p className="mt-3 text-center text-[11.5px] leading-relaxed text-muted">
                    You will pay on the tracking page. Demo checkout settles through the real payment ledger.
                  </p>
                </>
              )}
            </aside>
          </div>

          {itemCount > 0 ? (
            <div className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface/95 px-4 py-3 backdrop-blur-md lg:hidden" style={{ paddingBottom: "max(12px, env(safe-area-inset-bottom))" }}>
              <div className="mx-auto flex max-w-[640px] items-center gap-3">
                <div className="flex-1">
                  <div className="font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted">{itemCount} items</div>
                  <div className="font-display text-[22px] font-semibold leading-none">{inr(subtotal)}</div>
                </div>
                <button type="button" className="btn btn-dark" onClick={() => document.getElementById("cart")?.scrollIntoView({ behavior: "smooth", block: "start" })}>
                  Review bag
                  <Icon name="arrow-right" size={15} />
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
