import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import {
  createSyncApp,
  purgeExpiredPhotos,
  purgeExpiredSessions,
  resolvePhotoRetentionDays,
  resolveSessionRetentionDays,
} from "./core/app.js";
import { resolveServerName, SERVER_VERSION } from "./core/version.js";
import { InMemoryShareEventHub } from "./core/sse-hub.js";
import { LocalSqliteAdapter } from "./adapters/local-sqlite.js";
import dotenv from "dotenv";

dotenv.config();

const port = parseInt(process.env.PORT || "8080", 10);
const dbPath = process.env.DB_PATH || "roboref.sqlite";
const serverName = resolveServerName(process.env.SERVER_NAME);
const retentionDays = resolvePhotoRetentionDays(process.env.PHOTO_RETENTION_DAYS);
const sessionRetentionDays = resolveSessionRetentionDays(process.env.SESSION_RETENTION_DAYS);

const storage = new LocalSqliteAdapter(dbPath);
await storage.init();

const shareEvents = new InMemoryShareEventHub();

// Purge expired sessions and photos on startup and once daily
const runDailyPurge = async () => {
  try {
    const sessionResult = await purgeExpiredSessions(
      storage,
      storage,
      sessionRetentionDays,
      Date.now(),
      shareEvents
    );
    if (sessionResult.purgedSessions > 0) {
      console.log(
        `[${serverName}] Closed ${sessionResult.purgedSessions} inactive share session(s) older than ${sessionRetentionDays} days (removed ${sessionResult.purgedPhotos} associated photo(s)).`
      );
    }
    const { purgedCount } = await purgeExpiredPhotos(storage, storage, retentionDays);
    if (purgedCount > 0) {
      console.log(`[${serverName}] Purged ${purgedCount} expired photo(s) older than ${retentionDays} days.`);
    }
  } catch (err) {
    console.error(`[${serverName}] Daily purge failed:`, err);
  }
};
await runDailyPurge();
const purgeTimer = setInterval(runDailyPurge, 24 * 60 * 60 * 1000);
purgeTimer.unref?.();

const app = createSyncApp(storage, storage, {
  shareEvents,
  rateLimit: {
    getClientIp: (c) => getConnInfo(c).remote.address,
  },
});

const handleShutdown = () => {
  shareEvents.closeAll();
};
process.once("SIGINT", handleShutdown);
process.once("SIGTERM", handleShutdown);

console.log(`[${serverName} ${SERVER_VERSION}] Initialized with SQLite database: ${dbPath}`);
console.log(`[${serverName} ${SERVER_VERSION}] Listening on http://0.0.0.0:${port}`);

serve({
  fetch: app.fetch,
  port,
});
