export const DEFAULT_PROXY_CACHE_MAX_ENTRIES = 500;
export const DEFAULT_PROXY_CACHE_MAX_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_PROXY_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024; // 2 MiB

const EDGE_CACHE_ORIGIN = "https://vexevents-cache.internal";
const EDGE_CACHE_EXPIRES_HEADER = "X-RoboRef-Cache-Expires";
const textEncoder = new TextEncoder();

export interface CachedProxyResponse {
  body: string;
  status: number;
  contentType: string;
  expires: number;
  sizeBytes: number;
}

export interface EdgeCacheLike {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
  delete?(request: Request | string): Promise<boolean>;
}

export interface BoundedMemoryCacheOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  now?: () => number;
}

export interface VexEventsCacheOptions extends BoundedMemoryCacheOptions {
  edgeCache?: EdgeCacheLike | null;
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.floor(value));
}

export function measureByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

export function resolveDefaultEdgeCache(): EdgeCacheLike | null {
  const cachesApi = (globalThis as { caches?: { default?: unknown } }).caches;
  const candidate = cachesApi?.default as Partial<EdgeCacheLike> | undefined;
  if (
    candidate &&
    typeof candidate.match === "function" &&
    typeof candidate.put === "function"
  ) {
    return candidate as EdgeCacheLike;
  }
  return null;
}

export function buildEdgeCacheRequest(rawPath: string, canonicalSearch: string): Request {
  const encodedPath = rawPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return new Request(`${EDGE_CACHE_ORIGIN}/${encodedPath}${canonicalSearch}`, {
    method: "GET",
  });
}

function parseEdgeExpiry(response: Response, nowMs: number): number {
  const rawExpires = response.headers.get(EDGE_CACHE_EXPIRES_HEADER);
  if (rawExpires) {
    const parsedExpires = Number.parseInt(rawExpires, 10);
    if (Number.isFinite(parsedExpires)) {
      return parsedExpires;
    }
  }

  const cacheControl = response.headers.get("Cache-Control");
  if (cacheControl) {
    const maxAgeMatch = /max-age=(\d+)/i.exec(cacheControl);
    if (maxAgeMatch) {
      return nowMs + Number.parseInt(maxAgeMatch[1], 10) * 1000;
    }
  }

  return nowMs + 60_000;
}

export class BoundedMemoryProxyCache {
  readonly maxEntries: number;
  readonly maxTotalBytes: number;
  readonly maxEntryBytes: number;

  private readonly nowFn: () => number;
  private readonly entries = new Map<string, CachedProxyResponse>();
  private totalBytes = 0;

  constructor(options: BoundedMemoryCacheOptions = {}) {
    this.maxEntries = clampPositiveInt(options.maxEntries, DEFAULT_PROXY_CACHE_MAX_ENTRIES);
    this.maxTotalBytes = clampPositiveInt(
      options.maxTotalBytes,
      DEFAULT_PROXY_CACHE_MAX_TOTAL_BYTES
    );
    this.maxEntryBytes = clampPositiveInt(
      options.maxEntryBytes,
      DEFAULT_PROXY_CACHE_MAX_ENTRY_BYTES
    );
    this.nowFn = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  pruneExpired(nowMs: number = this.nowFn()): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.expires <= nowMs) {
        this.entries.delete(key);
        this.totalBytes -= entry.sizeBytes;
        removed++;
      }
    }
    return removed;
  }

  get(key: string): CachedProxyResponse | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.expires <= this.nowFn()) {
      this.delete(key);
      return undefined;
    }
    // Refresh LRU position (insertion order: oldest first, newest last)
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(
    key: string,
    value: Omit<CachedProxyResponse, "sizeBytes"> & { sizeBytes?: number }
  ): boolean {
    const nowMs = this.nowFn();
    const sizeBytes = value.sizeBytes ?? measureByteLength(value.body);

    if (
      value.expires <= nowMs ||
      sizeBytes > this.maxEntryBytes ||
      sizeBytes > this.maxTotalBytes
    ) {
      this.delete(key);
      return false;
    }

    this.pruneExpired(nowMs);
    this.delete(key);

    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.maxEntries || this.totalBytes + sizeBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }

    this.entries.set(key, {
      body: value.body,
      status: value.status,
      contentType: value.contentType,
      expires: value.expires,
      sizeBytes,
    });
    this.totalBytes += sizeBytes;
    return true;
  }

  delete(key: string): boolean {
    const existing = this.entries.get(key);
    if (!existing) {
      return false;
    }
    this.entries.delete(key);
    this.totalBytes -= existing.sizeBytes;
    return true;
  }
}

export class VexEventsProxyCache {
  readonly memory: BoundedMemoryProxyCache;
  private readonly explicitEdgeCache: EdgeCacheLike | null | undefined;
  private readonly nowFn: () => number;

  constructor(options: VexEventsCacheOptions = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    this.explicitEdgeCache = options.edgeCache;
    this.memory = new BoundedMemoryProxyCache({
      maxEntries: options.maxEntries,
      maxTotalBytes: options.maxTotalBytes,
      maxEntryBytes: options.maxEntryBytes,
      now: this.nowFn,
    });
  }

  now(): number {
    return this.nowFn();
  }

  private getEdgeCache(): EdgeCacheLike | null {
    return this.explicitEdgeCache !== undefined
      ? this.explicitEdgeCache
      : resolveDefaultEdgeCache();
  }

  async get(
    cacheKey: string,
    rawPath: string,
    canonicalSearch: string
  ): Promise<{ entry: CachedProxyResponse; source: "memory" | "edge" } | undefined> {
    const memoryHit = this.memory.get(cacheKey);
    if (memoryHit) {
      return { entry: memoryHit, source: "memory" };
    }

    const edgeCache = this.getEdgeCache();
    if (!edgeCache) {
      return undefined;
    }

    let edgeResponse: Response | undefined;
    try {
      edgeResponse = await edgeCache.match(buildEdgeCacheRequest(rawPath, canonicalSearch));
    } catch {
      return undefined;
    }

    if (!edgeResponse) {
      return undefined;
    }

    const nowMs = this.nowFn();
    const expires = parseEdgeExpiry(edgeResponse, nowMs);
    if (expires <= nowMs) {
      return undefined;
    }

    const body = await edgeResponse.text();
    const status = edgeResponse.status;
    const contentType = edgeResponse.headers.get("content-type") || "application/json";
    const sizeBytes = measureByteLength(body);

    const entry: CachedProxyResponse = {
      body,
      status,
      contentType,
      expires,
      sizeBytes,
    };

    // Backfill L1 memory cache (automatically skips oversized entries)
    this.memory.set(cacheKey, entry);

    return { entry, source: "edge" };
  }

  async set(
    cacheKey: string,
    rawPath: string,
    canonicalSearch: string,
    entry: { body: string; status: number; contentType: string; ttlSecs: number },
    waitUntil?: (promise: Promise<unknown>) => void
  ): Promise<{ cachedInMemory: boolean; cachedInEdge: boolean }> {
    const nowMs = this.nowFn();
    const expires = nowMs + entry.ttlSecs * 1000;
    const sizeBytes = measureByteLength(entry.body);
    const edgeCache = this.getEdgeCache();

    if (entry.ttlSecs <= 0 || sizeBytes > this.memory.maxEntryBytes) {
      this.memory.delete(cacheKey);
      if (edgeCache?.delete) {
        const deletePromise = Promise.resolve()
          .then(() => edgeCache.delete!(buildEdgeCacheRequest(rawPath, canonicalSearch)))
          .catch(() => false);
        if (waitUntil) {
          waitUntil(deletePromise);
        } else {
          await deletePromise;
        }
      }
      return { cachedInMemory: false, cachedInEdge: false };
    }

    const cachedInMemory = this.memory.set(cacheKey, {
      body: entry.body,
      status: entry.status,
      contentType: entry.contentType,
      expires,
      sizeBytes,
    });

    if (!edgeCache) {
      return { cachedInMemory, cachedInEdge: false };
    }

    const cacheRequest = buildEdgeCacheRequest(rawPath, canonicalSearch);
    const cacheResponse = new Response(entry.body, {
      status: entry.status,
      headers: {
        "Content-Type": entry.contentType,
        "Cache-Control": `public, max-age=${entry.ttlSecs}`,
        [EDGE_CACHE_EXPIRES_HEADER]: String(expires),
      },
    });

    let cachedInEdge = true;
    const putPromise = Promise.resolve()
      .then(() => edgeCache.put(cacheRequest, cacheResponse))
      .catch(() => {
        cachedInEdge = false;
      });

    if (waitUntil) {
      waitUntil(putPromise);
    } else {
      await putPromise;
    }

    return { cachedInMemory, cachedInEdge };
  }
}
