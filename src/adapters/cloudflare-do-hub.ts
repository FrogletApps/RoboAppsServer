import type {
  DurableObjectNamespace,
  DurableObjectState,
} from "@cloudflare/workers-types";
import type {
  ShareEventNotifier,
  ShareEventSubscribeContext,
  ShareRealtimeEvent,
} from "../core/realtime.js";

const INTERNAL_HUB_ORIGIN = "https://share-hub.internal";

export interface ShareSessionHubOptions {
  createWebSocketPair?: () => [WebSocket, WebSocket];
  createUpgradeResponse?: (client: WebSocket) => Response;
}

interface SocketAttachment {
  deviceId: string;
  shareId: string;
  sku?: string;
}

function createDefaultWebSocketPair(): [WebSocket, WebSocket] {
  const pair = new (globalThis as any).WebSocketPair();
  return [pair[0] as WebSocket, pair[1] as WebSocket];
}

function createDefaultUpgradeResponse(client: WebSocket): Response {
  return new Response(null, {
    status: 101,
    webSocket: client,
  } as ResponseInit & { webSocket: WebSocket });
}

export class ShareSessionHub {
  private readonly state: DurableObjectState;
  private readonly createWebSocketPair: () => [WebSocket, WebSocket];
  private readonly createUpgradeResponse: (client: WebSocket) => Response;

  constructor(
    state: DurableObjectState,
    _env?: unknown,
    options?: ShareSessionHubOptions
  ) {
    this.state = state;
    this.createWebSocketPair =
      options?.createWebSocketPair ?? createDefaultWebSocketPair;
    this.createUpgradeResponse =
      options?.createUpgradeResponse ?? createDefaultUpgradeResponse;

    const WsReqRespPair = (globalThis as any).WebSocketRequestResponsePair;
    if (
      typeof WsReqRespPair !== "undefined" &&
      typeof this.state.setWebSocketAutoResponse === "function"
    ) {
      this.state.setWebSocketAutoResponse(new WsReqRespPair("ping", "pong"));
    }
  }

  private deviceTag(deviceId: string): string {
    return `device:${deviceId.slice(0, 200)}`;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/connect") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response(
          JSON.stringify({
            error: "WEBSOCKET_REQUIRED",
            message: "WebSocket upgrade required",
          }),
          {
            status: 426,
            headers: {
              "Content-Type": "application/json",
              Upgrade: "websocket",
            },
          }
        );
      }

      const shareId = url.searchParams.get("shareId")?.trim().toUpperCase();
      const deviceId = url.searchParams.get("deviceId")?.trim();
      const sku = url.searchParams.get("sku")?.trim() || undefined;

      if (!shareId || !deviceId) {
        return new Response(
          JSON.stringify({
            error: "Missing required query parameters: shareId and deviceId",
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" },
          }
        );
      }

      const [client, server] = this.createWebSocketPair();
      this.state.acceptWebSocket(server as any, [this.deviceTag(deviceId)]);
      (server as any).serializeAttachment?.({
        deviceId,
        shareId,
        sku,
      } satisfies SocketAttachment);

      const connectedEvent: ShareRealtimeEvent = {
        type: "connected",
        shareId,
        ...(sku ? { sku } : {}),
        timestamp: Date.now(),
      };
      try {
        server.send(JSON.stringify(connectedEvent));
      } catch {
        try {
          server.close(1011, "Failed to send connected event");
        } catch {
          // Ignore close errors
        }
      }

      return this.createUpgradeResponse(client);
    }

    if (request.method === "POST" && url.pathname === "/notify") {
      const event = (await request.json()) as ShareRealtimeEvent;
      const payload = JSON.stringify({
        ...event,
        shareId: event.shareId.trim().toUpperCase(),
      });

      let delivered = 0;
      for (const ws of this.state.getWebSockets()) {
        try {
          ws.send(payload);
          delivered += 1;
        } catch {
          try {
            ws.close(1011, "Send failed");
          } catch {
            // Ignore close errors
          }
        }
      }

      return new Response(JSON.stringify({ ok: true, delivered }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "POST" && url.pathname === "/disconnect") {
      const body = (await request.json()) as {
        shareId: string;
        deviceId: string;
        reason?: "removed" | "left";
      };
      const shareId = body.shareId.trim().toUpperCase();
      const deviceId = body.deviceId.trim();
      const reason = body.reason ?? "removed";

      const removalPayload =
        reason !== "left"
          ? JSON.stringify({
              type: "participant_removed",
              shareId,
              targetDeviceId: deviceId,
              timestamp: Date.now(),
            } satisfies ShareRealtimeEvent)
          : undefined;

      let closed = 0;
      for (const ws of this.state.getWebSockets(this.deviceTag(deviceId))) {
        const attachment = (ws as any).deserializeAttachment?.() as
          | SocketAttachment
          | null
          | undefined;
        if (attachment && attachment.deviceId !== deviceId) {
          continue;
        }
        if (removalPayload) {
          try {
            ws.send(removalPayload);
          } catch {
            // Ignore send failure before closing
          }
        }
        try {
          ws.close(
            4003,
            reason === "left" ? "Participant left session" : "Removed from session"
          );
        } catch {
          // Ignore close errors
        }
        closed += 1;
      }

      return new Response(JSON.stringify({ ok: true, closed }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "POST" && url.pathname === "/close") {
      const body = (await request.json()) as {
        shareId: string;
        reason: "closed" | "expired";
      };
      const shareId = body.shareId.trim().toUpperCase();
      const isExpired = body.reason === "expired";

      const finalPayload = JSON.stringify({
        type: isExpired ? "session_expired" : "session_closed",
        shareId,
        timestamp: Date.now(),
      } satisfies ShareRealtimeEvent);

      let closed = 0;
      for (const ws of this.state.getWebSockets()) {
        try {
          ws.send(finalPayload);
        } catch {
          // Ignore send failure before closing
        }
        try {
          ws.close(
            isExpired ? 4010 : 4004,
            isExpired ? "Share session expired" : "Share session closed"
          );
        } catch {
          // Ignore close errors
        }
        closed += 1;
      }

      return new Response(JSON.stringify({ ok: true, closed }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (message === "ping") {
      try {
        ws.send("pong");
      } catch {
        // Ignore send errors
      }
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Ignore close errors
    }
  }

  webSocketError(ws: WebSocket): void {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Ignore close errors
    }
  }
}

export class DurableObjectShareEventNotifier implements ShareEventNotifier {
  constructor(private readonly namespace: DurableObjectNamespace) {}

  private getStub(shareId: string) {
    const normalized = shareId.trim().toUpperCase();
    return this.namespace.get(this.namespace.idFromName(normalized));
  }

  async subscribe(ctx: ShareEventSubscribeContext): Promise<Response> {
    if (ctx.request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(
        JSON.stringify({
          error: "WEBSOCKET_REQUIRED",
          transport: "websocket",
          fallbackToPolling: true,
          message: "Connect with Upgrade: websocket or fall back to polling.",
        }),
        {
          status: 426,
          headers: {
            "Content-Type": "application/json",
            Upgrade: "websocket",
          },
        }
      );
    }

    const url = new URL(`${INTERNAL_HUB_ORIGIN}/connect`);
    url.searchParams.set("shareId", ctx.shareId.trim().toUpperCase());
    url.searchParams.set("sku", ctx.sku);
    url.searchParams.set("deviceId", ctx.deviceId.trim());

    const stub = this.getStub(ctx.shareId);
    return stub.fetch(
      new Request(url.toString(), {
        method: "GET",
        headers: ctx.request.headers,
      }) as any
    ) as unknown as Promise<Response>;
  }

  async notify(event: ShareRealtimeEvent): Promise<void> {
    const stub = this.getStub(event.shareId);
    await stub.fetch(
      new Request(`${INTERNAL_HUB_ORIGIN}/notify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event),
      }) as any
    );
  }

  async disconnectParticipant(
    shareId: string,
    deviceId: string,
    reason: "removed" | "left" = "removed"
  ): Promise<void> {
    const stub = this.getStub(shareId);
    await stub.fetch(
      new Request(`${INTERNAL_HUB_ORIGIN}/disconnect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shareId: shareId.trim().toUpperCase(),
          deviceId: deviceId.trim(),
          reason,
        }),
      }) as any
    );
  }

  async closeSession(
    shareId: string,
    reason: "closed" | "expired"
  ): Promise<void> {
    const stub = this.getStub(shareId);
    await stub.fetch(
      new Request(`${INTERNAL_HUB_ORIGIN}/close`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shareId: shareId.trim().toUpperCase(),
          reason,
        }),
      }) as any
    );
  }
}
