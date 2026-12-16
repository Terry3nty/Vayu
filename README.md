# Vayu

Vayu is a lightweight, zero-cost, five-minute `localhost` port forwarder for
vibecoders. It gives a local development server a public preview URL without
requiring a custom domain, a long-lived tunnel, or heavy setup.

## The Vision

Getting a quick look at a local app should be as easy as starting the app and
sharing a link. Vayu connects a local development port to a public URL through
a small edge relay:

- **Instant previews:** Open a public URL and see the app running on
  `127.0.0.1` on your machine.
- **A hard five-minute lifetime:** A tunnel session expires five minutes after
  the local agent connects. The short lifetime limits how long a development
  port remains reachable, instead of leaving a tunnel exposed indefinitely.
- **Zero recurring cost:** The relay is designed to run on free-tier
  infrastructure, with no paid tunnel subscription or always-on server to
  maintain.
- **Clear ownership:** The relay, local agent, and frontend have separate
  responsibilities. The backend developer owns the Rust agent solo unless they
  explicitly ask for help; the frontend is an Angular SPA deployed to Netlify.

Vayu is for temporary development previews—not a replacement for production
hosting or a persistent ingress service.

## High-Level Architecture & Workspace Layout

### Request and response flow

```text
  Browser
    |
    | HTTPS: https://relay.vayu-relay.workers.dev/t/<sessionId>/...
    v
  Cloudflare Worker
    |
    | Route to Durable Object identified by <sessionId>
    v
  TunnelSession
  (SQLite-backed Durable Object + five-minute alarm)
    |
    | JSON frames; requestId correlates concurrent requests
    | Outbound WebSocket:
    | wss://relay.vayu-relay.workers.dev/connect?session=<id>
    v
  Local Rust Agent (~/Vayu/agent)
    |
    | HTTP to http://127.0.0.1:<port><path>
    v
  Local development server

  Responses travel back through the same WebSocket and relay to the browser.
```

### Workspace directories

The workspace is organized into three independently owned areas:

| Directory | Responsibility | Status / deployment |
| --- | --- | --- |
| `~/Vayu/relay` | Cloudflare Worker and `TunnelSession` Durable Object. The key files are `wrangler.jsonc` and `src/index.ts`. | Live at <https://relay.vayu-relay.workers.dev>. |
| `~/Vayu/agent` | Rust local forwarder that connects to the relay and proxies requests to a local port. | Backend scope; owned solo by the backend developer unless they ask for help. |
| `~/Vayu/web` | Angular frontend for creating and entering sessions, copying preview URLs, and seeing the remaining session time. | Deployed to Netlify at a `*.netlify.app` address. |

## How the Pieces Fit Together & Responsibilities

### Edge Relay (`~/Vayu/relay` — Live)

The Cloudflare Worker is the public entry point and maps each session ID to a
Durable Object:

- `GET /` is a health check and returns `200 Vayu Relay is running`.
- `/connect?session=<id>` accepts the agent's WebSocket connection. The session
  ID selects the Durable Object that owns that tunnel.
- `/t/<sessionId>...` routes public preview requests to the matching
  `TunnelSession`.
- Preview responses rewrite root-relative HTML, JavaScript module, CSS, and
  redirect URLs through `/t/<sessionId>/`, so app assets stay on their session
  instead of falling back to the relay root.
- WebSocket-based development-server features such as hot reload are not
  tunneled; reload the preview page to pick up local changes.
- `GET /status?session=<sessionId>` reports whether the local agent is connected
  and, when active, the session expiry time. It is read-only and used by the
  frontend to gate link sharing and display the countdown.
- `TunnelSession` uses SQLite-backed Durable Object storage, with the `v2`
  SQLite Durable Object migration configured in `wrangler.jsonc`.
- When an agent connects, the session stores its expiry time and schedules a
  five-minute alarm. At expiry, the Durable Object fails pending requests,
  closes its WebSockets, and clears stored data.
- Requests and responses are correlated by `requestId`, allowing multiple
  in-flight HTTP requests to share one WebSocket.
- A request with no active agent gets `502`; an expired session gets `410`;
  and a request that does not receive an agent response within the relay's
  timeout gets `504`.

### Local Forwarder (`~/Vayu/agent`)

The frontend provides a platform-specific command that downloads a prebuilt
agent from the latest GitHub Release, so preview users do not need Rust or
Cargo installed. Supported release binaries are Windows x64, macOS universal,
and Linux x64. The local agent initiates an outbound `wss://` connection, so it
can work behind typical NATs and firewalls without requiring an inbound port on
the developer's machine. It receives `http_request` frames, makes corresponding
requests to `http://127.0.0.1:<port>`, and sends `http_response` frames back
over the same WebSocket.

The agent must preserve the incoming path and query string, encode and decode
bodies as Base64, and treat a local connection refusal as an HTTP `502`
response rather than crashing or dropping the tunnel.

### Frontend (`~/Vayu/web` → `*.netlify.app`)

The Angular single-page app provides the session and preview ergonomics:

- Accept a local URL such as `http://localhost:5173` and extract its port.
- Generate a random session ID and show the matching command for the local
  agent.
- Poll the relay until the agent connects, then enable copying the public
  preview URL.
- Read the expiry time from the relay and display the five-minute countdown.

The frontend helps users configure and share a session; the relay and local
agent carry the actual preview traffic.

## Backend Specification (`~/Vayu/agent` in Rust)

The local agent implementation lives in `agent/src/main.rs`. It connects to
the relay over WebSocket and forwards requests only to `127.0.0.1` on the
selected port. It disables proxy use and redirect following, limits request
and response bodies to 8 MB, and allows at most 64 concurrent forwarded
requests.

### Building and releasing the agent

The GitHub Actions workflow builds the Windows x64, macOS universal, and Linux
x64 binaries and attaches them to a release when a tag matching
`agent-v*` is pushed. For example, `agent-v0.1.0` creates release assets used
by the frontend's download command. Local development still requires Rust and
Cargo.

### Cargo dependencies

The `agent/Cargo.toml` manifest uses:

| Crate | Configuration | Purpose |
| --- | --- | --- |
| `tokio` | `features = ["full"]` | Async runtime, task management, channels, timers, and asynchronous I/O. |
| `tokio-tungstenite` | `features = ["rustls-tls-webpki-roots"]` | WebSocket client with TLS backed by Rustls and WebPKI root certificates. |
| `futures-util` | Default features | Stream and sink utilities for splitting and driving the WebSocket. |
| `reqwest` | `default-features = false`, `features = ["rustls-tls"]` | HTTP client for forwarding requests to the local server with Rustls TLS support available. |
| `serde` | `features = ["derive"]` | Serialization and deserialization support for protocol data. |
| `serde_json` | Default features | JSON encoding and decoding for WebSocket frames. |
| `base64` | Version `0.12` | Encode and decode request and response bodies carried in JSON. |
| `clap` | `features = ["derive"]` | Command-line argument parsing. |

### Agent responsibilities

1. **Parse options and report URLs.** Accept `--port` and `--session`, plus an
   optional `--relay` whose default is
   `wss://relay.vayu-relay.workers.dev`. On startup, print the public preview
   URL and the local target being forwarded.

   ```sh
   cargo run -- --port 3000 --session test-room
   cargo run -- --port 5173 --session my-preview --relay wss://relay.vayu-relay.workers.dev
   ```

2. **Connect and set up concurrent writes.** Connect to
   `<relay>/connect?session=<sessionId>`, split the WebSocket into reader and
   writer halves, and use a `tokio::sync::mpsc` channel to send responses from
   concurrently handled requests back through the single WebSocket writer.

3. **Read and decode relay frames.** Handle WebSocket control and close frames.
   Deserialize incoming `http_request` JSON frames and Base64-decode
   `bodyBase64` when it is present.

4. **Forward to the local server.** Send the request to
   `http://127.0.0.1:<port><path>`, preserving the query string in `path`.
   Filter out `host`, `connection`, `content-length`, and
   `transfer-encoding` when forwarding headers. If the local server refuses a
   connection, return a `502 Bad Gateway` `http_response` frame and keep the
   WebSocket available for later requests.

5. **Return a protocol response.** Base64-encode response bytes, serialize an
   `http_response` JSON frame with the original `requestId`, and send it
   through the `mpsc` channel to the WebSocket writer.

### Running the local preview flow

1. Start the relay emulator from `relay/`:

   ```sh
   pnpm exec wrangler dev --port 8787
   ```

2. Start your local app, for example on port `5173`.
3. Run the frontend with `pnpm start` from `web/vayu/`. Paste the app's local
   URL and create a preview.
4. Copy the generated agent command and run it from the repository root. The
   development frontend points the agent at the local relay; production builds
   use `wss://relay.vayu-relay.workers.dev`.
5. Once the agent connects, the page enables the preview-link copy button and
   starts the countdown.

## Wire Protocol Contract

The relay and agent exchange JSON text frames. Property names are
case-sensitive and use camelCase. Bodies are Base64-encoded so binary and text
payloads can use the same JSON frame shape. `bodyBase64` is either a Base64
string or `null` when there is no body.

### `http_request` (relay → agent)

```json
{
  "type": "http_request",
  "requestId": "b3c70a99-8a5f-46f9-864a-a224d1e4d885",
  "method": "GET",
  "path": "/assets/app.js?mode=dev",
  "headers": {
    "accept": "*/*",
    "user-agent": "Example Browser"
  },
  "bodyBase64": null
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | string literal | Always `"http_request"`. |
| `requestId` | string | Unique correlation ID for this request. The response must echo it. |
| `method` | string | HTTP method from the browser request. |
| `path` | string | Local request path, including its query string when present. |
| `headers` | object of string to string | Request headers after relay routing; the relay omits `host`. |
| `bodyBase64` | string or `null` | Base64-encoded request bytes, or `null` for an empty body. |

### `http_response` (agent → relay)

```json
{
  "type": "http_response",
  "requestId": "b3c70a99-8a5f-46f9-864a-a224d1e4d885",
  "status": 200,
  "statusText": "OK",
  "headers": {
    "content-type": "text/plain; charset=utf-8"
  },
  "bodyBase64": "SGVsbG8gZnJvbSBWYXV5IQo="
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | string literal | Always `"http_response"`. |
| `requestId` | string | The matching request's ID. |
| `status` | number | HTTP status code to return to the browser. |
| `statusText` | string | HTTP reason phrase, such as `"OK"` or `"Bad Gateway"`. |
| `headers` | object of string to string | Response headers. The relay removes `content-length` and `transfer-encoding` before constructing the browser response. |
| `bodyBase64` | string or `null` | Base64-encoded response bytes, or `null` for an empty body. |

A local connection refusal should be represented as an `http_response` with
`status` `502` and `statusText` `"Bad Gateway"`. It should not be represented
as a WebSocket close.

## End-to-End Verification Checklist

1. **Check the live relay health endpoint.**

   ```sh
   curl -i https://relay.vayu-relay.workers.dev
   ```

   Confirm an HTTP `200` response with body `Vayu Relay is running`.

2. **Start a local HTTP server on port 3000.** For a quick static-file test,
   run this from a directory you are comfortable serving:

   ```sh
   python3 -m http.server 3000 --bind 127.0.0.1
   ```

   Leave it running in its terminal. Alternatively, use an existing local app
   listening on `127.0.0.1:3000`.

3. **Start the Vayu agent in a second terminal.**

   ```sh
   cd ~/Vayu/agent
   cargo run -- --port 3000 --session test-room
   ```

   Confirm it connects to the relay and prints a preview URL for `test-room`.

4. **Open or request the preview URL.**

   ```sh
   curl -i https://relay.vayu-relay.workers.dev/t/test-room/
   ```

   The response should match the local server's response. Also try a known
   asset or subpath, for example
   `https://relay.vayu-relay.workers.dev/t/test-room/index.html`.

5. **Verify the five-minute expiry.** Start a fresh session and note when the
   agent connects. Within the first five minutes the preview should work. After
   the five-minute alarm fires, confirm that the relay closes the agent
   WebSocket and the preview can no longer reach the local server. The alarm
   fails pending requests with `410` and clears session state; a later request
   after cleanup currently receives `502` because no agent is connected. Start
   a new session to preview again.

## Edge Cases & Gotchas to Keep in Mind

- **Trailing slash and subpath behavior:** These are distinct request paths:
  `/t/<sessionId>`, `/t/<sessionId>/`, and
  `/t/<sessionId>/assets/app.js`. The relay treats a route without a remaining
  subpath as `/` when forwarding, and otherwise strips the `/t/<sessionId>`
  prefix before sending the path to the agent. Preserve the remaining path and
  query string when forwarding; do not accidentally turn asset requests into
  requests for the root document.
- **Binary and text payloads:** `bodyBase64` is a transport encoding, not an
  indication that the content is text. Decode it to bytes and avoid text-only
  conversion so images, archives, and other binary request/response bodies
  remain intact.
- **Local server down:** If `127.0.0.1:<port>` refuses a connection
  (`ECONNREFUSED`), return a `502 Bad Gateway` response frame for that
  `requestId`. Keep the WebSocket open so the local server can be restarted
  without taking down the tunnel. A failure to respond at all can instead
  reach the relay's request timeout and produce `504`.
- **Five-minute expiration:** The relay sets expiry when the agent connects;
  it does not extend the current session on every browser request. At expiry,
  pending requests fail, the WebSocket closes, stored session data is cleared,
  and the preview stops working. Pending requests are failed with `410`;
  because cleanup removes the expiry record, later preview requests currently
  receive `502` for no active agent. Reconnect with a new session to continue.
- **One active agent per session:** A new WebSocket connection for the same
  unexpired session replaces the previous agent connection. Avoid running
  multiple agents with the same session ID.
- **Header handling:** Do not forward hop-by-hop or framing headers such as
  `connection`, `content-length`, or `transfer-encoding` from the browser
  request. The relay also omits `host` on the request and filters
  `content-length` and `transfer-encoding` from the response.

## Collaboration & Asking for Help

`~/Vayu/agent` is owned solo by the backend developer; make Rust changes only
when explicitly requested or when reviewing a specific blocker.

`~/Vayu/web` is the Angular frontend workspace, intended to make session
creation, port selection, preview URL copying, and the five-minute countdown
straightforward for users. It is deployed to Netlify (`*.netlify.app`). The
live Cloudflare relay remains a separate service in `~/Vayu/relay`.
