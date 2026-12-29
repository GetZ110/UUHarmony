// SPDX-License-Identifier: GPL-3.0-only
use tokio_tungstenite::tungstenite::{error::TlsError, Error as WsError};

// Never expose raw alerts, certificate details or transport error strings.
pub(crate) fn alert_detail(alert: rustls::AlertDescription) -> &'static str {
    use rustls::AlertDescription::*;
    match alert {
        CloseNotify => "close_notify",
        UnexpectedMessage => "unexpected_message",
        BadRecordMac => "bad_record_mac",
        DecryptionFailed => "decryption_failed",
        RecordOverflow => "record_overflow",
        DecompressionFailure => "decompression_failure",
        HandshakeFailure => "handshake_failure",
        BadCertificate => "bad_certificate",
        UnsupportedCertificate => "unsupported_certificate",
        CertificateRevoked => "certificate_revoked",
        CertificateExpired => "certificate_expired",
        CertificateUnknown => "certificate_unknown",
        IllegalParameter => "illegal_parameter",
        UnknownCA => "unknown_ca",
        AccessDenied => "access_denied",
        DecodeError => "decode_error",
        DecryptError => "decrypt_error",
        ProtocolVersion => "protocol_version",
        InsufficientSecurity => "insufficient_security",
        InternalError => "internal_error",
        InappropriateFallback => "inappropriate_fallback",
        UserCanceled => "user_canceled",
        MissingExtension => "missing_extension",
        UnsupportedExtension => "unsupported_extension",
        UnrecognisedName => "unrecognised_name",
        BadCertificateStatusResponse => "bad_certificate_status_response",
        UnknownPSKIdentity => "unknown_psk_identity",
        CertificateRequired => "certificate_required",
        NoApplicationProtocol => "no_application_protocol",
        _ => "other_alert",
    }
}

pub(crate) fn tls_detail(err: &rustls::Error) -> (&'static str, &'static str) {
    use rustls::Error::*;
    match err {
        AlertReceived(alert) => ("tls_alert", alert_detail(*alert)),
        InvalidMessage(_) | DecryptError | EncryptError | PeerSentOversizedRecord => ("tls_record", ""),
        _ => ("tls_other", ""),
    }
}

pub(crate) fn io_detail(kind: std::io::ErrorKind, secure: bool) -> &'static str {
    match kind {
        std::io::ErrorKind::TimedOut => "timeout",
        std::io::ErrorKind::ConnectionRefused => "refused",
        std::io::ErrorKind::ConnectionReset
        | std::io::ErrorKind::BrokenPipe
        | std::io::ErrorKind::ConnectionAborted => "reset",
        // rustls reports a missing close_notify as an I/O UnexpectedEof.
        std::io::ErrorKind::UnexpectedEof if secure => "tls_eof",
        std::io::ErrorKind::UnexpectedEof => "eof",
        _ => "io",
    }
}

pub(crate) fn classify_error_with_alert(err: &WsError, secure: bool) -> (u16, &'static str, &'static str) {
    match err {
        WsError::Http(resp) => (resp.status().as_u16(), "http", ""),
        WsError::Tls(TlsError::Rustls(err)) => {
            let (detail, alert) = tls_detail(err);
            (0, detail, alert)
        }
        WsError::Tls(_) => (0, "tls_other", ""),
        WsError::Io(io_err) => {
            if let Some(inner) = io_err.get_ref().and_then(|e| e.downcast_ref::<rustls::Error>()) {
                let (detail, alert) = tls_detail(inner);
                return (0, detail, alert);
            }
            let detail = io_detail(io_err.kind(), secure);
            (0, detail, "")
        }
        WsError::Protocol(_) => (0, "protocol", ""),
        WsError::Url(_) => (0, "url", ""),
        WsError::Capacity(_) => (0, "limit", ""),
        _ => (0, "io", ""),
    }
}

#[cfg(test)]
pub(crate) fn classify_error(err: &WsError, secure: bool) -> (u16, &'static str) {
    let (http, detail, _) = classify_error_with_alert(err, secure);
    (http, detail)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::{AlertDescription, Error, InvalidMessage};
    use std::io::{Error as IoError, ErrorKind};

    #[test]
    fn typed_tls_errors_match_wrapped_read_errors() {
        for (error, expected, expected_alert) in [
            (Error::AlertReceived(AlertDescription::HandshakeFailure), "tls_alert", "handshake_failure"),
            (Error::AlertReceived(AlertDescription::CloseNotify), "tls_alert", "close_notify"),
            (Error::AlertReceived(AlertDescription::UnknownCA), "tls_alert", "unknown_ca"),
            (Error::AlertReceived(AlertDescription::DecodeError), "tls_alert", "decode_error"),
            (Error::AlertReceived(AlertDescription::Unknown(250)), "tls_alert", "other_alert"),
            (Error::InvalidMessage(InvalidMessage::InvalidContentType), "tls_record", ""),
            (Error::DecryptError, "tls_record", ""),
            (Error::PeerSentOversizedRecord, "tls_record", ""),
            (Error::General("private details".to_owned()), "tls_other", ""),
        ] {
            let direct = WsError::Tls(TlsError::Rustls(error.clone()));
            let wrapped = WsError::Io(IoError::new(ErrorKind::InvalidData, error));
            for e in [direct, wrapped] {
                assert_eq!(classify_error(&e, true), (0, expected));
                assert_eq!(classify_error_with_alert(&e, true), (0, expected, expected_alert));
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
        assert_eq!(classify_error_with_alert(&reset, true), (0, "reset", ""));
    }

    #[test]
    fn alert_detail_maps_known_variants_and_bounds_unknown() {
        for (variant, expected) in [
            (AlertDescription::CloseNotify, "close_notify"),
            (AlertDescription::UnexpectedMessage, "unexpected_message"),
            (AlertDescription::RecordOverflow, "record_overflow"),
            (AlertDescription::HandshakeFailure, "handshake_failure"),
            (AlertDescription::BadCertificate, "bad_certificate"),
            (AlertDescription::CertificateExpired, "certificate_expired"),
            (AlertDescription::UnknownCA, "unknown_ca"),
            (AlertDescription::DecodeError, "decode_error"),
            (AlertDescription::DecryptError, "decrypt_error"),
            (AlertDescription::ProtocolVersion, "protocol_version"),
            (AlertDescription::InternalError, "internal_error"),
            (AlertDescription::NoApplicationProtocol, "no_application_protocol"),
            (AlertDescription::Unknown(241), "other_alert"),
        ] {
            assert_eq!(alert_detail(variant), expected);
        }
    }
}
