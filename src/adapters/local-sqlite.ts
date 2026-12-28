import { DatabaseSync } from "node:sqlite";
import {
  type StorageAdapter,
  type PhotoBlobStore,
  type EventRecord,
  type IncidentNoteRecord,
  type NotePhotoMeta,
  type PurgeExpiredSessionsResult,
  type ShareSessionRecord,
  type ShareSessionSettingsUpdate,
  type ShareParticipant,
  type ShareParticipantRole,
  ShareIdCollisionError,
  isShareIdUniqueConstraintError,
} from "../core/types.js";
import {
  applyAdminTransfer,
  applyParticipantRoleUpdate,
  computeParticipantRemoval,
  isParticipantAdmin,
} from "../core/share-roles.js";
import {
  mergeNoteEditHistories,
  mergeNoteReports,
  parseForJudges,
  parseNoteEditHistory,
  parseNoteReports,
  parseOptionalForJudges,
  parsePhotoIds,
  sanitizeNoteEditHistory,
  sanitizeNoteReports,
  sanitizePhotoIds,
} from "../core/note-fields.js";

export class LocalSqliteAdapter implements StorageAdapter, PhotoBlobStore {
  private db: DatabaseSync;

  constructor(dbPath: string = "roboref.sqlite") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        sku TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        program TEXT NOT NULL,
        season TEXT NOT NULL,
        startDate TEXT NOT NULL,
        endDate TEXT NOT NULL,
        updatedAt INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        sku TEXT NOT NULL,
        shareId TEXT,
        teamNumber TEXT NOT NULL,
        matchId TEXT,
        ruleCodes TEXT NOT NULL,
        severity TEXT NOT NULL,
        notes TEXT NOT NULL,
        refereeName TEXT NOT NULL,
        deviceId TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        editHistory TEXT NOT NULL DEFAULT '[]',
        photoIds TEXT NOT NULL DEFAULT '[]',
        reports TEXT NOT NULL DEFAULT '[]',
        forJudges INTEGER NOT NULL DEFAULT 0,
        isDeleted INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_notes_sku_ver ON notes (sku, version);

      CREATE TABLE IF NOT EXISTS share_sessions (
        id TEXT PRIMARY KEY,
        sku TEXT NOT NULL,
        adminDeviceId TEXT NOT NULL,
        adminRefereeName TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        participantsJson TEXT NOT NULL,
        escalateToDqThreshold INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_share_sessions_sku ON share_sessions (sku);
      CREATE INDEX IF NOT EXISTS idx_share_sessions_updated ON share_sessions (updatedAt);

      CREATE TABLE IF NOT EXISTS note_photos (
        id TEXT PRIMARY KEY,
        noteId TEXT NOT NULL,
        sku TEXT NOT NULL,
        shareId TEXT NOT NULL,
        deviceId TEXT NOT NULL,
        mimeType TEXT NOT NULL,
        sizeBytes INTEGER NOT NULL,
        createdAt INTEGER NOT NULL,
        objectKey TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_note_photos_note_share ON note_photos (noteId, shareId);
      CREATE INDEX IF NOT EXISTS idx_note_photos_share ON note_photos (shareId);
      CREATE INDEX IF NOT EXISTS idx_note_photos_created ON note_photos (createdAt);

      CREATE TABLE IF NOT EXISTS note_photo_blobs (
        objectKey TEXT PRIMARY KEY,
        mimeType TEXT NOT NULL,
        data BLOB NOT NULL
      );
    `);

    // Idempotent migrations for existing databases missing newer notes columns
    const noteColumns = this.db.prepare("PRAGMA table_info(notes)").all() as { name: string }[];
    if (!noteColumns.some((col) => col.name === "shareId")) {
      this.db.exec("ALTER TABLE notes ADD COLUMN shareId TEXT;");
    }
    if (!noteColumns.some((col) => col.name === "editHistory")) {
      this.db.exec("ALTER TABLE notes ADD COLUMN editHistory TEXT NOT NULL DEFAULT '[]';");
    }
    if (!noteColumns.some((col) => col.name === "photoIds")) {
      this.db.exec("ALTER TABLE notes ADD COLUMN photoIds TEXT NOT NULL DEFAULT '[]';");
    }
    if (!noteColumns.some((col) => col.name === "reports")) {
      this.db.exec("ALTER TABLE notes ADD COLUMN reports TEXT NOT NULL DEFAULT '[]';");
    }
    if (!noteColumns.some((col) => col.name === "forJudges")) {
      this.db.exec("ALTER TABLE notes ADD COLUMN forJudges INTEGER NOT NULL DEFAULT 0;");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_notes_share_ver ON notes (sku, shareId, version);");

    // Idempotent migration for existing databases missing escalateToDqThreshold on share_sessions
    const shareColumns = this.db.prepare("PRAGMA table_info(share_sessions)").all() as { name: string }[];
    if (!shareColumns.some((col) => col.name === "escalateToDqThreshold")) {
      this.db.exec("ALTER TABLE share_sessions ADD COLUMN escalateToDqThreshold INTEGER;");
    }
  }

  async getEvent(sku: string): Promise<EventRecord | null> {
    const row = this.db.prepare("SELECT * FROM events WHERE sku = ?").get(sku) as EventRecord | undefined;
    return row || null;
  }

  async saveEvent(event: EventRecord): Promise<void> {
    const stmt = this.db.prepare(`
      INSERT INTO events (sku, name, program, season, startDate, endDate, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sku) DO UPDATE SET
        name=excluded.name,
        program=excluded.program,
        season=excluded.season,
        startDate=excluded.startDate,
        endDate=excluded.endDate,
        updatedAt=excluded.updatedAt
    `);
    stmt.run(event.sku, event.name, event.program, event.season, event.startDate, event.endDate, event.updatedAt);
  }

  async getNotesSince(sku: string, sinceVersion: number, shareId?: string): Promise<IncidentNoteRecord[]> {
    const rows = shareId
      ? (this.db
          .prepare("SELECT * FROM notes WHERE sku = ? AND shareId = ? AND version > ? ORDER BY version ASC")
          .all(sku, shareId, sinceVersion) as any[])
      : (this.db
          .prepare("SELECT * FROM notes WHERE sku = ? AND version > ? ORDER BY version ASC")
          .all(sku, sinceVersion) as any[]);

    return rows.map((r) => ({
      ...r,
      shareId: r.shareId ?? undefined,
      isDeleted: Boolean(r.isDeleted),
      forJudges: parseForJudges(r.forJudges),
      ruleCodes: JSON.parse(r.ruleCodes),
      editHistory: parseNoteEditHistory(r.editHistory),
      photoIds: parsePhotoIds(r.photoIds),
      reports: parseNoteReports(r.reports),
    }));
  }

  async applyNoteChanges(sku: string, changes: IncidentNoteRecord[], shareId?: string): Promise<{ latestVersion: number }> {
    const maxVerRow = shareId
      ? (this.db
          .prepare("SELECT MAX(version) as maxVer FROM notes WHERE sku = ? AND shareId = ?")
          .get(sku, shareId) as { maxVer: number | null })
      : (this.db
          .prepare("SELECT MAX(version) as maxVer FROM notes WHERE sku = ?")
          .get(sku) as { maxVer: number | null });
    let currentMax = maxVerRow?.maxVer ?? 0;

    if (!changes || changes.length === 0) {
      return { latestVersion: currentMax };
    }

    const selectExistingStmt = this.db.prepare(
      "SELECT shareId, updatedAt, editHistory, reports, forJudges FROM notes WHERE id = ?"
    );
    const upsertStmt = this.db.prepare(`
      INSERT INTO notes (id, sku, shareId, teamNumber, matchId, ruleCodes, severity, notes, refereeName, deviceId, createdAt, updatedAt, editHistory, photoIds, reports, forJudges, isDeleted, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        sku=excluded.sku,
        shareId=COALESCE(notes.shareId, excluded.shareId),
        teamNumber=excluded.teamNumber,
        matchId=excluded.matchId,
        ruleCodes=excluded.ruleCodes,
        severity=excluded.severity,
        notes=excluded.notes,
        refereeName=excluded.refereeName,
        deviceId=excluded.deviceId,
        createdAt=excluded.createdAt,
        updatedAt=excluded.updatedAt,
        editHistory=excluded.editHistory,
        photoIds=excluded.photoIds,
        reports=excluded.reports,
        forJudges=CASE WHEN ? = 1 THEN excluded.forJudges ELSE notes.forJudges END,
        isDeleted=excluded.isDeleted,
        version=excluded.version
      WHERE excluded.updatedAt > notes.updatedAt
        AND (notes.shareId IS NULL OR excluded.shareId IS NULL OR notes.shareId = excluded.shareId)
    `);
    const mergeAppendOnlyStmt = this.db.prepare(`
      UPDATE notes
      SET editHistory = ?, reports = ?, version = ?
      WHERE id = ?
        AND (shareId IS NULL OR ? IS NULL OR shareId = ?)
    `);

    this.db.exec("BEGIN;");
    try {
      for (const record of changes) {
        const effectiveShareId = shareId ?? record.shareId ?? null;
        const cleanPhotoIds = sanitizePhotoIds(record.photoIds);
        const incomingEditHistory = sanitizeNoteEditHistory(record.editHistory);
        const incomingReports = sanitizeNoteReports(record.reports);
        const incomingForJudges = parseOptionalForJudges(record.forJudges);

        const existing = selectExistingStmt.get(record.id) as
          | {
              shareId: string | null;
              updatedAt: number;
              editHistory: string | null;
              reports: string | null;
              forJudges: number | null;
            }
          | undefined;

        if (existing) {
          const existingShareId = existing.shareId ?? null;
          const sameSession =
            existingShareId === null ||
            effectiveShareId === null ||
            existingShareId === effectiveShareId;
          if (!sameSession) {
            continue;
          }

          const existingEditHistory = parseNoteEditHistory(existing.editHistory);
          const { merged: mergedEditHistory, addedNew: addedNewEditHistory } =
            mergeNoteEditHistories(existingEditHistory, incomingEditHistory);
          const existingReports = parseNoteReports(existing.reports);
          const { merged: mergedReports, addedNew: addedNewReports } = mergeNoteReports(
            existingReports,
            incomingReports
          );

          if (record.updatedAt > Number(existing.updatedAt ?? 0)) {
            currentMax += 1;
            const finalForJudges =
              incomingForJudges !== undefined ? incomingForJudges : parseForJudges(existing.forJudges);
            upsertStmt.run(
              record.id,
              sku || record.sku,
              effectiveShareId,
              record.teamNumber,
              record.matchId ?? null,
              JSON.stringify(record.ruleCodes || []),
              record.severity,
              record.notes,
              record.refereeName,
              record.deviceId,
              record.createdAt,
              record.updatedAt,
              JSON.stringify(mergedEditHistory),
              JSON.stringify(cleanPhotoIds),
              JSON.stringify(mergedReports),
              finalForJudges ? 1 : 0,
              record.isDeleted ? 1 : 0,
              currentMax,
              incomingForJudges !== undefined ? 1 : 0
            );
          } else if (addedNewReports || addedNewEditHistory) {
            currentMax += 1;
            mergeAppendOnlyStmt.run(
              JSON.stringify(mergedEditHistory),
              JSON.stringify(mergedReports),
              currentMax,
              record.id,
              effectiveShareId,
              effectiveShareId
            );
          }
        } else {
          currentMax += 1;
          const finalForJudges = incomingForJudges ?? false;
          upsertStmt.run(
            record.id,
            sku || record.sku,
            effectiveShareId,
            record.teamNumber,
            record.matchId ?? null,
            JSON.stringify(record.ruleCodes || []),
            record.severity,
            record.notes,
            record.refereeName,
            record.deviceId,
            record.createdAt,
            record.updatedAt,
            JSON.stringify(incomingEditHistory),
            JSON.stringify(cleanPhotoIds),
            JSON.stringify(incomingReports),
            finalForJudges ? 1 : 0,
            record.isDeleted ? 1 : 0,
            currentMax,
            incomingForJudges !== undefined ? 1 : 0
          );
        }
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    return { latestVersion: currentMax };
  }

  private mapShareRow(row: any): ShareSessionRecord {
    const rawThreshold = row.escalateToDqThreshold;
    const hasThreshold =
      rawThreshold !== undefined &&
      rawThreshold !== null &&
      Number.isFinite(Number(rawThreshold));
    return {
      id: row.id,
      sku: row.sku,
      adminDeviceId: row.adminDeviceId,
      adminRefereeName: row.adminRefereeName,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...(hasThreshold ? { escalateToDqThreshold: Number(rawThreshold) } : {}),
      participants: JSON.parse(row.participantsJson || "[]"),
    };
  }

  async createShareSession(session: ShareSessionRecord): Promise<ShareSessionRecord> {
    const stmt = this.db.prepare(`
      INSERT INTO share_sessions (id, sku, adminDeviceId, adminRefereeName, createdAt, updatedAt, participantsJson, escalateToDqThreshold)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    try {
      stmt.run(
        session.id,
        session.sku,
        session.adminDeviceId,
        session.adminRefereeName,
        session.createdAt,
        session.updatedAt,
        JSON.stringify(session.participants),
        session.escalateToDqThreshold ?? null
      );
    } catch (err) {
      if (isShareIdUniqueConstraintError(err)) {
        throw new ShareIdCollisionError(session.id, { cause: err });
      }
      throw err;
    }
    return session;
  }

  async updateShareSettings(
    shareId: string,
    settings: ShareSessionSettingsUpdate
  ): Promise<ShareSessionRecord | null> {
    const session = await this.getShareSession(shareId);
    if (!session) return null;

    if (settings.escalateToDqThreshold !== undefined) {
      session.escalateToDqThreshold = settings.escalateToDqThreshold;
    }
    session.updatedAt = Date.now();

    this.db
      .prepare("UPDATE share_sessions SET escalateToDqThreshold = ?, updatedAt = ? WHERE id = ?")
      .run(session.escalateToDqThreshold ?? null, session.updatedAt, shareId);

    return session;
  }

  async getShareSession(id: string): Promise<ShareSessionRecord | null> {
    const row = this.db.prepare("SELECT * FROM share_sessions WHERE id = ?").get(id) as any;
    if (!row) return null;
    return this.mapShareRow(row);
  }

  async getActiveSharesForSku(sku: string): Promise<ShareSessionRecord[]> {
    const rows = this.db.prepare("SELECT * FROM share_sessions WHERE sku = ? ORDER BY createdAt DESC").all(sku) as any[];
    return rows.map((r) => this.mapShareRow(r));
  }

  async getShareSessionsForDevice(deviceId: string): Promise<ShareSessionRecord[]> {
    // Optimize session lookup in SQLite by searching for deviceId inside participantsJson or adminDeviceId
    const escapedDeviceId = JSON.stringify(deviceId)
      .slice(1, -1)
      .replace(/\\/g, "\\\\")
      .replace(/%/g, "\\%")
      .replace(/_/g, "\\_");
    const rows = this.db
      .prepare("SELECT * FROM share_sessions WHERE adminDeviceId = ? OR participantsJson LIKE ? ESCAPE '\\'")
      .all(deviceId, `%"deviceId":"${escapedDeviceId}"%`) as any[];
    return rows
      .map((r) => this.mapShareRow(r))
      .filter((s) => s.participants.some((p) => p.deviceId === deviceId) || s.adminDeviceId === deviceId);
  }

  async addParticipant(shareId: string, participant: ShareParticipant): Promise<ShareSessionRecord | null> {
    const session = await this.getShareSession(shareId);
    if (!session) return null;

    const existingIdx = session.participants.findIndex((p: ShareParticipant) => p.deviceId === participant.deviceId);
    if (existingIdx >= 0) {
      const existing = session.participants[existingIdx];
      const oldName = existing.refereeName?.trim();
      const newName = participant.refereeName?.trim();
      const previousNames = Array.isArray(existing.previousNames) ? [...existing.previousNames] : [];
      if (oldName && newName && oldName !== newName && !previousNames.includes(oldName)) {
        previousNames.push(oldName);
      }
      const preservedRole: ShareParticipantRole =
        isParticipantAdmin(session, existing) || participant.role === "admin"
          ? "admin"
          : "member";
      session.participants[existingIdx] = {
        ...existing,
        refereeName: newName,
        role: preservedRole,
        previousNames,
        joinedAt: participant.joinedAt,
        ...(participant.tokenHash ? { tokenHash: participant.tokenHash } : {}),
      };
      if (session.adminDeviceId === participant.deviceId) {
        session.adminRefereeName = newName;
      }
    } else {
      session.participants.push({
        ...participant,
        previousNames: participant.previousNames ?? [],
      });
      if (session.adminDeviceId === participant.deviceId) {
        session.adminRefereeName = participant.refereeName;
      }
    }
    session.updatedAt = Date.now();

    const stmt = this.db.prepare("UPDATE share_sessions SET participantsJson = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?");
    stmt.run(JSON.stringify(session.participants), session.adminRefereeName, session.updatedAt, shareId);
    return session;
  }

  async updateParticipantName(
    deviceId: string,
    newRefereeName: string,
    shareId?: string
  ): Promise<ShareSessionRecord[]> {
    const trimmedNewName = newRefereeName.trim();
    if (!trimmedNewName) return [];

    let targetSessions: ShareSessionRecord[] = [];
    if (shareId) {
      const s = await this.getShareSession(shareId);
      if (s && (s.participants.some((p) => p.deviceId === deviceId) || s.adminDeviceId === deviceId)) {
        targetSessions.push(s);
      }
    } else {
      targetSessions = await this.getShareSessionsForDevice(deviceId);
    }

    const updatedSessions: ShareSessionRecord[] = [];
    const stmt = this.db.prepare("UPDATE share_sessions SET participantsJson = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?");

    for (const session of targetSessions) {
      let changed = false;
      const existingIdx = session.participants.findIndex((p) => p.deviceId === deviceId);
      if (existingIdx >= 0) {
        const existing = session.participants[existingIdx];
        const oldName = existing.refereeName?.trim();
        if (oldName !== trimmedNewName) {
          const previousNames = Array.isArray(existing.previousNames) ? [...existing.previousNames] : [];
          if (oldName && !previousNames.includes(oldName)) {
            previousNames.push(oldName);
          }
          session.participants[existingIdx] = {
            ...existing,
            refereeName: trimmedNewName,
            previousNames,
          };
          changed = true;
        }
      }
      if (session.adminDeviceId === deviceId && session.adminRefereeName !== trimmedNewName) {
        session.adminRefereeName = trimmedNewName;
        changed = true;
      }

      if (changed) {
        session.updatedAt = Date.now();
        stmt.run(JSON.stringify(session.participants), session.adminRefereeName, session.updatedAt, session.id);
        updatedSessions.push(session);
      } else {
        updatedSessions.push(session);
      }
    }

    return updatedSessions;
  }

  async updateParticipantRole(
    shareId: string,
    targetDeviceId: string,
    role: ShareParticipantRole
  ): Promise<ShareSessionRecord | null> {
    const session = await this.getShareSession(shareId);
    if (!session) return null;

    const updated = applyParticipantRoleUpdate(session, targetDeviceId, role);
    if (!updated) return null;

    const stmt = this.db.prepare(
      "UPDATE share_sessions SET participantsJson = ?, adminDeviceId = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
    );
    stmt.run(
      JSON.stringify(updated.participants),
      updated.adminDeviceId,
      updated.adminRefereeName,
      updated.updatedAt,
      shareId
    );
    return updated;
  }

  private deleteSessionAndData(shareId: string, sku: string): string[] {
    const photoRows = this.db
      .prepare("SELECT objectKey FROM note_photos WHERE shareId = ?")
      .all(shareId) as { objectKey: string }[];
    const deletedPhotoKeys = photoRows.map((r) => r.objectKey).filter(Boolean);

    this.db.exec("BEGIN;");
    try {
      this.db.prepare("DELETE FROM share_sessions WHERE id = ?").run(shareId);
      this.db
        .prepare(
          "DELETE FROM notes WHERE shareId = ? OR (sku = ? AND shareId IS NULL AND NOT EXISTS (SELECT 1 FROM share_sessions WHERE sku = ? AND id != ?))"
        )
        .run(shareId, sku, sku, shareId);
      this.db.prepare("DELETE FROM note_photos WHERE shareId = ?").run(shareId);
      for (const key of deletedPhotoKeys) {
        this.db.prepare("DELETE FROM note_photo_blobs WHERE objectKey = ?").run(key);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    return deletedPhotoKeys;
  }

  async transferAdmin(
    shareId: string,
    currentAdminDeviceId: string,
    newAdminDeviceId: string
  ): Promise<ShareSessionRecord | null> {
    const session = await this.getShareSession(shareId);
    if (!session) return null;

    const updated = applyAdminTransfer(session, currentAdminDeviceId, newAdminDeviceId);
    if (!updated) return null;

    const stmt = this.db.prepare(
      "UPDATE share_sessions SET participantsJson = ?, adminDeviceId = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
    );
    stmt.run(
      JSON.stringify(updated.participants),
      updated.adminDeviceId,
      updated.adminRefereeName,
      updated.updatedAt,
      shareId
    );
    return updated;
  }

  async closeShareSession(
    shareId: string
  ): Promise<{ deleted: boolean; deletedPhotoKeys: string[] }> {
    const session = await this.getShareSession(shareId);
    if (!session) {
      return { deleted: false, deletedPhotoKeys: [] };
    }

    const deletedPhotoKeys = this.deleteSessionAndData(shareId, session.sku);
    return { deleted: true, deletedPhotoKeys };
  }

  async removeParticipant(
    shareId: string,
    deviceId: string
  ): Promise<{ session: ShareSessionRecord | null; deleted: boolean; deletedPhotoKeys?: string[] }> {
    const session = await this.getShareSession(shareId);
    if (!session) {
      return { session: null, deleted: false };
    }

    const removal = computeParticipantRemoval(session, deviceId);

    if (removal.deleted) {
      // Last participant (or admin when alone) left -> delete share session and purge only its notes & photos
      const deletedPhotoKeys = this.deleteSessionAndData(shareId, session.sku);
      return { session: null, deleted: true, deletedPhotoKeys };
    }

    const updated = removal.session;
    const stmt = this.db.prepare(
      "UPDATE share_sessions SET participantsJson = ?, adminDeviceId = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
    );
    stmt.run(
      JSON.stringify(updated.participants),
      updated.adminDeviceId,
      updated.adminRefereeName,
      updated.updatedAt,
      shareId
    );

    return { session: updated, deleted: false };
  }

  async deleteShareSession(shareId: string): Promise<void> {
    this.db.prepare("DELETE FROM share_sessions WHERE id = ?").run(shareId);
  }

  async touchShareSession(shareId: string, updatedAt: number = Date.now()): Promise<void> {
    this.db
      .prepare("UPDATE share_sessions SET updatedAt = ? WHERE id = ? AND updatedAt < ?")
      .run(updatedAt, shareId, updatedAt);
  }

  async purgeExpiredSessions(cutoffTimestampMs: number): Promise<PurgeExpiredSessionsResult> {
    const expiredSessions = this.db
      .prepare("SELECT id, sku FROM share_sessions WHERE updatedAt < ?")
      .all(cutoffTimestampMs) as { id: string; sku: string }[];
    if (expiredSessions.length === 0) {
      return { purgedSessionIds: [], deletedPhotoKeys: [] };
    }

    const purgedSessionIds: string[] = [];
    const deletedPhotoKeys: string[] = [];

    this.db.exec("BEGIN;");
    try {
      for (const { id, sku } of expiredSessions) {
        const photoRows = this.db
          .prepare("SELECT objectKey FROM note_photos WHERE shareId = ?")
          .all(id) as { objectKey: string }[];
        const sessionPhotoKeys = photoRows.map((r) => r.objectKey).filter(Boolean);
        deletedPhotoKeys.push(...sessionPhotoKeys);

        this.db.prepare("DELETE FROM share_sessions WHERE id = ?").run(id);
        this.db
          .prepare(
            "DELETE FROM notes WHERE shareId = ? OR (sku = ? AND shareId IS NULL AND NOT EXISTS (SELECT 1 FROM share_sessions WHERE sku = ? AND id != ?))"
          )
          .run(id, sku, sku, id);
        this.db.prepare("DELETE FROM note_photos WHERE shareId = ?").run(id);
        for (const key of sessionPhotoKeys) {
          this.db.prepare("DELETE FROM note_photo_blobs WHERE objectKey = ?").run(key);
        }
        purgedSessionIds.push(id);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    return { purgedSessionIds, deletedPhotoKeys };
  }

  async purgeSkuNotes(sku: string): Promise<void> {
    this.db.prepare("DELETE FROM notes WHERE sku = ?").run(sku);
  }

  async savePhotoMeta(meta: NotePhotoMeta): Promise<void> {
    this.db
      .prepare(`
        INSERT INTO note_photos (id, noteId, sku, shareId, deviceId, mimeType, sizeBytes, createdAt, objectKey)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          noteId=excluded.noteId,
          mimeType=excluded.mimeType,
          sizeBytes=excluded.sizeBytes,
          createdAt=excluded.createdAt,
          objectKey=excluded.objectKey
        WHERE note_photos.shareId = excluded.shareId
      `)
      .run(
        meta.id,
        meta.noteId,
        meta.sku,
        meta.shareId,
        meta.deviceId,
        meta.mimeType,
        meta.sizeBytes,
        meta.createdAt,
        meta.objectKey
      );
  }

  async getPhotoMeta(id: string): Promise<NotePhotoMeta | null> {
    const row = this.db
      .prepare("SELECT * FROM note_photos WHERE id = ?")
      .get(id) as NotePhotoMeta | undefined;
    return row || null;
  }

  async countNotePhotos(noteId: string, shareId: string): Promise<number> {
    const row = this.db
      .prepare("SELECT COUNT(*) as cnt FROM note_photos WHERE noteId = ? AND shareId = ?")
      .get(noteId, shareId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  async deletePhotoMeta(id: string): Promise<NotePhotoMeta | null> {
    const existing = await this.getPhotoMeta(id);
    if (!existing) return null;
    this.db.prepare("DELETE FROM note_photos WHERE id = ?").run(id);
    return existing;
  }

  async purgeExpiredPhotos(cutoffTimestampMs: number): Promise<string[]> {
    const rows = this.db
      .prepare("SELECT objectKey FROM note_photos WHERE createdAt < ?")
      .all(cutoffTimestampMs) as { objectKey: string }[];
    if (rows.length === 0) return [];

    const keys = rows.map((r) => r.objectKey).filter(Boolean);
    this.db.exec("BEGIN;");
    try {
      this.db.prepare("DELETE FROM note_photos WHERE createdAt < ?").run(cutoffTimestampMs);
      for (const key of keys) {
        this.db.prepare("DELETE FROM note_photo_blobs WHERE objectKey = ?").run(key);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
    return keys;
  }

  // PhotoBlobStore implementation backed by local SQLite (for Raspberry Pi / LAN server)
  async put(key: string, data: Uint8Array, contentType: string): Promise<void> {
    this.db
      .prepare(`
        INSERT INTO note_photo_blobs (objectKey, mimeType, data)
        VALUES (?, ?, ?)
        ON CONFLICT(objectKey) DO UPDATE SET
          mimeType=excluded.mimeType,
          data=excluded.data
      `)
      .run(key, contentType, data);
  }

  async get(key: string): Promise<{ data: Uint8Array; contentType: string } | null> {
    const row = this.db
      .prepare("SELECT mimeType, data FROM note_photo_blobs WHERE objectKey = ?")
      .get(key) as { mimeType: string; data: Uint8Array } | undefined;
    if (!row || !row.data) return null;
    return {
      data: new Uint8Array(row.data),
      contentType: row.mimeType || "image/jpeg",
    };
  }

  async delete(keys: string[]): Promise<void> {
    if (!keys.length) return;
    const stmt = this.db.prepare("DELETE FROM note_photo_blobs WHERE objectKey = ?");
    for (const key of keys) {
      stmt.run(key);
    }
  }
}
