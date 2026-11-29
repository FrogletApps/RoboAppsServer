import type { R2Bucket } from "@cloudflare/workers-types";
import type { PhotoBlobStore } from "../core/types.js";

const R2_DELETE_BATCH_LIMIT = 1000;

export class R2PhotoBlobStore implements PhotoBlobStore {
  private bucket: R2Bucket;

  constructor(bucket: R2Bucket) {
    this.bucket = bucket;
  }

  async put(key: string, data: Uint8Array, contentType: string): Promise<void> {
    await this.bucket.put(key, data, {
      httpMetadata: { contentType },
    });
  }

  async get(key: string): Promise<{ data: Uint8Array; contentType: string } | null> {
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    const buffer = await obj.arrayBuffer();
    return {
      data: new Uint8Array(buffer),
      contentType: obj.httpMetadata?.contentType || "image/jpeg",
    };
  }

  async delete(keys: string[]): Promise<void> {
    if (!keys.length) return;
    for (let i = 0; i < keys.length; i += R2_DELETE_BATCH_LIMIT) {
      const chunk = keys.slice(i, i + R2_DELETE_BATCH_LIMIT);
      await this.bucket.delete(chunk);
    }
  }
}

export class MemoryPhotoBlobStore implements PhotoBlobStore {
  public readonly objects = new Map<string, { data: Uint8Array; contentType: string }>();

  async put(key: string, data: Uint8Array, contentType: string): Promise<void> {
    this.objects.set(key, { data: new Uint8Array(data), contentType });
  }

  async get(key: string): Promise<{ data: Uint8Array; contentType: string } | null> {
    const entry = this.objects.get(key);
    if (!entry) return null;
    return { data: new Uint8Array(entry.data), contentType: entry.contentType };
  }

  async delete(keys: string[]): Promise<void> {
    for (const key of keys) {
      this.objects.delete(key);
    }
  }
}
