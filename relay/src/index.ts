import { DurableObject } from "cloudflare:workers";

const SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;

function isValidSessionId(sessionId: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(sessionId);
}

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
  sessionPrefix: string | null;
}

function rewriteHtmlForSession(html: string, sessionPrefix: string): string {
  const baseTag = `<base href="${sessionPrefix}/">`;
  const withBase = /<base\b[^>]*>/i.test(html)
    ? html.replace(/<base\b[^>]*>/i, baseTag)
    : html.replace(/<head\b[^>]*>/i, (head) => `${head}${baseTag}`);

  const withSessionPaths = withBase.replace(
    /(\b(?:src|href|action|poster|formaction|cite|data)\s*=\s*)(["'])(\/(?!\/)[^"']*)\2/gi,
    (match, attribute, quote, path: string) =>
      path === sessionPrefix || path.startsWith(`${sessionPrefix}/`)
        ? match
        : `${attribute}${quote}${sessionPrefix}${path}${quote}`
  );

  return withSessionPaths.replace(
    /(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)/gi,
    (match, openingTag: string, source: string, closingTag: string) =>
      /\btype\s*=\s*(["'])module\1/i.test(openingTag)
        ? `${openingTag}${rewriteModuleUrls(source, sessionPrefix)}${closingTag}`
        : match
  );
}

function rewriteModuleUrls(source: string, sessionPrefix: string): string {
  return source.replace(
    /(\b(?:from\s*|import\s*(?:\(\s*(?:\/\*[\s\S]*?\*\/\s*)?)?)(["']))\/(?!\/)/g,
    (_match, prefix: string) => `${prefix}${sessionPrefix}/`
  );
}

function rewriteCssUrls(source: string, sessionPrefix: string): string {
  return source
    .replace(
      /(\burl\(\s*["']?)\/(?!\/)/gi,
      (_match, prefix) => `${prefix}${sessionPrefix}/`
    )
    .replace(
      /(\b@import\s+["'])\/(?!\/)/gi,
      (_match, prefix) => `${prefix}${sessionPrefix}/`
    );
}

function rewritePreviewBody(
  body: Uint8Array,
  contentType: string,
  sessionPrefix: string
): Uint8Array {
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  const rewrite =
    mediaType === "text/html" || mediaType === "application/xhtml+xml"
      ? rewriteHtmlForSession
      : mediaType.includes("javascript") || mediaType.includes("ecmascript")
        ? rewriteModuleUrls
        : mediaType === "text/css"
          ? rewriteCssUrls
          : null;
  if (!rewrite) {
    return body;
  }

  return new TextEncoder().encode(rewrite(new TextDecoder().decode(body), sessionPrefix));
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
    for (let index = sockets.length - 1; index >= 0; index--) {
      if (sockets[index].readyState === WebSocket.OPEN) {
        return sockets[index];
      }
    }
    return null;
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

    if (url.pathname === "/_vayu_status" && !url.searchParams.has("sessionId")) {
      const expiresAt = await this.ctx.storage.get<number>("expiresAt");
      const expired = typeof expiresAt === "number" && Date.now() >= expiresAt;
      const connected = !expired && this.getActiveSocket() !== null;

      return Response.json(
        {
          connected,
          expiresAt: expired ? null : expiresAt ?? null,
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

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

    const routeMatch = url.pathname.match(/^\/t\/([^/]+)(\/.*)?$/);
    const sessionId = routeMatch?.[1] ?? "";
    const prefix = sessionId ? `/t/${sessionId}` : "";
    const forwardedPath = routeMatch ? routeMatch[2] || "/" : url.pathname;
    const targetPath = `${forwardedPath}${url.search}`;

    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      if (key.toLowerCase() !== "host" && key.toLowerCase() !== "accept-encoding") {
        headers[key] = value;
      }
    });
    headers["accept-encoding"] = "identity";

    const rawBody =
      request.method !== "GET" && request.method !== "HEAD"
        ? await request.arrayBuffer()
        : null;
    if (rawBody && rawBody.byteLength > MAX_BODY_BYTES) {
      return new Response("Request body exceeds the 8 MB tunnel limit", { status: 413 });
    }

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

      this.pending.set(requestId, {
        resolve,
        timer,
        sessionPrefix: sessionId ? `/t/${sessionId}` : null,
      });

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
      if (
        key.toLowerCase() === "location" &&
        entry.sessionPrefix &&
        value.startsWith("/") &&
        !value.startsWith("//")
      ) {
        responseHeaders.set(key, `${entry.sessionPrefix}${value}`);
      } else {
        responseHeaders.set(key, value);
      }
    }

    let body = parsed.bodyBase64 ? base64ToBytes(parsed.bodyBase64) : null;
    const contentType = responseHeaders.get("content-type") ?? "";
    const contentEncoding = responseHeaders.get("content-encoding");
    if (body && entry.sessionPrefix && (!contentEncoding || contentEncoding === "identity")) {
      body = rewritePreviewBody(body, contentType, entry.sessionPrefix);
    }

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
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store",
    };

    if (url.pathname === "/status") {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders });
      }
      if (request.method !== "GET") {
        return new Response("Method not allowed", {
          status: 405,
          headers: { ...corsHeaders, Allow: "GET, OPTIONS" },
        });
      }

      const sessionId = url.searchParams.get("session")?.trim();
      if (!sessionId || !isValidSessionId(sessionId)) {
        return new Response("A valid ?session= ID is required", {
          status: 400,
          headers: corsHeaders,
        });
      }

      const id = env.TUNNEL_SESSION.idFromName(sessionId);
      const stub = env.TUNNEL_SESSION.get(id);
      const status = await stub.fetch("https://vayu-session.internal/_vayu_status");
      const headers = new Headers(status.headers);
      for (const [name, value] of Object.entries(corsHeaders)) {
        headers.set(name, value);
      }
      return new Response(status.body, { status: status.status, headers });
    }

    // Agent connection: /connect?session=<id>
    if (url.pathname === "/connect") {
      const sessionId = url.searchParams.get("session")?.trim();
      if (!sessionId || !isValidSessionId(sessionId)) {
        return new Response("A valid ?session= ID is required", { status: 400 });
      }
      const id = env.TUNNEL_SESSION.idFromName(sessionId);
      const stub = env.TUNNEL_SESSION.get(id);
      return stub.fetch(request);
    }

    // Public preview traffic: /t/<sessionId>/...
    const match = url.pathname.match(/^\/t\/([^/]+)(\/.*)?$/);
    if (match) {
      const sessionId = match[1];
      if (!isValidSessionId(sessionId)) {
        return new Response("Invalid session ID", { status: 400 });
      }
      const restPath = match[2] || "/";
      const id = env.TUNNEL_SESSION.idFromName(sessionId);
      const stub = env.TUNNEL_SESSION.get(id);

      const forwardUrl = new URL(request.url);
      forwardUrl.pathname = `/t/${sessionId}${restPath}`;

      const forwardedRequest = new Request(forwardUrl.toString(), request);
      return stub.fetch(forwardedRequest);
    }

    return new Response("Vayu Relay is running", { status: 200 });
  },
};
