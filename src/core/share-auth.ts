import { isParticipantAdmin } from "./share-roles.js";
import type { ShareParticipant, ShareSessionRecord } from "./types.js";

export type ShareAuthMode = "strict" | "compat";

export function resolveShareAuthMode(raw?: string): ShareAuthMode {
  const value =
    raw ??
    (typeof process !== "undefined" ? process.env?.SHARE_AUTH_MODE : undefined);
  return value?.trim().toLowerCase() === "strict" ? "strict" : "compat";
}

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function bytesToBase64Url(bytes: Uint8Array): string {
  let result = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;

    result += BASE64URL_ALPHABET[b0 >> 2];
    result += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (hasB1) {
      result += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    }
    if (hasB2) {
      result += BASE64URL_ALPHABET[b2 & 0x3f];
    }
  }
  return result;
}

export function generateSessionToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function hashSessionToken(token: string): Promise<string> {
  const encoded = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function extractSessionToken(
  req: {
    header(name: string): string | undefined;
    query(name: string): string | undefined;
  },
  bodyToken?: unknown
): string | undefined {
  const authHeader = req.header("Authorization");
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match) {
      const token = match[1].trim();
      if (token) return token;
    }
  }

  const headerToken = req.header("X-Share-Token")?.trim();
  if (headerToken) {
    return headerToken;
  }

  if (typeof bodyToken === "string") {
    const trimmed = bodyToken.trim();
    if (trimmed) return trimmed;
  }

  const queryToken = req.query("sessionToken")?.trim();
  if (queryToken) {
    return queryToken;
  }

  return undefined;
}

export function sanitizeShareParticipant(participant: ShareParticipant): ShareParticipant {
  const { tokenHash: _omit, ...rest } = participant;
  return rest;
}

export function sanitizeShareSession(session: ShareSessionRecord): ShareSessionRecord {
  return {
    ...session,
    participants: session.participants.map(sanitizeShareParticipant),
  };
}

export type ShareAuthResult =
  | {
      ok: true;
      participant: ShareParticipant | undefined;
      deviceId: string;
      isAdmin: boolean;
      usedLegacyAuth: boolean;
    }
  | {
      ok: false;
      status: 401 | 403;
      error: string;
      code?: string;
      isParticipant?: false;
    };

function findByDevice(
  session: ShareSessionRecord,
  deviceId: string
): ShareParticipant | undefined {
  return session.participants.find((p) => p.deviceId === deviceId);
}

function findByTokenHash(
  session: ShareSessionRecord,
  tokenHash: string
): ShareParticipant | undefined {
  let matched: ShareParticipant | undefined;
  for (const participant of session.participants) {
    if (participant.tokenHash && constantTimeEqual(participant.tokenHash, tokenHash)) {
      matched = participant;
    }
  }
  return matched;
}

export async function authenticateShareParticipant(params: {
  session: ShareSessionRecord;
  claimedDeviceId?: string;
  rawToken?: string;
  authMode: ShareAuthMode;
  requireAdmin?: boolean;
  adminError?: string;
}): Promise<ShareAuthResult> {
  const { session, claimedDeviceId, rawToken, authMode, requireAdmin, adminError } = params;

  if (rawToken) {
    const tokenHash = await hashSessionToken(rawToken);
    const tokenParticipant = findByTokenHash(session, tokenHash);

    if (claimedDeviceId) {
      const claimedParticipant = findByDevice(session, claimedDeviceId);
      if (!claimedParticipant && !tokenParticipant) {
        return {
          ok: false,
          status: 403,
          error: "Device is not a member of this share session",
          isParticipant: false,
        };
      }
      if (!tokenParticipant) {
        return {
          ok: false,
          status: 401,
          error: "Invalid session token",
          code: "INVALID_SESSION_TOKEN",
        };
      }
      if (tokenParticipant.deviceId !== claimedDeviceId) {
        return {
          ok: false,
          status: 403,
          error: requireAdmin
            ? (adminError ?? "Only a session admin can perform this action")
            : "Session token does not match deviceId",
          code: "TOKEN_DEVICE_MISMATCH",
        };
      }
    } else if (!tokenParticipant) {
      return {
        ok: false,
        status: 401,
        error: "Invalid session token",
        code: "INVALID_SESSION_TOKEN",
        isParticipant: false,
      };
    }

    const isAdmin = isParticipantAdmin(session, tokenParticipant);
    if (requireAdmin && !isAdmin) {
      return {
        ok: false,
        status: 403,
        error: adminError ?? "Only a session admin can perform this action",
      };
    }

    return {
      ok: true,
      participant: tokenParticipant,
      deviceId: tokenParticipant.deviceId,
      isAdmin,
      usedLegacyAuth: false,
    };
  }

  if (authMode === "strict") {
    return {
      ok: false,
      status: 401,
      error: "Missing session token",
      code: "SESSION_TOKEN_REQUIRED",
    };
  }

  if (!claimedDeviceId) {
    return {
      ok: false,
      status: 401,
      error: "Missing session token",
      code: "SESSION_TOKEN_REQUIRED",
    };
  }

  const claimedParticipant = findByDevice(session, claimedDeviceId);
  const isLegacyEmptyAdmin =
    session.participants.length === 0 && session.adminDeviceId === claimedDeviceId;
  if (!claimedParticipant && !isLegacyEmptyAdmin) {
    return {
      ok: false,
      status: 403,
      error: "Device is not a member of this share session",
      isParticipant: false,
    };
  }

  const isAdmin = claimedParticipant
    ? isParticipantAdmin(session, claimedParticipant)
    : isLegacyEmptyAdmin;
  if (requireAdmin && !isAdmin) {
    return {
      ok: false,
      status: 403,
      error: adminError ?? "Only a session admin can perform this action",
    };
  }

  return {
    ok: true,
    participant: claimedParticipant,
    deviceId: claimedDeviceId,
    isAdmin,
    usedLegacyAuth: true,
  };
}
