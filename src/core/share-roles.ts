import type {
  ShareParticipant,
  ShareParticipantRole,
  ShareSessionRecord,
} from "./types.js";

export const ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS =
  "ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS";
export const CANNOT_DEMOTE_LAST_ADMIN = "CANNOT_DEMOTE_LAST_ADMIN";
export const CANNOT_TRANSFER_ADMIN_TO_SELF = "CANNOT_TRANSFER_ADMIN_TO_SELF";

export function isValidShareParticipantRole(value: unknown): value is ShareParticipantRole {
  return value === "admin" || value === "member";
}

export function isParticipantAdmin(
  session: Pick<ShareSessionRecord, "adminDeviceId">,
  participant: Pick<ShareParticipant, "deviceId"> & { role?: ShareParticipantRole }
): boolean {
  if (participant.role === "admin") {
    return true;
  }
  if (participant.role === "member") {
    return false;
  }
  return session.adminDeviceId === participant.deviceId;
}

export function isSessionAdmin(
  session: Pick<ShareSessionRecord, "adminDeviceId" | "participants">,
  deviceId: string
): boolean {
  const normalizedDeviceId = deviceId.trim();
  if (!normalizedDeviceId) {
    return false;
  }
  const participant = session.participants.find((p) => p.deviceId === normalizedDeviceId);
  if (participant) {
    return isParticipantAdmin(session, participant);
  }
  return session.adminDeviceId === normalizedDeviceId;
}

export function selectPrimaryAdmin(admins: ShareParticipant[]): ShareParticipant | null {
  if (admins.length === 0) {
    return null;
  }
  let best = admins[0];
  let bestJoinedAt = Number.isFinite(best.joinedAt) ? best.joinedAt : Number.MAX_SAFE_INTEGER;
  for (let i = 1; i < admins.length; i++) {
    const candidate = admins[i];
    const candidateJoinedAt = Number.isFinite(candidate.joinedAt)
      ? candidate.joinedAt
      : Number.MAX_SAFE_INTEGER;
    if (candidateJoinedAt < bestJoinedAt) {
      best = candidate;
      bestJoinedAt = candidateJoinedAt;
    }
  }
  return best;
}

export function applyParticipantRoleUpdate(
  session: ShareSessionRecord,
  targetDeviceId: string,
  role: ShareParticipantRole,
  nowMs: number = Date.now()
): ShareSessionRecord | null {
  const targetIdx = session.participants.findIndex((p) => p.deviceId === targetDeviceId);
  if (targetIdx < 0) {
    return null;
  }

  const target = session.participants[targetIdx];
  if (role === "member" && isParticipantAdmin(session, target)) {
    const otherAdmins = session.participants.filter(
      (p) => p.deviceId !== targetDeviceId && isParticipantAdmin(session, p)
    );
    if (otherAdmins.length === 0) {
      throw new Error(CANNOT_DEMOTE_LAST_ADMIN);
    }
  }

  const updatedParticipants: ShareParticipant[] = session.participants.map((p, idx) => ({
    ...p,
    role:
      idx === targetIdx
        ? role
        : isParticipantAdmin(session, p)
          ? "admin"
          : "member",
  }));

  const remainingAdmins = updatedParticipants.filter((p) => p.role === "admin");
  const currentPrimary = remainingAdmins.find((p) => p.deviceId === session.adminDeviceId);
  const primaryAdmin = currentPrimary ?? selectPrimaryAdmin(remainingAdmins);

  return {
    ...session,
    adminDeviceId: primaryAdmin ? primaryAdmin.deviceId : session.adminDeviceId,
    adminRefereeName: primaryAdmin ? primaryAdmin.refereeName : session.adminRefereeName,
    participants: updatedParticipants,
    updatedAt: nowMs,
  };
}

export function computeParticipantRemoval(
  session: ShareSessionRecord,
  deviceId: string,
  nowMs: number = Date.now()
):
  | { deleted: true; session: null }
  | { deleted: false; session: ShareSessionRecord } {
  const isLeavingAdmin = isSessionAdmin(session, deviceId);
  const updatedParticipants: ShareParticipant[] = session.participants
    .filter((p) => p.deviceId !== deviceId)
    .map((p) => ({
      ...p,
      role: isParticipantAdmin(session, p) ? "admin" : "member",
    }));

  if (updatedParticipants.length === 0) {
    return { deleted: true, session: null };
  }

  const remainingAdmins = updatedParticipants.filter((p) => p.role === "admin");
  if (isLeavingAdmin && remainingAdmins.length === 0) {
    throw new Error(ADMIN_CANNOT_LEAVE_WITH_ACTIVE_PARTICIPANTS);
  }

  const currentPrimary = remainingAdmins.find((p) => p.deviceId === session.adminDeviceId);
  const primaryAdmin = currentPrimary ?? selectPrimaryAdmin(remainingAdmins);

  return {
    deleted: false,
    session: {
      ...session,
      adminDeviceId: primaryAdmin ? primaryAdmin.deviceId : session.adminDeviceId,
      adminRefereeName: primaryAdmin ? primaryAdmin.refereeName : session.adminRefereeName,
      participants: updatedParticipants,
      updatedAt: nowMs,
    },
  };
}

export function applyAdminTransfer(
  session: ShareSessionRecord,
  currentAdminDeviceId: string,
  newAdminDeviceId: string,
  nowMs: number = Date.now()
): ShareSessionRecord | null {
  if (currentAdminDeviceId === newAdminDeviceId) {
    throw new Error(CANNOT_TRANSFER_ADMIN_TO_SELF);
  }

  const newAdminIdx = session.participants.findIndex((p) => p.deviceId === newAdminDeviceId);
  if (newAdminIdx < 0) {
    return null;
  }

  const updatedParticipants: ShareParticipant[] = session.participants.map((p) => {
    if (p.deviceId === newAdminDeviceId) {
      return { ...p, role: "admin" };
    }
    if (p.deviceId === currentAdminDeviceId) {
      return { ...p, role: "member" };
    }
    return {
      ...p,
      role: isParticipantAdmin(session, p) ? "admin" : "member",
    };
  });

  const newAdmin = updatedParticipants[newAdminIdx];
  const existingPrimary =
    session.adminDeviceId !== currentAdminDeviceId
      ? updatedParticipants.find(
          (p) => p.deviceId === session.adminDeviceId && p.role === "admin"
        )
      : undefined;

  const primaryAdmin = existingPrimary ?? newAdmin;

  return {
    ...session,
    adminDeviceId: primaryAdmin.deviceId,
    adminRefereeName: primaryAdmin.refereeName,
    participants: updatedParticipants,
    updatedAt: nowMs,
  };
}
