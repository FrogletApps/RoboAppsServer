export type RateLimitTier =
  | "shareCreate"
  | "shareLookup"
  | "vexEventsRefresh"
  | "vexEvents"
  | "photoUpload"
  | "sync";

export interface RateLimitRule {
  limit: number;
  periodSeconds: 10 | 60;
}

export interface RateLimitBindingLike {
  limit(options: { key: string; delta?: number }): Promise<{ success: boolean }>;
}

export interface RateLimitBindings {
  RL_SHARE_CREATE?: RateLimitBindingLike;
  RL_SHARE_LOOKUP?: RateLimitBindingLike;
  RL_VEXEVENTS_REFRESH?: RateLimitBindingLike;
  RL_VEXEVENTS?: RateLimitBindingLike;
  RL_PHOTO_UPLOAD?: RateLimitBindingLike;
  RL_SYNC?: RateLimitBindingLike;
}

export const CF_RATE_LIMIT_BINDINGS: Record<RateLimitTier, keyof RateLimitBindings> = {
  shareCreate: "RL_SHARE_CREATE",
  shareLookup: "RL_SHARE_LOOKUP",
  vexEventsRefresh: "RL_VEXEVENTS_REFRESH",
  vexEvents: "RL_VEXEVENTS",
  photoUpload: "RL_PHOTO_UPLOAD",
  sync: "RL_SYNC",
};

export const DEFAULT_RATE_LIMITS: Record<RateLimitTier, RateLimitRule> = {
  shareCreate: { limit: 10, periodSeconds: 60 },
  shareLookup: { limit: 30, periodSeconds: 60 },
  vexEventsRefresh: { limit: 10, periodSeconds: 60 },
  vexEvents: { limit: 120, periodSeconds: 60 },
  photoUpload: { limit: 60, periodSeconds: 60 },
  sync: { limit: 300, periodSeconds: 60 },
};

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface RateLimitOptions {
  enabled?: boolean;
  limits?: Partial<Record<RateLimitTier, RateLimitRule>>;
  maxEntries?: number;
  now?: () => number;
  getClientIp?: (c: any) => string | undefined;
  trustProxy?: boolean;
}

function isTruthyEnv(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function isVexEventsCacheBypass(url: URL, cacheControlHeader?: string): boolean {
  const refreshParam = url.searchParams.get("refresh");
  return (
    (refreshParam !== null && refreshParam !== "0" && refreshParam !== "false") ||
    Boolean(cacheControlHeader?.toLowerCase().includes("no-cache"))
  );
}

export function resolveRateLimitTier(
  method: string,
  pathname: string,
  url: URL,
  cacheControlHeader?: string
): RateLimitTier | null {
  const upperMethod = method.toUpperCase();
  const normalizedPath =
    pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;

  if (upperMethod === "OPTIONS") {
    return null;
  }

  if (normalizedPath === "/api/health" || normalizedPath === "/api/version") {
    return null;
  }

  if (upperMethod === "POST" && normalizedPath === "/api/share/create") {
    return "shareCreate";
  }

  if (
    (upperMethod === "POST" && normalizedPath === "/api/share/join") ||
    (upperMethod === "GET" && normalizedPath === "/api/share/status")
  ) {
    return "shareLookup";
  }

  if (
    upperMethod === "GET" &&
    (normalizedPath === "/api/vexevents" || normalizedPath.startsWith("/api/vexevents/"))
  ) {
    return isVexEventsCacheBypass(url, cacheControlHeader) ? "vexEventsRefresh" : "vexEvents";
  }

  if (upperMethod === "POST" && normalizedPath === "/api/photos/upload") {
    return "photoUpload";
  }

  if (
    normalizedPath.startsWith("/api/sync/") ||
    normalizedPath.startsWith("/api/photos/") ||
    normalizedPath.startsWith("/api/share/")
  ) {
    return "sync";
  }

  return null;
}

export function normalizeClientIp(raw?: string | null): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return undefined;
  }
  const withoutMappedPrefix = trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
  return withoutMappedPrefix || undefined;
}

export function resolveClientIp(
  c: any,
  options?: Pick<RateLimitOptions, "getClientIp" | "trustProxy">
): string {
  const envTrustProxy =
    c.env?.TRUST_PROXY ?? (typeof process !== "undefined" ? process.env?.TRUST_PROXY : undefined);
  const trustProxy = options?.trustProxy ?? isTruthyEnv(envTrustProxy);

  let rawSocketIp: string | undefined;
  if (options?.getClientIp) {
    try {
      rawSocketIp = options.getClientIp(c);
    } catch {
      rawSocketIp = undefined;
    }
  }
  if (!rawSocketIp) {
    const serverEnv = c.env?.server ?? c.env;
    rawSocketIp = serverEnv?.incoming?.socket?.remoteAddress;
  }
  const socketIp = normalizeClientIp(rawSocketIp);

  const cfIp = normalizeClientIp(c.req.header("CF-Connecting-IP"));
  const xffFirst = normalizeClientIp(c.req.header("X-Forwarded-For")?.split(",")[0]);
  const realIp = normalizeClientIp(c.req.header("X-Real-IP"));

  if (socketIp) {
    if (trustProxy) {
      return cfIp ?? xffFirst ?? realIp ?? socketIp;
    }
    return socketIp;
  }

  return cfIp ?? xffFirst ?? realIp ?? "unknown";
}

interface RateLimitEntry {
  count: number;
  resetAtMs: number;
}

export interface InMemoryRateLimiterOptions {
  maxEntries?: number;
  now?: () => number;
}

export class InMemoryRateLimiter {
  private readonly entries = new Map<string, RateLimitEntry>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options?: InMemoryRateLimiterOptions) {
    this.maxEntries =
      typeof options?.maxEntries === "number" && options.maxEntries > 0
        ? Math.floor(options.maxEntries)
        : 10_000;
    this.now = options?.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  check(key: string, rule: RateLimitRule): RateLimitCheckResult {
    const nowMs = this.now();
    const windowMs = rule.periodSeconds * 1000;
    const existing = this.entries.get(key);

    if (existing && nowMs < existing.resetAtMs) {
      // Refresh LRU insertion order
      this.entries.delete(key);
      this.entries.set(key, existing);

      if (existing.count >= rule.limit) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000)),
        };
      }

      existing.count += 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (existing) {
      this.entries.delete(key);
    }

    if (this.entries.size >= this.maxEntries) {
      for (const [entryKey, entry] of this.entries) {
        if (nowMs >= entry.resetAtMs) {
          this.entries.delete(entryKey);
        }
      }
      if (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) {
          this.entries.delete(oldestKey);
        }
      }
    }

    this.entries.set(key, {
      count: 1,
      resetAtMs: nowMs + windowMs,
    });

    return { allowed: true, retryAfterSeconds: 0 };
  }
}

export async function checkRateLimit(
  c: any,
  tier: RateLimitTier,
  clientIp: string,
  rule: RateLimitRule,
  inMemoryLimiter: InMemoryRateLimiter
): Promise<RateLimitCheckResult> {
  const key = `${tier}:${clientIp}`;
  const bindingName = CF_RATE_LIMIT_BINDINGS[tier];
  const binding = (c.env as Record<string, any> | undefined)?.[bindingName];

  if (binding && typeof binding.limit === "function") {
    try {
      const { success } = await binding.limit({ key });
      return success
        ? { allowed: true, retryAfterSeconds: 0 }
        : { allowed: false, retryAfterSeconds: rule.periodSeconds };
    } catch (err) {
      console.error("Rate limit binding error, falling back to in-memory limiter:", err);
    }
  }

  return inMemoryLimiter.check(key, rule);
}
