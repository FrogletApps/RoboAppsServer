import {
  createSyncApp,
  purgeExpiredPhotos,
  purgeExpiredSessions,
  resolvePhotoRetentionDays,
  resolveSessionRetentionDays,
} from "./core/app.js";
import { CloudflareD1Adapter } from "./adapters/cloudflare-d1.js";
import { R2PhotoBlobStore } from "./adapters/photo-stores.js";
import type { D1Database, R2Bucket, ScheduledController } from "@cloudflare/workers-types";

export interface Env {
  DB: D1Database;
  PHOTOS_BUCKET?: R2Bucket;
  ENVIRONMENT: string;
  SERVER_NAME?: string;
  PHOTO_RETENTION_DAYS?: string;
  SESSION_RETENTION_DAYS?: string;
  VEX_EVENTS_TOKEN?: string;
  VEX_API_KEY?: string;
  ALLOWED_ORIGINS?: string;
  CORS_ORIGIN?: string;
}

let cachedApp: ReturnType<typeof createSyncApp> | null = null;
let cachedStorage: CloudflareD1Adapter | null = null;
let cachedPhotoStore: R2PhotoBlobStore | undefined = undefined;

function ensureInitialized(env: Env) {
  if (!cachedStorage || !cachedApp) {
    cachedStorage = new CloudflareD1Adapter(env.DB);
    cachedPhotoStore = env.PHOTOS_BUCKET ? new R2PhotoBlobStore(env.PHOTOS_BUCKET) : undefined;
    cachedApp = createSyncApp(cachedStorage, cachedPhotoStore);
  }
  return { app: cachedApp, storage: cachedStorage, photoStore: cachedPhotoStore };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { app, storage } = ensureInitialized(env);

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
    const { storage, photoStore } = ensureInitialized(env);
    ctx.waitUntil(
      (async () => {
        if (!env.DB) return;
        await storage.init();
        const sessionRetentionDays = resolveSessionRetentionDays(env.SESSION_RETENTION_DAYS);
        const sessionResult = await purgeExpiredSessions(storage, photoStore, sessionRetentionDays);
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
