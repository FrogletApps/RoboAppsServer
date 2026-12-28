import { describe, it } from "node:test";
import assert from "node:assert";
import { LocalSqliteAdapter } from "../src/adapters/local-sqlite.js";
import type { IncidentNoteRecord } from "../src/core/types.js";
import { ShareIdCollisionError, isShareIdCollisionError } from "../src/core/types.js";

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
    assert.ok(cols.some((c) => c.name === "editHistory"));
    assert.ok(cols.some((c) => c.name === "photoIds"));
    assert.ok(cols.some((c) => c.name === "reports"));
    assert.ok(cols.some((c) => c.name === "forJudges"));
  });

  it("should persist and toggle forJudges flag and preserve it when omitted by legacy clients", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const sku = "RE-VRC-26-4001";
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "judge-note-1",
          sku,
          teamNumber: "1114A",
          ruleCodes: ["G1"],
          severity: "general",
          notes: "Great sportsmanship",
          refereeName: "Ref A",
          deviceId: "dev-a",
          createdAt: 1000,
          updatedAt: 1000,
          forJudges: true,
          isDeleted: false,
          version: 0,
        },
        {
          id: "judge-note-2",
          sku,
          teamNumber: "2056A",
          ruleCodes: ["G2"],
          severity: "minor",
          notes: "Default flag note",
          refereeName: "Ref A",
          deviceId: "dev-a",
          createdAt: 1001,
          updatedAt: 1001,
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_J1"
    );

    const initial = await adapter.getNotesSince(sku, 0, "SHR_J1");
    assert.strictEqual(initial.length, 2);
    assert.strictEqual(initial.find((n) => n.id === "judge-note-1")?.forJudges, true);
    assert.strictEqual(initial.find((n) => n.id === "judge-note-2")?.forJudges, false);

    // Legacy client updates judge-note-1 without sending forJudges -> existing true is preserved
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "judge-note-1",
          sku,
          teamNumber: "1114A",
          ruleCodes: ["G1"],
          severity: "general",
          notes: "Great sportsmanship (updated by legacy client)",
          refereeName: "Ref A",
          deviceId: "dev-a",
          createdAt: 1000,
          updatedAt: 2000,
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_J1"
    );
    const afterLegacy = await adapter.getNotesSince(sku, 2, "SHR_J1");
    assert.strictEqual(afterLegacy.length, 1);
    assert.strictEqual(afterLegacy[0].forJudges, true);

    // Explicit toggle back to false
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "judge-note-1",
          sku,
          teamNumber: "1114A",
          ruleCodes: ["G1"],
          severity: "general",
          notes: "Great sportsmanship (unflagged)",
          refereeName: "Ref A",
          deviceId: "dev-a",
          createdAt: 1000,
          updatedAt: 3000,
          forJudges: false,
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_J1"
    );
    const afterToggle = await adapter.getNotesSince(sku, 3, "SHR_J1");
    assert.strictEqual(afterToggle.length, 1);
    assert.strictEqual(afterToggle[0].forJudges, false);
  });

  it("should persist, merge concurrent reports, and preserve newer edits when older reports arrive", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const sku = "RE-VRC-26-4002";
    // 1. Alice creates a note
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "rep-note-1",
          sku,
          teamNumber: "9999A",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Initial text",
          refereeName: "Alice",
          deviceId: "dev-alice",
          createdAt: 1000,
          updatedAt: 1000,
          forJudges: false,
          reports: [],
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_R1"
    );

    // 2. Bob reports the note at t=2000
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "rep-note-1",
          sku,
          teamNumber: "9999A",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Initial text",
          refereeName: "Alice",
          deviceId: "dev-alice",
          createdAt: 1000,
          updatedAt: 2000,
          forJudges: false,
          reports: [{ reportedBy: "Bob", reportedByDeviceId: "dev-bob", reportedAt: 2000 }],
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_R1"
    );

    // 3. Alice concurrently edits note at t=2500 with empty reports & forJudges=true -> Bob's report must be preserved
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "rep-note-1",
          sku,
          teamNumber: "9999A",
          ruleCodes: ["G1"],
          severity: "major",
          notes: "Edited by Alice",
          refereeName: "Alice",
          deviceId: "dev-alice",
          createdAt: 1000,
          updatedAt: 2500,
          forJudges: true,
          reports: [],
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_R1"
    );

    const afterEdit = await adapter.getNotesSince(sku, 2, "SHR_R1");
    assert.strictEqual(afterEdit.length, 1);
    assert.strictEqual(afterEdit[0].notes, "Edited by Alice");
    assert.strictEqual(afterEdit[0].forJudges, true);
    assert.deepStrictEqual(afterEdit[0].reports, [
      { reportedBy: "Bob", reportedByDeviceId: "dev-bob", reportedAt: 2000 },
    ]);

    // 4. Carol concurrently reports with older updatedAt=2100 and stale note text -> report merges & version bumps without reverting Alice's edit
    const carolPush = await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "rep-note-1",
          sku,
          teamNumber: "9999A",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Initial text",
          refereeName: "Alice",
          deviceId: "dev-alice",
          createdAt: 1000,
          updatedAt: 2100,
          forJudges: false,
          reports: [{ reportedBy: "Carol", reportedByDeviceId: "dev-carol", reportedAt: 2100 }],
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_R1"
    );
    assert.strictEqual(carolPush.latestVersion, 4);

    const afterCarol = await adapter.getNotesSince(sku, 3, "SHR_R1");
    assert.strictEqual(afterCarol.length, 1);
    assert.strictEqual(afterCarol[0].notes, "Edited by Alice");
    assert.strictEqual(afterCarol[0].forJudges, true);
    assert.deepStrictEqual(afterCarol[0].reports, [
      { reportedBy: "Bob", reportedByDeviceId: "dev-bob", reportedAt: 2000 },
      { reportedBy: "Carol", reportedByDeviceId: "dev-carol", reportedAt: 2100 },
    ]);

    // 5. Intruder in another session cannot inject a report into SHR_R1's note
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "rep-note-1",
          sku,
          teamNumber: "9999A",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Tampered",
          refereeName: "Intruder",
          deviceId: "dev-intruder",
          createdAt: 1000,
          updatedAt: 9999,
          forJudges: false,
          reports: [{ reportedBy: "Intruder", reportedByDeviceId: "dev-intruder", reportedAt: 9999 }],
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_OTHER"
    );

    const afterIntruder = await adapter.getNotesSince(sku, 0, "SHR_R1");
    assert.strictEqual(afterIntruder.length, 1);
    assert.strictEqual(afterIntruder[0].notes, "Edited by Alice");
    assert.strictEqual(afterIntruder[0].reports?.length, 2);
  });

  it("should persist, merge concurrent editHistory entries, and block cross-session injection", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const sku = "RE-VRC-26-4003";
    // 1. Alice creates a note with empty editHistory
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "hist-note-1",
          sku,
          teamNumber: "1114A",
          matchId: "Q1",
          ruleCodes: ["<G1>"],
          severity: "minor",
          notes: "Initial",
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
      "SHR_H1"
    );

    const edit1 = {
      editedBy: "Bob",
      editedByDeviceId: "dev-bob",
      editedAt: 2000,
      changes: { severity: { from: "minor", to: "major" } },
    };
    const edit2 = {
      editedBy: "Alice",
      editedByDeviceId: "dev-alice",
      editedAt: 2500,
      changes: {
        notes: { from: "Initial", to: "Alice latest edit" },
        forJudges: { from: false, to: true },
      },
    };
    const edit3Older = {
      editedBy: "Carol",
      editedByDeviceId: "dev-carol",
      editedAt: 2100,
      changes: { matchId: { from: "Q1", to: "Q2" } },
    };

    // 2. Bob edits at t=2000
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "hist-note-1",
          sku,
          teamNumber: "1114A",
          matchId: "Q1",
          ruleCodes: ["<G1>"],
          severity: "major",
          notes: "Initial",
          refereeName: "Alice",
          deviceId: "dev-alice",
          createdAt: 1000,
          updatedAt: 2000,
          editHistory: [edit1],
          forJudges: false,
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_H1"
    );

    // 3. Alice concurrently edits at t=2500 with only her edit -> Bob's edit1 must be preserved
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "hist-note-1",
          sku,
          teamNumber: "1114A",
          matchId: "Q1",
          ruleCodes: ["<G1>"],
          severity: "major",
          notes: "Alice latest edit",
          refereeName: "Alice",
          deviceId: "dev-alice",
          createdAt: 1000,
          updatedAt: 2500,
          editHistory: [edit2],
          forJudges: true,
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_H1"
    );

    // 4. Carol pushes stale note (updatedAt=2100) with a new editHistory entry -> merges without reverting Alice's text/forJudges
    const carolRes = await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "hist-note-1",
          sku,
          teamNumber: "1114A",
          matchId: "Q2",
          ruleCodes: ["<G1>"],
          severity: "minor",
          notes: "Stale Carol text",
          refereeName: "Alice",
          deviceId: "dev-alice",
          createdAt: 1000,
          updatedAt: 2100,
          editHistory: [edit3Older],
          forJudges: false,
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_H1"
    );
    assert.strictEqual(carolRes.latestVersion, 4);

    const afterCarol = await adapter.getNotesSince(sku, 3, "SHR_H1");
    assert.strictEqual(afterCarol.length, 1);
    assert.strictEqual(afterCarol[0].notes, "Alice latest edit");
    assert.strictEqual(afterCarol[0].forJudges, true);
    assert.deepStrictEqual(afterCarol[0].editHistory, [edit1, edit3Older, edit2]);

    // 5. Intruder in another session cannot inject editHistory into SHR_H1
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "hist-note-1",
          sku,
          teamNumber: "1114A",
          matchId: "Q1",
          ruleCodes: ["<G1>"],
          severity: "minor",
          notes: "Tampered",
          refereeName: "Intruder",
          deviceId: "dev-intruder",
          createdAt: 1000,
          updatedAt: 9999,
          editHistory: [
            {
              editedBy: "Intruder",
              editedByDeviceId: "dev-intruder",
              editedAt: 9999,
              changes: { notes: { from: "a", to: "b" } },
            },
          ],
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR_INTRUDER"
    );

    const finalNotes = await adapter.getNotesSince(sku, 0, "SHR_H1");
    assert.strictEqual(finalNotes.length, 1);
    assert.strictEqual(finalNotes[0].notes, "Alice latest edit");
    assert.strictEqual(finalNotes[0].editHistory?.length, 3);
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

  it("should migrate share_sessions missing escalateToDqThreshold and persist/update threshold including 0", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    const db = (adapter as any).db;
    // Simulate legacy share_sessions table without escalateToDqThreshold column
    db.exec(`
      CREATE TABLE share_sessions (
        id TEXT PRIMARY KEY,
        sku TEXT NOT NULL,
        adminDeviceId TEXT NOT NULL,
        adminRefereeName TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        participantsJson TEXT NOT NULL
      );
      INSERT INTO share_sessions (id, sku, adminDeviceId, adminRefereeName, createdAt, updatedAt, participantsJson)
      VALUES ('LEGACY1', 'RE-VRC-26-LEG', 'dev-1', 'Ref 1', 1000, 1000, '[{"deviceId":"dev-1","refereeName":"Ref 1","role":"admin","joinedAt":1000}]');
    `);

    await adapter.init();

    const legacy = await adapter.getShareSession("LEGACY1");
    assert.ok(legacy);
    assert.strictEqual(legacy.escalateToDqThreshold, undefined);
    assert.strictEqual("escalateToDqThreshold" in legacy, false);

    // Create with explicit threshold 0 (Off)
    await adapter.createShareSession({
      id: "DQ_ZERO",
      sku: "RE-VRC-26-DQ",
      adminDeviceId: "dev-1",
      adminRefereeName: "Ref 1",
      createdAt: 2000,
      updatedAt: 2000,
      escalateToDqThreshold: 0,
      participants: [{ deviceId: "dev-1", refereeName: "Ref 1", role: "admin", joinedAt: 2000 }],
    });
    const zeroSession = await adapter.getShareSession("DQ_ZERO");
    assert.strictEqual(zeroSession?.escalateToDqThreshold, 0);

    // Create without threshold
    await adapter.createShareSession({
      id: "DQ_NONE",
      sku: "RE-VRC-26-DQ",
      adminDeviceId: "dev-2",
      adminRefereeName: "Ref 2",
      createdAt: 2000,
      updatedAt: 2000,
      participants: [{ deviceId: "dev-2", refereeName: "Ref 2", role: "admin", joinedAt: 2000 }],
    });
    const noneSession = await adapter.getShareSession("DQ_NONE");
    assert.strictEqual(noneSession?.escalateToDqThreshold, undefined);

    // Update settings to 5 then 0
    const updated5 = await adapter.updateShareSettings("LEGACY1", { escalateToDqThreshold: 5 });
    assert.strictEqual(updated5?.escalateToDqThreshold, 5);
    assert.strictEqual((await adapter.getShareSession("LEGACY1"))?.escalateToDqThreshold, 5);

    const updated0 = await adapter.updateShareSettings("LEGACY1", { escalateToDqThreshold: 0 });
    assert.strictEqual(updated0?.escalateToDqThreshold, 0);
    assert.strictEqual((await adapter.getShareSession("LEGACY1"))?.escalateToDqThreshold, 0);

    assert.strictEqual(await adapter.updateShareSettings("MISSING", { escalateToDqThreshold: 4 }), null);
  });

  it("should support multi-admin promote/demote, primary rollover, leave rules, and rejoin role preservation", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const sku = "RE-VRC-26-MULTI";
    await adapter.createShareSession({
      id: "SQLADM1",
      sku,
      adminDeviceId: "dev-alice",
      adminRefereeName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [
        { deviceId: "dev-alice", refereeName: "Alice", role: "admin", joinedAt: 1000 },
        { deviceId: "dev-bob", refereeName: "Bob", role: "member", joinedAt: 2000 },
        { deviceId: "dev-carol", refereeName: "Carol", role: "member", joinedAt: 3000 },
      ],
    });

    // Missing session or participant returns null
    assert.strictEqual(await adapter.updateParticipantRole("MISSING", "dev-bob", "admin"), null);
    assert.strictEqual(await adapter.updateParticipantRole("SQLADM1", "dev-ghost", "admin"), null);

    // Last admin cannot be demoted
    await assert.rejects(
      () => adapter.updateParticipantRole("SQLADM1", "dev-alice", "member"),
      { message: "CANNOT_DEMOTE_LAST_ADMIN" }
    );

    // Promote Carol then Bob (Bob has earlier joinedAt=2000)
    await adapter.updateParticipantRole("SQLADM1", "dev-carol", "admin");
    await adapter.updateParticipantRole("SQLADM1", "dev-bob", "admin");

    // Rejoin Bob with role:"member" -> preserves admin role in SQLite
    const rejoined = await adapter.addParticipant("SQLADM1", {
      deviceId: "dev-bob",
      refereeName: "Bob Updated",
      role: "member",
      joinedAt: 2000,
    });
    assert.strictEqual(
      rejoined?.participants.find((p) => p.deviceId === "dev-bob")?.role,
      "admin"
    );
    assert.strictEqual(
      (await adapter.getShareSession("SQLADM1"))?.participants.find((p) => p.deviceId === "dev-bob")?.role,
      "admin"
    );

    // Demote primary admin Alice -> rolls over to earliest remaining admin (Bob)
    const afterDemoteAlice = await adapter.updateParticipantRole("SQLADM1", "dev-alice", "member");
    assert.strictEqual(afterDemoteAlice?.adminDeviceId, "dev-bob");
    assert.strictEqual(afterDemoteAlice?.adminRefereeName, "Bob Updated");

    // Verify persisted in SQLite
    const loadedAfterDemote = await adapter.getShareSession("SQLADM1");
    assert.strictEqual(loadedAfterDemote?.adminDeviceId, "dev-bob");
    assert.strictEqual(loadedAfterDemote?.adminRefereeName, "Bob Updated");

    // Primary admin Bob leaves while Carol (admin) and Alice (member) remain -> rolls over to Carol
    const bobLeave = await adapter.removeParticipant("SQLADM1", "dev-bob");
    assert.strictEqual(bobLeave.deleted, false);
    assert.strictEqual(bobLeave.session?.adminDeviceId, "dev-carol");
    assert.strictEqual(bobLeave.session?.adminRefereeName, "Carol");
    const loadedAfterBobLeave = await adapter.getShareSession("SQLADM1");
    assert.strictEqual(loadedAfterBobLeave?.adminDeviceId, "dev-carol");
    assert.strictEqual(loadedAfterBobLeave?.adminRefereeName, "Carol");

    // Carol is now last remaining admin while Alice (member) remains -> blocked
    await assert.rejects(
      () => adapter.removeParticipant("SQLADM1", "dev-carol"),
      { message: "ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS" }
    );

    // Alice leaves, then Carol leaves -> session, notes, and photos purged
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "multi-note-1",
          sku,
          teamNumber: "1234A",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Cleanup check",
          refereeName: "Carol",
          deviceId: "dev-carol",
          createdAt: 4000,
          updatedAt: 4000,
          isDeleted: false,
          version: 0,
        },
      ],
      "SQLADM1"
    );
    await adapter.put("photos/SQLADM1/p1.jpg", new Uint8Array([1, 2, 3]), "image/jpeg");
    await adapter.savePhotoMeta({
      id: "p1",
      noteId: "multi-note-1",
      sku,
      shareId: "SQLADM1",
      deviceId: "dev-carol",
      mimeType: "image/jpeg",
      sizeBytes: 3,
      createdAt: 4000,
      objectKey: "photos/SQLADM1/p1.jpg",
    });

    await adapter.removeParticipant("SQLADM1", "dev-alice");
    const finalLeave = await adapter.removeParticipant("SQLADM1", "dev-carol");
    assert.strictEqual(finalLeave.deleted, true);
    assert.deepStrictEqual(finalLeave.deletedPhotoKeys, ["photos/SQLADM1/p1.jpg"]);
    assert.strictEqual(await adapter.getShareSession("SQLADM1"), null);
    assert.strictEqual((await adapter.getNotesSince(sku, 0, "SQLADM1")).length, 0);
    assert.strictEqual(await adapter.get("photos/SQLADM1/p1.jpg"), null);
  });

  it("should handle legacy participants missing role when promoting and removing", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();
    await adapter.createShareSession({
      id: "SQLLEG1",
      sku: "RE-VRC-26-LEG2",
      adminDeviceId: "dev-legacy",
      adminRefereeName: "Legacy Host",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [
        { deviceId: "dev-legacy", refereeName: "Legacy Host", joinedAt: 1000 } as any,
        { deviceId: "dev-peer", refereeName: "Peer", joinedAt: 2000 } as any,
      ],
    });

    await assert.rejects(
      () => adapter.removeParticipant("SQLLEG1", "dev-legacy"),
      { message: "ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS" }
    );

    const promoted = await adapter.updateParticipantRole("SQLLEG1", "dev-peer", "admin");
    assert.strictEqual(
      promoted?.participants.find((p) => p.deviceId === "dev-legacy")?.role,
      "admin"
    );
    assert.strictEqual(
      promoted?.participants.find((p) => p.deviceId === "dev-peer")?.role,
      "admin"
    );

    const afterLeave = await adapter.removeParticipant("SQLLEG1", "dev-legacy");
    assert.strictEqual(afterLeave.deleted, false);
    assert.strictEqual(afterLeave.session?.adminDeviceId, "dev-peer");
    assert.strictEqual(afterLeave.session?.adminRefereeName, "Peer");
  });

  it("should transfer admin atomically and close share session with scoped cleanup and rollback", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const sku = "RE-VRC-26-15SQL";
    await adapter.createShareSession({
      id: "SQLXFER1",
      sku,
      adminDeviceId: "dev-alice",
      adminRefereeName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [
        { deviceId: "dev-alice", refereeName: "Alice", role: "admin", joinedAt: 1000 },
        { deviceId: "dev-bob", refereeName: "Bob", role: "member", joinedAt: 2000 },
      ],
    });
    await adapter.createShareSession({
      id: "SQLKEEP2",
      sku,
      adminDeviceId: "dev-eve",
      adminRefereeName: "Eve",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [
        { deviceId: "dev-eve", refereeName: "Eve", role: "admin", joinedAt: 1000 },
      ],
    });

    // Missing session / target / self-transfer
    assert.strictEqual(await adapter.transferAdmin("MISSING", "dev-alice", "dev-bob"), null);
    assert.strictEqual(await adapter.transferAdmin("SQLXFER1", "dev-alice", "dev-ghost"), null);
    await assert.rejects(
      () => adapter.transferAdmin("SQLXFER1", "dev-alice", "dev-alice"),
      { message: "CANNOT_TRANSFER_ADMIN_TO_SELF" }
    );

    // Valid transfer persists in SQLite
    const transferred = await adapter.transferAdmin("SQLXFER1", "dev-alice", "dev-bob");
    assert.strictEqual(transferred?.adminDeviceId, "dev-bob");
    assert.strictEqual(transferred?.adminRefereeName, "Bob");
    const loaded = await adapter.getShareSession("SQLXFER1");
    assert.strictEqual(loaded?.adminDeviceId, "dev-bob");
    assert.strictEqual(loaded?.participants.find((p) => p.deviceId === "dev-alice")?.role, "member");
    assert.strictEqual(loaded?.participants.find((p) => p.deviceId === "dev-bob")?.role, "admin");

    // Missing close returns deleted: false
    assert.deepStrictEqual(await adapter.closeShareSession("MISSING"), {
      deleted: false,
      deletedPhotoKeys: [],
    });

    // Seed notes and photo blobs for both sessions
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "n-xfer",
          sku,
          teamNumber: "100A",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Delete me",
          refereeName: "Bob",
          deviceId: "dev-bob",
          createdAt: 2000,
          updatedAt: 2000,
          isDeleted: false,
          version: 0,
        },
      ],
      "SQLXFER1"
    );
    await adapter.applyNoteChanges(
      sku,
      [
        {
          id: "n-keep",
          sku,
          teamNumber: "200B",
          ruleCodes: ["G2"],
          severity: "major",
          notes: "Keep me",
          refereeName: "Eve",
          deviceId: "dev-eve",
          createdAt: 2000,
          updatedAt: 2000,
          isDeleted: false,
          version: 0,
        },
      ],
      "SQLKEEP2"
    );
    await adapter.put("photos/SQLXFER1/p1.jpg", new Uint8Array([1, 2, 3]), "image/jpeg");
    await adapter.savePhotoMeta({
      id: "p1",
      noteId: "n-xfer",
      sku,
      shareId: "SQLXFER1",
      deviceId: "dev-bob",
      mimeType: "image/jpeg",
      sizeBytes: 3,
      createdAt: 2000,
      objectKey: "photos/SQLXFER1/p1.jpg",
    });

    // Rollback on COMMIT failure during closeShareSession
    const db = (adapter as any).db;
    const originalExec = db.exec.bind(db);
    db.exec = (sql: string) => {
      if (sql.includes("COMMIT")) {
        throw new Error("Simulated close COMMIT failure");
      }
      return originalExec(sql);
    };
    await assert.rejects(() => adapter.closeShareSession("SQLXFER1"), {
      message: "Simulated close COMMIT failure",
    });
    db.exec = originalExec;
    assert.ok(await adapter.getShareSession("SQLXFER1"));
    assert.strictEqual((await adapter.getNotesSince(sku, 0, "SQLXFER1")).length, 1);
    assert.ok(await adapter.get("photos/SQLXFER1/p1.jpg"));

    // Successful close deletes SQLXFER1 and its notes/photos while keeping SQLKEEP2 intact
    const closed = await adapter.closeShareSession("SQLXFER1");
    assert.strictEqual(closed.deleted, true);
    assert.deepStrictEqual(closed.deletedPhotoKeys, ["photos/SQLXFER1/p1.jpg"]);
    assert.strictEqual(await adapter.getShareSession("SQLXFER1"), null);
    assert.strictEqual((await adapter.getNotesSince(sku, 0, "SQLXFER1")).length, 0);
    assert.strictEqual(await adapter.get("photos/SQLXFER1/p1.jpg"), null);
    assert.ok(await adapter.getShareSession("SQLKEEP2"));
    assert.strictEqual((await adapter.getNotesSince(sku, 0, "SQLKEEP2")).length, 1);
  });

  it("should throw ShareIdCollisionError on duplicate id without overwriting existing session", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const originalSession = {
      id: "DUPID1",
      sku: "RE-VRC-26-1111",
      adminDeviceId: "dev-alice",
      adminRefereeName: "Alice",
      createdAt: 1000,
      updatedAt: 1500,
      escalateToDqThreshold: 3,
      participants: [
        { deviceId: "dev-alice", refereeName: "Alice", role: "admin" as const, joinedAt: 1000 },
        { deviceId: "dev-bob", refereeName: "Bob", role: "member" as const, joinedAt: 1200 },
      ],
    };
    await adapter.createShareSession(originalSession);

    await assert.rejects(
      () =>
        adapter.createShareSession({
          id: "DUPID1",
          sku: "RE-VRC-26-2222",
          adminDeviceId: "dev-charlie",
          adminRefereeName: "Charlie",
          createdAt: 2000,
          updatedAt: 2500,
          escalateToDqThreshold: 7,
          participants: [
            { deviceId: "dev-charlie", refereeName: "Charlie", role: "admin", joinedAt: 2000 },
          ],
        }),
      (err: unknown) => {
        assert.ok(err instanceof ShareIdCollisionError);
        assert.strictEqual(isShareIdCollisionError(err), true);
        assert.strictEqual(err.shareId, "DUPID1");
        return true;
      }
    );

    const preserved = await adapter.getShareSession("DUPID1");
    assert.deepStrictEqual(preserved, originalSession);
  });

  it("should not wrap non-collision constraint errors as ShareIdCollisionError", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    await assert.rejects(
      () =>
        adapter.createShareSession({
          id: "BADROW",
          sku: null as any,
          adminDeviceId: "dev-alice",
          adminRefereeName: "Alice",
          createdAt: 1000,
          updatedAt: 1000,
          participants: [{ deviceId: "dev-alice", refereeName: "Alice", role: "admin", joinedAt: 1000 }],
        }),
      (err: unknown) => {
        assert.strictEqual(isShareIdCollisionError(err), false);
        assert.ok(err instanceof Error);
        assert.match(err.message, /NOT NULL constraint failed/i);
        return true;
      }
    );
  });

  it("should look up sessions via getShareSessionsForDevice safely with LIKE wildcards and preserve tokenHash", async () => {
    const adapter = new LocalSqliteAdapter(":memory:");
    await adapter.init();

    const targetDeviceId = "dev%tok_1\\x";
    const otherDeviceId = "devXtokY1Zx";

    await adapter.createShareSession({
      id: "TOK_S1",
      sku: "RE-VRC-26-TOK1",
      adminDeviceId: targetDeviceId,
      adminRefereeName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [
        {
          deviceId: targetDeviceId,
          refereeName: "Alice",
          role: "admin",
          joinedAt: 1000,
          tokenHash: "hash-alice",
        },
        {
          deviceId: "dev-bob",
          refereeName: "Bob",
          role: "member",
          joinedAt: 1100,
          tokenHash: "hash-bob",
        },
      ],
    });
    await adapter.createShareSession({
      id: "TOK_S2",
      sku: "RE-VRC-26-TOK2",
      adminDeviceId: otherDeviceId,
      adminRefereeName: "Other",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [
        {
          deviceId: otherDeviceId,
          refereeName: "Other",
          role: "admin",
          joinedAt: 1000,
          tokenHash: "hash-other",
        },
      ],
    });

    const found = await adapter.getShareSessionsForDevice(targetDeviceId);
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].id, "TOK_S1");

    // addParticipant without tokenHash preserves existing hash
    const afterRejoin = await adapter.addParticipant("TOK_S1", {
      deviceId: targetDeviceId,
      refereeName: "Alice Updated",
      role: "admin",
      joinedAt: 1200,
    });
    assert.strictEqual(
      afterRejoin?.participants.find((p) => p.deviceId === targetDeviceId)?.tokenHash,
      "hash-alice"
    );

    // updateParticipantName preserves tokenHash
    const renamed = await adapter.updateParticipantName(targetDeviceId, "Alice Final", "TOK_S1");
    assert.strictEqual(
      renamed[0].participants.find((p) => p.deviceId === targetDeviceId)?.tokenHash,
      "hash-alice"
    );

    // updateParticipantRole preserves tokenHash
    const promoted = await adapter.updateParticipantRole("TOK_S1", "dev-bob", "admin");
    assert.strictEqual(
      promoted?.participants.find((p) => p.deviceId === "dev-bob")?.tokenHash,
      "hash-bob"
    );

    // transferAdmin preserves tokenHash
    const transferred = await adapter.transferAdmin("TOK_S1", targetDeviceId, "dev-bob");
    assert.strictEqual(
      transferred?.participants.find((p) => p.deviceId === targetDeviceId)?.tokenHash,
      "hash-alice"
    );
    assert.strictEqual(
      transferred?.participants.find((p) => p.deviceId === "dev-bob")?.tokenHash,
      "hash-bob"
    );
  });
});
