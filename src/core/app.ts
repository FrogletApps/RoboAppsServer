import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import type { HealthResponse, StorageAdapter, SyncPushPayload, VersionResponse } from "./types.js";
import { resolveServerName, SERVER_VERSION } from "./version.js";

export interface AppEnv {
  Bindings?: {
    DB?: any;
    ENVIRONMENT?: string;
    SERVER_NAME?: string;
    VEX_EVENTS_TOKEN?: string;
    VEX_API_KEY?: string;
    ALLOWED_ORIGINS?: string;
    CORS_ORIGIN?: string;
  };
  Variables: {
    storage: StorageAdapter;
  };
}

export function isAllowedOrigin(origin: string, envOrigins?: string): boolean {
  if (!origin) return false;

  // Explicit custom origins via environment variable (comma-separated or wildcard)
  if (envOrigins) {
    const allowedList = envOrigins.split(",").map((s) => s.trim().toLowerCase());
    if (allowedList.includes("*") || allowedList.includes(origin.toLowerCase())) {
      return true;
    }
  }

  // Official RoboRef & Volunteer Hub domains
  if (
    /^https:\/\/(.*\.)?roboref\.app(:\d+)?$/i.test(origin) ||
    /^https:\/\/(.*\.)?robovolunteers\.link(:\d+)?$/i.test(origin) ||
    /^https:\/\/roboref-volunteer-hub\.james-pearson\.workers\.dev(:\d+)?$/i.test(origin)
  ) {
    return true;
  }

  // Localhost & Loopback addresses
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return true;
  }

  // Private IPv4 networks (RFC 1918)
  // 10.0.0.0 – 10.255.255.255
  // 172.16.0.0 – 172.31.255.255
  // 192.168.0.0 – 192.168.255.255
  if (
    /^https?:\/\/(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})(:\d+)?$/i.test(
      origin
    )
  ) {
    return true;
  }

  // mDNS local hostnames (e.g., http://roboref.local:3000)
  if (/^https?:\/\/([a-zA-Z0-9-]+\.)*local(:\d+)?$/i.test(origin)) {
    return true;
  }

  return false;
}

export function createSyncApp(storageProvider: StorageAdapter) {
  const app = new Hono<AppEnv>();

  // In-memory cache for vexevents proxy
  const cacheMap = new Map<string, { body: string; status: number; contentType: string; expires: number }>();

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
    c.res.headers.set("Access-Control-Allow-Private-Network", "true");
    c.res.headers.set("X-Server-Version", SERVER_VERSION);
  });
  app.use("*", (c, next) => {
    const corsHandler = cors({
      origin: (origin, c) => {
        if (!origin) return undefined;
        const envOrigins =
          (c.env as any)?.ALLOWED_ORIGINS ||
          (c.env as any)?.CORS_ORIGIN ||
          (typeof process !== "undefined" ? process.env?.ALLOWED_ORIGINS || process.env?.CORS_ORIGIN : undefined);

        return isAllowedOrigin(origin, envOrigins) ? origin : undefined;
      },
      allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization", "X-Device-ID", "Cache-Control", "Pragma"],
      exposeHeaders: ["X-Server-Version"],
    });
    return corsHandler(c, next);
  });

  // Attach storage adapter to request context
  app.use("*", async (c, next) => {
    c.set("storage", storageProvider);
    await next();
  });

  function getServerName(env?: AppEnv["Bindings"]): string {
    const envName =
      env?.SERVER_NAME?.trim() ||
      (typeof process !== "undefined" ? process.env?.SERVER_NAME?.trim() : undefined);
    return resolveServerName(envName);
  }

  // Health check & discovery endpoint (for mDNS / local LAN detection)
  app.get("/api/health", (c) => {
    const payload: HealthResponse = {
      status: "ok",
      server: getServerName(c.env),
      version: SERVER_VERSION,
      timestamp: Date.now(),
    };
    return c.json(payload);
  });

  // Server version endpoint (readable by RoboRef and RoboVolunteers)
  app.get("/api/version", (c) => {
    c.header("Cache-Control", "no-store");
    const payload: VersionResponse = {
      server: getServerName(c.env),
      version: SERVER_VERSION,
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
    const refreshParam = url.searchParams.get("refresh");
    const forceRefresh =
      (refreshParam !== null && refreshParam !== "0" && refreshParam !== "false") ||
      Boolean(c.req.header("Cache-Control")?.includes("no-cache"));

    const cleanSearchParams = new URLSearchParams(url.searchParams);
    cleanSearchParams.delete("refresh");
    const cleanSearchStr = cleanSearchParams.toString();
    const cleanSearch = cleanSearchStr ? `?${cleanSearchStr}` : "";
    const cacheKey = `${rawPath}${cleanSearch}`;

    const now = Date.now();
    const cached = !forceRefresh ? cacheMap.get(cacheKey) : undefined;
    if (cached && cached.expires > now) {
      c.header("Content-Type", cached.contentType);
      c.header("Cache-Control", `public, max-age=${Math.floor((cached.expires - now) / 1000)}`);
      c.header("X-RoboRef-Cache", "HIT");
      return c.body(cached.body, cached.status as any);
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
        cacheMap.set(cacheKey, {
          body: bodyText,
          status,
          contentType,
          expires: now + ttlSecs * 1000,
        });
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

  async function authorizeShareSync(
    storage: StorageAdapter,
    sku: string,
    rawShareId: string | undefined,
    rawDeviceId: string | undefined
  ): Promise<
    | { ok: true; shareId: string; deviceId: string }
    | { ok: false; status: 400 | 403 | 404; error: string }
  > {
    const shareId = rawShareId?.trim().toUpperCase();
    const deviceId = rawDeviceId?.trim();

    if (!shareId || !deviceId) {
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

    if (session.sku.trim().toUpperCase() !== sku.trim().toUpperCase()) {
      return {
        ok: false,
        status: 403,
        error: "Share session does not match event SKU",
      };
    }

    const isMember =
      session.adminDeviceId === deviceId ||
      session.participants.some((p) => p.deviceId === deviceId);
    if (!isMember) {
      return {
        ok: false,
        status: 403,
        error: "Device is not a member of this share session",
      };
    }

    return { ok: true, shareId: session.id, deviceId };
  }

  // Fetch changes since a specific version
  app.get("/api/sync/pull", async (c) => {
    const sku = c.req.query("sku");
    const since = parseInt(c.req.query("since") || "0", 10);

    if (!sku) {
      return c.json({ error: "Missing required 'sku' query parameter" }, 400);
    }

    const storage = c.get("storage");
    const auth = await authorizeShareSync(
      storage,
      sku,
      c.req.query("shareId"),
      c.req.query("deviceId")
    );
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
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
    const auth = await authorizeShareSync(
      storage,
      body.sku,
      body.shareId,
      body.deviceId
    );
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }

    const result = await storage.applyNoteChanges(body.sku, body.changes, auth.shareId);

    return c.json({
      success: true,
      sku: body.sku,
      latestVersion: result.latestVersion,
      appliedCount: body.changes.length,
    });
  });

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
    const activeShares = await storage.getActiveSharesForSku(sku);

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
    }>();

    if (!body.sku || !body.adminDeviceId || !body.adminRefereeName) {
      return c.json({ error: "Missing required fields: sku, adminDeviceId, adminRefereeName" }, 400);
    }

    const storage = c.get("storage");
    const activeShares = await storage.getActiveSharesForSku(body.sku);

    // If active share exists and user did not specify force, warn user
    if (activeShares.length > 0 && !body.force) {
      const existing = activeShares[0];
      if (existing.adminDeviceId !== body.adminDeviceId) {
        return c.json(
          {
            error: "SHARE_ALREADY_EXISTS",
            message: `A share session for ${body.sku} already exists and is hosted by ${existing.adminRefereeName}`,
            existingShares: activeShares.map((s) => ({
              sku: s.sku,
              adminRefereeName: s.adminRefereeName,
              participantCount: s.participants.length,
              createdAt: s.createdAt,
            })),
          },
          409
        );
      } else {
        // Same admin already created a share, return existing session
        return c.json({
          success: true,
          session: existing,
          isExisting: true,
        });
      }
    }

    const now = Date.now();
    const shareId = generateShareCode();
    const session = await storage.createShareSession({
      id: shareId,
      sku: body.sku,
      adminDeviceId: body.adminDeviceId,
      adminRefereeName: body.adminRefereeName,
      createdAt: now,
      updatedAt: now,
      participants: [
        {
          deviceId: body.adminDeviceId,
          refereeName: body.adminRefereeName,
          role: "admin",
          joinedAt: now,
        },
      ],
    });

    return c.json({
      success: true,
      session,
    });
  });

  // Get share session status and participants
  app.get("/api/share/status", async (c) => {
    const shareId = c.req.query("shareId");
    const deviceId = c.req.query("deviceId");

    if (!shareId) {
      return c.json({ error: "Missing required 'shareId' query parameter" }, 400);
    }

    const storage = c.get("storage");
    const session = await storage.getShareSession(shareId);

    if (!session) {
      return c.json({ error: "Share session not found or has ended", ended: true }, 404);
    }

    const participant = deviceId ? session.participants.find((p) => p.deviceId === deviceId) : undefined;

    return c.json({
      success: true,
      session,
      isParticipant: Boolean(participant),
      role: participant?.role,
    });
  });

  // Join an existing share session
  app.post("/api/share/join", async (c) => {
    const body = await c.req.json<{
      shareId?: string;
      sku?: string;
      deviceId: string;
      refereeName: string;
    }>();

    if (!body.deviceId || !body.refereeName) {
      return c.json({ error: "Missing required fields: deviceId, refereeName" }, 400);
    }

    const storage = c.get("storage");
    const targetShareId = body.shareId?.trim().toUpperCase();

    if (!targetShareId) {
      return c.json({ error: "Missing required field: shareId" }, 400);
    }

    const session = await storage.getShareSession(targetShareId);
    if (!session) {
      return c.json({ error: "Share session not found or has ended" }, 404);
    }

    const updated = await storage.addParticipant(targetShareId, {
      deviceId: body.deviceId,
      refereeName: body.refereeName,
      role: session.adminDeviceId === body.deviceId ? "admin" : "member",
      joinedAt: Date.now(),
    });

    return c.json({
      success: true,
      session: updated,
    });
  });

  // Update referee name across connected sessions
  app.post("/api/share/update-name", async (c) => {
    const body = await c.req.json<{
      deviceId: string;
      refereeName: string;
      shareId?: string;
      sku?: string;
    }>();

    if (!body.deviceId || !body.refereeName) {
      return c.json({ error: "Missing required fields: deviceId, refereeName" }, 400);
    }

    const storage = c.get("storage");
    let targetShareId = body.shareId?.trim().toUpperCase();

    if (!targetShareId && body.sku) {
      const active = await storage.getActiveSharesForSku(body.sku);
      const memberSession = active.find(
        (s) => s.adminDeviceId === body.deviceId || s.participants.some((p) => p.deviceId === body.deviceId)
      );
      if (!memberSession) {
        return c.json({
          success: true,
          session: null,
          updatedSessions: [],
        });
      }
      targetShareId = memberSession.id;
    }

    const updatedSessions = (
      await storage.updateParticipantName(
        body.deviceId,
        body.refereeName.trim(),
        targetShareId
      )
    ).filter(
      (s) => s.adminDeviceId === body.deviceId || s.participants.some((p) => p.deviceId === body.deviceId)
    );

    return c.json({
      success: true,
      session: updatedSessions[0] || null,
      updatedSessions,
    });
  });

  // Leave a share session
  app.post("/api/share/leave", async (c) => {
    const body = await c.req.json<{
      shareId: string;
      deviceId: string;
    }>();

    if (!body.shareId || !body.deviceId) {
      return c.json({ error: "Missing required fields: shareId, deviceId" }, 400);
    }

    const storage = c.get("storage");
    try {
      const result = await storage.removeParticipant(body.shareId, body.deviceId);
      return c.json({
        success: true,
        deleted: result.deleted,
        remainingCount: result.session ? result.session.participants.length : 0,
      });
    } catch (e: any) {
      if (e?.message === "ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS") {
        return c.json(
          {
            error: "ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS",
            message: "The admin cannot leave while other referees are still in the session. Remove all participants first.",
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
      shareId: string;
      adminDeviceId: string;
      targetDeviceId: string;
    }>();

    if (!body.shareId || !body.adminDeviceId || !body.targetDeviceId) {
      return c.json({ error: "Missing required fields: shareId, adminDeviceId, targetDeviceId" }, 400);
    }

    const storage = c.get("storage");
    const session = await storage.getShareSession(body.shareId);

    if (!session) {
      return c.json({ error: "Share session not found" }, 404);
    }

    if (session.adminDeviceId !== body.adminDeviceId) {
      return c.json({ error: "Only the session admin can remove participants" }, 403);
    }

    if (body.targetDeviceId === session.adminDeviceId) {
      return c.json({ error: "Admin cannot remove themselves via this endpoint. Use leave endpoint." }, 400);
    }

    try {
      const result = await storage.removeParticipant(body.shareId, body.targetDeviceId);
      return c.json({
        success: true,
        session: result.session,
      });
    } catch (e: any) {
      return c.json({ error: e?.message || "Failed to remove participant" }, 500);
    }
  });

  return app;
}
