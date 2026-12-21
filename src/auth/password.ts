import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);

/** 16-byte random salt per hash, 64-byte derived key (Node's scrypt defaults). */
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const PREFIX = "scrypt";

/**
 * Hash a plaintext password as `scrypt$<salt hex>$<key hex>`.
 *
 * A fresh random salt means the same password never produces the same hash
 * twice. The format is self-describing so it can be verified later without
 * any other stored state.
 */
export async function hashPassword(plain: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = (await scrypt(plain, salt, KEY_BYTES)) as Buffer;
  return `${PREFIX}$${salt.toString("hex")}$${key.toString("hex")}`;
}

/**
 * Verify a plaintext password against a stored `scrypt$...` hash.
 *
 * Returns false (never throws) for a wrong password or a malformed hash, and
 * compares the derived keys with `timingSafeEqual`.
 */
export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  const parts = hash.split("$");
  if (parts.length !== 3 || parts[0] !== PREFIX) return false;

  const salt = Buffer.from(parts[1], "hex");
  const expected = Buffer.from(parts[2], "hex");
  if (salt.length !== SALT_BYTES || expected.length !== KEY_BYTES) return false;

  const actual = (await scrypt(plain, salt, expected.length)) as Buffer;
  return timingSafeEqual(actual, expected);
}
