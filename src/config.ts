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
  };
}
