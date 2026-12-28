import { describe, it } from "node:test";
import assert from "node:assert";
import { createSyncApp } from "../src/core/app.js";
import { hashSessionToken } from "../src/core/share-auth.js";
import { LocalSqliteAdapter } from "../src/adapters/local-sqlite.js";
import type { StorageAdapter, IncidentNoteRecord, EventRecord } from "../src/core/types.js";

class MockStorageAdapter implements StorageAdapter {
  public notes: IncidentNoteRecord[] = [];
  public events: EventRecord[] = [];

  async init(): Promise<void> {}

  async getEvent(sku: string): Promise<EventRecord | null> {
    return this.events.find((e) => e.sku === sku) || null;
  }

  async saveEvent(event: EventRecord): Promise<void> {
    this.events.push(event);
  }

  async getNotesSince(sku: string, sinceVersion: number, shareId?: string): Promise<IncidentNoteRecord[]> {
    return this.notes.filter(
      (n) => n.sku === sku && (!shareId || n.shareId === shareId) && n.version > sinceVersion
    );
  }

  async applyNoteChanges(sku: string, changes: IncidentNoteRecord[], shareId?: string): Promise<{ latestVersion: number }> {
    let maxVer = this.notes
      .filter((n) => n.sku === sku && (!shareId || n.shareId === shareId))
      .reduce((max, n) => Math.max(max, n.version), 0);
    for (const change of changes) {
      maxVer += 1;
      const existingIdx = this.notes.findIndex((n) => n.id === change.id);
      if (existingIdx >= 0) {
        const existing = this.notes[existingIdx];
        const sameSession = !existing.shareId || !shareId || existing.shareId === shareId;
        if (sameSession && change.updatedAt > existing.updatedAt) {
          this.notes[existingIdx] = {
            ...change,
            sku,
            shareId: existing.shareId ?? shareId,
            version: maxVer,
          };
        }
      } else {
        this.notes.push({
          ...change,
          sku,
          shareId: shareId ?? change.shareId,
          version: maxVer,
        });
      }
    }
    return { latestVersion: maxVer };
  }

  public shareSessions: any[] = [];
  async createShareSession(session: any): Promise<any> {
    this.shareSessions.push(session);
    return session;
  }
  async getShareSession(id: string): Promise<any> {
    return this.shareSessions.find((s) => s.id === id) || null;
  }
  async getActiveSharesForSku(sku: string): Promise<any[]> {
    return this.shareSessions.filter((s) => s.sku === sku);
  }
  async addParticipant(shareId: string, participant: any): Promise<any> {
    const s = await this.getShareSession(shareId);
    if (!s) return null;
    s.participants.push(participant);
    return s;
  }
  async updateParticipantName(deviceId: string, newRefereeName: string, shareId?: string): Promise<any[]> {
    return [];
  }
  async removeParticipant(shareId: string, deviceId: string): Promise<any> {
    const s = await this.getShareSession(shareId);
    if (!s) return { session: null, deleted: false };
    if (s.adminDeviceId === deviceId && s.participants.length > 1) {
      throw new Error("ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS");
    }
    s.participants = s.participants.filter((p: any) => p.deviceId !== deviceId);
    if (s.participants.length === 0) {
      this.shareSessions = this.shareSessions.filter((sess) => sess.id !== shareId);
      this.notes = this.notes.filter((n) => n.sku !== s.sku);
      return { session: null, deleted: true };
    }
    return { session: s, deleted: false };
  }
  async deleteShareSession(shareId: string): Promise<void> {
    this.shareSessions = this.shareSessions.filter((s) => s.id !== shareId);
  }
  async touchShareSession(shareId: string, updatedAt: number = Date.now()): Promise<void> {
    const s = this.shareSessions.find((sess) => sess.id === shareId);
    if (s && s.updatedAt < updatedAt) {
      s.updatedAt = updatedAt;
    }
  }
  async purgeSkuNotes(sku: string): Promise<void> {
    this.notes = this.notes.filter((n) => n.sku !== sku);
  }
}


async function seedSession(
  storage: MockStorageAdapter,
  opts: { id: string; sku: string; adminDeviceId: string; memberDeviceIds?: string[]; updatedAt?: number }
): Promise<Record<string, string>> {
  const now = opts.updatedAt ?? Date.now();
  const tokens: Record<string, string> = {
    [opts.adminDeviceId]: `tok-${opts.id}-${opts.adminDeviceId}`,
  };
  for (const deviceId of opts.memberDeviceIds ?? []) {
    tokens[deviceId] = `tok-${opts.id}-${deviceId}`;
  }

  storage.shareSessions.push({
    id: opts.id,
    sku: opts.sku,
    adminDeviceId: opts.adminDeviceId,
    adminRefereeName: "Head Referee",
    createdAt: now,
    updatedAt: now,
    participants: [
      {
        deviceId: opts.adminDeviceId,
        refereeName: "Head Referee",
        role: "admin",
        joinedAt: now,
        tokenHash: await hashSessionToken(tokens[opts.adminDeviceId]),
      },
      ...(await Promise.all(
        (opts.memberDeviceIds ?? []).map(async (deviceId) => ({
          deviceId,
          refereeName: `Member ${deviceId}`,
          role: "member",
          joinedAt: now,
          tokenHash: await hashSessionToken(tokens[deviceId]),
        }))
      )),
    ],
  });

  return tokens;
}

describe("Sync Server Endpoints", () => {
  describe("GET /api/sync/pull", () => {
    it("should return 400 error if sku parameter is missing", async () => {
      const storage = new MockStorageAdapter();
      const app = createSyncApp(storage);

      const res = await app.request("/api/sync/pull");
      assert.strictEqual(res.status, 400);

      const json = await res.json();
      assert.deepStrictEqual(json, { error: "Missing required 'sku' query parameter" });
    });

    it("should reject pull when shareId or deviceId is missing, invalid, mismatched SKU, or non-member", async () => {
      const storage = new MockStorageAdapter();
      const tokens = await seedSession(storage, { id: "SHR001", sku: "RE-VRC-23-1234", adminDeviceId: "dev-1" });
      const app = createSyncApp(storage);
      const strictApp = createSyncApp(storage, undefined, { shareAuthMode: "strict" });

      // Missing shareId and deviceId
      const missingBoth = await app.request("/api/sync/pull?sku=RE-VRC-23-1234");
      assert.strictEqual(missingBoth.status, 400);

      // Missing deviceId and token
      const missingDevice = await app.request("/api/sync/pull?sku=RE-VRC-23-1234&shareId=SHR001");
      assert.strictEqual(missingDevice.status, 400);

      // Missing token with valid deviceId -> 401 in strict mode
      const missingToken = await strictApp.request("/api/sync/pull?sku=RE-VRC-23-1234&shareId=SHR001&deviceId=dev-1");
      assert.strictEqual(missingToken.status, 401);

      // Invalid token -> 401
      const invalidToken = await app.request("/api/sync/pull?sku=RE-VRC-23-1234&shareId=SHR001&deviceId=dev-1", {
        headers: { Authorization: "Bearer wrong-token" },
      });
      assert.strictEqual(invalidToken.status, 401);

      // Unknown shareId
      const unknownShare = await app.request("/api/sync/pull?sku=RE-VRC-23-1234&shareId=NOPE99&deviceId=dev-1", {
        headers: { Authorization: `Bearer ${tokens["dev-1"]}` },
      });
      assert.strictEqual(unknownShare.status, 404);

      // Wrong SKU for shareId
      const wrongSku = await app.request("/api/sync/pull?sku=OTHER-SKU&shareId=SHR001&deviceId=dev-1", {
        headers: { Authorization: `Bearer ${tokens["dev-1"]}` },
      });
      assert.strictEqual(wrongSku.status, 403);

      // Non-member deviceId with wrong/valid token
      const nonMember = await app.request("/api/sync/pull?sku=RE-VRC-23-1234&shareId=SHR001&deviceId=dev-intruder", {
        headers: { Authorization: `Bearer ${tokens["dev-1"]}` },
      });
      assert.strictEqual(nonMember.status, 403);
    });

    it("should return empty changes and since version when no notes exist", async () => {
      const storage = new MockStorageAdapter();
      const tokens = await seedSession(storage, { id: "SHR001", sku: "RE-VRC-23-1234", adminDeviceId: "dev-1" });
      const app = createSyncApp(storage);

      const res = await app.request("/api/sync/pull?sku=RE-VRC-23-1234&shareId=SHR001&deviceId=dev-1", {
        headers: { Authorization: `Bearer ${tokens["dev-1"]}` },
      });
      assert.strictEqual(res.status, 200);

      const json = await res.json();
      assert.deepStrictEqual(json, {
        sku: "RE-VRC-23-1234",
        latestVersion: 0,
        changes: [],
      });
    });

    it("should return notes filtered by since version and shareId and calculate latestVersion", async () => {
      const storage = new MockStorageAdapter();
      const tokens = await seedSession(storage, { id: "SHR001", sku: "RE-VRC-23-1234", adminDeviceId: "dev-1" });
      const sampleNote1: IncidentNoteRecord = {
        id: "note-1",
        sku: "RE-VRC-23-1234",
        shareId: "SHR001",
        teamNumber: "1234A",
        ruleCodes: ["G1"],
        severity: "minor",
        notes: "First note",
        refereeName: "Ref 1",
        deviceId: "dev-1",
        createdAt: 1000,
        updatedAt: 1000,
        isDeleted: false,
        version: 1,
      };
      const sampleNote2: IncidentNoteRecord = {
        id: "note-2",
        sku: "RE-VRC-23-1234",
        shareId: "SHR001",
        teamNumber: "1234B",
        ruleCodes: ["G2"],
        severity: "major",
        notes: "Second note",
        refereeName: "Ref 2",
        deviceId: "dev-2",
        createdAt: 2000,
        updatedAt: 2000,
        isDeleted: false,
        version: 2,
      };
      const otherShareNote: IncidentNoteRecord = {
        id: "note-other-share",
        sku: "RE-VRC-23-1234",
        shareId: "SHR999",
        teamNumber: "5555A",
        ruleCodes: ["G1"],
        severity: "minor",
        notes: "Separate session note",
        refereeName: "Other Host",
        deviceId: "dev-other",
        createdAt: 2500,
        updatedAt: 2500,
        isDeleted: false,
        version: 1,
      };
      const otherSkuNote: IncidentNoteRecord = {
        id: "note-3",
        sku: "OTHER-SKU",
        shareId: "OTHR01",
        teamNumber: "9999X",
        ruleCodes: ["G3"],
        severity: "general",
        notes: "Other note",
        refereeName: "Ref 3",
        deviceId: "dev-3",
        createdAt: 3000,
        updatedAt: 3000,
        isDeleted: false,
        version: 1,
      };

      storage.notes.push(sampleNote1, sampleNote2, otherShareNote, otherSkuNote);
      const app = createSyncApp(storage);

      // Pull since version 0
      const res1 = await app.request("/api/sync/pull?sku=RE-VRC-23-1234&since=0&shareId=SHR001&deviceId=dev-1", {
        headers: { Authorization: `Bearer ${tokens["dev-1"]}` },
      });
      assert.strictEqual(res1.status, 200);
      const json1 = await res1.json();
      assert.strictEqual(json1.sku, "RE-VRC-23-1234");
      assert.strictEqual(json1.latestVersion, 2);
      assert.strictEqual(json1.changes.length, 2);

      // Pull since version 1
      const res2 = await app.request("/api/sync/pull?sku=RE-VRC-23-1234&since=1&shareId=SHR001&deviceId=dev-1", {
        headers: { Authorization: `Bearer ${tokens["dev-1"]}` },
      });
      assert.strictEqual(res2.status, 200);
      const json2 = await res2.json();
      assert.strictEqual(json2.sku, "RE-VRC-23-1234");
      assert.strictEqual(json2.latestVersion, 2);
      assert.strictEqual(json2.changes.length, 1);
      assert.strictEqual(json2.changes[0].id, "note-2");

      // Pull since version 2 (up to date)
      const res3 = await app.request("/api/sync/pull?sku=RE-VRC-23-1234&since=2&shareId=SHR001&deviceId=dev-1", {
        headers: { Authorization: `Bearer ${tokens["dev-1"]}` },
      });
      assert.strictEqual(res3.status, 200);
      const json3 = await res3.json();
      assert.strictEqual(json3.sku, "RE-VRC-23-1234");
      assert.strictEqual(json3.latestVersion, 2);
      assert.strictEqual(json3.changes.length, 0);
    });
  });

  describe("POST /api/sync/push", () => {
    it("should return 400 error when payload is missing sku", async () => {
      const storage = new MockStorageAdapter();
      const app = createSyncApp(storage);

      const res = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "dev-1", shareId: "SHR001", changes: [] }),
      });

      assert.strictEqual(res.status, 400);
      const json = await res.json();
      assert.deepStrictEqual(json, { error: "Invalid payload format" });
    });

    it("should return 400 error when payload changes is not an array", async () => {
      const storage = new MockStorageAdapter();
      const app = createSyncApp(storage);

      const res = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sku: "RE-VRC-23-1234", deviceId: "dev-1", shareId: "SHR001", changes: "invalid" }),
      });

      assert.strictEqual(res.status, 400);
      const json = await res.json();
      assert.deepStrictEqual(json, { error: "Invalid payload format" });
    });

    it("should reject push when shareId/deviceId is missing or device is not a session member", async () => {
      const storage = new MockStorageAdapter();
      const tokens = await seedSession(storage, { id: "SHR001", sku: "RE-VRC-23-1234", adminDeviceId: "dev-1" });
      const app = createSyncApp(storage);
      const strictApp = createSyncApp(storage, undefined, { shareAuthMode: "strict" });

      // Missing shareId
      const missingShare = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens["dev-1"]}` },
        body: JSON.stringify({ sku: "RE-VRC-23-1234", deviceId: "dev-1", changes: [] }),
      });
      assert.strictEqual(missingShare.status, 400);

      // Missing token -> 401 in strict mode
      const missingToken = await strictApp.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sku: "RE-VRC-23-1234", shareId: "SHR001", deviceId: "dev-1", changes: [] }),
      });
      assert.strictEqual(missingToken.status, 401);

      // Invalid token
      const invalidToken = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer nope" },
        body: JSON.stringify({ sku: "RE-VRC-23-1234", shareId: "SHR001", deviceId: "dev-1", changes: [] }),
      });
      assert.strictEqual(invalidToken.status, 401);

      // Non-member deviceId
      const nonMember = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens["dev-1"]}` },
        body: JSON.stringify({ sku: "RE-VRC-23-1234", shareId: "SHR001", deviceId: "dev-intruder", changes: [] }),
      });
      assert.strictEqual(nonMember.status, 403);
    });

    it("should successfully push changes and return updated latestVersion and appliedCount", async () => {
      const storage = new MockStorageAdapter();
      const tokens = await seedSession(storage, { id: "SHR001", sku: "RE-VRC-23-1234", adminDeviceId: "dev-1" });
      const app = createSyncApp(storage);

      const change1: IncidentNoteRecord = {
        id: "note-100",
        sku: "RE-VRC-23-1234",
        teamNumber: "1234A",
        ruleCodes: ["G12"],
        severity: "minor",
        notes: "Push note 1",
        refereeName: "Ref A",
        deviceId: "dev-1",
        createdAt: 5000,
        updatedAt: 5000,
        isDeleted: false,
        version: 0,
      };

      const change2: IncidentNoteRecord = {
        id: "note-101",
        sku: "RE-VRC-23-1234",
        teamNumber: "1234B",
        ruleCodes: ["S1"],
        severity: "major",
        notes: "Push note 2",
        refereeName: "Ref B",
        deviceId: "dev-1",
        createdAt: 5010,
        updatedAt: 5010,
        isDeleted: false,
        version: 0,
      };

      const res = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens["dev-1"]}` },
        body: JSON.stringify({
          sku: "RE-VRC-23-1234",
          shareId: "SHR001",
          deviceId: "dev-1",
          changes: [change1, change2],
        }),
      });

      assert.strictEqual(res.status, 200);
      const json = await res.json();
      assert.deepStrictEqual(json, {
        success: true,
        sku: "RE-VRC-23-1234",
        latestVersion: 2,
        appliedCount: 2,
      });

      assert.strictEqual(storage.notes.length, 2);
      assert.strictEqual(storage.notes[0].id, "note-100");
      assert.strictEqual(storage.notes[0].shareId, "SHR001");
      assert.strictEqual(storage.notes[1].id, "note-101");
      assert.strictEqual(storage.notes[1].shareId, "SHR001");
    });

    it("should overwrite an existing note when pushed with a newer updatedAt and sync to connected users via pull", async () => {
      const storage = new MockStorageAdapter();
      const tokens = await seedSession(storage, { id: "SHR001", sku: "RE-VRC-23-1234", adminDeviceId: "dev-1", memberDeviceIds: ["dev-2"] });
      const app = createSyncApp(storage);

      const originalNote: IncidentNoteRecord = {
        id: "note-edit-1",
        sku: "RE-VRC-23-1234",
        teamNumber: "1114A",
        matchId: "Q1",
        ruleCodes: ["<SG1>"],
        severity: "minor",
        notes: "Original note",
        refereeName: "Ref A",
        deviceId: "dev-1",
        createdAt: 5000,
        updatedAt: 5000,
        isDeleted: false,
        version: 0,
      };

      await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens["dev-1"]}` },
        body: JSON.stringify({
          sku: "RE-VRC-23-1234",
          shareId: "SHR001",
          deviceId: "dev-1",
          changes: [originalNote],
        }),
      });

      // Connected user pulls version 1
      const pull1 = await (
        await app.request("/api/sync/pull?sku=RE-VRC-23-1234&since=0&shareId=SHR001&deviceId=dev-2", {
          headers: { Authorization: `Bearer ${tokens["dev-2"]}` },
        })
      ).json();
      assert.strictEqual(pull1.latestVersion, 1);
      assert.strictEqual(pull1.changes.length, 1);
      assert.strictEqual(pull1.changes[0].notes, "Original note");

      // Push edited note with same id and newer updatedAt
      const editedNote: IncidentNoteRecord = {
        ...originalNote,
        teamNumber: "2056A",
        matchId: "Q2",
        ruleCodes: ["<SG1>", "<GG2>"],
        severity: "major",
        notes: "Overwritten note text",
        updatedAt: 6000,
      };

      const pushEditRes = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens["dev-1"]}` },
        body: JSON.stringify({
          sku: "RE-VRC-23-1234",
          shareId: "SHR001",
          deviceId: "dev-1",
          changes: [editedNote],
        }),
      });
      assert.strictEqual(pushEditRes.status, 200);
      const pushEditJson = await pushEditRes.json();
      assert.strictEqual(pushEditJson.latestVersion, 2);

      // Connected user pulls since version 1 and receives the overwritten note
      const pull2 = await (
        await app.request("/api/sync/pull?sku=RE-VRC-23-1234&since=1&shareId=SHR001&deviceId=dev-2", {
          headers: { Authorization: `Bearer ${tokens["dev-2"]}` },
        })
      ).json();
      assert.strictEqual(pull2.latestVersion, 2);
      assert.strictEqual(pull2.changes.length, 1);
      assert.strictEqual(pull2.changes[0].id, "note-edit-1");
      assert.strictEqual(pull2.changes[0].teamNumber, "2056A");
      assert.strictEqual(pull2.changes[0].matchId, "Q2");
      assert.deepStrictEqual(pull2.changes[0].ruleCodes, ["<SG1>", "<GG2>"]);
      assert.strictEqual(pull2.changes[0].severity, "major");
      assert.strictEqual(pull2.changes[0].notes, "Overwritten note text");
      assert.strictEqual(storage.notes.length, 1);
    });

    it("isolates separate share sessions for the same SKU so force-creating a share cannot read or overwrite another session's notes", async () => {
      const storage = new MockStorageAdapter();
      const app = createSyncApp(storage);

      // Head Ref Alice creates session A
      const createA = await app.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku: "RE-VRC-23-1234",
          adminDeviceId: "dev-alice",
          adminRefereeName: "Alice",
        }),
      });
      const { session: sessionA, sessionToken: aliceToken } = await createA.json();

      // Alice pushes a private note into session A
      const pushA = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({
          sku: "RE-VRC-23-1234",
          shareId: sessionA.id,
          deviceId: "dev-alice",
          changes: [
            {
              id: "alice-note-1",
              sku: "RE-VRC-23-1234",
              teamNumber: "1114A",
              ruleCodes: ["<G1>"],
              severity: "major",
              notes: "Alice private ruling",
              refereeName: "Alice",
              deviceId: "dev-alice",
              createdAt: 1000,
              updatedAt: 1000,
              isDeleted: false,
              version: 0,
            },
          ],
        }),
      });
      assert.strictEqual(pushA.status, 200);

      // Intruder force-creates separate session B for the same SKU ("Create Separate Share Anyway")
      const createB = await app.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku: "RE-VRC-23-1234",
          adminDeviceId: "dev-intruder",
          adminRefereeName: "Intruder",
          force: true,
        }),
      });
      const { session: sessionB, sessionToken: intruderToken } = await createB.json();
      assert.notStrictEqual(sessionB.id, sessionA.id);

      // Intruder pulls from session B -> must NOT see Alice's notes
      const pullB = await app.request(
        `/api/sync/pull?sku=RE-VRC-23-1234&since=0&shareId=${sessionB.id}&deviceId=dev-intruder`,
        { headers: { Authorization: `Bearer ${intruderToken}` } }
      );
      assert.strictEqual(pullB.status, 200);
      const pullBJson = await pullB.json();
      assert.strictEqual(pullBJson.changes.length, 0);

      // Intruder cannot pull from session A either
      const pullIntruderA = await app.request(
        `/api/sync/pull?sku=RE-VRC-23-1234&since=0&shareId=${sessionA.id}&deviceId=dev-intruder`,
        { headers: { Authorization: `Bearer ${intruderToken}` } }
      );
      assert.strictEqual(pullIntruderA.status, 403);

      // Intruder tries to overwrite Alice's note ID from session B -> Alice's note remains unchanged
      await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${intruderToken}` },
        body: JSON.stringify({
          sku: "RE-VRC-23-1234",
          shareId: sessionB.id,
          deviceId: "dev-intruder",
          changes: [
            {
              id: "alice-note-1",
              sku: "RE-VRC-23-1234",
              teamNumber: "1114A",
              ruleCodes: ["<G1>"],
              severity: "minor",
              notes: "Tampered by intruder",
              refereeName: "Intruder",
              deviceId: "dev-intruder",
              createdAt: 1000,
              updatedAt: 9999,
              isDeleted: false,
              version: 0,
            },
          ],
        }),
      });

      const pullA = await app.request(
        `/api/sync/pull?sku=RE-VRC-23-1234&since=0&shareId=${sessionA.id}&deviceId=dev-alice`,
        { headers: { Authorization: `Bearer ${aliceToken}` } }
      );
      const pullAJson = await pullA.json();
      assert.strictEqual(pullAJson.changes.length, 1);
      assert.strictEqual(pullAJson.changes[0].notes, "Alice private ruling");
    });

    it("touches session updatedAt on note push but not on passive pull, and returns 410 for expired sessions", async () => {
      const storage = new MockStorageAdapter();
      const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
      const thirtyOneDaysAgo = Date.now() - 31 * 24 * 60 * 60 * 1000;
      const actTokens = await seedSession(storage, {
        id: "ACT001",
        sku: "RE-VRC-23-1234",
        adminDeviceId: "dev-1",
        updatedAt: tenDaysAgo,
      });
      const expTokens = await seedSession(storage, {
        id: "EXP001",
        sku: "RE-VRC-23-1234",
        adminDeviceId: "dev-1",
        updatedAt: thirtyOneDaysAgo,
      });
      const app = createSyncApp(storage);

      // Passive pull does not refresh updatedAt
      const pullActive = await app.request("/api/sync/pull?sku=RE-VRC-23-1234&since=0&shareId=ACT001&deviceId=dev-1", {
        headers: { Authorization: `Bearer ${actTokens["dev-1"]}` },
      });
      assert.strictEqual(pullActive.status, 200);
      assert.strictEqual(storage.shareSessions[0].updatedAt, tenDaysAgo);

      // Non-empty push refreshes updatedAt
      const pushActive = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${actTokens["dev-1"]}` },
        body: JSON.stringify({
          sku: "RE-VRC-23-1234",
          shareId: "ACT001",
          deviceId: "dev-1",
          changes: [
            {
              id: "note-touch-1",
              sku: "RE-VRC-23-1234",
              teamNumber: "1234A",
              ruleCodes: ["G1"],
              severity: "minor",
              notes: "Touches activity",
              refereeName: "Head Referee",
              deviceId: "dev-1",
              createdAt: Date.now(),
              updatedAt: Date.now(),
              isDeleted: false,
              version: 0,
            },
          ],
        }),
      });
      assert.strictEqual(pushActive.status, 200);
      assert.ok(storage.shareSessions[0].updatedAt > tenDaysAgo);

      // Pull against expired session returns 410 { expired: true, ended: true }
      const pullExpired = await app.request("/api/sync/pull?sku=RE-VRC-23-1234&since=0&shareId=EXP001&deviceId=dev-1", {
        headers: { Authorization: `Bearer ${expTokens["dev-1"]}` },
      });
      assert.strictEqual(pullExpired.status, 410);
      const pullExpiredJson = await pullExpired.json();
      assert.strictEqual(pullExpiredJson.expired, true);
      assert.strictEqual(pullExpiredJson.ended, true);

      // Re-seed expired session and verify push also returns 410
      const exp2Tokens = await seedSession(storage, {
        id: "EXP002",
        sku: "RE-VRC-23-1234",
        adminDeviceId: "dev-1",
        updatedAt: thirtyOneDaysAgo,
      });
      const pushExpired = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${exp2Tokens["dev-1"]}` },
        body: JSON.stringify({
          sku: "RE-VRC-23-1234",
          shareId: "EXP002",
          deviceId: "dev-1",
          changes: [],
        }),
      });
      assert.strictEqual(pushExpired.status, 410);
      const pushExpiredJson = await pushExpired.json();
      assert.strictEqual(pushExpiredJson.expired, true);
      assert.strictEqual(pushExpiredJson.ended, true);
    });

    it("syncs forJudges flag and note reports end-to-end across devices with SQLite storage", async () => {
      const storage = new LocalSqliteAdapter(":memory:");
      await storage.init();
      const app = createSyncApp(storage);
      const sku = "RE-V5RC-26-7777";

      // Admin Alice creates a share session and Bob & Carol join
      const createRes = await app.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku,
          adminDeviceId: "dev-alice",
          adminRefereeName: "Alice",
        }),
      });
      const { session, sessionToken: aliceToken } = await createRes.json();
      const shareId = session.id as string;
      const memberTokens: Record<string, string> = { "dev-alice": aliceToken };

      for (const member of [
        { deviceId: "dev-bob", refereeName: "Bob" },
        { deviceId: "dev-carol", refereeName: "Carol" },
      ]) {
        const joinRes = await app.request("/api/share/join", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ shareId, ...member }),
        });
        assert.strictEqual(joinRes.status, 200);
        const joinJson = await joinRes.json();
        memberTokens[member.deviceId] = joinJson.sessionToken;
      }

      // Alice pushes a note flagged forJudges: true
      const push1 = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${memberTokens["dev-alice"]}` },
        body: JSON.stringify({
          sku,
          shareId,
          deviceId: "dev-alice",
          changes: [
            {
              id: "e2e-note-1",
              sku,
              teamNumber: "1234A",
              matchId: "Q1",
              ruleCodes: ["<G1>"],
              severity: "general",
              notes: "Noteworthy conduct for judges",
              refereeName: "Alice",
              deviceId: "dev-alice",
              createdAt: 1000,
              updatedAt: 1000,
              forJudges: true,
              reports: [],
              isDeleted: false,
              version: 0,
            },
          ],
        }),
      });
      assert.strictEqual(push1.status, 200);

      // Bob pulls and receives forJudges: true and reports: []
      const bobPull1 = await (
        await app.request(`/api/sync/pull?sku=${sku}&since=0&shareId=${shareId}&deviceId=dev-bob`, {
          headers: { Authorization: `Bearer ${memberTokens["dev-bob"]}` },
        })
      ).json();
      assert.strictEqual(bobPull1.changes.length, 1);
      assert.strictEqual(bobPull1.changes[0].forJudges, true);
      assert.deepStrictEqual(bobPull1.changes[0].reports, []);

      // Bob reports the note
      const bobReportPush = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${memberTokens["dev-bob"]}` },
        body: JSON.stringify({
          sku,
          shareId,
          deviceId: "dev-bob",
          changes: [
            {
              ...bobPull1.changes[0],
              updatedAt: 2000,
              reports: [
                {
                  reportedBy: "Bob",
                  reportedByDeviceId: "dev-bob",
                  reportedAt: 2000,
                },
              ],
            },
          ],
        }),
      });
      assert.strictEqual(bobReportPush.status, 200);

      // Carol concurrently reports the note (with an older timestamp) before pulling Bob's report
      const carolReportPush = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${memberTokens["dev-carol"]}` },
        body: JSON.stringify({
          sku,
          shareId,
          deviceId: "dev-carol",
          changes: [
            {
              ...bobPull1.changes[0],
              updatedAt: 1900,
              reports: [
                {
                  reportedBy: "Carol",
                  reportedByDeviceId: "dev-carol",
                  reportedAt: 1900,
                },
              ],
            },
          ],
        }),
      });
      assert.strictEqual(carolReportPush.status, 200);

      // Admin Alice pulls since version 1 and receives BOTH Bob's and Carol's reports
      const alicePull = await (
        await app.request(`/api/sync/pull?sku=${sku}&since=1&shareId=${shareId}&deviceId=dev-alice`, {
          headers: { Authorization: `Bearer ${memberTokens["dev-alice"]}` },
        })
      ).json();
      assert.strictEqual(alicePull.changes.length, 1);
      assert.strictEqual(alicePull.changes[0].forJudges, true);
      assert.deepStrictEqual(alicePull.changes[0].reports, [
        { reportedBy: "Carol", reportedByDeviceId: "dev-carol", reportedAt: 1900 },
        { reportedBy: "Bob", reportedByDeviceId: "dev-bob", reportedAt: 2000 },
      ]);

      // Alice toggles forJudges to false; Bob pulls and sees forJudges: false while reports remain intact
      const aliceTogglePush = await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${memberTokens["dev-alice"]}` },
        body: JSON.stringify({
          sku,
          shareId,
          deviceId: "dev-alice",
          changes: [
            {
              ...alicePull.changes[0],
              updatedAt: 3000,
              forJudges: false,
            },
          ],
        }),
      });
      assert.strictEqual(aliceTogglePush.status, 200);

      const bobPull2 = await (
        await app.request(
          `/api/sync/pull?sku=${sku}&since=${alicePull.latestVersion}&shareId=${shareId}&deviceId=dev-bob`,
          { headers: { Authorization: `Bearer ${memberTokens["dev-bob"]}` } }
        )
      ).json();
      assert.strictEqual(bobPull2.changes.length, 1);
      assert.strictEqual(bobPull2.changes[0].forJudges, false);
      assert.strictEqual(bobPull2.changes[0].reports.length, 2);
    });

    it("syncs and merges editHistory end-to-end across devices with SQLite storage", async () => {
      const storage = new LocalSqliteAdapter(":memory:");
      await storage.init();
      const app = createSyncApp(storage);
      const sku = "RE-V5RC-26-8888";

      const createRes = await app.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku,
          adminDeviceId: "dev-alice",
          adminRefereeName: "Alice",
        }),
      });
      const { session, sessionToken: aliceToken } = await createRes.json();
      const shareId = session.id as string;

      const joinRes = await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareId, deviceId: "dev-bob", refereeName: "Bob" }),
      });
      assert.strictEqual(joinRes.status, 200);
      const { sessionToken: bobToken } = await joinRes.json();

      // Alice creates note
      await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({
          sku,
          shareId,
          deviceId: "dev-alice",
          changes: [
            {
              id: "e2e-hist-1",
              sku,
              teamNumber: "1114A",
              matchId: "Q1",
              ruleCodes: ["<G1>"],
              severity: "minor",
              notes: "Original",
              refereeName: "Alice",
              deviceId: "dev-alice",
              createdAt: 1000,
              updatedAt: 1000,
              editHistory: [],
              forJudges: false,
              isDeleted: false,
              version: 0,
            },
          ],
        }),
      });

      const bobPull1 = await (
        await app.request(`/api/sync/pull?sku=${sku}&since=0&shareId=${shareId}&deviceId=dev-bob`, {
          headers: { Authorization: `Bearer ${bobToken}` },
        })
      ).json();
      assert.deepStrictEqual(bobPull1.changes[0].editHistory, []);

      // Alice edits note text and forJudges at t=3000
      const aliceEdit = {
        editedBy: "Alice",
        editedByDeviceId: "dev-alice",
        editedAt: 3000,
        changes: {
          notes: { from: "Original", to: "Updated by Alice" },
          forJudges: { from: false, to: true },
        },
      };
      await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({
          sku,
          shareId,
          deviceId: "dev-alice",
          changes: [
            {
              ...bobPull1.changes[0],
              notes: "Updated by Alice",
              forJudges: true,
              updatedAt: 3000,
              editHistory: [aliceEdit],
            },
          ],
        }),
      });

      // Bob concurrently edits severity at t=2500 before pulling Alice's edit
      const bobEdit = {
        editedBy: "Bob",
        editedByDeviceId: "dev-bob",
        editedAt: 2500,
        changes: {
          severity: { from: "minor", to: "major" },
        },
      };
      await app.request("/api/sync/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
        body: JSON.stringify({
          sku,
          shareId,
          deviceId: "dev-bob",
          changes: [
            {
              ...bobPull1.changes[0],
              severity: "major",
              updatedAt: 2500,
              editHistory: [bobEdit],
            },
          ],
        }),
      });

      // Both devices pull since version 1 and see merged editHistory while preserving Alice's newer state
      const alicePull = await (
        await app.request(`/api/sync/pull?sku=${sku}&since=1&shareId=${shareId}&deviceId=dev-alice`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        })
      ).json();
      assert.strictEqual(alicePull.changes.length, 1);
      assert.strictEqual(alicePull.changes[0].notes, "Updated by Alice");
      assert.strictEqual(alicePull.changes[0].forJudges, true);
      assert.deepStrictEqual(alicePull.changes[0].editHistory, [bobEdit, aliceEdit]);
    });
  });
});
