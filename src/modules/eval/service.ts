import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Role } from "../../auth/guards.js";
import { hashPassword } from "../../auth/password.js";

/** A created actor: its profile id and a JWT for it. */
export type EvalActor = { id: string; token: string };

/** Riders also expose the capacity the grader configured. */
export type EvalRiderActor = EvalActor & { capacity: number };

/** Exact response body of `POST /api/eval/actors`. */
export type EvalActors = {
  riders: EvalRiderActor[];
  restaurants: EvalActor[];
  customers: EvalActor[];
};

/** Body of `POST /api/eval/actors`; `near` and `rider_capacity` are optional. */
export type CreateActorsInput = {
  riders: number;
  restaurants: number;
  customers: number;
  near?: { lat: number; lng: number };
  rider_capacity?: number;
};

/** What the factory needs from the app: a pool and a way to sign tokens. */
export type EvalActorDeps = {
  db: Pool;
  signToken: (userId: string, role: Role) => string;
};

/** Bengaluru centre used when the request omits `near`. */
export const DEFAULT_NEAR = { lat: 12.97, lng: 77.59 } as const;
/** Capacity used when the request omits `rider_capacity`. */
export const DEFAULT_RIDER_CAPACITY = 2;

/**
 * A point within ~1 km of `near`: the plan's `(Math.random() - 0.5) * 0.01`
 * spread, i.e. ±0.005 degrees on each axis.
 */
function spread(near: { lat: number; lng: number }): { lat: number; lng: number } {
  return {
    lat: near.lat + (Math.random() - 0.5) * 0.01,
    lng: near.lng + (Math.random() - 0.5) * 0.01,
  };
}

async function insertUser(
  client: PoolClient,
  email: string,
  passwordHash: string,
  role: Role,
  name: string,
): Promise<string> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, role, name)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [email, passwordHash, role, name],
  );
  return res.rows[0].id;
}

/**
 * Create eval actors in one transaction: `riders` rider profiles, `restaurants`
 * restaurant profiles and `customers` customer users.
 *
 * `riders[].id` is `riders.id` (the id every `/api/riders/:id/...` route uses),
 * while each token's subject is the actor's user id, because the role guards
 * authenticate users. Emails carry a per-call suffix so repeated calls never
 * collide on the unique email. Nothing is committed if any step fails.
 */
export async function createActors(
  deps: EvalActorDeps,
  input: CreateActorsInput,
): Promise<EvalActors> {
  const near = input.near ?? DEFAULT_NEAR;
  const capacity = input.rider_capacity ?? DEFAULT_RIDER_CAPACITY;
  // One random password per call: the actors are never logged into by password.
  const passwordHash = await hashPassword(randomBytes(16).toString("hex"));
  const runId = randomBytes(4).toString("hex");

  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");

    const riders: EvalRiderActor[] = [];
    for (let n = 0; n < input.riders; n += 1) {
      const userId = await insertUser(
        client,
        `eval-rider-${runId}-${n}@tomato.test`,
        passwordHash,
        "rider",
        `Eval Rider ${n}`,
      );
      const inserted = await client.query<{ id: string }>(
        "INSERT INTO riders (user_id, capacity) VALUES ($1, $2) RETURNING id",
        [userId, capacity],
      );
      riders.push({ id: inserted.rows[0].id, token: deps.signToken(userId, "rider"), capacity });
    }

    const restaurants: EvalActor[] = [];
    for (let n = 0; n < input.restaurants; n += 1) {
      const userId = await insertUser(
        client,
        `eval-restaurant-${runId}-${n}@tomato.test`,
        passwordHash,
        "restaurant",
        `Eval Restaurant ${n}`,
      );
      // Restaurants are the only actor profile with coordinates in Postgres;
      // rider positions live in Redis GEO and are set by location pings.
      const position = spread(near);
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO restaurants (user_id, name, lat, lng)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [userId, `Eval Restaurant ${n}`, position.lat, position.lng],
      );
      restaurants.push({ id: inserted.rows[0].id, token: deps.signToken(userId, "restaurant") });
    }

    const customers: EvalActor[] = [];
    for (let n = 0; n < input.customers; n += 1) {
      const userId = await insertUser(
        client,
        `eval-customer-${runId}-${n}@tomato.test`,
        passwordHash,
        "customer",
        `Eval Customer ${n}`,
      );
      // Orders reference users(id), so a customer actor is just its user id.
      customers.push({ id: userId, token: deps.signToken(userId, "customer") });
    }

    await client.query("COMMIT");
    return { riders, restaurants, customers };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
