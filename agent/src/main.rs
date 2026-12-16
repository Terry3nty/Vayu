use std::{collections::HashMap, error::Error, sync::Arc, time::Duration};

use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use reqwest::{
    Client, Method, StatusCode,
    header::{HeaderName, HeaderValue},
    redirect::Policy,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Semaphore, mpsc};
use tokio_tungstenite::{connect_async, tungstenite::Message};

const DEFAULT_RELAY: &str = "wss://relay.vayu-relay.workers.dev";
const LOCAL_REQUEST_TIMEOUT: Duration = Duration::from_secs(18);
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
const MAX_CONCURRENT_REQUESTS: usize = 64;

#[derive(Debug, Parser)]
#[command(about = "Share a temporary preview of a local development server")]
struct Args {
    #[arg(long)]
    port: u16,
    #[arg(long)]
    session: String,
    #[arg(long, default_value = DEFAULT_RELAY)]
    relay: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TunnelRequest {
    #[serde(rename = "type")]
    frame_type: String,
    request_id: String,
    method: String,
    path: String,
    #[serde(default)]
    headers: HashMap<String, String>,
    body_base64: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TunnelResponse {
    #[serde(rename = "type")]
    frame_type: &'static str,
    request_id: String,
    status: u16,
    status_text: String,
    headers: HashMap<String, String>,
    body_base64: Option<String>,
}

fn validate_session_id(session: &str) -> Result<(), String> {
    if session.is_empty()
        || session.len() > 128
        || !session
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(
            "Session IDs may contain only letters, numbers, hyphens, and underscores.".into(),
        );
    }

    Ok(())
}

fn connect_url(relay: &str, session: &str) -> Result<reqwest::Url, String> {
    validate_session_id(session)?;
    let mut url = reqwest::Url::parse(relay).map_err(|error| error.to_string())?;
    let scheme = match url.scheme() {
        "http" | "ws" => "ws",
        "https" | "wss" => "wss",
        _ => return Err("Relay must use http, https, ws, or wss.".into()),
    };

    if url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() {
        return Err("Relay must be a host URL without credentials.".into());
    }

    url.set_scheme(scheme)
        .map_err(|_| "Could not set the relay WebSocket scheme.")?;
    url.set_path("/connect");
    url.set_query(Some(&format!("session={session}")));
    url.set_fragment(None);
    Ok(url)
}

fn preview_url(relay: &str, session: &str) -> Result<String, String> {
    validate_session_id(session)?;
    let mut url = reqwest::Url::parse(relay).map_err(|error| error.to_string())?;
    let scheme = match url.scheme() {
        "http" | "ws" => "http",
        "https" | "wss" => "https",
        _ => return Err("Relay must use http, https, ws, or wss.".into()),
    };

    url.set_scheme(scheme)
        .map_err(|_| "Could not set the preview URL scheme.")?;
    url.set_path(&format!("/t/{session}/"));
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.to_string())
}

fn local_target(port: u16, path: &str) -> Result<String, String> {
    if port == 0
        || !path.starts_with('/')
        || path.starts_with("//")
        || path.contains('\\')
        || path.bytes().any(|byte| byte.is_ascii_control())
    {
        return Err("Invalid local request target.".into());
    }

    Ok(format!("http://127.0.0.1:{port}{path}"))
}

fn is_hop_by_hop_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "host"
            | "content-length"
    )
}

fn response_frame(request_id: String, status: StatusCode, message: &str) -> TunnelResponse {
    let mut headers = HashMap::new();
    headers.insert("content-type".into(), "text/plain; charset=utf-8".into());

    TunnelResponse {
        frame_type: "http_response",
        request_id,
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or("").to_string(),
        headers,
        body_base64: Some(base64::encode(message)),
    }
}

async fn forward_request(client: &Client, port: u16, frame: TunnelRequest) -> TunnelResponse {
    let request_id = frame.request_id;
    if frame.frame_type != "http_request" {
        return response_frame(
            request_id,
            StatusCode::BAD_REQUEST,
            "Unsupported tunnel frame",
        );
    }

    let method = match Method::from_bytes(frame.method.as_bytes()) {
        Ok(method) if method != Method::CONNECT && method != Method::TRACE => method,
        _ => {
            return response_frame(
                request_id,
                StatusCode::METHOD_NOT_ALLOWED,
                "Unsupported HTTP method",
            );
        }
    };

    let target = match local_target(port, &frame.path) {
        Ok(target) => target,
        Err(message) => return response_frame(request_id, StatusCode::BAD_REQUEST, &message),
    };

    let body = match frame.body_base64 {
        Some(body) if body.len() > MAX_BODY_BYTES * 4 / 3 + 4 => {
            return response_frame(
                request_id,
                StatusCode::PAYLOAD_TOO_LARGE,
                "Request body exceeds the 8 MB tunnel limit",
            );
        }
        Some(body) => match base64::decode(body) {
            Ok(body) if body.len() <= MAX_BODY_BYTES => Some(body),
            Ok(_) => {
                return response_frame(
                    request_id,
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Request body exceeds the 8 MB tunnel limit",
                );
            }
            Err(_) => {
                return response_frame(
                    request_id,
                    StatusCode::BAD_REQUEST,
                    "Invalid request body encoding",
                );
            }
        },
        None => None,
    };

    let mut request = client.request(method, target);
    for (name, value) in frame.headers {
        if is_hop_by_hop_header(&name) {
            continue;
        }

        let header_name = match HeaderName::from_bytes(name.as_bytes()) {
            Ok(name) => name,
            Err(_) => {
                return response_frame(
                    request_id,
                    StatusCode::BAD_REQUEST,
                    "Invalid request header name",
                );
            }
        };
        let header_value = match HeaderValue::from_str(&value) {
            Ok(value) => value,
            Err(_) => {
                return response_frame(
                    request_id,
                    StatusCode::BAD_REQUEST,
                    "Invalid request header value",
                );
            }
        };
        request = request.header(header_name, header_value);
    }

    if let Some(body) = body {
        request = request.body(body);
    }

    let mut response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            eprintln!("Request {request_id} to local port {port} failed: {error}");
            return response_frame(request_id, StatusCode::BAD_GATEWAY, "Local app unavailable");
        }
    };

    let status = response.status();
    let status_text = status.canonical_reason().unwrap_or("").to_string();
    let mut headers = HashMap::new();
    for (name, value) in response.headers() {
        if is_hop_by_hop_header(name.as_str()) {
            continue;
        }

        match value.to_str() {
            Ok(value) => {
                headers.insert(name.as_str().to_string(), value.to_string());
            }
            Err(error) => {
                eprintln!("Could not forward response header {name}: {error}");
            }
        }
    }

    if response
        .content_length()
        .is_some_and(|length| length > MAX_BODY_BYTES as u64)
    {
        return response_frame(
            request_id,
            StatusCode::BAD_GATEWAY,
            "Local app response exceeds the 8 MB tunnel limit",
        );
    }

    let mut response_body = Vec::new();
    loop {
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(error) => {
                eprintln!("Could not read response for request {request_id}: {error}");
                return response_frame(
                    request_id,
                    StatusCode::BAD_GATEWAY,
                    "Could not read response from local app",
                );
            }
        };
        if response_body.len() + chunk.len() > MAX_BODY_BYTES {
            return response_frame(
                request_id,
                StatusCode::BAD_GATEWAY,
                "Local app response exceeds the 8 MB tunnel limit",
            );
        }
        response_body.extend_from_slice(&chunk);
    }
    let body_base64 = (!response_body.is_empty()).then(|| base64::encode(response_body));

    TunnelResponse {
        frame_type: "http_response",
        request_id,
        status: status.as_u16(),
        status_text,
        headers,
        body_base64,
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let args = Args::parse();
    if args.port == 0 {
        return Err("--port must be between 1 and 65535.".into());
    }

    let websocket_url = connect_url(&args.relay, &args.session)?;
    let public_url = preview_url(&args.relay, &args.session)?;
    println!("Preview URL: {public_url}");
    println!("Forwarding to: http://127.0.0.1:{}", args.port);

    let client = Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(LOCAL_REQUEST_TIMEOUT)
        .build()?;
    let (websocket, _) = connect_async(websocket_url.as_str()).await?;
    println!("Connected to the Vayu relay. Press Ctrl-C to stop.");

    let (mut writer, mut reader) = websocket.split();
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<Message>(128);
    let request_semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_REQUESTS));
    let writer_task = tokio::spawn(async move {
        while let Some(message) = outbound_rx.recv().await {
            writer.send(message).await?;
        }
        Ok::<(), tokio_tungstenite::tungstenite::Error>(())
    });

    while let Some(message) = reader.next().await {
        match message? {
            Message::Text(text) => {
                let frame = match serde_json::from_str::<TunnelRequest>(text.as_ref()) {
                    Ok(frame) => frame,
                    Err(error) => {
                        eprintln!("Ignoring malformed relay frame: {error}");
                        continue;
                    }
                };
                let request_permit = request_semaphore.clone().acquire_owned().await?;
                let client = client.clone();
                let response_tx = outbound_tx.clone();
                let port = args.port;

                tokio::spawn(async move {
                    let _request_permit = request_permit;
                    let response = forward_request(&client, port, frame).await;
                    let message = match serde_json::to_string(&response) {
                        Ok(message) => Message::Text(message.into()),
                        Err(error) => {
                            eprintln!("Could not serialize tunnel response: {error}");
                            return;
                        }
                    };

                    if let Err(error) = response_tx.send(message).await {
                        eprintln!("Could not queue tunnel response: {error}");
                    }
                });
            }
            Message::Ping(payload) => {
                outbound_tx.send(Message::Pong(payload)).await?;
            }
            Message::Close(frame) => {
                if let Some(frame) = frame {
                    println!("Relay closed the session: {}", frame.reason);
                } else {
                    println!("Relay closed the session.");
                }
                break;
            }
            Message::Binary(_) => eprintln!("Ignoring unexpected binary relay frame."),
            Message::Pong(_) | Message::Frame(_) => {}
        }
    }

    drop(outbound_tx);
    writer_task.await??;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{connect_url, local_target, preview_url, validate_session_id};

    #[test]
    fn relay_urls_use_websocket_and_preview_schemes() {
        assert_eq!(
            connect_url("http://127.0.0.1:8787/", "test-room")
                .expect("valid relay")
                .as_str(),
            "ws://127.0.0.1:8787/connect?session=test-room"
        );
        assert_eq!(
            preview_url("ws://127.0.0.1:8787", "test-room").expect("valid relay"),
            "http://127.0.0.1:8787/t/test-room/"
        );
    }

    #[test]
    fn session_ids_reject_query_and_path_characters() {
        assert!(validate_session_id("valid_session-123").is_ok());
        assert!(validate_session_id("session/other").is_err());
        assert!(validate_session_id("session?other").is_err());
    }

    #[test]
    fn local_target_is_fixed_to_loopback_and_preserves_path() {
        assert_eq!(
            local_target(5173, "/assets/app.js?mode=dev").expect("valid target"),
            "http://127.0.0.1:5173/assets/app.js?mode=dev"
        );
        assert!(local_target(5173, "http://example.com/").is_err());
        assert!(local_target(5173, "//example.com/").is_err());
        assert!(local_target(0, "/").is_err());
    }
}
