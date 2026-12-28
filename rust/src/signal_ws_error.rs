// SPDX-License-Identifier: GPL-3.0-only
use tokio_tungstenite::tungstenite::{error::TlsError, Error as WsError};

// Never expose raw alerts, certificate details or transport error strings.
fn tls_detail(err: &rustls::Error) -> &'static str {
    use rustls::Error::*;
    match err {
        AlertReceived(_) => "tls_alert",
        InvalidMessage(_) | DecryptError | EncryptError | PeerSentOversizedRecord => "tls_record",
        _ => "tls_other",
    }
}

pub(crate) fn classify_error(err: &WsError, secure: bool) -> (u16, &'static str) {
    match err {
        WsError::Http(resp) => (resp.status().as_u16(), "http"),
        WsError::Tls(TlsError::Rustls(err)) => (0, tls_detail(err)),
        WsError::Tls(_) => (0, "tls_other"),
        WsError::Io(io_err) => {
            if let Some(inner) = io_err.get_ref().and_then(|e| e.downcast_ref::<rustls::Error>()) {
                return (0, tls_detail(inner));
            }
            let detail = match io_err.kind() {
                std::io::ErrorKind::TimedOut => "timeout",
                std::io::ErrorKind::ConnectionRefused => "refused",
                std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::BrokenPipe
                | std::io::ErrorKind::ConnectionAborted => "reset",
                // rustls reports a missing close_notify as an I/O UnexpectedEof.
                std::io::ErrorKind::UnexpectedEof if secure => "tls_eof",
                std::io::ErrorKind::UnexpectedEof => "eof",
                _ => "io",
            };
            (0, detail)
        }
        WsError::Protocol(_) => (0, "protocol"),
        WsError::Url(_) => (0, "url"),
        WsError::Capacity(_) => (0, "limit"),
        _ => (0, "io"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::{AlertDescription, Error, InvalidMessage};
    use std::io::{Error as IoError, ErrorKind};

    #[test]
    fn typed_tls_errors_match_wrapped_read_errors() {
        for (error, expected) in [
            (Error::AlertReceived(AlertDescription::HandshakeFailure), "tls_alert"),
            (Error::InvalidMessage(InvalidMessage::InvalidContentType), "tls_record"),
            (Error::DecryptError, "tls_record"),
            (Error::PeerSentOversizedRecord, "tls_record"),
            (Error::General("private details".to_owned()), "tls_other"),
        ] {
            let direct = WsError::Tls(TlsError::Rustls(error.clone()));
            let wrapped = WsError::Io(IoError::new(ErrorKind::InvalidData, error));
            for e in [direct, wrapped] {
                assert_eq!(classify_error(&e, true), (0, expected));
            }
        }
    }

    #[test]
    fn missing_tls_close_notify_is_distinct_from_plain_eof_and_reset() {
        let eof = WsError::Io(ErrorKind::UnexpectedEof.into());
        assert_eq!(classify_error(&eof, true), (0, "tls_eof"));
        assert_eq!(classify_error(&eof, false), (0, "eof"));
        let reset = WsError::Io(ErrorKind::ConnectionReset.into());
        assert_eq!(classify_error(&reset, true), (0, "reset"));
    }
}
