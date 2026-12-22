import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { hashPassword, verifyPassword } from "../../src/auth/password.js";
import { requireRole, signToken } from "../../src/auth/guards.js";
import { DEMO_ACCOUNTS, seedDemoLogins } from "../../scripts/seed.js";

/**
 * Auth integration test.
 *
 * Runs against its own database (the TEST_DATABASE_URL database with an
 * `_auth` suffix) so it can reset its schema without racing the schema test.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_auth`;
  return url.toString();
})();

const MIGRATIONS_DIR = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));

let app: FastifyInstance;
let setupPool: Pool;

function databaseName(databaseUrl: string): string {
  const name = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ""));
  if (!name) throw new Error(`No database name in ${databaseUrl}`);
  return name;
}

/** Connect to the maintenance database and CREATE DATABASE when missing. */
async function ensureDatabase(databaseUrl: string): Promise<void> {
  const adminUrl = new URL(databaseUrl);
  const name = databaseName(databaseUrl);
  adminUrl.pathname = "/postgres";
  const admin = createPool(adminUrl.toString());
  try {
    const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (existing.rowCount === 0) {
      const quoted = name.replaceAll('"', '""');
      await admin.query(`CREATE DATABASE "${quoted}"`);
    }
  } finally {
    await admin.end();
  }
}

const uniqueEmail = (): string => `auth-${randomUUID()}@example.test`;

async function insertUser(role: string, password = "Secret123!"): Promise<string> {
  const id = randomUUID();
  await app.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, uniqueEmail(), await hashPassword(password), role, `Test ${role}`],
  );
  return id;
}

beforeAll(async () => {
  setupPool = createPool(TEST_DATABASE_URL);
  await ensureDatabase(TEST_DATABASE_URL);
  await setupPool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await setupPool.query("CREATE SCHEMA public");
  await runMigrations(setupPool, MIGRATIONS_DIR);

  app = await buildApp(
    loadConfig({ DATABASE_URL: TEST_DATABASE_URL, JWT_SECRET: "auth-test-secret" }),
  );
  // Test-only route: proves requireRole rejects the wrong role with FORBIDDEN.
  // Never registered in production code.
  app.get(
    "/__test/admin-only",
    { preHandler: [app.authenticate, requireRole("admin")] },
    async () => ({ ok: true }),
  );
});

afterAll(async () => {
  await app?.close();
  await setupPool?.end();
});

describe("password hashing", () => {
  it("round-trips a scrypt hash and rejects wrong or malformed ones", async () => {
    const hash = await hashPassword("Secret123!");
    expect(hash).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    // A fresh salt makes every hash of the same password different.
    expect(await hashPassword("Secret123!")).not.toBe(hash);

    await expect(verifyPassword("Secret123!", hash)).resolves.toBe(true);
    await expect(verifyPassword("Wrong123!", hash)).resolves.toBe(false);
    await expect(verifyPassword("Secret123!", "not-a-hash")).resolves.toBe(false);
    await expect(verifyPassword("Secret123!", "scrypt$zz$zz")).resolves.toBe(false);
  });
});

describe("auth", () => {
  it("registers, logs in and returns me", async () => {
    const email = uniqueEmail();
    const register = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email, password: "Secret123!", name: "A" },
    });
    expect(register.statusCode).toBe(200);
    expect(register.json().user).toEqual({ id: expect.any(String), role: "customer", email });

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email, password: "Secret123!" },
    });
    expect(login.statusCode).toBe(200);
    const { token, user } = login.json();
    expect(user).toEqual({ id: register.json().user.id, role: "customer", email });

    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.role).toBe("customer");
    expect(me.json().user.id).toBe(register.json().user.id);

    // Claims carry the user id and role, and the token lives ~7 days.
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({ sub: user.id, role: "customer" });
    expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000) + 6 * 24 * 3600);
  });

  it("rejects a wrong password with 401", async () => {
    const email = uniqueEmail();
    await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email, password: "Secret123!", name: "A" },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email, password: "Wrong123!" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
  });

  it("ignores a privileged role on self-registration", async () => {
    const email = uniqueEmail();
    const register = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email, password: "Secret123!", name: "A", role: "admin" },
    });
    expect(register.statusCode).toBe(200);
    expect(register.json().user.role).toBe("customer");

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email, password: "Secret123!" },
    });
    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${login.json().token}` },
    });
    expect(me.json().user.role).toBe("customer");
  });

  it("rejects a duplicate email with 409", async () => {
    const email = uniqueEmail();
    const payload = { email, password: "Secret123!", name: "A" };
    const first = await app.inject({ method: "POST", url: "/api/auth/register", payload });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({ method: "POST", url: "/api/auth/register", payload });
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe("CONFLICT");
  });

  it("rejects an unknown email with 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: uniqueEmail(), password: "Secret123!" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
  });

  it("rejects /me without a token or with an invalid one", async () => {
    const noToken = await app.inject({ method: "GET", url: "/api/auth/me" });
    expect(noToken.statusCode).toBe(401);
    expect(noToken.json().error.code).toBe("UNAUTHORIZED");

    const badToken = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: "Bearer not-a-token" },
    });
    expect(badToken.statusCode).toBe(401);
    expect(badToken.json().error.code).toBe("UNAUTHORIZED");
  });

  it("validates the request body", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "not-an-email", password: "short", name: "" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("enforces role guards with 403 FORBIDDEN", async () => {
    const customerId = await insertUser("customer");
    const customerRes = await app.inject({
      method: "GET",
      url: "/__test/admin-only",
      headers: { authorization: `Bearer ${signToken(app, customerId, "customer")}` },
    });
    expect(customerRes.statusCode).toBe(403);
    expect(customerRes.json().error.code).toBe("FORBIDDEN");

    const adminId = await insertUser("admin");
    const adminRes = await app.inject({
      method: "GET",
      url: "/__test/admin-only",
      headers: { authorization: `Bearer ${signToken(app, adminId, "admin")}` },
    });
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.json()).toEqual({ ok: true });
  });

  it("seeds the four demo logins idempotently", async () => {
    await seedDemoLogins(app.db);
    await seedDemoLogins(app.db);

    for (const account of DEMO_ACCOUNTS) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: account.email, password: account.password },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().user.role).toBe(account.role);
    }

    const emails = DEMO_ACCOUNTS.map((account) => account.email);
    const users = await app.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM users WHERE email = ANY($1)",
      [emails],
    );
    expect(users.rows[0].n).toBe(emails.length);

    const rider = await app.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM riders r JOIN users u ON u.id = r.user_id WHERE u.email = 'rider@tomato.test'",
    );
    expect(rider.rows[0].n).toBe(1);

    const restaurant = await app.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM restaurants r JOIN users u ON u.id = r.user_id WHERE u.email = 'restaurant@tomato.test'",
    );
    expect(restaurant.rows[0].n).toBe(1);
  });
});
