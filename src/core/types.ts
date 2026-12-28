export interface HealthResponse {
  status: "ok";
  server: string;
  version: string;
  environment?: string;
  timestamp: number;
}

export interface VersionResponse {
  server: string;
  version: string;
  environment?: string;
}

export interface EventRecord {
  sku: string;
  name: string;
  program: string;
  season: string;
  startDate: string;
  endDate: string;
  updatedAt: number;
}

export interface TeamRecord {
  teamNumber: string;
  teamName: string;
  organization?: string;
  city?: string;
  region?: string;
  country?: string;
}

export interface MatchRecord {
  matchId: string;
  sku: string;
  divisionId: number;
  name: string;
  field?: string;
  scheduledTime?: string;
  redTeams: string[];
  blueTeams: string[];
  redScore?: number;
  blueScore?: number;
}

export const MAX_PHOTO_SIZE_BYTES = 250 * 1024; // 250 KB per compressed photo
export const MAX_PHOTOS_PER_NOTE = 20;
export const MAX_REPORTS_PER_NOTE = 100;
export const MAX_EDIT_HISTORY_PER_NOTE = 200;
export const DEFAULT_PHOTO_RETENTION_DAYS = 60;
export const DEFAULT_SESSION_RETENTION_DAYS = 30;
export const MAX_SHARE_CODE_ATTEMPTS = 5;
export const ESCALATE_TO_DQ_OFF = 0;
export const MIN_ESCALATE_TO_DQ_THRESHOLD = 2;
export const MAX_ESCALATE_TO_DQ_THRESHOLD = 10;

export class ShareIdCollisionError extends Error {
  public readonly code = "SHARE_ID_COLLISION" as const;
  public readonly shareId: string;

  constructor(shareId: string, options?: ErrorOptions) {
    super(`Share session ID already exists: ${shareId}`, options);
    this.name = "ShareIdCollisionError";
    this.shareId = shareId;
  }
}

export function isShareIdCollisionError(error: unknown): error is ShareIdCollisionError {
  if (error instanceof ShareIdCollisionError) {
    return true;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    ((error as { code?: unknown }).code === "SHARE_ID_COLLISION" ||
      (error as { name?: unknown }).name === "ShareIdCollisionError")
  );
}

const SHARE_ID_UNIQUE_MESSAGE_PATTERNS = [
  "unique constraint failed",
  "primary key constraint failed",
  "sqlite_constraint_primarykey",
  "sqlite_constraint_unique",
];

function isSingleUniqueConstraintError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const errcode = (error as { errcode?: unknown }).errcode;
  if (errcode === 1555 || errcode === 2067) {
    return true;
  }
  const message = (error as { message?: unknown }).message;
  if (typeof message === "string") {
    const lower = message.toLowerCase();
    return SHARE_ID_UNIQUE_MESSAGE_PATTERNS.some((pattern) => lower.includes(pattern));
  }
  return false;
}

export function isShareIdUniqueConstraintError(error: unknown): boolean {
  if (isSingleUniqueConstraintError(error)) {
    return true;
  }
  if (typeof error === "object" && error !== null && "cause" in error) {
    return isSingleUniqueConstraintError((error as { cause?: unknown }).cause);
  }
  return false;
}

export interface NoteValueChange<T> {
  from: T;
  to: T;
}

export interface NoteEditChanges {
  teamNumber?: NoteValueChange<string>;
  matchId?: NoteValueChange<string | null>;
  severity?: NoteValueChange<string>;
  ruleCodes?: NoteValueChange<string[]>;
  notes?: NoteValueChange<string>;
  photoCount?: NoteValueChange<number>;
  forJudges?: NoteValueChange<boolean>;
}

export interface NoteEditEntry {
  editedBy: string;
  editedByDeviceId: string;
  editedAt: number;
  changes: NoteEditChanges;
}

export interface NoteReportEntry {
  reportedBy: string;
  reportedByDeviceId: string;
  reportedAt: number;
}

export interface IncidentNoteRecord {
  id: string; // UUID v4
  sku: string;
  shareId?: string;
  teamNumber: string;
  matchId?: string;
  ruleCodes: string[]; // e.g. ["G12", "S1", "SG6"]
  severity: "general" | "minor" | "major" | "inspection" | "disabled";
  notes: string;
  refereeName: string;
  deviceId: string;
  createdAt: number; // UTC timestamp ms
  updatedAt: number; // UTC timestamp ms
  editHistory?: NoteEditEntry[];
  photoIds?: string[];
  reports?: NoteReportEntry[];
  forJudges?: boolean;
  isDeleted: boolean;
  version: number;
}

export interface NotePhotoMeta {
  id: string;
  noteId: string;
  sku: string;
  shareId: string;
  deviceId: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
  objectKey: string;
}

export interface PhotoBlobStore {
  put(key: string, data: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<{ data: Uint8Array; contentType: string } | null>;
  delete(keys: string[]): Promise<void>;
}

export interface SyncPushPayload {
  sku: string;
  deviceId: string;
  shareId?: string;
  sessionToken?: string;
  changes: IncidentNoteRecord[];
}

export interface SyncPullResponse {
  sku: string;
  latestVersion: number;
  changes: IncidentNoteRecord[];
}

export type ShareParticipantRole = "admin" | "member";

export interface ShareParticipant {
  deviceId: string;
  refereeName: string;
  role: ShareParticipantRole;
  joinedAt: number;
  previousNames?: string[];
  tokenHash?: string;
}

export interface ShareSessionRecord {
  id: string;
  sku: string;
  adminDeviceId: string;
  adminRefereeName: string;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  escalateToDqThreshold?: number;
  participants: ShareParticipant[];
}

export interface ShareSessionSettingsUpdate {
  escalateToDqThreshold?: number;
}

export interface PurgeExpiredSessionsResult {
  purgedSessionIds: string[];
  deletedPhotoKeys: string[];
}

export interface ShareSessionSummary {
  sku: string;
  adminRefereeName: string;
  participantCount: number;
  createdAt: number;
}

export interface StorageAdapter {
  init(): Promise<void>;
  getEvent(sku: string): Promise<EventRecord | null>;
  saveEvent(event: EventRecord): Promise<void>;
  getNotesSince(sku: string, sinceVersion: number, shareId?: string): Promise<IncidentNoteRecord[]>;
  applyNoteChanges(sku: string, changes: IncidentNoteRecord[], shareId?: string): Promise<{ latestVersion: number }>;
  createShareSession(session: ShareSessionRecord): Promise<ShareSessionRecord>;
  getShareSession(id: string): Promise<ShareSessionRecord | null>;
  getActiveSharesForSku(sku: string): Promise<ShareSessionRecord[]>;
  getShareSessionsForDevice?(deviceId: string): Promise<ShareSessionRecord[]>;
  addParticipant(shareId: string, participant: ShareParticipant): Promise<ShareSessionRecord | null>;
  updateParticipantName(
    deviceId: string,
    newRefereeName: string,
    shareId?: string
  ): Promise<ShareSessionRecord[]>;
  removeParticipant(
    shareId: string,
    deviceId: string
  ): Promise<{ session: ShareSessionRecord | null; deleted: boolean; deletedPhotoKeys?: string[] }>;
  updateParticipantRole?(
    shareId: string,
    targetDeviceId: string,
    role: ShareParticipantRole
  ): Promise<ShareSessionRecord | null>;
  transferAdmin?(
    shareId: string,
    currentAdminDeviceId: string,
    newAdminDeviceId: string
  ): Promise<ShareSessionRecord | null>;
  closeShareSession?(
    shareId: string
  ): Promise<{ deleted: boolean; deletedPhotoKeys: string[] }>;
  updateShareSettings?(
    shareId: string,
    settings: ShareSessionSettingsUpdate
  ): Promise<ShareSessionRecord | null>;
  deleteShareSession(shareId: string): Promise<void>;
  touchShareSession?(shareId: string, updatedAt?: number): Promise<void>;
  purgeExpiredSessions?(cutoffTimestampMs: number): Promise<PurgeExpiredSessionsResult>;
  purgeSkuNotes(sku: string): Promise<void>;
  savePhotoMeta?(meta: NotePhotoMeta): Promise<void>;
  getPhotoMeta?(id: string): Promise<NotePhotoMeta | null>;
  countNotePhotos?(noteId: string, shareId: string): Promise<number>;
  deletePhotoMeta?(id: string): Promise<NotePhotoMeta | null>;
  purgeExpiredPhotos?(cutoffTimestampMs: number): Promise<string[]>;
}

export type {
  ShareEventAction,
  ShareEventNotifier,
  ShareEventSubscribeContext,
  ShareEventType,
  ShareRealtimeEvent,
} from "./realtime.js";

