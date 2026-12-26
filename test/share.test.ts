import { describe, it } from "node:test";
import assert from "node:assert";
import { createSyncApp, purgeExpiredSessions, resolveSessionRetentionDays } from "../src/core/app.js";
import { LocalSqliteAdapter } from "../src/adapters/local-sqlite.js";
import {
  DEFAULT_SESSION_RETENTION_DAYS,
  MAX_SHARE_CODE_ATTEMPTS,
  ShareIdCollisionError,
  type StorageAdapter,
  type ShareSessionRecord,
  type ShareSessionSettingsUpdate,
  type ShareParticipant,
  type IncidentNoteRecord,
  type EventRecord,
} from "../src/core/types.js";

class MockShareStorageAdapter implements StorageAdapter {
  public notes: IncidentNoteRecord[] = [];
  public events: EventRecord[] = [];
  public shareSessions: ShareSessionRecord[] = [];

  async init(): Promise<void> {}
  async getEvent(sku: string): Promise<EventRecord | null> {
    return this.events.find((e) => e.sku === sku) || null;
  }
  async saveEvent(event: EventRecord): Promise<void> {
    this.events.push(event);
  }
  async getNotesSince(sku: string, sinceVersion: number): Promise<IncidentNoteRecord[]> {
    return this.notes.filter((n) => n.sku === sku && n.version > sinceVersion);
  }
  async applyNoteChanges(sku: string, changes: IncidentNoteRecord[]): Promise<{ latestVersion: number }> {
    let maxVer = this.notes.reduce((max, n) => Math.max(max, n.version), 0);
    for (const change of changes) {
      maxVer += 1;
      this.notes.push({ ...change, sku, version: maxVer });
    }
    return { latestVersion: maxVer };
  }
  async createShareSession(session: ShareSessionRecord): Promise<ShareSessionRecord> {
    if (this.shareSessions.some((s) => s.id === session.id)) {
      throw new ShareIdCollisionError(session.id);
    }
    this.shareSessions.push(session);
    return session;
  }
  async getShareSession(id: string): Promise<ShareSessionRecord | null> {
    return this.shareSessions.find((s) => s.id === id) || null;
  }
  async getActiveSharesForSku(sku: string): Promise<ShareSessionRecord[]> {
    return this.shareSessions.filter((s) => s.sku === sku);
  }
  async addParticipant(shareId: string, participant: ShareParticipant): Promise<ShareSessionRecord | null> {
    const s = await this.getShareSession(shareId);
    if (!s) return null;
    const existingIdx = s.participants.findIndex((p) => p.deviceId === participant.deviceId);
    if (existingIdx >= 0) {
      const existing = s.participants[existingIdx];
      const oldName = existing.refereeName?.trim();
      const newName = participant.refereeName?.trim();
      const previousNames = Array.isArray(existing.previousNames) ? [...existing.previousNames] : [];
      if (oldName && newName && oldName !== newName && !previousNames.includes(oldName)) {
        previousNames.push(oldName);
      }
      s.participants[existingIdx] = {
        ...existing,
        refereeName: newName,
        previousNames,
        joinedAt: participant.joinedAt,
      };
      if (s.adminDeviceId === participant.deviceId) {
        s.adminRefereeName = newName;
      }
    } else {
      s.participants.push({
        ...participant,
        previousNames: participant.previousNames ?? [],
      });
      if (s.adminDeviceId === participant.deviceId) {
        s.adminRefereeName = participant.refereeName;
      }
    }
    s.updatedAt = Date.now();
    return s;
  }
  async updateParticipantName(
    deviceId: string,
    newRefereeName: string,
    shareId?: string
  ): Promise<ShareSessionRecord[]> {
    const trimmedNewName = newRefereeName.trim();
    if (!trimmedNewName) return [];

    let targetSessions = this.shareSessions;
    if (shareId) {
      targetSessions = this.shareSessions.filter((s) => s.id === shareId);
    } else {
      targetSessions = this.shareSessions.filter(
        (s) => s.participants.some((p) => p.deviceId === deviceId) || s.adminDeviceId === deviceId
      );
    }

    const updatedSessions: ShareSessionRecord[] = [];
    for (const s of targetSessions) {
      let changed = false;
      const existingIdx = s.participants.findIndex((p) => p.deviceId === deviceId);
      if (existingIdx >= 0) {
        const existing = s.participants[existingIdx];
        const oldName = existing.refereeName?.trim();
        if (oldName !== trimmedNewName) {
          const previousNames = Array.isArray(existing.previousNames) ? [...existing.previousNames] : [];
          if (oldName && !previousNames.includes(oldName)) {
            previousNames.push(oldName);
          }
          s.participants[existingIdx] = {
            ...existing,
            refereeName: trimmedNewName,
            previousNames,
          };
          changed = true;
        }
      }
      if (s.adminDeviceId === deviceId && s.adminRefereeName !== trimmedNewName) {
        s.adminRefereeName = trimmedNewName;
        changed = true;
      }
      if (changed) {
        s.updatedAt = Date.now();
      }
      updatedSessions.push(s);
    }
    return updatedSessions;
  }
  async removeParticipant(
    shareId: string,
    deviceId: string
  ): Promise<{ session: ShareSessionRecord | null; deleted: boolean }> {
    const s = await this.getShareSession(shareId);
    if (!s) return { session: null, deleted: false };
    if (s.adminDeviceId === deviceId && s.participants.length > 1) {
      throw new Error("ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS");
    }
    s.participants = s.participants.filter((p) => p.deviceId !== deviceId);
    if (s.participants.length === 0) {
      this.shareSessions = this.shareSessions.filter((sess) => sess.id !== shareId);
      this.notes = this.notes.filter((n) => n.sku !== s.sku);
      return { session: null, deleted: true };
    }
    return { session: s, deleted: false };
  }
  async updateShareSettings(
    shareId: string,
    settings: ShareSessionSettingsUpdate
  ): Promise<ShareSessionRecord | null> {
    const s = await this.getShareSession(shareId);
    if (!s) return null;
    if (settings.escalateToDqThreshold !== undefined) {
      s.escalateToDqThreshold = settings.escalateToDqThreshold;
    }
    s.updatedAt = Date.now();
    return s;
  }
  async deleteShareSession(shareId: string): Promise<void> {
    this.shareSessions = this.shareSessions.filter((s) => s.id !== shareId);
  }
  async purgeSkuNotes(sku: string): Promise<void> {
    this.notes = this.notes.filter((n) => n.sku !== sku);
  }
}

describe("Secure Share Server Endpoints", () => {
  it("GET /api/share/check returns empty list when no active share exists", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const res = await app.request("/api/share/check?sku=RE-VRC-24-1234");
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.sku, "RE-VRC-24-1234");
    assert.deepStrictEqual(json.activeShares, []);
  });

  it("POST /api/share/create creates a new share session and sets creator as admin", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const res = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });

    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.success, true);
    assert.strictEqual(json.session.sku, "RE-VRC-24-1234");
    assert.strictEqual(json.session.adminDeviceId, "dev-admin-1");
    assert.strictEqual(json.session.adminRefereeName, "Alice Head Ref");
    assert.strictEqual(json.session.participants.length, 1);
    assert.strictEqual(json.session.participants[0].role, "admin");
    assert.strictEqual(json.session.id.length, 6);
    assert.match(json.session.id, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);
  });

  it("POST /api/share/create generates cryptographically secure unique share codes matching exact format", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const generatedCodes = new Set<string>();
    const validCharRegex = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/;

    for (let i = 0; i < 50; i++) {
      const res = await app.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku: `RE-VRC-24-TEST-${i}`,
          adminDeviceId: `dev-admin-${i}`,
          adminRefereeName: `Admin ${i}`,
        }),
      });

      assert.strictEqual(res.status, 200);
      const json = await res.json();
      assert.strictEqual(json.session.id.length, 6);
      assert.match(json.session.id, validCharRegex);
      generatedCodes.add(json.session.id);
    }

    // Verify uniqueness across 50 generated share codes
    assert.strictEqual(generatedCodes.size, 50);
  });

  it("POST /api/share/create warns with 409 if a share already exists owned by someone else", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    // First person creates share
    await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });

    // Second person tries to create share for same SKU
    const res2 = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-referee-2",
        adminRefereeName: "Bob Referee",
      }),
    });

    assert.strictEqual(res2.status, 409);
    const json2 = await res2.json();
    assert.strictEqual(json2.error, "SHARE_ALREADY_EXISTS");
    assert.ok(json2.message.includes("Alice Head Ref"));
    assert.strictEqual(json2.existingShares.length, 1);
    assert.strictEqual(json2.existingShares[0].adminRefereeName, "Alice Head Ref");
    assert.strictEqual(json2.existingShares[0].id, undefined);
    assert.strictEqual("id" in json2.existingShares[0], false);
  });

  it("GET /api/share/check omits share id from activeShares summary", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });

    const checkRes = await app.request("/api/share/check?sku=RE-VRC-24-1234");
    assert.strictEqual(checkRes.status, 200);
    const checkJson = await checkRes.json();
    assert.strictEqual(checkJson.activeShares.length, 1);
    assert.strictEqual(checkJson.activeShares[0].sku, "RE-VRC-24-1234");
    assert.strictEqual(checkJson.activeShares[0].adminRefereeName, "Alice Head Ref");
    assert.strictEqual(checkJson.activeShares[0].participantCount, 1);
    assert.strictEqual(checkJson.activeShares[0].id, undefined);
    assert.strictEqual("id" in checkJson.activeShares[0], false);
  });

  it("POST /api/share/join rejects missing or empty shareId even when sku is provided", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });

    // Missing shareId with sku
    const resMissing = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        deviceId: "dev-intruder",
        refereeName: "Intruder",
      }),
    });
    assert.strictEqual(resMissing.status, 400);

    // Empty string shareId with sku (simulates older client after id is omitted)
    const resEmpty = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: "   ",
        sku: "RE-VRC-24-1234",
        deviceId: "dev-intruder",
        refereeName: "Intruder",
      }),
    });
    assert.strictEqual(resEmpty.status, 400);

    // Verify intruder was never added to the session
    assert.strictEqual(storage.shareSessions[0].participants.length, 1);
  });

  it("POST /api/share/update-name does not leak session or shareId to non-member querying by sku", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });

    const probeRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        deviceId: "dev-intruder",
        refereeName: "Intruder",
      }),
    });

    assert.strictEqual(probeRes.status, 200);
    const probeJson = await probeRes.json();
    assert.strictEqual(probeJson.session, null);
    assert.deepStrictEqual(probeJson.updatedSessions, []);
  });

  it("POST /api/share/join allows a peer referee to join active share", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });
    const { session } = await createRes.json();

    const joinRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-referee-2",
        refereeName: "Bob Field Ref",
      }),
    });

    assert.strictEqual(joinRes.status, 200);
    const joinJson = await joinRes.json();
    assert.strictEqual(joinJson.success, true);
    assert.strictEqual(joinJson.session.participants.length, 2);
    assert.strictEqual(joinJson.session.participants[1].role, "member");
    assert.strictEqual(joinJson.session.participants[1].refereeName, "Bob Field Ref");
  });

  it("POST /api/share/remove-participant allows admin to remove a member", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });
    const { session } = await createRes.json();

    await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-referee-2",
        refereeName: "Bob Field Ref",
      }),
    });

    // Non-admin cannot remove
    const failKick = await app.request("/api/share/remove-participant", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-referee-2",
        targetDeviceId: "dev-admin-1",
      }),
    });
    assert.strictEqual(failKick.status, 403);

    // Admin removes Bob
    const kickRes = await app.request("/api/share/remove-participant", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-admin-1",
        targetDeviceId: "dev-referee-2",
      }),
    });
    assert.strictEqual(kickRes.status, 200);
    const kickJson = await kickRes.json();
    assert.strictEqual(kickJson.session.participants.length, 1);
    assert.strictEqual(kickJson.session.participants[0].deviceId, "dev-admin-1");
  });

  it("POST /api/share/leave blocks admin from leaving while other participants are still present", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });
    const { session } = await createRes.json();

    await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-referee-2",
        refereeName: "Bob Field Ref",
      }),
    });

    // Admin attempts to leave while Bob is connected
    const leaveRes = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-admin-1",
      }),
    });

    assert.strictEqual(leaveRes.status, 400);
    const leaveJson = await leaveRes.json();
    assert.strictEqual(leaveJson.error, "ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS");
  });

  it("POST /api/share/leave automatically purges cloud notes and deletes session when last person leaves", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    // Seed some notes
    storage.notes.push({
      id: "note-1",
      sku: "RE-VRC-24-1234",
      teamNumber: "1234A",
      ruleCodes: ["G12"],
      severity: "minor",
      notes: "Cloud note",
      refereeName: "Alice",
      deviceId: "dev-admin-1",
      createdAt: 1000,
      updatedAt: 1000,
      isDeleted: false,
      version: 1,
    });

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });
    const { session } = await createRes.json();

    // Admin is alone, leaves
    const leaveRes = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-admin-1",
      }),
    });

    assert.strictEqual(leaveRes.status, 200);
    const leaveJson = await leaveRes.json();
    assert.strictEqual(leaveJson.deleted, true);
    assert.strictEqual(leaveJson.remainingCount, 0);

    // Verify session and notes were purged from storage
    assert.strictEqual(storage.shareSessions.length, 0);
    assert.strictEqual(storage.notes.length, 0);
  });

  it("POST /api/share/update-name updates referee name and records previous names", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    // Create session by admin
    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Initial",
      }),
    });
    const { session } = await createRes.json();

    // Member joins
    await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-member-2",
        refereeName: "Bob Field Ref",
      }),
    });

    // Member updates name to Bob Senior
    const updateRes1 = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-member-2",
        refereeName: "Bob Senior",
      }),
    });
    assert.strictEqual(updateRes1.status, 200);
    const updateJson1 = await updateRes1.json();
    const memberP1 = updateJson1.session.participants.find((p: any) => p.deviceId === "dev-member-2");
    assert.strictEqual(memberP1.refereeName, "Bob Senior");
    assert.deepStrictEqual(memberP1.previousNames, ["Bob Field Ref"]);

    // Member updates name again to Bob Chief
    const updateRes2 = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: "dev-member-2",
        refereeName: "Bob Chief",
      }),
    });
    assert.strictEqual(updateRes2.status, 200);
    const updateJson2 = await updateRes2.json();
    const memberP2 = updateJson2.session.participants.find((p: any) => p.deviceId === "dev-member-2");
    assert.strictEqual(memberP2.refereeName, "Bob Chief");
    assert.deepStrictEqual(memberP2.previousNames, ["Bob Field Ref", "Bob Senior"]);
  });

  it("POST /api/share/update-name updates admin referee name and session.adminRefereeName", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Initial",
      }),
    });
    const { session } = await createRes.json();

    const updateRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-admin-1",
        refereeName: "Alice Head Referee",
      }),
    });
    assert.strictEqual(updateRes.status, 200);
    const updateJson = await updateRes.json();
    assert.strictEqual(updateJson.session.adminRefereeName, "Alice Head Referee");
    const adminP = updateJson.session.participants.find((p: any) => p.deviceId === "dev-admin-1");
    assert.strictEqual(adminP.refereeName, "Alice Head Referee");
    assert.deepStrictEqual(adminP.previousNames, ["Alice Initial"]);
  });

  it("POST /api/share/update-name authorizes adminDeviceId for admin renames and rejects unauthorized/invalid requests", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });
    const { session } = await createRes.json();

    await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-member-2",
        refereeName: "Bob Field Ref",
      }),
    });

    // Blank adminDeviceId -> 400
    const blankAdminRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-member-2",
        refereeName: "Bob Renamed",
        adminDeviceId: "   ",
      }),
    });
    assert.strictEqual(blankAdminRes.status, 400);

    // Missing shareId and sku with adminDeviceId -> 400
    const missingShareRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: "dev-member-2",
        refereeName: "Bob Renamed",
        adminDeviceId: "dev-admin-1",
      }),
    });
    assert.strictEqual(missingShareRes.status, 400);

    // Non-admin member passing own adminDeviceId -> 403 and name unchanged
    const nonAdminRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-admin-1",
        refereeName: "Hijacked Name",
        adminDeviceId: "dev-member-2",
      }),
    });
    assert.strictEqual(nonAdminRes.status, 403);
    assert.strictEqual(storage.shareSessions[0].adminRefereeName, "Alice Head Ref");

    // Outsider passing adminDeviceId with sku only -> 403
    const outsiderSkuRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        deviceId: "dev-member-2",
        refereeName: "Hijacked Bob",
        adminDeviceId: "dev-outsider",
      }),
    });
    assert.strictEqual(outsiderSkuRes.status, 403);

    // Mismatched SKU with shareId -> 403
    const wrongSkuRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        sku: "OTHER-SKU",
        deviceId: "dev-member-2",
        refereeName: "Bob Renamed",
        adminDeviceId: "dev-admin-1",
      }),
    });
    assert.strictEqual(wrongSkuRes.status, 403);

    // Unknown shareId -> 404
    const unknownShareRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: "NOPE99",
        deviceId: "dev-member-2",
        refereeName: "Bob Renamed",
        adminDeviceId: "dev-admin-1",
      }),
    });
    assert.strictEqual(unknownShareRes.status, 404);

    // Target participant not in share session -> 404
    const unknownTargetRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-ghost",
        refereeName: "Ghost",
        adminDeviceId: "dev-admin-1",
      }),
    });
    assert.strictEqual(unknownTargetRes.status, 404);

    // Authorized admin renames member -> 200 and records previousNames
    const authorizedRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-member-2",
        refereeName: "Bob Scorekeeper",
        adminDeviceId: "dev-admin-1",
      }),
    });
    assert.strictEqual(authorizedRes.status, 200);
    const authorizedJson = await authorizedRes.json();
    const renamedMember = authorizedJson.session.participants.find(
      (p: any) => p.deviceId === "dev-member-2"
    );
    assert.strictEqual(renamedMember.refereeName, "Bob Scorekeeper");
    assert.deepStrictEqual(renamedMember.previousNames, ["Bob Field Ref"]);

    // Expired session -> 410
    storage.shareSessions[0].updatedAt = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const expiredRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-member-2",
        refereeName: "Too Late",
        adminDeviceId: "dev-admin-1",
      }),
    });
    assert.strictEqual(expiredRes.status, 410);
    const expiredJson = await expiredRes.json();
    assert.strictEqual(expiredJson.expired, true);
    assert.strictEqual(expiredJson.ended, true);
  });

  it("POST /api/share/leave returns 400 when missing required fields", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    // Missing shareId
    const res1 = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: "dev-admin-1",
      }),
    });
    assert.strictEqual(res1.status, 400);
    const json1 = await res1.json();
    assert.strictEqual(json1.error, "Missing required fields: shareId, deviceId");

    // Missing deviceId
    const res2 = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: "ABCDEF",
      }),
    });
    assert.strictEqual(res2.status, 400);
    const json2 = await res2.json();
    assert.strictEqual(json2.error, "Missing required fields: shareId, deviceId");
  });

  it("POST /api/share/leave returns 500 when storage throws generic error with message", async () => {
    const storage = new MockShareStorageAdapter();
    storage.removeParticipant = async () => {
      throw new Error("Database error");
    };
    const app = createSyncApp(storage);

    const res = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: "ABCDEF",
        deviceId: "dev-admin-1",
      }),
    });

    assert.strictEqual(res.status, 500);
    const json = await res.json();
    assert.strictEqual(json.error, "Database error");
  });

  it("POST /api/share/leave returns 500 with default message when storage throws error without message", async () => {
    const storage = new MockShareStorageAdapter();
    storage.removeParticipant = async () => {
      throw {};
    };
    const app = createSyncApp(storage);

    const res = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: "ABCDEF",
        deviceId: "dev-admin-1",
      }),
    });

    assert.strictEqual(res.status, 500);
    const json = await res.json();
    assert.strictEqual(json.error, "Failed to leave share session");
  });

  it("POST /api/share/remove-participant handles storage error and returns 500 with message or default fallback", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });
    const { session } = await createRes.json();

    await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-referee-2",
        refereeName: "Bob Field Ref",
      }),
    });

    // Case 1: storage.removeParticipant throws Error with a specific message
    storage.removeParticipant = async () => {
      throw new Error("Database error removing participant");
    };

    const errRes1 = await app.request("/api/share/remove-participant", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-admin-1",
        targetDeviceId: "dev-referee-2",
      }),
    });

    assert.strictEqual(errRes1.status, 500);
    const errJson1 = await errRes1.json();
    assert.strictEqual(errJson1.error, "Database error removing participant");

    // Case 2: storage.removeParticipant throws an exception without a message property
    storage.removeParticipant = async () => {
      throw "unexpected non-error object";
    };

    const errRes2 = await app.request("/api/share/remove-participant", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-admin-1",
        targetDeviceId: "dev-referee-2",
      }),
    });

    assert.strictEqual(errRes2.status, 500);
    const errJson2 = await errRes2.json();
    assert.strictEqual(errJson2.error, "Failed to remove participant");
  });

  it("resolveSessionRetentionDays defaults to 30 and parses valid positive integers", () => {
    assert.strictEqual(DEFAULT_SESSION_RETENTION_DAYS, 30);
    assert.strictEqual(resolveSessionRetentionDays(undefined), 30);
    assert.strictEqual(resolveSessionRetentionDays(""), 30);
    assert.strictEqual(resolveSessionRetentionDays("0"), 30);
    assert.strictEqual(resolveSessionRetentionDays("-5"), 30);
    assert.strictEqual(resolveSessionRetentionDays("abc"), 30);
    assert.strictEqual(resolveSessionRetentionDays("14"), 14);
  });

  it("returns expiresAt on share session responses and expires inactive sessions cleanly", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();
    const app = createSyncApp(storage, storage);

    const sku = "RE-VRC-26-7777";
    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku,
        adminDeviceId: "dev-alice",
        adminRefereeName: "Alice",
      }),
    });
    assert.strictEqual(createRes.status, 200);
    const { session } = await createRes.json();
    assert.strictEqual(
      session.expiresAt,
      session.updatedAt + DEFAULT_SESSION_RETENTION_DAYS * 24 * 60 * 60 * 1000
    );

    // Seed an expired session on the same SKU
    const expiredId = "OLDEXP";
    const thirtyOneDaysAgo = Date.now() - 31 * 24 * 60 * 60 * 1000;
    await storage.createShareSession({
      id: expiredId,
      sku: "RE-VRC-26-8888",
      adminDeviceId: "dev-old",
      adminRefereeName: "Old Host",
      createdAt: thirtyOneDaysAgo,
      updatedAt: thirtyOneDaysAgo,
      participants: [{ deviceId: "dev-old", refereeName: "Old Host", role: "admin", joinedAt: thirtyOneDaysAgo }],
    });
    await storage.applyNoteChanges(
      "RE-VRC-26-8888",
      [
        {
          id: "old-note-1",
          sku: "RE-VRC-26-8888",
          teamNumber: "100A",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Old note",
          refereeName: "Old Host",
          deviceId: "dev-old",
          createdAt: thirtyOneDaysAgo,
          updatedAt: thirtyOneDaysAgo,
          isDeleted: false,
          version: 0,
        },
      ],
      expiredId
    );
    await storage.put(`photos/${expiredId}/p1.jpg`, new Uint8Array([0xff, 0xd8, 0xff]), "image/jpeg");
    await storage.savePhotoMeta({
      id: "p1",
      noteId: "old-note-1",
      sku: "RE-VRC-26-8888",
      shareId: expiredId,
      deviceId: "dev-old",
      mimeType: "image/jpeg",
      sizeBytes: 3,
      createdAt: thirtyOneDaysAgo,
      objectKey: `photos/${expiredId}/p1.jpg`,
    });

    // Status on expired session returns 410 and lazily purges it + notes + photo blobs
    const statusRes = await app.request(`/api/share/status?shareId=${expiredId}&deviceId=dev-old`);
    assert.strictEqual(statusRes.status, 410);
    const statusJson = await statusRes.json();
    assert.strictEqual(statusJson.expired, true);
    assert.strictEqual(statusJson.ended, true);
    assert.strictEqual(await storage.getShareSession(expiredId), null);
    assert.strictEqual((await storage.getNotesSince("RE-VRC-26-8888", 0, expiredId)).length, 0);
    assert.strictEqual(await storage.get(`photos/${expiredId}/p1.jpg`), null);

    // Seed another expired session and verify /api/share/check excludes it & /api/share/create does not 409
    const expiredId2 = "OLDEX2";
    await storage.createShareSession({
      id: expiredId2,
      sku: "RE-VRC-26-9999",
      adminDeviceId: "dev-old-2",
      adminRefereeName: "Old Host 2",
      createdAt: thirtyOneDaysAgo,
      updatedAt: thirtyOneDaysAgo,
      participants: [{ deviceId: "dev-old-2", refereeName: "Old Host 2", role: "admin", joinedAt: thirtyOneDaysAgo }],
    });
    const checkRes = await app.request("/api/share/check?sku=RE-VRC-26-9999");
    assert.strictEqual(checkRes.status, 200);
    assert.deepStrictEqual((await checkRes.json()).activeShares, []);

    const createFreshRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-9999",
        adminDeviceId: "dev-new",
        adminRefereeName: "New Host",
      }),
    });
    assert.strictEqual(createFreshRes.status, 200);

    // Seed expired session and verify join returns 410 and leave returns clean deleted success
    const expiredId3 = "OLDEX3";
    await storage.createShareSession({
      id: expiredId3,
      sku: "RE-VRC-26-5555",
      adminDeviceId: "dev-old-3",
      adminRefereeName: "Old Host 3",
      createdAt: thirtyOneDaysAgo,
      updatedAt: thirtyOneDaysAgo,
      participants: [{ deviceId: "dev-old-3", refereeName: "Old Host 3", role: "admin", joinedAt: thirtyOneDaysAgo }],
    });
    const joinExpiredRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: expiredId3,
        deviceId: "dev-peer",
        refereeName: "Peer",
      }),
    });
    assert.strictEqual(joinExpiredRes.status, 410);
    const joinExpiredJson = await joinExpiredRes.json();
    assert.strictEqual(joinExpiredJson.expired, true);
    assert.strictEqual(joinExpiredJson.ended, true);

    const expiredId4 = "OLDEX4";
    await storage.createShareSession({
      id: expiredId4,
      sku: "RE-VRC-26-4444",
      adminDeviceId: "dev-old-4",
      adminRefereeName: "Old Host 4",
      createdAt: thirtyOneDaysAgo,
      updatedAt: thirtyOneDaysAgo,
      participants: [{ deviceId: "dev-old-4", refereeName: "Old Host 4", role: "admin", joinedAt: thirtyOneDaysAgo }],
    });
    const leaveExpiredRes = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shareId: expiredId4, deviceId: "dev-old-4" }),
    });
    assert.strictEqual(leaveExpiredRes.status, 200);
    const leaveExpiredJson = await leaveExpiredRes.json();
    assert.strictEqual(leaveExpiredJson.success, true);
    assert.strictEqual(leaveExpiredJson.deleted, true);

    // Verify scheduled purgeExpiredSessions helper purges expired sessions and preserves active ones
    const expiredId5 = "OLDEX5";
    await storage.createShareSession({
      id: expiredId5,
      sku: "RE-VRC-26-3333",
      adminDeviceId: "dev-old-5",
      adminRefereeName: "Old Host 5",
      createdAt: thirtyOneDaysAgo,
      updatedAt: thirtyOneDaysAgo,
      participants: [{ deviceId: "dev-old-5", refereeName: "Old Host 5", role: "admin", joinedAt: thirtyOneDaysAgo }],
    });
    await storage.put(`photos/${expiredId5}/p5.jpg`, new Uint8Array([0xff, 0xd8, 0xff]), "image/jpeg");
    await storage.savePhotoMeta({
      id: "p5",
      noteId: "n5",
      sku: "RE-VRC-26-3333",
      shareId: expiredId5,
      deviceId: "dev-old-5",
      mimeType: "image/jpeg",
      sizeBytes: 3,
      createdAt: thirtyOneDaysAgo,
      objectKey: `photos/${expiredId5}/p5.jpg`,
    });

    const purgeResult = await purgeExpiredSessions(storage, storage, 30);
    assert.strictEqual(purgeResult.purgedSessions, 1);
    assert.deepStrictEqual(purgeResult.purgedSessionIds, [expiredId5]);
    assert.strictEqual(purgeResult.purgedPhotos, 1);
    assert.ok(await storage.getShareSession(session.id));
    assert.strictEqual(await storage.getShareSession(expiredId5), null);
    assert.strictEqual(await storage.get(`photos/${expiredId5}/p5.jpg`), null);
  });

  it("supports escalateToDqThreshold on create, join, status, and admin-only update-settings", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    // Invalid threshold values rejected on create
    for (const invalid of [1, -1, 11, 3.5, "3"]) {
      const badRes = await app.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku: "RE-VRC-26-BAD",
          adminDeviceId: "dev-admin",
          adminRefereeName: "Alice",
          escalateToDqThreshold: invalid,
        }),
      });
      assert.strictEqual(badRes.status, 400);
    }

    // Create with initial threshold 0 (Off) — verify 0 is preserved
    const createOffRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-OFF",
        adminDeviceId: "dev-admin-off",
        adminRefereeName: "Alice Off",
        escalateToDqThreshold: 0,
      }),
    });
    assert.strictEqual(createOffRes.status, 200);
    const createOffJson = await createOffRes.json();
    assert.strictEqual(createOffJson.session.escalateToDqThreshold, 0);

    // Create with threshold 4
    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-DQ1",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
        escalateToDqThreshold: 4,
      }),
    });
    assert.strictEqual(createRes.status, 200);
    const { session } = await createRes.json();
    assert.strictEqual(session.escalateToDqThreshold, 4);

    // Member joins and receives threshold
    const joinRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-member-2",
        refereeName: "Bob Ref",
      }),
    });
    assert.strictEqual(joinRes.status, 200);
    const joinJson = await joinRes.json();
    assert.strictEqual(joinJson.session.escalateToDqThreshold, 4);

    // Validation errors on update-settings
    const missingFieldsRes = await app.request("/api/share/update-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shareId: session.id, escalateToDqThreshold: 5 }),
    });
    assert.strictEqual(missingFieldsRes.status, 400);

    const invalidUpdateRes = await app.request("/api/share/update-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-admin-1",
        escalateToDqThreshold: 1,
      }),
    });
    assert.strictEqual(invalidUpdateRes.status, 400);

    // Unknown shareId -> 404
    const notFoundRes = await app.request("/api/share/update-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: "NOPE99",
        adminDeviceId: "dev-admin-1",
        escalateToDqThreshold: 5,
      }),
    });
    assert.strictEqual(notFoundRes.status, 404);

    // Non-admin member rejected -> 403 and value unchanged
    const memberRes = await app.request("/api/share/update-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-member-2",
        escalateToDqThreshold: 2,
      }),
    });
    assert.strictEqual(memberRes.status, 403);
    assert.strictEqual((await storage.getShareSession(session.id))?.escalateToDqThreshold, 4);

    // Outsider rejected -> 403
    const outsiderRes = await app.request("/api/share/update-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-outsider",
        escalateToDqThreshold: 2,
      }),
    });
    assert.strictEqual(outsiderRes.status, 403);

    // Authorized admin updates to 5
    const prevUpdatedAt = session.updatedAt;
    const adminUpdateRes = await app.request("/api/share/update-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id.toLowerCase(),
        adminDeviceId: "dev-admin-1",
        escalateToDqThreshold: 5,
      }),
    });
    assert.strictEqual(adminUpdateRes.status, 200);
    const adminUpdateJson = await adminUpdateRes.json();
    assert.strictEqual(adminUpdateJson.success, true);
    assert.strictEqual(adminUpdateJson.session.escalateToDqThreshold, 5);
    assert.ok(adminUpdateJson.session.updatedAt >= prevUpdatedAt);

    // Status reflects updated value
    const statusRes = await app.request(`/api/share/status?shareId=${session.id}&deviceId=dev-member-2`);
    assert.strictEqual(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.strictEqual(statusJson.session.escalateToDqThreshold, 5);

    // Authorized admin turns it Off (0)
    const offUpdateRes = await app.request("/api/share/update-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-admin-1",
        escalateToDqThreshold: 0,
      }),
    });
    assert.strictEqual(offUpdateRes.status, 200);
    assert.strictEqual((await offUpdateRes.json()).session.escalateToDqThreshold, 0);

    // Expired session -> 410
    const stored = await storage.getShareSession(session.id);
    assert.ok(stored);
    stored.updatedAt = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const expiredRes = await app.request("/api/share/update-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-admin-1",
        escalateToDqThreshold: 3,
      }),
    });
    assert.strictEqual(expiredRes.status, 410);
    const expiredJson = await expiredRes.json();
    assert.strictEqual(expiredJson.expired, true);
    assert.strictEqual(expiredJson.ended, true);
  });

  it("POST /api/share/create retries with a fresh code on collision without overwriting active session", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();

    const existingSession: ShareSessionRecord = {
      id: "COLLID",
      sku: "RE-VRC-26-1001",
      adminDeviceId: "dev-alice",
      adminRefereeName: "Alice",
      createdAt: 1000,
      updatedAt: 1500,
      participants: [{ deviceId: "dev-alice", refereeName: "Alice", role: "admin", joinedAt: 1000 }],
    };
    await storage.createShareSession(existingSession);
    await storage.applyNoteChanges(
      "RE-VRC-26-1001",
      [
        {
          id: "active-note-1",
          sku: "RE-VRC-26-1001",
          teamNumber: "1234A",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Keep safe",
          refereeName: "Alice",
          deviceId: "dev-alice",
          createdAt: 1000,
          updatedAt: 1000,
          isDeleted: false,
          version: 0,
        },
      ],
      "COLLID"
    );

    const codes = ["COLLID", "FRESH2"];
    let idx = 0;
    const app = createSyncApp(storage, storage, {
      generateShareCode: () => codes[idx++],
    });

    const res = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-2002",
        adminDeviceId: "dev-bob",
        adminRefereeName: "Bob",
      }),
    });

    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.success, true);
    assert.strictEqual(json.session.id, "FRESH2");
    assert.strictEqual(idx, 2);

    const preserved = await storage.getShareSession("COLLID");
    assert.deepStrictEqual(preserved, existingSession);
    const notes = await storage.getNotesSince("RE-VRC-26-1001", 0, "COLLID");
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(notes[0].notes, "Keep safe");
  });

  it("POST /api/share/create regenerates a fresh code when colliding with an expired session", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();

    const thirtyOneDaysAgo = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const expiredSession: ShareSessionRecord = {
      id: "EXPCLD",
      sku: "RE-VRC-26-OLD1",
      adminDeviceId: "dev-old",
      adminRefereeName: "Old Host",
      createdAt: thirtyOneDaysAgo,
      updatedAt: thirtyOneDaysAgo,
      participants: [{ deviceId: "dev-old", refereeName: "Old Host", role: "admin", joinedAt: thirtyOneDaysAgo }],
    };
    await storage.createShareSession(expiredSession);

    const codes = ["EXPCLD", "FRESH3"];
    let idx = 0;
    const app = createSyncApp(storage, storage, {
      generateShareCode: () => codes[idx++],
    });

    const res = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-NEW1",
        adminDeviceId: "dev-new",
        adminRefereeName: "New Host",
      }),
    });

    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.success, true);
    assert.strictEqual(json.session.id, "FRESH3");
    assert.strictEqual(idx, 2);

    // Expired session was not overwritten or reused
    const oldRow = await storage.getShareSession("EXPCLD");
    assert.deepStrictEqual(oldRow, expiredSession);
  });

  it("POST /api/share/create returns 503 after exhausting retry attempts on repeated collisions", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();

    const existingSession: ShareSessionRecord = {
      id: "TAKEN1",
      sku: "RE-VRC-26-TAKEN",
      adminDeviceId: "dev-alice",
      adminRefereeName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [{ deviceId: "dev-alice", refereeName: "Alice", role: "admin", joinedAt: 1000 }],
    };
    await storage.createShareSession(existingSession);

    let attempts = 0;
    const app = createSyncApp(storage, storage, {
      generateShareCode: () => {
        attempts += 1;
        return "TAKEN1";
      },
    });

    const res = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-OTHER",
        adminDeviceId: "dev-bob",
        adminRefereeName: "Bob",
      }),
    });

    assert.strictEqual(res.status, 503);
    const json = await res.json();
    assert.strictEqual(json.error, "SHARE_CODE_COLLISION");
    assert.strictEqual(attempts, MAX_SHARE_CODE_ATTEMPTS);

    const preserved = await storage.getShareSession("TAKEN1");
    assert.deepStrictEqual(preserved, existingSession);
  });

  it("POST /api/share/create does not retry non-collision storage errors and returns 500", async () => {
    const storage = new MockShareStorageAdapter();
    let createCalls = 0;
    storage.createShareSession = async () => {
      createCalls += 1;
      throw new Error("Database unavailable");
    };

    const app = createSyncApp(storage);
    const res = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-ERR",
        adminDeviceId: "dev-bob",
        adminRefereeName: "Bob",
      }),
    });

    assert.strictEqual(res.status, 500);
    assert.strictEqual(createCalls, 1);
  });
});
