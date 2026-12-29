// SPDX-License-Identifier: GPL-3.0-only
// Controller Rust WebSocket fallback transport aligned with host-rust/src/ws_transport.rs:
// reqwest (http1_only, tcp_nodelay, no redirects, no retries) + dual CA roots
// (system native certs + Mozilla webpki-roots) + RFC 6455 upgrade verification.
// Never expose room headers, tokens, URLs, certificate details, or raw error strings.
use crate::signal_ws_error::{io_detail, tls_detail};
use reqwest::header::{
    HeaderMap, CONNECTION, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_KEY,
    SEC_WEBSOCKET_PROTOCOL, UPGRADE,
};
use std::error::Error as StdError;
#[cfg(target_env = "ohos")]
use std::time::Duration;
use tokio_tungstenite::tungstenite::handshake::client::Request;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use tokio_tungstenite::WebSocketStream;
use zeroize::Zeroize;

pub(crate) type Socket = WebSocketStream<reqwest::Upgraded>;
pub(crate) type WsFailure = (u16, &'static str, &'static str);

/// Merge platform native CA roots (when available) with Mozilla's bundled roots so
/// OHOS builds never fail solely due to a missing or partial cert store.
pub(crate) fn build_dual_root_store() -> (rustls::RootCertStore, usize, usize) {
    let mut roots = rustls::RootCertStore::empty();
    let mut native_added = 0usize;
    let native = rustls_native_certs::load_native_certs();
    for cert in native.certs {
        if roots.add(cert).is_ok() {
            native_added += 1;
        }
    }
    let before_webpki = roots.len();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let webpki_count = webpki_roots::TLS_SERVER_ROOTS.len();
    let _ = before_webpki;
    (roots, native_added, webpki_count)
}

#[cfg(target_env = "ohos")]
pub(crate) fn build_tls_config() -> Result<rustls::ClientConfig, &'static str> {
    let (roots, _, _) = build_dual_root_store();
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let mut cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| "tls_other")?
        .with_root_certificates(roots)
        .with_no_client_auth();
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(cfg)
}

#[cfg(target_env = "ohos")]
pub(crate) fn build_client(connect_timeout: Duration) -> Result<reqwest::Client, WsFailure> {
    let tls_cfg = build_tls_config().map_err(|detail| (0, detail, ""))?;
    reqwest::Client::builder()
        .no_proxy()
        .http1_only()
        .tcp_nodelay(true)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(connect_timeout)
        .use_preconfigured_tls(tls_cfg)
        .build()
        .map_err(|_| (0, "io", ""))
}

pub(crate) fn to_http_url(raw: &str) -> Result<(reqwest::Url, bool), &'static str> {
    let mut url = reqwest::Url::parse(raw).map_err(|_| "url")?;
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err("url");
    }
    let secure = match url.scheme() {
        "wss" => true,
        "ws" => false,
        _ => return Err("url"),
    };
    let next_scheme = if secure { "https" } else { "http" };
    url.set_scheme(next_scheme).map_err(|_| "url")?;
    Ok((url, secure))
}

pub(crate) fn classify_error_chain(err: &(dyn StdError + 'static), secure: bool) -> (&'static str, &'static str) {
    let mut cursor: Option<&(dyn StdError + 'static)> = Some(err);
    while let Some(current) = cursor {
        if let Some(tls) = current.downcast_ref::<rustls::Error>() {
            return tls_detail(tls);
        }
        if let Some(io_err) = current.downcast_ref::<std::io::Error>() {
            if let Some(inner) = io_err.get_ref().and_then(|e| e.downcast_ref::<rustls::Error>()) {
                return tls_detail(inner);
            }
            let detail = io_detail(io_err.kind(), secure);
            if detail != "io" {
                return (detail, "");
            }
        }
        cursor = current.source();
    }
    ("io", "")
}

pub(crate) fn classify_reqwest_error(err: &reqwest::Error, secure: bool) -> WsFailure {
    if let Some(status) = err.status() {
        return (status.as_u16(), "http", "");
    }
    let (detail, alert) = classify_error_chain(err, secure);
    if detail != "io" {
        return (0, detail, alert);
    }
    if err.is_timeout() {
        return (0, "timeout", "");
    }
    (0, "io", "")
}

/// RFC 6455 section 4.1: validate before handing upgraded bytes to the frame codec.
pub(crate) fn verify_upgrade(version: reqwest::Version, headers: &HeaderMap, accept: &str) -> Result<(), &'static str> {
    let single = |name: reqwest::header::HeaderName| {
        let mut values = headers.get_all(name).iter();
        let value = values.next()?.to_str().ok()?;
        values.next().is_none().then_some(value)
    };
    let connection_upgrade = headers
        .get_all(CONNECTION)
        .iter()
        .all(|value| value.to_str().is_ok())
        && headers.get_all(CONNECTION).iter().any(|value| {
            value.to_str().is_ok_and(|v| {
                v.split(',')
                    .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
            })
        });
    if version != reqwest::Version::HTTP_11
        || !connection_upgrade
        || !single(UPGRADE).is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
        || single(SEC_WEBSOCKET_ACCEPT) != Some(accept)
        || headers.contains_key(SEC_WEBSOCKET_EXTENSIONS)
        || headers.contains_key(SEC_WEBSOCKET_PROTOCOL)
    {
        return Err("protocol");
    }
    Ok(())
}

pub(crate) async fn connect_with_client(
    client: &reqwest::Client,
    request: Request,
    ws_cfg: WebSocketConfig,
) -> Result<Socket, WsFailure> {
    let (mut parts, _) = request.into_parts();
    if parts.method != reqwest::Method::GET
        || parts.headers.contains_key(SEC_WEBSOCKET_EXTENSIONS)
        || parts.headers.contains_key(SEC_WEBSOCKET_PROTOCOL)
        || parts.headers.contains_key("proxy-authorization")
    {
        return Err((0, "invalid", ""));
    }
    let mut raw_uri = parts.uri.to_string();
    let parsed = to_http_url(&raw_uri);
    raw_uri.zeroize();
    let (url, secure) = parsed.map_err(|detail| (0, detail, ""))?;
    let key = parts
        .headers
        .get(SEC_WEBSOCKET_KEY)
        .ok_or((0, "invalid", ""))?;
    let accept = derive_accept_key(key.as_bytes());
    for name in ["x-nrd-auth", "authorization", "cookie"] {
        if let Some(value) = parts.headers.get_mut(name) {
            value.set_sensitive(true);
        }
    }
    let response = client
        .get(url)
        .version(reqwest::Version::HTTP_11)
        .headers(parts.headers)
        .send()
        .await
        .map_err(|e| classify_reqwest_error(&e, secure))?;
    if response.status() != reqwest::StatusCode::SWITCHING_PROTOCOLS {
        return Err((response.status().as_u16(), "http", ""));
    }
    verify_upgrade(response.version(), response.headers(), &accept)
        .map_err(|detail| (0, detail, ""))?;
    let stream = response
        .upgrade()
        .await
        .map_err(|e| classify_reqwest_error(&e, secure))?;
    Ok(WebSocketStream::from_raw_socket(stream, Role::Client, Some(ws_cfg)).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use rustls::{AlertDescription, Error as RustlsError, InvalidMessage};
    use std::io::{Error as IoError, ErrorKind};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::Message;

    fn test_ws_config() -> WebSocketConfig {
        let mut cfg = WebSocketConfig::default();
        cfg.max_message_size = Some(1048576);
        cfg.max_frame_size = Some(1048576);
        cfg.max_write_buffer_size = 2 * 1048576;
        cfg
    }

    fn test_http_client() -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .http1_only()
            .tcp_nodelay(true)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .unwrap()
    }

    #[test]
    fn dual_root_store_builds_without_panic() {
        let (roots, native_added, webpki_count) = build_dual_root_store();
        assert!(webpki_count > 0);
        assert!(roots.len() >= webpki_count || native_added > 0);
        assert!(!roots.is_empty());
    }

    #[test]
    fn error_chain_preserves_fine_grained_tls_and_io_classification() {
        let alert_io = IoError::new(
            ErrorKind::InvalidData,
            RustlsError::AlertReceived(AlertDescription::UnknownCA),
        );
        assert_eq!(classify_error_chain(&alert_io, true), ("tls_alert", "unknown_ca"));

        let record_io = IoError::new(
            ErrorKind::InvalidData,
            RustlsError::InvalidMessage(InvalidMessage::InvalidContentType),
        );
        assert_eq!(classify_error_chain(&record_io, true), ("tls_record", ""));

        let tls_other = RustlsError::General("private cert subject".into());
        assert_eq!(classify_error_chain(&tls_other, true), ("tls_other", ""));

        let eof = IoError::from(ErrorKind::UnexpectedEof);
        assert_eq!(classify_error_chain(&eof, true), ("tls_eof", ""));
        assert_eq!(classify_error_chain(&eof, false), ("eof", ""));

        let reset = IoError::from(ErrorKind::ConnectionReset);
        assert_eq!(classify_error_chain(&reset, true), ("reset", ""));
    }

    #[test]
    fn to_http_url_maps_ws_schemes_and_rejects_unsafe_inputs() {
        let (https, secure) = to_http_url("wss://nrd.nie.163.com/socket.io/?EIO=4&transport=websocket").unwrap();
        assert!(secure);
        assert_eq!(https.scheme(), "https");
        let (http, secure) = to_http_url("ws://127.0.0.1:18763/socket.io/?EIO=4").unwrap();
        assert!(!secure);
        assert_eq!(http.scheme(), "http");
        for bad in [
            "https://nrd.nie.163.com/",
            "http://127.0.0.1:18763/",
            "wss://user:pass@nrd.nie.163.com/",
            "wss://nrd.nie.163.com/#frag",
        ] {
            assert_eq!(to_http_url(bad), Err("url"));
        }
    }

    #[test]
    fn verify_upgrade_accepts_rfc6455_and_rejects_invalid_responses() {
        let mut headers = HeaderMap::new();
        headers.insert(CONNECTION, "keep-alive, Upgrade".parse().unwrap());
        headers.insert(UPGRADE, "WebSocket".parse().unwrap());
        headers.insert(SEC_WEBSOCKET_ACCEPT, "expected-accept".parse().unwrap());
        assert!(verify_upgrade(reqwest::Version::HTTP_11, &headers, "expected-accept").is_ok());
        assert_eq!(verify_upgrade(reqwest::Version::HTTP_2, &headers, "expected-accept"), Err("protocol"));
        assert_eq!(verify_upgrade(reqwest::Version::HTTP_11, &headers, "wrong"), Err("protocol"));
        let mut with_ext = headers.clone();
        with_ext.insert(SEC_WEBSOCKET_EXTENSIONS, "permessage-deflate".parse().unwrap());
        assert_eq!(verify_upgrade(reqwest::Version::HTTP_11, &with_ext, "expected-accept"), Err("protocol"));
    }

    #[tokio::test]
    async fn non_101_http_status_codes_are_reported_accurately() {
        for status_code in [400u16, 401, 403, 502] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await.unwrap();
                let resp = format!("HTTP/1.1 {status_code} Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                sock.write_all(resp.as_bytes()).await.unwrap();
            });
            let url = format!("ws://{addr}/socket.io/?transport=websocket&EIO=4");
            let mut req = url.into_client_request().unwrap();
            req.headers_mut().insert("X-NRD-AUTH", "tok".parse().unwrap());
            let client = test_http_client();
            let res = connect_with_client(&client, req, test_ws_config()).await;
            assert!(matches!(res, Err((code, "http", "")) if code == status_code));
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn http1_upgrade_roundtrip_preserves_extra_headers_and_frames() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            while !bytes.ends_with(b"\r\n\r\n") {
                let mut b = [0u8; 1];
                sock.read_exact(&mut b).await.unwrap();
                bytes.push(b[0]);
            }
            let text = String::from_utf8(bytes).unwrap();
            let hdr = |name: &str| -> Option<String> {
                text.lines()
                    .filter_map(|l| l.split_once(':'))
                    .find(|(k, _)| k.eq_ignore_ascii_case(name))
                    .map(|(_, v)| v.trim().to_string())
            };
            assert_eq!(hdr("x-nrd-auth").as_deref(), Some("fixture-tok"));
            assert_eq!(hdr("x-nrd-controlling").as_deref(), Some("0"));
            assert_eq!(hdr("streamer_version").as_deref(), Some("V3.1.14"));
            assert_eq!(hdr("streamer_flag").as_deref(), Some(r#"{"sdp_flags":{"gzip_sdp":false}}"#));
            let key = hdr("sec-websocket-key").unwrap();
            let accept = derive_accept_key(key.as_bytes());
            let resp = format!(
                "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
            let mut ws = WebSocketStream::from_raw_socket(sock, Role::Server, None).await;
            ws.send(Message::Text("0{\"sid\":\"ok\"}".into())).await.unwrap();
            let msg = ws.next().await.unwrap().unwrap();
            assert_eq!(msg, Message::Text("40".into()));
        });
        let url = format!("ws://{addr}/socket.io/?transport=websocket&EIO=4");
        let mut req = url.into_client_request().unwrap();
        req.headers_mut().insert("X-NRD-AUTH", "fixture-tok".parse().unwrap());
        req.headers_mut().insert("X-NRD-CONTROLLING", "0".parse().unwrap());
        req.headers_mut().insert("streamer_version", "V3.1.14".parse().unwrap());
        req.headers_mut().insert("streamer_flag", r#"{"sdp_flags":{"gzip_sdp":false}}"#.parse().unwrap());
        let client = test_http_client();
        let mut ws = connect_with_client(&client, req, test_ws_config()).await.unwrap();
        assert_eq!(ws.next().await.unwrap().unwrap(), Message::Text("0{\"sid\":\"ok\"}".into()));
        ws.send(Message::Text("40".into())).await.unwrap();
        server.await.unwrap();
    }
}
