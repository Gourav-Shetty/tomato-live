export type Role = "customer" | "restaurant" | "rider" | "admin";

export type User = { id: string; email: string; role: Role; name: string };

export type MenuItem = {
  id: string;
  name: string;
  description: string;
  price: number;
  price_cents: number;
  category: string;
  veg: boolean;
};

export type Restaurant = {
  id: string;
  name: string;
  lat: number;
  lng: number;
  is_mine?: boolean;
  menu: MenuItem[];
};

export type OrderStatus = "PLACED" | "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED";
export type PaymentStatus = "pending" | "paid" | "failed" | "refunded";

export type OrderItem = { name: string; qty: number; unit_price: number };

export type Order = {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  total_cents: number;
  currency: "INR";
  items: OrderItem[];
  restaurant: { id: string; name: string; lat: number; lng: number };
  customer: { id: string; name: string };
  rider: { id: string; name: string | null } | null;
  delivery: { lat: number; lng: number } | null;
  created_at: string;
  promised_at: string | null;
  at_risk: boolean;
};

export type Offer = {
  offer_id: string;
  order_id: string;
  expires_at: string;
  offered_at: string;
  status: OrderStatus;
  total: number;
  total_cents: number;
  currency: "INR";
  items: OrderItem[];
  restaurant: { id: string; name: string; lat: number; lng: number };
  delivery: { lat: number; lng: number } | null;
  pickup_distance_km: number | null;
  drop_distance_km: number | null;
};

export type MeContext = {
  user: User;
  rider: { id: string; capacity: number; status: string; online: boolean } | null;
  restaurants: Array<{ id: string; name: string; lat: number; lng: number }>;
};

export type EtaBreakdown = {
  o2a_seconds: number;
  fm_seconds: number;
  wt_seconds: number;
  lm_seconds: number;
  total_seconds: number | null;
  source: "haversine" | "osrm";
};

export type RiderSummary = {
  id: string;
  name: string | null;
  online: boolean;
  lat: number | null;
  lng: number | null;
  at: string | null;
};

export type Snapshot = {
  order_id: string;
  status: OrderStatus;
  rider: RiderSummary | null;
  eta_seconds: number | null;
  eta_breakdown: EtaBreakdown | null;
};

export type TimelineEvent = { at: string; kind: string; [key: string]: unknown };

export type Proof = {
  id: string;
  order_id: string;
  delivery_id: string | null;
  rider_id: string;
  lat: number | null;
  lng: number | null;
  distance_m: number | null;
  geo_match: boolean;
  radius_m: number;
  flags: Record<string, boolean>;
  captured_at: string;
};

export type SupportAnswer = {
  answer: string;
  order_id: string | null;
  tools_used: string[];
  grounded: true;
};

export type OpsHex = {
  cell: string;
  center: { lat: number; lng: number };
  boundary: Array<{ lat: number; lng: number }>;
  demand: number;
  supply: number;
  surge: number;
};

export type OpsState = {
  generated_at: string;
  centre: { lat: number; lng: number };
  centre_cell: string;
  hexes: OpsHex[];
  riders: Array<{ id: string; name: string; lat: number | null; lng: number | null; online: boolean; active: number }>;
  orders: Array<{
    id: string;
    status: OrderStatus;
    payment_status: PaymentStatus;
    total_cents: number;
    rider_id: string | null;
    at_risk: boolean;
    delivery_lat: number | null;
    delivery_lng: number | null;
    restaurant_lat: number;
    restaurant_lng: number;
    created_at: string;
  }>;
  invariants: {
    double_assignments: number;
    capacity_violations: number;
    pending_offers: number;
    open_incidents: number;
    pending_approvals: number;
    ok: boolean;
  };
  sim: {
    running: boolean;
    started_at: string | null;
    duration_sec: number | null;
    riders: number;
    orders_target: number;
    orders_created: number;
    orders_ready: number;
    orders_assigned: number;
    orders_delivered: number;
  };
};

export type AgentAnswer = {
  answer: string;
  order_id: string | null;
  tool_calls: Array<{ tool: string; args: Record<string, unknown>; ok: boolean; summary: string }>;
  citations: Array<{ tool: string; evidence: unknown }>;
  policy_actions: Array<{ action: string; executed: boolean; detail: string }>;
  hitl_tickets: Array<{ approval_id: string; status: string }>;
  grounded: true;
};

export type Approval = {
  approval_id: string;
  action: string;
  order_id: string;
  status: string;
  before_state: unknown;
  after_state: unknown;
  reason: string | null;
  created_at: string;
  expires_at: string;
};

export type DiagnoseResult = {
  order_id: string;
  generated_at: string;
  findings: Array<{ leg: string; status: string; elapsed_ms: number; evidence: unknown }>;
  summary: string;
  optional_available: boolean;
  unavailable: string[];
  execution_metrics: { parallel_tasks: number; wall_ms: number; serial_estimate_ms: number; speedup_ratio: number };
};
