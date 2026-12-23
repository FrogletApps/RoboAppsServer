import {
  MAX_PHOTOS_PER_NOTE,
  MAX_REPORTS_PER_NOTE,
  type NoteReportEntry,
} from "./types.js";

const MAX_REPORTER_NAME_LENGTH = 200;
const MAX_REPORTER_DEVICE_ID_LENGTH = 128;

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
