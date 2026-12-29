import { describe, it } from "node:test";
import assert from "node:assert";
import {
  createSyncApp,
  isSessionAdmin,
  purgeExpiredSessions,
  resolveSessionRetentionDays,
  resolveShareAuthMode,
} from "../src/core/app.js";
import { hashSessionToken } from "../src/core/share-auth.js";
import {
  applyAdminTransfer,
  applyParticipantRoleUpdate,
  computeParticipantRemoval,
  isParticipantAdmin,
} from "../src/core/share-roles.js";
import { LocalSqliteAdapter } from "../src/adapters/local-sqlite.js";
import {
  DEFAULT_SESSION_RETENTION_DAYS,
  MAX_SHARE_CODE_ATTEMPTS,
  ShareIdCollisionError,
  type StorageAdapter,
  type ShareSessionRecord,
  type ShareSessionSettingsUpdate,
  type ShareParticipant,
  type ShareParticipantRole,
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
  async getShareSessionsForDevice(deviceId: string): Promise<ShareSessionRecord[]> {
    return this.shareSessions.filter(
      (s) => s.participants.some((p) => p.deviceId === deviceId) || s.adminDeviceId === deviceId
    );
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
      const preservedRole: ShareParticipantRole =
        isParticipantAdmin(s, existing) || participant.role === "admin"
          ? "admin"
          : "member";
      s.participants[existingIdx] = {
        ...existing,
        refereeName: newName,
        role: preservedRole,
        previousNames,
        joinedAt: participant.joinedAt,
        ...(participant.tokenHash ? { tokenHash: participant.tokenHash } : {}),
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
  async updateParticipantRole(
    shareId: string,
    targetDeviceId: string,
    role: ShareParticipantRole
  ): Promise<ShareSessionRecord | null> {
    const idx = this.shareSessions.findIndex((sess) => sess.id === shareId);
    if (idx < 0) return null;
    const updated = applyParticipantRoleUpdate(this.shareSessions[idx], targetDeviceId, role);
    if (!updated) return null;
    this.shareSessions[idx] = updated;
    return updated;
  }
  async transferAdmin(
    shareId: string,
    currentAdminDeviceId: string,
    newAdminDeviceId: string
  ): Promise<ShareSessionRecord | null> {
    const idx = this.shareSessions.findIndex((sess) => sess.id === shareId);
    if (idx < 0) return null;
    const updated = applyAdminTransfer(
      this.shareSessions[idx],
      currentAdminDeviceId,
      newAdminDeviceId
    );
    if (!updated) return null;
    this.shareSessions[idx] = updated;
    return updated;
  }
  async closeShareSession(
    shareId: string
  ): Promise<{ deleted: boolean; deletedPhotoKeys: string[] }> {
    const s = await this.getShareSession(shareId);
    if (!s) return { deleted: false, deletedPhotoKeys: [] };
    this.shareSessions = this.shareSessions.filter((sess) => sess.id !== shareId);
    this.notes = this.notes.filter((n) => n.shareId !== shareId && n.sku !== s.sku);
    return { deleted: true, deletedPhotoKeys: [] };
  }
  async removeParticipant(
    shareId: string,
    deviceId: string
  ): Promise<{ session: ShareSessionRecord | null; deleted: boolean }> {
    const idx = this.shareSessions.findIndex((sess) => sess.id === shareId);
    if (idx < 0) return { session: null, deleted: false };
    const s = this.shareSessions[idx];
    const removal = computeParticipantRemoval(s, deviceId);
    if (removal.deleted) {
      this.shareSessions = this.shareSessions.filter((sess) => sess.id !== shareId);
      this.notes = this.notes.filter((n) => n.sku !== s.sku);
      return { session: null, deleted: true };
    }
    this.shareSessions[idx] = removal.session;
    return { session: removal.session, deleted: false };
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
    const app = createSyncApp(storage, undefined, { rateLimit: false });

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
    const strictApp = createSyncApp(storage, undefined, { shareAuthMode: "strict" });

    await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        adminDeviceId: "dev-admin-1",
        adminRefereeName: "Alice Head Ref",
      }),
    });

    // Default compat mode without token -> empty result and no session leaked
    const compatProbeRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        deviceId: "dev-intruder",
        refereeName: "Intruder",
      }),
    });
    assert.strictEqual(compatProbeRes.status, 200);
    const compatProbeJson = await compatProbeRes.json();
    assert.strictEqual(compatProbeJson.session, null);
    assert.deepStrictEqual(compatProbeJson.updatedSessions, []);

    // Strict mode without token -> 401 and no session leaked
    const unauthProbeRes = await strictApp.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-24-1234",
        deviceId: "dev-intruder",
        refereeName: "Intruder",
      }),
    });
    assert.strictEqual(unauthProbeRes.status, 401);
    const unauthProbeJson = await unauthProbeRes.json();
    assert.strictEqual(unauthProbeJson.session, undefined);

    // Strict mode with random token -> empty result and no session leaked
    const probeRes = await strictApp.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer random-token" },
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

  it("POST /api/share/join rejects a mismatched sku without adding or updating participants", async () => {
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
    const { session, sessionToken: adminToken } = await createRes.json();

    const mismatchRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        sku: "RE-VRC-24-9999",
        deviceId: "dev-referee-2",
        refereeName: "Bob Wrong Event",
      }),
    });

    assert.strictEqual(mismatchRes.status, 403);
    const mismatchJson = await mismatchRes.json();
    assert.strictEqual(mismatchJson.code, "SKU_MISMATCH");
    assert.strictEqual(mismatchJson.error, "Share session does not match event SKU");
    assert.strictEqual(mismatchJson.session, undefined);
    assert.strictEqual(mismatchJson.sessionToken, undefined);
    assert.strictEqual(storage.shareSessions[0].participants.length, 1);

    const existingMismatchRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        shareId: session.id,
        sku: "RE-VRC-24-9999",
        deviceId: "dev-admin-1",
        refereeName: "Alice Wrong Event",
      }),
    });

    assert.strictEqual(existingMismatchRes.status, 403);
    const existingMismatchJson = await existingMismatchRes.json();
    assert.strictEqual(existingMismatchJson.code, "SKU_MISMATCH");
    assert.strictEqual(existingMismatchJson.error, "Share session does not match event SKU");
    assert.strictEqual(storage.shareSessions[0].participants.length, 1);
    assert.strictEqual(storage.shareSessions[0].participants[0].refereeName, "Alice Head Ref");
  });

  it("POST /api/share/join allows matching sku (case/whitespace-insensitive) and omitted sku", async () => {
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

    const matchedRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        sku: "  re-vrc-24-1234  ",
        deviceId: "dev-referee-2",
        refereeName: "Bob Field Ref",
      }),
    });

    assert.strictEqual(matchedRes.status, 200);
    const matchedJson = await matchedRes.json();
    assert.strictEqual(matchedJson.success, true);
    assert.strictEqual(typeof matchedJson.sessionToken, "string");
    assert.ok(matchedJson.sessionToken.length > 0);
    assert.strictEqual(matchedJson.session.participants.length, 2);
    assert.strictEqual(matchedJson.session.participants[1].deviceId, "dev-referee-2");
    assert.strictEqual(matchedJson.session.participants[1].role, "member");

    const omittedRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-referee-3",
        refereeName: "Carol Field Ref",
      }),
    });

    assert.strictEqual(omittedRes.status, 200);
    const omittedJson = await omittedRes.json();
    assert.strictEqual(omittedJson.success, true);
    assert.strictEqual(typeof omittedJson.sessionToken, "string");
    assert.ok(omittedJson.sessionToken.length > 0);
    assert.strictEqual(omittedJson.session.participants.length, 3);
    assert.strictEqual(omittedJson.session.participants[2].deviceId, "dev-referee-3");
    assert.strictEqual(omittedJson.session.participants[2].role, "member");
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
    const { session, sessionToken: adminToken } = await createRes.json();

    const joinRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-referee-2",
        refereeName: "Bob Field Ref",
      }),
    });
    const { sessionToken: bobToken } = await joinRes.json();

    // Non-admin cannot remove
    const failKick = await app.request("/api/share/remove-participant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
    const { session, sessionToken: adminToken } = await createRes.json();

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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
    const { session, sessionToken: adminToken } = await createRes.json();

    // Admin is alone, leaves
    const leaveRes = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
    const joinRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-member-2",
        refereeName: "Bob Field Ref",
      }),
    });
    const { sessionToken: bobToken } = await joinRes.json();

    // Member updates name to Bob Senior
    const updateRes1 = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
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
    const { session, sessionToken: adminToken } = await createRes.json();

    const updateRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
    const { session, sessionToken: adminToken } = await createRes.json();

    const joinRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-member-2",
        refereeName: "Bob Field Ref",
      }),
    });
    const { sessionToken: bobToken } = await joinRes.json();

    // Blank adminDeviceId -> 400
    const blankAdminRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
    const token = "tok-leave-err-1";
    await storage.createShareSession({
      id: "ABCDEF",
      sku: "RE-VRC-24-1234",
      adminDeviceId: "dev-admin-1",
      adminRefereeName: "Alice",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      participants: [
        {
          deviceId: "dev-admin-1",
          refereeName: "Alice",
          role: "admin",
          joinedAt: Date.now(),
          tokenHash: await hashSessionToken(token),
        },
      ],
    });
    storage.removeParticipant = async () => {
      throw new Error("Database error");
    };
    const app = createSyncApp(storage);

    const res = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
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
    const token = "tok-leave-err-2";
    await storage.createShareSession({
      id: "ABCDEF",
      sku: "RE-VRC-24-1234",
      adminDeviceId: "dev-admin-1",
      adminRefereeName: "Alice",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      participants: [
        {
          deviceId: "dev-admin-1",
          refereeName: "Alice",
          role: "admin",
          joinedAt: Date.now(),
          tokenHash: await hashSessionToken(token),
        },
      ],
    });
    storage.removeParticipant = async () => {
      throw {};
    };
    const app = createSyncApp(storage);

    const res = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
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
    const { session, sessionToken: adminToken } = await createRes.json();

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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
    const expiredToken4 = "tok-expired-4";
    await storage.createShareSession({
      id: expiredId4,
      sku: "RE-VRC-26-4444",
      adminDeviceId: "dev-old-4",
      adminRefereeName: "Old Host 4",
      createdAt: thirtyOneDaysAgo,
      updatedAt: thirtyOneDaysAgo,
      participants: [
        {
          deviceId: "dev-old-4",
          refereeName: "Old Host 4",
          role: "admin",
          joinedAt: thirtyOneDaysAgo,
          tokenHash: await hashSessionToken(expiredToken4),
        },
      ],
    });
    const leaveExpiredRes = await app.request("/api/share/leave", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${expiredToken4}`,
      },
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
    const { session, sessionToken: adminToken } = await createRes.json();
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
    const bobToken = joinJson.sessionToken;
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
    const statusRes = await app.request(`/api/share/status?shareId=${session.id}&deviceId=dev-member-2`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    assert.strictEqual(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.strictEqual(statusJson.session.escalateToDqThreshold, 5);

    // Authorized admin turns it Off (0)
    const offUpdateRes = await app.request("/api/share/update-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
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

  it("isSessionAdmin evaluates participant roles with legacy adminDeviceId fallback", () => {
    const session: ShareSessionRecord = {
      id: "ROLES1",
      sku: "RE-VRC-26-1234",
      adminDeviceId: "dev-primary",
      adminRefereeName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [
        { deviceId: "dev-primary", refereeName: "Alice", role: "admin", joinedAt: 1000 },
        { deviceId: "dev-co", refereeName: "Bob", role: "admin", joinedAt: 1010 },
        { deviceId: "dev-member", refereeName: "Carol", role: "member", joinedAt: 1020 },
      ],
    };

    assert.strictEqual(isSessionAdmin(session, "dev-primary"), true);
    assert.strictEqual(isSessionAdmin(session, " dev-co "), true);
    assert.strictEqual(isSessionAdmin(session, "dev-member"), false);
    assert.strictEqual(isSessionAdmin(session, "dev-outsider"), false);
    assert.strictEqual(isSessionAdmin(session, "   "), false);

    // Explicitly demoted participant matching stale adminDeviceId is not admin
    const demotedPrimary: ShareSessionRecord = {
      ...session,
      participants: [
        { deviceId: "dev-primary", refereeName: "Alice", role: "member", joinedAt: 1000 },
        { deviceId: "dev-co", refereeName: "Bob", role: "admin", joinedAt: 1010 },
      ],
    };
    assert.strictEqual(isSessionAdmin(demotedPrimary, "dev-primary"), false);
    assert.strictEqual(isSessionAdmin(demotedPrimary, "dev-co"), true);

    // Legacy participant missing role falls back to adminDeviceId
    const legacySession = {
      adminDeviceId: "dev-legacy-admin",
      participants: [
        { deviceId: "dev-legacy-admin", refereeName: "Legacy Host", joinedAt: 1000 },
        { deviceId: "dev-legacy-member", refereeName: "Legacy Member", joinedAt: 1010 },
      ] as ShareParticipant[],
    };
    assert.strictEqual(isSessionAdmin(legacySession, "dev-legacy-admin"), true);
    assert.strictEqual(isSessionAdmin(legacySession, "dev-legacy-member"), false);

    // Legacy session where adminDeviceId is not listed in participants
    const emptyParticipantsSession: ShareSessionRecord = {
      ...session,
      participants: [],
    };
    assert.strictEqual(isSessionAdmin(emptyParticipantsSession, "dev-primary"), true);
    assert.strictEqual(isSessionAdmin(emptyParticipantsSession, "dev-outsider"), false);
  });

  it("POST /api/share/update-role validates inputs, enforces admin permissions, prevents demoting last admin, and rolls over primary admin", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-MULTI",
        adminDeviceId: "dev-alice",
        adminRefereeName: "Alice",
      }),
    });
    const { session, sessionToken: aliceToken } = await createRes.json();

    const bobJoin = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shareId: session.id,
          deviceId: "dev-bob",
          refereeName: "Bob",
        }),
      })
    ).json();
    const bobToken = bobJoin.sessionToken;
    const carolJoin = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shareId: session.id,
          deviceId: "dev-carol",
          refereeName: "Carol",
        }),
      })
    ).json();
    const carolToken = carolJoin.sessionToken;

    // Ensure deterministic joinedAt ordering: Alice < Bob < Carol
    const seeded = await storage.getShareSession(session.id);
    assert.ok(seeded);
    const prevUpdatedAt = Date.now() - 5000;
    seeded.participants[0].joinedAt = prevUpdatedAt - 2000;
    seeded.participants[1].joinedAt = prevUpdatedAt - 1000;
    seeded.participants[2].joinedAt = prevUpdatedAt;
    seeded.updatedAt = prevUpdatedAt;

    // Missing required fields -> 400
    assert.strictEqual(
      (
        await app.request("/api/share/update-role", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            shareId: session.id,
            adminDeviceId: "dev-alice",
            role: "admin",
          }),
        })
      ).status,
      400
    );

    // Invalid role -> 400
    assert.strictEqual(
      (
        await app.request("/api/share/update-role", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            shareId: session.id,
            adminDeviceId: "dev-alice",
            targetDeviceId: "dev-bob",
            role: "superadmin",
          }),
        })
      ).status,
      400
    );

    // Unknown shareId -> 404
    assert.strictEqual(
      (
        await app.request("/api/share/update-role", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            shareId: "NOPE99",
            adminDeviceId: "dev-alice",
            targetDeviceId: "dev-bob",
            role: "admin",
          }),
        })
      ).status,
      404
    );

    // Non-admin caller -> 403
    assert.strictEqual(
      (
        await app.request("/api/share/update-role", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
          body: JSON.stringify({
            shareId: session.id,
            adminDeviceId: "dev-bob",
            targetDeviceId: "dev-bob",
            role: "admin",
          }),
        })
      ).status,
      403
    );

    // Unknown target participant -> 404
    assert.strictEqual(
      (
        await app.request("/api/share/update-role", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            shareId: session.id,
            adminDeviceId: "dev-alice",
            targetDeviceId: "dev-ghost",
            role: "admin",
          }),
        })
      ).status,
      404
    );

    // Demoting last remaining admin -> 400 CANNOT_DEMOTE_LAST_ADMIN
    const lastAdminRes = await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-alice",
        targetDeviceId: "dev-alice",
        role: "member",
      }),
    });
    assert.strictEqual(lastAdminRes.status, 400);
    assert.strictEqual((await lastAdminRes.json()).error, "CANNOT_DEMOTE_LAST_ADMIN");

    // Promote Carol first, then Bob (Carol has later joinedAt=3000 than Bob=2000)
    const promoteCarolRes = await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        shareId: session.id.toLowerCase(),
        adminDeviceId: "dev-alice",
        targetDeviceId: "dev-carol",
        role: "admin",
      }),
    });
    assert.strictEqual(promoteCarolRes.status, 200);
    const promoteCarolJson = await promoteCarolRes.json();
    assert.strictEqual(promoteCarolJson.success, true);
    assert.ok(promoteCarolJson.session.updatedAt > prevUpdatedAt);
    assert.strictEqual(promoteCarolJson.session.adminDeviceId, "dev-alice");
    assert.strictEqual(
      promoteCarolJson.session.participants.find((p: ShareParticipant) => p.deviceId === "dev-carol").role,
      "admin"
    );

    const promoteBobRes = await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${carolToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-carol",
        targetDeviceId: "dev-bob",
        role: "admin",
      }),
    });
    assert.strictEqual(promoteBobRes.status, 200);

    // Primary admin Alice steps down (self-demotes) -> adminDeviceId rolls over to earliest remaining admin (Bob)
    const demoteSelfRes = await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-alice",
        targetDeviceId: "dev-alice",
        role: "member",
      }),
    });
    assert.strictEqual(demoteSelfRes.status, 200);
    const demoteSelfJson = await demoteSelfRes.json();
    assert.strictEqual(demoteSelfJson.session.adminDeviceId, "dev-bob");
    assert.strictEqual(demoteSelfJson.session.adminRefereeName, "Bob");
    assert.strictEqual(
      demoteSelfJson.session.participants.find((p: ShareParticipant) => p.deviceId === "dev-alice").role,
      "member"
    );

    // /api/share/check reflects the new primary admin name
    const checkJson = await (await app.request("/api/share/check?sku=RE-VRC-26-MULTI")).json();
    assert.strictEqual(checkJson.activeShares[0].adminRefereeName, "Bob");

    // Demoted Alice can no longer change roles -> 403
    const aliceDemotedRes = await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-alice",
        targetDeviceId: "dev-carol",
        role: "member",
      }),
    });
    assert.strictEqual(aliceDemotedRes.status, 403);

    // Carol demotes Bob -> rolls over to Carol
    const demoteBobRes = await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${carolToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-carol",
        targetDeviceId: "dev-bob",
        role: "member",
      }),
    });
    assert.strictEqual(demoteBobRes.status, 200);
    assert.strictEqual((await demoteBobRes.json()).session.adminDeviceId, "dev-carol");

    // Expired session -> 410
    const current = await storage.getShareSession(session.id);
    assert.ok(current);
    current.updatedAt = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const expiredRes = await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${carolToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-carol",
        targetDeviceId: "dev-bob",
        role: "admin",
      }),
    });
    assert.strictEqual(expiredRes.status, 410);
    const expiredJson = await expiredRes.json();
    assert.strictEqual(expiredJson.expired, true);
    assert.strictEqual(expiredJson.ended, true);
  });

  it("grants promoted admins full admin capabilities, revokes them on demotion, and preserves admin role on rejoin", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-CAP",
        adminDeviceId: "dev-alice",
        adminRefereeName: "Alice",
      }),
    });
    const { session, sessionToken: aliceToken } = await createRes.json();

    const bobJoin = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shareId: session.id,
          deviceId: "dev-bob",
          refereeName: "Bob",
        }),
      })
    ).json();
    const bobToken = bobJoin.sessionToken;
    await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-carol",
        refereeName: "Carol",
      }),
    });

    // Promote Bob to admin
    const promoteRes = await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-alice",
        targetDeviceId: "dev-bob",
        role: "admin",
      }),
    });
    assert.strictEqual(promoteRes.status, 200);

    // Promoted Bob rejoins with a new name and valid token -> preserves admin role
    const rejoinRes = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({
        shareId: session.id,
        deviceId: "dev-bob",
        refereeName: "Bob Co-Head",
      }),
    });
    assert.strictEqual(rejoinRes.status, 200);
    const rejoinJson = await rejoinRes.json();
    const bobAfterRejoin = rejoinJson.session.participants.find(
      (p: ShareParticipant) => p.deviceId === "dev-bob"
    );
    assert.strictEqual(bobAfterRejoin.role, "admin");
    assert.strictEqual(bobAfterRejoin.refereeName, "Bob Co-Head");

    // Promoted Bob calls /api/share/create for same SKU with his token -> returns existing session (isExisting: true)
    const bobCreateRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({
        sku: "RE-VRC-26-CAP",
        adminDeviceId: "dev-bob",
        adminRefereeName: "Bob Co-Head",
      }),
    });
    assert.strictEqual(bobCreateRes.status, 200);
    assert.strictEqual((await bobCreateRes.json()).isExisting, true);

    // Promoted Bob can rename Carol by shareId and by sku
    const renameByShareRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-bob",
        deviceId: "dev-carol",
        refereeName: "Carol Renamed",
      }),
    });
    assert.strictEqual(renameByShareRes.status, 200);

    const renameBySkuRes = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({
        sku: "RE-VRC-26-CAP",
        adminDeviceId: "dev-bob",
        deviceId: "dev-carol",
        refereeName: "Carol Final",
      }),
    });
    assert.strictEqual(renameBySkuRes.status, 200);

    // Promoted Bob can update settings
    const settingsRes = await app.request("/api/share/update-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-bob",
        escalateToDqThreshold: 6,
      }),
    });
    assert.strictEqual(settingsRes.status, 200);
    assert.strictEqual((await settingsRes.json()).session.escalateToDqThreshold, 6);

    // Promoted Bob cannot remove himself via remove-participant -> 400
    const selfKickRes = await app.request("/api/share/remove-participant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-bob",
        targetDeviceId: "dev-bob",
      }),
    });
    assert.strictEqual(selfKickRes.status, 400);

    // Promoted Bob can remove member Carol
    const kickCarolRes = await app.request("/api/share/remove-participant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-bob",
        targetDeviceId: "dev-carol",
      }),
    });
    assert.strictEqual(kickCarolRes.status, 200);

    // Promoted Bob can remove original primary admin Alice -> rolls over primary admin to Bob
    const kickAliceRes = await app.request("/api/share/remove-participant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-bob",
        targetDeviceId: "dev-alice",
      }),
    });
    assert.strictEqual(kickAliceRes.status, 200);
    const kickAliceJson = await kickAliceRes.json();
    assert.strictEqual(kickAliceJson.session.adminDeviceId, "dev-bob");
    assert.strictEqual(kickAliceJson.session.adminRefereeName, "Bob Co-Head");

    // Re-add Alice as member (she gets a new token after being removed) and verify member privileges are denied (403 / 409)
    const aliceRejoin = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shareId: session.id,
          deviceId: "dev-alice",
          refereeName: "Alice Returning",
        }),
      })
    ).json();
    const aliceMemberToken = aliceRejoin.sessionToken;
    assert.notStrictEqual(aliceMemberToken, aliceToken);

    assert.strictEqual(
      (
        await app.request("/api/share/create", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceMemberToken}` },
          body: JSON.stringify({
            sku: "RE-VRC-26-CAP",
            adminDeviceId: "dev-alice",
            adminRefereeName: "Alice Returning",
          }),
        })
      ).status,
      409
    );
    assert.strictEqual(
      (
        await app.request("/api/share/update-settings", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceMemberToken}` },
          body: JSON.stringify({
            shareId: session.id,
            adminDeviceId: "dev-alice",
            escalateToDqThreshold: 3,
          }),
        })
      ).status,
      403
    );
    assert.strictEqual(
      (
        await app.request("/api/share/update-name", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceMemberToken}` },
          body: JSON.stringify({
            shareId: session.id,
            adminDeviceId: "dev-alice",
            deviceId: "dev-bob",
            refereeName: "Blocked",
          }),
        })
      ).status,
      403
    );
    assert.strictEqual(
      (
        await app.request("/api/share/remove-participant", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceMemberToken}` },
          body: JSON.stringify({
            shareId: session.id,
            adminDeviceId: "dev-alice",
            targetDeviceId: "dev-bob",
          }),
        })
      ).status,
      403
    );
  });

  it("POST /api/share/leave allows an admin to leave when another admin remains and rolls over primary admin", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-LEAVE",
        adminDeviceId: "dev-alice",
        adminRefereeName: "Alice",
      }),
    });
    const { session, sessionToken: aliceToken } = await createRes.json();

    await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shareId: session.id, deviceId: "dev-bob", refereeName: "Bob" }),
    });
    const carolJoin = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareId: session.id, deviceId: "dev-carol", refereeName: "Carol" }),
      })
    ).json();
    const carolToken = carolJoin.sessionToken;
    const daveJoin = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareId: session.id, deviceId: "dev-dave", refereeName: "Dave" }),
      })
    ).json();
    const daveToken = daveJoin.sessionToken;

    const seeded = await storage.getShareSession(session.id);
    assert.ok(seeded);
    seeded.participants[0].joinedAt = 1000; // Alice
    seeded.participants[1].joinedAt = 2000; // Bob (member)
    seeded.participants[2].joinedAt = 3000; // Carol (will be promoted)
    seeded.participants[3].joinedAt = 4000; // Dave (will be promoted)

    await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-alice",
        targetDeviceId: "dev-dave",
        role: "admin",
      }),
    });
    await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-alice",
        targetDeviceId: "dev-carol",
        role: "admin",
      }),
    });

    // Primary admin Alice leaves -> succeeds, rolls over to earliest remaining admin (Carol)
    const aliceLeaveRes = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ shareId: session.id.toLowerCase(), deviceId: " dev-alice " }),
    });
    assert.strictEqual(aliceLeaveRes.status, 200);
    const aliceLeaveJson = await aliceLeaveRes.json();
    assert.strictEqual(aliceLeaveJson.deleted, false);
    assert.strictEqual(aliceLeaveJson.remainingCount, 3);
    assert.strictEqual((await storage.getShareSession(session.id))?.adminDeviceId, "dev-carol");
    assert.strictEqual((await storage.getShareSession(session.id))?.adminRefereeName, "Carol");

    // Secondary admin Dave leaves -> succeeds, primary admin remains Carol
    const daveLeaveRes = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${daveToken}` },
      body: JSON.stringify({ shareId: session.id, deviceId: "dev-dave" }),
    });
    assert.strictEqual(daveLeaveRes.status, 200);
    assert.strictEqual((await storage.getShareSession(session.id))?.adminDeviceId, "dev-carol");

    // Now Carol is the last remaining admin while member Bob is still connected -> blocked
    const carolLeaveRes = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${carolToken}` },
      body: JSON.stringify({ shareId: session.id, deviceId: "dev-carol" }),
    });
    assert.strictEqual(carolLeaveRes.status, 400);
    const carolLeaveJson = await carolLeaveRes.json();
    assert.strictEqual(carolLeaveJson.error, "ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS");
  });

  it("POST /api/share/transfer-admin atomically transfers admin role, handles multi-admin semantics, and lets old admin leave", async () => {
    const storage = new MockShareStorageAdapter();
    const app = createSyncApp(storage);

    const createRes = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-XFER",
        adminDeviceId: "dev-alice",
        adminRefereeName: "Alice",
      }),
    });
    const { session, sessionToken: aliceToken } = await createRes.json();

    const bobJoin = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareId: session.id, deviceId: "dev-bob", refereeName: "Bob" }),
      })
    ).json();
    const bobToken = bobJoin.sessionToken;
    const carolJoin = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareId: session.id, deviceId: "dev-carol", refereeName: "Carol" }),
      })
    ).json();
    const carolToken = carolJoin.sessionToken;

    // Missing fields -> 400
    assert.strictEqual(
      (
        await app.request("/api/share/transfer-admin", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({ shareId: session.id, adminDeviceId: "dev-alice" }),
        })
      ).status,
      400
    );

    // Self transfer -> 400 CANNOT_TRANSFER_ADMIN_TO_SELF
    const selfRes = await app.request("/api/share/transfer-admin", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-alice",
        newAdminDeviceId: "dev-alice",
      }),
    });
    assert.strictEqual(selfRes.status, 400);
    assert.strictEqual((await selfRes.json()).error, "CANNOT_TRANSFER_ADMIN_TO_SELF");

    // Missing session -> 404
    assert.strictEqual(
      (
        await app.request("/api/share/transfer-admin", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            shareId: "NOPE99",
            adminDeviceId: "dev-alice",
            newAdminDeviceId: "dev-bob",
          }),
        })
      ).status,
      404
    );

    // Non-admin caller -> 403
    assert.strictEqual(
      (
        await app.request("/api/share/transfer-admin", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
          body: JSON.stringify({
            shareId: session.id,
            adminDeviceId: "dev-bob",
            newAdminDeviceId: "dev-carol",
          }),
        })
      ).status,
      403
    );

    // Target not in session -> 404
    assert.strictEqual(
      (
        await app.request("/api/share/transfer-admin", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            shareId: session.id,
            adminDeviceId: "dev-alice",
            newAdminDeviceId: "dev-ghost",
          }),
        })
      ).status,
      404
    );

    // Promote Carol as co-admin first
    await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-alice",
        targetDeviceId: "dev-carol",
        role: "admin",
      }),
    });

    // Primary Alice transfers to member Bob -> Bob becomes primary admin, Alice becomes member, Carol stays admin
    const xferRes = await app.request("/api/share/transfer-admin", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        shareId: session.id.toLowerCase(),
        adminDeviceId: "dev-alice",
        newAdminDeviceId: "dev-bob",
      }),
    });
    assert.strictEqual(xferRes.status, 200);
    const xferJson = await xferRes.json();
    assert.strictEqual(xferJson.success, true);
    assert.strictEqual(xferJson.session.adminDeviceId, "dev-bob");
    assert.strictEqual(xferJson.session.adminRefereeName, "Bob");
    assert.strictEqual(
      xferJson.session.participants.find((p: ShareParticipant) => p.deviceId === "dev-bob").role,
      "admin"
    );
    assert.strictEqual(
      xferJson.session.participants.find((p: ShareParticipant) => p.deviceId === "dev-alice").role,
      "member"
    );
    assert.strictEqual(
      xferJson.session.participants.find((p: ShareParticipant) => p.deviceId === "dev-carol").role,
      "admin"
    );

    // Secondary admin Carol transfers to member Alice -> Alice becomes admin, Carol becomes member, primary stays Bob
    const xfer2Res = await app.request("/api/share/transfer-admin", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${carolToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-carol",
        newAdminDeviceId: "dev-alice",
      }),
    });
    assert.strictEqual(xfer2Res.status, 200);
    const xfer2Json = await xfer2Res.json();
    assert.strictEqual(xfer2Json.session.adminDeviceId, "dev-bob");
    assert.strictEqual(
      xfer2Json.session.participants.find((p: ShareParticipant) => p.deviceId === "dev-carol").role,
      "member"
    );
    assert.strictEqual(
      xfer2Json.session.participants.find((p: ShareParticipant) => p.deviceId === "dev-alice").role,
      "admin"
    );

    // Former admin Carol receives 403 on admin endpoints and can now leave cleanly
    assert.strictEqual(
      (
        await app.request("/api/share/update-settings", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${carolToken}` },
          body: JSON.stringify({
            shareId: session.id,
            adminDeviceId: "dev-carol",
            escalateToDqThreshold: 5,
          }),
        })
      ).status,
      403
    );
    const carolLeaveRes = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${carolToken}` },
      body: JSON.stringify({ shareId: session.id, deviceId: "dev-carol" }),
    });
    assert.strictEqual(carolLeaveRes.status, 200);
    assert.strictEqual((await carolLeaveRes.json()).deleted, false);

    // Expired session returns 410
    const current = await storage.getShareSession(session.id);
    assert.ok(current);
    current.updatedAt = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const expiredRes = await app.request("/api/share/transfer-admin", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({
        shareId: session.id,
        adminDeviceId: "dev-bob",
        newAdminDeviceId: "dev-alice",
      }),
    });
    assert.strictEqual(expiredRes.status, 410);
    const expiredJson = await expiredRes.json();
    assert.strictEqual(expiredJson.expired, true);
    assert.strictEqual(expiredJson.ended, true);
  });

  it("POST /api/share/close enforces admin auth and purges session, notes, and photos in one step", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();
    const app = createSyncApp(storage, storage);

    const sku = "RE-VRC-26-CLOSE";
    const createA = await (
      await app.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku,
          adminDeviceId: "dev-alice",
          adminRefereeName: "Alice",
        }),
      })
    ).json();
    const shareA = createA.session.id;
    const aliceToken = createA.sessionToken;

    // Sibling session on same SKU must remain untouched
    const createB = await (
      await app.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku,
          adminDeviceId: "dev-eve",
          adminRefereeName: "Eve",
          force: true,
        }),
      })
    ).json();
    const shareB = createB.session.id;
    const eveToken = createB.sessionToken;

    const bobJoin = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareId: shareA, deviceId: "dev-bob", refereeName: "Bob" }),
      })
    ).json();
    const bobToken = bobJoin.sessionToken;
    await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shareId: shareA, deviceId: "dev-carol", refereeName: "Carol" }),
    });

    // Seed notes and photo blobs for both sessions
    await storage.applyNoteChanges(
      sku,
      [
        {
          id: "close-note-a",
          sku,
          teamNumber: "100A",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Session A note",
          refereeName: "Alice",
          deviceId: "dev-alice",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          isDeleted: false,
          version: 0,
        },
      ],
      shareA
    );
    await storage.applyNoteChanges(
      sku,
      [
        {
          id: "close-note-b",
          sku,
          teamNumber: "200B",
          ruleCodes: ["G2"],
          severity: "major",
          notes: "Session B note",
          refereeName: "Eve",
          deviceId: "dev-eve",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          isDeleted: false,
          version: 0,
        },
      ],
      shareB
    );
    await storage.put(`photos/${shareA}/pa.jpg`, new Uint8Array([0xff, 0xd8, 0xff]), "image/jpeg");
    await storage.savePhotoMeta({
      id: "pa",
      noteId: "close-note-a",
      sku,
      shareId: shareA,
      deviceId: "dev-alice",
      mimeType: "image/jpeg",
      sizeBytes: 3,
      createdAt: Date.now(),
      objectKey: `photos/${shareA}/pa.jpg`,
    });
    await storage.put(`photos/${shareB}/pb.jpg`, new Uint8Array([0xff, 0xd8, 0xff]), "image/jpeg");
    await storage.savePhotoMeta({
      id: "pb",
      noteId: "close-note-b",
      sku,
      shareId: shareB,
      deviceId: "dev-eve",
      mimeType: "image/jpeg",
      sizeBytes: 3,
      createdAt: Date.now(),
      objectKey: `photos/${shareB}/pb.jpg`,
    });

    // Missing fields -> 400
    assert.strictEqual(
      (
        await app.request("/api/share/close", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ shareId: shareA }),
        })
      ).status,
      400
    );

    // Unknown session -> 404
    assert.strictEqual(
      (
        await app.request("/api/share/close", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({ shareId: "NOPE99", adminDeviceId: "dev-alice" }),
        })
      ).status,
      404
    );

    // Non-admin member cannot close -> 403
    assert.strictEqual(
      (
        await app.request("/api/share/close", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
          body: JSON.stringify({ shareId: shareA, adminDeviceId: "dev-bob" }),
        })
      ).status,
      403
    );

    // Promote Bob and verify promoted co-admin can close session A in one step while Carol is still connected
    await app.request("/api/share/update-role", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        shareId: shareA,
        adminDeviceId: "dev-alice",
        targetDeviceId: "dev-bob",
        role: "admin",
      }),
    });

    const closeRes = await app.request("/api/share/close", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ shareId: shareA.toLowerCase(), adminDeviceId: "dev-bob" }),
    });
    assert.strictEqual(closeRes.status, 200);
    const closeJson = await closeRes.json();
    assert.strictEqual(closeJson.success, true);
    assert.strictEqual(closeJson.deleted, true);
    assert.strictEqual(closeJson.shareId, shareA);
    assert.strictEqual(closeJson.purgedPhotos, 1);

    // Session A and all its data are gone; session B is untouched
    assert.strictEqual(await storage.getShareSession(shareA), null);
    assert.strictEqual((await storage.getNotesSince(sku, 0, shareA)).length, 0);
    assert.strictEqual(await storage.getPhotoMeta("pa"), null);
    assert.strictEqual(await storage.get(`photos/${shareA}/pa.jpg`), null);

    assert.ok(await storage.getShareSession(shareB));
    assert.strictEqual((await storage.getNotesSince(sku, 0, shareB)).length, 1);
    assert.ok(await storage.getPhotoMeta("pb"));
    assert.ok(await storage.get(`photos/${shareB}/pb.jpg`));

    // Closing an expired session returns 410
    (storage as any).db
      .prepare("UPDATE share_sessions SET updatedAt = ? WHERE id = ?")
      .run(Date.now() - 31 * 24 * 60 * 60 * 1000, shareB);
    const expiredCloseRes = await app.request("/api/share/close", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${eveToken}` },
      body: JSON.stringify({ shareId: shareB, adminDeviceId: "dev-eve" }),
    });
    assert.strictEqual(expiredCloseRes.status, 410);
    const expiredCloseJson = await expiredCloseRes.json();
    assert.strictEqual(expiredCloseJson.expired, true);
    assert.strictEqual(expiredCloseJson.ended, true);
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

describe("Share Session Authorization Hardening & Migration (Issue #10)", () => {
  it("resolveShareAuthMode defaults to compat and accepts strict case-insensitively", () => {
    assert.strictEqual(resolveShareAuthMode(undefined), "compat");
    assert.strictEqual(resolveShareAuthMode(""), "compat");
    assert.strictEqual(resolveShareAuthMode("compat"), "compat");
    assert.strictEqual(resolveShareAuthMode("invalid"), "compat");
    assert.strictEqual(resolveShareAuthMode("strict"), "strict");
    assert.strictEqual(resolveShareAuthMode("  STRICT  "), "strict");
  });

  it("GET /api/share/status enforces membership and never leaks session or adminDeviceId to unauthenticated or removed callers", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();
    const app = createSyncApp(storage, undefined, { shareAuthMode: "strict" });

    const createJson = await (
      await app.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku: "RE-VRC-26-SEC1",
          adminDeviceId: "dev-alice",
          adminRefereeName: "Alice",
        }),
      })
    ).json();
    const shareId = createJson.session.id as string;
    const aliceToken = createJson.sessionToken as string;

    const joinJson = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shareId,
          deviceId: "dev-bob",
          refereeName: "Bob",
        }),
      })
    ).json();
    const bobToken = joinJson.sessionToken as string;

    // Missing deviceId and token -> 400
    const missingRes = await app.request(`/api/share/status?shareId=${shareId}`);
    assert.strictEqual(missingRes.status, 400);
    assert.strictEqual((await missingRes.json()).session, undefined);

    // Outsider knowing shareId and even guessing admin deviceId without token -> 401, no session
    const unauthAdminRes = await app.request(
      `/api/share/status?shareId=${shareId}&deviceId=dev-alice`
    );
    assert.strictEqual(unauthAdminRes.status, 401);
    const unauthAdminJson = await unauthAdminRes.json();
    assert.strictEqual(unauthAdminJson.session, undefined);
    assert.strictEqual(unauthAdminJson.adminDeviceId, undefined);
    assert.strictEqual(unauthAdminJson.code, "SESSION_TOKEN_REQUIRED");

    // Wrong token -> 401, no session
    const badTokenRes = await app.request(
      `/api/share/status?shareId=${shareId}&deviceId=dev-bob`,
      { headers: { Authorization: "Bearer not-a-valid-token" } }
    );
    assert.strictEqual(badTokenRes.status, 401);
    assert.strictEqual((await badTokenRes.json()).session, undefined);

    // Active member with valid token (with and without deviceId query param) -> 200
    const bobStatusRes = await app.request(
      `/api/share/status?shareId=${shareId}&deviceId=dev-bob`,
      { headers: { Authorization: `Bearer ${bobToken}` } }
    );
    assert.strictEqual(bobStatusRes.status, 200);
    const bobStatusJson = await bobStatusRes.json();
    assert.strictEqual(bobStatusJson.isParticipant, true);
    assert.strictEqual(bobStatusJson.role, "member");
    assert.ok(bobStatusJson.session);

    const tokenOnlyStatusRes = await app.request(`/api/share/status?shareId=${shareId}`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    assert.strictEqual(tokenOnlyStatusRes.status, 200);
    const tokenOnlyJson = await tokenOnlyStatusRes.json();
    assert.strictEqual(tokenOnlyJson.isParticipant, true);
    assert.strictEqual(tokenOnlyJson.role, "admin");

    // Admin removes Bob -> Bob polling with his old token gets 403 { isParticipant: false } without session
    const kickRes = await app.request("/api/share/remove-participant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ shareId, targetDeviceId: "dev-bob" }),
    });
    assert.strictEqual(kickRes.status, 200);

    const kickedStatusRes = await app.request(
      `/api/share/status?shareId=${shareId}&deviceId=dev-bob`,
      { headers: { Authorization: `Bearer ${bobToken}` } }
    );
    assert.strictEqual(kickedStatusRes.status, 403);
    const kickedStatusJson = await kickedStatusRes.json();
    assert.strictEqual(kickedStatusJson.isParticipant, false);
    assert.strictEqual(kickedStatusJson.session, undefined);
  });

  it("stores only SHA-256 tokenHash in storage, strips tokenHash from responses, and accepts all 4 transports", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();
    const app = createSyncApp(storage);

    const createJson = await (
      await app.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku: "RE-VRC-26-HASH",
          adminDeviceId: "dev-alice",
          adminRefereeName: "Alice",
        }),
      })
    ).json();
    const shareId = createJson.session.id as string;
    const aliceToken = createJson.sessionToken as string;
    assert.ok(typeof aliceToken === "string" && aliceToken.length >= 40);
    assert.strictEqual(createJson.session.participants[0].tokenHash, undefined);
    assert.strictEqual("tokenHash" in createJson.session.participants[0], false);

    // Storage holds only SHA-256 digest, never raw token
    const stored = await storage.getShareSession(shareId);
    assert.ok(stored);
    const storedHash = stored.participants[0].tokenHash;
    assert.strictEqual(storedHash, await hashSessionToken(aliceToken));
    assert.notStrictEqual(storedHash, aliceToken);

    // Join response strips tokenHash too
    const joinJson = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareId, deviceId: "dev-bob", refereeName: "Bob" }),
      })
    ).json();
    for (const p of joinJson.session.participants) {
      assert.strictEqual("tokenHash" in p, false);
    }
    const bobToken = joinJson.sessionToken as string;

    // 1. Authorization: Bearer header
    assert.strictEqual(
      (
        await app.request(`/api/share/status?shareId=${shareId}&deviceId=dev-alice`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        })
      ).status,
      200
    );

    // 2. X-Share-Token header
    assert.strictEqual(
      (
        await app.request(`/api/share/status?shareId=${shareId}&deviceId=dev-alice`, {
          headers: { "X-Share-Token": aliceToken },
        })
      ).status,
      200
    );

    // 3. JSON body sessionToken
    assert.strictEqual(
      (
        await app.request("/api/share/update-name", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            shareId,
            deviceId: "dev-bob",
            refereeName: "Bob Body Token",
            sessionToken: bobToken,
          }),
        })
      ).status,
      200
    );

    // 4. Query param ?sessionToken=
    assert.strictEqual(
      (
        await app.request(
          `/api/share/status?shareId=${shareId}&deviceId=dev-bob&sessionToken=${encodeURIComponent(bobToken)}`
        )
      ).status,
      200
    );
  });

  it("blocks session members from impersonating admins or spoofing other participants", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();
    const app = createSyncApp(storage, undefined, { shareAuthMode: "strict" });

    const createJson = await (
      await app.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku: "RE-VRC-26-IMP",
          adminDeviceId: "dev-alice",
          adminRefereeName: "Alice",
        }),
      })
    ).json();
    const shareId = createJson.session.id as string;
    const aliceToken = createJson.sessionToken as string;

    const bobJoin = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareId, deviceId: "dev-bob", refereeName: "Bob" }),
      })
    ).json();
    const bobToken = bobJoin.sessionToken as string;

    const carolJoin = await (
      await app.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareId, deviceId: "dev-carol", refereeName: "Carol" }),
      })
    ).json();
    const carolToken = carolJoin.sessionToken as string;

    // Bob knows adminDeviceId ("dev-alice") but uses his own token -> 403 on all admin routes
    const adminAttacks = [
      {
        path: "/api/share/remove-participant",
        body: { shareId, adminDeviceId: "dev-alice", targetDeviceId: "dev-carol" },
      },
      {
        path: "/api/share/update-name",
        body: { shareId, adminDeviceId: "dev-alice", deviceId: "dev-carol", refereeName: "Pwned" },
      },
      {
        path: "/api/share/update-settings",
        body: { shareId, adminDeviceId: "dev-alice", escalateToDqThreshold: 2 },
      },
      {
        path: "/api/share/update-role",
        body: { shareId, adminDeviceId: "dev-alice", targetDeviceId: "dev-bob", role: "admin" },
      },
      {
        path: "/api/share/transfer-admin",
        body: { shareId, adminDeviceId: "dev-alice", newAdminDeviceId: "dev-bob" },
      },
      {
        path: "/api/share/close",
        body: { shareId, adminDeviceId: "dev-alice" },
      },
    ];
    for (const attack of adminAttacks) {
      const res = await app.request(attack.path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
        body: JSON.stringify(attack.body),
      });
      assert.strictEqual(res.status, 403, `${attack.path} must reject spoofed adminDeviceId`);

      // No token at all -> 401
      const noTokRes = await app.request(attack.path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(attack.body),
      });
      assert.strictEqual(noTokRes.status, 401, `${attack.path} must require token`);
    }

    // Bob cannot rename Carol without adminDeviceId either -> 403
    const renameOther = await app.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ shareId, deviceId: "dev-carol", refereeName: "Hijacked" }),
    });
    assert.strictEqual(renameOther.status, 403);

    // Bob cannot leave on behalf of Carol -> 403
    const leaveOther = await app.request("/api/share/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ shareId, deviceId: "dev-carol" }),
    });
    assert.strictEqual(leaveOther.status, 403);

    // Bob/outsider cannot rejoin using Alice's deviceId to steal or overwrite admin token -> 403
    const hijackJoinNoTok = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shareId, deviceId: "dev-alice", refereeName: "Fake Alice" }),
    });
    assert.strictEqual(hijackJoinNoTok.status, 403);

    const hijackJoinBobTok = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ shareId, deviceId: "dev-alice", refereeName: "Fake Alice" }),
    });
    assert.strictEqual(hijackJoinBobTok.status, 403);

    // Outsider cannot hijack /api/share/create isExisting by guessing SKU + adminDeviceId -> 409 without session
    const hijackCreate = await app.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-IMP",
        adminDeviceId: "dev-alice",
        adminRefereeName: "Fake Alice",
      }),
    });
    assert.strictEqual(hijackCreate.status, 409);
    const hijackCreateJson = await hijackCreate.json();
    assert.strictEqual(hijackCreateJson.session, undefined);
    assert.strictEqual(hijackCreateJson.sessionToken, undefined);

    // Verify Carol's token is still valid and untouched
    assert.strictEqual(
      (
        await app.request(`/api/share/status?shareId=${shareId}&deviceId=dev-carol`, {
          headers: { Authorization: `Bearer ${carolToken}` },
        })
      ).status,
      200
    );

    // Verify Alice's token is still valid and untouched
    const aliceRejoin = await app.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ shareId, deviceId: "dev-alice", refereeName: "Alice Verified" }),
    });
    assert.strictEqual(aliceRejoin.status, 200);
    const aliceRejoinJson = await aliceRejoin.json();
    assert.strictEqual(aliceRejoinJson.sessionToken, aliceToken);
  });

  it("supports two-phase migration from compat mode to strict mode without breaking token-aware clients", async () => {
    const storage = new LocalSqliteAdapter(":memory:");
    await storage.init();

    // Phase 1: default mode is compat
    const compatApp = createSyncApp(storage, storage);

    const createJson = await (
      await compatApp.request("/api/share/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku: "RE-VRC-26-MIG",
          adminDeviceId: "dev-alice",
          adminRefereeName: "Alice",
        }),
      })
    ).json();
    const shareId = createJson.session.id as string;
    const aliceToken = createJson.sessionToken as string;

    const bobJoinJson = await (
      await compatApp.request("/api/share/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shareId, deviceId: "dev-bob", refereeName: "Bob" }),
      })
    ).json();
    const bobToken = bobJoinJson.sessionToken as string;

    // Even in compat mode, GET /api/share/status blocks outsiders & omits session payload
    const outsiderStatus = await compatApp.request(
      `/api/share/status?shareId=${shareId}&deviceId=dev-outsider`
    );
    assert.strictEqual(outsiderStatus.status, 403);
    const outsiderStatusJson = await outsiderStatus.json();
    assert.strictEqual(outsiderStatusJson.isParticipant, false);
    assert.strictEqual(outsiderStatusJson.session, undefined);

    // Invalid supplied token is still rejected even in compat mode (never downgraded)
    const badTokStatus = await compatApp.request(
      `/api/share/status?shareId=${shareId}&deviceId=dev-alice`,
      { headers: { Authorization: "Bearer invalid-tok" } }
    );
    assert.strictEqual(badTokStatus.status, 401);

    // Legacy client omitting token works in compat mode and gets X-Share-Auth-Mode: compat
    const legacyStatus = await compatApp.request(
      `/api/share/status?shareId=${shareId}&deviceId=dev-bob`
    );
    assert.strictEqual(legacyStatus.status, 200);
    assert.strictEqual(legacyStatus.headers.get("X-Share-Auth-Mode"), "compat");

    const legacyRename = await compatApp.request("/api/share/update-name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shareId, deviceId: "dev-bob", refereeName: "Bob Legacy" }),
    });
    assert.strictEqual(legacyRename.status, 200);
    assert.strictEqual(legacyRename.headers.get("X-Share-Auth-Mode"), "compat");

    // Existing participant rejoin & create isExisting without token in compat NEVER mint/return sessionToken
    const legacyRejoin = await compatApp.request("/api/share/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shareId, deviceId: "dev-alice", refereeName: "Alice Legacy" }),
    });
    assert.strictEqual(legacyRejoin.status, 200);
    assert.strictEqual(legacyRejoin.headers.get("X-Share-Auth-Mode"), "compat");
    assert.strictEqual((await legacyRejoin.json()).sessionToken, undefined);

    const legacyCreateExisting = await compatApp.request("/api/share/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sku: "RE-VRC-26-MIG",
        adminDeviceId: "dev-alice",
        adminRefereeName: "Alice Legacy",
      }),
    });
    assert.strictEqual(legacyCreateExisting.status, 200);
    assert.strictEqual(legacyCreateExisting.headers.get("X-Share-Auth-Mode"), "compat");
    assert.strictEqual((await legacyCreateExisting.json()).sessionToken, undefined);

    // Phase 2: switch to strict mode — legacy calls fail with 401, tokens minted during compat keep working!
    const strictApp = createSyncApp(storage, storage, { shareAuthMode: "strict" });

    assert.strictEqual(
      (await strictApp.request(`/api/share/status?shareId=${shareId}&deviceId=dev-bob`)).status,
      401
    );

    const aliceStrictStatus = await strictApp.request(
      `/api/share/status?shareId=${shareId}&deviceId=dev-alice`,
      { headers: { Authorization: `Bearer ${aliceToken}` } }
    );
    assert.strictEqual(aliceStrictStatus.status, 200);
    assert.strictEqual(aliceStrictStatus.headers.get("X-Share-Auth-Mode"), null);

    const bobStrictStatus = await strictApp.request(
      `/api/share/status?shareId=${shareId}&deviceId=dev-bob`,
      { headers: { Authorization: `Bearer ${bobToken}` } }
    );
    assert.strictEqual(bobStrictStatus.status, 200);

    // Admin can still kick Bob using token minted during compat mode
    const strictKick = await strictApp.request("/api/share/remove-participant", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ shareId, targetDeviceId: "dev-bob" }),
    });
    assert.strictEqual(strictKick.status, 200);
  });
});
