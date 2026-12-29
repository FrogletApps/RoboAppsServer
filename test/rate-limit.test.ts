import { describe, it, afterEach } from "node:test";
import assert from "node:assert";
import { createSyncApp } from "../src/core/app.js";
import {
  CF_RATE_LIMIT_BINDINGS,
  DEFAULT_RATE_LIMITS,
  InMemoryRateLimiter,
  isVexEventsCacheBypass,
  normalizeClientIp,
  resolveClientIp,
  resolveRateLimitTier,
  type RateLimitBindings,
  type RateLimitTier,
} from "../src/core/rate-limit.js";
import cloudflareConfig from "../cloudflare.config.js";
import type {
  EventRecord,
  IncidentNoteRecord,
  NotePhotoMeta,
  PhotoBlobStore,
  ShareSessionRecord,
  StorageAdapter,
} from "../src/core/types.js";

class MockStorageAdapter implements StorageAdapter {
  private sessions = new Map<string, ShareSessionRecord>();
  private photoMeta = new Map<string, NotePhotoMeta>();
  private notes = new Map<string, IncidentNoteRecord[]>();
  private version = 1;

  async init(): Promise<void> {}
  async getEvent(): Promise<EventRecord | null> {
    return null;
  }
  async saveEvent(): Promise<void> {}
  async getNotesSince(sku: string, sinceVersion: number, shareId?: string): Promise<IncidentNoteRecord[]> {
    const key = `${sku}:${shareId ?? ""}`;
    return (this.notes.get(key) ?? []).filter((n) => n.version > sinceVersion);
  }
  async applyNoteChanges(
    sku: string,
    changes: IncidentNoteRecord[],
    shareId?: string
  ): Promise<{ latestVersion: number }> {
    const key = `${sku}:${shareId ?? ""}`;
    const existing = this.notes.get(key) ?? [];
    for (const change of changes) {
      this.version += 1;
      existing.push({ ...change, version: this.version });
    }
    this.notes.set(key, existing);
    return { latestVersion: this.version };
  }
  async createShareSession(session: ShareSessionRecord): Promise<ShareSessionRecord> {
    this.sessions.set(session.id, structuredClone(session));
    return structuredClone(session);
  }
  async getShareSession(id: string): Promise<ShareSessionRecord | null> {
    const session = this.sessions.get(id);
    return session ? structuredClone(session) : null;
  }
  async getActiveSharesForSku(sku: string): Promise<ShareSessionRecord[]> {
    return [...this.sessions.values()].filter((s) => s.sku === sku).map((s) => structuredClone(s));
  }
  async addParticipant(shareId: string, participant: ShareSessionRecord["participants"][number]): Promise<ShareSessionRecord | null> {
    const session = this.sessions.get(shareId);
    if (!session) return null;
    const idx = session.participants.findIndex((p) => p.deviceId === participant.deviceId);
    if (idx >= 0) {
      session.participants[idx] = participant;
    } else {
      session.participants.push(participant);
    }
    return structuredClone(session);
  }
  async updateParticipantName(): Promise<ShareSessionRecord[]> {
    return [];
  }
  async removeParticipant(): Promise<{ session: ShareSessionRecord | null; deleted: boolean }> {
    return { session: null, deleted: false };
  }
  async deleteShareSession(shareId: string): Promise<void> {
    this.sessions.delete(shareId);
  }
  async purgeSkuNotes(): Promise<void> {}
  async savePhotoMeta(meta: NotePhotoMeta): Promise<void> {
    this.photoMeta.set(meta.id, meta);
  }
  async getPhotoMeta(id: string): Promise<NotePhotoMeta | null> {
    return this.photoMeta.get(id) ?? null;
  }
  async countNotePhotos(noteId: string, shareId: string): Promise<number> {
    let count = 0;
    for (const meta of this.photoMeta.values()) {
      if (meta.noteId === noteId && meta.shareId === shareId) count += 1;
    }
    return count;
  }
  async deletePhotoMeta(id: string): Promise<NotePhotoMeta | null> {
    const meta = this.photoMeta.get(id) ?? null;
    this.photoMeta.delete(id);
    return meta;
  }
}

class MockPhotoStore implements PhotoBlobStore {
  private blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  async put(key: string, data: Uint8Array, contentType: string): Promise<void> {
    this.blobs.set(key, { data, contentType });
  }
  async get(key: string): Promise<{ data: Uint8Array; contentType: string } | null> {
    return this.blobs.get(key) ?? null;
  }
  async delete(keys: string[]): Promise<void> {
    for (const key of keys) this.blobs.delete(key);
  }
}

const MINIMAL_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function makeMockContext(opts: {
  headers?: Record<string, string>;
  socketIp?: string;
  trustProxy?: string;
  serverWrapped?: boolean;
}) {
  const headerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    headerMap.set(k.toLowerCase(), v);
  }
  const incoming = opts.socketIp ? { incoming: { socket: { remoteAddress: opts.socketIp } } } : {};
  const env = {
    ...(opts.trustProxy !== undefined ? { TRUST_PROXY: opts.trustProxy } : {}),
    ...(opts.serverWrapped ? { server: incoming } : incoming),
  };
  return {
    env,
    req: {
      header: (name: string) => headerMap.get(name.toLowerCase()),
    },
  };
}

describe("Rate limiting helpers", () => {
  it("classifies routes and cache-bypass flags into expected tiers", () => {
    const base = "https://roboref.app";

    assert.strictEqual(resolveRateLimitTier("OPTIONS", "/api/share/create", new URL(`${base}/api/share/create`)), null);
    assert.strictEqual(resolveRateLimitTier("GET", "/api/health", new URL(`${base}/api/health`)), null);
    assert.strictEqual(resolveRateLimitTier("GET", "/api/health/", new URL(`${base}/api/health/`)), null);
    assert.strictEqual(resolveRateLimitTier("GET", "/api/version", new URL(`${base}/api/version`)), null);
    assert.strictEqual(resolveRateLimitTier("GET", "/other/path", new URL(`${base}/other/path`)), null);

    assert.strictEqual(resolveRateLimitTier("POST", "/api/share/create", new URL(`${base}/api/share/create`)), "shareCreate");
    assert.strictEqual(resolveRateLimitTier("POST", "/api/share/create/", new URL(`${base}/api/share/create/`)), "shareCreate");
    assert.strictEqual(resolveRateLimitTier("GET", "/api/share/create", new URL(`${base}/api/share/create`)), "sync");

    assert.strictEqual(resolveRateLimitTier("POST", "/api/share/join", new URL(`${base}/api/share/join`)), "shareLookup");
    assert.strictEqual(resolveRateLimitTier("GET", "/api/share/status", new URL(`${base}/api/share/status?shareId=ABCDEF`)), "shareLookup");

    assert.strictEqual(resolveRateLimitTier("GET", "/api/vexevents/events/RE-1", new URL(`${base}/api/vexevents/events/RE-1`)), "vexEvents");
    assert.strictEqual(resolveRateLimitTier("GET", "/api/vexevents", new URL(`${base}/api/vexevents`)), "vexEvents");
    assert.strictEqual(resolveRateLimitTier("GET", "/api/vexevents/events/RE-1", new URL(`${base}/api/vexevents/events/RE-1?refresh=0`)), "vexEvents");
    assert.strictEqual(resolveRateLimitTier("GET", "/api/vexevents/events/RE-1", new URL(`${base}/api/vexevents/events/RE-1?refresh=false`)), "vexEvents");
    assert.strictEqual(resolveRateLimitTier("GET", "/api/vexevents/events/RE-1", new URL(`${base}/api/vexevents/events/RE-1?refresh=1`)), "vexEventsRefresh");
    assert.strictEqual(resolveRateLimitTier("GET", "/api/vexevents/events/RE-1", new URL(`${base}/api/vexevents/events/RE-1?refresh=true`)), "vexEventsRefresh");
    assert.strictEqual(
      resolveRateLimitTier("GET", "/api/vexevents/events/RE-1", new URL(`${base}/api/vexevents/events/RE-1`), "No-Cache, max-age=0"),
      "vexEventsRefresh"
    );

    assert.strictEqual(isVexEventsCacheBypass(new URL(`${base}/api/vexevents/events/RE-1?refresh=1`)), true);
    assert.strictEqual(isVexEventsCacheBypass(new URL(`${base}/api/vexevents/events/RE-1?refresh=0`)), false);
    assert.strictEqual(isVexEventsCacheBypass(new URL(`${base}/api/vexevents/events/RE-1`), "no-cache"), true);

    assert.strictEqual(resolveRateLimitTier("POST", "/api/photos/upload", new URL(`${base}/api/photos/upload`)), "photoUpload");
    assert.strictEqual(resolveRateLimitTier("GET", "/api/photos/abc123", new URL(`${base}/api/photos/abc123`)), "sync");
    assert.strictEqual(resolveRateLimitTier("DELETE", "/api/photos/abc123", new URL(`${base}/api/photos/abc123`)), "sync");
    assert.strictEqual(resolveRateLimitTier("GET", "/api/sync/pull", new URL(`${base}/api/sync/pull`)), "sync");
    assert.strictEqual(resolveRateLimitTier("POST", "/api/sync/push", new URL(`${base}/api/sync/push`)), "sync");
    assert.strictEqual(resolveRateLimitTier("GET", "/api/share/check", new URL(`${base}/api/share/check`)), "sync");
    assert.strictEqual(resolveRateLimitTier("GET", "/api/share/events", new URL(`${base}/api/share/events`)), "sync");
    assert.strictEqual(resolveRateLimitTier("POST", "/api/share/update-name", new URL(`${base}/api/share/update-name`)), "sync");
    assert.strictEqual(resolveRateLimitTier("POST", "/api/share/update-settings", new URL(`${base}/api/share/update-settings`)), "sync");
    assert.strictEqual(resolveRateLimitTier("POST", "/api/share/update-role", new URL(`${base}/api/share/update-role`)), "sync");
    assert.strictEqual(resolveRateLimitTier("POST", "/api/share/transfer-admin", new URL(`${base}/api/share/transfer-admin`)), "sync");
    assert.strictEqual(resolveRateLimitTier("POST", "/api/share/leave", new URL(`${base}/api/share/leave`)), "sync");
    assert.strictEqual(resolveRateLimitTier("POST", "/api/share/close", new URL(`${base}/api/share/close`)), "sync");
    assert.strictEqual(resolveRateLimitTier("POST", "/api/share/remove-participant", new URL(`${base}/api/share/remove-participant`)), "sync");
  });

  it("normalizes and resolves client IPs safely across Workers and Node", () => {
    assert.strictEqual(normalizeClientIp("  ::FFFF:192.168.1.42  "), "192.168.1.42");
    assert.strictEqual(normalizeClientIp("2001:DB8::1"), "2001:db8::1");
    assert.strictEqual(normalizeClientIp("   "), undefined);
    assert.strictEqual(normalizeClientIp(undefined), undefined);

    // Cloudflare / no socket IP: prefers CF-Connecting-IP > X-Forwarded-For > X-Real-IP > unknown
    assert.strictEqual(
      resolveClientIp(
        makeMockContext({
          headers: {
            "CF-Connecting-IP": "198.51.100.10",
            "X-Forwarded-For": "203.0.113.1, 10.0.0.1",
            "X-Real-IP": "203.0.113.2",
          },
        })
      ),
      "198.51.100.10"
    );
    assert.strictEqual(
      resolveClientIp(
        makeMockContext({
          headers: {
            "X-Forwarded-For": "203.0.113.1, 10.0.0.1",
            "X-Real-IP": "203.0.113.2",
          },
        })
      ),
      "203.0.113.1"
    );
    assert.strictEqual(
      resolveClientIp(makeMockContext({ headers: { "X-Real-IP": "203.0.113.2" } })),
      "203.0.113.2"
    );
    assert.strictEqual(resolveClientIp(makeMockContext({})), "unknown");

    // Node socket IP without TRUST_PROXY ignores spoofed forwarding headers
    assert.strictEqual(
      resolveClientIp(
        makeMockContext({
          socketIp: "::ffff:192.168.1.42",
          headers: {
            "CF-Connecting-IP": "1.2.3.4",
            "X-Forwarded-For": "5.6.7.8",
          },
        })
      ),
      "192.168.1.42"
    );
    assert.strictEqual(
      resolveClientIp(
        makeMockContext({
          socketIp: "::ffff:10.0.0.5",
          serverWrapped: true,
          headers: { "CF-Connecting-IP": "9.9.9.9" },
        })
      ),
      "10.0.0.5"
    );

    // TRUST_PROXY=true honors forwarding headers even with a socket IP
    assert.strictEqual(
      resolveClientIp(
        makeMockContext({
          socketIp: "127.0.0.1",
          trustProxy: "true",
          headers: { "CF-Connecting-IP": "198.51.100.99" },
        })
      ),
      "198.51.100.99"
    );
    assert.strictEqual(
      resolveClientIp(
        makeMockContext({
          socketIp: "127.0.0.1",
          headers: { "X-Forwarded-For": "198.51.100.77, 127.0.0.1" },
        }),
        { trustProxy: true }
      ),
      "198.51.100.77"
    );
    // Custom getClientIp callback wins over raw socket inspection
    assert.strictEqual(
      resolveClientIp(
        makeMockContext({
          socketIp: "10.0.0.1",
          headers: { "CF-Connecting-IP": "9.9.9.9" },
        }),
        { getClientIp: () => "::ffff:172.16.0.9" }
      ),
      "172.16.0.9"
    );
  });

  it("enforces fixed windows, resets after expiry, and bounds map size", () => {
    let nowMs = 1_000_000;
    const limiter = new InMemoryRateLimiter({ maxEntries: 2, now: () => nowMs });
    const rule = { limit: 2, periodSeconds: 60 as const };

    assert.deepStrictEqual(limiter.check("a", rule), { allowed: true, retryAfterSeconds: 0 });
    nowMs += 15_000;
    assert.deepStrictEqual(limiter.check("a", rule), { allowed: true, retryAfterSeconds: 0 });
    assert.deepStrictEqual(limiter.check("a", rule), { allowed: false, retryAfterSeconds: 45 });

    // Distinct key is isolated
    assert.deepStrictEqual(limiter.check("b", rule), { allowed: true, retryAfterSeconds: 0 });
    assert.strictEqual(limiter.size, 2);

    // Adding a third key while both are active evicts the oldest (LRU) entry ("a")
    assert.deepStrictEqual(limiter.check("c", rule), { allowed: true, retryAfterSeconds: 0 });
    assert.strictEqual(limiter.size, 2);

    // Expired entries are pruned before evicting active entries
    nowMs += 50_000; // "b" expired (65s elapsed? wait: b started at +15s, so +50s = 50s elapsed -> still active)
    nowMs += 20_000; // now b has 70s elapsed (expired), c has 70s elapsed (expired)
    assert.deepStrictEqual(limiter.check("d", rule), { allowed: true, retryAfterSeconds: 0 });
    assert.strictEqual(limiter.size, 1);

    limiter.clear();
    assert.strictEqual(limiter.size, 0);
  });
});

describe("Rate limiting middleware integration", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("throttles POST /api/share/create at 10/60s per IP with Retry-After and CORS headers", async () => {
    let nowMs = 10_000;
    const storage = new MockStorageAdapter();
    const app = createSyncApp(storage, undefined, { rateLimit: { now: () => nowMs } });
    const origin = "https://roboref.app";

    for (let i = 0; i < 10; i++) {
      const res = await app.request("/api/share/create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.1",
          Origin: origin,
        },
        body: JSON.stringify({
          sku: `RE-V5RC-26-0001-${i}`,
          adminDeviceId: `dev-${i}`,
          adminRefereeName: `Ref ${i}`,
        }),
      });
      assert.strictEqual(res.status, 200, `request ${i + 1} should succeed`);
    }

    nowMs += 10_000;
    const blocked = await app.request("/api/share/create", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.1",
        Origin: origin,
      },
      body: JSON.stringify({
        sku: "RE-V5RC-26-0001-BLOCKED",
        adminDeviceId: "dev-blocked",
        adminRefereeName: "Blocked",
      }),
    });
    assert.strictEqual(blocked.status, 429);
    assert.strictEqual(blocked.headers.get("Retry-After"), "50");
    assert.strictEqual(blocked.headers.get("Access-Control-Allow-Origin"), origin);
    assert.ok(blocked.headers.get("Access-Control-Expose-Headers")?.includes("Retry-After"));
    assert.deepStrictEqual(await blocked.json(), { error: "Too many requests", retryAfter: 50 });

    // A second IP is unaffected
    const otherIp = await app.request("/api/share/create", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.2",
      },
      body: JSON.stringify({
        sku: "RE-V5RC-26-0001-OTHER",
        adminDeviceId: "dev-other",
        adminRefereeName: "Other",
      }),
    });
    assert.strictEqual(otherIp.status, 200);

    // After the 60s window expires, the first IP is allowed again
    nowMs += 50_000;
    const afterReset = await app.request("/api/share/create", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.1",
      },
      body: JSON.stringify({
        sku: "RE-V5RC-26-0001-AFTER",
        adminDeviceId: "dev-after",
        adminRefereeName: "After Reset",
      }),
    });
    assert.strictEqual(afterReset.status, 200);
  });

  it("shares the 30/60s shareLookup bucket across /api/share/join and /api/share/status", async () => {
    const storage = new MockStorageAdapter();
    const app = createSyncApp(storage);
    const ip = "203.0.113.42";

    for (let i = 0; i < 15; i++) {
      const joinRes = await app.request("/api/share/join", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": ip,
        },
        body: JSON.stringify({
          shareId: "ZZZZZZ",
          deviceId: `dev-${i}`,
          refereeName: `Ref ${i}`,
        }),
      });
      assert.strictEqual(joinRes.status, 404);
    }

    for (let i = 0; i < 15; i++) {
      const statusRes = await app.request(`/api/share/status?shareId=ZZZZZZ&deviceId=dev-${i}`, {
        headers: { "CF-Connecting-IP": ip },
      });
      assert.strictEqual(statusRes.status, 404);
    }

    const blockedStatus = await app.request("/api/share/status?shareId=ZZZZZZ&deviceId=dev-over", {
      headers: { "CF-Connecting-IP": ip },
    });
    assert.strictEqual(blockedStatus.status, 429);
    assert.ok(Number(blockedStatus.headers.get("Retry-After")) >= 1);

    const blockedJoin = await app.request("/api/share/join", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": ip,
      },
      body: JSON.stringify({
        shareId: "ZZZZZZ",
        deviceId: "dev-over",
        refereeName: "Over",
      }),
    });
    assert.strictEqual(blockedJoin.status, 429);
  });

  it("separates vexevents cache-bypass limit (10/60s) from normal cached requests (120/60s)", async () => {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const app = createSyncApp(new MockStorageAdapter(), undefined, {
      vexEventsCache: { edgeCache: null },
    });
    const ip = "198.51.100.77";

    // Mix of ?refresh=1 and Cache-Control: no-cache hits the 10/60s bucket
    for (let i = 0; i < 5; i++) {
      const res = await app.request("/api/vexevents/events/RE-TEST-1?refresh=1", {
        headers: { "CF-Connecting-IP": ip },
      });
      assert.strictEqual(res.status, 200);
    }
    for (let i = 0; i < 5; i++) {
      const res = await app.request("/api/vexevents/events/RE-TEST-1", {
        headers: { "CF-Connecting-IP": ip, "Cache-Control": "no-cache" },
      });
      assert.strictEqual(res.status, 200);
    }

    const blockedRefresh = await app.request("/api/vexevents/events/RE-TEST-1?refresh=1", {
      headers: { "CF-Connecting-IP": ip },
    });
    assert.strictEqual(blockedRefresh.status, 429);
    assert.ok(Number(blockedRefresh.headers.get("Retry-After")) >= 1);

    // Normal cached requests from the same IP continue to succeed
    const normalRes = await app.request("/api/vexevents/events/RE-TEST-1", {
      headers: { "CF-Connecting-IP": ip },
    });
    assert.strictEqual(normalRes.status, 200);
  });

  it("allows 25 referees behind one venue NAT IP to sync notes and read photos without 429, while capping uploads at 60/60s", async () => {
    const storage = new MockStorageAdapter();
    const photoStore = new MockPhotoStore();
    const app = createSyncApp(storage, photoStore);
    const venueIp = "192.0.2.55";

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": venueIp,
      },
      body: JSON.stringify({
        sku: "RE-V5RC-26-NAT",
        adminDeviceId: "admin-dev",
        adminRefereeName: "Head Ref",
      }),
    });
    assert.strictEqual(createRes.status, 200);
    const created = (await createRes.json()) as { session: { id: string }; sessionToken: string };
    const shareId = created.session.id;

    // Join 24 additional referees behind the same venue NAT IP
    const devices = [{ deviceId: "admin-dev", token: created.sessionToken }];
    for (let i = 1; i < 25; i++) {
      const joinRes = await app.request("/api/share/join", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": venueIp,
        },
        body: JSON.stringify({
          shareId,
          deviceId: `ref-${i}`,
          refereeName: `Ref ${i}`,
        }),
      });
      assert.strictEqual(joinRes.status, 200);
      const joined = (await joinRes.json()) as { sessionToken: string };
      devices.push({ deviceId: `ref-${i}`, token: joined.sessionToken });
    }

    // Upload one photo to read across all 25 devices
    const firstUpload = await app.request(
      `/api/photos/upload?id=photo-0&noteId=note-0&sku=RE-V5RC-26-NAT&shareId=${shareId}&deviceId=${devices[0].deviceId}`,
      {
        method: "POST",
        headers: {
          "CF-Connecting-IP": venueIp,
          "X-Share-Token": devices[0].token,
          "Content-Type": "image/png",
        },
        body: MINIMAL_PNG,
      }
    );
    assert.strictEqual(firstUpload.status, 200);
    const { id: photoId } = (await firstUpload.json()) as { id: string };

    // All 25 devices push, pull, and read photo (75 requests << 300/60s sync limit)
    for (const dev of devices) {
      const pushRes = await app.request("/api/sync/push", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": venueIp,
          "X-Share-Token": dev.token,
        },
        body: JSON.stringify({
          sku: "RE-V5RC-26-NAT",
          shareId,
          deviceId: dev.deviceId,
          changes: [],
        }),
      });
      assert.strictEqual(pushRes.status, 200);

      const pullRes = await app.request(
        `/api/sync/pull?sku=RE-V5RC-26-NAT&shareId=${shareId}&deviceId=${dev.deviceId}&since=0`,
        {
          headers: {
            "CF-Connecting-IP": venueIp,
            "X-Share-Token": dev.token,
          },
        }
      );
      assert.strictEqual(pullRes.status, 200);

      const photoRes = await app.request(
        `/api/photos/${photoId}?sku=RE-V5RC-26-NAT&shareId=${shareId}&deviceId=${dev.deviceId}`,
        {
          headers: {
            "CF-Connecting-IP": venueIp,
            "X-Share-Token": dev.token,
          },
        }
      );
      assert.strictEqual(photoRes.status, 200);
    }

    // Remaining 59 photo uploads succeed; the 61st returns 429
    for (let i = 1; i < 60; i++) {
      const res = await app.request(
        `/api/photos/upload?id=photo-${i}&noteId=note-${i}&sku=RE-V5RC-26-NAT&shareId=${shareId}&deviceId=${devices[0].deviceId}`,
        {
          method: "POST",
          headers: {
            "CF-Connecting-IP": venueIp,
            "X-Share-Token": devices[0].token,
            "Content-Type": "image/png",
          },
          body: MINIMAL_PNG,
        }
      );
      assert.strictEqual(res.status, 200, `upload ${i + 1} should succeed`);
    }

    const blockedUpload = await app.request(
      `/api/photos/upload?id=photo-60&noteId=note-60&sku=RE-V5RC-26-NAT&shareId=${shareId}&deviceId=${devices[0].deviceId}`,
      {
        method: "POST",
        headers: {
          "CF-Connecting-IP": venueIp,
          "X-Share-Token": devices[0].token,
          "Content-Type": "image/png",
        },
        body: MINIMAL_PNG,
      }
    );
    assert.strictEqual(blockedUpload.status, 429);
    assert.ok(Number(blockedUpload.headers.get("Retry-After")) >= 1);
  });

  it("never throttles OPTIONS, /api/health, or /api/version", async () => {
    const app = createSyncApp(new MockStorageAdapter());
    const ip = "203.0.113.200";

    for (let i = 0; i < 50; i++) {
      const health = await app.request("/api/health", { headers: { "CF-Connecting-IP": ip } });
      assert.strictEqual(health.status, 200);

      const version = await app.request("/api/version", { headers: { "CF-Connecting-IP": ip } });
      assert.strictEqual(version.status, 200);

      const preflight = await app.request("/api/share/create", {
        method: "OPTIONS",
        headers: {
          "CF-Connecting-IP": ip,
          Origin: "https://roboref.app",
          "Access-Control-Request-Method": "POST",
        },
      });
      assert.notStrictEqual(preflight.status, 429);
    }
  });

  it("uses Cloudflare RateLimit bindings when present and falls back to in-memory limiter on error", async () => {
    const calls: string[] = [];
    let allow = true;
    const env: RateLimitBindings = {
      RL_SHARE_CREATE: {
        limit: async ({ key }) => {
          calls.push(key);
          return { success: allow };
        },
      },
    };
    const app = createSyncApp(new MockStorageAdapter());

    const okRes = await app.request(
      "/api/share/create",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.88",
        },
        body: JSON.stringify({ sku: "RE-CF-1", adminDeviceId: "dev-1", adminRefereeName: "Ref" }),
      },
      env
    );
    assert.strictEqual(okRes.status, 200);
    assert.deepStrictEqual(calls, ["shareCreate:198.51.100.88"]);

    allow = false;
    const blockedRes = await app.request(
      "/api/share/create",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.88",
        },
        body: JSON.stringify({ sku: "RE-CF-1", adminDeviceId: "dev-2", adminRefereeName: "Ref" }),
      },
      env
    );
    assert.strictEqual(blockedRes.status, 429);
    assert.strictEqual(blockedRes.headers.get("Retry-After"), "60");
    assert.deepStrictEqual(calls, [
      "shareCreate:198.51.100.88",
      "shareCreate:198.51.100.88",
    ]);

    // When binding throws, falls back to the in-memory limiter
    const originalError = console.error;
    console.error = () => {};
    try {
      const failingEnv: RateLimitBindings = {
        RL_SHARE_CREATE: {
          limit: async () => {
            throw new Error("binding unavailable");
          },
        },
      };
      const fallbackApp = createSyncApp(new MockStorageAdapter(), undefined, {
        rateLimit: { limits: { shareCreate: { limit: 1, periodSeconds: 60 } } },
      });

      const first = await fallbackApp.request(
        "/api/share/create",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.90" },
          body: JSON.stringify({ sku: "RE-CF-2", adminDeviceId: "dev-1", adminRefereeName: "Ref" }),
        },
        failingEnv
      );
      assert.strictEqual(first.status, 200);

      const second = await fallbackApp.request(
        "/api/share/create",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.90" },
          body: JSON.stringify({ sku: "RE-CF-2", adminDeviceId: "dev-2", adminRefereeName: "Ref" }),
        },
        failingEnv
      );
      assert.strictEqual(second.status, 429);
    } finally {
      console.error = originalError;
    }
  });

  it("supports disabling rate limiting via options or RATE_LIMIT_ENABLED=false", async () => {
    const storage = new MockStorageAdapter();
    const disabledApp = createSyncApp(storage, undefined, { rateLimit: false });

    for (let i = 0; i < 15; i++) {
      const res = await disabledApp.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.5" },
        body: JSON.stringify({ sku: `RE-OFF-1-${i}`, adminDeviceId: `dev-${i}`, adminRefereeName: "Ref" }),
      });
      assert.strictEqual(res.status, 200);
    }

    const envDisabledApp = createSyncApp(storage);
    for (let i = 0; i < 15; i++) {
      const res = await envDisabledApp.request(
        "/api/share/create",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.6" },
          body: JSON.stringify({ sku: `RE-OFF-2-${i}`, adminDeviceId: `dev-${i}`, adminRefereeName: "Ref" }),
        },
        { RATE_LIMIT_ENABLED: "false" }
      );
      assert.strictEqual(res.status, 200);
    }
  });
});

describe("cloudflare.config.ts rate-limit bindings", () => {
  it("configures all 6 rate-limit bindings in test and live modes with non-overlapping namespaces", () => {
    const resolveConfig = cloudflareConfig as unknown as (ctx: { mode?: string }) => {
      worker: {
        env?: Record<
          string,
          { type: string; namespace?: string; simple?: { limit: number; period: number } }
        >;
      };
    };
    const testEnv = resolveConfig({ mode: "test" }).worker.env ?? {};
    const liveEnv = resolveConfig({ mode: "live" }).worker.env ?? {};
    const seenNamespaces = new Set<string>();

    for (const [tier, bindingName] of Object.entries(CF_RATE_LIMIT_BINDINGS) as [
      RateLimitTier,
      keyof RateLimitBindings,
    ][]) {
      const rule = DEFAULT_RATE_LIMITS[tier];
      const testBinding = testEnv[bindingName];
      const liveBinding = liveEnv[bindingName];

      assert.strictEqual(testBinding?.type, "rate-limit", `test ${bindingName} type`);
      assert.deepStrictEqual(testBinding?.simple, { limit: rule.limit, period: rule.periodSeconds });
      assert.ok(testBinding?.namespace && /^\d+$/.test(testBinding.namespace));
      assert.ok(!seenNamespaces.has(testBinding.namespace), `duplicate namespace ${testBinding.namespace}`);
      seenNamespaces.add(testBinding.namespace);

      assert.strictEqual(liveBinding?.type, "rate-limit", `live ${bindingName} type`);
      assert.deepStrictEqual(liveBinding?.simple, { limit: rule.limit, period: rule.periodSeconds });
      assert.ok(liveBinding?.namespace && /^\d+$/.test(liveBinding.namespace));
      assert.ok(!seenNamespaces.has(liveBinding.namespace), `duplicate namespace ${liveBinding.namespace}`);
      seenNamespaces.add(liveBinding.namespace);
    }
  });
});
