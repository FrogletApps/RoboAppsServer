import type { D1Database } from "@cloudflare/workers-types";
import {
  type StorageAdapter,
  type EventRecord,
  type IncidentNoteRecord,
  type NoteEditEntry,
  type NotePhotoMeta,
  type NoteReportEntry,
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

export class CloudflareD1Adapter implements StorageAdapter {
  private db: D1Database;
  private initialized = false;

  constructor(d1: D1Database) {
    this.db = d1;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    try {
      await this.db.batch([
        this.db.prepare(`
          CREATE TABLE IF NOT EXISTS events (
            sku TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            program TEXT NOT NULL,
            season TEXT NOT NULL,
            startDate TEXT NOT NULL,
            endDate TEXT NOT NULL,
            updatedAt INTEGER NOT NULL
          )
        `),
        this.db.prepare(`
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
          )
        `),
        this.db.prepare(`
          CREATE INDEX IF NOT EXISTS idx_notes_sku_ver ON notes (sku, version)
        `),
        this.db.prepare(`
          CREATE TABLE IF NOT EXISTS share_sessions (
            id TEXT PRIMARY KEY,
            sku TEXT NOT NULL,
            adminDeviceId TEXT NOT NULL,
            adminRefereeName TEXT NOT NULL,
            createdAt INTEGER NOT NULL,
            updatedAt INTEGER NOT NULL,
            participantsJson TEXT NOT NULL,
            escalateToDqThreshold INTEGER
          )
        `),
        this.db.prepare(`
          CREATE INDEX IF NOT EXISTS idx_share_sessions_sku ON share_sessions (sku)
        `),
      ]);

      // Idempotent migrations for existing databases missing newer notes columns
      const { results: noteColumns } = await this.db
        .prepare("PRAGMA table_info(notes)")
        .all<{ name: string }>();
      const addNoteColumnIfMissing = async (columnName: string, alterSql: string) => {
        if (!noteColumns?.some((col) => col.name === columnName)) {
          try {
            await this.db.prepare(alterSql).run();
          } catch (migrationError: any) {
            if (!String(migrationError?.message || "").toLowerCase().includes("duplicate column")) {
              throw migrationError;
            }
          }
        }
      };
      await addNoteColumnIfMissing("shareId", "ALTER TABLE notes ADD COLUMN shareId TEXT");
      await addNoteColumnIfMissing(
        "editHistory",
        "ALTER TABLE notes ADD COLUMN editHistory TEXT NOT NULL DEFAULT '[]'"
      );
      await addNoteColumnIfMissing(
        "photoIds",
        "ALTER TABLE notes ADD COLUMN photoIds TEXT NOT NULL DEFAULT '[]'"
      );
      await addNoteColumnIfMissing(
        "reports",
        "ALTER TABLE notes ADD COLUMN reports TEXT NOT NULL DEFAULT '[]'"
      );
      await addNoteColumnIfMissing(
        "forJudges",
        "ALTER TABLE notes ADD COLUMN forJudges INTEGER NOT NULL DEFAULT 0"
      );
      await this.db
        .prepare("CREATE INDEX IF NOT EXISTS idx_notes_share_ver ON notes (sku, shareId, version)")
        .run();

      // Photo metadata table (blobs stored in R2)
      await this.db
        .prepare(`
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
          )
        `)
        .run();
      await this.db
        .prepare("CREATE INDEX IF NOT EXISTS idx_note_photos_note_share ON note_photos (noteId, shareId)")
        .run();
      await this.db
        .prepare("CREATE INDEX IF NOT EXISTS idx_note_photos_share ON note_photos (shareId)")
        .run();
      await this.db
        .prepare("CREATE INDEX IF NOT EXISTS idx_note_photos_created ON note_photos (createdAt)")
        .run();
      await this.db
        .prepare("CREATE INDEX IF NOT EXISTS idx_share_sessions_updated ON share_sessions (updatedAt)")
        .run();

      // Idempotent migration for existing databases missing escalateToDqThreshold on share_sessions
      const { results: shareColumns } = await this.db
        .prepare("PRAGMA table_info(share_sessions)")
        .all<{ name: string }>();
      if (!shareColumns?.some((col) => col.name === "escalateToDqThreshold")) {
        try {
          await this.db
            .prepare("ALTER TABLE share_sessions ADD COLUMN escalateToDqThreshold INTEGER")
            .run();
        } catch (migrationError: any) {
          if (!String(migrationError?.message || "").toLowerCase().includes("duplicate column")) {
            throw migrationError;
          }
        }
      }

      this.initialized = true;
    } catch (e) {
      console.error("CloudflareD1Adapter init error:", e);
      throw e;
    }
  }

  async getEvent(sku: string): Promise<EventRecord | null> {
    const result = await this.db.prepare("SELECT * FROM events WHERE sku = ?").bind(sku).first<EventRecord>();
    return result || null;
  }

  async saveEvent(event: EventRecord): Promise<void> {
    await this.db.prepare(`
      INSERT INTO events (sku, name, program, season, startDate, endDate, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sku) DO UPDATE SET
        name=excluded.name,
        program=excluded.program,
        season=excluded.season,
        startDate=excluded.startDate,
        endDate=excluded.endDate,
        updatedAt=excluded.updatedAt
    `).bind(
      event.sku, event.name, event.program, event.season, event.startDate, event.endDate, event.updatedAt
    ).run();
  }

  async getNotesSince(sku: string, sinceVersion: number, shareId?: string): Promise<IncidentNoteRecord[]> {
    const { results } = shareId
      ? await this.db
          .prepare("SELECT * FROM notes WHERE sku = ? AND shareId = ? AND version > ? ORDER BY version ASC")
          .bind(sku, shareId, sinceVersion)
          .all<any>()
      : await this.db
          .prepare("SELECT * FROM notes WHERE sku = ? AND version > ? ORDER BY version ASC")
          .bind(sku, sinceVersion)
          .all<any>();

    return (results || []).map((r) => ({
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
      ? await this.db
          .prepare("SELECT MAX(version) as maxVer FROM notes WHERE sku = ? AND shareId = ?")
          .bind(sku, shareId)
          .first<{ maxVer: number | null }>()
      : await this.db
          .prepare("SELECT MAX(version) as maxVer FROM notes WHERE sku = ?")
          .bind(sku)
          .first<{ maxVer: number | null }>();
    let currentMax = maxVerRow?.maxVer ?? 0;

    if (!changes || changes.length === 0) {
      return { latestVersion: currentMax };
    }

    const existingById = new Map<
      string,
      {
        shareId: string | null;
        updatedAt: number;
        editHistory: NoteEditEntry[];
        reports: NoteReportEntry[];
        forJudges: boolean;
      }
    >();
    const uniqueIds = Array.from(new Set(changes.map((c) => c.id).filter(Boolean)));
    const D1_QUERY_PARAM_LIMIT = 90;
    for (let i = 0; i < uniqueIds.length; i += D1_QUERY_PARAM_LIMIT) {
      const idChunk = uniqueIds.slice(i, i + D1_QUERY_PARAM_LIMIT);
      const placeholders = idChunk.map(() => "?").join(", ");
      const { results } = await this.db
        .prepare(
          `SELECT id, shareId, updatedAt, editHistory, reports, forJudges FROM notes WHERE id IN (${placeholders})`
        )
        .bind(...idChunk)
        .all<{
          id: string;
          shareId: string | null;
          updatedAt: number;
          editHistory: string | null;
          reports: string | null;
          forJudges: number | null;
        }>();
      for (const row of results || []) {
        existingById.set(row.id, {
          shareId: row.shareId ?? null,
          updatedAt: Number(row.updatedAt ?? 0),
          editHistory: parseNoteEditHistory(row.editHistory),
          reports: parseNoteReports(row.reports),
          forJudges: parseForJudges(row.forJudges),
        });
      }
    }

    const D1_BATCH_LIMIT = 100;
    const insertSql = `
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
    `;
    const mergeAppendOnlySql = `
      UPDATE notes
      SET editHistory = ?, reports = ?, version = ?
      WHERE id = ?
        AND (shareId IS NULL OR ? IS NULL OR shareId = ?)
    `;

    const pendingStatements: ReturnType<D1Database["prepare"]>[] = [];

    for (const record of changes) {
      const effectiveShareId = shareId ?? record.shareId ?? null;
      const cleanPhotoIds = sanitizePhotoIds(record.photoIds);
      const incomingEditHistory = sanitizeNoteEditHistory(record.editHistory);
      const incomingReports = sanitizeNoteReports(record.reports);
      const incomingForJudges = parseOptionalForJudges(record.forJudges);
      const existing = existingById.get(record.id);

      if (existing) {
        const sameSession =
          existing.shareId === null ||
          effectiveShareId === null ||
          existing.shareId === effectiveShareId;
        if (!sameSession) {
          continue;
        }

        const { merged: mergedEditHistory, addedNew: addedNewEditHistory } =
          mergeNoteEditHistories(existing.editHistory, incomingEditHistory);
        const { merged: mergedReports, addedNew: addedNewReports } = mergeNoteReports(
          existing.reports,
          incomingReports
        );

        if (record.updatedAt > existing.updatedAt) {
          currentMax += 1;
          const finalForJudges =
            incomingForJudges !== undefined ? incomingForJudges : existing.forJudges;
          pendingStatements.push(
            this.db.prepare(insertSql).bind(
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
            )
          );
          existingById.set(record.id, {
            shareId: existing.shareId ?? effectiveShareId,
            updatedAt: record.updatedAt,
            editHistory: mergedEditHistory,
            reports: mergedReports,
            forJudges: finalForJudges,
          });
        } else if (addedNewReports || addedNewEditHistory) {
          currentMax += 1;
          pendingStatements.push(
            this.db.prepare(mergeAppendOnlySql).bind(
              JSON.stringify(mergedEditHistory),
              JSON.stringify(mergedReports),
              currentMax,
              record.id,
              effectiveShareId,
              effectiveShareId
            )
          );
          existingById.set(record.id, {
            ...existing,
            editHistory: mergedEditHistory,
            reports: mergedReports,
          });
        }
      } else {
        currentMax += 1;
        const finalForJudges = incomingForJudges ?? false;
        pendingStatements.push(
          this.db.prepare(insertSql).bind(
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
          )
        );
        existingById.set(record.id, {
          shareId: effectiveShareId,
          updatedAt: record.updatedAt,
          editHistory: incomingEditHistory,
          reports: incomingReports,
          forJudges: finalForJudges,
        });
      }
    }

    for (let i = 0; i < pendingStatements.length; i += D1_BATCH_LIMIT) {
      const chunk = pendingStatements.slice(i, i + D1_BATCH_LIMIT);
      await this.db.batch(chunk);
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
    try {
      const result = (await this.db
        .prepare(`
          INSERT INTO share_sessions (id, sku, adminDeviceId, adminRefereeName, createdAt, updatedAt, participantsJson, escalateToDqThreshold)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .bind(
          session.id,
          session.sku,
          session.adminDeviceId,
          session.adminRefereeName,
          session.createdAt,
          session.updatedAt,
          JSON.stringify(session.participants),
          session.escalateToDqThreshold ?? null
        )
        .run()) as { success?: boolean; error?: unknown };

      if (result && result.success === false) {
        const err = new Error(
          typeof result.error === "string" ? result.error : "Failed to create share session"
        );
        if (isShareIdUniqueConstraintError(err)) {
          throw new ShareIdCollisionError(session.id, { cause: err });
        }
        throw err;
      }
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

    await this.db
      .prepare("UPDATE share_sessions SET escalateToDqThreshold = ?, updatedAt = ? WHERE id = ?")
      .bind(session.escalateToDqThreshold ?? null, session.updatedAt, shareId)
      .run();

    return session;
  }

  async getShareSession(id: string): Promise<ShareSessionRecord | null> {
    const row = await this.db.prepare("SELECT * FROM share_sessions WHERE id = ?").bind(id).first<any>();
    if (!row) return null;
    return this.mapShareRow(row);
  }

  async getActiveSharesForSku(sku: string): Promise<ShareSessionRecord[]> {
    const { results } = await this.db.prepare("SELECT * FROM share_sessions WHERE sku = ? ORDER BY createdAt DESC").bind(sku).all<any>();
    return (results || []).map((r) => this.mapShareRow(r));
  }

  async getShareSessionsForDevice(deviceId: string): Promise<ShareSessionRecord[]> {
    // Optimize session lookup in D1 by filtering on adminDeviceId or deviceId in participantsJson
    const escapedDeviceId = JSON.stringify(deviceId)
      .slice(1, -1)
      .replace(/\\/g, "\\\\")
      .replace(/%/g, "\\%")
      .replace(/_/g, "\\_");
    const { results } = await this.db
      .prepare("SELECT * FROM share_sessions WHERE adminDeviceId = ? OR participantsJson LIKE ? ESCAPE '\\'")
      .bind(deviceId, `%"deviceId":"${escapedDeviceId}"%`)
      .all<any>();
    return (results || [])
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

    await this.db.prepare("UPDATE share_sessions SET participantsJson = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?").bind(
      JSON.stringify(session.participants),
      session.adminRefereeName,
      session.updatedAt,
      shareId
    ).run();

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
        await this.db.prepare("UPDATE share_sessions SET participantsJson = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?").bind(
          JSON.stringify(session.participants),
          session.adminRefereeName,
          session.updatedAt,
          session.id
        ).run();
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

    await this.db
      .prepare(
        "UPDATE share_sessions SET participantsJson = ?, adminDeviceId = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
      )
      .bind(
        JSON.stringify(updated.participants),
        updated.adminDeviceId,
        updated.adminRefereeName,
        updated.updatedAt,
        shareId
      )
      .run();

    return updated;
  }

  private async deleteSessionAndData(shareId: string, sku: string): Promise<string[]> {
    const { results: photoRows } = await this.db
      .prepare("SELECT objectKey FROM note_photos WHERE shareId = ?")
      .bind(shareId)
      .all<{ objectKey: string }>();
    const deletedPhotoKeys = (photoRows || []).map((r) => r.objectKey).filter(Boolean);

    await this.db.batch([
      this.db.prepare("DELETE FROM share_sessions WHERE id = ?").bind(shareId),
      this.db
        .prepare(
          "DELETE FROM notes WHERE shareId = ? OR (sku = ? AND shareId IS NULL AND NOT EXISTS (SELECT 1 FROM share_sessions WHERE sku = ? AND id != ?))"
        )
        .bind(shareId, sku, sku, shareId),
      this.db.prepare("DELETE FROM note_photos WHERE shareId = ?").bind(shareId),
    ]);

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

    await this.db
      .prepare(
        "UPDATE share_sessions SET participantsJson = ?, adminDeviceId = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
      )
      .bind(
        JSON.stringify(updated.participants),
        updated.adminDeviceId,
        updated.adminRefereeName,
        updated.updatedAt,
        shareId
      )
      .run();

    return updated;
  }

  async closeShareSession(
    shareId: string
  ): Promise<{ deleted: boolean; deletedPhotoKeys: string[] }> {
    const session = await this.getShareSession(shareId);
    if (!session) {
      return { deleted: false, deletedPhotoKeys: [] };
    }

    const deletedPhotoKeys = await this.deleteSessionAndData(shareId, session.sku);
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
      const deletedPhotoKeys = await this.deleteSessionAndData(shareId, session.sku);
      return { session: null, deleted: true, deletedPhotoKeys };
    }

    const updated = removal.session;
    await this.db
      .prepare(
        "UPDATE share_sessions SET participantsJson = ?, adminDeviceId = ?, adminRefereeName = ?, updatedAt = ? WHERE id = ?"
      )
      .bind(
        JSON.stringify(updated.participants),
        updated.adminDeviceId,
        updated.adminRefereeName,
        updated.updatedAt,
        shareId
      )
      .run();

    return { session: updated, deleted: false };
  }

  async deleteShareSession(shareId: string): Promise<void> {
    await this.db.prepare("DELETE FROM share_sessions WHERE id = ?").bind(shareId).run();
  }

  async touchShareSession(shareId: string, updatedAt: number = Date.now()): Promise<void> {
    await this.db
      .prepare("UPDATE share_sessions SET updatedAt = ? WHERE id = ? AND updatedAt < ?")
      .bind(updatedAt, shareId, updatedAt)
      .run();
  }

  async purgeExpiredSessions(cutoffTimestampMs: number): Promise<PurgeExpiredSessionsResult> {
    const { results } = await this.db
      .prepare("SELECT id, sku FROM share_sessions WHERE updatedAt < ?")
      .bind(cutoffTimestampMs)
      .all<{ id: string; sku: string }>();
    const expiredSessions = results || [];
    if (expiredSessions.length === 0) {
      return { purgedSessionIds: [], deletedPhotoKeys: [] };
    }

    const purgedSessionIds: string[] = [];
    const deletedPhotoKeys: string[] = [];

    for (const { id, sku } of expiredSessions) {
      const { results: photoRows } = await this.db
        .prepare("SELECT objectKey FROM note_photos WHERE shareId = ?")
        .bind(id)
        .all<{ objectKey: string }>();
      for (const row of photoRows || []) {
        if (row.objectKey) {
          deletedPhotoKeys.push(row.objectKey);
        }
      }

      await this.db.batch([
        this.db.prepare("DELETE FROM share_sessions WHERE id = ?").bind(id),
        this.db
          .prepare(
            "DELETE FROM notes WHERE shareId = ? OR (sku = ? AND shareId IS NULL AND NOT EXISTS (SELECT 1 FROM share_sessions WHERE sku = ? AND id != ?))"
          )
          .bind(id, sku, sku, id),
        this.db.prepare("DELETE FROM note_photos WHERE shareId = ?").bind(id),
      ]);
      purgedSessionIds.push(id);
    }

    return { purgedSessionIds, deletedPhotoKeys };
  }

  async purgeSkuNotes(sku: string): Promise<void> {
    await this.db.prepare("DELETE FROM notes WHERE sku = ?").bind(sku).run();
  }

  async savePhotoMeta(meta: NotePhotoMeta): Promise<void> {
    await this.db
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
      .bind(
        meta.id,
        meta.noteId,
        meta.sku,
        meta.shareId,
        meta.deviceId,
        meta.mimeType,
        meta.sizeBytes,
        meta.createdAt,
        meta.objectKey
      )
      .run();
  }

  async getPhotoMeta(id: string): Promise<NotePhotoMeta | null> {
    const row = await this.db
      .prepare("SELECT * FROM note_photos WHERE id = ?")
      .bind(id)
      .first<NotePhotoMeta>();
    return row || null;
  }

  async countNotePhotos(noteId: string, shareId: string): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) as cnt FROM note_photos WHERE noteId = ? AND shareId = ?")
      .bind(noteId, shareId)
      .first<{ cnt: number }>();
    return Number(row?.cnt ?? 0);
  }

  async deletePhotoMeta(id: string): Promise<NotePhotoMeta | null> {
    const existing = await this.getPhotoMeta(id);
    if (!existing) return null;
    await this.db.prepare("DELETE FROM note_photos WHERE id = ?").bind(id).run();
    return existing;
  }

  async purgeExpiredPhotos(cutoffTimestampMs: number): Promise<string[]> {
    const { results } = await this.db
      .prepare("SELECT id, objectKey FROM note_photos WHERE createdAt < ?")
      .bind(cutoffTimestampMs)
      .all<{ id: string; objectKey: string }>();
    const rows = results || [];
    if (rows.length === 0) return [];

    await this.db
      .prepare("DELETE FROM note_photos WHERE createdAt < ?")
      .bind(cutoffTimestampMs)
      .run();

    return rows.map((r) => r.objectKey).filter(Boolean);
  }
}

