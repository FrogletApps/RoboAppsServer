import { describe, it } from "node:test";
import assert from "node:assert";
import {
  mergeNoteEditHistories,
  mergeNoteReports,
  parseForJudges,
  parseNoteEditHistory,
  parseNoteReports,
  parseOptionalForJudges,
  sanitizeNoteEditHistory,
  sanitizeNoteReports,
} from "../src/core/note-fields.js";
import {
  MAX_EDIT_HISTORY_PER_NOTE,
  MAX_REPORTS_PER_NOTE,
  type NoteEditEntry,
  type NoteReportEntry,
} from "../src/core/types.js";

describe("note-fields helpers", () => {
  it("parses optional and default forJudges values safely", () => {
    assert.strictEqual(parseOptionalForJudges(true), true);
    assert.strictEqual(parseOptionalForJudges(false), false);
    assert.strictEqual(parseOptionalForJudges(1), true);
    assert.strictEqual(parseOptionalForJudges(0), false);
    assert.strictEqual(parseOptionalForJudges("true"), true);
    assert.strictEqual(parseOptionalForJudges("FALSE"), false);
    assert.strictEqual(parseOptionalForJudges(undefined), undefined);
    assert.strictEqual(parseOptionalForJudges(null), undefined);
    assert.strictEqual(parseOptionalForJudges("invalid"), undefined);
    assert.strictEqual(parseForJudges(undefined), false);
    assert.strictEqual(parseForJudges(1), true);
  });

  it("sanitizes, deduplicates, sorts, and caps note reports", () => {
    const raw = [
      null,
      "not-an-object",
      { reportedBy: "   ", reportedByDeviceId: "  ", reportedAt: 100 },
      { reportedBy: "  Ref B  ", reportedByDeviceId: " dev-b ", reportedAt: 2000 },
      { reportedBy: "Ref A", reportedByDeviceId: "dev-a", reportedAt: "1000" },
      { reportedBy: "Ref B Updated", reportedByDeviceId: "dev-b", reportedAt: 2000 },
      { reportedBy: "Fallback Name", reportedByDeviceId: "", reportedAt: -50 },
    ];

    const sanitized = sanitizeNoteReports(raw);
    assert.deepStrictEqual(sanitized, [
      { reportedBy: "Fallback Name", reportedByDeviceId: "", reportedAt: 0 },
      { reportedBy: "Ref A", reportedByDeviceId: "dev-a", reportedAt: 1000 },
      { reportedBy: "Ref B Updated", reportedByDeviceId: "dev-b", reportedAt: 2000 },
    ]);

    assert.deepStrictEqual(parseNoteReports(JSON.stringify(sanitized)), sanitized);
    assert.deepStrictEqual(parseNoteReports("not valid json"), []);

    // Enforces MAX_REPORTS_PER_NOTE cap
    const many: NoteReportEntry[] = [];
    for (let i = 0; i < MAX_REPORTS_PER_NOTE + 20; i++) {
      many.push({
        reportedBy: `Ref ${i}`,
        reportedByDeviceId: `dev-${i}`,
        reportedAt: 1000 + i,
      });
    }
    const capped = sanitizeNoteReports(many);
    assert.strictEqual(capped.length, MAX_REPORTS_PER_NOTE);
  });

  it("merges existing and incoming note reports without duplicating or exceeding cap", () => {
    const existing: NoteReportEntry[] = [
      { reportedBy: "Bob", reportedByDeviceId: "dev-bob", reportedAt: 2000 },
    ];
    const incomingSame: NoteReportEntry[] = [
      { reportedBy: "Bob", reportedByDeviceId: "dev-bob", reportedAt: 2000 },
    ];
    const noChange = mergeNoteReports(existing, incomingSame);
    assert.strictEqual(noChange.addedNew, false);
    assert.deepStrictEqual(noChange.merged, existing);

    const incomingNew: NoteReportEntry[] = [
      { reportedBy: "Carol", reportedByDeviceId: "dev-carol", reportedAt: 1500 },
    ];
    const merged = mergeNoteReports(existing, incomingNew);
    assert.strictEqual(merged.addedNew, true);
    assert.deepStrictEqual(merged.merged, [
      { reportedBy: "Carol", reportedByDeviceId: "dev-carol", reportedAt: 1500 },
      { reportedBy: "Bob", reportedByDeviceId: "dev-bob", reportedAt: 2000 },
    ]);
  });

  it("sanitizes, deduplicates, sorts, and caps editHistory entries across all change fields", () => {
    const raw = [
      null,
      "bad",
      { editedBy: "  ", editedByDeviceId: "  ", editedAt: 100, changes: {} },
      {
        editedBy: "  Alice  ",
        editedByDeviceId: " dev-alice ",
        editedAt: "2000",
        changes: {
          teamNumber: { from: "1114A", to: "2056A" },
          matchId: { from: null, to: "Q2" },
          severity: { from: "minor", to: "major" },
          ruleCodes: { from: ["<G1>", ""], to: ["<G1>", "<SG2>"] },
          notes: { from: "old text", to: "new text" },
          photoCount: { from: 0, to: "2" },
          forJudges: { from: 0, to: "true" },
          unknownField: { from: "a", to: "b" },
        },
      },
      {
        editedBy: "Bob",
        editedByDeviceId: "dev-bob",
        editedAt: 1000,
        changes: {
          matchId: { from: "Q1", to: null },
        },
      },
      {
        // Duplicate key (editedAt|editedByDeviceId|editedBy)
        editedBy: "Alice",
        editedByDeviceId: "dev-alice",
        editedAt: 2000,
        changes: {
          notes: { from: "old text", to: "new text dedup" },
        },
      },
    ];

    const sanitized = sanitizeNoteEditHistory(raw);
    assert.strictEqual(sanitized.length, 2);
    assert.deepStrictEqual(sanitized[0], {
      editedBy: "Bob",
      editedByDeviceId: "dev-bob",
      editedAt: 1000,
      changes: {
        matchId: { from: "Q1", to: null },
      },
    });
    assert.deepStrictEqual(sanitized[1], {
      editedBy: "Alice",
      editedByDeviceId: "dev-alice",
      editedAt: 2000,
      changes: {
        notes: { from: "old text", to: "new text dedup" },
      },
    });

    // Verify all 7 change fields are preserved cleanly on a full entry
    const fullSanitized = sanitizeNoteEditHistory([raw[3]]);
    assert.deepStrictEqual(fullSanitized[0].changes, {
      teamNumber: { from: "1114A", to: "2056A" },
      matchId: { from: null, to: "Q2" },
      severity: { from: "minor", to: "major" },
      ruleCodes: { from: ["<G1>"], to: ["<G1>", "<SG2>"] },
      notes: { from: "old text", to: "new text" },
      photoCount: { from: 0, to: 2 },
      forJudges: { from: false, to: true },
    });

    assert.deepStrictEqual(parseNoteEditHistory(JSON.stringify(fullSanitized)), fullSanitized);
    assert.deepStrictEqual(parseNoteEditHistory("invalid json"), []);

    // Enforces MAX_EDIT_HISTORY_PER_NOTE cap
    const many: NoteEditEntry[] = [];
    for (let i = 0; i < MAX_EDIT_HISTORY_PER_NOTE + 25; i++) {
      many.push({
        editedBy: `Ref ${i}`,
        editedByDeviceId: `dev-${i}`,
        editedAt: 1000 + i,
        changes: { notes: { from: `a${i}`, to: `b${i}` } },
      });
    }
    assert.strictEqual(sanitizeNoteEditHistory(many).length, MAX_EDIT_HISTORY_PER_NOTE);
  });

  it("merges existing and incoming editHistory entries without duplicating", () => {
    const entryA: NoteEditEntry = {
      editedBy: "Alice",
      editedByDeviceId: "dev-alice",
      editedAt: 2000,
      changes: { severity: { from: "minor", to: "major" } },
    };
    const entryB: NoteEditEntry = {
      editedBy: "Bob",
      editedByDeviceId: "dev-bob",
      editedAt: 1500,
      changes: { forJudges: { from: false, to: true } },
    };

    const same = mergeNoteEditHistories([entryA], [entryA]);
    assert.strictEqual(same.addedNew, false);
    assert.deepStrictEqual(same.merged, [entryA]);

    const merged = mergeNoteEditHistories([entryA], [entryB]);
    assert.strictEqual(merged.addedNew, true);
    assert.deepStrictEqual(merged.merged, [entryB, entryA]);
  });
});
