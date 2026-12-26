import {
  formatSseEvent,
  type ShareEventNotifier,
  type ShareEventSubscribeContext,
  type ShareRealtimeEvent,
} from "./realtime.js";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_MAX_CONNECTIONS_PER_SESSION = 100;
const KEEPALIVE_FRAME = ": keepalive\n\n";

export interface InMemoryShareEventHubOptions {
  heartbeatIntervalMs?: number;
  maxConnectionsPerSession?: number;
}

interface SseSubscriber {
  deviceId: string;
  send: (chunk: Uint8Array) => void;
  close: () => void;
}

export class InMemoryShareEventHub implements ShareEventNotifier {
  private readonly sessions = new Map<string, Set<SseSubscriber>>();
  private readonly encoder = new TextEncoder();
  private readonly heartbeatIntervalMs: number;
  private readonly maxConnectionsPerSession: number;

  constructor(options?: InMemoryShareEventHubOptions) {
    this.heartbeatIntervalMs =
      options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.maxConnectionsPerSession =
      options?.maxConnectionsPerSession ?? DEFAULT_MAX_CONNECTIONS_PER_SESSION;
  }

  subscribe(ctx: ShareEventSubscribeContext): Response {
    const shareId = ctx.shareId.trim().toUpperCase();
    const deviceId = ctx.deviceId.trim();

    const existing = this.sessions.get(shareId);
    if (existing && existing.size >= this.maxConnectionsPerSession) {
      return new Response(
        JSON.stringify({
          error: "TOO_MANY_CONNECTIONS",
          message: "Too many active event stream connections for this share session",
        }),
        {
          status: 429,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    let subscriber: SseSubscriber | null = null;
    let cleanupRef: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

        const onAbort = () => {
          closeStream();
        };

        const cleanup = () => {
          if (closed) return;
          closed = true;

          if (heartbeatTimer !== undefined) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = undefined;
          }

          if (ctx.signal) {
            ctx.signal.removeEventListener("abort", onAbort);
          }

          if (subscriber) {
            const set = this.sessions.get(shareId);
            if (set) {
              set.delete(subscriber);
              if (set.size === 0) {
                this.sessions.delete(shareId);
              }
            }
          }
        };

        const closeStream = () => {
          if (closed) return;
          cleanup();
          try {
            controller.close();
          } catch {
            // Stream may already be closed or canceled
          }
        };

        cleanupRef = cleanup;

        subscriber = {
          deviceId,
          send: (chunk: Uint8Array) => {
            if (closed) return;
            controller.enqueue(chunk);
          },
          close: closeStream,
        };

        if (ctx.signal?.aborted) {
          closeStream();
          return;
        }

        let set = this.sessions.get(shareId);
        if (!set) {
          set = new Set();
          this.sessions.set(shareId, set);
        }
        set.add(subscriber);

        if (ctx.signal) {
          ctx.signal.addEventListener("abort", onAbort, { once: true });
        }

        const connectedEvent: ShareRealtimeEvent = {
          type: "connected",
          shareId,
          sku: ctx.sku,
          timestamp: Date.now(),
        };
        try {
          controller.enqueue(this.encoder.encode(formatSseEvent(connectedEvent)));
        } catch {
          closeStream();
          return;
        }

        if (this.heartbeatIntervalMs > 0) {
          const keepaliveBytes = this.encoder.encode(KEEPALIVE_FRAME);
          heartbeatTimer = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(keepaliveBytes);
            } catch {
              closeStream();
            }
          }, this.heartbeatIntervalMs);
          (heartbeatTimer as { unref?: () => void }).unref?.();
        }
      },
      cancel: () => {
        cleanupRef?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  notify(event: ShareRealtimeEvent): void {
    const shareId = event.shareId.trim().toUpperCase();
    const set = this.sessions.get(shareId);
    if (!set || set.size === 0) return;

    const payload = this.encoder.encode(
      formatSseEvent({
        ...event,
        shareId,
      })
    );

    for (const sub of Array.from(set)) {
      try {
        sub.send(payload);
      } catch {
        sub.close();
      }
    }
  }

  disconnectParticipant(
    shareId: string,
    deviceId: string,
    reason: "removed" | "left" = "removed"
  ): void {
    const normalizedShareId = shareId.trim().toUpperCase();
    const normalizedDeviceId = deviceId.trim();
    const set = this.sessions.get(normalizedShareId);
    if (!set || set.size === 0) return;

    const targets = Array.from(set).filter(
      (sub) => sub.deviceId === normalizedDeviceId
    );
    if (targets.length === 0) return;

    const removalPayload =
      reason === "removed"
        ? this.encoder.encode(
            formatSseEvent({
              type: "participant_removed",
              shareId: normalizedShareId,
              targetDeviceId: normalizedDeviceId,
              timestamp: Date.now(),
            })
          )
        : undefined;

    for (const sub of targets) {
      if (removalPayload) {
        try {
          sub.send(removalPayload);
        } catch {
          // Ignore send failure before closing
        }
      }
      sub.close();
    }
  }

  closeSession(shareId: string, reason: "closed" | "expired"): void {
    const normalizedShareId = shareId.trim().toUpperCase();
    const set = this.sessions.get(normalizedShareId);
    if (!set || set.size === 0) return;

    const finalPayload = this.encoder.encode(
      formatSseEvent({
        type: reason === "expired" ? "session_expired" : "session_closed",
        shareId: normalizedShareId,
        timestamp: Date.now(),
      })
    );

    const targets = Array.from(set);
    this.sessions.delete(normalizedShareId);

    for (const sub of targets) {
      try {
        sub.send(finalPayload);
      } catch {
        // Ignore send failure before closing
      }
      sub.close();
    }
  }

  getSubscriberCount(shareId?: string): number {
    if (shareId !== undefined) {
      return this.sessions.get(shareId.trim().toUpperCase())?.size ?? 0;
    }
    let total = 0;
    for (const set of this.sessions.values()) {
      total += set.size;
    }
    return total;
  }

  closeAll(): void {
    for (const shareId of Array.from(this.sessions.keys())) {
      const set = this.sessions.get(shareId);
      if (!set) continue;
      const targets = Array.from(set);
      this.sessions.delete(shareId);
      for (const sub of targets) {
        sub.close();
      }
    }
  }
}
