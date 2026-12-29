import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import {
  DEFAULT_PHOTO_RETENTION_DAYS,
  DEFAULT_SESSION_RETENTION_DAYS,
  ESCALATE_TO_DQ_OFF,
  MAX_ESCALATE_TO_DQ_THRESHOLD,
  MAX_PHOTO_SIZE_BYTES,
  MAX_PHOTOS_PER_NOTE,
  MAX_SHARE_CODE_ATTEMPTS,
  MIN_ESCALATE_TO_DQ_THRESHOLD,
  isShareIdCollisionError,
  type HealthResponse,
  type PhotoBlobStore,
  type ShareSessionRecord,
  type StorageAdapter,
  type SyncPushPayload,
  type VersionResponse,
} from "./types.js";
import { resolveServerName, SERVER_VERSION } from "./version.js";
import { VexEventsProxyCache, type VexEventsCacheOptions } from "./vexevents-cache.js";
import type { ShareEventNotifier } from "./realtime.js";
import {
  DEFAULT_RATE_LIMITS,
  InMemoryRateLimiter,
  checkRateLimit,
  isVexEventsCacheBypass,
  resolveClientIp,
  resolveRateLimitTier,
  type RateLimitBindings,
  type RateLimitOptions,
  type RateLimitRule,
  type RateLimitTier,
} from "./rate-limit.js";
import {
  ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS,
  CANNOT_DEMOTE_LAST_ADMIN,
  CANNOT_TRANSFER_ADMIN_TO_SELF,
  isParticipantAdmin,
  isSessionAdmin,
  isValidShareParticipantRole,
} from "./share-roles.js";
import {
  authenticateShareParticipant,
  constantTimeEqual,
  extractSessionToken,
  generateSessionToken,
  hashSessionToken,
  resolveShareAuthMode,
  sanitizeShareSession,
  type ShareAuthMode,
} from "./share-auth.js";

export {
  DEFAULT_RATE_LIMITS,
  isSessionAdmin,
  resolveShareAuthMode,
  type RateLimitOptions,
  type RateLimitRule,
  type RateLimitTier,
  type ShareAuthMode,
};

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function resolvePhotoRetentionDays(raw?: string): number {
  const value =
    raw ??
    (typeof process !== "undefined" ? process.env?.PHOTO_RETENTION_DAYS : undefined);
  const parsed = value ? parseInt(value, 10) : NaN;
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_PHOTO_RETENTION_DAYS;
}

export function resolveSessionRetentionDays(raw?: string): number {
  const value =
    raw ??
    (typeof process !== "undefined" ? process.env?.SESSION_RETENTION_DAYS : undefined);
  const parsed = value ? parseInt(value, 10) : NaN;
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_SESSION_RETENTION_DAYS;
}

export function isValidEscalateToDqThreshold(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    (value === ESCALATE_TO_DQ_OFF ||
      (value >= MIN_ESCALATE_TO_DQ_THRESHOLD && value <= MAX_ESCALATE_TO_DQ_THRESHOLD))
  );
}

export function isSessionExpired(
  session: Pick<ShareSessionRecord, "updatedAt">,
  retentionDays: number = DEFAULT_SESSION_RETENTION_DAYS,
  nowMs: number = Date.now()
): boolean {
  const safeDays = Math.max(1, retentionDays);
  return session.updatedAt < nowMs - safeDays * MS_PER_DAY;
}

export function detectImageMimeType(bytes: Uint8Array): "image/jpeg" | "image/webp" | "image/png" | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return "image/webp";
  }
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  return null;
}

export async function purgeExpiredPhotos(
  storage: StorageAdapter,
  photoStore: PhotoBlobStore | undefined,
  retentionDays: number = DEFAULT_PHOTO_RETENTION_DAYS,
  nowMs: number = Date.now()
): Promise<{ purgedCount: number }> {
  if (!storage.purgeExpiredPhotos) {
    return { purgedCount: 0 };
  }
  const safeDays = Math.max(1, retentionDays);
  const cutoffMs = nowMs - safeDays * MS_PER_DAY;
  const expiredKeys = await storage.purgeExpiredPhotos(cutoffMs);
  if (expiredKeys.length > 0 && photoStore) {
    await photoStore.delete(expiredKeys);
  }
  return { purgedCount: expiredKeys.length };
}

export async function purgeExpiredSessions(
  storage: StorageAdapter,
  photoStore: PhotoBlobStore | undefined,
  retentionDays: number = DEFAULT_SESSION_RETENTION_DAYS,
  nowMs: number = Date.now(),
  shareEvents?: ShareEventNotifier
): Promise<{ purgedSessions: number; purgedSessionIds: string[]; purgedPhotos: number }> {
  if (!storage.purgeExpiredSessions) {
    return { purgedSessions: 0, purgedSessionIds: [], purgedPhotos: 0 };
  }
  const safeDays = Math.max(1, retentionDays);
  const cutoffMs = nowMs - safeDays * MS_PER_DAY;
  const { purgedSessionIds, deletedPhotoKeys } = await storage.purgeExpiredSessions(cutoffMs);
  if (deletedPhotoKeys.length > 0 && photoStore) {
    await photoStore.delete(deletedPhotoKeys);
  }
  if (shareEvents && purgedSessionIds.length > 0) {
    for (const sessionId of purgedSessionIds) {
      try {
        await Promise.resolve(shareEvents.closeSession(sessionId, "expired"));
      } catch (err) {
        console.error("Failed to close expired share session event stream:", err);
      }
    }
  }
  return {
    purgedSessions: purgedSessionIds.length,
    purgedSessionIds,
    purgedPhotos: deletedPhotoKeys.length,
  };
}

export interface AppEnv {
  Bindings?: RateLimitBindings & {
    DB?: any;
    PHOTOS_BUCKET?: any;
    SHARE_SESSION_HUB?: any;
    ENVIRONMENT?: string;
    SERVER_NAME?: string;
    PHOTO_RETENTION_DAYS?: string;
    SESSION_RETENTION_DAYS?: string;
    SHARE_AUTH_MODE?: string;
    VEX_EVENTS_TOKEN?: string;
    VEX_API_KEY?: string;
    ALLOWED_ORIGINS?: string;
    CORS_ORIGIN?: string;
    RATE_LIMIT_ENABLED?: string;
    TRUST_PROXY?: string;
  };
  Variables: {
    storage: StorageAdapter;
    photoStore?: PhotoBlobStore;
  };
}

const STRICT_ORIGIN_REGEX = /^(https?):\/\/([^/\s?#@]+)$/i;
const DNS_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ORIGIN_PATTERN_REGEX = /^(https?):\/\/([^/\s?#@:]+)(?::(\d+|\*))?$/i;

interface ParsedOrigin {
  protocol: "http:" | "https:";
  hostname: string;
  port: string;
}

function parseStrictOrigin(origin: string): ParsedOrigin | null {
  if (!origin || !STRICT_ORIGIN_REGEX.test(origin)) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    return null;
  }

  return {
    protocol: url.protocol,
    hostname: url.hostname.toLowerCase(),
    port: url.port,
  };
}

function isValidDnsHostname(hostname: string): boolean {
  return (
    hostname.length > 0 &&
    hostname.length <= 253 &&
    hostname.split(".").every((label) => DNS_LABEL_REGEX.test(label))
  );
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchDnsLabel(hostLabel: string, patternLabel: string): boolean {
  if (!patternLabel.includes("*")) {
    return hostLabel === patternLabel;
  }
  if (patternLabel === "*") {
    return true;
  }

  const parts = patternLabel.split("*");
  if (parts.length > 3) {
    return false;
  }

  const regex = new RegExp(`^${parts.map(escapeRegexLiteral).join("[a-z0-9-]+")}$`);
  return regex.test(hostLabel);
}

function matchHostnamePattern(hostname: string, patternHost: string): boolean {
  if (!patternHost.includes("*")) {
    return hostname === patternHost;
  }

  if (
    !/^[a-z0-9.*-]+$/.test(patternHost) ||
    patternHost.startsWith(".") ||
    patternHost.endsWith(".") ||
    patternHost.includes("..") ||
    patternHost.includes("**")
  ) {
    return false;
  }

  const patternLabels = patternHost.split(".");
  if (patternLabels.length < 2 || patternLabels[patternLabels.length - 1].includes("*")) {
    return false;
  }

  if (!isValidDnsHostname(hostname)) {
    return false;
  }

  const hostLabels = hostname.split(".");
  if (patternLabels[0] === "*") {
    const restPattern = patternLabels.slice(1);
    if (hostLabels.length <= restPattern.length) {
      return false;
    }
    const suffixHostLabels = hostLabels.slice(hostLabels.length - restPattern.length);
    return restPattern.every((pLabel, i) => matchDnsLabel(suffixHostLabels[i], pLabel));
  }

  if (hostLabels.length !== patternLabels.length) {
    return false;
  }

  return patternLabels.every((pLabel, i) => matchDnsLabel(hostLabels[i], pLabel));
}

function matchesAllowedOriginPattern(parsed: ParsedOrigin, rawPattern: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) {
    return false;
  }
  if (pattern === "*") {
    return true;
  }

  const match = ORIGIN_PATTERN_REGEX.exec(pattern);
  if (!match) {
    return false;
  }

  const patternProtocol = `${match[1]}:`;
  if (patternProtocol !== parsed.protocol) {
    return false;
  }

  const patternPortRaw = match[3];
  if (patternPortRaw !== "*") {
    const portNum = patternPortRaw !== undefined ? Number(patternPortRaw) : undefined;
    if (portNum !== undefined && (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)) {
      return false;
    }
    const normalizedPatternPort =
      portNum === undefined ||
      (patternProtocol === "https:" && portNum === 443) ||
      (patternProtocol === "http:" && portNum === 80)
        ? ""
        : String(portNum);
    if (parsed.port !== normalizedPatternPort) {
      return false;
    }
  }

  return matchHostnamePattern(parsed.hostname, match[2]);
}

function isPrivateIpv4(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) {
    return false;
  }

  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((octet) => octet < 0 || octet > 255)) {
    return false;
  }

  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function isAllowedOrigin(origin: string, envOrigins?: string): boolean {
  const parsed = parseStrictOrigin(origin);
  if (!parsed) return false;

  // Explicit custom origins via environment variable (comma-separated, exact, or wildcard)
  if (envOrigins) {
    const allowedList = envOrigins.split(",");
    if (allowedList.some((entry) => matchesAllowedOriginPattern(parsed, entry))) {
      return true;
    }
  }

  // Official RoboRef & Volunteer Hub domains
  if (parsed.protocol === "https:" && isValidDnsHostname(parsed.hostname)) {
    if (
      parsed.hostname === "roboref.app" ||
      parsed.hostname.endsWith(".roboref.app") ||
      parsed.hostname === "roboref.fyi" ||
      parsed.hostname.endsWith(".roboref.fyi") ||
      parsed.hostname === "robovolunteers.link" ||
      parsed.hostname.endsWith(".robovolunteers.link") ||
      parsed.hostname === "roboref-volunteer-hub.james-pearson.workers.dev"
    ) {
      return true;
    }
  }

  // Localhost & Loopback addresses
  if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
    return true;
  }

  // Private IPv4 networks (RFC 1918)
  // 10.0.0.0 – 10.255.255.255
  // 172.16.0.0 – 172.31.255.255
  // 192.168.0.0 – 192.168.255.255
  if (isPrivateIpv4(parsed.hostname)) {
    return true;
  }

  // mDNS local hostnames (e.g., http://roboref.local:3000)
  if (isValidDnsHostname(parsed.hostname) && parsed.hostname.endsWith(".local")) {
    return true;
  }

  return false;
}

export interface SyncAppOptions {
  vexEventsCache?: VexEventsCacheOptions;
  shareEvents?: ShareEventNotifier;
  generateShareCode?: () => string;
  maxShareCodeAttempts?: number;
  shareAuthMode?: ShareAuthMode;
  generateSessionToken?: () => string;
  rateLimit?: RateLimitOptions | false;
}

export function createSyncApp(
  storageProvider: StorageAdapter,
  photoStoreProvider?: PhotoBlobStore,
  options?: SyncAppOptions
) {
  const app = new Hono<AppEnv>();
  const shareEvents = options?.shareEvents;
  const rateLimitOptions = options?.rateLimit === false ? undefined : options?.rateLimit;
  const inMemoryRateLimiter = new InMemoryRateLimiter({
    maxEntries: rateLimitOptions?.maxEntries,
    now: rateLimitOptions?.now,
  });

  async function dispatchRealtime(c: any, action: () => Promise<void> | void): Promise<void> {
    if (!shareEvents) return;
    const task = Promise.resolve()
      .then(action)
      .catch((err) => {
        console.error("Realtime notification error:", err);
      });
    let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
    try {
      const execCtx = c.executionCtx;
      if (execCtx && typeof execCtx.waitUntil === "function") {
        waitUntil = (promise) => execCtx.waitUntil(promise);
      }
    } catch {
      // No ExecutionContext outside Cloudflare Workers
    }
    if (waitUntil) {
      waitUntil(task);
    } else {
      await task;
    }
  }

  // Bounded LRU + optional edge cache (Cloudflare caches.default) for vexevents proxy
  const vexEventsCache = new VexEventsProxyCache(options?.vexEventsCache);

  function cacheDurationSeconds(path: string, bodyText?: string): number {
    if (/(^|\/)(matches|rankings|skills|awards)(\/|$)/.test(path)) return 60; // 1 min
    if (/(^|\/)teams(\/|$)/.test(path)) return 600; // 10 mins
    if (path.startsWith("seasons") || path.startsWith("programs")) return 3600 * 24; // 1 day
    if (path.startsWith("events")) {
      // If an event has no divisions uploaded yet, keep TTL very short so newly generated schedules are discovered quickly
      if (bodyText) {
        try {
          const parsed = JSON.parse(bodyText);
          const items = Array.isArray(parsed?.data) ? parsed.data : parsed && typeof parsed === "object" && "sku" in parsed ? [parsed] : [];
          if (items.length === 1 && (!Array.isArray(items[0]?.divisions) || items[0].divisions.length === 0)) {
            return 60; // 1 min
          }
        } catch {
          // Ignore parse errors and fall back to default events TTL
        }
      }
      return 300; // 5 mins
    }
    return 60;
  }

  // Global middleware
  app.use("*", logger());
  app.use("*", async (c, next) => {
    await next();
    // Cloudflare Workers 101 WebSocket upgrade responses have immutable headers.
    if (c.res.status !== 101) {
      c.res.headers.set("Access-Control-Allow-Private-Network", "true");
      c.res.headers.set("X-Server-Version", SERVER_VERSION);
    }
  });
  app.use("*", async (c, next) => {
    const envOrigins =
      (c.env as any)?.ALLOWED_ORIGINS ||
      (c.env as any)?.CORS_ORIGIN ||
      (typeof process !== "undefined" ? process.env?.ALLOWED_ORIGINS || process.env?.CORS_ORIGIN : undefined);

    if (c.req.header("Upgrade")?.toLowerCase() === "websocket") {
      const origin = c.req.header("Origin");
      if (origin && !isAllowedOrigin(origin, envOrigins)) {
        return c.json({ error: "Origin not allowed" }, 403);
      }
      await next();
      return;
    }

    const corsHandler = cors({
      origin: (origin) => {
        if (!origin) return undefined;
        return isAllowedOrigin(origin, envOrigins) ? origin : undefined;
      },
      allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      allowHeaders: [
        "Content-Type",
        "Authorization",
        "X-Device-ID",
        "X-Share-Token",
        "Cache-Control",
        "Pragma",
      ],
      exposeHeaders: ["X-Server-Version", "X-Share-Auth-Mode", "Retry-After"],
    });
    return corsHandler(c, next);
  });

  // Tiered per-IP rate limiting middleware (Cloudflare Rate Limit bindings with in-memory fallback)
  app.use("*", async (c, next) => {
    const rawEnabled =
      c.env?.RATE_LIMIT_ENABLED ??
      (typeof process !== "undefined" ? process.env?.RATE_LIMIT_ENABLED : undefined);
    const normalizedEnabled = typeof rawEnabled === "string" ? rawEnabled.trim().toLowerCase() : "";
    if (
      options?.rateLimit === false ||
      rateLimitOptions?.enabled === false ||
      normalizedEnabled === "false" ||
      normalizedEnabled === "0"
    ) {
      await next();
      return;
    }

    const tier = resolveRateLimitTier(
      c.req.method,
      c.req.path,
      new URL(c.req.url),
      c.req.header("Cache-Control")
    );
    if (!tier) {
      await next();
      return;
    }

    const rule = rateLimitOptions?.limits?.[tier] ?? DEFAULT_RATE_LIMITS[tier];
    const clientIp = resolveClientIp(c, rateLimitOptions);
    const result = await checkRateLimit(c, tier, clientIp, rule, inMemoryRateLimiter);
    if (!result.allowed) {
      c.header("Retry-After", String(result.retryAfterSeconds));
      return c.json({ error: "Too many requests", retryAfter: result.retryAfterSeconds }, 429);
    }

    await next();
  });

  // Attach storage adapter & optional photo blob store to request context
  app.use("*", async (c, next) => {
    c.set("storage", storageProvider);
    if (photoStoreProvider) {
      c.set("photoStore", photoStoreProvider);
    }
    await next();
  });

  function getServerName(env?: AppEnv["Bindings"]): string {
    const envName =
      env?.SERVER_NAME?.trim() ||
      (typeof process !== "undefined" ? process.env?.SERVER_NAME?.trim() : undefined);
    return resolveServerName(envName);
  }

  function getServerEnvironment(env?: AppEnv["Bindings"]): string | undefined {
    const rawEnv =
      env?.ENVIRONMENT?.trim() ||
      (typeof process !== "undefined" ? process.env?.ENVIRONMENT?.trim() : undefined);
    return rawEnv || undefined;
  }

  // Health check & discovery endpoint (for mDNS / local LAN detection)
  app.get("/api/health", (c) => {
    const environment = getServerEnvironment(c.env);
    const payload: HealthResponse = {
      status: "ok",
      server: getServerName(c.env),
      version: SERVER_VERSION,
      ...(environment ? { environment } : {}),
      timestamp: Date.now(),
    };
    return c.json(payload);
  });

  // Server version endpoint (readable by RoboRef and RoboVolunteers)
  app.get("/api/version", (c) => {
    c.header("Cache-Control", "no-store");
    const environment = getServerEnvironment(c.env);
    const payload: VersionResponse = {
      server: getServerName(c.env),
      version: SERVER_VERSION,
      ...(environment ? { environment } : {}),
    };
    return c.json(payload);
  });

  // Proxy endpoint for VEX Events API v2
  app.get("/api/vexevents/*", async (c) => {
    let rawPath = c.req.path.replace(/^\/api\/vexevents\/?/, "");

    // Decode double-encoded or encoded traversal components to inspect actual path
    try {
      let decoded = decodeURIComponent(rawPath);
      while (decoded !== rawPath) {
        rawPath = decoded;
        decoded = decodeURIComponent(rawPath);
      }
    } catch {
      return c.json({ error: "Invalid path encoding" }, 400);
    }

    // Sanitize path to prevent path traversal / request redirection vulnerabilities
    if (rawPath.includes("..") || rawPath.startsWith("/")) {
      return c.json({ error: "Invalid path specified" }, 400);
    }
    const url = new URL(c.req.url);
    const forceRefresh = isVexEventsCacheBypass(url, c.req.header("Cache-Control"));

    const cleanSearchParams = new URLSearchParams(url.searchParams);
    cleanSearchParams.delete("refresh");
    const cleanSearchStr = cleanSearchParams.toString();
    const cleanSearch = cleanSearchStr ? `?${cleanSearchStr}` : "";

    const canonicalSearchParams = new URLSearchParams(cleanSearchParams);
    canonicalSearchParams.sort();
    const canonicalSearchStr = canonicalSearchParams.toString();
    const canonicalSearch = canonicalSearchStr ? `?${canonicalSearchStr}` : "";
    const cacheKey = `${rawPath}${canonicalSearch}`;

    const cached = !forceRefresh
      ? await vexEventsCache.get(cacheKey, rawPath, canonicalSearch)
      : undefined;
    if (cached) {
      const remainingSecs = Math.max(
        0,
        Math.floor((cached.entry.expires - vexEventsCache.now()) / 1000)
      );
      c.header("Content-Type", cached.entry.contentType);
      c.header("Cache-Control", `public, max-age=${remainingSecs}`);
      c.header("X-RoboRef-Cache", "HIT");
      return c.body(cached.entry.body, cached.entry.status as any);
    }

    const rawEnvKey =
      (c.env as any)?.VEX_EVENTS_TOKEN ||
      (c.env as any)?.VEX_EVENTS_API_KEY ||
      (c.env as any)?.VEX_API_KEY ||
      (c.env as any)?.VEX_TOKEN ||
      (typeof process !== "undefined"
        ? process.env?.VEX_EVENTS_TOKEN ||
          process.env?.VEX_EVENTS_API_KEY ||
          process.env?.VEX_API_KEY ||
          process.env?.VEX_TOKEN
        : "");

    const envKey = typeof rawEnvKey === "string" ? rawEnvKey.trim() : "";

    let authHeader = c.req.header("Authorization");
    if (!authHeader && envKey) {
      authHeader = envKey.startsWith("Bearer ") ? envKey : `Bearer ${envKey}`;
    }

    const isDirectVex = Boolean(authHeader);
    const upstreamUrl = isDirectVex
      ? new URL(`https://events.vex.com/api/v2/${rawPath}`)
      : new URL(`https://roboref.app/api/vexevents/${rawPath}`);
    upstreamUrl.search = isDirectVex ? cleanSearch : url.search;

    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "RoboRef/1.0",
    };
    if (authHeader) {
      headers["Authorization"] = authHeader;
    }

    try {
      let response = await fetch(upstreamUrl.toString(), {
        method: "GET",
        headers,
      });

      if (!response.ok && !isDirectVex) {
        const testFallbackUrl = new URL(`https://test.roboref.app/api/vexevents/${rawPath}`);
        testFallbackUrl.search = url.search;
        const testResp = await fetch(testFallbackUrl.toString(), { method: "GET", headers });
        if (testResp.ok) {
          response = testResp;
        }
      }

      const bodyText = await response.text();
      const status = response.status;
      const contentType = response.headers.get("content-type") || "application/json";

      if (response.ok) {
        const ttlSecs = cacheDurationSeconds(rawPath, bodyText);
        let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
        try {
          const execCtx = c.executionCtx;
          if (execCtx && typeof execCtx.waitUntil === "function") {
            waitUntil = (promise) => execCtx.waitUntil(promise);
          }
        } catch {
          // No ExecutionContext outside Cloudflare Workers
        }
        await vexEventsCache.set(
          cacheKey,
          rawPath,
          canonicalSearch,
          { body: bodyText, status, contentType, ttlSecs },
          waitUntil
        );
        if (forceRefresh) {
          c.header("Cache-Control", "no-cache, no-store, must-revalidate");
        } else {
          c.header("Cache-Control", `public, max-age=${ttlSecs}`);
        }
      }

      c.header("Content-Type", contentType);
      c.header("X-RoboRef-Cache", "MISS");
      return c.body(bodyText, status as any);
    } catch (e: any) {
      return c.json({ error: "Failed to proxy request to VEX Events API", details: e?.message }, 502);
    }
  });

  function getShareAuthMode(env?: AppEnv["Bindings"]): ShareAuthMode {
    return options?.shareAuthMode ?? resolveShareAuthMode(env?.SHARE_AUTH_MODE);
  }

  const nextSessionToken = options?.generateSessionToken ?? generateSessionToken;

  function withSessionExpiry(session: ShareSessionRecord, retentionDays: number): ShareSessionRecord {
    const safeDays = Math.max(1, retentionDays);
    return {
      ...sanitizeShareSession(session),
      expiresAt: session.updatedAt + safeDays * MS_PER_DAY,
    };
  }

  async function expireSessionIfNeeded(
    storage: StorageAdapter,
    photoStore: PhotoBlobStore | undefined,
    session: ShareSessionRecord,
    retentionDays: number,
    nowMs: number = Date.now(),
    notifier: ShareEventNotifier | undefined = shareEvents
  ): Promise<boolean> {
    if (!isSessionExpired(session, retentionDays, nowMs)) {
      return false;
    }
    try {
      if (storage.purgeExpiredSessions) {
        await purgeExpiredSessions(storage, photoStore, retentionDays, nowMs, notifier);
      } else {
        await storage.deleteShareSession(session.id);
        if (notifier) {
          try {
            await Promise.resolve(notifier.closeSession(session.id, "expired"));
          } catch (notifyErr) {
            console.error("Failed to close expired share session event stream:", notifyErr);
          }
        }
      }
    } catch (err) {
      console.error("Failed to lazily purge expired share session:", err);
    }
    return true;
  }

  async function filterActiveShares(
    storage: StorageAdapter,
    photoStore: PhotoBlobStore | undefined,
    sessions: ShareSessionRecord[],
    retentionDays: number,
    nowMs: number = Date.now(),
    notifier: ShareEventNotifier | undefined = shareEvents
  ): Promise<ShareSessionRecord[]> {
    const active: ShareSessionRecord[] = [];
    const expired: ShareSessionRecord[] = [];
    for (const session of sessions) {
      if (isSessionExpired(session, retentionDays, nowMs)) {
        expired.push(session);
      } else {
        active.push(session);
      }
    }
    if (expired.length > 0) {
      try {
        if (storage.purgeExpiredSessions) {
          await purgeExpiredSessions(storage, photoStore, retentionDays, nowMs, notifier);
        } else {
          for (const session of expired) {
            await storage.deleteShareSession(session.id);
            if (notifier) {
              try {
                await Promise.resolve(notifier.closeSession(session.id, "expired"));
              } catch (notifyErr) {
                console.error("Failed to close expired share session event stream:", notifyErr);
              }
            }
          }
        }
      } catch (err) {
        console.error("Failed to lazily purge expired share sessions:", err);
      }
    }
    return active;
  }

  async function authorizeShareSync(
    storage: StorageAdapter,
    sku: string,
    rawShareId: string | undefined,
    rawDeviceId: string | undefined,
    retentionDays: number = DEFAULT_SESSION_RETENTION_DAYS,
    photoStore?: PhotoBlobStore,
    rawToken?: string,
    authMode: ShareAuthMode = "compat"
  ): Promise<
    | { ok: true; shareId: string; deviceId: string; usedLegacyAuth: boolean }
    | {
        ok: false;
        status: 400 | 401 | 403 | 404 | 410;
        error: string;
        code?: string;
        expired?: boolean;
      }
  > {
    const shareId = rawShareId?.trim().toUpperCase();
    const deviceId = rawDeviceId?.trim();

    if (!shareId || (!deviceId && !rawToken)) {
      return {
        ok: false,
        status: 400,
        error: "Missing required parameters: shareId and deviceId",
      };
    }

    const session = await storage.getShareSession(shareId);
    if (!session) {
      return {
        ok: false,
        status: 404,
        error: "Share session not found or has ended",
      };
    }

    if (await expireSessionIfNeeded(storage, photoStore, session, retentionDays)) {
      return {
        ok: false,
        status: 410,
        error: "Share session has expired due to inactivity",
        expired: true,
      };
    }

    if (session.sku.trim().toUpperCase() !== sku.trim().toUpperCase()) {
      return {
        ok: false,
        status: 403,
        error: "Share session does not match event SKU",
      };
    }

    const auth = await authenticateShareParticipant({
      session,
      claimedDeviceId: deviceId || undefined,
      rawToken,
      authMode,
    });
    if (!auth.ok) {
      return {
        ok: false,
        status: auth.status,
        error: auth.error,
        ...(auth.code ? { code: auth.code } : {}),
      };
    }

    return {
      ok: true,
      shareId: session.id,
      deviceId: auth.deviceId,
      usedLegacyAuth: auth.usedLegacyAuth,
    };
  }

  // Fetch changes since a specific version
  app.get("/api/sync/pull", async (c) => {
    const sku = c.req.query("sku");
    const since = parseInt(c.req.query("since") || "0", 10);

    if (!sku) {
      return c.json({ error: "Missing required 'sku' query parameter" }, 400);
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const auth = await authorizeShareSync(
      storage,
      sku,
      c.req.query("shareId"),
      c.req.query("deviceId"),
      sessionRetentionDays,
      photoStore,
      extractSessionToken(c.req),
      getShareAuthMode(c.env)
    );
    if (!auth.ok) {
      return c.json(
        auth.expired
          ? { error: auth.error, expired: true, ended: true }
          : { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    const changes = await storage.getNotesSince(sku, since, auth.shareId);
    const latestVersion = changes.reduce((max, n) => Math.max(max, n.version), since);

    return c.json({
      sku,
      latestVersion,
      changes,
    });
  });

  // Push batches of locally recorded notes / updates
  app.post("/api/sync/push", async (c) => {
    const body = await c.req.json<SyncPushPayload>();

    if (!body.sku || !Array.isArray(body.changes)) {
      return c.json({ error: "Invalid payload format" }, 400);
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const auth = await authorizeShareSync(
      storage,
      body.sku,
      body.shareId,
      body.deviceId,
      sessionRetentionDays,
      photoStore,
      extractSessionToken(c.req, body.sessionToken),
      getShareAuthMode(c.env)
    );
    if (!auth.ok) {
      return c.json(
        auth.expired
          ? { error: auth.error, expired: true, ended: true }
          : { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    const result = await storage.applyNoteChanges(body.sku, body.changes, auth.shareId);
    if (body.changes.length > 0) {
      if (storage.touchShareSession) {
        await storage.touchShareSession(auth.shareId, Date.now());
      }
      await dispatchRealtime(c, () =>
        shareEvents!.notify({
          type: "notes_changed",
          shareId: auth.shareId,
          sku: body.sku,
          timestamp: Date.now(),
          actorDeviceId: auth.deviceId,
          latestVersion: result.latestVersion,
        })
      );
    }

    return c.json({
      success: true,
      sku: body.sku,
      latestVersion: result.latestVersion,
      appliedCount: body.changes.length,
    });
  });

  const nextShareCode = options?.generateShareCode ?? generateShareCode;
  const maxShareCodeAttempts =
    options?.maxShareCodeAttempts &&
    Number.isInteger(options.maxShareCodeAttempts) &&
    options.maxShareCodeAttempts >= 1
      ? options.maxShareCodeAttempts
      : MAX_SHARE_CODE_ATTEMPTS;

  function generateShareCode(): string {
    const chars = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    let code = "";
    for (let i = 0; i < 6; i++) {
      code += chars[bytes[i] & 31];
    }
    return code;
  }

  // Check existing active shares for an event SKU
  app.get("/api/share/check", async (c) => {
    const sku = c.req.query("sku");
    if (!sku) {
      return c.json({ error: "Missing required 'sku' query parameter" }, 400);
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const rawShares = await storage.getActiveSharesForSku(sku);
    const activeShares = await filterActiveShares(storage, photoStore, rawShares, sessionRetentionDays);

    return c.json({
      sku,
      activeShares: activeShares.map((s) => ({
        sku: s.sku,
        adminRefereeName: s.adminRefereeName,
        participantCount: s.participants.length,
        createdAt: s.createdAt,
      })),
    });
  });

  // Create a new share session for an event
  app.post("/api/share/create", async (c) => {
    const body = await c.req.json<{
      sku: string;
      adminDeviceId: string;
      adminRefereeName: string;
      force?: boolean;
      escalateToDqThreshold?: unknown;
      sessionToken?: unknown;
    }>();

    const sku = typeof body.sku === "string" ? body.sku.trim() : "";
    const adminDeviceId =
      typeof body.adminDeviceId === "string" ? body.adminDeviceId.trim() : "";
    const adminRefereeName =
      typeof body.adminRefereeName === "string" ? body.adminRefereeName.trim() : "";

    if (!sku || !adminDeviceId || !adminRefereeName) {
      return c.json({ error: "Missing required fields: sku, adminDeviceId, adminRefereeName" }, 400);
    }

    let parsedThreshold: number | undefined;
    if (body.escalateToDqThreshold !== undefined && body.escalateToDqThreshold !== null) {
      if (!isValidEscalateToDqThreshold(body.escalateToDqThreshold)) {
        return c.json(
          {
            error: `Invalid escalateToDqThreshold: must be ${ESCALATE_TO_DQ_OFF} (off) or an integer between ${MIN_ESCALATE_TO_DQ_THRESHOLD} and ${MAX_ESCALATE_TO_DQ_THRESHOLD}`,
          },
          400
        );
      }
      parsedThreshold = body.escalateToDqThreshold;
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const authMode = getShareAuthMode(c.env);
    const rawToken = extractSessionToken(c.req, body.sessionToken);
    const rawShares = await storage.getActiveSharesForSku(sku);
    const activeShares = await filterActiveShares(storage, photoStore, rawShares, sessionRetentionDays);

    // If active share exists and user did not specify force, warn user
    if (activeShares.length > 0 && !body.force) {
      const existingSharesSummary = activeShares.map((s) => ({
        sku: s.sku,
        adminRefereeName: s.adminRefereeName,
        participantCount: s.participants.length,
        createdAt: s.createdAt,
      }));
      const hostedByCaller = activeShares.find((s) => isSessionAdmin(s, adminDeviceId));
      if (hostedByCaller) {
        if (rawToken) {
          const auth = await authenticateShareParticipant({
            session: hostedByCaller,
            claimedDeviceId: adminDeviceId,
            rawToken,
            authMode,
            requireAdmin: true,
          });
          if (auth.ok) {
            return c.json({
              success: true,
              session: withSessionExpiry(hostedByCaller, sessionRetentionDays),
              isExisting: true,
              sessionToken: rawToken,
            });
          }
        } else if (authMode === "compat") {
          c.header("X-Share-Auth-Mode", "compat");
          return c.json({
            success: true,
            session: withSessionExpiry(hostedByCaller, sessionRetentionDays),
            isExisting: true,
          });
        }
      }

      const existing = activeShares[0];
      return c.json(
        {
          error: "SHARE_ALREADY_EXISTS",
          message: `A share session for ${sku} already exists and is hosted by ${existing.adminRefereeName}`,
          existingShares: existingSharesSummary,
        },
        409
      );
    }

    const now = Date.now();
    const sessionToken = nextSessionToken();
    const tokenHash = await hashSessionToken(sessionToken);
    let session: ShareSessionRecord | null = null;
    for (let attempt = 0; attempt < maxShareCodeAttempts; attempt++) {
      const shareId = nextShareCode();
      try {
        session = await storage.createShareSession({
          id: shareId,
          sku,
          adminDeviceId,
          adminRefereeName,
          createdAt: now,
          updatedAt: now,
          ...(parsedThreshold !== undefined ? { escalateToDqThreshold: parsedThreshold } : {}),
          participants: [
            {
              deviceId: adminDeviceId,
              refereeName: adminRefereeName,
              role: "admin",
              joinedAt: now,
              tokenHash,
            },
          ],
        });
        break;
      } catch (err) {
        if (isShareIdCollisionError(err)) {
          continue;
        }
        throw err;
      }
    }

    if (!session) {
      return c.json(
        {
          error: "SHARE_CODE_COLLISION",
          message: "Unable to generate a unique share code. Please try again.",
        },
        503
      );
    }

    return c.json({
      success: true,
      session: withSessionExpiry(session, sessionRetentionDays),
      sessionToken,
    });
  });

  // Real-time change notification stream (SSE on Node.js / WebSocket on Cloudflare Workers)
  app.get("/api/share/events", async (c) => {
    if (!shareEvents) {
      return c.json(
        {
          error: "REALTIME_UNAVAILABLE",
          fallbackToPolling: true,
          message: "Real-time sync notifications are not configured on this server",
        },
        501
      );
    }

    const shareId = c.req.query("shareId")?.trim().toUpperCase();
    const deviceId = c.req.query("deviceId")?.trim();
    const sku = c.req.query("sku")?.trim();
    const rawToken = extractSessionToken(c.req);

    if (!shareId || (!deviceId && !rawToken)) {
      return c.json(
        { error: "Missing required query parameters: shareId and deviceId" },
        400
      );
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const session = await storage.getShareSession(shareId);

    if (!session) {
      return c.json({ error: "Share session not found or has ended", ended: true }, 404);
    }

    if (
      await expireSessionIfNeeded(
        storage,
        photoStore,
        session,
        sessionRetentionDays,
        Date.now(),
        shareEvents
      )
    ) {
      return c.json(
        { error: "Share session has expired due to inactivity", expired: true, ended: true },
        410
      );
    }

    if (sku && session.sku.trim().toUpperCase() !== sku.toUpperCase()) {
      return c.json({ error: "Share session does not match event SKU" }, 403);
    }

    const auth = await authenticateShareParticipant({
      session,
      claimedDeviceId: deviceId || undefined,
      rawToken,
      authMode: getShareAuthMode(c.env),
    });
    if (!auth.ok) {
      return c.json(
        {
          error: auth.error,
          ...(auth.code ? { code: auth.code } : {}),
        },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    return await shareEvents.subscribe({
      shareId: session.id,
      sku: session.sku,
      deviceId: auth.deviceId,
      request: c.req.raw,
      signal: c.req.raw.signal,
    });
  });

  // Get share session status and participants
  app.get("/api/share/status", async (c) => {
    const shareId = c.req.query("shareId")?.trim().toUpperCase();
    const deviceId = c.req.query("deviceId")?.trim();
    const rawToken = extractSessionToken(c.req);

    if (!shareId) {
      return c.json({ error: "Missing required 'shareId' query parameter" }, 400);
    }
    if (!deviceId && !rawToken) {
      return c.json({ error: "Missing required 'deviceId' query parameter" }, 400);
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const session = await storage.getShareSession(shareId);

    if (!session) {
      return c.json({ error: "Share session not found or has ended", ended: true }, 404);
    }

    if (await expireSessionIfNeeded(storage, photoStore, session, sessionRetentionDays)) {
      return c.json(
        { error: "Share session has expired due to inactivity", expired: true, ended: true },
        410
      );
    }

    const auth = await authenticateShareParticipant({
      session,
      claimedDeviceId: deviceId || undefined,
      rawToken,
      authMode: getShareAuthMode(c.env),
    });
    if (!auth.ok) {
      return c.json(
        {
          error: auth.error,
          ...(auth.code ? { code: auth.code } : {}),
          ...(auth.isParticipant === false ? { isParticipant: false } : {}),
        },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    return c.json({
      success: true,
      session: withSessionExpiry(session, sessionRetentionDays),
      isParticipant: true,
      role: auth.isAdmin ? "admin" : "member",
    });
  });

  // Join an existing share session
  app.post("/api/share/join", async (c) => {
    const body = await c.req.json<{
      shareId?: string;
      sku?: string;
      deviceId: string;
      refereeName: string;
      sessionToken?: unknown;
    }>();

    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    const refereeName = typeof body.refereeName === "string" ? body.refereeName.trim() : "";
    const requestedSku = typeof body.sku === "string" ? body.sku.trim() : "";

    if (!deviceId || !refereeName) {
      return c.json({ error: "Missing required fields: deviceId, refereeName" }, 400);
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const authMode = getShareAuthMode(c.env);
    const targetShareId = body.shareId?.trim().toUpperCase();

    if (!targetShareId) {
      return c.json({ error: "Missing required field: shareId" }, 400);
    }

    const session = await storage.getShareSession(targetShareId);
    if (!session) {
      return c.json({ error: "Share session not found or has ended" }, 404);
    }

    if (await expireSessionIfNeeded(storage, photoStore, session, sessionRetentionDays)) {
      return c.json(
        { error: "Share session has expired due to inactivity", expired: true, ended: true },
        410
      );
    }

    if (requestedSku && session.sku.trim().toUpperCase() !== requestedSku.toUpperCase()) {
      return c.json(
        {
          error: "Share session does not match event SKU",
          code: "SKU_MISMATCH",
        },
        403
      );
    }

    const rawToken = extractSessionToken(c.req, body.sessionToken);
    const existingParticipant = session.participants.find((p) => p.deviceId === deviceId);

    if (existingParticipant) {
      if (rawToken) {
        const tokenHash = await hashSessionToken(rawToken);
        if (
          !existingParticipant.tokenHash ||
          !constantTimeEqual(existingParticipant.tokenHash, tokenHash)
        ) {
          return c.json(
            {
              error: "Invalid session token for existing participant",
              code: "INVALID_SESSION_TOKEN",
            },
            403
          );
        }
      } else if (authMode === "strict") {
        return c.json(
          {
            error: "Session token is required to rejoin as an existing participant",
            code: "SESSION_TOKEN_REQUIRED",
          },
          403
        );
      }

      const updated = await storage.addParticipant(targetShareId, {
        deviceId,
        refereeName,
        role: isParticipantAdmin(session, existingParticipant) ? "admin" : "member",
        joinedAt: Date.now(),
        ...(existingParticipant.tokenHash ? { tokenHash: existingParticipant.tokenHash } : {}),
      });

      if (updated) {
        await dispatchRealtime(c, () =>
          shareEvents!.notify({
            type: "session_updated",
            shareId: updated.id,
            sku: updated.sku,
            timestamp: Date.now(),
            actorDeviceId: deviceId,
            targetDeviceId: deviceId,
            action: "joined",
          })
        );
      }

      if (!rawToken) {
        c.header("X-Share-Auth-Mode", "compat");
      }

      return c.json({
        success: true,
        session: updated ? withSessionExpiry(updated, sessionRetentionDays) : null,
        ...(rawToken ? { sessionToken: rawToken } : {}),
      });
    }

    const sessionToken = nextSessionToken();
    const tokenHash = await hashSessionToken(sessionToken);

    const updated = await storage.addParticipant(targetShareId, {
      deviceId,
      refereeName,
      role: "member",
      joinedAt: Date.now(),
      tokenHash,
    });

    if (updated) {
      await dispatchRealtime(c, () =>
        shareEvents!.notify({
          type: "session_updated",
          shareId: updated.id,
          sku: updated.sku,
          timestamp: Date.now(),
          actorDeviceId: deviceId,
          targetDeviceId: deviceId,
          action: "joined",
        })
      );
    }

    return c.json({
      success: true,
      session: updated ? withSessionExpiry(updated, sessionRetentionDays) : null,
      sessionToken,
    });
  });

  // Update referee name across connected sessions
  app.post("/api/share/update-name", async (c) => {
    const body = await c.req.json<{
      deviceId: string;
      refereeName: string;
      shareId?: string;
      sku?: string;
      adminDeviceId?: string;
      sessionToken?: unknown;
    }>();

    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    const refereeName = typeof body.refereeName === "string" ? body.refereeName.trim() : "";

    if (!deviceId || !refereeName) {
      return c.json({ error: "Missing required fields: deviceId, refereeName" }, 400);
    }

    const hasAdminDeviceId = body.adminDeviceId !== undefined;
    const adminDeviceId = typeof body.adminDeviceId === "string" ? body.adminDeviceId.trim() : "";
    if (hasAdminDeviceId && !adminDeviceId) {
      return c.json({ error: "Invalid adminDeviceId" }, 400);
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const authMode = getShareAuthMode(c.env);
    const rawToken = extractSessionToken(c.req, body.sessionToken);
    let targetShareId = body.shareId?.trim().toUpperCase();
    let actorDeviceId = hasAdminDeviceId ? adminDeviceId : deviceId;
    let usedLegacyAuth = false;
    let explicitShareIds: string[] | undefined;

    if (hasAdminDeviceId) {
      if (!targetShareId && body.sku) {
        const rawActive = await storage.getActiveSharesForSku(body.sku);
        const active = await filterActiveShares(storage, photoStore, rawActive, sessionRetentionDays);
        if (!rawToken && authMode === "strict") {
          return c.json(
            { error: "Missing session token", code: "SESSION_TOKEN_REQUIRED" },
            401
          );
        }
        let matchingSession: ShareSessionRecord | undefined;
        let sawInvalidToken = false;
        for (const s of active) {
          const hasTarget =
            s.adminDeviceId === deviceId || s.participants.some((p) => p.deviceId === deviceId);
          if (!hasTarget) continue;
          const auth = await authenticateShareParticipant({
            session: s,
            claimedDeviceId: adminDeviceId,
            rawToken,
            authMode,
            requireAdmin: true,
            adminError: "Only the session admin can rename other participants",
          });
          if (auth.ok) {
            matchingSession = s;
            actorDeviceId = auth.deviceId;
            usedLegacyAuth = auth.usedLegacyAuth;
            break;
          }
          if (auth.status === 401) {
            sawInvalidToken = true;
          }
        }
        if (matchingSession) {
          targetShareId = matchingSession.id;
        } else {
          const targetInOtherSession = active.some(
            (s) => s.adminDeviceId === deviceId || s.participants.some((p) => p.deviceId === deviceId)
          );
          if (targetInOtherSession) {
            if (sawInvalidToken) {
              return c.json(
                { error: "Invalid session token", code: "INVALID_SESSION_TOKEN" },
                401
              );
            }
            return c.json({ error: "Only the session admin can rename other participants" }, 403);
          }
          return c.json({ error: "Share session not found" }, 404);
        }
      }

      if (!targetShareId) {
        return c.json({ error: "Missing required field: shareId" }, 400);
      }

      const existing = await storage.getShareSession(targetShareId);
      if (!existing) {
        return c.json({ error: "Share session not found" }, 404);
      }

      if (await expireSessionIfNeeded(storage, photoStore, existing, sessionRetentionDays)) {
        return c.json(
          { error: "Share session has expired due to inactivity", expired: true, ended: true },
          410
        );
      }

      if (body.sku && existing.sku.trim().toUpperCase() !== body.sku.trim().toUpperCase()) {
        return c.json({ error: "Share session does not match event SKU" }, 403);
      }

      const auth = await authenticateShareParticipant({
        session: existing,
        claimedDeviceId: adminDeviceId,
        rawToken,
        authMode,
        requireAdmin: true,
        adminError: "Only the session admin can rename other participants",
      });
      if (!auth.ok) {
        return c.json(
          { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
          auth.status
        );
      }
      actorDeviceId = auth.deviceId;
      usedLegacyAuth = auth.usedLegacyAuth;

      if (
        existing.adminDeviceId !== deviceId &&
        !existing.participants.some((p) => p.deviceId === deviceId)
      ) {
        return c.json({ error: "Participant not found in share session" }, 404);
      }
    } else if (targetShareId) {
      const existing = await storage.getShareSession(targetShareId);
      if (!existing) {
        if (!rawToken && authMode === "strict") {
          return c.json(
            { error: "Missing session token", code: "SESSION_TOKEN_REQUIRED" },
            401
          );
        }
        return c.json({
          success: true,
          session: null,
          updatedSessions: [],
        });
      }
      if (await expireSessionIfNeeded(storage, photoStore, existing, sessionRetentionDays)) {
        return c.json(
          { error: "Share session has expired due to inactivity", expired: true, ended: true },
          410
        );
      }
      if (body.sku && existing.sku.trim().toUpperCase() !== body.sku.trim().toUpperCase()) {
        return c.json({ error: "Share session does not match event SKU" }, 403);
      }
      if (rawToken) {
        const auth = await authenticateShareParticipant({
          session: existing,
          rawToken,
          authMode,
        });
        if (!auth.ok) {
          return c.json(
            { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
            auth.status
          );
        }
        actorDeviceId = auth.deviceId;
        if (auth.deviceId !== deviceId) {
          if (!auth.isAdmin) {
            return c.json({ error: "Only the session admin can rename other participants" }, 403);
          }
          if (
            existing.adminDeviceId !== deviceId &&
            !existing.participants.some((p) => p.deviceId === deviceId)
          ) {
            return c.json({ error: "Participant not found in share session" }, 404);
          }
        }
      } else if (authMode === "strict") {
        return c.json(
          { error: "Missing session token", code: "SESSION_TOKEN_REQUIRED" },
          401
        );
      } else {
        const isMember =
          existing.adminDeviceId === deviceId ||
          existing.participants.some((p) => p.deviceId === deviceId);
        if (!isMember) {
          return c.json({
            success: true,
            session: null,
            updatedSessions: [],
          });
        }
        usedLegacyAuth = true;
      }
    } else if (body.sku) {
      const rawActive = await storage.getActiveSharesForSku(body.sku);
      const active = await filterActiveShares(storage, photoStore, rawActive, sessionRetentionDays);
      const memberSession = active.find(
        (s) => s.adminDeviceId === deviceId || s.participants.some((p) => p.deviceId === deviceId)
      );
      if (!memberSession) {
        if (!rawToken && authMode === "strict") {
          return c.json(
            { error: "Missing session token", code: "SESSION_TOKEN_REQUIRED" },
            401
          );
        }
        return c.json({
          success: true,
          session: null,
          updatedSessions: [],
        });
      }
      const auth = await authenticateShareParticipant({
        session: memberSession,
        claimedDeviceId: deviceId,
        rawToken,
        authMode,
      });
      if (!auth.ok) {
        return c.json(
          { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
          auth.status
        );
      }
      actorDeviceId = auth.deviceId;
      usedLegacyAuth = auth.usedLegacyAuth;
      targetShareId = memberSession.id;
    } else {
      if (!rawToken && authMode === "strict") {
        return c.json(
          { error: "Missing session token", code: "SESSION_TOKEN_REQUIRED" },
          401
        );
      }
      if (storage.getShareSessionsForDevice) {
        const rawSessions = await storage.getShareSessionsForDevice(deviceId);
        const active = await filterActiveShares(
          storage,
          photoStore,
          rawSessions,
          sessionRetentionDays
        );
        if (rawToken) {
          const matchedIds: string[] = [];
          for (const s of active) {
            const auth = await authenticateShareParticipant({
              session: s,
              claimedDeviceId: deviceId,
              rawToken,
              authMode,
            });
            if (auth.ok) {
              matchedIds.push(s.id);
              actorDeviceId = auth.deviceId;
            }
          }
          if (active.length > 0 && matchedIds.length === 0) {
            return c.json(
              { error: "Invalid session token", code: "INVALID_SESSION_TOKEN" },
              401
            );
          }
          explicitShareIds = matchedIds;
        } else {
          usedLegacyAuth = true;
          explicitShareIds = active.map((s) => s.id);
        }
      } else if (authMode === "strict") {
        return c.json({ error: "Missing required field: shareId" }, 400);
      } else {
        usedLegacyAuth = true;
      }
    }

    let rawUpdatedSessions: ShareSessionRecord[];
    if (explicitShareIds) {
      rawUpdatedSessions = [];
      for (const sid of explicitShareIds) {
        const updatedForShare = await storage.updateParticipantName(deviceId, refereeName, sid);
        rawUpdatedSessions.push(...updatedForShare);
      }
    } else {
      rawUpdatedSessions = await storage.updateParticipantName(
        deviceId,
        refereeName,
        targetShareId
      );
    }

    const updatedSessions = rawUpdatedSessions
      .filter(
        (s) =>
          !isSessionExpired(s, sessionRetentionDays) &&
          (s.adminDeviceId === deviceId || s.participants.some((p) => p.deviceId === deviceId))
      )
      .map((s) => withSessionExpiry(s, sessionRetentionDays));

    if (updatedSessions.length > 0) {
      await dispatchRealtime(c, async () => {
        for (const s of updatedSessions) {
          await shareEvents!.notify({
            type: "session_updated",
            shareId: s.id,
            sku: s.sku,
            timestamp: Date.now(),
            actorDeviceId,
            targetDeviceId: deviceId,
            action: "renamed",
          });
        }
      });
    }

    if (usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    return c.json({
      success: true,
      session: updatedSessions[0] || null,
      updatedSessions,
    });
  });

  // Admin updates shared event settings (e.g. Escalate to DQ threshold)
  app.post("/api/share/update-settings", async (c) => {
    const body = await c.req.json<{
      shareId?: unknown;
      adminDeviceId?: unknown;
      escalateToDqThreshold?: unknown;
      sessionToken?: unknown;
    }>();

    const shareId = typeof body.shareId === "string" ? body.shareId.trim().toUpperCase() : "";
    const adminDeviceId =
      typeof body.adminDeviceId === "string" ? body.adminDeviceId.trim() : "";
    const rawToken = extractSessionToken(c.req, body.sessionToken);

    if (!shareId || (!adminDeviceId && !rawToken)) {
      return c.json({ error: "Missing required fields: shareId, adminDeviceId" }, 400);
    }

    if (!isValidEscalateToDqThreshold(body.escalateToDqThreshold)) {
      return c.json(
        {
          error: `Invalid escalateToDqThreshold: must be ${ESCALATE_TO_DQ_OFF} (off) or an integer between ${MIN_ESCALATE_TO_DQ_THRESHOLD} and ${MAX_ESCALATE_TO_DQ_THRESHOLD}`,
        },
        400
      );
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const session = await storage.getShareSession(shareId);

    if (!session) {
      return c.json({ error: "Share session not found", ended: true }, 404);
    }

    if (await expireSessionIfNeeded(storage, photoStore, session, sessionRetentionDays)) {
      return c.json(
        { error: "Share session has expired due to inactivity", expired: true, ended: true },
        410
      );
    }

    const auth = await authenticateShareParticipant({
      session,
      claimedDeviceId: adminDeviceId || undefined,
      rawToken,
      authMode: getShareAuthMode(c.env),
      requireAdmin: true,
      adminError: "Only the session admin can update event settings",
    });
    if (!auth.ok) {
      return c.json(
        { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    if (!storage.updateShareSettings) {
      return c.json(
        { error: "Updating share settings is not supported by this storage adapter" },
        501
      );
    }

    const updated = await storage.updateShareSettings(shareId, {
      escalateToDqThreshold: body.escalateToDqThreshold,
    });
    if (!updated) {
      return c.json({ error: "Share session not found", ended: true }, 404);
    }

    await dispatchRealtime(c, () =>
      shareEvents!.notify({
        type: "session_updated",
        shareId: updated.id,
        sku: updated.sku,
        timestamp: Date.now(),
        actorDeviceId: auth.deviceId,
        action: "settings_updated",
      })
    );

    return c.json({
      success: true,
      session: withSessionExpiry(updated, sessionRetentionDays),
    });
  });

  // Admin promotes or demotes a participant between "admin" and "member"
  app.post("/api/share/update-role", async (c) => {
    const body = await c.req.json<{
      shareId?: unknown;
      adminDeviceId?: unknown;
      targetDeviceId?: unknown;
      role?: unknown;
      sessionToken?: unknown;
    }>();

    const shareId = typeof body.shareId === "string" ? body.shareId.trim().toUpperCase() : "";
    const adminDeviceId =
      typeof body.adminDeviceId === "string" ? body.adminDeviceId.trim() : "";
    const targetDeviceId =
      typeof body.targetDeviceId === "string" ? body.targetDeviceId.trim() : "";
    const rawToken = extractSessionToken(c.req, body.sessionToken);

    if (!shareId || (!adminDeviceId && !rawToken) || !targetDeviceId) {
      return c.json(
        { error: "Missing required fields: shareId, adminDeviceId, targetDeviceId, role" },
        400
      );
    }

    if (!isValidShareParticipantRole(body.role)) {
      return c.json({ error: "Invalid role: must be 'admin' or 'member'" }, 400);
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const session = await storage.getShareSession(shareId);

    if (!session) {
      return c.json({ error: "Share session not found", ended: true }, 404);
    }

    if (await expireSessionIfNeeded(storage, photoStore, session, sessionRetentionDays)) {
      return c.json(
        { error: "Share session has expired due to inactivity", expired: true, ended: true },
        410
      );
    }

    const auth = await authenticateShareParticipant({
      session,
      claimedDeviceId: adminDeviceId || undefined,
      rawToken,
      authMode: getShareAuthMode(c.env),
      requireAdmin: true,
      adminError: "Only a session admin can update participant roles",
    });
    if (!auth.ok) {
      return c.json(
        { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    if (!session.participants.some((p) => p.deviceId === targetDeviceId)) {
      return c.json({ error: "Participant not found in share session" }, 404);
    }

    if (!storage.updateParticipantRole) {
      return c.json(
        { error: "Updating participant roles is not supported by this storage adapter" },
        501
      );
    }

    try {
      const updated = await storage.updateParticipantRole(shareId, targetDeviceId, body.role);
      if (!updated) {
        return c.json({ error: "Participant not found in share session" }, 404);
      }

      await dispatchRealtime(c, () =>
        shareEvents!.notify({
          type: "session_updated",
          shareId: updated.id,
          sku: updated.sku,
          timestamp: Date.now(),
          actorDeviceId: auth.deviceId,
          targetDeviceId,
          action: "role_updated",
        })
      );

      return c.json({
        success: true,
        session: withSessionExpiry(updated, sessionRetentionDays),
      });
    } catch (e: any) {
      if (e?.message === CANNOT_DEMOTE_LAST_ADMIN) {
        return c.json(
          {
            error: CANNOT_DEMOTE_LAST_ADMIN,
            message:
              "Cannot demote the last remaining admin in the share session. Promote another participant first.",
          },
          400
        );
      }
      return c.json({ error: e?.message || "Failed to update participant role" }, 500);
    }
  });

  // Atomically transfer admin role to another active participant (demoting caller to member)
  app.post("/api/share/transfer-admin", async (c) => {
    const body = await c.req.json<{
      shareId?: unknown;
      adminDeviceId?: unknown;
      newAdminDeviceId?: unknown;
      sessionToken?: unknown;
    }>();

    const shareId = typeof body.shareId === "string" ? body.shareId.trim().toUpperCase() : "";
    const adminDeviceId =
      typeof body.adminDeviceId === "string" ? body.adminDeviceId.trim() : "";
    const newAdminDeviceId =
      typeof body.newAdminDeviceId === "string" ? body.newAdminDeviceId.trim() : "";
    const rawToken = extractSessionToken(c.req, body.sessionToken);

    if (!shareId || (!adminDeviceId && !rawToken) || !newAdminDeviceId) {
      return c.json(
        { error: "Missing required fields: shareId, adminDeviceId, newAdminDeviceId" },
        400
      );
    }

    if (adminDeviceId && newAdminDeviceId === adminDeviceId) {
      return c.json(
        {
          error: CANNOT_TRANSFER_ADMIN_TO_SELF,
          message: "Cannot transfer admin role to yourself",
        },
        400
      );
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const session = await storage.getShareSession(shareId);

    if (!session) {
      return c.json({ error: "Share session not found", ended: true }, 404);
    }

    if (await expireSessionIfNeeded(storage, photoStore, session, sessionRetentionDays)) {
      return c.json(
        { error: "Share session has expired due to inactivity", expired: true, ended: true },
        410
      );
    }

    const auth = await authenticateShareParticipant({
      session,
      claimedDeviceId: adminDeviceId || undefined,
      rawToken,
      authMode: getShareAuthMode(c.env),
      requireAdmin: true,
      adminError: "Only a session admin can transfer admin ownership",
    });
    if (!auth.ok) {
      return c.json(
        { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    if (newAdminDeviceId === auth.deviceId) {
      return c.json(
        {
          error: CANNOT_TRANSFER_ADMIN_TO_SELF,
          message: "Cannot transfer admin role to yourself",
        },
        400
      );
    }

    if (!session.participants.some((p) => p.deviceId === newAdminDeviceId)) {
      return c.json({ error: "Participant not found in share session" }, 404);
    }

    if (!storage.transferAdmin) {
      return c.json(
        { error: "Transferring admin ownership is not supported by this storage adapter" },
        501
      );
    }

    try {
      const updated = await storage.transferAdmin(shareId, auth.deviceId, newAdminDeviceId);
      if (!updated) {
        return c.json({ error: "Participant not found in share session" }, 404);
      }

      await dispatchRealtime(c, () =>
        shareEvents!.notify({
          type: "session_updated",
          shareId: updated.id,
          sku: updated.sku,
          timestamp: Date.now(),
          actorDeviceId: auth.deviceId,
          targetDeviceId: newAdminDeviceId,
          action: "admin_transferred",
        })
      );

      return c.json({
        success: true,
        session: withSessionExpiry(updated, sessionRetentionDays),
      });
    } catch (e: any) {
      if (e?.message === CANNOT_TRANSFER_ADMIN_TO_SELF) {
        return c.json(
          {
            error: CANNOT_TRANSFER_ADMIN_TO_SELF,
            message: "Cannot transfer admin role to yourself",
          },
          400
        );
      }
      return c.json({ error: e?.message || "Failed to transfer admin ownership" }, 500);
    }
  });

  // Immediately close a share session and purge its notes, photo metadata, and photo blobs
  app.post("/api/share/close", async (c) => {
    const body = await c.req.json<{
      shareId?: unknown;
      adminDeviceId?: unknown;
      sessionToken?: unknown;
    }>();

    const shareId = typeof body.shareId === "string" ? body.shareId.trim().toUpperCase() : "";
    const adminDeviceId =
      typeof body.adminDeviceId === "string" ? body.adminDeviceId.trim() : "";
    const rawToken = extractSessionToken(c.req, body.sessionToken);

    if (!shareId || (!adminDeviceId && !rawToken)) {
      return c.json({ error: "Missing required fields: shareId, adminDeviceId" }, 400);
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const session = await storage.getShareSession(shareId);

    if (!session) {
      return c.json({ error: "Share session not found", ended: true }, 404);
    }

    if (await expireSessionIfNeeded(storage, photoStore, session, sessionRetentionDays)) {
      return c.json(
        { error: "Share session has expired due to inactivity", expired: true, ended: true },
        410
      );
    }

    const auth = await authenticateShareParticipant({
      session,
      claimedDeviceId: adminDeviceId || undefined,
      rawToken,
      authMode: getShareAuthMode(c.env),
      requireAdmin: true,
      adminError: "Only a session admin can close the share session",
    });
    if (!auth.ok) {
      return c.json(
        { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    if (!storage.closeShareSession) {
      return c.json(
        { error: "Closing share sessions is not supported by this storage adapter" },
        501
      );
    }

    try {
      const result = await storage.closeShareSession(shareId);
      if (result.deleted && result.deletedPhotoKeys.length > 0 && photoStore) {
        try {
          await photoStore.delete(result.deletedPhotoKeys);
        } catch (photoErr) {
          console.error("Failed to purge share photos from blob store:", photoErr);
        }
      }

      await dispatchRealtime(c, () =>
        shareEvents!.closeSession(session.id, "closed")
      );

      return c.json({
        success: true,
        deleted: result.deleted,
        shareId: session.id,
        purgedPhotos: result.deletedPhotoKeys.length,
      });
    } catch (e: any) {
      return c.json({ error: e?.message || "Failed to close share session" }, 500);
    }
  });

  // Leave a share session
  app.post("/api/share/leave", async (c) => {
    const body = await c.req.json<{
      shareId?: unknown;
      deviceId?: unknown;
      sessionToken?: unknown;
    }>();

    const shareId = typeof body.shareId === "string" ? body.shareId.trim().toUpperCase() : "";
    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    const rawToken = extractSessionToken(c.req, body.sessionToken);

    if (!shareId || (!deviceId && !rawToken)) {
      return c.json({ error: "Missing required fields: shareId, deviceId" }, 400);
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const authMode = getShareAuthMode(c.env);
    try {
      const existing = await storage.getShareSession(shareId);
      if (!existing) {
        if (!rawToken && authMode === "strict") {
          return c.json(
            { error: "Missing session token", code: "SESSION_TOKEN_REQUIRED" },
            401
          );
        }
        const result = await storage.removeParticipant(shareId, deviceId);
        return c.json({
          success: true,
          deleted: result.deleted,
          remainingCount: result.session ? result.session.participants.length : 0,
        });
      }

      if (isSessionExpired(existing, sessionRetentionDays)) {
        if (!rawToken && authMode === "strict") {
          return c.json(
            { error: "Missing session token", code: "SESSION_TOKEN_REQUIRED" },
            401
          );
        }
        await expireSessionIfNeeded(storage, photoStore, existing, sessionRetentionDays);
        return c.json({
          success: true,
          deleted: true,
          remainingCount: 0,
        });
      }

      const auth = await authenticateShareParticipant({
        session: existing,
        claimedDeviceId: deviceId || undefined,
        rawToken,
        authMode,
      });
      if (!auth.ok) {
        return c.json(
          { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
          auth.status
        );
      }
      if (auth.usedLegacyAuth) {
        c.header("X-Share-Auth-Mode", "compat");
      }

      const result = await storage.removeParticipant(shareId, auth.deviceId);
      if (result.deleted && result.deletedPhotoKeys?.length && photoStore) {
        try {
          await photoStore.delete(result.deletedPhotoKeys);
        } catch (photoErr) {
          console.error("Failed to purge share photos from blob store:", photoErr);
        }
      }
      if (result.deleted) {
        await dispatchRealtime(c, () =>
          shareEvents!.closeSession(shareId, "closed")
        );
      } else {
        await dispatchRealtime(c, async () => {
          await shareEvents!.disconnectParticipant(
            shareId,
            auth.deviceId,
            "left"
          );
          await shareEvents!.notify({
            type: "session_updated",
            shareId: result.session?.id ?? shareId,
            sku: result.session?.sku ?? existing?.sku,
            timestamp: Date.now(),
            actorDeviceId: auth.deviceId,
            targetDeviceId: auth.deviceId,
            action: "left",
          });
        });
      }
      return c.json({
        success: true,
        deleted: result.deleted,
        remainingCount: result.session ? result.session.participants.length : 0,
      });
    } catch (e: any) {
      if (e?.message === ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS) {
        return c.json(
          {
            error: ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS,
            message:
              "The last remaining admin cannot leave while other referees are still in the session. Promote another admin or remove all participants first.",
          },
          400
        );
      }
      return c.json({ error: e?.message || "Failed to leave share session" }, 500);
    }
  });

  // Admin removes/kicks a participant from the share session
  app.post("/api/share/remove-participant", async (c) => {
    const body = await c.req.json<{
      shareId?: unknown;
      adminDeviceId?: unknown;
      targetDeviceId?: unknown;
      sessionToken?: unknown;
    }>();

    const shareId = typeof body.shareId === "string" ? body.shareId.trim().toUpperCase() : "";
    const adminDeviceId =
      typeof body.adminDeviceId === "string" ? body.adminDeviceId.trim() : "";
    const targetDeviceId =
      typeof body.targetDeviceId === "string" ? body.targetDeviceId.trim() : "";
    const rawToken = extractSessionToken(c.req, body.sessionToken);

    if (!shareId || (!adminDeviceId && !rawToken) || !targetDeviceId) {
      return c.json({ error: "Missing required fields: shareId, adminDeviceId, targetDeviceId" }, 400);
    }

    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const session = await storage.getShareSession(shareId);

    if (!session) {
      return c.json({ error: "Share session not found" }, 404);
    }

    if (await expireSessionIfNeeded(storage, photoStore, session, sessionRetentionDays)) {
      return c.json(
        { error: "Share session has expired due to inactivity", expired: true, ended: true },
        410
      );
    }

    const auth = await authenticateShareParticipant({
      session,
      claimedDeviceId: adminDeviceId || undefined,
      rawToken,
      authMode: getShareAuthMode(c.env),
      requireAdmin: true,
      adminError: "Only the session admin can remove participants",
    });
    if (!auth.ok) {
      return c.json(
        { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    if (targetDeviceId === auth.deviceId) {
      return c.json({ error: "Admin cannot remove themselves via this endpoint. Use leave endpoint." }, 400);
    }

    try {
      const result = await storage.removeParticipant(shareId, targetDeviceId);
      await dispatchRealtime(c, async () => {
        await shareEvents!.disconnectParticipant(
          session.id,
          targetDeviceId,
          "removed"
        );
        await shareEvents!.notify({
          type: "session_updated",
          shareId: session.id,
          sku: session.sku,
          timestamp: Date.now(),
          actorDeviceId: auth.deviceId,
          targetDeviceId,
          action: "removed",
        });
      });
      return c.json({
        success: true,
        session: result.session ? withSessionExpiry(result.session, sessionRetentionDays) : null,
      });
    } catch (e: any) {
      if (e?.message === ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS) {
        return c.json(
          {
            error: ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS,
            message:
              "Cannot remove the last remaining admin while other referees are still in the session. Promote another admin or remove all participants first.",
          },
          400
        );
      }
      return c.json({ error: e?.message || "Failed to remove participant" }, 500);
    }
  });

  // --- Incident Photo Endpoints (Authenticated to Active Share Session) ---

  // Upload a compressed incident photo (max 250 KB, up to 20 photos per note)
  app.post("/api/photos/upload", async (c) => {
    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    if (!photoStore || !storage.savePhotoMeta || !storage.getPhotoMeta || !storage.countNotePhotos) {
      return c.json({ error: "Photo storage is not configured on this server" }, 503);
    }

    const id = c.req.query("id")?.trim();
    const noteId = c.req.query("noteId")?.trim();
    const sku = c.req.query("sku")?.trim();
    const shareId = c.req.query("shareId")?.trim();
    const deviceId = c.req.query("deviceId")?.trim();

    if (!id || !noteId || !sku) {
      return c.json({ error: "Missing required query parameters: id, noteId, sku" }, 400);
    }
    if (!SAFE_ID_REGEX.test(id) || !SAFE_ID_REGEX.test(noteId)) {
      return c.json({ error: "Invalid photo or note identifier" }, 400);
    }

    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const auth = await authorizeShareSync(
      storage,
      sku,
      shareId,
      deviceId,
      sessionRetentionDays,
      photoStore,
      extractSessionToken(c.req),
      getShareAuthMode(c.env)
    );
    if (!auth.ok) {
      return c.json(
        auth.expired
          ? { error: auth.error, expired: true, ended: true }
          : { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    const contentLengthHeader = c.req.header("content-length");
    if (contentLengthHeader) {
      const parsedLen = parseInt(contentLengthHeader, 10);
      if (Number.isFinite(parsedLen) && parsedLen > MAX_PHOTO_SIZE_BYTES * 2) {
        return c.json({ error: "Photo exceeds maximum allowed size", maxBytes: MAX_PHOTO_SIZE_BYTES }, 413);
      }
    }

    // Check cross-session ownership and per-note quota
    const existing = await storage.getPhotoMeta(id);
    if (existing && existing.shareId !== auth.shareId) {
      return c.json({ error: "Photo belongs to another share session" }, 403);
    }
    if (!existing) {
      const currentCount = await storage.countNotePhotos(noteId, auth.shareId);
      if (currentCount >= MAX_PHOTOS_PER_NOTE) {
        return c.json(
          {
            error: "MAX_PHOTOS_PER_NOTE_EXCEEDED",
            message: `A note may have at most ${MAX_PHOTOS_PER_NOTE} photos`,
            maxPhotos: MAX_PHOTOS_PER_NOTE,
          },
          400
        );
      }
    }

    let bytes: Uint8Array;
    const contentTypeHeader = (c.req.header("content-type") || "").toLowerCase();
    try {
      if (contentTypeHeader.includes("multipart/form-data")) {
        const formData = await c.req.formData();
        const file = formData.get("file");
        if (!file || typeof file === "string") {
          return c.json({ error: "Missing photo file payload" }, 400);
        }
        bytes = new Uint8Array(await file.arrayBuffer());
      } else {
        bytes = new Uint8Array(await c.req.arrayBuffer());
      }
    } catch {
      return c.json({ error: "Failed to read photo payload" }, 400);
    }

    if (bytes.byteLength === 0) {
      return c.json({ error: "Empty photo payload" }, 400);
    }
    if (bytes.byteLength > MAX_PHOTO_SIZE_BYTES) {
      return c.json(
        { error: "Photo exceeds maximum allowed size", maxBytes: MAX_PHOTO_SIZE_BYTES },
        413
      );
    }

    const detectedMime = detectImageMimeType(bytes);
    if (!detectedMime) {
      return c.json({ error: "Unsupported image format (JPEG, WebP, or PNG required)" }, 400);
    }

    const ext = detectedMime === "image/webp" ? "webp" : detectedMime === "image/png" ? "png" : "jpg";
    const objectKey = `photos/${auth.shareId}/${id}.${ext}`;
    const createdAt = existing?.createdAt ?? Date.now();

    try {
      await photoStore.put(objectKey, bytes, detectedMime);
      await storage.savePhotoMeta({
        id,
        noteId,
        sku,
        shareId: auth.shareId,
        deviceId: auth.deviceId,
        mimeType: detectedMime,
        sizeBytes: bytes.byteLength,
        createdAt,
        objectKey,
      });
      if (storage.touchShareSession) {
        await storage.touchShareSession(auth.shareId, Date.now());
      }
    } catch (err: any) {
      console.error("Failed to save incident photo:", err);
      return c.json({ error: "Failed to store photo" }, 500);
    }

    await dispatchRealtime(c, () =>
      shareEvents!.notify({
        type: "photo_changed",
        shareId: auth.shareId,
        sku,
        timestamp: Date.now(),
        actorDeviceId: auth.deviceId,
        photoId: id,
        noteId,
        action: "uploaded",
      })
    );

    return c.json({
      success: true,
      id,
      noteId,
      mimeType: detectedMime,
      sizeBytes: bytes.byteLength,
      createdAt,
    });
  });

  // Download an incident photo (authorized to active share session members only)
  app.get("/api/photos/:id", async (c) => {
    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    if (!photoStore || !storage.getPhotoMeta) {
      return c.json({ error: "Photo storage is not configured on this server" }, 503);
    }

    const id = c.req.param("id")?.trim();
    const sku = c.req.query("sku")?.trim();
    const shareId = c.req.query("shareId")?.trim();
    const deviceId = c.req.query("deviceId")?.trim();

    if (!id || !SAFE_ID_REGEX.test(id) || !sku) {
      return c.json({ error: "Missing or invalid photo id or sku" }, 400);
    }

    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const auth = await authorizeShareSync(
      storage,
      sku,
      shareId,
      deviceId,
      sessionRetentionDays,
      photoStore,
      extractSessionToken(c.req),
      getShareAuthMode(c.env)
    );
    if (!auth.ok) {
      return c.json(
        auth.expired
          ? { error: auth.error, expired: true, ended: true }
          : { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    const meta = await storage.getPhotoMeta(id);
    if (!meta) {
      return c.json({ error: "Photo not found or expired", expired: true }, 404);
    }
    if (
      meta.shareId !== auth.shareId ||
      meta.sku.trim().toUpperCase() !== sku.trim().toUpperCase()
    ) {
      return c.json({ error: "Photo does not belong to this share session" }, 403);
    }

    const retentionDays = resolvePhotoRetentionDays(c.env?.PHOTO_RETENTION_DAYS);
    const cutoffMs = Date.now() - retentionDays * MS_PER_DAY;
    if (meta.createdAt < cutoffMs) {
      try {
        await photoStore.delete([meta.objectKey]);
        if (storage.deletePhotoMeta) {
          await storage.deletePhotoMeta(id);
        }
      } catch (_) {}
      return c.json({ error: "Photo has expired", expired: true }, 410);
    }

    const blob = await photoStore.get(meta.objectKey);
    if (!blob) {
      try {
        if (storage.deletePhotoMeta) {
          await storage.deletePhotoMeta(id);
        }
      } catch (_) {}
      return c.json({ error: "Photo has expired", expired: true }, 410);
    }

    const bodyCopy = new Uint8Array(blob.data.byteLength);
    bodyCopy.set(blob.data);
    return new Response(bodyCopy, {
      status: 200,
      headers: {
        "Content-Type": blob.contentType || meta.mimeType || "image/jpeg",
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  // Delete an incident photo from the server
  app.delete("/api/photos/:id", async (c) => {
    const storage = c.get("storage");
    const photoStore = c.get("photoStore");
    if (!photoStore || !storage.getPhotoMeta || !storage.deletePhotoMeta) {
      return c.json({ error: "Photo storage is not configured on this server" }, 503);
    }

    const id = c.req.param("id")?.trim();
    const sku = c.req.query("sku")?.trim();
    const shareId = c.req.query("shareId")?.trim();
    const deviceId = c.req.query("deviceId")?.trim();

    if (!id || !SAFE_ID_REGEX.test(id) || !sku) {
      return c.json({ error: "Missing or invalid photo id or sku" }, 400);
    }

    const sessionRetentionDays = resolveSessionRetentionDays(c.env?.SESSION_RETENTION_DAYS);
    const auth = await authorizeShareSync(
      storage,
      sku,
      shareId,
      deviceId,
      sessionRetentionDays,
      photoStore,
      extractSessionToken(c.req),
      getShareAuthMode(c.env)
    );
    if (!auth.ok) {
      return c.json(
        auth.expired
          ? { error: auth.error, expired: true, ended: true }
          : { error: auth.error, ...(auth.code ? { code: auth.code } : {}) },
        auth.status
      );
    }
    if (auth.usedLegacyAuth) {
      c.header("X-Share-Auth-Mode", "compat");
    }

    const meta = await storage.getPhotoMeta(id);
    if (!meta) {
      return c.json({ success: true, deleted: false });
    }
    if (
      meta.shareId !== auth.shareId ||
      meta.sku.trim().toUpperCase() !== sku.trim().toUpperCase()
    ) {
      return c.json({ error: "Photo does not belong to this share session" }, 403);
    }

    await photoStore.delete([meta.objectKey]);
    await storage.deletePhotoMeta(id);
    if (storage.touchShareSession) {
      await storage.touchShareSession(auth.shareId, Date.now());
    }

    await dispatchRealtime(c, () =>
      shareEvents!.notify({
        type: "photo_changed",
        shareId: auth.shareId,
        sku,
        timestamp: Date.now(),
        actorDeviceId: auth.deviceId,
        photoId: id,
        noteId: meta.noteId,
        action: "deleted",
      })
    );

    return c.json({ success: true, deleted: true });
  });

  return app;
}
