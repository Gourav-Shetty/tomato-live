import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Queue, Worker } from "bullmq";
import type { Pool } from "pg";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import {
  createDispatchQueue,
  createOfferTimeoutQueue,
  enqueueDispatch,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "../../src/modules/dispatch/queue.js";
import { createDispatchWorker } from "../../src/modules/dispatch/worker.js";
import { createOfferTimeoutWorker } from "../../src/modules/dispatch/timeoutService.js";
import { startDispatchReconciler } from "../../src/modules/dispatch/reconciler.js";
import { startOfflineSweeper } from "../../src/modules/riders/offlineSweeper.js";
import { setDispatchOnReady } from "../../src/modules/orders/statusService.js";
import {
  MIGRATIONS_DIR,
  ensureDatabase,
  flushTestRedis,
  testDatabaseUrl,
  testRedisUrl,
} from "../helpers/stores.js";

/**
 * End-to-end smoke test for the dispatch simulator.
 *
 * Starts the full backend stack in this process on an ephemeral port (the API
 * plus the dispatch worker, offer-timeout worker, offline sweeper and
 * reconciler, wired exactly like `src/server.ts`), then runs
 * `scripts/simulate.ts` as a child process with small counts. The simulator is
 * a CLI, so this exercises its real process contract: exit code and output.
 */
const TEST_DATABASE_URL = testDatabaseUrl("_simulate");
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SIMULATE_SCRIPT = path.join(REPO_ROOT, "scripts", "simulate.ts");

let app: FastifyInstance;
let setupPool: Pool;
let dispatchQueue: Queue<DispatchJobData>;
let offerTimeoutQueue: Queue<OfferTimeoutJobData>;
let dispatchWorker: Worker<DispatchJobData>;
let offerTimeoutWorker: Worker<OfferTimeoutJobData>;
let stopReconciler: () => void;
let stopSweeper: () => void;
let origin: string;

type RunResult = { code: number | null; stdout: string; stderr: string };

/** Run the simulator CLI as a child process and collect everything it says. */
function runSimulator(args: string[], env: Record<string, string>): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", SIMULATE_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

beforeAll(async () => {
  await ensureDatabase(TEST_DATABASE_URL);
  setupPool = createPool(TEST_DATABASE_URL);
  await setupPool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await setupPool.query("CREATE SCHEMA public");
  await runMigrations(setupPool, MIGRATIONS_DIR);

  const redisUrl = testRedisUrl();
  const config = loadConfig({
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: redisUrl,
    JWT_SECRET: "simulate-test-secret",
    EVAL_MODE: "true",
  });
  dispatchQueue = createDispatchQueue(redisUrl);
  offerTimeoutQueue = createOfferTimeoutQueue(redisUrl);
  app = await buildApp(config, { offerTimeoutQueue });

  // Same wiring as src/server.ts, because the simulator needs the real
  // dispatch pipeline behind the API, not just the routes.
  await flushTestRedis(app.redis);
  stopSweeper = startOfflineSweeper({ redis: app.redis, db: app.db });
  dispatchWorker = createDispatchWorker({
    db: app.db,
    redis: app.redis,
    dispatchQueue,
    offerTimeoutQueue,
    offerTimeoutMs: config.offerTimeoutMs,
    redisUrl,
  });
  offerTimeoutWorker = createOfferTimeoutWorker({
    db: app.db,
    redis: app.redis,
    dispatchQueue,
    redisUrl,
  });
  setDispatchOnReady(async (orderId) => {
    await enqueueDispatch(dispatchQueue, orderId);
  });
  stopReconciler = startDispatchReconciler({ db: app.db, dispatchQueue });

  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the app to listen on a TCP address");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  setDispatchOnReady(async () => {});
  stopReconciler?.();
  stopSweeper?.();
  await offerTimeoutWorker?.close();
  await dispatchWorker?.close();
  await dispatchQueue?.close();
  await offerTimeoutQueue?.close();
  if (app) {
    try {
      await flushTestRedis(app.redis);
    } catch {
      // Redis already gone; app.close still cleans up below.
    }
    await app.close();
  }
  await setupPool?.end();
});

describe("scripts/simulate.ts", () => {
  it("runs a small simulation with no double assignments", async () => {
    const result = await runSimulator(
      ["--base-url", origin, "--orders", "20", "--riders", "5", "--duration", "10"],
      // The DB URL lets the simulator run its authoritative Postgres checks.
      { DATABASE_URL: TEST_DATABASE_URL, WEBHOOK_SECRET: "whsec_aiopen_r2_test" },
    );
    // On failure the whole output is the diagnosis, so it goes in the message.
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code, output).toBe(0);
    expect(result.stdout).toContain("double_assignments: 0");
    expect(result.stdout).toContain("capacity_violations: 0");

    const summaryLine = result.stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith("SIMULATION_SUMMARY "));
    if (summaryLine === undefined) throw new Error(`no SIMULATION_SUMMARY line in\n${output}`);
    const summary = JSON.parse(summaryLine.slice("SIMULATION_SUMMARY ".length)) as {
      ok: boolean;
      capacity_violations: number;
    };
    expect(summary.ok).toBe(true);
    expect(summary.capacity_violations).toBe(0);
  }, 180_000);
});
