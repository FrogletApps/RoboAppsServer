import { describe, it } from "node:test";
import assert from "node:assert";
import { LocalSqliteAdapter } from "../src/adapters/local-sqlite.js";
import type { IncidentNoteRecord } from "../src/core/types.js";

describe("LocalSqliteAdapter", () => {
  it("should successfully apply note changes in a transaction", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const sampleNote: IncidentNoteRecord = {
      id: "note-1",
      sku: "RE-VRC-23-1234",
      teamNumber: "1234A",
      ruleCodes: ["G1"],
      severity: "minor",
      notes: "First note",
      refereeName: "Ref 1",
      deviceId: "dev-1",
      createdAt: 1000,
      updatedAt: 1000,
      isDeleted: false,
      version: 0,
    };

    const result = await adapter.applyNoteChanges("RE-VRC-23-1234", [sampleNote]);
    assert.strictEqual(result.latestVersion, 1);

    const notes = await adapter.getNotesSince("RE-VRC-23-1234", 0);
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(notes[0].id, "note-1");
    assert.strictEqual(notes[0].version, 1);
  });

  it("should rollback transaction and rethrow when an error occurs during applyNoteChanges", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const sampleNote: IncidentNoteRecord = {
      id: "note-err-1",
      sku: "RE-VRC-23-1234",
      teamNumber: "1234B",
      ruleCodes: ["G2"],
      severity: "major",
      notes: "Note that should rollback",
      refereeName: "Ref 2",
      deviceId: "dev-2",
      createdAt: 2000,
      updatedAt: 2000,
      isDeleted: false,
      version: 0,
    };

    const db = (adapter as any).db;
    const originalExec = db.exec.bind(db);
    const execCalls: string[] = [];

    db.exec = (sql: string) => {
      execCalls.push(sql);
      if (sql.includes("COMMIT")) {
        throw new Error("Simulated DB error on COMMIT");
      }
      return originalExec(sql);
    };

    await assert.rejects(
      async () => {
        await adapter.applyNoteChanges("RE-VRC-23-1234", [sampleNote]);
      },
      {
        name: "Error",
        message: "Simulated DB error on COMMIT",
      }
    );

    // Verify SQL exec sequence included BEGIN, COMMIT, and ROLLBACK
    assert.ok(execCalls.includes("BEGIN;"));
    assert.ok(execCalls.includes("COMMIT;"));
    assert.ok(execCalls.includes("ROLLBACK;"));

    // Restore original exec method to query DB
    db.exec = originalExec;

    // Verify notes were rolled back and not saved
    const notes = await adapter.getNotesSince("RE-VRC-23-1234", 0);
    assert.strictEqual(notes.length, 0);
  });

  it("should rollback transaction and rethrow when an error occurs during removeParticipant session deletion", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const sku = "RE-VRC-23-1234";
    const shareId = "share-session-1";
    const deviceId = "dev-1";

    // Create share session
    await adapter.createShareSession({
      id: shareId,
      sku,
      adminDeviceId: deviceId,
      adminRefereeName: "Ref 1",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [
        {
          deviceId,
          refereeName: "Ref 1",
          joinedAt: 1000,
        },
      ],
    });

    // Add a note
    await adapter.applyNoteChanges(sku, [
      {
        id: "note-1",
        sku,
        teamNumber: "1234A",
        ruleCodes: ["G1"],
        severity: "minor",
        notes: "Test note",
        refereeName: "Ref 1",
        deviceId,
        createdAt: 1000,
        updatedAt: 1000,
        isDeleted: false,
        version: 0,
      },
    ]);

    const db = (adapter as any).db;
    const originalExec = db.exec.bind(db);
    const execCalls: string[] = [];

    db.exec = (sql: string) => {
      execCalls.push(sql);
      if (sql.includes("COMMIT")) {
        throw new Error("Simulated DB error on COMMIT during removeParticipant");
      }
      return originalExec(sql);
    };

    await assert.rejects(
      async () => {
        await adapter.removeParticipant(shareId, deviceId);
      },
      {
        name: "Error",
        message: "Simulated DB error on COMMIT during removeParticipant",
      }
    );

    // Verify SQL exec sequence included BEGIN, COMMIT, and ROLLBACK
    assert.ok(execCalls.includes("BEGIN;"));
    assert.ok(execCalls.includes("COMMIT;"));
    assert.ok(execCalls.includes("ROLLBACK;"));

    // Restore original exec method to query DB
    db.exec = originalExec;

    // Verify share session and notes were rolled back and still exist
    const session = await adapter.getShareSession(shareId);
    assert.notStrictEqual(session, null);
    assert.strictEqual(session?.id, shareId);

    const notes = await adapter.getNotesSince(sku, 0);
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(notes[0].id, "note-1");
  });

  it("should handle deviceId with LIKE wildcard characters safely in updateParticipantName", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const targetDeviceId = "dev%123_test\\1";
    const otherDeviceId = "devX123YtestZ1";

    await adapter.createShareSession({
      id: "share-wildcard-1",
      sku: "RE-VRC-23-1000",
      adminDeviceId: targetDeviceId,
      adminRefereeName: "Ref Wildcard",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [
        {
          deviceId: targetDeviceId,
          refereeName: "Ref Wildcard",
          joinedAt: 1000,
        },
      ],
    });

    await adapter.createShareSession({
      id: "share-wildcard-2",
      sku: "RE-VRC-23-1000",
      adminDeviceId: otherDeviceId,
      adminRefereeName: "Ref Other",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [
        {
          deviceId: otherDeviceId,
          refereeName: "Ref Other",
          joinedAt: 1000,
        },
      ],
    });

    const updatedSessions = await adapter.updateParticipantName(targetDeviceId, "Ref Wildcard Updated");
    assert.strictEqual(updatedSessions.length, 1);
    assert.strictEqual(updatedSessions[0].id, "share-wildcard-1");
    assert.strictEqual(updatedSessions[0].adminRefereeName, "Ref Wildcard Updated");

    // Ensure session 2 was unaffected
    const session2 = await adapter.getShareSession("share-wildcard-2");
    assert.strictEqual(session2?.adminRefereeName, "Ref Other");
  });

  it("should isolate notes by shareId, block cross-session overwrites, and only purge the closed session's notes", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const sku = "RE-VRC-23-1234";
    await adapter.createShareSession({
      id: "SHR_A1",
      sku,
      adminDeviceId: "dev-alice",
      adminRefereeName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [{ deviceId: "dev-alice", refereeName: "Alice", role: "admin", joinedAt: 1000 }],
    });
    await adapter.createShareSession({
      id: "SHR_B2",
      sku,
      adminDeviceId: "dev-bob",
      adminRefereeName: "Bob",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [{ deviceId: "dev-bob", refereeName: "Bob", role: "admin", joinedAt: 1000 }],
    });

    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "shared-uuid-1",
          sku,
          teamNumber: "1114A",
          ruleCodes: ["<G1>"],
          severity: "major",
          notes: "Alice note",
          refereeName: "Alice",
          deviceId: "dev-alice",
          createdAt: 1000,
          updatedAt: 1000,
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_A1"
    );

    // Bob pushes a note into SHR_B2 AND tries to overwrite Alice's note ID
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "bob-note-1",
          sku,
          teamNumber: "2056A",
          ruleCodes: ["<G2>"],
          severity: "minor",
          notes: "Bob note",
          refereeName: "Bob",
          deviceId: "dev-bob",
          createdAt: 1100,
          updatedAt: 1100,
          isDeleted: false,
          version: 0,
        },
        {
          id: "shared-uuid-1",
          sku,
          teamNumber: "1114A",
          ruleCodes: ["<G1>"],
          severity: "minor",
          notes: "Bob attempted overwrite",
          refereeName: "Bob",
          deviceId: "dev-bob",
          createdAt: 1000,
          updatedAt: 9999,
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_B2"
    );

    const aliceNotes = await adapter.getNotesSince(sku, 0, "SHR_A1");
    assert.strictEqual(aliceNotes.length, 1);
    assert.strictEqual(aliceNotes[0].notes, "Alice note");

    const bobNotes = await adapter.getNotesSince(sku, 0, "SHR_B2");
    assert.strictEqual(bobNotes.length, 1);
    assert.strictEqual(bobNotes[0].id, "bob-note-1");

    // Bob closes SHR_B2 -> only SHR_B2 notes are purged, Alice's notes in SHR_A1 remain intact
    const leaveBob = await adapter.removeParticipant("SHR_B2", "dev-bob");
    assert.strictEqual(leaveBob.deleted, true);

    const aliceNotesAfter = await adapter.getNotesSince(sku, 0, "SHR_A1");
    assert.strictEqual(aliceNotesAfter.length, 1);
    assert.strictEqual(aliceNotesAfter[0].notes, "Alice note");

    const bobNotesAfter = await adapter.getNotesSince(sku, 0, "SHR_B2");
    assert.strictEqual(bobNotesAfter.length, 0);
  });

  it("should migrate an existing notes table missing shareId column idempotently", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    const db = (adapter as any).db;
    // Simulate legacy schema before shareId column was added
    db.exec(`
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        sku TEXT NOT NULL,
        teamNumber TEXT NOT NULL,
        matchId TEXT,
        ruleCodes TEXT NOT NULL,
        severity TEXT NOT NULL,
        notes TEXT NOT NULL,
        refereeName TEXT NOT NULL,
        deviceId TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        isDeleted INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL
      );
    `);

    await adapter.init();
    // Second init must remain idempotent
    await adapter.init();

    const cols = db.prepare("PRAGMA table_info(notes)").all() as { name: string }[];
    assert.ok(cols.some((c) => c.name === "shareId"));
  });

  it("should touch session activity and purge only expired sessions with their notes and photos", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const sku = "RE-VRC-26-2000";
    const oldTs = 1000;
    const cutoffTs = 5000;
    const activeTs = 6000;

    await adapter.createShareSession({
      id: "EXP_S1",
      sku,
      adminDeviceId: "dev-exp",
      adminRefereeName: "Expired Admin",
      createdAt: oldTs,
      updatedAt: oldTs,
      participants: [{ deviceId: "dev-exp", refereeName: "Expired Admin", role: "admin", joinedAt: oldTs }],
    });
    await adapter.createShareSession({
      id: "ACT_S2",
      sku,
      adminDeviceId: "dev-act",
      adminRefereeName: "Active Admin",
      createdAt: oldTs,
      updatedAt: oldTs,
      participants: [{ deviceId: "dev-act", refereeName: "Active Admin", role: "admin", joinedAt: oldTs }],
    });

    // touchShareSession bumps ACT_S2 forward monotonically and ignores older timestamps
    await adapter.touchShareSession("ACT_S2", activeTs);
    await adapter.touchShareSession("ACT_S2", 2000);
    assert.strictEqual((await adapter.getShareSession("ACT_S2"))?.updatedAt, activeTs);

    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "exp-note",
          sku,
          teamNumber: "100A",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Should be purged",
          refereeName: "Expired Admin",
          deviceId: "dev-exp",
          createdAt: oldTs,
          updatedAt: oldTs,
          isDeleted: false,
          version: 0,
        },
      ],
      "EXP_S1"
    );
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "act-note",
          sku,
          teamNumber: "200B",
          ruleCodes: ["G2"],
          severity: "major",
          notes: "Must remain",
          refereeName: "Active Admin",
          deviceId: "dev-act",
          createdAt: activeTs,
          updatedAt: activeTs,
          isDeleted: false,
          version: 0,
        },
      ],
      "ACT_S2"
    );

    await adapter.put("photos/EXP_S1/p1.jpg", new Uint8Array([1, 2, 3]), "image/jpeg");
    await adapter.savePhotoMeta({
      id: "p1",
      noteId: "exp-note",
      sku,
      shareId: "EXP_S1",
      deviceId: "dev-exp",
      mimeType: "image/jpeg",
      sizeBytes: 3,
      createdAt: oldTs,
      objectKey: "photos/EXP_S1/p1.jpg",
    });
    await adapter.put("photos/ACT_S2/p2.jpg", new Uint8Array([4, 5, 6]), "image/jpeg");
    await adapter.savePhotoMeta({
      id: "p2",
      noteId: "act-note",
      sku,
      shareId: "ACT_S2",
      deviceId: "dev-act",
      mimeType: "image/jpeg",
      sizeBytes: 3,
      createdAt: activeTs,
      objectKey: "photos/ACT_S2/p2.jpg",
    });

    const result = await adapter.purgeExpiredSessions(cutoffTs);
    assert.deepStrictEqual(result.purgedSessionIds, ["EXP_S1"]);
    assert.deepStrictEqual(result.deletedPhotoKeys, ["photos/EXP_S1/p1.jpg"]);

    assert.strictEqual(await adapter.getShareSession("EXP_S1"), null);
    assert.ok(await adapter.getShareSession("ACT_S2"));
    assert.strictEqual((await adapter.getNotesSince(sku, 0, "EXP_S1")).length, 0);
    assert.strictEqual((await adapter.getNotesSince(sku, 0, "ACT_S2")).length, 1);
    assert.strictEqual(await adapter.get("photos/EXP_S1/p1.jpg"), null);
    assert.ok(await adapter.get("photos/ACT_S2/p2.jpg"));
  });

  it("should rollback transaction if purgeExpiredSessions fails mid-purge", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();
    await adapter.createShareSession({
      id: "EXP_RB",
      sku: "RE-VRC-26-3000",
      adminDeviceId: "dev-1",
      adminRefereeName: "Ref 1",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [{ deviceId: "dev-1", refereeName: "Ref 1", role: "admin", joinedAt: 1000 }],
    });

    const db = (adapter as any).db;
    const originalExec = db.exec.bind(db);
    db.exec = (sql: string) => {
      if (sql.includes("COMMIT")) {
        throw new Error("Simulated COMMIT failure");
      }
      return originalExec(sql);
    };

    await assert.rejects(() => adapter.purgeExpiredSessions(5000), { message: "Simulated COMMIT failure" });
    db.exec = originalExec;
    assert.ok(await adapter.getShareSession("EXP_RB"));
  });
});
