import { describe, it } from "node:test";
import assert from "node:assert";
import {
  mergeNoteReports,
  parseForJudges,
  parseNoteReports,
  parseOptionalForJudges,
  sanitizeNoteReports,
} from "../src/core/note-fields.js";
import { MAX_REPORTS_PER_NOTE, type NoteReportEntry } from "../src/core/types.js";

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
});
