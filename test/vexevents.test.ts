import { describe, it, afterEach } from "node:test";
import assert from "node:assert";
import { createSyncApp } from "../src/core/app.js";
import {
  BoundedMemoryProxyCache,
  measureByteLength,
  type EdgeCacheLike,
} from "../src/core/vexevents-cache.js";
import type { StorageAdapter, ShareSessionRecord, IncidentNoteRecord, EventRecord } from "../src/core/types.js";

class DummyStorageAdapter implements StorageAdapter {
  async init(): Promise<void> {}
  async getEvent(): Promise<EventRecord | null> { return null; }
  async saveEvent(): Promise<void> {}
  async getNotesSince(): Promise<IncidentNoteRecord[]> { return []; }
  async applyNoteChanges(): Promise<{ latestVersion: number }> { return { latestVersion: 0 }; }
  async createShareSession(s: ShareSessionRecord): Promise<ShareSessionRecord> { return s; }
  async getShareSession(): Promise<ShareSessionRecord | null> { return null; }
  async getActiveSharesForSku(): Promise<ShareSessionRecord[]> { return []; }
  async addParticipant(): Promise<ShareSessionRecord | null> { return null; }
  async updateParticipantName(): Promise<ShareSessionRecord[]> { return []; }
  async removeParticipant(): Promise<{ session: ShareSessionRecord | null; deleted: boolean }> { return { session: null, deleted: false }; }
  async deleteShareSession(): Promise<void> {}
  async purgeSkuNotes(): Promise<void> {}
}

describe("Proxy VEX Events API Endpoints (/api/vexevents/*)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns 502 Bad Gateway with error details when fetch throws an error", async () => {
    globalThis.fetch = async () => {
      throw new Error("Connection timed out to upstream VEX API");
    };

    const app = createSyncApp(new DummyStorageAdapter());
    const res = await app.request("/api/vexevents/events/RE-VRC-23-1234");

    assert.strictEqual(res.status, 502);
    const body = await res.json();
    assert.deepStrictEqual(body, {
      error: "Failed to proxy request to VEX Events API",
      details: "Connection timed out to upstream VEX API",
    });
  });

  it("returns proxied response on success and sets cache headers (MISS then HIT)", async () => {
    let fetchCalls = 0;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      fetchCalls++;
      return new Response(JSON.stringify({ data: "event_data" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const app = createSyncApp(new DummyStorageAdapter());

    // First request - Cache MISS
    const res1 = await app.request("/api/vexevents/events/RE-VRC-23-9999");
    assert.strictEqual(res1.status, 200);
    assert.strictEqual(res1.headers.get("X-RoboRef-Cache"), "MISS");
    const data1 = await res1.json();
    assert.deepStrictEqual(data1, { data: "event_data" });
    assert.strictEqual(fetchCalls, 1);

    // Second request - Cache HIT
    const res2 = await app.request("/api/vexevents/events/RE-VRC-23-9999");
    assert.strictEqual(res2.status, 200);
    assert.strictEqual(res2.headers.get("X-RoboRef-Cache"), "HIT");
    const data2 = await res2.json();
    assert.deepStrictEqual(data2, { data: "event_data" });
    assert.strictEqual(fetchCalls, 1); // fetch should not be called again
  });

  it("falls back to test.roboref.app if primary upstream returns non-ok status and non-direct auth", async () => {
    const fetchedUrls: string[] = [];
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const urlStr = input.toString();
      fetchedUrls.push(urlStr);
      if (urlStr.startsWith("https://roboref.app/")) {
        return new Response("Not Found", { status: 404 });
      }
      if (urlStr.startsWith("https://test.roboref.app/")) {
        return new Response(JSON.stringify({ data: "fallback_data" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Bad Request", { status: 400 });
    };

    const app = createSyncApp(new DummyStorageAdapter());
    const res = await app.request("/api/vexevents/teams/1234A");

    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.deepStrictEqual(data, { data: "fallback_data" });
    assert.strictEqual(fetchedUrls.length, 2);
    assert.ok(fetchedUrls[0].startsWith("https://roboref.app/"));
    assert.ok(fetchedUrls[1].startsWith("https://test.roboref.app/"));
  });

  it("uses 10-minute TTL for events/:id/teams and short 1-minute TTL for events with empty divisions", async () => {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const urlStr = input.toString();
      if (urlStr.includes("/teams")) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (urlStr.includes("EMPTY-DIVS")) {
        return new Response(JSON.stringify({ data: [{ id: 100, sku: "EMPTY-DIVS", divisions: [] }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [{ id: 101, sku: "WITH-DIVS", divisions: [{ id: 1, name: "Default" }] }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const app = createSyncApp(new DummyStorageAdapter());

    const teamsRes = await app.request("/api/vexevents/events/100/teams");
    assert.strictEqual(teamsRes.headers.get("Cache-Control"), "public, max-age=600");

    const emptyDivsRes = await app.request("/api/vexevents/events?sku[]=EMPTY-DIVS");
    assert.strictEqual(emptyDivsRes.headers.get("Cache-Control"), "public, max-age=60");

    const withDivsRes = await app.request("/api/vexevents/events?sku[]=WITH-DIVS");
    assert.strictEqual(withDivsRes.headers.get("Cache-Control"), "public, max-age=300");
  });

  it("bypasses cache and updates canonical cache entry when refresh query param is provided", async () => {
    let fetchCalls = 0;
    const fetchedUrls: string[] = [];
    globalThis.fetch = async (input: RequestInfo | URL) => {
      fetchCalls++;
      fetchedUrls.push(input.toString());
      const divisions = fetchCalls === 1 ? [] : [{ id: 1, name: "Default Division" }];
      return new Response(JSON.stringify({ data: [{ id: 42, sku: "RE-V5RC-26-0042", divisions }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const app = createSyncApp(new DummyStorageAdapter());
    const env = { VEX_EVENTS_TOKEN: "test-token" };

    // 1. Initial load before schedule/divisions exist -> MISS
    const res1 = await app.request("/api/vexevents/events?sku[]=RE-V5RC-26-0042", {}, env as any);
    assert.strictEqual(res1.headers.get("X-RoboRef-Cache"), "MISS");
    const body1 = (await res1.json()) as any;
    assert.strictEqual(body1.data[0].divisions.length, 0);
    assert.strictEqual(fetchCalls, 1);

    // 2. Normal repeat request -> HIT (still empty divisions)
    const res2 = await app.request("/api/vexevents/events?sku[]=RE-V5RC-26-0042", {}, env as any);
    assert.strictEqual(res2.headers.get("X-RoboRef-Cache"), "HIT");
    assert.strictEqual(fetchCalls, 1);

    // 3. Explicit refresh -> bypasses cache, strips 'refresh' for upstream VEX API, returns fresh divisions
    const res3 = await app.request("/api/vexevents/events?sku[]=RE-V5RC-26-0042&refresh=1700000000", {}, env as any);
    assert.strictEqual(res3.headers.get("X-RoboRef-Cache"), "MISS");
    assert.strictEqual(res3.headers.get("Cache-Control"), "no-cache, no-store, must-revalidate");
    const body3 = (await res3.json()) as any;
    assert.strictEqual(body3.data[0].divisions.length, 1);
    assert.strictEqual(fetchCalls, 2);
    assert.ok(!fetchedUrls[1].includes("refresh="), "Upstream direct VEX URL should strip refresh parameter");

    // 4. Subsequent normal request -> HIT with the newly updated divisions!
    const res4 = await app.request("/api/vexevents/events?sku[]=RE-V5RC-26-0042", {}, env as any);
    assert.strictEqual(res4.headers.get("X-RoboRef-Cache"), "HIT");
    const body4 = (await res4.json()) as any;
    assert.strictEqual(body4.data[0].divisions.length, 1);
    assert.strictEqual(fetchCalls, 2);
  });

  it("rejects path traversal attempts with 400 Bad Request", async () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return new Response("OK", { status: 200 });
    };

    const app = createSyncApp(new DummyStorageAdapter());

    const res1 = await app.request("/api/vexevents/%252e%252e/admin");
    assert.strictEqual(res1.status, 400);
    const body1 = await res1.json();
    assert.deepStrictEqual(body1, { error: "Invalid path specified" });

    const res2 = await app.request("/api/vexevents/events/%252e%252e/admin");
    assert.strictEqual(res2.status, 400);

    assert.strictEqual(fetchCalls, 0, "No upstream fetch calls should be attempted on path traversal");
  });

  it("evicts least recently used entries when maxEntries is exceeded", async () => {
    const fetchedPaths: string[] = [];
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const urlStr = input.toString();
      fetchedPaths.push(urlStr);
      return new Response(JSON.stringify({ url: urlStr }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const app = createSyncApp(new DummyStorageAdapter(), undefined, {
      vexEventsCache: { maxEntries: 2, edgeCache: null },
    });

    // Populate A and B
    const a1 = await app.request("/api/vexevents/events/A");
    assert.strictEqual(a1.headers.get("X-RoboRef-Cache"), "MISS");
    const b1 = await app.request("/api/vexevents/events/B");
    assert.strictEqual(b1.headers.get("X-RoboRef-Cache"), "MISS");

    // Touch A so B becomes least recently used
    const a2 = await app.request("/api/vexevents/events/A");
    assert.strictEqual(a2.headers.get("X-RoboRef-Cache"), "HIT");

    // Insert C -> should evict B, keeping A
    const c1 = await app.request("/api/vexevents/events/C");
    assert.strictEqual(c1.headers.get("X-RoboRef-Cache"), "MISS");

    const a3 = await app.request("/api/vexevents/events/A");
    assert.strictEqual(a3.headers.get("X-RoboRef-Cache"), "HIT");
    const c2 = await app.request("/api/vexevents/events/C");
    assert.strictEqual(c2.headers.get("X-RoboRef-Cache"), "HIT");
    const b2 = await app.request("/api/vexevents/events/B");
    assert.strictEqual(b2.headers.get("X-RoboRef-Cache"), "MISS");
    assert.strictEqual(fetchedPaths.length, 4);
  });

  it("prunes expired entries on write instead of evicting still-valid entries", async () => {
    let nowMs = 1_000_000;
    let fetchCalls = 0;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      fetchCalls++;
      const urlStr = input.toString();
      return new Response(JSON.stringify({ ok: true, url: urlStr }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const app = createSyncApp(new DummyStorageAdapter(), undefined, {
      vexEventsCache: { maxEntries: 2, edgeCache: null, now: () => nowMs },
    });

    // Entry 1: matches endpoint has 60s TTL
    const r1 = await app.request("/api/vexevents/events/1/divisions/1/matches");
    assert.strictEqual(r1.headers.get("X-RoboRef-Cache"), "MISS");

    // Entry 2: teams endpoint has 600s TTL
    const r2 = await app.request("/api/vexevents/events/1/teams");
    assert.strictEqual(r2.headers.get("X-RoboRef-Cache"), "MISS");

    // Advance 61s: Entry 1 is expired, Entry 2 is still valid
    nowMs += 61_000;

    // Insert Entry 3: should prune expired Entry 1 and keep Entry 2
    const r3 = await app.request("/api/vexevents/events/2/teams");
    assert.strictEqual(r3.headers.get("X-RoboRef-Cache"), "MISS");

    const r2Again = await app.request("/api/vexevents/events/1/teams");
    assert.strictEqual(r2Again.headers.get("X-RoboRef-Cache"), "HIT");
    assert.strictEqual(fetchCalls, 3);
  });

  it("enforces maxTotalBytes and maxEntryBytes without blocking oversized responses, and invalidates stale entries on oversized refresh", async () => {
    let callCount = 0;
    let returnLargeGrow = false;
    const largePayload = JSON.stringify({ data: "x".repeat(200) });
    globalThis.fetch = async (input: RequestInfo | URL) => {
      callCount++;
      const urlStr = input.toString();
      if (urlStr.includes("BIG")) {
        return new Response(largePayload, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (urlStr.includes("GROW") && returnLargeGrow) {
        return new Response(largePayload, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: "small" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const app = createSyncApp(new DummyStorageAdapter(), undefined, {
      vexEventsCache: { maxEntries: 10, maxTotalBytes: 40, maxEntryBytes: 60, edgeCache: null },
    });

    // Oversized response is still returned 200 OK with full body, never cached
    const big1 = await app.request("/api/vexevents/events/BIG");
    assert.strictEqual(big1.status, 200);
    assert.strictEqual(big1.headers.get("X-RoboRef-Cache"), "MISS");
    assert.strictEqual(await big1.text(), largePayload);

    const big2 = await app.request("/api/vexevents/events/BIG");
    assert.strictEqual(big2.status, 200);
    assert.strictEqual(big2.headers.get("X-RoboRef-Cache"), "MISS");
    assert.strictEqual(callCount, 2);

    // Cache small GROW response, then refresh with oversized body -> invalidates stale cached small entry
    const grow1 = await app.request("/api/vexevents/events/GROW");
    assert.strictEqual(grow1.headers.get("X-RoboRef-Cache"), "MISS");
    assert.strictEqual(await grow1.text(), JSON.stringify({ data: "small" }));

    returnLargeGrow = true;
    const growRefresh = await app.request("/api/vexevents/events/GROW?refresh=1");
    assert.strictEqual(growRefresh.status, 200);
    assert.strictEqual(growRefresh.headers.get("X-RoboRef-Cache"), "MISS");
    assert.strictEqual(await growRefresh.text(), largePayload);

    const growAfter = await app.request("/api/vexevents/events/GROW");
    assert.strictEqual(growAfter.status, 200);
    assert.strictEqual(growAfter.headers.get("X-RoboRef-Cache"), "MISS");
    assert.strictEqual(await growAfter.text(), largePayload);
  });

  it("evicts oldest entries to stay within maxTotalBytes budget", async () => {
    const payload = JSON.stringify({ v: "1234567890" }); // 18 bytes
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return new Response(payload, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const app = createSyncApp(new DummyStorageAdapter(), undefined, {
      vexEventsCache: {
        maxEntries: 10,
        maxTotalBytes: payload.length * 2 + 2,
        maxEntryBytes: payload.length * 2,
        edgeCache: null,
      },
    });

    await app.request("/api/vexevents/events/E1");
    await app.request("/api/vexevents/events/E2");
    await app.request("/api/vexevents/events/E3"); // evicts E1

    const e2 = await app.request("/api/vexevents/events/E2");
    assert.strictEqual(e2.headers.get("X-RoboRef-Cache"), "HIT");
    const e3 = await app.request("/api/vexevents/events/E3");
    assert.strictEqual(e3.headers.get("X-RoboRef-Cache"), "HIT");
    const e1 = await app.request("/api/vexevents/events/E1");
    assert.strictEqual(e1.headers.get("X-RoboRef-Cache"), "MISS");
    assert.strictEqual(fetchCalls, 4);
  });

  it("bypasses cache on Cache-Control: no-cache (case-insensitive) and updates canonical entry", async () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ version: fetchCalls }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const app = createSyncApp(new DummyStorageAdapter(), undefined, {
      vexEventsCache: { edgeCache: null },
    });

    const r1 = await app.request("/api/vexevents/events/RE-V5RC-26-1111");
    assert.strictEqual(r1.headers.get("X-RoboRef-Cache"), "MISS");
    assert.deepStrictEqual(await r1.json(), { version: 1 });

    // Lowercase no-cache bypasses cache and overwrites entry
    const r2 = await app.request("/api/vexevents/events/RE-V5RC-26-1111", {
      headers: { "Cache-Control": "no-cache" },
    });
    assert.strictEqual(r2.headers.get("X-RoboRef-Cache"), "MISS");
    assert.strictEqual(r2.headers.get("Cache-Control"), "no-cache, no-store, must-revalidate");
    assert.deepStrictEqual(await r2.json(), { version: 2 });

    // Uppercase NO-CACHE bypasses cache and overwrites entry again
    const r3 = await app.request("/api/vexevents/events/RE-V5RC-26-1111", {
      headers: { "Cache-Control": "NO-CACHE" },
    });
    assert.strictEqual(r3.headers.get("X-RoboRef-Cache"), "MISS");
    assert.strictEqual(r3.headers.get("Cache-Control"), "no-cache, no-store, must-revalidate");
    assert.deepStrictEqual(await r3.json(), { version: 3 });

    // Subsequent normal request hits latest cached version
    const r4 = await app.request("/api/vexevents/events/RE-V5RC-26-1111");
    assert.strictEqual(r4.headers.get("X-RoboRef-Cache"), "HIT");
    assert.deepStrictEqual(await r4.json(), { version: 3 });
    assert.strictEqual(fetchCalls, 3);
  });

  it("normalizes query parameter order for cache keys", async () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const app = createSyncApp(new DummyStorageAdapter(), undefined, {
      vexEventsCache: { edgeCache: null },
    });

    const r1 = await app.request("/api/vexevents/events?a=1&b=2");
    assert.strictEqual(r1.headers.get("X-RoboRef-Cache"), "MISS");
    const r2 = await app.request("/api/vexevents/events?b=2&a=1");
    assert.strictEqual(r2.headers.get("X-RoboRef-Cache"), "HIT");
    assert.strictEqual(fetchCalls, 1);
  });

  it("layers edge cache across isolates without leaking Auth or CORS headers, and handles refresh/waitUntil/delete/errors", async () => {
    const store = new Map<string, { req: Request; res: Response }>();
    const matchCalls: Request[] = [];
    const putCalls: Array<{ req: Request; res: Response }> = [];
    const deleteCalls: Request[] = [];

    const edgeCache: EdgeCacheLike = {
      async match(request) {
        const req = typeof request === "string" ? new Request(request) : request;
        matchCalls.push(req);
        const stored = store.get(req.url);
        return stored ? stored.res.clone() : undefined;
      },
      async put(request, response) {
        const req = typeof request === "string" ? new Request(request) : request;
        putCalls.push({ req, res: response.clone() });
        store.set(req.url, { req, res: response.clone() });
      },
      async delete(request) {
        const req = typeof request === "string" ? new Request(request) : request;
        deleteCalls.push(req);
        return store.delete(req.url);
      },
    };

    let fetchCalls = 0;
    let returnOversized = false;
    const oversizedBody = JSON.stringify({ data: "z".repeat(200) });
    globalThis.fetch = async () => {
      fetchCalls++;
      return new Response(
        returnOversized ? oversizedBody : JSON.stringify({ version: fetchCalls }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      );
    };

    const app1 = createSyncApp(new DummyStorageAdapter(), undefined, {
      vexEventsCache: { edgeCache, maxEntryBytes: 100 },
    });

    // Populate via Worker ExecutionContext.waitUntil
    const waitUntilPromises: Promise<unknown>[] = [];
    const execCtx = {
      waitUntil(promise: Promise<unknown>) {
        waitUntilPromises.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const req1 = new Request("https://roboref.app/api/vexevents/events?sku[]=RE-V5RC-26-7777", {
      headers: {
        Authorization: "Bearer secret-token",
        Origin: "https://roboref.app",
      },
    });
    const res1 = await app1.fetch(req1, {} as any, execCtx);
    assert.strictEqual(res1.status, 200);
    assert.strictEqual(res1.headers.get("X-RoboRef-Cache"), "MISS");
    assert.strictEqual(res1.headers.get("Access-Control-Allow-Origin"), "https://roboref.app");
    assert.deepStrictEqual(await res1.json(), { version: 1 });
    assert.strictEqual(waitUntilPromises.length, 1, "waitUntil should be called for edge cache put");
    await Promise.all(waitUntilPromises);

    assert.strictEqual(putCalls.length, 1);
    assert.strictEqual(putCalls[0].req.headers.get("Authorization"), null);
    assert.strictEqual(putCalls[0].res.headers.get("Access-Control-Allow-Origin"), null);

    // Fresh isolate app2 hits edge cache and gets dynamic CORS header for a different allowed origin
    const app2 = createSyncApp(new DummyStorageAdapter(), undefined, {
      vexEventsCache: { edgeCache, maxEntryBytes: 100 },
    });
    const res2 = await app2.request("/api/vexevents/events?sku[]=RE-V5RC-26-7777", {
      headers: { Origin: "https://robovolunteers.link" },
    });
    assert.strictEqual(res2.status, 200);
    assert.strictEqual(res2.headers.get("X-RoboRef-Cache"), "HIT");
    assert.strictEqual(res2.headers.get("Access-Control-Allow-Origin"), "https://robovolunteers.link");
    assert.deepStrictEqual(await res2.json(), { version: 1 });
    assert.strictEqual(fetchCalls, 1);

    // ?refresh bypasses edgeCache.match and overwrites canonical edge entry
    const matchCountBeforeRefresh = matchCalls.length;
    const resRefresh = await app2.request("/api/vexevents/events?sku[]=RE-V5RC-26-7777&refresh=123");
    assert.strictEqual(resRefresh.headers.get("X-RoboRef-Cache"), "MISS");
    assert.deepStrictEqual(await resRefresh.json(), { version: 2 });
    assert.strictEqual(matchCalls.length, matchCountBeforeRefresh);
    assert.strictEqual(putCalls.length, 2);

    // Cache-Control: no-cache bypasses edgeCache.match and overwrites canonical edge entry
    const resNoCache = await app2.request("/api/vexevents/events?sku[]=RE-V5RC-26-7777", {
      headers: { "Cache-Control": "no-cache" },
    });
    assert.strictEqual(resNoCache.headers.get("X-RoboRef-Cache"), "MISS");
    assert.deepStrictEqual(await resNoCache.json(), { version: 3 });
    assert.strictEqual(matchCalls.length, matchCountBeforeRefresh);
    assert.strictEqual(putCalls.length, 3);

    // Fresh isolate app3 reads the updated edge entry as a HIT
    const app3 = createSyncApp(new DummyStorageAdapter(), undefined, {
      vexEventsCache: { edgeCache, maxEntryBytes: 100 },
    });
    const res3 = await app3.request("/api/vexevents/events?sku[]=RE-V5RC-26-7777");
    assert.strictEqual(res3.headers.get("X-RoboRef-Cache"), "HIT");
    assert.deepStrictEqual(await res3.json(), { version: 3 });
    assert.strictEqual(fetchCalls, 3);

    // Oversized refresh deletes stale edge entry
    returnOversized = true;
    const resOversized = await app3.request("/api/vexevents/events?sku[]=RE-V5RC-26-7777&refresh=999");
    assert.strictEqual(resOversized.status, 200);
    assert.strictEqual(await resOversized.text(), oversizedBody);
    assert.strictEqual(deleteCalls.length, 1);
    assert.strictEqual(store.size, 0);
  });

  it("falls back gracefully when edgeCache.match or edgeCache.put throws", async () => {
    const failingEdgeCache: EdgeCacheLike = {
      async match() {
        throw new Error("edge match failure");
      },
      async put() {
        throw new Error("edge put failure");
      },
    };

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const app = createSyncApp(new DummyStorageAdapter(), undefined, {
      vexEventsCache: { edgeCache: failingEdgeCache },
    });

    const res = await app.request("/api/vexevents/events/RE-V5RC-26-5555");
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get("X-RoboRef-Cache"), "MISS");
    assert.deepStrictEqual(await res.json(), { ok: true });
  });

  it("discovers globalThis.caches.default automatically when edgeCache option is omitted", async () => {
    const originalCaches = (globalThis as { caches?: unknown }).caches;
    const store = new Map<string, Response>();
    (globalThis as { caches?: unknown }).caches = {
      default: {
        async match(request: Request | string) {
          const url = typeof request === "string" ? request : request.url;
          const res = store.get(url);
          return res ? res.clone() : undefined;
        },
        async put(request: Request | string, response: Response) {
          const url = typeof request === "string" ? request : request.url;
          store.set(url, response.clone());
        },
      },
    };

    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ source: "upstream" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      const app1 = createSyncApp(new DummyStorageAdapter());
      const res1 = await app1.request("/api/vexevents/events/AUTO-EDGE");
      assert.strictEqual(res1.headers.get("X-RoboRef-Cache"), "MISS");

      const app2 = createSyncApp(new DummyStorageAdapter());
      const res2 = await app2.request("/api/vexevents/events/AUTO-EDGE");
      assert.strictEqual(res2.headers.get("X-RoboRef-Cache"), "HIT");
      assert.deepStrictEqual(await res2.json(), { source: "upstream" });
      assert.strictEqual(fetchCalls, 1);
    } finally {
      if (originalCaches === undefined) {
        delete (globalThis as { caches?: unknown }).caches;
      } else {
        (globalThis as { caches?: unknown }).caches = originalCaches;
      }
    }
  });
});

describe("BoundedMemoryProxyCache", () => {
  it("tracks UTF-8 byte lengths, prunes expired entries, evicts LRU, and rejects oversized bodies", () => {
    let nowMs = 10_000;
    const cache = new BoundedMemoryProxyCache({
      maxEntries: 3,
      maxTotalBytes: 25,
      maxEntryBytes: 15,
      now: () => nowMs,
    });

    // Multi-byte UTF-8 string ("é" is 2 bytes in UTF-8)
    const utf8Body = "éééé"; // 8 bytes, length 4
    assert.strictEqual(measureByteLength(utf8Body), 8);
    assert.strictEqual(cache.set("k1", { body: utf8Body, status: 200, contentType: "text/plain", expires: nowMs + 1000 }), true);
    assert.strictEqual(cache.byteLength, 8);
    assert.strictEqual(cache.size, 1);

    // Second entry fits (8 + 8 = 16 <= 25)
    assert.strictEqual(cache.set("k2", { body: "12345678", status: 200, contentType: "text/plain", expires: nowMs + 5000 }), true);
    assert.strictEqual(cache.byteLength, 16);

    // Touch k1 so k2 is LRU, then advance time so k1 expires
    assert.ok(cache.get("k1"));
    nowMs += 1500;
    assert.strictEqual(cache.get("k1"), undefined);
    assert.strictEqual(cache.size, 1);
    assert.strictEqual(cache.byteLength, 8);

    // Fill with expired entry via pruneExpired test
    assert.strictEqual(cache.set("k3", { body: "12345", status: 200, contentType: "text/plain", expires: nowMs + 100 }), true);
    nowMs += 200;
    assert.strictEqual(cache.pruneExpired(), 1);
    assert.strictEqual(cache.size, 1);
    assert.strictEqual(cache.byteLength, 8);

    // Oversized body is rejected and deletes any existing entry for that key
    assert.strictEqual(cache.set("k2", { body: "1234567890123456", status: 200, contentType: "text/plain", expires: nowMs + 5000 }), false);
    assert.strictEqual(cache.get("k2"), undefined);
    assert.strictEqual(cache.size, 0);
    assert.strictEqual(cache.byteLength, 0);

    // Fill to maxTotalBytes and trigger byte-budget eviction
    assert.strictEqual(cache.set("a", { body: "1234567890", status: 200, contentType: "text/plain", expires: nowMs + 5000 }), true);
    assert.strictEqual(cache.set("b", { body: "1234567890", status: 200, contentType: "text/plain", expires: nowMs + 5000 }), true);
    assert.strictEqual(cache.byteLength, 20);
    assert.strictEqual(cache.set("c", { body: "1234567890", status: 200, contentType: "text/plain", expires: nowMs + 5000 }), true);
    assert.strictEqual(cache.get("a"), undefined);
    assert.ok(cache.get("b"));
    assert.ok(cache.get("c"));
    assert.strictEqual(cache.byteLength, 20);
  });
});
