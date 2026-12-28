import { describe, it } from "node:test";
import assert from "node:assert";
import { CloudflareD1Adapter } from "../src/adapters/cloudflare-d1.js";
import type { IncidentNoteRecord } from "../src/core/types.js";
import { ShareIdCollisionError, isShareIdCollisionError } from "../src/core/types.js";

function createMockD1Database() {
  const batchCalls: any[][] = [];

  const mockDb = {
    batchCalls,
    prepare(query: string) {
      const boundParams: any[] = [];
      return {
        bind(...params: any[]) {
          boundParams.push(...params);
          return this;
        },
        async first<T = any>(): Promise<T | null> {
          if (query.includes("SELECT MAX(version)")) {
            return { maxVer: 10 } as T;
          }
          return null;
        },
        async all<T = any>(): Promise<{ results: T[] }> {
          return { results: [] };
        },
        async run(): Promise<any> {
          return { success: true };
        },
        _query: query,
        _params: boundParams,
      };
    },
    async batch(statements: any[]): Promise<any[]> {
      batchCalls.push(statements);
      return statements.map(() => ({ success: true }));
    },
  };

  return mockDb;
}

function generateNotes(count: number, sku = "RE-VRC-24-1000"): IncidentNoteRecord[] {
  const notes: IncidentNoteRecord[] = [];
  for (let i = 0; i < count; i++) {
    notes.push({
      id: `note-${i}`,
      sku,
      teamNumber: `${1000 + i}`,
      ruleCodes: ["G1"],
      severity: "minor",
      notes: `Test note ${i}`,
      refereeName: "Ref 1",
      deviceId: "dev-1",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      isDeleted: false,
      version: 0,
    });
  }
  return notes;
}

describe("CloudflareD1Adapter - init", () => {
  it("should initialize database tables successfully on first call and do nothing on subsequent calls", async () => {
    const mockDb = createMockD1Database();
    const adapter = new CloudflareD1Adapter(mockDb as any);

    await adapter.init();
    assert.strictEqual(mockDb.batchCalls.length, 1);
    assert.strictEqual(mockDb.batchCalls[0].length, 5);

    // Call init a second time - should return early due to initialized flag
    await adapter.init();
    assert.strictEqual(mockDb.batchCalls.length, 1);
  });

  it("should log error to console and rethrow when initialization fails", async () => {
    const mockDb = createMockD1Database();
    const mockError = new Error("D1 connection error");
    mockDb.batch = async () => {
      throw mockError;
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);

    const originalConsoleError = console.error;
    const loggedErrors: any[] = [];
    console.error = (...args: any[]) => {
      loggedErrors.push(args);
    };

    try {
      await assert.rejects(
        async () => {
          await adapter.init();
        },
        (err: Error) => {
          assert.strictEqual(err, mockError);
          return true;
        }
      );

      assert.strictEqual(loggedErrors.length, 1);
      assert.strictEqual(loggedErrors[0][0], "CloudflareD1Adapter init error:");
      assert.strictEqual(loggedErrors[0][1], mockError);
    } finally {
      console.error = originalConsoleError;
    }
  });
});

describe("CloudflareD1Adapter - applyNoteChanges batching test & benchmark", () => {
  it("should handle 0 changes without errors", async () => {
    const mockDb = createMockD1Database();
    const adapter = new CloudflareD1Adapter(mockDb as any);

    const result = await adapter.applyNoteChanges("RE-VRC-24-1000", []);
    assert.strictEqual(result.latestVersion, 10);
  });

  it("should handle changes with batching limits", async () => {
    const mockDb = createMockD1Database();
    const adapter = new CloudflareD1Adapter(mockDb as any);

    const changes = generateNotes(250);
    const start = performance.now();
    const result = await adapter.applyNoteChanges("RE-VRC-24-1000", changes);
    const duration = performance.now() - start;

    console.log(`[Baseline/Test] Applied 250 changes in ${duration.toFixed(3)}ms across ${mockDb.batchCalls.length} batch call(s)`);
    mockDb.batchCalls.forEach((b, i) => {
      console.log(` Batch call ${i + 1} size: ${b.length}`);
    });

    assert.strictEqual(result.latestVersion, 260); // maxVer (10) + 250 changes
  });
});

describe("CloudflareD1Adapter - updateParticipantName escaping test", () => {
  it("should escape wildcard characters and include ESCAPE clause in query", async () => {
    const preparedQueries: { query: string; params: any[] }[] = [];
    const mockDb = {
      prepare(query: string) {
        const boundParams: any[] = [];
        const statement = {
          bind(...params: any[]) {
            boundParams.push(...params);
            return this;
          },
          async first<T = any>(): Promise<T | null> {
            return null;
          },
          async all<T = any>(): Promise<{ results: T[] }> {
            preparedQueries.push({ query, params: [...boundParams] });
            return {
              results: [
                {
                  id: "s-1",
                  sku: "RE-VRC-24-1000",
                  adminDeviceId: "dev%123",
                  adminRefereeName: "Old Name",
                  createdAt: 1000,
                  updatedAt: 1000,
                  participantsJson: JSON.stringify([{ deviceId: "dev%123", refereeName: "Old Name" }]),
                },
              ],
            };
          },
          async run(): Promise<any> {
            return { success: true };
          },
        };
        return statement;
      },
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);
    const updated = await adapter.updateParticipantName("dev%123", "New Name");

    assert.strictEqual(updated.length, 1);
    assert.strictEqual(preparedQueries.length, 1);
    assert.ok(preparedQueries[0].query.includes("ESCAPE '\\'"));
    assert.strictEqual(preparedQueries[0].params[0], "dev%123");
    assert.strictEqual(preparedQueries[0].params[1], '%"deviceId":"dev\\%123"%');
  });

  it("should expose getShareSessionsForDevice with wildcard escaping and preserve tokenHash across updates", async () => {
    const preparedQueries: { query: string; params: any[] }[] = [];
    const rows = new Map<string, any>([
      [
        "D1TOK1",
        {
          id: "D1TOK1",
          sku: "RE-VRC-26-TOK",
          adminDeviceId: "dev%1_a",
          adminRefereeName: "Alice",
          createdAt: 1000,
          updatedAt: 1000,
          participantsJson: JSON.stringify([
            {
              deviceId: "dev%1_a",
              refereeName: "Alice",
              role: "admin",
              joinedAt: 1000,
              tokenHash: "d1-hash-alice",
            },
            {
              deviceId: "dev-bob",
              refereeName: "Bob",
              role: "member",
              joinedAt: 1100,
              tokenHash: "d1-hash-bob",
            },
          ]),
        },
      ],
    ]);

    const mockDb = {
      prepare(query: string) {
        const boundParams: any[] = [];
        return {
          bind(...params: any[]) {
            boundParams.push(...params);
            return this;
          },
          async first<T = any>(): Promise<T | null> {
            if (query.includes("SELECT * FROM share_sessions WHERE id = ?")) {
              return (rows.get(boundParams[0]) as T) || null;
            }
            return null;
          },
          async all<T = any>(): Promise<{ results: T[] }> {
            preparedQueries.push({ query, params: [...boundParams] });
            return { results: Array.from(rows.values()) as T[] };
          },
          async run() {
            const row = rows.get("D1TOK1");
            if (
              query.includes(
                "UPDATE share_sessions SET participantsJson = ?, adminDeviceId = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
              )
            ) {
              row.participantsJson = boundParams[0];
              row.adminDeviceId = boundParams[1];
              row.adminRefereeName = boundParams[2];
              row.updatedAt = boundParams[3];
            } else if (
              query.includes(
                "UPDATE share_sessions SET participantsJson = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
              )
            ) {
              row.participantsJson = boundParams[0];
              row.adminRefereeName = boundParams[1];
              row.updatedAt = boundParams[2];
            }
            return { success: true };
          },
        };
      },
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);
    const sessions = await adapter.getShareSessionsForDevice("dev%1_a");
    assert.strictEqual(sessions.length, 1);
    assert.ok(preparedQueries[0].query.includes("ESCAPE '\\'"));
    assert.strictEqual(preparedQueries[0].params[1], '%"deviceId":"dev\\%1\\_a"%');

    const rejoined = await adapter.addParticipant("D1TOK1", {
      deviceId: "dev%1_a",
      refereeName: "Alice 2",
      role: "admin",
      joinedAt: 1200,
    });
    assert.strictEqual(
      rejoined?.participants.find((p) => p.deviceId === "dev%1_a")?.tokenHash,
      "d1-hash-alice"
    );

    const renamed = await adapter.updateParticipantName("dev%1_a", "Alice 3", "D1TOK1");
    assert.strictEqual(
      renamed[0].participants.find((p) => p.deviceId === "dev%1_a")?.tokenHash,
      "d1-hash-alice"
    );

    const promoted = await adapter.updateParticipantRole("D1TOK1", "dev-bob", "admin");
    assert.strictEqual(
      promoted?.participants.find((p) => p.deviceId === "dev-bob")?.tokenHash,
      "d1-hash-bob"
    );

    const transferred = await adapter.transferAdmin("D1TOK1", "dev%1_a", "dev-bob");
    assert.strictEqual(
      transferred?.participants.find((p) => p.deviceId === "dev%1_a")?.tokenHash,
      "d1-hash-alice"
    );
    assert.strictEqual(
      transferred?.participants.find((p) => p.deviceId === "dev-bob")?.tokenHash,
      "d1-hash-bob"
    );
  });
});

describe("CloudflareD1Adapter - touchShareSession and purgeExpiredSessions", () => {
  it("should update share session updatedAt monotonically with touchShareSession", async () => {
    const runs: { query: string; params: any[] }[] = [];
    const mockDb = {
      prepare(query: string) {
        const boundParams: any[] = [];
        return {
          bind(...params: any[]) {
            boundParams.push(...params);
            return this;
          },
          async run() {
            runs.push({ query, params: [...boundParams] });
            return { success: true };
          },
        };
      },
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);
    await adapter.touchShareSession("ABC123", 123456);

    assert.strictEqual(runs.length, 1);
    assert.ok(runs[0].query.includes("UPDATE share_sessions SET updatedAt = ? WHERE id = ? AND updatedAt < ?"));
    assert.deepStrictEqual(runs[0].params, [123456, "ABC123", 123456]);
  });

  it("should collect photo keys and batch-delete expired sessions, notes, and photo metadata", async () => {
    const batchCalls: any[][] = [];
    const mockDb = {
      prepare(query: string) {
        const boundParams: any[] = [];
        return {
          _query: query,
          _params: boundParams,
          bind(...params: any[]) {
            boundParams.push(...params);
            return this;
          },
          async all<T = any>(): Promise<{ results: T[] }> {
            if (query.includes("SELECT id, sku FROM share_sessions")) {
              return {
                results: [
                  { id: "OLD111", sku: "RE-VRC-26-1000" },
                  { id: "OLD222", sku: "RE-VRC-26-2000" },
                ] as T[],
              };
            }
            if (query.includes("SELECT objectKey FROM note_photos")) {
              const sid = boundParams[0];
              if (sid === "OLD111") {
                return { results: [{ objectKey: "photos/OLD111/a.jpg" }] as T[] };
              }
              return { results: [] as T[] };
            }
            return { results: [] };
          },
          async run() {
            return { success: true };
          },
        };
      },
      async batch(statements: any[]) {
        batchCalls.push(statements);
        return statements.map(() => ({ success: true }));
      },
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);
    const result = await adapter.purgeExpiredSessions(5000);

    assert.deepStrictEqual(result.purgedSessionIds, ["OLD111", "OLD222"]);
    assert.deepStrictEqual(result.deletedPhotoKeys, ["photos/OLD111/a.jpg"]);
    assert.strictEqual(batchCalls.length, 2);
    assert.strictEqual(batchCalls[0].length, 3);
    assert.ok(batchCalls[0][0]._query.includes("DELETE FROM share_sessions"));
    assert.ok(batchCalls[0][1]._query.includes("DELETE FROM notes"));
    assert.ok(batchCalls[0][2]._query.includes("DELETE FROM note_photos"));
    assert.deepStrictEqual(batchCalls[0][0]._params, ["OLD111"]);
    assert.deepStrictEqual(batchCalls[0][1]._params, ["OLD111", "RE-VRC-26-1000", "RE-VRC-26-1000", "OLD111"]);
    assert.deepStrictEqual(batchCalls[0][2]._params, ["OLD111"]);
  });
});

describe("CloudflareD1Adapter - editHistory, forJudges, and reports sync", () => {
  it("should add missing editHistory, reports, and forJudges columns during init migration", async () => {
    const executedQueries: string[] = [];
    const mockDb = {
      prepare(query: string) {
        return {
          bind() {
            return this;
          },
          async all<T = any>(): Promise<{ results: T[] }> {
            if (query.includes("PRAGMA table_info(notes)")) {
              return {
                results: [
                  { name: "id" },
                  { name: "shareId" },
                  { name: "photoIds" },
                ] as T[],
              };
            }
            return { results: [] };
          },
          async run() {
            executedQueries.push(query);
            return { success: true };
          },
        };
      },
      async batch(statements: any[]) {
        return statements.map(() => ({ success: true }));
      },
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);
    await adapter.init();

    assert.ok(executedQueries.some((q) => q.includes("ALTER TABLE notes ADD COLUMN editHistory")));
    assert.ok(executedQueries.some((q) => q.includes("ALTER TABLE notes ADD COLUMN reports")));
    assert.ok(executedQueries.some((q) => q.includes("ALTER TABLE notes ADD COLUMN forJudges")));
    assert.ok(!executedQueries.some((q) => q.includes("ALTER TABLE notes ADD COLUMN shareId")));
    assert.ok(!executedQueries.some((q) => q.includes("ALTER TABLE notes ADD COLUMN photoIds")));
  });

  it("should parse editHistory, forJudges, and reports in getNotesSince and merge append-only fields in applyNoteChanges", async () => {
    const existingEdit = {
      editedBy: "Bob",
      editedByDeviceId: "dev-bob",
      editedAt: 1900,
      changes: { forJudges: { from: false, to: true } },
    };
    const incomingEdit = {
      editedBy: "Carol",
      editedByDeviceId: "dev-carol",
      editedAt: 1700,
      changes: { severity: { from: "minor", to: "major" } },
    };

    const batchCalls: any[][] = [];
    const mockDb = {
      prepare(query: string) {
        const boundParams: any[] = [];
        return {
          _query: query,
          _params: boundParams,
          bind(...params: any[]) {
            boundParams.push(...params);
            return this;
          },
          async first<T = any>(): Promise<T | null> {
            if (query.includes("SELECT MAX(version)")) {
              return { maxVer: 5 } as T;
            }
            return null;
          },
          async all<T = any>(): Promise<{ results: T[] }> {
            if (
              query.includes(
                "SELECT id, shareId, updatedAt, editHistory, reports, forJudges FROM notes"
              )
            ) {
              return {
                results: [
                  {
                    id: "note-merge-1",
                    shareId: "SHR100",
                    updatedAt: 2000,
                    editHistory: JSON.stringify([existingEdit]),
                    reports: JSON.stringify([
                      { reportedBy: "Bob", reportedByDeviceId: "dev-bob", reportedAt: 2000 },
                    ]),
                    forJudges: 1,
                  },
                  {
                    id: "note-other-session",
                    shareId: "SHR999",
                    updatedAt: 1000,
                    editHistory: "[]",
                    reports: "[]",
                    forJudges: 0,
                  },
                ] as T[],
              };
            }
            if (query.includes("SELECT * FROM notes")) {
              return {
                results: [
                  {
                    id: "note-merge-1",
                    sku: "RE-VRC-26-5000",
                    shareId: "SHR100",
                    teamNumber: "1234A",
                    matchId: null,
                    ruleCodes: JSON.stringify(["G1"]),
                    severity: "minor",
                    notes: "Flagged",
                    refereeName: "Alice",
                    deviceId: "dev-alice",
                    createdAt: 1000,
                    updatedAt: 2000,
                    editHistory: JSON.stringify([existingEdit]),
                    photoIds: "[]",
                    reports: JSON.stringify([
                      { reportedBy: "Bob", reportedByDeviceId: "dev-bob", reportedAt: 2000 },
                    ]),
                    forJudges: 1,
                    isDeleted: 0,
                    version: 6,
                  },
                ] as T[],
              };
            }
            return { results: [] };
          },
          async run() {
            return { success: true };
          },
        };
      },
      async batch(statements: any[]) {
        batchCalls.push(statements);
        return statements.map(() => ({ success: true }));
      },
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);

    // 1. Pull parses editHistory, forJudges, and reports
    const pulled = await adapter.getNotesSince("RE-VRC-26-5000", 0, "SHR100");
    assert.strictEqual(pulled.length, 1);
    assert.strictEqual(pulled[0].forJudges, true);
    assert.deepStrictEqual(pulled[0].editHistory, [existingEdit]);
    assert.deepStrictEqual(pulled[0].reports, [
      { reportedBy: "Bob", reportedByDeviceId: "dev-bob", reportedAt: 2000 },
    ]);

    // 2. Push:
    //    - note-merge-1 with older updatedAt=1800 and new Carol edit + report -> emits append-only UPDATE
    //    - note-other-session from SHR100 -> blocked (no statement emitted)
    const pushRes = await adapter.applyNoteChanges(
      "RE-VRC-26-5000",
      [
        {
          id: "note-merge-1",
          sku: "RE-VRC-26-5000",
          teamNumber: "1234A",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Stale text",
          refereeName: "Alice",
          deviceId: "dev-alice",
          createdAt: 1000,
          updatedAt: 1800,
          editHistory: [incomingEdit],
          forJudges: false,
          reports: [{ reportedBy: "Carol", reportedByDeviceId: "dev-carol", reportedAt: 1800 }],
          isDeleted: false,
          version: 0,
        },
        {
          id: "note-other-session",
          sku: "RE-VRC-26-5000",
          teamNumber: "9999X",
          ruleCodes: ["G1"],
          severity: "minor",
          notes: "Cross session attack",
          refereeName: "Intruder",
          deviceId: "dev-intruder",
          createdAt: 1000,
          updatedAt: 9999,
          editHistory: [incomingEdit],
          forJudges: true,
          reports: [{ reportedBy: "Intruder", reportedByDeviceId: "dev-intruder", reportedAt: 9999 }],
          isDeleted: false,
          version: 0,
        },
      ],
      "SHR100"
    );

    assert.strictEqual(pushRes.latestVersion, 6);
    assert.strictEqual(batchCalls.length, 1);
    assert.strictEqual(batchCalls[0].length, 1);
    const stmt = batchCalls[0][0];
    assert.ok(stmt._query.includes("UPDATE notes"));
    assert.deepStrictEqual(JSON.parse(stmt._params[0]), [incomingEdit, existingEdit]);
    assert.deepStrictEqual(JSON.parse(stmt._params[1]), [
      { reportedBy: "Carol", reportedByDeviceId: "dev-carol", reportedAt: 1800 },
      { reportedBy: "Bob", reportedByDeviceId: "dev-bob", reportedAt: 2000 },
    ]);
    assert.strictEqual(stmt._params[2], 6);
    assert.strictEqual(stmt._params[3], "note-merge-1");
    assert.strictEqual(stmt._params[4], "SHR100");
    assert.strictEqual(stmt._params[5], "SHR100");
  });
});

describe("CloudflareD1Adapter - escalateToDqThreshold migration and updateShareSettings", () => {
  it("should add missing escalateToDqThreshold column on share_sessions during init migration", async () => {
    const executedQueries: string[] = [];
    const mockDb = {
      prepare(query: string) {
        return {
          bind() {
            return this;
          },
          async all<T = any>(): Promise<{ results: T[] }> {
            if (query.includes("PRAGMA table_info(share_sessions)")) {
              return {
                results: [
                  { name: "id" },
                  { name: "sku" },
                  { name: "participantsJson" },
                ] as T[],
              };
            }
            return { results: [] };
          },
          async run() {
            executedQueries.push(query);
            return { success: true };
          },
        };
      },
      async batch(statements: any[]) {
        return statements.map(() => ({ success: true }));
      },
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);
    await adapter.init();

    assert.ok(
      executedQueries.some((q) =>
        q.includes("ALTER TABLE share_sessions ADD COLUMN escalateToDqThreshold INTEGER")
      )
    );
  });

  it("should round-trip escalateToDqThreshold (including 0) and update via updateShareSettings", async () => {
    const runs: { query: string; params: any[] }[] = [];
    let storedRow: any = null;

    const mockDb = {
      prepare(query: string) {
        const boundParams: any[] = [];
        return {
          bind(...params: any[]) {
            boundParams.push(...params);
            return this;
          },
          async first<T = any>(): Promise<T | null> {
            if (query.includes("SELECT * FROM share_sessions WHERE id = ?")) {
              return storedRow && storedRow.id === boundParams[0] ? (storedRow as T) : null;
            }
            return null;
          },
          async run() {
            runs.push({ query, params: [...boundParams] });
            if (query.includes("INSERT INTO share_sessions")) {
              storedRow = {
                id: boundParams[0],
                sku: boundParams[1],
                adminDeviceId: boundParams[2],
                adminRefereeName: boundParams[3],
                createdAt: boundParams[4],
                updatedAt: boundParams[5],
                participantsJson: boundParams[6],
                escalateToDqThreshold: boundParams[7],
              };
            } else if (query.includes("UPDATE share_sessions SET escalateToDqThreshold = ?")) {
              if (storedRow && storedRow.id === boundParams[2]) {
                storedRow.escalateToDqThreshold = boundParams[0];
                storedRow.updatedAt = boundParams[1];
              }
            }
            return { success: true };
          },
        };
      },
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);
    await adapter.createShareSession({
      id: "D1DQ1",
      sku: "RE-VRC-26-1000",
      adminDeviceId: "dev-1",
      adminRefereeName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
      escalateToDqThreshold: 0,
      participants: [{ deviceId: "dev-1", refereeName: "Alice", role: "admin", joinedAt: 1000 }],
    });

    const loadedZero = await adapter.getShareSession("D1DQ1");
    assert.strictEqual(loadedZero?.escalateToDqThreshold, 0);

    const updated = await adapter.updateShareSettings("D1DQ1", { escalateToDqThreshold: 6 });
    assert.strictEqual(updated?.escalateToDqThreshold, 6);
    assert.strictEqual((await adapter.getShareSession("D1DQ1"))?.escalateToDqThreshold, 6);
    assert.ok(
      runs.some(
        (r) =>
          r.query.includes("UPDATE share_sessions SET escalateToDqThreshold = ?, updatedAt = ? WHERE id = ?") &&
          r.params[0] === 6 &&
          r.params[2] === "D1DQ1"
      )
    );

    assert.strictEqual(await adapter.updateShareSettings("MISSING", { escalateToDqThreshold: 4 }), null);
  });
});

describe("CloudflareD1Adapter - multi-admin roles, rollover, leave, and rejoin", () => {
  function createStatefulSessionD1() {
    const rows = new Map<string, any>();
    const runs: { query: string; params: any[] }[] = [];

    const mockDb = {
      rows,
      runs,
      prepare(query: string) {
        const boundParams: any[] = [];
        return {
          _query: query,
          _params: boundParams,
          bind(...params: any[]) {
            boundParams.push(...params);
            return this;
          },
          async first<T = any>(): Promise<T | null> {
            if (query.includes("SELECT * FROM share_sessions WHERE id = ?")) {
              return (rows.get(boundParams[0]) as T) || null;
            }
            return null;
          },
          async all<T = any>(): Promise<{ results: T[] }> {
            return { results: [] };
          },
          async run() {
            runs.push({ query, params: [...boundParams] });
            if (query.includes("INSERT INTO share_sessions")) {
              rows.set(boundParams[0], {
                id: boundParams[0],
                sku: boundParams[1],
                adminDeviceId: boundParams[2],
                adminRefereeName: boundParams[3],
                createdAt: boundParams[4],
                updatedAt: boundParams[5],
                participantsJson: boundParams[6],
                escalateToDqThreshold: boundParams[7],
              });
            } else if (
              query.includes(
                "UPDATE share_sessions SET participantsJson = ?, adminDeviceId = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
              )
            ) {
              const row = rows.get(boundParams[4]);
              if (row) {
                row.participantsJson = boundParams[0];
                row.adminDeviceId = boundParams[1];
                row.adminRefereeName = boundParams[2];
                row.updatedAt = boundParams[3];
              }
            } else if (
              query.includes(
                "UPDATE share_sessions SET participantsJson = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
              )
            ) {
              const row = rows.get(boundParams[3]);
              if (row) {
                row.participantsJson = boundParams[0];
                row.adminRefereeName = boundParams[1];
                row.updatedAt = boundParams[2];
              }
            }
            return { success: true };
          },
        };
      },
      async batch(statements: any[]) {
        for (const s of statements) {
          if (s._query.includes("DELETE FROM share_sessions")) {
            rows.delete(s._params[0]);
          }
        }
        return statements.map(() => ({ success: true }));
      },
    };

    return mockDb;
  }

  it("updates roles, enforces last-admin guard, rolls over primary admin, and persists SQL columns", async () => {
    const mockDb = createStatefulSessionD1();
    const adapter = new CloudflareD1Adapter(mockDb as any);

    await adapter.createShareSession({
      id: "D1ADM1",
      sku: "RE-VRC-26-D1",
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

    assert.strictEqual(await adapter.updateParticipantRole("MISSING", "dev-bob", "admin"), null);
    assert.strictEqual(await adapter.updateParticipantRole("D1ADM1", "dev-ghost", "admin"), null);

    await assert.rejects(
      () => adapter.updateParticipantRole("D1ADM1", "dev-alice", "member"),
      { message: "CANNOT_DEMOTE_LAST_ADMIN" }
    );

    await adapter.updateParticipantRole("D1ADM1", "dev-carol", "admin");
    await adapter.updateParticipantRole("D1ADM1", "dev-bob", "admin");

    // Rejoining promoted admin preserves admin role even if caller passes role: "member"
    const rejoined = await adapter.addParticipant("D1ADM1", {
      deviceId: "dev-bob",
      refereeName: "Bob D1",
      role: "member",
      joinedAt: 2000,
    });
    assert.strictEqual(
      rejoined?.participants.find((p) => p.deviceId === "dev-bob")?.role,
      "admin"
    );

    // Demoting primary admin Alice rolls over adminDeviceId & adminRefereeName to earliest admin (Bob)
    const afterDemote = await adapter.updateParticipantRole("D1ADM1", "dev-alice", "member");
    assert.strictEqual(afterDemote?.adminDeviceId, "dev-bob");
    assert.strictEqual(afterDemote?.adminRefereeName, "Bob D1");
    assert.ok(
      mockDb.runs.some(
        (r) =>
          r.query.includes(
            "UPDATE share_sessions SET participantsJson = ?, adminDeviceId = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
          ) &&
          r.params[1] === "dev-bob" &&
          r.params[2] === "Bob D1" &&
          r.params[4] === "D1ADM1"
      )
    );

    // Primary admin Bob leaves while Carol (admin) and Alice (member) remain -> rolls over to Carol
    const bobLeave = await adapter.removeParticipant("D1ADM1", "dev-bob");
    assert.strictEqual(bobLeave.deleted, false);
    assert.strictEqual(bobLeave.session?.adminDeviceId, "dev-carol");
    assert.strictEqual(bobLeave.session?.adminRefereeName, "Carol");
    const storedAfterLeave = await adapter.getShareSession("D1ADM1");
    assert.strictEqual(storedAfterLeave?.adminDeviceId, "dev-carol");
    assert.strictEqual(storedAfterLeave?.adminRefereeName, "Carol");

    // Last remaining admin Carol cannot leave while member Alice remains
    await assert.rejects(
      () => adapter.removeParticipant("D1ADM1", "dev-carol"),
      { message: "ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS" }
    );
  });

  it("transfers admin atomically and closes share session with batched D1 cleanup", async () => {
    const rows = new Map<string, any>();
    const runs: { query: string; params: any[] }[] = [];
    const batchCalls: any[][] = [];

    const mockDb = {
      prepare(query: string) {
        const boundParams: any[] = [];
        return {
          _query: query,
          _params: boundParams,
          bind(...params: any[]) {
            boundParams.push(...params);
            return this;
          },
          async first<T = any>(): Promise<T | null> {
            if (query.includes("SELECT * FROM share_sessions WHERE id = ?")) {
              return (rows.get(boundParams[0]) as T) || null;
            }
            return null;
          },
          async all<T = any>(): Promise<{ results: T[] }> {
            if (query.includes("SELECT objectKey FROM note_photos WHERE shareId = ?")) {
              if (boundParams[0] === "D1XFER1") {
                return { results: [{ objectKey: "photos/D1XFER1/p1.jpg" }] as T[] };
              }
            }
            return { results: [] };
          },
          async run() {
            runs.push({ query, params: [...boundParams] });
            if (query.includes("INSERT INTO share_sessions")) {
              rows.set(boundParams[0], {
                id: boundParams[0],
                sku: boundParams[1],
                adminDeviceId: boundParams[2],
                adminRefereeName: boundParams[3],
                createdAt: boundParams[4],
                updatedAt: boundParams[5],
                participantsJson: boundParams[6],
                escalateToDqThreshold: boundParams[7],
              });
            } else if (
              query.includes(
                "UPDATE share_sessions SET participantsJson = ?, adminDeviceId = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
              )
            ) {
              const row = rows.get(boundParams[4]);
              if (row) {
                row.participantsJson = boundParams[0];
                row.adminDeviceId = boundParams[1];
                row.adminRefereeName = boundParams[2];
                row.updatedAt = boundParams[3];
              }
            }
            return { success: true };
          },
        };
      },
      async batch(statements: any[]) {
        batchCalls.push(statements);
        for (const s of statements) {
          if (s._query.includes("DELETE FROM share_sessions")) {
            rows.delete(s._params[0]);
          }
        }
        return statements.map(() => ({ success: true }));
      },
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);
    await adapter.createShareSession({
      id: "D1XFER1",
      sku: "RE-VRC-26-D1X",
      adminDeviceId: "dev-alice",
      adminRefereeName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
      participants: [
        { deviceId: "dev-alice", refereeName: "Alice", role: "admin", joinedAt: 1000 },
        { deviceId: "dev-bob", refereeName: "Bob", role: "member", joinedAt: 2000 },
      ],
    });

    assert.strictEqual(await adapter.transferAdmin("MISSING", "dev-alice", "dev-bob"), null);
    assert.strictEqual(await adapter.transferAdmin("D1XFER1", "dev-alice", "dev-ghost"), null);
    await assert.rejects(
      () => adapter.transferAdmin("D1XFER1", "dev-alice", "dev-alice"),
      { message: "CANNOT_TRANSFER_ADMIN_TO_SELF" }
    );

    const transferred = await adapter.transferAdmin("D1XFER1", "dev-alice", "dev-bob");
    assert.strictEqual(transferred?.adminDeviceId, "dev-bob");
    assert.strictEqual(transferred?.adminRefereeName, "Bob");
    assert.strictEqual(
      transferred?.participants.find((p) => p.deviceId === "dev-alice")?.role,
      "member"
    );
    assert.ok(
      runs.some(
        (r) =>
          r.query.includes(
            "UPDATE share_sessions SET participantsJson = ?, adminDeviceId = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
          ) &&
          r.params[1] === "dev-bob" &&
          r.params[2] === "Bob" &&
          r.params[4] === "D1XFER1"
      )
    );

    assert.deepStrictEqual(await adapter.closeShareSession("MISSING"), {
      deleted: false,
      deletedPhotoKeys: [],
    });

    const closed = await adapter.closeShareSession("D1XFER1");
    assert.strictEqual(closed.deleted, true);
    assert.deepStrictEqual(closed.deletedPhotoKeys, ["photos/D1XFER1/p1.jpg"]);
    assert.strictEqual(batchCalls.length, 1);
    assert.strictEqual(batchCalls[0].length, 3);
    assert.ok(batchCalls[0][0]._query.includes("DELETE FROM share_sessions"));
    assert.ok(batchCalls[0][1]._query.includes("DELETE FROM notes"));
    assert.ok(batchCalls[0][2]._query.includes("DELETE FROM note_photos"));
    assert.deepStrictEqual(batchCalls[0][0]._params, ["D1XFER1"]);
    assert.deepStrictEqual(batchCalls[0][1]._params, [
      "D1XFER1",
      "RE-VRC-26-D1X",
      "RE-VRC-26-D1X",
      "D1XFER1",
    ]);
    assert.deepStrictEqual(batchCalls[0][2]._params, ["D1XFER1"]);
    assert.strictEqual(await adapter.getShareSession("D1XFER1"), null);
  });
});

describe("CloudflareD1Adapter - createShareSession collision handling", () => {
  it("should use plain INSERT without ON CONFLICT and preserve existing row on unique constraint rejection", async () => {
    const executedQueries: string[] = [];
    const storedRows = new Map<string, any>();

    const mockDb = {
      prepare(query: string) {
        const boundParams: any[] = [];
        return {
          bind(...params: any[]) {
            boundParams.push(...params);
            return this;
          },
          async first<T = any>(): Promise<T | null> {
            if (query.includes("SELECT * FROM share_sessions WHERE id = ?")) {
              return (storedRows.get(boundParams[0]) ?? null) as T | null;
            }
            return null;
          },
          async run() {
            executedQueries.push(query);
            if (query.includes("INSERT INTO share_sessions")) {
              const id = boundParams[0];
              if (storedRows.has(id)) {
                throw new Error(
                  "D1_ERROR: UNIQUE constraint failed: share_sessions.id: SQLITE_CONSTRAINT"
                );
              }
              storedRows.set(id, {
                id,
                sku: boundParams[1],
                adminDeviceId: boundParams[2],
                adminRefereeName: boundParams[3],
                createdAt: boundParams[4],
                updatedAt: boundParams[5],
                participantsJson: boundParams[6],
                escalateToDqThreshold: boundParams[7],
              });
            }
            return { success: true };
          },
        };
      },
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);
    const original = {
      id: "D1DUP1",
      sku: "RE-VRC-26-1000",
      adminDeviceId: "dev-alice",
      adminRefereeName: "Alice",
      createdAt: 1000,
      updatedAt: 1000,
      escalateToDqThreshold: 4,
      participants: [{ deviceId: "dev-alice", refereeName: "Alice", role: "admin" as const, joinedAt: 1000 }],
    };

    await adapter.createShareSession(original);
    assert.ok(executedQueries[0].includes("INSERT INTO share_sessions"));
    assert.ok(!/ON\s+CONFLICT/i.test(executedQueries[0]));

    await assert.rejects(
      () =>
        adapter.createShareSession({
          id: "D1DUP1",
          sku: "RE-VRC-26-2000",
          adminDeviceId: "dev-bob",
          adminRefereeName: "Bob",
          createdAt: 2000,
          updatedAt: 2000,
          escalateToDqThreshold: 6,
          participants: [{ deviceId: "dev-bob", refereeName: "Bob", role: "admin", joinedAt: 2000 }],
        }),
      (err: unknown) => {
        assert.ok(err instanceof ShareIdCollisionError);
        assert.strictEqual(isShareIdCollisionError(err), true);
        assert.strictEqual(err.shareId, "D1DUP1");
        return true;
      }
    );

    const preserved = await adapter.getShareSession("D1DUP1");
    assert.deepStrictEqual(preserved, original);
  });

  it("should throw ShareIdCollisionError when D1 run() resolves with success: false unique constraint error", async () => {
    const mockDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async run() {
            return {
              success: false,
              error: "UNIQUE constraint failed: share_sessions.id",
            };
          },
        };
      },
    };

    const adapter = new CloudflareD1Adapter(mockDb as any);
    await assert.rejects(
      () =>
        adapter.createShareSession({
          id: "D1DUP2",
          sku: "RE-VRC-26-3000",
          adminDeviceId: "dev-1",
          adminRefereeName: "Alice",
          createdAt: 1000,
          updatedAt: 1000,
          participants: [{ deviceId: "dev-1", refereeName: "Alice", role: "admin", joinedAt: 1000 }],
        }),
      (err: unknown) => {
        assert.ok(err instanceof ShareIdCollisionError);
        assert.strictEqual(isShareIdCollisionError(err), true);
        assert.strictEqual(err.shareId, "D1DUP2");
        return true;
      }
    );
  });

  it("should rethrow non-collision D1 errors unchanged", async () => {
    const notNullError = new Error("D1_ERROR: NOT NULL constraint failed: share_sessions.sku");
    const mockNotNullDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async run() {
            throw notNullError;
          },
        };
      },
    };

    const adapter1 = new CloudflareD1Adapter(mockNotNullDb as any);
    await assert.rejects(
      () =>
        adapter1.createShareSession({
          id: "D1ERR1",
          sku: "RE-VRC-26-4000",
          adminDeviceId: "dev-1",
          adminRefereeName: "Alice",
          createdAt: 1000,
          updatedAt: 1000,
          participants: [{ deviceId: "dev-1", refereeName: "Alice", role: "admin", joinedAt: 1000 }],
        }),
      (err: unknown) => {
        assert.strictEqual(isShareIdCollisionError(err), false);
        assert.strictEqual(err, notNullError);
        return true;
      }
    );

    const connError = new Error("D1 connection reset");
    const mockConnDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async run() {
            throw connError;
          },
        };
      },
    };

    const adapter2 = new CloudflareD1Adapter(mockConnDb as any);
    await assert.rejects(
      () =>
        adapter2.createShareSession({
          id: "D1ERR2",
          sku: "RE-VRC-26-4000",
          adminDeviceId: "dev-1",
          adminRefereeName: "Alice",
          createdAt: 1000,
          updatedAt: 1000,
          participants: [{ deviceId: "dev-1", refereeName: "Alice", role: "admin", joinedAt: 1000 }],
        }),
      (err: unknown) => {
        assert.strictEqual(isShareIdCollisionError(err), false);
        assert.strictEqual(err, connError);
        return true;
      }
    );
  });
});
