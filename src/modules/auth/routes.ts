import type { FastifyInstance } from "fastify";
import { signToken } from "../../auth/guards.js";
import { getUserProfile, loginUser, registerCustomer, type UserRow } from "./service.js";

function toUserJson(user: UserRow): { id: string; role: UserRow["role"]; email: string } {
  return { id: user.id, role: user.role, email: user.email };
}

const EMAIL_PATTERN = "^[^@\\s]+@[^@\\s]+$";

const registerBodySchema = {
  type: "object",
  required: ["email", "password", "name"],
  properties: {
    email: { type: "string", minLength: 3, maxLength: 254, pattern: EMAIL_PATTERN },
    password: { type: "string", minLength: 8, maxLength: 200 },
    name: { type: "string", minLength: 1, maxLength: 120 },
  },
} as const;

const loginBodySchema = {
  type: "object",
  required: ["email", "password"],
  properties: {
    email: { type: "string", minLength: 1, maxLength: 254 },
    password: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

type RegisterBody = { email: string; password: string; name: string };
type LoginBody = { email: string; password: string };

/**
 * Modest per-IP limit on the credential endpoints, far above ordinary use
 * (the global budget stays for everything else): this only slows guessing.
 */
const AUTH_RATE_LIMIT = { rateLimit: { max: 30, timeWindow: 60_000 } };

/**
 * Auth routes, registered under `/api/auth`:
 * customer self-registration, login and the current user.
 */
export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: RegisterBody }>(
    "/register",
    {
      config: AUTH_RATE_LIMIT,
      schema: {
        tags: ["auth"],
        summary: "Customer self-registration",
        body: registerBodySchema,
      },
    },
    async (request, reply) => {
      const user = await registerCustomer(app.db, request.body);
      const token = signToken(app, user.id, user.role);
      // R1: every successful response is 200, including registration.
      return reply.code(200).send({ token, user: toUserJson(user) });
    },
  );

  app.post<{ Body: LoginBody }>(
    "/login",
    {
      config: AUTH_RATE_LIMIT,
      schema: {
        tags: ["auth"],
        summary: "Log in with email and password",
        body: loginBodySchema,
      },
    },
    async (request) => {
      const user = await loginUser(app.db, request.body.email, request.body.password);
      const token = signToken(app, user.id, user.role);
      return { token, user: toUserJson(user) };
    },
  );

  app.get(
    "/me",
    {
      preHandler: app.authenticate,
      schema: { tags: ["auth"], summary: "Current user from the JWT" },
    },
    async (request) => {
      const user = await getUserProfile(app.db, request.user.sub);
      return { user: toUserJson(user) };
    },
  );
}
