import type { Role } from "./types";

const TOKEN_KEY = "tomato_token";

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: unknown;

  constructor(message: string, code: string, status: number, details: unknown = null) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null): void {
  try {
    if (token === null) localStorage.removeItem(TOKEN_KEY);
    else localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Storage can be unavailable in private mode; the in-memory token still works.
  }
}

type ApiOptions = {
  method?: string;
  body?: unknown;
  /** Pass `null` to send no Authorization header; omit to use the stored token. */
  token?: string | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

export async function api<T>(path: string, opts: ApiOptions = {}): Promise<T> {
  const token = opts.token === undefined ? getToken() : opts.token;
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(path, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: opts.signal,
    });
  } catch (error) {
    if ((error as { name?: string }).name === "AbortError") throw error;
    throw new ApiError("Cannot reach the server. Is the API running?", "NETWORK", 0);
  }

  const text = await res.text();
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }

  if (!res.ok) {
    const envelope = (json as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    throw new ApiError(
      envelope?.message ?? `Request failed (${res.status})`,
      envelope?.code ?? "HTTP_ERROR",
      res.status,
      envelope?.details ?? null,
    );
  }
  return json as T;
}

export const DEMO_ACCOUNTS: Record<Role, { email: string; password: string; label: string }> = {
  customer: { email: "customer@tomato.test", password: "Customer123!", label: "Customer" },
  restaurant: { email: "restaurant@tomato.test", password: "Restaurant123!", label: "Restaurant" },
  rider: { email: "rider@tomato.test", password: "Rider123!", label: "Rider" },
  admin: { email: "admin@tomato.test", password: "Admin123!", label: "Ops" },
};

export function roleHome(role: Role): string {
  switch (role) {
    case "customer":
      return "/customer";
    case "restaurant":
      return "/restaurant";
    case "rider":
      return "/rider";
    case "admin":
      return "/ops";
  }
}
