import {
  MAX_EDIT_HISTORY_PER_NOTE,
  MAX_PHOTOS_PER_NOTE,
  MAX_REPORTS_PER_NOTE,
  type NoteEditChanges,
  type NoteEditEntry,
  type NoteReportEntry,
} from "./types.js";

const MAX_REPORTER_NAME_LENGTH = 200;
const MAX_REPORTER_DEVICE_ID_LENGTH = 128;
const MAX_EDIT_TEXT_LENGTH = 10_000;
const MAX_EDIT_RULE_CODES = 50;

export function sanitizePhotoIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 64 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    clean.push(trimmed);
    if (clean.length >= MAX_PHOTOS_PER_NOTE) break;
  }
  return clean;
}

export function parsePhotoIds(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    return sanitizePhotoIds(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function parseOptionalForJudges(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw !== 0;
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
  }
  return undefined;
}

export function parseForJudges(raw: unknown): boolean {
  return parseOptionalForJudges(raw) ?? false;
}

function noteReportKey(entry: NoteReportEntry): string {
  const deviceId = entry.reportedByDeviceId.trim();
  if (deviceId) {
    return `${deviceId}|${entry.reportedAt}`;
  }
  return `${entry.reportedBy.trim()}|${entry.reportedAt}`;
}

function compareNoteReports(a: NoteReportEntry, b: NoteReportEntry): number {
  if (a.reportedAt !== b.reportedAt) {
    return a.reportedAt - b.reportedAt;
  }
  return noteReportKey(a).localeCompare(noteReportKey(b));
}

export function sanitizeNoteReports(raw: unknown): NoteReportEntry[] {
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<string, NoteReportEntry>();

  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const reportedBy =
      typeof obj.reportedBy === "string"
        ? obj.reportedBy.trim().slice(0, MAX_REPORTER_NAME_LENGTH)
        : "";
    const reportedByDeviceId =
      typeof obj.reportedByDeviceId === "string"
        ? obj.reportedByDeviceId.trim().slice(0, MAX_REPORTER_DEVICE_ID_LENGTH)
        : "";
    if (!reportedBy && !reportedByDeviceId) continue;

    let reportedAt = 0;
    if (typeof obj.reportedAt === "number" && Number.isFinite(obj.reportedAt)) {
      reportedAt = Math.max(0, Math.trunc(obj.reportedAt));
    } else if (typeof obj.reportedAt === "string" && obj.reportedAt.trim()) {
      const parsed = Number.parseInt(obj.reportedAt.trim(), 10);
      if (Number.isFinite(parsed)) {
        reportedAt = Math.max(0, parsed);
      }
    }

    const entry: NoteReportEntry = {
      reportedBy,
      reportedByDeviceId,
      reportedAt,
    };
    const key = noteReportKey(entry);
    if (!byKey.has(key) && byKey.size >= MAX_REPORTS_PER_NOTE) {
      continue;
    }
    byKey.set(key, entry);
  }

  return Array.from(byKey.values()).sort(compareNoteReports);
}

export function parseNoteReports(raw: unknown): NoteReportEntry[] {
  if (Array.isArray(raw)) {
    return sanitizeNoteReports(raw);
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    return sanitizeNoteReports(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function mergeNoteReports(
  existing: NoteReportEntry[],
  incoming: NoteReportEntry[]
): { merged: NoteReportEntry[]; addedNew: boolean } {
  const cleanExisting = sanitizeNoteReports(existing);
  const cleanIncoming = sanitizeNoteReports(incoming);

  if (cleanIncoming.length === 0) {
    return { merged: cleanExisting, addedNew: false };
  }
  if (cleanExisting.length === 0) {
    return { merged: cleanIncoming, addedNew: true };
  }

  const byKey = new Map<string, NoteReportEntry>();
  for (const entry of cleanExisting) {
    byKey.set(noteReportKey(entry), entry);
  }

  let addedNew = false;
  for (const entry of cleanIncoming) {
    const key = noteReportKey(entry);
    if (!byKey.has(key)) {
      if (byKey.size >= MAX_REPORTS_PER_NOTE) {
        continue;
      }
      byKey.set(key, entry);
      addedNew = true;
    }
  }

  const merged = Array.from(byKey.values()).sort(compareNoteReports);
  return { merged, addedNew };
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

function parseNonNegativeInt(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(0, Math.trunc(raw));
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed)) {
      return Math.max(0, parsed);
    }
  }
  return 0;
}

function sanitizeBoundedString(raw: unknown, maxLen: number): string {
  if (raw === null || raw === undefined) return "";
  return String(raw).slice(0, maxLen);
}

function sanitizeRuleCodeList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const clean: string[] = [];
  for (const item of raw) {
    if (item === null || item === undefined) continue;
    const str = String(item).trim().slice(0, 64);
    if (!str) continue;
    clean.push(str);
    if (clean.length >= MAX_EDIT_RULE_CODES) break;
  }
  return clean;
}

function sanitizeNoteEditChanges(raw: unknown): NoteEditChanges {
  if (!isPlainObject(raw)) return {};
  const changes: NoteEditChanges = {};

  if (isPlainObject(raw.teamNumber)) {
    changes.teamNumber = {
      from: sanitizeBoundedString(raw.teamNumber.from, 64),
      to: sanitizeBoundedString(raw.teamNumber.to, 64),
    };
  }
  if (isPlainObject(raw.matchId)) {
    changes.matchId = {
      from:
        raw.matchId.from === null || raw.matchId.from === undefined
          ? null
          : sanitizeBoundedString(raw.matchId.from, 64),
      to:
        raw.matchId.to === null || raw.matchId.to === undefined
          ? null
          : sanitizeBoundedString(raw.matchId.to, 64),
    };
  }
  if (isPlainObject(raw.severity)) {
    changes.severity = {
      from: sanitizeBoundedString(raw.severity.from, 32),
      to: sanitizeBoundedString(raw.severity.to, 32),
    };
  }
  if (isPlainObject(raw.ruleCodes)) {
    changes.ruleCodes = {
      from: sanitizeRuleCodeList(raw.ruleCodes.from),
      to: sanitizeRuleCodeList(raw.ruleCodes.to),
    };
  }
  if (isPlainObject(raw.notes)) {
    changes.notes = {
      from: sanitizeBoundedString(raw.notes.from, MAX_EDIT_TEXT_LENGTH),
      to: sanitizeBoundedString(raw.notes.to, MAX_EDIT_TEXT_LENGTH),
    };
  }
  if (isPlainObject(raw.photoCount)) {
    changes.photoCount = {
      from: parseNonNegativeInt(raw.photoCount.from),
      to: parseNonNegativeInt(raw.photoCount.to),
    };
  }
  if (isPlainObject(raw.forJudges)) {
    changes.forJudges = {
      from: parseForJudges(raw.forJudges.from),
      to: parseForJudges(raw.forJudges.to),
    };
  }

  return changes;
}

function noteEditKey(entry: NoteEditEntry): string {
  return `${entry.editedAt}|${entry.editedByDeviceId}|${entry.editedBy}`;
}

function compareNoteEdits(a: NoteEditEntry, b: NoteEditEntry): number {
  if (a.editedAt !== b.editedAt) {
    return a.editedAt - b.editedAt;
  }
  return noteEditKey(a).localeCompare(noteEditKey(b));
}

export function sanitizeNoteEditHistory(raw: unknown): NoteEditEntry[] {
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<string, NoteEditEntry>();

  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const editedBy =
      typeof item.editedBy === "string"
        ? item.editedBy.trim().slice(0, MAX_REPORTER_NAME_LENGTH)
        : "";
    const editedByDeviceId =
      typeof item.editedByDeviceId === "string"
        ? item.editedByDeviceId.trim().slice(0, MAX_REPORTER_DEVICE_ID_LENGTH)
        : "";
    const editedAt = parseNonNegativeInt(item.editedAt);
    const changes = sanitizeNoteEditChanges(item.changes);

    if (!editedBy && !editedByDeviceId && Object.keys(changes).length === 0) {
      continue;
    }

    const entry: NoteEditEntry = {
      editedBy,
      editedByDeviceId,
      editedAt,
      changes,
    };
    const key = noteEditKey(entry);
    if (!byKey.has(key) && byKey.size >= MAX_EDIT_HISTORY_PER_NOTE) {
      continue;
    }
    byKey.set(key, entry);
  }

  return Array.from(byKey.values()).sort(compareNoteEdits);
}

export function parseNoteEditHistory(raw: unknown): NoteEditEntry[] {
  if (Array.isArray(raw)) {
    return sanitizeNoteEditHistory(raw);
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    return sanitizeNoteEditHistory(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function mergeNoteEditHistories(
  existing: NoteEditEntry[],
  incoming: NoteEditEntry[]
): { merged: NoteEditEntry[]; addedNew: boolean } {
  const cleanExisting = sanitizeNoteEditHistory(existing);
  const cleanIncoming = sanitizeNoteEditHistory(incoming);

  if (cleanIncoming.length === 0) {
    return { merged: cleanExisting, addedNew: false };
  }
  if (cleanExisting.length === 0) {
    return { merged: cleanIncoming, addedNew: true };
  }

  const byKey = new Map<string, NoteEditEntry>();
  for (const entry of cleanExisting) {
    byKey.set(noteEditKey(entry), entry);
  }

  let addedNew = false;
  for (const entry of cleanIncoming) {
    const key = noteEditKey(entry);
    if (!byKey.has(key)) {
      if (byKey.size >= MAX_EDIT_HISTORY_PER_NOTE) {
        continue;
      }
      byKey.set(key, entry);
      addedNew = true;
    }
  }

  const merged = Array.from(byKey.values()).sort(compareNoteEdits);
  return { merged, addedNew };
}
