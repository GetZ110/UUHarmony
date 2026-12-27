// SPDX-License-Identifier: GPL-3.0-only
//! Tracks the secure-desktop reports on a single live peer. The latest host
//! report can change after this connection's automatic login has been disarmed.
use crate::protocol::{decode_wire, WireValue};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SecureDesktopReport { pub locked: bool, pub supported: bool }

/// SecureDesktopState: proto3 bool fields 1 (locked), 5 (unlock support).
/// Omitted bools retain protobuf false semantics; duplicates/type errors fail closed.
pub fn parse_secure_desktop(data: &[u8]) -> Option<SecureDesktopReport> {
    if data.len() > 4096 { return None; }
    let mut locked = None;
    let mut supported = None;
    for field in decode_wire(data).ok()? {
        let slot = match field.number { 1 => &mut locked, 5 => &mut supported, _ => continue };
        if slot.is_some() { return None; }
        let WireValue::Varint(v @ 0..=1) = field.value else { return None; };
        *slot = Some(v == 1);
    }
    Some(SecureDesktopReport { locked: locked.unwrap_or(false), supported: supported.unwrap_or(false) })
}

/// Inspect only the selected protobuf field. An unrelated malformed/JSON packet
/// cannot invalidate a lock report. Once the selected field is identified, an
/// invalid length, type or duplicate is a malformed report rather than absence.
fn selected_body(data: &[u8], selected: u32) -> Result<Option<&[u8]>, ()> {
    let mut offset = 0;
    let mut body = None;
    while offset < data.len() {
        let key = match crate::protocol::varint(data, &mut offset) {
            Ok(key) => key,
            Err(_) => return if body.is_some() { Err(()) } else { Ok(None) },
        };
        let matches = key >> 3 == u64::from(selected);
        let invalid = || if matches || body.is_some() { Err(()) } else { Ok(None) };
        if key >> 3 == 0 || key >> 3 > 0x1fff_ffff { return invalid(); }
        let value = match key & 7 {
            0 => crate::protocol::varint(data, &mut offset).map(|_| None),
            1 => crate::protocol::take(data, &mut offset, 8).map(|_| None),
            2 => crate::protocol::varint(data, &mut offset).and_then(|length| {
                let length = usize::try_from(length).map_err(|_| crate::protocol::WireError::Truncated)?;
                crate::protocol::take(data, &mut offset, length).map(Some)
            }),
            5 => crate::protocol::take(data, &mut offset, 4).map(|_| None),
            _ => return invalid(),
        };
        let value = match value { Ok(value) => value, Err(_) => return invalid() };
        if matches {
            if body.is_some() { return Err(()); }
            body = Some(value.ok_or(())?);
        }
    }
    Ok(body)
}

/// Tracks secure-desktop observations and reserves one submission for this peer.
/// Latest readable state and the first permanent stop reason are independent.
#[derive(Default)]
pub struct UnlockLifecycle {
    closed: bool,
    stop_reason: Option<&'static str>,
    latest: Option<SecureDesktopReport>,
    attempted: bool,
    submitted: u64,
    revoked: bool,
}

impl UnlockLifecycle {
    /// Only the latest valid report on this live peer establishes unlocked.
    /// Permanent attempt stop reasons do not erase subsequent host readback.
    pub fn observed_unlocked(&self) -> bool {
        self.active() && self.latest.is_some_and(|report| !report.locked)
    }
    pub fn permitted(&self) -> bool {
        self.active() && !self.attempted && self.stop_reason.is_none()
            && self.latest == Some(SecureDesktopReport { locked:true, supported:true })
    }
    /// Consume before handing bytes to the transport. Neither a failed send nor
    /// a later lock-state report may authorize a second password submission.
    pub fn reserve(&mut self) -> Result<(), &'static str> {
        if self.attempted { return Err("unlock_already_attempted"); }
        if let Some(reason) = self.stop_reason { return Err(reason); }
        if self.latest != Some(SecureDesktopReport { locked:true, supported:true }) {
            return Err(self.state_reason());
        }
        self.attempted = true;
        Ok(())
    }
    pub fn submitted(&mut self) { self.submitted += 1; }
    pub fn attempted(&self) -> bool { self.attempted }
    pub fn submitted_count(&self) -> u64 { self.submitted }
    fn stop(&mut self, reason: &'static str) {
        self.stop_reason.get_or_insert(reason);
    }

    pub fn active(&self) -> bool { !self.revoked && !self.closed }
    pub fn revoke(&mut self) { self.revoked=true; self.stop("unlock_session_revoked"); }

    pub fn close(&mut self) {
        self.revoke();
        self.closed = true;
        self.latest = None;
    }

    pub fn observe(&mut self, packet: &[u8]) -> Option<Option<SecureDesktopReport>> {
        if self.closed { return None; }
        // CONTROL also carries JSON input/heartbeat data. JSON is never a
        // SystemStateChange envelope, including strings containing wire bytes.
        // An object starts with 0x7b, which is also an invalid group tag for
        // protobuf field 15. Validate it as JSON without allocating its values.
        if packet.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{')
            && serde_json::from_slice::<serde::de::IgnoredAny>(packet).is_ok()
        {
            return None;
        }
        let parsed = selected_body(packet, 15).and_then(|change| {
            let Some(change) = change else { return Ok(None); };
            selected_body(change, 1)
        });
        let report = match parsed {
            Ok(None) => return None,
            Ok(Some(data)) => parse_secure_desktop(data),
            Err(()) => None,
        };
        self.latest = report;
        match report {
            None => self.stop("unlock_invalid_state"),
            Some(report) if !report.locked => self.stop("unlock_already_unlocked"),
            Some(report) if !report.supported => self.stop("unlock_unsupported"),
            Some(_) => (),
        }
        Some(report)
    }

    pub fn state_reason(&self) -> &'static str {
        match self.latest {
            None => "unlock_state_unknown",
            Some(report) if !report.locked => "unlock_not_locked",
            Some(report) if !report.supported => "unlock_unsupported",
            Some(_) => "unlock_verified_target_and_credential_channel_required",
        }
    }

    pub fn stop_reason(&self) -> Option<&'static str> { self.stop_reason }

    pub fn reason(&self) -> &'static str {
        self.stop_reason.unwrap_or_else(|| self.state_reason())
    }
}

/// Official Android 4.45.0 UnlockRemoteSystem.h: SimpleAction15 with the
/// JSON `key` password member, wrapped as Message3 and sent on TEXT.
/// No terminal authentication or ordinary keyboard event participates.
pub fn desktop_packet(seq:u64, password:&[u8]) -> Result<zeroize::Zeroizing<Vec<u8>>, &'static str> {
    let password=std::str::from_utf8(password).map_err(|_|"unlock_invalid_password")?;
    if password.is_empty() || password.len()>1024 || password.contains('\0') { return Err("unlock_invalid_password"); }
    let mut payload=zeroize::Zeroizing::new(Vec::with_capacity(password.len()*6+16));
    payload.extend_from_slice(b"{\"key\":");
    serde_json::to_writer(&mut *payload,password).map_err(|_|"unlock_invalid_password")?;
    payload.push(b'}');
    let mut action=zeroize::Zeroizing::new(Vec::with_capacity(payload.len()+16));
    crate::wire::int(1,15,&mut action);
    crate::wire::bytes(2,&payload,&mut action);
    Ok(zeroize::Zeroizing::new(crate::wire::envelope(seq,3,&action)))
}

/// Mac login-window delivery gate. Separate from the Windows `UnlockLifecycle`
/// (which stays strictly one-shot per peer): Mac permits one initial attempt and
/// at most one retry per live peer, bounded by confirmed failures and a 15s
/// confirmation timeout to avoid locking out the macOS account.
pub const MAC_UNLOCK_MAX_ATTEMPTS: u32 = 2;
pub const MAC_UNLOCK_CONFIRM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

pub struct MacUnlockGate {
    attempts: u32,
    submitted: u64,
    failures: u32,
    sending_seq: Option<u64>,
    pending_seq: Option<u64>,
    pending_since: Option<std::time::Instant>,
    last_failure: Option<&'static str>,
}
impl Default for MacUnlockGate {
    fn default() -> Self {
        Self { attempts: 0, submitted: 0, failures: 0, sending_seq: None, pending_seq: None, pending_since: None, last_failure: None }
    }
}
impl MacUnlockGate {
    pub fn pending(&self) -> bool { self.pending_seq.is_some() }
    pub fn failures(&self) -> u32 { self.failures }
    pub fn submitted_count(&self) -> u64 { self.submitted }

    pub fn expire_stale(&mut self, now: std::time::Instant) {
        if self.pending_since.is_some_and(|at| now.saturating_duration_since(at) >= MAC_UNLOCK_CONFIRM_TIMEOUT) {
            self.clear_pending();
            self.record_failure("mac_unlock_unconfirmed");
        }
    }
    fn clear_pending(&mut self) { self.pending_seq = None; self.pending_since = None; }
    fn record_failure(&mut self, reason: &'static str) { self.failures = (self.failures + 1).min(MAC_UNLOCK_MAX_ATTEMPTS); self.last_failure = Some(reason); }

    pub fn permitted(&self, active: bool, locked: Option<bool>, supported: Option<bool>) -> bool {
        active && !self.pending() && self.attempts < MAC_UNLOCK_MAX_ATTEMPTS
            && locked == Some(true) && supported == Some(true)
    }
    pub fn reason(&self, active: bool, locked: Option<bool>, supported: Option<bool>) -> &'static str {
        if !active { return "unlock_session_revoked"; }
        if self.pending() { return "mac_unlock_pending_confirmation"; }
        if locked == Some(false) { return "unlock_not_locked"; }
        if locked == Some(true) && supported == Some(false) { return "unlock_unsupported"; }
        if locked != Some(true) || supported != Some(true) { return "unlock_state_unknown"; }
        if self.attempts >= MAC_UNLOCK_MAX_ATTEMPTS { return "mac_unlock_retry_exhausted"; }
        "ready"
    }

    /// Reserves a slot before encoding; an invalid password never consumes a
    /// failure budget or sets pending. Returns the exact action-15 TEXT packet.
    pub fn prepare(&mut self, seq: u64, password: &[u8]) -> Result<zeroize::Zeroizing<Vec<u8>>, &'static str> {
        if self.attempts >= MAC_UNLOCK_MAX_ATTEMPTS { return Err("mac_unlock_retry_exhausted"); }
        if self.pending() { return Err("mac_unlock_pending_confirmation"); }
        let packet = desktop_packet(seq, password)?;
        // Charge before entering SCTP. Readback may race the send future and a
        // transport timeout cannot establish that no bytes were delivered.
        self.attempts += 1;
        self.sending_seq = Some(seq);
        self.pending_seq = Some(seq);
        self.pending_since = Some(std::time::Instant::now());
        self.last_failure = None;
        Ok(packet)
    }
    pub fn transport_result(&mut self, seq: u64, sent: bool) {
        if self.sending_seq != Some(seq) { return; }
        self.sending_seq = None;
        if sent { self.submitted += 1; } else if self.pending_seq==Some(seq) { self.clear_pending(); }
    }
    pub fn on_unlocked_readback(&mut self) { self.clear_pending(); self.last_failure = None; }
    /// Only a ReportError (-5) observed while a Mac submission is pending is an
    /// unlock failure. Privacy ReportError (-7) and idle reports never touch it.
    pub fn on_report_packet(&mut self, data: &[u8]) -> bool {
        if self.pending_seq.is_none() || data.len() > 4096 { return false; }
        let Ok(Some(report)) = selected_body(data, 12) else { return false; };
        let Ok(fields) = decode_wire(report) else { return false; };
        let mut codes = fields.iter().filter(|f| f.number == 2);
        let Some(WireValue::Varint(code)) = codes.next().map(|f| &f.value) else { return false; };
        if codes.next().is_some() || (*code != (-5i64) as u64 && *code != (-5i32) as u32 as u64) {
            return false;
        }
        self.clear_pending();
        self.record_failure("mac_unlock_rejected");
        true
    }
    pub fn last_failure(&self) -> bool { self.last_failure.is_some() }
    pub fn snapshot(&self, active: bool, locked: Option<bool>, supported: Option<bool>) -> serde_json::Value {
        serde_json::json!({
            "available": self.permitted(active, locked, supported),
            "pending": self.pending(),
            "submittedCount": self.submitted,
            "failureCount": self.failures,
            "maxAttempts": MAC_UNLOCK_MAX_ATTEMPTS,
            "lastFailure": self.last_failure(),
            "failureReason": self.last_failure,
            "attemptCount": self.attempts,
            "blockReason": self.reason(active, locked, supported),
        })
    }
}

#[cfg(test)] mod sender_tests {
    use super::*;
    fn report(locked:bool)->Vec<u8>{let mut state=vec![];crate::wire::int(1,locked as u64,&mut state);crate::wire::int(5,1,&mut state);let mut change=vec![];crate::wire::bytes(1,&state,&mut change);crate::wire::envelope(1,15,&change)}
    #[test]fn unlocked_readback_is_latest_valid_live_peer_only(){
        let mut gate=UnlockLifecycle::default();assert!(!gate.observed_unlocked());
        gate.observe(&report(true));gate.reserve().unwrap();gate.observe(&report(false));assert!(gate.observed_unlocked());
        // An unrelated message preserves readback; a malformed selected report clears it.
        gate.observe(b"{\"heartbeat\":true}");assert!(gate.observed_unlocked());
        gate.observe(&crate::wire::envelope(1,15,&[10,2,8,2]));assert!(!gate.observed_unlocked());
        gate.observe(&report(false));assert!(gate.observed_unlocked());gate.revoke();assert!(!gate.observed_unlocked());
        assert!(!UnlockLifecycle::default().observed_unlocked());
    }
    #[test]fn unlocked_and_out_of_order_send_zero(){let mut gate=UnlockLifecycle::default();gate.observe(&report(false));assert!(gate.reserve().is_err());gate.observe(&report(true));assert!(gate.reserve().is_err());assert_eq!(gate.submitted_count(),0);}
    #[test]fn attempts_never_retry_and_new_peer_is_independent(){let mut old=UnlockLifecycle::default();old.observe(&report(true));old.reserve().unwrap();assert!(old.reserve().is_err());old.observe(&report(true));assert!(old.reserve().is_err());let mut new=UnlockLifecycle::default();new.observe(&report(true));new.reserve().unwrap();new.submitted();assert_eq!(new.submitted_count(),1);assert_eq!(old.submitted_count(),0);}
    #[test]fn duplicate_locked_reports_are_idempotent_and_cancellation_never_rearms(){let mut gate=UnlockLifecycle::default();gate.revoke();gate.observe(&report(true));assert!(gate.reserve().is_err());let mut gate=UnlockLifecycle::default();gate.observe(&report(true));gate.observe(&report(true));assert!(gate.permitted());gate.reserve().unwrap();gate.observe(&report(true));assert!(gate.reserve().is_err());gate.close();gate.observe(&report(true));assert!(gate.reserve().is_err());}
    fn report_error(seq:u64,code:i32)->Vec<u8>{let mut r=vec![];crate::wire::int(2,code as u32 as u64,&mut r);crate::wire::bytes(3,b"secret host text",&mut r);crate::wire::envelope(seq,12,&r)}
    #[test]
    fn mac_gate_bounds_retries_and_never_leaks_password(){
        let secret=b"Mac-Secret-Pw!";
        let mut g=MacUnlockGate::default();
        assert!(g.permitted(true,Some(true),Some(true)));
        // Bad password consumes nothing and stores nothing.
        assert_eq!(g.prepare(1,b"").unwrap_err(),"unlock_invalid_password");
        assert!(g.permitted(true,Some(true),Some(true)));
        let p=g.prepare(10,secret).unwrap();
        assert!(g.pending());
        assert!(!g.permitted(true,Some(true),Some(true)));
        g.transport_result(10,true);
        assert_eq!(g.submitted_count(),1);
        assert!(g.pending());
        // Unrelated report (-7 privacy error) must not resolve or count as failure.
        assert!(!g.on_report_packet(&report_error(99,-7)));
        assert!(g.pending());
        // Rejection (-5) allows exactly one more attempt.
        assert!(g.on_report_packet(&report_error(99,-5)));
        assert!(!g.pending());
        assert_eq!(g.failures(),1);
        assert!(g.permitted(true,Some(true),Some(true)));
        g.prepare(11,secret).unwrap();g.transport_result(11,true);
        assert!(g.on_report_packet(&report_error(99,-5)));
        assert_eq!(g.failures(),2);
        assert_eq!(g.reason(true,Some(true),Some(true)),"mac_unlock_retry_exhausted");
        assert!(g.prepare(12,secret).is_err());
        // No plaintext in any packet/snapshot JSON or error.
        let snap=g.snapshot(true,Some(true),Some(true)).to_string();
        assert!(!snap.contains("Mac-Secret-Pw") && !snap.contains("secret host text"));
        let mut expected=Vec::new();crate::wire::int(1,15,&mut expected);crate::wire::bytes(2,b"{\"key\":\"Mac-Secret-Pw!\"}",&mut expected);
        assert_eq!(&*p,&crate::wire::envelope(10,3,&expected)); // exact action 15 encoding only
    }
    #[test]
    fn mac_gate_timeout_unlocked_and_send_failure_paths(){
        let mut g=MacUnlockGate::default();
        g.prepare(20,b"pw").unwrap();g.transport_result(20,true);
        // Send failure does not count as a host password failure.
        let mut s=MacUnlockGate::default();s.prepare(21,b"pw").unwrap();s.transport_result(21,false);
        assert!(!s.pending() && s.failures()==0 && s.submitted_count()==0);
        // Unlocked readback clears pending without failure; re-lock permits.
        g.on_unlocked_readback();
        assert!(!g.pending() && g.failures()==0);
        assert!(g.permitted(true,Some(true),Some(true)));
        assert!(!g.permitted(false,Some(true),Some(true)));
        assert!(!g.permitted(true,Some(false),Some(true)));
        assert!(!g.permitted(true,Some(true),Some(false)));
        // Timeout increments failure budget and allows one manual retry.
        let mut t=MacUnlockGate::default();
        t.prepare(30,b"pw").unwrap();t.transport_result(30,true);
        let now=std::time::Instant::now();
        t.expire_stale(now+std::time::Duration::from_secs(14));assert!(t.pending());
        t.expire_stale(now+std::time::Duration::from_secs(16));assert!(!t.pending() && t.failures()==1);
        assert!(t.permitted(true,Some(true),Some(true)));
        t.prepare(31,b"pw").unwrap();t.transport_result(31,true);
        t.expire_stale(now+std::time::Duration::from_secs(32));assert_eq!(t.failures(),2);
        assert_eq!(t.reason(true,Some(true),Some(true)),"mac_unlock_retry_exhausted");
    }
    #[test]
    fn mac_budget_survives_early_readback_relock_and_ambiguous_sends() {
        for success in [true, false] {
            let mut gate=MacUnlockGate::default();
            for seq in 1..=2 {
                gate.prepare(seq,b"test").unwrap();
                if success { gate.on_unlocked_readback(); }
                gate.transport_result(seq,success);
            }
            assert!(!gate.permitted(true,Some(true),Some(true)));
            assert_eq!(gate.prepare(3,b"test").unwrap_err(),"mac_unlock_retry_exhausted");
            assert_eq!(gate.failures(),0);
            assert_eq!(gate.submitted_count(),if success {2}else{0});
        }
    }
    #[test]
    fn mac_timeout_is_not_a_rejection_and_duplicate_reports_are_ignored() {
        let mut gate=MacUnlockGate::default();
        gate.prepare(42,b"test").unwrap();
        let mut bad=report_error(2,-5);
        bad.extend_from_slice(&report_error(3,-5));
        assert!(!gate.on_report_packet(&bad));
        gate.expire_stale(std::time::Instant::now()+MAC_UNLOCK_CONFIRM_TIMEOUT);
        assert!(!gate.on_report_packet(&report_error(3,-5)));
        assert_eq!(gate.snapshot(true,Some(true),Some(true))["failureReason"],"mac_unlock_unconfirmed");
    }
    #[test]fn exact_standard_desktop_encoding_and_bounds(){let packet=desktop_packet(1,b"test").unwrap();let mut action=vec![];crate::wire::int(1,15,&mut action);crate::wire::bytes(2,b"{\"key\":\"test\"}",&mut action);assert_eq!(&*packet,&crate::wire::envelope(1,3,&action));for p in [&b""[..],&b"x\0y"[..],&b"\xff"[..]]{assert!(desktop_packet(1,p).is_err());}assert!(desktop_packet(1,&vec![b'x';1025]).is_err());}
}
