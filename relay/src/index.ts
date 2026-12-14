import { DurableObject } from "cloudflare:workers";

const SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const REQUEST_TIMEOUT_MS = 20_000;

interface TunnelRequestFrame {
  type: "http_request";
  requestId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  bodyBase64: string | null;
}

interface TunnelResponseFrame {
  type: "http_response";
  requestId: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bodyBase64: string | null;
}

interface PendingRequest {
  resolve: (response: Response) => void;
  timer: ReturnType<typeof setTimeout>;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export class TunnelSession extends DurableObject<Env> {
  private pending = new Map<string, PendingRequest>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  private async isExpired(): Promise<boolean> {
    const expiresAt = await this.ctx.storage.get<number>("expiresAt");
    return typeof expiresAt === "number" && Date.now() >= expiresAt;
  }

  private getActiveSocket(): WebSocket | null {
    const sockets = this.ctx.getWebSockets();
    return sockets.length > 0 ? sockets[sockets.length - 1] : null;
  }

  private failAllPending(message: string, status = 502): void {
    for (const [requestId, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(requestId);
      entry.resolve(new Response(message, { status }));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. Agent connects over WebSocket to claim/hold this session
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      if (await this.isExpired()) {
        return new Response("Session expired", { status: 410 });
      }

      // Close any previous socket on this session before accepting a new one
      for (const existing of this.ctx.getWebSockets()) {
        try {
          existing.close(1000, "Replaced by new connection");
        } catch {
          // Ignore already-closed sockets
        }
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.ctx.acceptWebSocket(server);

      const expiresAt = Date.now() + SESSION_TTL_MS;
      await this.ctx.storage.put("expiresAt", expiresAt);
      await this.ctx.storage.setAlarm(expiresAt);

      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. Public preview request routed through /t/<sessionId>/...
    if (await this.isExpired()) {
      return new Response("Tunnel session expired (5-minute limit)", { status: 410 });
    }

    const socket = this.getActiveSocket();
    if (!socket) {
      return new Response("No active local agent connected for this session", { status: 502 });
    }

    const sessionId = url.searchParams.get("sessionId") ?? "";
    const prefix = sessionId ? `/t/${sessionId}` : "";
    let forwardedPath = url.pathname;
    if (prefix && forwardedPath.startsWith(prefix)) {
      forwardedPath = forwardedPath.slice(prefix.length) || "/";
    }
    const targetPath = `${forwardedPath}${url.search}`;

    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      if (key.toLowerCase() !== "host") {
        headers[key] = value;
      }
    });

    const rawBody =
      request.method !== "GET" && request.method !== "HEAD"
        ? await request.arrayBuffer()
        : null;

    const requestId = crypto.randomUUID();
    const frame: TunnelRequestFrame = {
      type: "http_request",
      requestId,
      method: request.method,
      path: targetPath,
      headers,
      bodyBase64: rawBody && rawBody.byteLength > 0 ? arrayBufferToBase64(rawBody) : null,
    };

    return new Promise<Response>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve(new Response("Local agent timed out", { status: 504 }));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(requestId, { resolve, timer });

      try {
        socket.send(JSON.stringify(frame));
      } catch {
        clearTimeout(timer);
        this.pending.delete(requestId);
        resolve(new Response("Failed to send request to local agent", { status: 502 }));
      }
    });
  }

  async webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;

    let parsed: TunnelResponseFrame;
    try {
      parsed = JSON.parse(message) as TunnelResponseFrame;
    } catch {
      return;
    }

    if (parsed.type !== "http_response" || !parsed.requestId) return;

    const entry = this.pending.get(parsed.requestId);
    if (!entry) return;

    clearTimeout(entry.timer);
    this.pending.delete(parsed.requestId);

    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(parsed.headers ?? {})) {
      if (key.toLowerCase() === "transfer-encoding" || key.toLowerCase() === "content-length") {
        continue;
      }
      responseHeaders.set(key, value);
    }

    const body = parsed.bodyBase64 ? base64ToBytes(parsed.bodyBase64) : null;
    entry.resolve(
      new Response(body, {
        status: parsed.status || 200,
        statusText: parsed.statusText || "",
        headers: responseHeaders,
      })
    );
  }

  async webSocketClose(_ws: WebSocket, code: number, reason: string): Promise<void> {
    this.failAllPending(`Tunnel closed (${code}${reason ? `: ${reason}` : ""})`, 502);
  }

  async webSocketError(_ws: WebSocket): Promise<void> {
    this.failAllPending("Tunnel WebSocket error", 502);
  }

  async alarm(): Promise<void> {
    this.failAllPending("Tunnel session expired after 5 minutes", 410);

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1000, "Session expired");
      } catch {
        // Ignore already-closed sockets
      }
    }

    await this.ctx.storage.deleteAll();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Agent connection: /connect?session=<id>
    if (url.pathname === "/connect") {
      const sessionId = url.searchParams.get("session")?.trim();
      if (!sessionId) {
        return new Response("Missing ?session= parameter", { status: 400 });
      }
      const id = env.TUNNEL_SESSION.idFromName(sessionId);
      const stub = env.TUNNEL_SESSION.get(id);
      return stub.fetch(request);
    }

    // Public preview traffic: /t/<sessionId>/...
    const match = url.pathname.match(/^\/t\/([^/]+)(\/.*)?$/);
    if (match) {
      const sessionId = decodeURIComponent(match[1]);
      const restPath = match[2] || "/";
      const id = env.TUNNEL_SESSION.idFromName(sessionId);
      const stub = env.TUNNEL_SESSION.get(id);

      const forwardUrl = new URL(request.url);
      forwardUrl.pathname = `/t/${sessionId}${restPath}`;
      forwardUrl.searchParams.set("sessionId", sessionId);

      const forwardedRequest = new Request(forwardUrl.toString(), request);
      return stub.fetch(forwardedRequest);
    }

    return new Response("Vayu Relay is running", { status: 200 });
  },
};
