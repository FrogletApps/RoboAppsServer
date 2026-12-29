import {
  createSyncApp,
  purgeExpiredPhotos,
  purgeExpiredSessions,
  resolvePhotoRetentionDays,
  resolveSessionRetentionDays,
} from "./core/app.js";
import { CloudflareD1Adapter } from "./adapters/cloudflare-d1.js";
import { R2PhotoBlobStore } from "./adapters/photo-stores.js";
import { DurableObjectShareEventNotifier } from "./adapters/cloudflare-do-hub.js";
import type {
  D1Database,
  DurableObjectNamespace,
  R2Bucket,
  RateLimit,
  ScheduledController,
} from "@cloudflare/workers-types";

export { ShareSessionHub } from "./adapters/cloudflare-do-hub.js";

export interface Env {
  DB: D1Database;
  PHOTOS_BUCKET?: R2Bucket;
  SHARE_SESSION_HUB?: DurableObjectNamespace;
  ENVIRONMENT: string;
  SERVER_NAME?: string;
  PHOTO_RETENTION_DAYS?: string;
  SESSION_RETENTION_DAYS?: string;
  SHARE_AUTH_MODE?: string;
  VEX_EVENTS_TOKEN?: string;
  VEX_API_KEY?: string;
  ALLOWED_ORIGINS?: string;
  CORS_ORIGIN?: string;
  RL_SHARE_CREATE?: RateLimit;
  RL_SHARE_LOOKUP?: RateLimit;
  RL_VEXEVENTS_REFRESH?: RateLimit;
  RL_VEXEVENTS?: RateLimit;
  RL_PHOTO_UPLOAD?: RateLimit;
  RL_SYNC?: RateLimit;
  RATE_LIMIT_ENABLED?: string;
  TRUST_PROXY?: string;
}

let cachedApp: ReturnType<typeof createSyncApp> | null = null;
let cachedStorage: CloudflareD1Adapter | null = null;
let cachedPhotoStore: R2PhotoBlobStore | undefined = undefined;
let cachedHubNamespace: DurableObjectNamespace | undefined = undefined;
let cachedShareEvents: DurableObjectShareEventNotifier | undefined = undefined;

function resolveHubNamespace(
  env: Env,
  ctx?: ExecutionContext
): DurableObjectNamespace | undefined {
  return (
    env.SHARE_SESSION_HUB ??
    (ctx?.exports as Record<string, DurableObjectNamespace | undefined> | undefined)
      ?.ShareSessionHub
  );
}

function ensureInitialized(env: Env, hubNamespace?: DurableObjectNamespace) {
  if (!cachedStorage || !cachedApp || cachedHubNamespace !== hubNamespace) {
    cachedStorage = new CloudflareD1Adapter(env.DB);
    cachedPhotoStore = env.PHOTOS_BUCKET ? new R2PhotoBlobStore(env.PHOTOS_BUCKET) : undefined;
    cachedHubNamespace = hubNamespace;
    cachedShareEvents = hubNamespace
      ? new DurableObjectShareEventNotifier(hubNamespace)
      : undefined;
    cachedApp = createSyncApp(
      cachedStorage,
      cachedPhotoStore,
      cachedShareEvents ? { shareEvents: cachedShareEvents } : undefined
    );
  }
  return {
    app: cachedApp,
    storage: cachedStorage,
    photoStore: cachedPhotoStore,
    shareEvents: cachedShareEvents,
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { app, storage } = ensureInitialized(env, resolveHubNamespace(env, ctx));

    if (env.DB) {
      try {
        await storage.init();
      } catch (e) {
        console.error("Failed to initialize D1 storage schema:", e);
      }
    }

    return app.fetch(request, env, ctx);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const { storage, photoStore, shareEvents } = ensureInitialized(
      env,
      resolveHubNamespace(env, ctx)
    );
    ctx.waitUntil(
      (async () => {
        if (!env.DB) return;
        await storage.init();
        const sessionRetentionDays = resolveSessionRetentionDays(env.SESSION_RETENTION_DAYS);
        const sessionResult = await purgeExpiredSessions(
          storage,
          photoStore,
          sessionRetentionDays,
          Date.now(),
          shareEvents
        );
        console.log(
          `[Scheduled Purge] Closed ${sessionResult.purgedSessions} inactive share session(s) older than ${sessionRetentionDays} days (removed ${sessionResult.purgedPhotos} associated photo(s)).`
        );
        const retentionDays = resolvePhotoRetentionDays(env.PHOTO_RETENTION_DAYS);
        const result = await purgeExpiredPhotos(storage, photoStore, retentionDays);
        console.log(
          `[Scheduled Purge] Removed ${result.purgedCount} expired photo(s) older than ${retentionDays} days.`
        );
      })()
    );
  },
};
