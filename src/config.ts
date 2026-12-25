import { z } from "zod";

/**
 * Shape of the runtime configuration, loaded once at startup.
 */
export type Config = {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  jwtSecret: string;
  webhookSecret: string;
  evalMode: boolean;
  offerTimeoutMs: number;
  presenceTtlSec: number;
  rateLimitGlobalMax: number;
  rateLimitWindowMs: number;
  // --- Autonomous Ops Edition (all additive, defaults keep old behaviour) ---
  dispatchInitialRadiusKm: number;
  dispatchMaxRadiusKm: number;
  dispatchRadiusStepKm: number;
  osrmUrl: string;
  osrmTimeoutMs: number;
  etaCacheTtlSec: number;
  testHooks: boolean;
  deliveryGeoRadiusM: number;
  deliveryGeoEnforce: boolean;
  approvalTtlSec: number;
  outboxPollMs: number;
  jitEnabled: boolean;
  returningLookaheadSec: number;
  returningMaxKm: number;
  h3Resolution: number;
  h3SurgeAlpha: number;
  zombieSweepMs: number;
  simEnabled: boolean;
  opsUiEnabled: boolean;
  llmApiKey: string;
  llmProvider: string;
  llmBaseUrl: string;
  llmModel: string;
};

const TRUE_VALUES = new Set(["true", "1", "yes", "on"]);
const FALSE_VALUES = new Set(["false", "0", "no", "off"]);

function envInt(def: number, min: number): z.ZodType<number> {
  return z.preprocess((value) => {
    if (value === undefined || value === "") return def;
    if (typeof value === "number") return value;
    return Number(String(value).trim());
  }, z.number().int().min(min));
}

function envFloat(def: number, min: number): z.ZodType<number> {
  return z.preprocess((value) => {
    if (value === undefined || value === "") return def;
    if (typeof value === "number") return value;
    return Number(String(value).trim());
  }, z.number().min(min));
}

function envBool(def: boolean): z.ZodType<boolean> {
  return z.preprocess((value) => {
    if (value === undefined || value === "") return def;
    if (typeof value === "boolean") return value;
    const normalized = String(value).trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) return true;
    if (FALSE_VALUES.has(normalized)) return false;
    return value;
  }, z.boolean());
}

const envSchema = z.object({
  PORT: envInt(3000, 1),
  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgres://postgres:postgres@localhost:5432/tomato"),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
  JWT_SECRET: z.string().min(1).default("dev-secret"),
  WEBHOOK_SECRET: z.string().min(1).default("whsec_aiopen_r2_test"),
  EVAL_MODE: envBool(false),
  OFFER_TIMEOUT_MS: envInt(30000, 1),
  PRESENCE_TTL_SEC: envInt(60, 1),
  RATE_LIMIT_GLOBAL_MAX: envInt(1000, 1),
  RATE_LIMIT_WINDOW_MS: envInt(60000, 1),
  // --- Autonomous Ops Edition ---
  DISPATCH_INITIAL_RADIUS_KM: envFloat(2, 0.1),
  DISPATCH_MAX_RADIUS_KM: envFloat(10, 0.1),
  DISPATCH_RADIUS_STEP_KM: envFloat(2, 0.1),
  OSRM_URL: z.string().default(""),
  OSRM_TIMEOUT_MS: envInt(1500, 100),
  ETA_CACHE_TTL_SEC: envInt(60, 1),
  TEST_HOOKS: envBool(false),
  DELIVERY_GEO_RADIUS_M: envInt(200, 1),
  DELIVERY_GEO_ENFORCE: envBool(false),
  APPROVAL_TTL_SEC: envInt(300, 1),
  OUTBOX_POLL_MS: envInt(500, 50),
  JIT_ENABLED: envBool(true),
  RETURNING_LOOKAHEAD_SEC: envInt(120, 0),
  RETURNING_MAX_KM: envFloat(1.5, 0),
  H3_RESOLUTION: envInt(8, 5),
  H3_SURGE_ALPHA: envFloat(0.5, 0),
  ZOMBIE_SWEEP_MS: envInt(5000, 1000),
  SIM_ENABLED: envBool(true),
  OPS_UI_ENABLED: envBool(true),
  LLM_API_KEY: z.string().default(""),
  LLM_PROVIDER: z.string().default(""),
  LLM_BASE_URL: z.string().default("https://api.openai.com/v1"),
  LLM_MODEL: z.string().default(""),
});

/**
 * Parse and validate configuration from a process-like environment object.
 * Missing values fall back to local-development defaults.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid configuration: ${details}`);
  }
  const value = parsed.data;
  // The default secret is public in the repo; in production it would let
  // anyone forge tokens. Fail at startup instead of running insecurely.
  if (env.NODE_ENV === "production" && value.JWT_SECRET === "dev-secret") {
    throw new Error(
      "Invalid configuration: JWT_SECRET must be a real secret in production (the dev-secret default is refused)",
    );
  }
  // Test hooks can force payment outcomes; they must never run in production.
  if (env.NODE_ENV === "production" && value.TEST_HOOKS) {
    throw new Error(
      "Invalid configuration: TEST_HOOKS is for isolated test environments and cannot run in production",
    );
  }
  if (value.H3_RESOLUTION > 12) {
    throw new Error("Invalid configuration: H3_RESOLUTION must be between 5 and 12");
  }
  return {
    port: value.PORT,
    databaseUrl: value.DATABASE_URL,
    redisUrl: value.REDIS_URL,
    jwtSecret: value.JWT_SECRET,
    webhookSecret: value.WEBHOOK_SECRET,
    evalMode: value.EVAL_MODE,
    offerTimeoutMs: value.OFFER_TIMEOUT_MS,
    presenceTtlSec: value.PRESENCE_TTL_SEC,
    rateLimitGlobalMax: value.RATE_LIMIT_GLOBAL_MAX,
    rateLimitWindowMs: value.RATE_LIMIT_WINDOW_MS,
    dispatchInitialRadiusKm: value.DISPATCH_INITIAL_RADIUS_KM,
    dispatchMaxRadiusKm: value.DISPATCH_MAX_RADIUS_KM,
    dispatchRadiusStepKm: value.DISPATCH_RADIUS_STEP_KM,
    osrmUrl: value.OSRM_URL,
    osrmTimeoutMs: value.OSRM_TIMEOUT_MS,
    etaCacheTtlSec: value.ETA_CACHE_TTL_SEC,
    testHooks: value.TEST_HOOKS,
    deliveryGeoRadiusM: value.DELIVERY_GEO_RADIUS_M,
    deliveryGeoEnforce: value.DELIVERY_GEO_ENFORCE,
    approvalTtlSec: value.APPROVAL_TTL_SEC,
    outboxPollMs: value.OUTBOX_POLL_MS,
    jitEnabled: value.JIT_ENABLED,
    returningLookaheadSec: value.RETURNING_LOOKAHEAD_SEC,
    returningMaxKm: value.RETURNING_MAX_KM,
    h3Resolution: value.H3_RESOLUTION,
    h3SurgeAlpha: value.H3_SURGE_ALPHA,
    zombieSweepMs: value.ZOMBIE_SWEEP_MS,
    simEnabled: value.SIM_ENABLED,
    opsUiEnabled: value.OPS_UI_ENABLED,
    llmApiKey: value.LLM_API_KEY,
    llmProvider: value.LLM_PROVIDER,
    llmBaseUrl: value.LLM_BASE_URL,
    llmModel: value.LLM_MODEL,
  };
}
