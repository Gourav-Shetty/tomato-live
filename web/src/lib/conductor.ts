import { api, DEMO_ACCOUNTS } from "./api";
import { haversineKm, lerpPoint } from "./geo";
import type { MeContext, Offer, Order } from "./types";

/**
 * Demo conductor: drives the real API as the demo kitchen and demo rider so a
 * reviewer can watch one order go from PLACED to DELIVERED from the customer
 * screen alone. Every step is an ordinary contract call (pay, status, accept,
 * location ping); nothing is faked in the database.
 */

export type ConductorLog = (line: string) => void;

type RunOptions = {
  customerToken: string;
  signal?: AbortSignal;
  log: ConductorLog;
};

function abortError(): Error {
  const error = new Error("Demo stopped");
  error.name = "AbortError";
  return error;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

export async function runDemoConductor(orderId: string, opts: RunOptions): Promise<Order> {
  const { customerToken, signal, log } = opts;

  const getOrder = () => api<Order>(`/api/orders/${orderId}/detail`, { token: customerToken });
  const setStatus = (token: string, status: string) =>
    api<Order>(`/api/orders/${orderId}/status`, { method: "POST", token, body: { status } });

  let order = await getOrder();
  if (order.status === "DELIVERED") {
    log("This order is already delivered.");
    return order;
  }
  if (order.status === "CANCELLED") throw new Error("This order was cancelled.");

  const restaurantAuth = await api<{ token: string }>("/api/auth/login", {
    method: "POST",
    token: null,
    body: { email: DEMO_ACCOUNTS.restaurant.email, password: DEMO_ACCOUNTS.restaurant.password },
  });
  const riderAuth = await api<{ token: string }>("/api/auth/login", {
    method: "POST",
    token: null,
    body: { email: DEMO_ACCOUNTS.rider.email, password: DEMO_ACCOUNTS.rider.password },
  });
  const riderCtx = await api<MeContext>("/api/me/context", { token: riderAuth.token });
  const riderId = riderCtx.rider?.id;
  if (!riderId) throw new Error("The demo rider profile is missing. Run `npm run seed` first.");

  const ping = (lat: number, lng: number) =>
    api<{ ok: true }>(`/api/riders/${riderId}/location`, { method: "POST", token: riderAuth.token, body: { lat, lng } });

  // 1. Payment gate
  if (order.payment_status !== "paid") {
    log("Settling payment through the payment ledger…");
    await api(`/api/orders/${orderId}/pay`, { method: "POST", token: customerToken, body: { outcome: "paid" } });
    log("Payment settled. The kitchen can accept now.");
    order = await getOrder();
  }

  // 2. Kitchen accepts
  if (order.status === "PLACED") {
    checkAborted(signal);
    log("Kitchen accepts the order.");
    await setStatus(restaurantAuth.token, "ACCEPTED");
    order = await getOrder();
  }

  // 3. Kitchen packs and marks ready
  if (order.status === "ACCEPTED") {
    checkAborted(signal);
    log("Kitchen packs the order and marks it ready.");
    await setStatus(restaurantAuth.token, "READY");
    order = await getOrder();
  }

  // 4. Rider goes online at the kitchen and accepts the offer
  if (order.status === "READY") {
    if (order.rider !== null && order.rider.id !== riderId) {
      throw new Error("Another rider already has this order. Finish it from the Rider console, or place a fresh order.");
    }
    await ping(order.restaurant.lat, order.restaurant.lng);
    log("Rider is online at the kitchen. Dispatch is looking for a match…");

    if (order.rider === null) {
      let accepted = false;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        checkAborted(signal);
        if (attempt > 0 && attempt % 5 === 0) await ping(order.restaurant.lat, order.restaurant.lng);
        const board = await api<{ offers: Offer[] }>(`/api/riders/${riderId}/offer-board`, { token: riderAuth.token });
        const offer = board.offers.find((entry) => entry.order_id === orderId);
        if (offer) {
          await api(`/api/riders/${riderId}/offers/${offer.offer_id}/accept`, { method: "POST", token: riderAuth.token });
          log("Rider accepted the offer. One offer, one winner.");
          accepted = true;
          break;
        }
        await sleep(1000, signal);
      }
      if (!accepted) {
        throw new Error("No offer reached the demo rider. The rider may be at capacity — finish an active delivery in the Rider console, then try again.");
      }
      order = await getOrder();
    }
  }

  // 5. Pickup
  if (order.status === "READY") {
    checkAborted(signal);
    await ping(order.restaurant.lat, order.restaurant.lng);
    await sleep(450, signal);
    log("Rider picks up the order.");
    await setStatus(riderAuth.token, "PICKED_UP");
    order = await getOrder();
  }

  // 6. Ride to the door, pinging GPS the whole way
  if (order.status === "PICKED_UP") {
    const from = { lat: order.restaurant.lat, lng: order.restaurant.lng };
    const to = order.delivery ?? from;
    const steps = 14;
    log("Rider is on the road. Watch the map.");
    for (let step = 1; step <= steps; step += 1) {
      checkAborted(signal);
      await sleep(650, signal);
      const point = lerpPoint(from, to, step / steps);
      await ping(point.lat, point.lng);
      if (step % 4 === 0 || step === steps) {
        const meters = Math.round(haversineKm(point, to) * 1000);
        log(meters <= 5 ? "Rider is at your door." : `Rider is ${meters} m from your door.`);
      }
    }
    checkAborted(signal);
    await sleep(400, signal);
    log("Handing over the order and recording geo proof…");
    await setStatus(riderAuth.token, "DELIVERED");
    log("Delivered. Proof recorded.");
    order = await getOrder();
  }

  return order;
}
