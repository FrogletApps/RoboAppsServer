import { describe, it } from "node:test";
import assert from "node:assert";
import { createSyncApp, purgeExpiredPhotos } from "../src/core/app.js";
import { LocalSqliteAdapter } from "../src/adapters/local-sqlite.js";
import { MemoryPhotoBlobStore, R2PhotoBlobStore } from "../src/adapters/photo-stores.js";
import { MAX_PHOTO_SIZE_BYTES, MAX_PHOTOS_PER_NOTE } from "../src/core/types.js";

function makeFakeJpeg(sizeBytes = 64): Uint8Array {
  const bytes = new Uint8Array(Math.max(12, sizeBytes));
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  bytes[bytes.length - 2] = 0xff;
  bytes[bytes.length - 1] = 0xd9;
  return bytes;
}

describe("Incident Photo Endpoints & Purge", () => {
  async function createTestSetup() {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();
    const blobStore = new MemoryPhotoBlobStore();
    const app = createSyncApp(storage, blobStore);

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-1001",
        adminDeviceId: "dev-alice",
        adminRefereeName: "Alice",
      }),
    });
    const { session, sessionToken: aliceToken } = await createRes.json();

    const joinRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-bob",
        refereeName: "Bob",
      }),
    });
    const { sessionToken: bobToken } = await joinRes.json();

    return {
      storage,
      blobStore,
      app,
      strictApp: createSyncApp(storage, blobStore, { shareAuthMode: "strict" }),
      shareId: session.id as string,
      sku: "RE-VRC-26-1001",
      aliceToken: aliceToken as string,
      bobToken: bobToken as string,
    };
  }

  it("uploads, downloads, and deletes a compressed JPEG photo across share members", async () => {
    const { app, strictApp, blobStore, shareId, sku, aliceToken, bobToken } = await createTestSetup();
    const jpeg = makeFakeJpeg(1024);

    // Alice uploads
    const uploadRes = await app.request(
      `/api/photos/upload?id=photo-1&noteId=note-1&sku=${sku}&shareId=${shareId}&deviceId=dev-alice`,
      {
        method: "POST",
        headers: {
          "Content-Type": "image/jpeg",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: jpeg,
      }
    );
    assert.strictEqual(uploadRes.status, 200);
    const uploadJson = await uploadRes.json();
    assert.strictEqual(uploadJson.success, true);
    assert.strictEqual(uploadJson.id, "photo-1");
    assert.strictEqual(uploadJson.sizeBytes, 1024);
    assert.strictEqual(uploadJson.mimeType, "image/jpeg");
    assert.strictEqual(blobStore.objects.size, 1);

    // Bob (another session member) downloads
    const getRes = await app.request(
      `/api/photos/photo-1?sku=${sku}&shareId=${shareId}&deviceId=dev-bob`,
      { headers: { Authorization: `Bearer ${bobToken}` } }
    );
    assert.strictEqual(getRes.status, 200);
    assert.strictEqual(getRes.headers.get("content-type"), "image/jpeg");
    const downloaded = new Uint8Array(await getRes.arrayBuffer());
    assert.deepStrictEqual(downloaded, jpeg);

    // Missing token -> 401 in strict mode; invalid token -> 401 in default mode
    const missingTokenGet = await strictApp.request(
      `/api/photos/photo-1?sku=${sku}&shareId=${shareId}&deviceId=dev-bob`
    );
    assert.strictEqual(missingTokenGet.status, 401);

    const badTokenUpload = await app.request(
      `/api/photos/upload?id=photo-bad&noteId=note-1&sku=${sku}&shareId=${shareId}&deviceId=dev-alice`,
      {
        method: "POST",
        headers: { "Content-Type": "image/jpeg", Authorization: "Bearer wrong-token" },
        body: jpeg,
      }
    );
    assert.strictEqual(badTokenUpload.status, 401);

    // Bob cannot spoof Alice's deviceId with Bob's token
    const spoofDel = await app.request(
      `/api/photos/photo-1?sku=${sku}&shareId=${shareId}&deviceId=dev-alice`,
      { method: "DELETE", headers: { Authorization: `Bearer ${bobToken}` } }
    );
    assert.strictEqual(spoofDel.status, 403);

    // Non-member cannot download
    const intruderRes = await app.request(
      `/api/photos/photo-1?sku=${sku}&shareId=${shareId}&deviceId=dev-intruder`,
      { headers: { Authorization: `Bearer ${bobToken}` } }
    );
    assert.strictEqual(intruderRes.status, 403);

    // Bob deletes the photo
    const delRes = await app.request(
      `/api/photos/photo-1?sku=${sku}&shareId=${shareId}&deviceId=dev-bob`,
      { method: "DELETE", headers: { Authorization: `Bearer ${bobToken}` } }
    );
    assert.strictEqual(delRes.status, 200);
    const delJson = await delRes.json();
    assert.strictEqual(delJson.deleted, true);
    assert.strictEqual(blobStore.objects.size, 0);

    // Subsequent GET returns 404 expired
    const afterDelRes = await app.request(
      `/api/photos/photo-1?sku=${sku}&shareId=${shareId}&deviceId=dev-alice`,
      { headers: { Authorization: `Bearer ${aliceToken}` } }
    );
    assert.strictEqual(afterDelRes.status, 404);
  });

  it("rejects non-image payloads, oversized photos, and enforces 20 photos per note cap", async () => {
    const { app, shareId, sku, aliceToken } = await createTestSetup();

    // Non-image payload
    const badRes = await app.request(
      `/api/photos/upload?id=bad-1&noteId=note-1&sku=${sku}&shareId=${shareId}&deviceId=dev-alice`,
      {
        method: "POST",
        headers: {
          "Content-Type": "image/jpeg",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: new TextEncoder().encode("not a real jpeg"),
      }
    );
    assert.strictEqual(badRes.status, 400);

    // Oversized payload (> 250 KB)
    const tooBigRes = await app.request(
      `/api/photos/upload?id=big-1&noteId=note-1&sku=${sku}&shareId=${shareId}&deviceId=dev-alice`,
      {
        method: "POST",
        headers: {
          "Content-Type": "image/jpeg",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: makeFakeJpeg(MAX_PHOTO_SIZE_BYTES + 1),
      }
    );
    assert.strictEqual(tooBigRes.status, 413);

    // Upload up to MAX_PHOTOS_PER_NOTE (20) photos for note-cap
    const smallJpeg = makeFakeJpeg(128);
    for (let i = 1; i <= MAX_PHOTOS_PER_NOTE; i++) {
      const res = await app.request(
        `/api/photos/upload?id=p-${i}&noteId=note-cap&sku=${sku}&shareId=${shareId}&deviceId=dev-alice`,
        {
          method: "POST",
          headers: {
            "Content-Type": "image/jpeg",
            Authorization: `Bearer ${aliceToken}`,
          },
          body: smallJpeg,
        }
      );
      assert.strictEqual(res.status, 200, `Photo ${i} should succeed`);
    }

    // 21st photo on the same note is rejected
    const overCapRes = await app.request(
      `/api/photos/upload?id=p-21&noteId=note-cap&sku=${sku}&shareId=${shareId}&deviceId=dev-alice`,
      {
        method: "POST",
        headers: {
          "Content-Type": "image/jpeg",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: smallJpeg,
      }
    );
    assert.strictEqual(overCapRes.status, 400);
    const overCapJson = await overCapRes.json();
    assert.strictEqual(overCapJson.error, "MAX_PHOTOS_PER_NOTE_EXCEEDED");
    assert.strictEqual(overCapJson.maxPhotos, 20);

    // Re-uploading an existing photo ID on the same note still succeeds (idempotent retry)
    const retryRes = await app.request(
      `/api/photos/upload?id=p-1&noteId=note-cap&sku=${sku}&shareId=${shareId}&deviceId=dev-alice`,
      {
        method: "POST",
        headers: {
          "Content-Type": "image/jpeg",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: smallJpeg,
      }
    );
    assert.strictEqual(retryRes.status, 200);
  });

  it("isolates photos across separate share sessions and purges blobs when a session ends", async () => {
    const { app, blobStore, shareId: shareA, sku, aliceToken } = await createTestSetup();

    // Create separate session B for same SKU
    const createB = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku,
        adminDeviceId: "dev-charlie",
        adminRefereeName: "Charlie",
        force: true,
      }),
    });
    const { session: sessionB, sessionToken: charlieToken } = await createB.json();

    const jpeg = makeFakeJpeg(256);
    await app.request(
      `/api/photos/upload?id=shared-photo-a&noteId=note-a&sku=${sku}&shareId=${shareA}&deviceId=dev-alice`,
      { method: "POST", headers: { Authorization: `Bearer ${aliceToken}` }, body: jpeg }
    );
    await app.request(
      `/api/photos/upload?id=shared-photo-b&noteId=note-b&sku=${sku}&shareId=${sessionB.id}&deviceId=dev-charlie`,
      { method: "POST", headers: { Authorization: `Bearer ${charlieToken}` }, body: jpeg }
    );
    assert.strictEqual(blobStore.objects.size, 2);

    // Charlie cannot read or overwrite Alice's photo
    const crossRead = await app.request(
      `/api/photos/shared-photo-a?sku=${sku}&shareId=${sessionB.id}&deviceId=dev-charlie`,
      { headers: { Authorization: `Bearer ${charlieToken}` } }
    );
    assert.strictEqual(crossRead.status, 403);

    const crossWrite = await app.request(
      `/api/photos/upload?id=shared-photo-a&noteId=note-b&sku=${sku}&shareId=${sessionB.id}&deviceId=dev-charlie`,
      { method: "POST", headers: { Authorization: `Bearer ${charlieToken}` }, body: jpeg }
    );
    assert.strictEqual(crossWrite.status, 403);

    // Charlie leaves session B (alone) -> only session B's photo blob is purged
    const leaveB = await app.request("/api/share/leave", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${charlieToken}`,
      },
      body: JSON.stringify({ shareId: sessionB.id, deviceId: "dev-charlie" }),
    });
    assert.strictEqual(leaveB.status, 200);
    assert.strictEqual(blobStore.objects.size, 1);

    // Alice's photo is still downloadable
    const aliceStillThere = await app.request(
      `/api/photos/shared-photo-a?sku=${sku}&shareId=${shareA}&deviceId=dev-alice`,
      { headers: { Authorization: `Bearer ${aliceToken}` } }
    );
    assert.strictEqual(aliceStillThere.status, 200);
  });

  it("purges photos older than 60 days and returns 410 for expired photos on GET", async () => {
    const { storage, blobStore, app, shareId, sku, aliceToken, bobToken } = await createTestSetup();
    const now = Date.now();
    const sixtyOneDaysAgo = now - 61 * 24 * 60 * 60 * 1000;
    const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;
    const jpeg = makeFakeJpeg(128);

    await blobStore.put(`photos/${shareId}/old-1.jpg`, jpeg, "image/jpeg");
    await storage.savePhotoMeta({
      id: "old-1",
      noteId: "n1",
      sku,
      shareId,
      deviceId: "dev-alice",
      mimeType: "image/jpeg",
      sizeBytes: jpeg.byteLength,
      createdAt: sixtyOneDaysAgo,
      objectKey: `photos/${shareId}/old-1.jpg`,
    });

    await blobStore.put(`photos/${shareId}/old-2.jpg`, jpeg, "image/jpeg");
    await storage.savePhotoMeta({
      id: "old-2",
      noteId: "n1",
      sku,
      shareId,
      deviceId: "dev-alice",
      mimeType: "image/jpeg",
      sizeBytes: jpeg.byteLength,
      createdAt: sixtyOneDaysAgo,
      objectKey: `photos/${shareId}/old-2.jpg`,
    });

    await blobStore.put(`photos/${shareId}/fresh-1.jpg`, jpeg, "image/jpeg");
    await storage.savePhotoMeta({
      id: "fresh-1",
      noteId: "n1",
      sku,
      shareId,
      deviceId: "dev-alice",
      mimeType: "image/jpeg",
      sizeBytes: jpeg.byteLength,
      createdAt: tenDaysAgo,
      objectKey: `photos/${shareId}/fresh-1.jpg`,
    });

    // Direct GET on expired photo returns 410 and deletes it
    const expiredGet = await app.request(
      `/api/photos/old-1?sku=${sku}&shareId=${shareId}&deviceId=dev-alice`,
      { headers: { Authorization: `Bearer ${aliceToken}` } }
    );
    assert.strictEqual(expiredGet.status, 410);
    assert.strictEqual(blobStore.objects.has(`photos/${shareId}/old-1.jpg`), false);

    // Scheduled purge cleans up remaining expired photo (old-2) and preserves fresh-1
    const purgeResult = await purgeExpiredPhotos(storage, blobStore, 60, now);
    assert.strictEqual(purgeResult.purgedCount, 1);
    assert.strictEqual(blobStore.objects.has(`photos/${shareId}/old-2.jpg`), false);
    assert.strictEqual(blobStore.objects.has(`photos/${shareId}/fresh-1.jpg`), true);

    const freshGet = await app.request(
      `/api/photos/fresh-1?sku=${sku}&shareId=${shareId}&deviceId=dev-bob`,
      { headers: { Authorization: `Bearer ${bobToken}` } }
    );
    assert.strictEqual(freshGet.status, 200);
  });

  it("syncs photoIds array on incident notes via push and pull", async () => {
    const { app, shareId, sku, aliceToken, bobToken } = await createTestSetup();

    const pushRes = await app.request("/api/sync/push", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${aliceToken}`,
      },
      body: JSON.stringify({
        sku,
        shareId,
        deviceId: "dev-alice",
        changes: [
          {
            id: "note-with-photos",
            sku,
            teamNumber: "1234A",
            ruleCodes: ["<G1>"],
            severity: "minor",
            notes: "See attached photos",
            refereeName: "Alice",
            deviceId: "dev-alice",
            createdAt: 1000,
            updatedAt: 1000,
            photoIds: ["photo-a", "photo-b"],
            isDeleted: false,
            version: 0,
          },
        ],
      }),
    });
    assert.strictEqual(pushRes.status, 200);

    const pullRes = await app.request(
      `/api/sync/pull?sku=${sku}&since=0&shareId=${shareId}&deviceId=dev-bob`,
      { headers: { Authorization: `Bearer ${bobToken}` } }
    );
    assert.strictEqual(pullRes.status, 200);
    const pullJson = await pullRes.json();
    assert.strictEqual(pullJson.changes.length, 1);
    assert.deepStrictEqual(pullJson.changes[0].photoIds, ["photo-a", "photo-b"]);
  });

  it("R2PhotoBlobStore wraps R2Bucket put, get, and batched delete", async () => {
    const storeMap = new Map<string, { data: Uint8Array; contentType: string }>();
    const deleteBatches: string[][] = [];
    const mockR2 = {
      async put(key: string, value: Uint8Array, opts?: any) {
        storeMap.set(key, {
          data: new Uint8Array(value),
          contentType: opts?.httpMetadata?.contentType || "application/octet-stream",
        });
      },
      async get(key: string) {
        const entry = storeMap.get(key);
        if (!entry) return null;
        return {
          httpMetadata: { contentType: entry.contentType },
          async arrayBuffer() {
            return entry.data.buffer.slice(entry.data.byteOffset, entry.data.byteOffset + entry.data.byteLength);
          },
        };
      },
      async delete(keys: string | string[]) {
        const arr = Array.isArray(keys) ? keys : [keys];
        deleteBatches.push(arr);
        for (const k of arr) storeMap.delete(k);
      },
    };

    const r2Store = new R2PhotoBlobStore(mockR2 as any);
    const sample = makeFakeJpeg(64);
    await r2Store.put("photos/ABC123/p1.jpg", sample, "image/jpeg");

    const loaded = await r2Store.get("photos/ABC123/p1.jpg");
    assert.ok(loaded);
    assert.strictEqual(loaded.contentType, "image/jpeg");
    assert.deepStrictEqual(loaded.data, sample);

    await r2Store.delete(["photos/ABC123/p1.jpg"]);
    assert.strictEqual(deleteBatches.length, 1);
    assert.strictEqual(await r2Store.get("photos/ABC123/p1.jpg"), null);
  });
});
