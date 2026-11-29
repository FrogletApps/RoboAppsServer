import { serve } from "@hono/node-server";
import { createSyncApp, purgeExpiredPhotos, resolvePhotoRetentionDays } from "./core/app.js";
import { resolveServerName, SERVER_VERSION } from "./core/version.js";
import { LocalSqliteAdapter } from "./adapters/local-sqlite.js";
import dotenv from "dotenv";

dotenv.config();

const port = parseInt(process.env.PORT || "8080", 10);
const dbPath = process.env.DB_PATH || "roboref.sqlite";
const serverName = resolveServerName(process.env.SERVER_NAME);
const retentionDays = resolvePhotoRetentionDays(process.env.PHOTO_RETENTION_DAYS);

const storage = new LocalSqliteAdapter(dbPath);
await storage.init();

// Purge expired photos on startup and once daily
const runPhotoPurge = async () => {
  try {
    const { purgedCount } = await purgeExpiredPhotos(storage, storage, retentionDays);
    if (purgedCount > 0) {
      console.log(`[${serverName}] Purged ${purgedCount} expired photo(s) older than ${retentionDays} days.`);
    }
  } catch (err) {
    console.error(`[${serverName}] Photo purge failed:`, err);
  }
};
await runPhotoPurge();
const purgeTimer = setInterval(runPhotoPurge, 24 * 60 * 60 * 1000);
purgeTimer.unref?.();

const app = createSyncApp(storage, storage);

console.log(`[${serverName} ${SERVER_VERSION}] Initialized with SQLite database: ${dbPath}`);
console.log(`[${serverName} ${SERVER_VERSION}] Listening on http://0.0.0.0:${port}`);

serve({
  fetch: app.fetch,
  port,
});
