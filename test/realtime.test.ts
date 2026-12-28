import { describe, it } from "node:test";
import assert from "node:assert";
import { createSyncApp, purgeExpiredSessions } from "../src/core/app.js";
import { InMemoryShareEventHub } from "../src/core/sse-hub.js";
import type { ShareEventNotifier, ShareRealtimeEvent } from "../src/core/realtime.js";
import { LocalSqliteAdapter } from "../src/adapters/local-sqlite.js";
import { MemoryPhotoBlobStore } from "../src/adapters/photo-stores.js";
import {
  DurableObjectShareEventNotifier,
  ShareSessionHub,
} from "../src/adapters/cloudflare-do-hub.js";
import type { IncidentNoteRecord } from "../src/core/types.js";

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

function makeNote(
  id: string,
  sku: string,
  deviceId = "dev-alice",
  updatedAt = Date.now()
): IncidentNoteRecord {
  return {
    id,
    sku,
    teamNumber: "1234A",
    ruleCodes: ["G12"],
    severity: "minor",
    notes: "Test incident",
    refereeName: "Alice",
    deviceId,
    createdAt: updatedAt,
    updatedAt,
    isDeleted: false,
    version: 1,
  };
}

class SseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = "";
  public closed = false;

  constructor(response: Response) {
    assert.ok(response.body, "SSE response must have a readable body");
    this.reader = response.body.getReader();
  }

  async nextEvent(timeoutMs = 2000): Promise<{ event: string; data: ShareRealtimeEvent }> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const separatorIdx = this.buffer.indexOf("\n\n");
      if (separatorIdx >= 0) {
        const block = this.buffer.slice(0, separatorIdx);
        this.buffer = this.buffer.slice(separatorIdx + 2);
        const lines = block.split("\n").filter((l) => !l.startsWith(":"));
        if (lines.length === 0) {
          continue;
        }
        let event = "message";
        let dataLine = "";
        for (const line of lines) {
          if (line.startsWith("event:")) {
            event = line.slice("event:".length).trim();
          } else if (line.startsWith("data:")) {
            dataLine += line.slice("data:".length).trim();
          }
        }
        if (dataLine) {
          return { event, data: JSON.parse(dataLine) as ShareRealtimeEvent };
        }
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for SSE event. Buffer: ${JSON.stringify(this.buffer)}`);
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Timed out reading SSE chunk")),
            remaining
          );
          (timer as { unref?: () => void }).unref?.();
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });

      if (result.done) {
        this.closed = true;
        throw new Error("SSE stream closed unexpectedly");
      }
      this.buffer += this.decoder.decode(result.value, { stream: true });
    }
  }

  async waitForClose(timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error("Timed out waiting for SSE stream to close");
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Timed out waiting for SSE close")),
            remaining
          );
          (timer as { unref?: () => void }).unref?.();
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      if (result.done) {
        this.closed = true;
        return;
      }
      this.buffer += this.decoder.decode(result.value, { stream: true });
    }
  }

  async cancel(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      await this.reader.cancel().catch(() => {});
    }
  }
}

async function createSessionWithMembers(
  app: ReturnType<typeof createSyncApp>,
  sku: string,
  adminDeviceId: string,
  memberDeviceIds: string[] = []
): Promise<{ shareId: string; tokens: Record<string, string> }> {
  const createRes = await app.request("/api/share/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sku,
      adminDeviceId,
      adminRefereeName: `Admin ${adminDeviceId}`,
      force: true,
    }),
  });
  assert.strictEqual(createRes.status, 200);
  const { session, sessionToken: adminToken } = await createRes.json();
  const tokens: Record<string, string> = { [adminDeviceId]: adminToken };

  for (const memberId of memberDeviceIds) {
    const joinRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: memberId,
        refereeName: `Ref ${memberId}`,
      }),
    });
    assert.strictEqual(joinRes.status, 200);
    const joinJson = await joinRes.json();
    tokens[memberId] = joinJson.sessionToken;
  }

  return { shareId: session.id as string, tokens };
}

class FakeWebSocket {
  public sent: string[] = [];
  public closedWith: { code?: number; reason?: string } | null = null;
  public attachment: unknown = null;
  public shouldThrowOnSend = false;

  send(message: string): void {
    if (this.shouldThrowOnSend) {
      throw new Error("Socket write failed");
    }
    this.sent.push(message);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
  }

  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

class FakeDurableObjectState {
  public sockets: Array<{ ws: FakeWebSocket; tags: string[] }> = [];
  public autoResponse: unknown = null;

  acceptWebSocket(ws: WebSocket, tags: string[] = []): void {
    this.sockets.push({ ws: ws as unknown as FakeWebSocket, tags });
  }

  getWebSockets(tag?: string): WebSocket[] {
    if (!tag) {
      return this.sockets.map((entry) => entry.ws as unknown as WebSocket);
    }
    return this.sockets
      .filter((entry) => entry.tags.includes(tag))
      .map((entry) => entry.ws as unknown as WebSocket);
  }

  setWebSocketAutoResponse(pair?: unknown): void {
    this.autoResponse = pair ?? null;
  }
}

function createFakeDoNamespace() {
  const hubs = new Map<string, { state: FakeDurableObjectState; hub: ShareSessionHub; servers: FakeWebSocket[] }>();

  const getOrCreate = (name: string) => {
    let entry = hubs.get(name);
    if (!entry) {
      const state = new FakeDurableObjectState();
      const servers: FakeWebSocket[] = [];
      const hub = new ShareSessionHub(state as any, undefined, {
        createWebSocketPair: () => {
          const client = new FakeWebSocket();
          const server = new FakeWebSocket();
          servers.push(server);
          return [client as unknown as WebSocket, server as unknown as WebSocket];
        },
        createUpgradeResponse: (client) => {
          // Node's Response constructor forbids status 101; simulate a 101 response object for unit tests.
          return {
            status: 101,
            headers: new Headers({ Upgrade: "websocket" }),
            webSocket: client,
          } as unknown as Response;
        },
      });
      entry = { state, hub, servers };
      hubs.set(name, entry);
    }
    return entry;
  };

  const namespace = {
    idFromName: (name: string) => ({ toString: () => name, name }),
    get: (id: { name: string }) => {
      const entry = getOrCreate(id.name);
      return {
        fetch: (request: Request) => entry.hub.fetch(request),
      };
    },
  };

  return { namespace: namespace as any, hubs };
}

describe("Real-time Share Session Notifications (SSE / WebSockets)", () => {
  it("returns 501 fallback when realtime notifier is not configured and preserves polling", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();
    const app = createSyncApp(storage);

    const { shareId, tokens } = await createSessionWithMembers(app, "RE-VRC-26-5010", "dev-alice");

    const eventsRes = await app.request(
      `/api/share/events?shareId=${shareId}&deviceId=dev-alice&sessionToken=${encodeURIComponent(tokens["dev-alice"])}`
    );
    assert.strictEqual(eventsRes.status, 501);
    const eventsJson = await eventsRes.json();
    assert.strictEqual(eventsJson.error, "REALTIME_UNAVAILABLE");
    assert.strictEqual(eventsJson.fallbackToPolling, true);

    const pushRes = await app.request("/api/sync/push", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens["dev-alice"]}`,
      },
      body: JSON.stringify({
        sku: "RE-VRC-26-5010",
        shareId,
        deviceId: "dev-alice",
        changes: [makeNote("n-fallback-1", "RE-VRC-26-5010")],
      }),
    });
    assert.strictEqual(pushRes.status, 200);

    const pullRes = await app.request(
      `/api/sync/pull?sku=RE-VRC-26-5010&shareId=${shareId}&deviceId=dev-alice&since=0`,
      { headers: { Authorization: `Bearer ${tokens["dev-alice"]}` } }
    );
    assert.strictEqual(pullRes.status, 200);
    const pullJson = await pullRes.json();
    assert.strictEqual(pullJson.changes.length, 1);
    assert.strictEqual(pullJson.changes[0].id, "n-fallback-1");
  });

  it("enforces authorization, validation, expiration, and connection limits on GET /api/share/events", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();
    const hub = new InMemoryShareEventHub({ heartbeatIntervalMs: 0, maxConnectionsPerSession: 2 });
    const app = createSyncApp(storage, undefined, { shareEvents: hub });
    const strictApp = createSyncApp(storage, undefined, {
      shareEvents: hub,
      shareAuthMode: "strict",
    });

    const { shareId: shareA, tokens: tokensA } = await createSessionWithMembers(app, "RE-VRC-26-1001", "dev-alice");
    const { shareId: shareB } = await createSessionWithMembers(app, "RE-VRC-26-1002", "dev-carol");

    try {
      // Missing params -> 400
      assert.strictEqual((await app.request("/api/share/events")).status, 400);
      assert.strictEqual((await app.request(`/api/share/events?shareId=${shareA}`)).status, 400);
      assert.strictEqual((await app.request("/api/share/events?deviceId=dev-alice")).status, 400);

      // Missing token -> 401 in strict mode
      assert.strictEqual(
        (await strictApp.request(`/api/share/events?shareId=${shareA}&deviceId=dev-alice`)).status,
        401
      );

      // Invalid token -> 401
      assert.strictEqual(
        (
          await app.request(
            `/api/share/events?shareId=${shareA}&deviceId=dev-alice&sessionToken=wrong-token`
          )
        ).status,
        401
      );

      // Unknown shareId -> 404
      const notFoundRes = await app.request(
        `/api/share/events?shareId=ZZZZZZ&deviceId=dev-alice&sessionToken=${encodeURIComponent(tokensA["dev-alice"])}`
      );
      assert.strictEqual(notFoundRes.status, 404);
      assert.strictEqual((await notFoundRes.json()).ended, true);

      // Non-member -> 403
      const intruderRes = await app.request(
        `/api/share/events?shareId=${shareA}&deviceId=dev-intruder&sessionToken=${encodeURIComponent(tokensA["dev-alice"])}`
      );
      assert.strictEqual(intruderRes.status, 403);

      // Member of session A cannot subscribe to session B -> 403
      const crossRes = await app.request(
        `/api/share/events?shareId=${shareB}&deviceId=dev-alice&sessionToken=${encodeURIComponent(tokensA["dev-alice"])}`
      );
      assert.strictEqual(crossRes.status, 403);

      // Mismatched optional sku -> 403
      const skuMismatchRes = await app.request(
        `/api/share/events?shareId=${shareA}&deviceId=dev-alice&sku=RE-VRC-26-9999&sessionToken=${encodeURIComponent(tokensA["dev-alice"])}`
      );
      assert.strictEqual(skuMismatchRes.status, 403);

      // Connection cap -> 429 (test both Authorization: Bearer and X-Share-Token transports)
      const conn1 = await app.request(
        `/api/share/events?shareId=${shareA}&deviceId=dev-alice`,
        { headers: { Authorization: `Bearer ${tokensA["dev-alice"]}` } }
      );
      const conn2 = await app.request(
        `/api/share/events?shareId=${shareA}&deviceId=dev-alice`,
        { headers: { "X-Share-Token": tokensA["dev-alice"] } }
      );
      assert.strictEqual(conn1.status, 200);
      assert.strictEqual(conn2.status, 200);
      const reader1 = new SseReader(conn1);
      const reader2 = new SseReader(conn2);
      const cappedRes = await app.request(
        `/api/share/events?shareId=${shareA}&deviceId=dev-alice&sessionToken=${encodeURIComponent(tokensA["dev-alice"])}`
      );
      assert.strictEqual(cappedRes.status, 429);
      await reader1.cancel();
      await reader2.cancel();

      // Expired session -> 410
      const { shareId: expiredShare, tokens: expTokens } = await createSessionWithMembers(app, "RE-VRC-26-EXPD", "dev-exp");
      const sess = await storage.getShareSession(expiredShare);
      assert.ok(sess);
      // Force updatedAt back > 30 days
      (storage as any).db
        .prepare("UPDATE share_sessions SET updatedAt = ? WHERE id = ?")
        .run(Date.now() - 35 * 24 * 60 * 60 * 1000, expiredShare);

      const expiredRes = await app.request(
        `/api/share/events?shareId=${expiredShare}&deviceId=dev-exp&sessionToken=${encodeURIComponent(expTokens["dev-exp"])}`
      );
      assert.strictEqual(expiredRes.status, 410);
      const expiredJson = await expiredRes.json();
      assert.strictEqual(expiredJson.expired, true);
      assert.strictEqual(expiredJson.ended, true);
    } finally {
      hub.closeAll();
    }
  });

  it("broadcasts notes, photos, and session mutations over SSE isolated per share session", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();
    const photoStore = new MemoryPhotoBlobStore();
    const hub = new InMemoryShareEventHub({ heartbeatIntervalMs: 0 });
    const app = createSyncApp(storage, photoStore, { shareEvents: hub });

    const { shareId: shareA, tokens: tokensA } = await createSessionWithMembers(app, "RE-VRC-26-2001", "dev-alice", ["dev-bob"]);
    const { shareId: shareB, tokens: tokensB } = await createSessionWithMembers(app, "RE-VRC-26-2002", "dev-carol");

    const resAlice = await app.request(
      `/api/share/events?shareId=${shareA.toLowerCase()}&deviceId=dev-alice&sessionToken=${encodeURIComponent(tokensA["dev-alice"])}`
    );
    const resBob = await app.request(
      `/api/share/events?shareId=${shareA}&deviceId=dev-bob&sessionToken=${encodeURIComponent(tokensA["dev-bob"])}`
    );
    const resCarol = await app.request(
      `/api/share/events?shareId=${shareB}&deviceId=dev-carol&sessionToken=${encodeURIComponent(tokensB["dev-carol"])}`
    );

    assert.strictEqual(resAlice.status, 200);
    assert.strictEqual(
      resAlice.headers.get("content-type"),
      "text/event-stream; charset=utf-8"
    );

    const alice = new SseReader(resAlice);
    const bob = new SseReader(resBob);
    const carol = new SseReader(resCarol);

    try {
      // Initial connected event
      const aliceConn = await alice.nextEvent();
      assert.strictEqual(aliceConn.event, "connected");
      assert.strictEqual(aliceConn.data.shareId, shareA);
      assert.strictEqual(aliceConn.data.sku, "RE-VRC-26-2001");

      assert.strictEqual((await bob.nextEvent()).event, "connected");
      assert.strictEqual((await carol.nextEvent()).event, "connected");

      // Empty push should NOT broadcast
      const emptyPush = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokensA["dev-alice"]}` },
        body: JSON.stringify({
          sku: "RE-VRC-26-2001",
          shareId: shareA,
          deviceId: "dev-alice",
          changes: [],
        }),
      });
      assert.strictEqual(emptyPush.status, 200);

      // Push note change -> Alice & Bob get notes_changed
      const pushRes = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokensA["dev-alice"]}` },
        body: JSON.stringify({
          sku: "RE-VRC-26-2001",
          shareId: shareA,
          deviceId: "dev-alice",
          changes: [makeNote("note-rt-1", "RE-VRC-26-2001", "dev-alice")],
        }),
      });
      assert.strictEqual(pushRes.status, 200);
      const pushJson = await pushRes.json();

      const aliceNote = await alice.nextEvent();
      const bobNote = await bob.nextEvent();
      assert.strictEqual(aliceNote.event, "notes_changed");
      assert.strictEqual(aliceNote.data.latestVersion, pushJson.latestVersion);
      assert.strictEqual(aliceNote.data.actorDeviceId, "dev-alice");
      assert.strictEqual(bobNote.event, "notes_changed");
      assert.strictEqual(bobNote.data.latestVersion, pushJson.latestVersion);

      // Polling /api/sync/pull continues to work identically alongside SSE
      const pullRes = await app.request(
        `/api/sync/pull?sku=RE-VRC-26-2001&shareId=${shareA}&deviceId=dev-bob&since=0`,
        { headers: { Authorization: `Bearer ${tokensA["dev-bob"]}` } }
      );
      assert.strictEqual(pullRes.status, 200);
      const pullJson = await pullRes.json();
      assert.strictEqual(pullJson.changes.length, 1);
      assert.strictEqual(pullJson.changes[0].id, "note-rt-1");

      // Upload photo -> photo_changed (uploaded)
      const uploadRes = await app.request(
        `/api/photos/upload?id=ph-rt-1&noteId=note-rt-1&sku=RE-VRC-26-2001&shareId=${shareA}&deviceId=dev-alice`,
        {
          method: "POST",
          headers: { "Content-Type": "image/jpeg", Authorization: `Bearer ${tokensA["dev-alice"]}` },
          body: makeFakeJpeg(128),
        }
      );
      assert.strictEqual(uploadRes.status, 200);
      const alicePhotoUp = await alice.nextEvent();
      assert.strictEqual(alicePhotoUp.event, "photo_changed");
      assert.strictEqual(alicePhotoUp.data.action, "uploaded");
      assert.strictEqual(alicePhotoUp.data.photoId, "ph-rt-1");
      assert.strictEqual(alicePhotoUp.data.noteId, "note-rt-1");
      assert.strictEqual((await bob.nextEvent()).data.action, "uploaded");

      // Delete photo -> photo_changed (deleted)
      const delRes = await app.request(
        `/api/photos/ph-rt-1?sku=RE-VRC-26-2001&shareId=${shareA}&deviceId=dev-bob`,
        { method: "DELETE", headers: { Authorization: `Bearer ${tokensA["dev-bob"]}` } }
      );
      assert.strictEqual(delRes.status, 200);
      const alicePhotoDel = await alice.nextEvent();
      assert.strictEqual(alicePhotoDel.event, "photo_changed");
      assert.strictEqual(alicePhotoDel.data.action, "deleted");
      assert.strictEqual(alicePhotoDel.data.photoId, "ph-rt-1");
      assert.strictEqual((await bob.nextEvent()).data.action, "deleted");

      // Join -> session_updated (joined)
      const joinRes = await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shareId: shareA,
          deviceId: "dev-dave",
          refereeName: "Dave",
        }),
      });
      assert.strictEqual(joinRes.status, 200);
      assert.strictEqual((await alice.nextEvent()).data.action, "joined");
      assert.strictEqual((await bob.nextEvent()).data.action, "joined");

      // Rename -> session_updated (renamed)
      const renameRes = await app.request("/api/share/update-name", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokensA["dev-bob"]}` },
        body: JSON.stringify({
          shareId: shareA,
          deviceId: "dev-bob",
          refereeName: "Bob Senior",
        }),
      });
      assert.strictEqual(renameRes.status, 200);
      const aliceRename = await alice.nextEvent();
      assert.strictEqual(aliceRename.event, "session_updated");
      assert.strictEqual(aliceRename.data.action, "renamed");
      assert.strictEqual(aliceRename.data.targetDeviceId, "dev-bob");
      assert.strictEqual((await bob.nextEvent()).data.action, "renamed");

      // Update settings -> session_updated (settings_updated)
      const settingsRes = await app.request("/api/share/update-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokensA["dev-alice"]}` },
        body: JSON.stringify({
          shareId: shareA,
          adminDeviceId: "dev-alice",
          escalateToDqThreshold: 3,
        }),
      });
      assert.strictEqual(settingsRes.status, 200);
      const aliceSettings = await alice.nextEvent();
      assert.strictEqual(aliceSettings.event, "session_updated");
      assert.strictEqual(aliceSettings.data.action, "settings_updated");
      assert.strictEqual((await bob.nextEvent()).data.action, "settings_updated");

      // Update role -> session_updated (role_updated)
      const roleRes = await app.request("/api/share/update-role", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokensA["dev-alice"]}` },
        body: JSON.stringify({
          shareId: shareA,
          adminDeviceId: "dev-alice",
          targetDeviceId: "dev-bob",
          role: "admin",
        }),
      });
      assert.strictEqual(roleRes.status, 200);
      const aliceRole = await alice.nextEvent();
      assert.strictEqual(aliceRole.event, "session_updated");
      assert.strictEqual(aliceRole.data.action, "role_updated");
      assert.strictEqual(aliceRole.data.actorDeviceId, "dev-alice");
      assert.strictEqual(aliceRole.data.targetDeviceId, "dev-bob");
      const bobRole = await bob.nextEvent();
      assert.strictEqual(bobRole.event, "session_updated");
      assert.strictEqual(bobRole.data.action, "role_updated");
      assert.strictEqual(bobRole.data.targetDeviceId, "dev-bob");

      // Transfer admin -> session_updated (admin_transferred)
      const transferRes = await app.request("/api/share/transfer-admin", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokensA["dev-alice"]}` },
        body: JSON.stringify({
          shareId: shareA,
          adminDeviceId: "dev-alice",
          newAdminDeviceId: "dev-bob",
        }),
      });
      assert.strictEqual(transferRes.status, 200);
      const aliceTransfer = await alice.nextEvent();
      assert.strictEqual(aliceTransfer.event, "session_updated");
      assert.strictEqual(aliceTransfer.data.action, "admin_transferred");
      assert.strictEqual(aliceTransfer.data.actorDeviceId, "dev-alice");
      assert.strictEqual(aliceTransfer.data.targetDeviceId, "dev-bob");
      const bobTransfer = await bob.nextEvent();
      assert.strictEqual(bobTransfer.event, "session_updated");
      assert.strictEqual(bobTransfer.data.action, "admin_transferred");
      assert.strictEqual(bobTransfer.data.targetDeviceId, "dev-bob");

      // Verify Carol (session B) received none of session A's events
      await assert.rejects(() => carol.nextEvent(80), /Timed out/);

      // Admin closes session A -> Alice & Bob receive session_closed and disconnect; Carol remains connected
      const closeRes = await app.request("/api/share/close", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokensA["dev-bob"]}` },
        body: JSON.stringify({
          shareId: shareA,
          adminDeviceId: "dev-bob",
        }),
      });
      assert.strictEqual(closeRes.status, 200);
      assert.strictEqual((await alice.nextEvent()).event, "session_closed");
      assert.strictEqual((await bob.nextEvent()).event, "session_closed");
      await alice.waitForClose();
      await bob.waitForClose();
      assert.strictEqual(hub.getSubscriberCount(shareA), 0);
      assert.strictEqual(hub.getSubscriberCount(shareB), 1);
    } finally {
      await alice.cancel();
      await bob.cancel();
      await carol.cancel();
      hub.closeAll();
    }
  });

  it("disconnects streams on participant removal, leave, session close, expiry, and client abort", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();
    const hub = new InMemoryShareEventHub({ heartbeatIntervalMs: 0 });
    const app = createSyncApp(storage, undefined, { shareEvents: hub });

    const { shareId, tokens } = await createSessionWithMembers(app, "RE-VRC-26-3001", "dev-alice", [
      "dev-bob",
      "dev-carol",
    ]);

    const alice = new SseReader(
      await app.request(`/api/share/events?shareId=${shareId}&deviceId=dev-alice&sessionToken=${encodeURIComponent(tokens["dev-alice"])}`)
    );
    const bob = new SseReader(
      await app.request(`/api/share/events?shareId=${shareId}&deviceId=dev-bob&sessionToken=${encodeURIComponent(tokens["dev-bob"])}`)
    );
    const carol = new SseReader(
      await app.request(`/api/share/events?shareId=${shareId}&deviceId=dev-carol&sessionToken=${encodeURIComponent(tokens["dev-carol"])}`)
    );

    try {
      await alice.nextEvent();
      await bob.nextEvent();
      await carol.nextEvent();
      assert.strictEqual(hub.getSubscriberCount(shareId), 3);

      // Admin removes Bob -> Bob receives participant_removed and stream closes
      const kickRes = await app.request("/api/share/remove-participant", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens["dev-alice"]}` },
        body: JSON.stringify({
          shareId,
          adminDeviceId: "dev-alice",
          targetDeviceId: "dev-bob",
        }),
      });
      assert.strictEqual(kickRes.status, 200);

      const bobRemoved = await bob.nextEvent();
      assert.strictEqual(bobRemoved.event, "participant_removed");
      assert.strictEqual(bobRemoved.data.targetDeviceId, "dev-bob");
      await bob.waitForClose();

      const aliceAfterKick = await alice.nextEvent();
      assert.strictEqual(aliceAfterKick.event, "session_updated");
      assert.strictEqual(aliceAfterKick.data.action, "removed");
      assert.strictEqual((await carol.nextEvent()).data.action, "removed");
      assert.strictEqual(hub.getSubscriberCount(shareId), 2);

      // Carol leaves -> Carol's stream closes, Alice receives session_updated (left)
      const carolLeave = await app.request("/api/share/leave", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens["dev-carol"]}` },
        body: JSON.stringify({ shareId, deviceId: "dev-carol" }),
      });
      assert.strictEqual(carolLeave.status, 200);
      await carol.waitForClose();

      const aliceAfterLeave = await alice.nextEvent();
      assert.strictEqual(aliceAfterLeave.event, "session_updated");
      assert.strictEqual(aliceAfterLeave.data.action, "left");
      assert.strictEqual(hub.getSubscriberCount(shareId), 1);

      // Admin leaves as last member -> session deleted, Alice receives session_closed & closes
      const adminLeave = await app.request("/api/share/leave", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens["dev-alice"]}` },
        body: JSON.stringify({ shareId, deviceId: "dev-alice" }),
      });
      assert.strictEqual(adminLeave.status, 200);
      assert.strictEqual((await adminLeave.json()).deleted, true);

      const aliceClosed = await alice.nextEvent();
      assert.strictEqual(aliceClosed.event, "session_closed");
      await alice.waitForClose();
      assert.strictEqual(hub.getSubscriberCount(shareId), 0);

      // Expiration purge closes active subscribers with session_expired
      const { shareId: expShare, tokens: expTokens } = await createSessionWithMembers(app, "RE-VRC-26-3002", "dev-exp");
      const expReader = new SseReader(
        await app.request(`/api/share/events?shareId=${expShare}&deviceId=dev-exp&sessionToken=${encodeURIComponent(expTokens["dev-exp"])}`)
      );
      await expReader.nextEvent();
      assert.strictEqual(hub.getSubscriberCount(expShare), 1);

      (storage as any).db
        .prepare("UPDATE share_sessions SET updatedAt = ? WHERE id = ?")
        .run(Date.now() - 40 * 24 * 60 * 60 * 1000, expShare);

      const purgeRes = await purgeExpiredSessions(storage, undefined, 30, Date.now(), hub);
      assert.strictEqual(purgeRes.purgedSessions, 1);
      const expEvent = await expReader.nextEvent();
      assert.strictEqual(expEvent.event, "session_expired");
      await expReader.waitForClose();
      assert.strictEqual(hub.getSubscriberCount(expShare), 0);

      // Client abort cleans up subscriber count cleanly
      const { shareId: abortShare, tokens: abortTokens } = await createSessionWithMembers(app, "RE-VRC-26-3003", "dev-abort");
      const controller = new AbortController();
      const abortRes = await app.request(
        `/api/share/events?shareId=${abortShare}&deviceId=dev-abort&sessionToken=${encodeURIComponent(abortTokens["dev-abort"])}`,
        { signal: controller.signal }
      );
      assert.strictEqual(abortRes.status, 200);
      const abortReader = new SseReader(abortRes);
      await abortReader.nextEvent();
      assert.strictEqual(hub.getSubscriberCount(abortShare), 1);
      controller.abort();
      await abortReader.waitForClose();
      assert.strictEqual(hub.getSubscriberCount(abortShare), 0);
    } finally {
      await alice.cancel();
      await bob.cancel();
      await carol.cancel();
      hub.closeAll();
    }
  });

  it("supports Cloudflare Durable Object WebSocket hub, Origin checks, ping/pong, and error isolation", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();
    const { namespace, hubs } = createFakeDoNamespace();
    const notifier = new DurableObjectShareEventNotifier(namespace);
    const app = createSyncApp(storage, undefined, { shareEvents: notifier });

    const { shareId, tokens } = await createSessionWithMembers(app, "RE-VRC-26-4001", "dev-alice", ["dev-bob"]);

    // Non-WebSocket upgrade returns 426 with fallbackToPolling hint
    const httpRes = await app.request(
      `/api/share/events?shareId=${shareId}&deviceId=dev-alice&sessionToken=${encodeURIComponent(tokens["dev-alice"])}`
    );
    assert.strictEqual(httpRes.status, 426);
    const httpJson = await httpRes.json();
    assert.strictEqual(httpJson.error, "WEBSOCKET_REQUIRED");
    assert.strictEqual(httpJson.fallbackToPolling, true);

    // Disallowed Origin on WebSocket upgrade returns 403
    const badOriginRes = await app.request(
      `/api/share/events?shareId=${shareId}&deviceId=dev-alice&sessionToken=${encodeURIComponent(tokens["dev-alice"])}`,
      {
        headers: {
          Upgrade: "websocket",
          Origin: "https://evil.example.com",
        },
      }
    );
    assert.strictEqual(badOriginRes.status, 403);

    // Authorized WebSocket upgrade succeeds and receives connected frame
    const wsAliceRes = await app.request(
      `/api/share/events?shareId=${shareId}&deviceId=dev-alice&sessionToken=${encodeURIComponent(tokens["dev-alice"])}`,
      {
        headers: {
          Upgrade: "websocket",
          Origin: "https://roboref.app",
        },
      }
    );
    assert.strictEqual(wsAliceRes.status, 101);

    const wsBobRes = await app.request(
      `/api/share/events?shareId=${shareId}&deviceId=dev-bob&sessionToken=${encodeURIComponent(tokens["dev-bob"])}`,
      {
        headers: {
          Upgrade: "websocket",
        },
      }
    );
    assert.strictEqual(wsBobRes.status, 101);

    const hubEntry = hubs.get(shareId);
    assert.ok(hubEntry);
    assert.strictEqual(hubEntry.servers.length, 2);
    const [aliceWs, bobWs] = hubEntry.servers;

    assert.strictEqual(JSON.parse(aliceWs.sent[0]).type, "connected");
    assert.strictEqual(JSON.parse(bobWs.sent[0]).type, "connected");

    // Ping/pong hibernation callback
    hubEntry.hub.webSocketMessage(aliceWs as unknown as WebSocket, "ping");
    assert.strictEqual(aliceWs.sent[1], "pong");

    // Note push broadcasts JSON frame to both sockets
    const pushRes = await app.request("/api/sync/push", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens["dev-alice"]}` },
      body: JSON.stringify({
        sku: "RE-VRC-26-4001",
        shareId,
        deviceId: "dev-alice",
        changes: [makeNote("note-do-1", "RE-VRC-26-4001", "dev-alice")],
      }),
    });
    assert.strictEqual(pushRes.status, 200);
    assert.strictEqual(JSON.parse(aliceWs.sent[2]).type, "notes_changed");
    assert.strictEqual(JSON.parse(bobWs.sent[1]).type, "notes_changed");

    // Remove Bob -> Bob gets participant_removed and close code 4003
    const kickRes = await app.request("/api/share/remove-participant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens["dev-alice"]}` },
      body: JSON.stringify({
        shareId,
        adminDeviceId: "dev-alice",
        targetDeviceId: "dev-bob",
      }),
    });
    assert.strictEqual(kickRes.status, 200);
    assert.strictEqual(JSON.parse(bobWs.sent[2]).type, "participant_removed");
    assert.strictEqual(bobWs.closedWith?.code, 4003);

    // Close session directly via hub -> Alice gets session_closed and code 4004
    await notifier.closeSession(shareId, "closed");
    assert.strictEqual(
      JSON.parse(aliceWs.sent[aliceWs.sent.length - 1]).type,
      "session_closed"
    );
    assert.strictEqual(aliceWs.closedWith?.code, 4004);

    // Expired session close code 4010
    await notifier.closeSession(shareId, "expired");
    assert.strictEqual(
      JSON.parse(aliceWs.sent[aliceWs.sent.length - 1]).type,
      "session_expired"
    );
    assert.strictEqual(aliceWs.closedWith?.code, 4010);

    // Notifier errors do NOT break normal REST sync endpoints
    const failingNotifier: ShareEventNotifier = {
      subscribe: () => new Response("ok"),
      notify: async () => {
        throw new Error("Simulated notifier outage");
      },
      disconnectParticipant: async () => {
        throw new Error("Simulated disconnect error");
      },
      closeSession: async () => {
        throw new Error("Simulated close error");
      },
    };
    const resilientApp = createSyncApp(storage, undefined, { shareEvents: failingNotifier });
    const resilientPush = await resilientApp.request("/api/sync/push", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens["dev-alice"]}` },
      body: JSON.stringify({
        sku: "RE-VRC-26-4001",
        shareId,
        deviceId: "dev-alice",
        changes: [makeNote("note-do-2", "RE-VRC-26-4001", "dev-alice")],
      }),
    });
    assert.strictEqual(resilientPush.status, 200);
    assert.strictEqual((await resilientPush.json()).success, true);
  });
});
