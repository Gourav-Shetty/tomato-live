import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppError } from "../errors.js";

/** Roles exactly as stored in the `user_role` enum. */
export const ROLES = ["customer", "restaurant", "rider", "admin"] as const;
export type Role = (typeof ROLES)[number];

/** Authenticated identity carried by the JWT: the user id and its role. */
export type AuthUser = { sub: string; role: Role };

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: AuthUser;
    user: AuthUser;
  }
}

declare module "fastify" {
  interface FastifyInstance {
    /** preHandler that verifies the bearer token and populates request.user. */
    authenticate: (request: FastifyRequest) => Promise<void>;
  }
}

/** Runtime check that a claim holds one of the contract roles. */
export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/**
 * Sign a 7-day HS256 access token for a user.
 *
 * @fastify/jwt's callback overload is synchronous for a local signer, which
 * keeps this helper's contract a plain `string` as the plan specifies.
 */
export function signToken(app: FastifyInstance, userId: string, role: Role): string {
  let token: string | undefined;
  app.jwt.sign({ sub: userId, role }, (error, signed) => {
    if (error) throw error;
    token = signed;
  });
  if (token === undefined) throw new Error("JWT signing did not complete synchronously");
  return token;
}

/**
 * Verify the request's bearer token and normalize `request.user` to
 * `{sub, role}`. JWT failures flow to the global error handler as 401.
 */
export async function authenticate(request: FastifyRequest): Promise<void> {
  await request.jwtVerify();
  const user = request.user;
  if (!user || typeof user.sub !== "string" || !isRole(user.role)) {
    throw new AppError("UNAUTHORIZED", 401, "Unauthorized");
  }
  request.user = { sub: user.sub, role: user.role };
}

/**
 * preHandler factory: allow only the given roles, else 403 FORBIDDEN.
 * Assumes `authenticate` ran first.
 */
export function requireRole(...roles: Role[]): (request: FastifyRequest) => Promise<void> {
  return async (request) => {
    const user = request.user;
    if (!user || !roles.includes(user.role)) {
      throw new AppError("FORBIDDEN", 403, "Forbidden");
    }
  };
}
