export type ShareEventType =
  | "connected"
  | "notes_changed"
  | "photo_changed"
  | "session_updated"
  | "participant_removed"
  | "session_closed"
  | "session_expired";

export type ShareEventAction =
  | "uploaded"
  | "deleted"
  | "joined"
  | "left"
  | "removed"
  | "renamed"
  | "role_updated"
  | "admin_transferred"
  | "settings_updated";

export interface ShareRealtimeEvent {
  type: ShareEventType;
  shareId: string;
  sku?: string;
  timestamp: number;
  actorDeviceId?: string;
  latestVersion?: number;
  photoId?: string;
  noteId?: string;
  action?: ShareEventAction;
  targetDeviceId?: string;
}

export interface ShareEventSubscribeContext {
  shareId: string;
  sku: string;
  deviceId: string;
  request: Request;
  signal?: AbortSignal;
}

export interface ShareEventNotifier {
  subscribe(ctx: ShareEventSubscribeContext): Promise<Response> | Response;
  notify(event: ShareRealtimeEvent): Promise<void> | void;
  disconnectParticipant(
    shareId: string,
    deviceId: string,
    reason?: "removed" | "left"
  ): Promise<void> | void;
  closeSession(shareId: string, reason: "closed" | "expired"): Promise<void> | void;
}

export function formatSseEvent(event: ShareRealtimeEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}
