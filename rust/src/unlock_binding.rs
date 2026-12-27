use super::{cores, cstring, peer, session, Core};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::ffi::{c_char, CStr};
use std::sync::atomic::{AtomicU64, Ordering};

pub(crate) const PLATFORM_WINDOWS: u8 = 1;
pub(crate) const PLATFORM_MAC: u8 = 4;

// Match the authenticated desktop of the requested platform, even if the
// default account slot has changed. Never cross-select Windows for Mac.
fn bound_core(all: &std::collections::BTreeMap<u32, Core>, platform: u8) -> Option<&Core> {
    all.values().find(|core| session::unlock_context_for(core, platform).is_some())
}

static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

pub(crate) struct BoundDesktop {
    platform: u8,
    device_key: String,
    account_device: String,
    generation: u64,
    expected_config: Option<[u8; 32]>,
    peer_started: bool,
    expected_answer: Option<([u8; 32], String)>,
    binding: Option<String>,
}
impl Default for BoundDesktop {
    fn default() -> Self {
        Self { platform: PLATFORM_WINDOWS, device_key: String::new(), account_device: String::new(), generation: 0,
               expected_config: None, peer_started: false, expected_answer: None, binding: None }
    }
}

fn account_device_platform(c: &Core, device_key: &str, platform: u8) -> Option<String> {
    if !c.logged() || c.account.user_id.is_empty() || c.id.client_id.is_empty() { return None; }
    let mut hash = Sha256::new();
    if platform == PLATFORM_MAC {
        hash.update(b"UUHarmony/MacUnlock/1");
        // Explicit platform factor inside the length-prefixed tuple: (account, deviceKey, platform=4).
        hash.update((c.account.user_id.len() as u64).to_be_bytes());
        hash.update(c.account.user_id.as_bytes());
        hash.update((c.id.client_id.len() as u64).to_be_bytes());
        hash.update(c.id.client_id.as_bytes());
        hash.update((u64::from(platform)).to_be_bytes());
        hash.update((device_key.len() as u64).to_be_bytes());
        hash.update(device_key.as_bytes());
    } else {
        // Byte-identical to the pre-existing Windows scope derivation.
        hash.update(b"UUHarmony/WindowsUnlock/1");
        for part in [&c.account.user_id[..], &c.id.client_id, device_key] {
            hash.update((part.len() as u64).to_be_bytes());
            hash.update(part.as_bytes());
        }
    }
    Some(hex::encode(hash.finalize()))
}
fn account_device(c: &Core, device_key: &str) -> Option<String> { account_device_platform(c, device_key, PLATFORM_WINDOWS) }

// Validate this session's DTLS fingerprint against its own signaling answer.
// It is not a persistent device ID: stock UU creates a new certificate on reconnect.
fn peer_certificate(sdp: &str) -> Option<String> {
    let mut pin: Option<String> = None;
    for attribute in sdp.lines().filter_map(|line| line.strip_prefix("a=fingerprint:")) {
        let mut parts = attribute.split_ascii_whitespace();
        if !parts.next()?.eq_ignore_ascii_case("sha-256") { continue; }
        let encoded = parts.next()?;
        if parts.next().is_some() { return None; }
        let bytes: Vec<_> = encoded.split(':').collect();
        if bytes.len() != 32 || !bytes.iter().all(|b| b.len() == 2 && b.bytes().all(|c| c.is_ascii_hexdigit())) {
            return None;
        }
        let normalized = bytes.concat().to_ascii_lowercase();
        if pin.as_ref().is_some_and(|known| known != &normalized) { return None; }
        pin = Some(normalized);
    }
    pin
}

impl BoundDesktop {
    pub fn for_device(c: &Core, key: &str) -> Self { Self::for_platform(c, key, PLATFORM_WINDOWS) }
    pub fn for_mac_device(c: &Core, key: &str) -> Self { Self::for_platform(c, key, PLATFORM_MAC) }
    fn for_platform(c: &Core, key: &str, platform: u8) -> Self {
        let Some(scope) = account_device_platform(c, key, platform) else { return Self::default() };
        Self { platform, device_key: key.to_owned(), account_device: scope,
               generation: NEXT_GENERATION.fetch_add(1, Ordering::Relaxed), ..Self::default() }
    }
    pub fn platform(&self) -> u8 { self.platform }
    #[cfg(test)] pub(crate) fn enrolled(&self) -> bool { self.generation != 0 }
    pub fn observe_signal(&mut self, reply: &Value) {
        if self.generation == 0 { return; }
        if let Some(config) = reply.get("peerConfig").filter(|v| v.is_object()) {
            self.expected_config = Some(Sha256::digest(config.to_string().as_bytes()).into());
        }
        let event = &reply["peerEvent"];
        if self.peer_started && self.binding.is_none() && event["type"] == "answer" {
            self.expected_answer = event["sdp"].as_str().and_then(|sdp|
                Some((Sha256::digest(sdp.as_bytes()).into(), peer_certificate(sdp)?)));
        }
    }
    pub fn peer_start(&mut self, config: &Value) {
        if self.generation == 0 { return; }
        let config_hash: [u8; 32] = Sha256::digest(config.to_string().as_bytes()).into();
        if self.expected_config.take() == Some(config_hash) && !self.peer_started {
            self.peer_started = true;
        } else { *self = Self::default(); }
    }
    pub fn peer_answer(&mut self, sdp: &str) {
        if self.binding.is_some() || self.generation == 0 { return; }
        let Some((expected, cert)) = self.expected_answer.take() else { *self = Self::default(); return };
        let actual: [u8; 32] = Sha256::digest(sdp.as_bytes()).into();
        if self.peer_started && expected == actual && peer::bind_unlock(self.generation, &self.account_device, self.platform) {
            self.binding = Some(format!("{}.{}", self.account_device, cert));
        } else { *self = Self::default(); }
    }
    pub fn current(&self, c: &Core) -> Option<(&str, u64)> {
        if self.generation == 0 || c.suspended { return None; }
        let bound = self.binding.as_deref()?;
        if account_device_platform(c, &self.device_key, self.platform).as_ref() != Some(&self.account_device) { return None; }
        let device_ok = if self.platform == PLATFORM_MAC {
            c.devices.iter().any(|d| d["key"].as_str() == Some(&self.device_key)
                && d["fields"]["platform"] == 4 && d["fields"]["status"] == "CONNECTED")
        } else {
            // Original Windows predicate unchanged.
            c.devices.iter().any(|d| d["key"].as_str() == Some(&self.device_key) && d["fields"]["platform"] == 1)
        };
        if !device_ok || !peer::unlock_ready(self.generation) { return None; }
        Some((bound, self.generation))
    }
    pub fn owns_current(&self,c:&Core,key:&str)->bool {
        self.platform == PLATFORM_WINDOWS && self.device_key==key && self.current(c).is_some()
    }
}

fn binding_common(binding_ptr: *const c_char, generation: u64, platform: u8) -> Option<()> {
    if binding_ptr.is_null() || generation == 0 { return None; }
    let all = cores().lock().unwrap();
    let core = bound_core(&all, platform)?;
    let (current, rev) = session::unlock_context_for(core, platform)?;
    (rev == generation && current.as_bytes() == unsafe { CStr::from_ptr(binding_ptr).to_bytes() }).then_some(())
}

#[no_mangle]
pub unsafe extern "C" fn s5_unlock_binding(out: *mut c_char, capacity: usize, generation: *mut u64) -> i32 {
    write_binding(out, capacity, generation, None)
}
#[no_mangle]
pub unsafe extern "C" fn s5_mac_unlock_binding(out: *mut c_char, capacity: usize, generation: *mut u64, slot: u32, room: u64) -> i32 {
    write_binding(out, capacity, generation, Some((slot, room)))
}
unsafe fn write_binding(out: *mut c_char, capacity: usize, generation: *mut u64, mac: Option<(u32, u64)>) -> i32 {
    if out.is_null() || generation.is_null() || capacity < 130 { return 1; }
    *out = 0;
    *generation = 0;
    let all = cores().lock().unwrap();
    // The UI must name its own live room. Another signed-in slot may own
    // the global peer and must never supply a Mac credential for this call.
    let context = match mac {
        Some((slot,room)) => all.get(&slot).and_then(|c| session::mac_unlock_context(c, Some(room))),
        None => bound_core(&all, PLATFORM_WINDOWS).and_then(|c| session::unlock_context_for(c, PLATFORM_WINDOWS)),
    };
    let Some((binding,current)) = context else { return 1 };
    if binding.len() != 129 { return 1; }
    binding.as_ptr().copy_to_nonoverlapping(out.cast(), binding.len());
    *out.add(binding.len()) = 0;
    *generation = current;
    0
}

unsafe fn matches(c: &Core, binding: *const c_char, generation: u64, platform: u8) -> bool {
    !binding.is_null() && generation != 0 && session::unlock_context_for(c, platform).is_some_and(|(current, rev)|
        rev == generation && current.as_bytes() == CStr::from_ptr(binding).to_bytes())
}
#[no_mangle]
pub unsafe extern "C" fn s5_unlock_validate(binding: *const c_char, generation: u64) -> i32 {
    i32::from(!bound_core(&cores().lock().unwrap(), PLATFORM_WINDOWS).is_some_and(|core| matches(core, binding, generation, PLATFORM_WINDOWS)))
}
#[no_mangle]
pub unsafe extern "C" fn s5_mac_unlock_validate(binding: *const c_char, generation: u64) -> i32 {
    i32::from(binding_common(binding, generation, PLATFORM_MAC).is_none())
}

#[no_mangle]
pub unsafe extern "C" fn s5_unlock_permitted(binding: *const c_char, generation: u64) -> i32 {
    let all = cores().lock().unwrap();
    let Some(core) = bound_core(&all, PLATFORM_WINDOWS) else { return 1 };
    i32::from(!matches(core, binding, generation, PLATFORM_WINDOWS) || !peer::unlock_permitted(generation))
}
#[no_mangle]
pub unsafe extern "C" fn s5_mac_unlock_permitted(binding: *const c_char, generation: u64) -> i32 {
    i32::from(binding_common(binding, generation, PLATFORM_MAC).is_none() || !peer::mac_unlock_permitted(generation))
}

#[no_mangle]
pub unsafe extern "C" fn s5_unlock_observed_unlocked(binding: *const c_char, generation: u64) -> i32 {
    let all = cores().lock().unwrap();
    let Some(core) = bound_core(&all, PLATFORM_WINDOWS) else { return 1 };
    i32::from(!matches(core, binding, generation, PLATFORM_WINDOWS) || !peer::unlock_observed_unlocked(generation))
}
#[no_mangle]
pub unsafe extern "C" fn s5_mac_unlock_observed_unlocked(binding: *const c_char, generation: u64) -> i32 {
    i32::from(binding_common(binding, generation, PLATFORM_MAC).is_none() || !peer::mac_unlock_observed_unlocked(generation))
}

#[no_mangle]
pub unsafe extern "C" fn s5_unlock_send(binding: *const c_char, generation: u64, password: *const u8, len: usize) -> *mut c_char {
    let all = cores().lock().unwrap();
    let Some(core) = bound_core(&all, PLATFORM_WINDOWS) else { return cstring(json!({"sent":false,"error":"unlock_context_changed"}).to_string()) };
    let result = if password.is_null() || len == 0 || len > 4096 || !matches(core, binding, generation, PLATFORM_WINDOWS) {
        json!({"sent":false, "error":"unlock_context_changed"})
    } else {
        // Keep native session dispatch serialized through final delivery. No target or
        // plaintext credential travels through the generic bridge or its JSON logs.
        peer::unlock_send(generation, std::slice::from_raw_parts(password, len))
    };
    cstring(result.to_string())
}

#[no_mangle]
pub unsafe extern "C" fn s5_mac_unlock_send(binding: *const c_char, generation: u64, password: *const u8, len: usize) -> *mut c_char {
    let all = cores().lock().unwrap();
    if password.is_null() || len == 0 || len > 1024 ||
        !bound_core(&all, PLATFORM_MAC).is_some_and(|c| matches(c,binding,generation,PLATFORM_MAC)) {
        return cstring(json!({"sent":false,"error":"unlock_context_changed"}).to_string());
    }
    let result = peer::mac_unlock_send(generation, std::slice::from_raw_parts(password, len));
    drop(all);
    cstring(result.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pin_requires_one_unambiguous_sha256_certificate() {
        let pin = vec!["AA"; 32].join(":");
        let line = format!("a=fingerprint:sha-256 {pin}\r\n");
        assert_eq!(peer_certificate(&line.repeat(2)), Some("aa".repeat(32)));
        assert_eq!(peer_certificate(&(line.clone() + &line.replace("AA", "BB"))), None);
        assert_eq!(peer_certificate(&line.replace("sha-256", "sha-1")), None);
        assert_eq!(peer_certificate(&line.replace("AA:", "A:")), None);
    }
    #[test]
    fn enrollment_scope_isolated_across_users_and_devices() {
        let mut c = Core::default();
        c.account.token = "synthetic".into();
        c.id.client_id = "installation".into();
        assert!(account_device(&c,"device").is_none());
        c.account.user_id = "user".into();
        let a = account_device(&c, "device").unwrap();
        assert_ne!(account_device(&c, "second").unwrap(), a);
        c.account.user_id = "second".into();
        assert_ne!(account_device(&c, "device").unwrap(), a);
    }
    #[test]
    fn mac_scope_is_strictly_separate_from_windows_and_invalidates_on_platform_account_change() {
        let mut c = Core::default();
        c.account.token = "synthetic".into();
        c.account.user_id = "owner-a".into();
        c.id.client_id = "install-1".into();
        c.id.device_id = "self-pc".into();
        let key = "a".repeat(64);
        let win = account_device_platform(&c, &key, PLATFORM_WINDOWS).unwrap();
        let mac = account_device_platform(&c, &key, PLATFORM_MAC).unwrap();
        assert_ne!(win, mac);
        assert_ne!(mac, account_device_platform(&c, &"b".repeat(64), PLATFORM_MAC).unwrap());
        // Same Mac credential scope cannot serve a Windows binding of the same device key.
        let mut mac_binding = BoundDesktop::for_mac_device(&c, &key);
        mac_binding.binding = Some(format!("{}.{}", mac, "c".repeat(64)));
        c.devices = vec![json!({"key":key,"fields":{"platform":1,"status":"CONNECTED"}})];
        assert!(mac_binding.current(&c).is_none(), "platform=1 must not satisfy Mac binding");
        c.devices = vec![json!({"key":key,"fields":{"platform":4,"status":"DISCONNECTED"}})];
        assert!(mac_binding.current(&c).is_none(), "offline must not satisfy Mac binding");
        c.devices = vec![json!({"key":key,"fields":{"platform":4,"status":"CONNECTED"}})];
        assert!(mac_binding.current(&c).is_none(), "unbound live peer must not pass");
        assert!(mac_binding.owns_current(&c, &key) == false);
        // Account switch invalidates scope immediately.
        let saved = account_device_platform(&c, &key, PLATFORM_MAC).unwrap();
        c.account.user_id = "owner-b".into();
        assert_ne!(account_device_platform(&c, &key, PLATFORM_MAC).unwrap(), saved);
        assert_ne!(mac_binding.account_device, account_device_platform(&c, &key, PLATFORM_MAC).unwrap());
        c.suspended = true;
        assert!(account_device_platform(&c, &key, PLATFORM_MAC).is_some());
    }
}
