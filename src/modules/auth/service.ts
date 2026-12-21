import type { Pool } from "pg";
import { hashPassword, verifyPassword } from "../../auth/password.js";
import type { Role } from "../../auth/guards.js";
import { AppError } from "../../errors.js";

/** Public user profile as returned by the auth routes. */
export type UserRow = {
  id: string;
  email: string;
  role: Role;
  name: string;
};

type UserWithHash = UserRow & { password_hash: string };

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Register a customer. The role is always `customer`: any client-supplied
 * role is ignored, so privileged accounts can never self-register.
 */
export async function registerCustomer(
  pool: Pool,
  input: { email: string; password: string; name: string },
): Promise<UserRow> {
  const passwordHash = await hashPassword(input.password);
  try {
    const res = await pool.query<UserRow>(
      `INSERT INTO users (email, password_hash, role, name)
       VALUES ($1, $2, 'customer', $3)
       RETURNING id, email, role, name`,
      [normalizeEmail(input.email), passwordHash, input.name.trim()],
    );
    return res.rows[0];
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError("CONFLICT", 409, "Email already registered");
    }
    throw error;
  }
}

/**
 * Check email + password. Unknown email and wrong password get the same 401
 * so the response never reveals which accounts exist.
 */
export async function loginUser(pool: Pool, email: string, password: string): Promise<UserRow> {
  const res = await pool.query<UserWithHash>(
    "SELECT id, email, role, name, password_hash FROM users WHERE email = $1",
    [normalizeEmail(email)],
  );
  const user = res.rows[0];
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    throw new AppError("UNAUTHORIZED", 401, "Invalid email or password");
  }
  return { id: user.id, email: user.email, role: user.role, name: user.name };
}

/** Load the current user for `GET /api/auth/me`; a deleted user is 401. */
export async function getUserProfile(pool: Pool, userId: string): Promise<UserRow> {
  const res = await pool.query<UserRow>(
    "SELECT id, email, role, name FROM users WHERE id = $1",
    [userId],
  );
  const user = res.rows[0];
  if (!user) throw new AppError("UNAUTHORIZED", 401, "Unauthorized");
  return user;
}
