import { DurableObject } from "cloudflare:workers";

interface WsMeta {
  id: string;
  name: string;
  isAgent: boolean;
  connectedAt: number;
}

export class ChatRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )
      `);
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ presence: this.getPresence() });
    }
    const url = new URL(request.url);
    const meta: WsMeta = {
      id: crypto.randomUUID(),
      name: (url.searchParams.get("name") || "Listener").slice(0, 48),
      isAgent: url.searchParams.get("agent") === "1",
      connectedAt: Date.now(),
    };
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(meta);

    // Notify everyone of updated presence count.
    this.broadcastRaw(JSON.stringify({ type: "presence", count: this.ctx.getWebSockets().length }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string" || message.length > 2048) return;
    let parsed: { type?: string } | null = null;
    try {
      parsed = JSON.parse(message) as { type?: string };
    } catch {
      return;
    }
    if (parsed?.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      return;
    }
    if (parsed?.type === "typing") {
      const meta = ws.deserializeAttachment() as WsMeta | null;
      if (!meta) return;
      const out = JSON.stringify({ type: "typing", name: meta.name, isAgent: meta.isAgent });
      for (const peer of this.ctx.getWebSockets()) {
        if (peer !== ws) {
          try {
            peer.send(out);
          } catch {
            // Closed peer cleaned up by runtime.
          }
        }
      }
    }
  }

  async webSocketClose(): Promise<void> {
    this.broadcastRaw(JSON.stringify({ type: "presence", count: Math.max(0, this.ctx.getWebSockets().length - 1) }));
  }

  async webSocketError(): Promise<void> {
    this.broadcastRaw(JSON.stringify({ type: "presence", count: this.ctx.getWebSockets().length }));
  }

  async broadcast(event: Record<string, unknown>): Promise<number> {
    this.ctx.storage.sql.exec(
      "INSERT INTO room_events (kind, created_at) VALUES (?, ?)",
      String(event.type || "message"),
      Date.now()
    );
    return this.broadcastRaw(JSON.stringify(event));
  }

  getPresence(): number {
    return this.ctx.getWebSockets().length;
  }

  private broadcastRaw(payload: string): number {
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
        delivered++;
      } catch {
        // Ignore stale socket.
      }
    }
    return delivered;
  }
}
