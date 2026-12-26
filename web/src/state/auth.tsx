import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, DEMO_ACCOUNTS, getToken, setToken } from "../lib/api";
import type { MeContext, Role, User } from "../lib/types";

type AuthValue = {
  token: string | null;
  user: User | null;
  context: MeContext | null;
  ready: boolean;
  login: (email: string, password: string) => Promise<User>;
  loginDemo: (role: Role) => Promise<User>;
  register: (name: string, email: string, password: string) => Promise<User>;
  logout: () => void;
  refreshContext: () => Promise<void>;
};

const AuthContext = createContext<AuthValue | null>(null);

type AuthResponse = { token: string; user: User };

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setTokenState] = useState<string | null>(() => getToken());
  const [user, setUser] = useState<User | null>(null);
  const [context, setContext] = useState<MeContext | null>(null);
  const [ready, setReady] = useState(false);

  const loadContext = useCallback(async (activeToken: string): Promise<MeContext> => {
    const ctx = await api<MeContext>("/api/me/context", { token: activeToken });
    setContext(ctx);
    setUser(ctx.user);
    return ctx;
  }, []);

  useEffect(() => {
    let cancelled = false;
    const stored = getToken();
    if (!stored) {
      setReady(true);
      return;
    }
    (async () => {
      try {
        const me = await api<{ user: User }>("/api/auth/me", { token: stored });
        if (cancelled) return;
        setUser(me.user);
        setTokenState(stored);
        await loadContext(stored);
      } catch {
        if (cancelled) return;
        setToken(null);
        setTokenState(null);
        setUser(null);
        setContext(null);
      } finally {
        if (!cancelled) setReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadContext]);

  const adopt = useCallback(
    async (res: AuthResponse): Promise<User> => {
      setToken(res.token);
      setTokenState(res.token);
      setUser(res.user);
      try {
        // /api/me/context carries the display name; the login response only
        // has id, role and email. Return the richer user so the first render
        // after navigation already has a name.
        const ctx = await loadContext(res.token);
        return ctx.user;
      } catch {
        // The token is valid; context can be fetched again later.
        return res.user;
      }
    },
    [loadContext],
  );

  const login = useCallback(
    async (email: string, password: string): Promise<User> => {
      const res = await api<AuthResponse>("/api/auth/login", {
        method: "POST",
        token: null,
        body: { email, password },
      });
      return adopt(res);
    },
    [adopt],
  );

  const loginDemo = useCallback(
    async (role: Role): Promise<User> => {
      const account = DEMO_ACCOUNTS[role];
      return login(account.email, account.password);
    },
    [login],
  );

  const register = useCallback(
    async (name: string, email: string, password: string): Promise<User> => {
      const res = await api<AuthResponse>("/api/auth/register", {
        method: "POST",
        token: null,
        body: { name, email, password },
      });
      return adopt(res);
    },
    [adopt],
  );

  const logout = useCallback(() => {
    setToken(null);
    setTokenState(null);
    setUser(null);
    setContext(null);
  }, []);

  const refreshContext = useCallback(async () => {
    const active = getToken();
    if (!active) return;
    try {
      await loadContext(active);
    } catch {
      // Keep the last known context; the next poll will retry.
    }
  }, [loadContext]);

  const value = useMemo<AuthValue>(
    () => ({ token, user, context, ready, login, loginDemo, register, logout, refreshContext }),
    [token, user, context, ready, login, loginDemo, register, logout, refreshContext],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (value === null) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}
