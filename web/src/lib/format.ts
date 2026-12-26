import type { OrderStatus, PaymentStatus } from "./types";

export function inr(value: number): string {
  const fractionDigits = Number.isInteger(value) ? 0 : 2;
  return `₹${value.toLocaleString("en-IN", { minimumFractionDigits: fractionDigits, maximumFractionDigits: 2 })}`;
}

export function shortId(id: string): string {
  return `#${id.slice(0, 6).toUpperCase()}`;
}

export function timeAgo(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "never";
  const diff = Math.max(0, now - new Date(iso).getTime());
  const sec = Math.round(diff / 1000);
  if (sec < 10) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${min % 60}m ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

export function clock(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
}

export function etaText(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return "—";
  if (seconds <= 0) return "now";
  if (seconds < 60) return "< 1 min";
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

export function mmss(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export type Tone = "tomato" | "basil" | "saffron" | "ink" | "muted" | "blue";

export const STATUS_META: Record<OrderStatus, { label: string; tone: Tone; blurb: string }> = {
  PLACED: { label: "Placed", tone: "saffron", blurb: "Waiting for the kitchen to accept" },
  ACCEPTED: { label: "Preparing", tone: "saffron", blurb: "The kitchen is cooking" },
  READY: { label: "Ready", tone: "blue", blurb: "Packed and waiting for a rider" },
  PICKED_UP: { label: "On the way", tone: "tomato", blurb: "Your rider is on the road" },
  DELIVERED: { label: "Delivered", tone: "basil", blurb: "Handed over at your door" },
  CANCELLED: { label: "Cancelled", tone: "muted", blurb: "This order was cancelled" },
};

export const PAYMENT_META: Record<PaymentStatus, { label: string; tone: Tone }> = {
  pending: { label: "Payment pending", tone: "saffron" },
  paid: { label: "Paid", tone: "basil" },
  failed: { label: "Payment failed", tone: "tomato" },
  refunded: { label: "Refunded", tone: "muted" },
};

export const ORDER_STEPS: Array<{ status: OrderStatus; label: string; hint: string }> = [
  { status: "PLACED", label: "Placed", hint: "Order received" },
  { status: "ACCEPTED", label: "Accepted", hint: "Kitchen cooking" },
  { status: "READY", label: "Ready", hint: "Packed for pickup" },
  { status: "PICKED_UP", label: "Picked up", hint: "Rider on the road" },
  { status: "DELIVERED", label: "Delivered", hint: "At your door" },
];

export function stepIndex(status: OrderStatus): number {
  if (status === "CANCELLED") return -1;
  return ORDER_STEPS.findIndex((step) => step.status === status);
}

const TIMELINE_LABELS: Record<string, string> = {
  order_placed: "Order placed",
  order_accepted: "Kitchen accepted",
  order_ready: "Food packed and ready",
  order_picked_up: "Rider picked up the order",
  order_delivered: "Delivered to your door",
  order_cancelled: "Order cancelled",
  offer_created: "Offer sent to a rider",
  offer_accepted: "Rider accepted the offer",
  rider_assigned: "Rider assigned",
  offer_expired: "Offer expired",
  payment_paid: "Payment settled",
  dispatch_ring_searched: "Dispatch searched the area",
  surge_applied: "Surge applied",
  jit_hold_scheduled: "Just-in-time dispatch scheduled",
  dispatch_retry_scheduled: "Dispatch retry scheduled",
  zombie_rider_revoked: "Silent rider revoked",
  order_at_risk: "Order flagged at risk",
  incident_opened: "Ops incident opened",
  incident_resolved: "Ops incident resolved",
  delivery_proof_recorded: "Delivery proof recorded",
  geo_mismatch_rejected: "Geo check rejected delivery",
  sla_credit_issued: "SLA credit issued",
  approval_created: "Approval requested",
  approval_executed: "Approval executed",
  approval_rejected: "Approval rejected",
  rider_heartbeat_lost: "Rider heartbeat lost",
  ai_tool_call: "Ops agent tool call",
  ai_policy_action: "Ops agent policy action",
};

export function timelineLabel(kind: string): string {
  return TIMELINE_LABELS[kind] ?? kind.replaceAll("_", " ");
}

export function greeting(date: Date = new Date()): string {
  const hour = date.getHours();
  if (hour < 5) return "Still up";
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}
