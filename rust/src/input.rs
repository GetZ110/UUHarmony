// SPDX-License-Identifier: GPL-3.0-only
//! CONTROL input for Windows-compatible and Mac desktops. Upstream @ 6bf05a6361e58dbeec5846f044d234bed04fcf02:
//! src/viewer/input.rs:4-17,70-102 (VK, buttons, scroll, releases, heartbeat),
//! src/viewer/sdl.rs:369 (left=1/right=2/middle=4),
//! src/control_protocol.rs:18,30-70 (relative deltas and text_input.content).
//! UTF-8 JSON is carried by a binary SCTP message on CONTROL_DATA_CHANNEL.
//! Bounds below are local viewer policy, not inferred Windows protocol limits.
use serde_json::{json, Value};
use std::collections::BTreeSet;

pub const MAX_RELATIVE_DELTA: i64 = 65_535;
pub const MAX_SCROLL_DELTA: i64 = 12_000;
pub const MAX_TEXT_BYTES: usize = 16 * 1024;
pub const MAX_HELD_KEYS: usize = 32;
pub const MAC_INPUT_HEARTBEAT_INTERVAL: std::time::Duration = std::time::Duration::from_millis(100);
pub const MAC_INPUT_HEARTBEAT_WIRE: &[u8] = br#"{"heartbeat":true}"#;

/// Official Mac 4.39.1 InputManager expects {"heartbeat":true} every 100ms while
/// CONTROL is open and input is not blocked. Windows and HarmonyOS never send it.
pub fn mac_input_heartbeat_due(
    mac_target: bool,
    control_open: bool,
    disconnected: bool,
    display_blocked: bool,
    ending: bool,
    watch: bool,
) -> bool {
    mac_target && control_open && !disconnected && !display_blocked && !ending && !watch
}

// One attached controller over the existing authorized Windows CONTROL channel.
// Field names and ranges follow the pinned viewer's native_gamepad.rs.
#[derive(Default, serde::Deserialize, serde::Serialize, Clone)]
pub struct PadState {
    buttons: u16,
    left_trigger: u8,
    right_trigger: u8,
    left_thumb_x: i16,
    left_thumb_y: i16,
    right_thumb_x: i16,
    right_thumb_y: i16,
}

pub enum InputEvent {
    Absolute { x: f64, y: f64 },
    Relative { x: i64, y: i64 },
    Scroll { x: i64, y: i64 },
    Button { button: u8, down: bool },
    Key { key: u8, down: bool },
    Text(String),
    PadConnect,
    PadUpdate(PadState),
    PadDisconnect,
    Heartbeat,
}

fn coordinate(v: &Value, name: &str, error: &'static str) -> Result<f64, &'static str> {
    v[name].as_f64().filter(|n| n.is_finite() && (0.0..=1.0).contains(n)).ok_or(error)
}
fn delta(v: &Value, name: &str, limit: i64) -> Result<i64, &'static str> {
    v[name].as_i64().filter(|n| (-limit..=limit).contains(n)).ok_or("invalid_input_delta")
}
impl InputEvent {
    /// Project only known fields. Never forward arbitrary JSON or log text content.
    pub fn parse(v: &Value) -> Result<Self, &'static str> {
        if !v.is_object() { return Err("invalid_input_event"); }
        if v.get("heartbeat").is_some() {
            return if v.get("action").is_none() && v["heartbeat"] == "kbd_heartbeat" {
                Ok(Self::Heartbeat)
            } else { Err("invalid_input_heartbeat") };
        }
        match v["action"].as_str() {
            Some(action @ ("gpd_connect" | "gpd_update" | "gpd_disconnect")) => {
                if v["index"].as_u64() != Some(0) { return Err("invalid_controller_index"); }
                match action {
                    "gpd_connect" => Ok(Self::PadConnect),
                    "gpd_disconnect" => Ok(Self::PadDisconnect),
                    _ => serde_json::from_value(v.clone()).map(Self::PadUpdate)
                        .map_err(|_| "invalid_controller_state"),
                }
            }
            Some("mouse_move_absolute") => Ok(Self::Absolute {
                x: coordinate(v, "abs_x", "invalid_mouse_x")?,
                y: coordinate(v, "abs_y", "invalid_mouse_y")?,
            }),
            Some("mouse_move_relative") => Ok(Self::Relative {
                x: delta(v, "delta_x", MAX_RELATIVE_DELTA)?,
                y: delta(v, "delta_y", MAX_RELATIVE_DELTA)?,
            }),
            Some("mouse_scroll") => Ok(Self::Scroll {
                x: delta(v, "delta_x", MAX_SCROLL_DELTA)?,
                y: delta(v, "delta_y", MAX_SCROLL_DELTA)?,
            }),
            Some(action @ ("mouse_press" | "mouse_release")) => {
                // 1/2/4 are left/right/middle; 8/16 are the mapped X1/X2 side buttons.
                let button = v["button"].as_u64().filter(|n| matches!(*n, 1 | 2 | 4 | 8 | 16))
                    .ok_or("invalid_mouse_button")? as u8;
                Ok(Self::Button { button, down: action == "mouse_press" })
            }
            Some(action @ ("kbd_press" | "kbd_release")) => {
                // Windows VK, not SDL/HID scancode, Unicode scalar or Harmony keyCode.
                let key = v["key"].as_u64().filter(|n| (1..=254).contains(n))
                    .ok_or("invalid_windows_vk")? as u8;
                Ok(Self::Key { key, down: action == "kbd_press" })
            }
            Some("text_input") => {
                let text = v["content"].as_str().filter(|s| !s.is_empty()
                    && s.len() <= MAX_TEXT_BYTES && !s.contains('\0'))
                    .ok_or("invalid_text_content")?;
                Ok(Self::Text(text.into()))
            }
            _ => Err("unsupported_input"),
        }
    }
    pub fn wire(&self) -> Value {
        match self {
            Self::PadConnect => json!({"action":"gpd_connect","index":0}),
            Self::PadDisconnect => json!({"action":"gpd_disconnect","index":0}),
            Self::PadUpdate(state) => {
                let mut out = json!(state);
                out["action"] = json!("gpd_update");
                out["index"] = json!(0);
                out
            }
            Self::Absolute { x, y } => json!({"action":"mouse_move_absolute","abs_x":x,"abs_y":y}),
            Self::Relative { x, y } => json!({"action":"mouse_move_relative","delta_x":x,"delta_y":y}),
            // Already wire units: one wheel notch is 120; positive y is wheel-up.
            Self::Scroll { x, y } => json!({"action":"mouse_scroll","delta_x":x,"delta_y":y}),
            Self::Button { button, down } => json!({"action":if *down {"mouse_press"} else {"mouse_release"},"button":button}),
            Self::Key { key, down } => json!({"action":if *down {"kbd_press"} else {"kbd_release"},"key":key}),
            Self::Text(text) => json!({"action":"text_input","content":text}),
            Self::Heartbeat => json!({"heartbeat":"kbd_heartbeat"}),
        }
    }
    pub fn is_input(&self) -> bool { !matches!(self, Self::Heartbeat) }
    /// Screen ID comes from the peer's confirmed inventory, never caller JSON or a list index.
    pub fn wire_for_screen(&self,screen:Option<u64>)->Value {
        let mut value=self.wire();
        if matches!(self,Self::Absolute{..}) {if let Some(id)=screen.filter(|id|*id<=i32::MAX as u64){value["screen_id"]=json!(id);}}
        value
    }
}

// Physical VK positions from HardwareInputModel / RemoteKeyboardKeys. Derived
// by matching the same HID usage in the upstream viewer's Windows and Darwin
// tables. Zero is a valid emitted CGKeyCode (A), never a valid incoming VK.
fn mac_keycode(vk: u8) -> Option<u8> {
    const LETTERS: [u8; 26] = [
        0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46,
        45, 31, 35, 12, 15, 1, 17, 32, 9, 13, 7, 16, 6,
    ];
    const DIGITS: [u8; 10] = [29, 18, 19, 20, 21, 23, 22, 26, 28, 25];
    const FUNCTION: [u8; 19] = [
        122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111,
        105, 107, 113, 106, 64, 79, 80,
    ];
    const KEYPAD: [u8; 10] = [82, 83, 84, 85, 86, 87, 88, 89, 91, 92];
    Some(match vk {
        b'A'..=b'Z' => LETTERS[(vk - b'A') as usize],
        b'0'..=b'9' => DIGITS[(vk - b'0') as usize],
        0x70..=0x82 => FUNCTION[(vk - 0x70) as usize],
        0x60..=0x69 => KEYPAD[(vk - 0x60) as usize],
        // The UI reserves 0xe8 (unassigned VK) exclusively as a local marker
        // for extended Return on Mac. Never sent over CONTROL.
        0xe8 => 76, 0x6c => 95, 0x92 => 81,
        0x6a => 67, 0x6b => 69, 0x6d => 78, 0x6e => 65, 0x6f => 75, 0x90 => 71,
        8 => 51, 9 => 48, 13 => 36, 20 => 57, 27 => 53, 32 => 49,
        33 => 116, 34 => 121, 35 => 119, 36 => 115, // Page Up/Down, End, Home
        37 => 123, 38 => 126, 39 => 124, 40 => 125,
        45 => 114, 46 => 117, // Insert (Help), Forward Delete
        0xba => 41, 0xbb => 24, 0xbc => 43, 0xbd => 27, 0xbe => 47, 0xbf => 44,
        0xc0 => 50, 0xdb => 33, 0xdc => 42, 0xdd => 30, 0xde => 39, 0xe2 => 10,
        0x5b => 55, 0x5c => 54, // Command
        16 | 0xa0 => 56, 0xa1 => 60, // Shift
        17 | 0xa2 => 59, 0xa3 => 62, // Control
        18 | 0xa4 => 58, 0xa5 => 61, // Option
        44 => 105, 145 => 107, 19 => 113, 93 => 110,
        _ => return None,
    })
}

#[cfg(any(test,target_env="ohos"))]
pub struct HoldHeartbeat(tokio::sync::watch::Sender<bool>);
#[cfg(any(test,target_env="ohos"))]
impl Default for HoldHeartbeat {
    fn default()->Self { Self(tokio::sync::watch::channel(false).0) }
}
#[cfg(any(test,target_env="ohos"))]
impl HoldHeartbeat {
    pub fn subscribe(&self)->tokio::sync::watch::Receiver<bool>{self.0.subscribe()}
    pub fn stop(&self){self.0.send_replace(false);}
    // Failed Up remains in InputState for cleanup, but must not renew the
    // remote watchdog. Only successful regular input can enable it again.
    pub fn sent(&self,held:&InputState,allowed:bool){
        self.0.send_replace(allowed&&(held.key_count()>0||held.button_count()>0));
    }
}
#[derive(Default)]
pub struct InputState { keys: BTreeSet<u8>, buttons: BTreeSet<u8>, pad_attached: bool }
impl InputState {
    pub fn starts_hold(&self, event:&InputEvent, mac:bool)->bool {
        mac && self.keys.is_empty() && self.buttons.is_empty()
            && matches!(event,InputEvent::Key{down:true,..}|InputEvent::Button{down:true,..})
    }
    // Map only on ingress. The held registry, normal Up, and release_all all
    // use wire codes. Never translate a release from the registry a second time.
    pub fn for_target(&self, event: InputEvent, mac: bool) -> Option<InputEvent> {
        if !mac {
            // An old saved shortcut may contain the private Mac keypad Enter marker.
            return (!matches!(event,InputEvent::Key{key:0xe8,..})).then_some(event);
        }
        match event {
            InputEvent::Key { key, down } => {
                let code = mac_keycode(key)?;
                // Windows-only shortcuts can also arrive from a hardware keyboard
                // or a saved macro. An ignored Down must not leak its later Up.
                if down && ((key == b'D' && (self.keys.contains(&55) || self.keys.contains(&54)))
                    || (key == 9 && (self.keys.contains(&58) || self.keys.contains(&61)))) {
                    return None;
                }
                if !down && !self.keys.contains(&code) { return None; }
                Some(InputEvent::Key { key: code, down })
            }
            // Mac heartbeat is issued only by the peer-scoped hold timer.
            InputEvent::Heartbeat => None,
            // Upstream viewer #232 uses MK_MBUTTON. Side buttons and native
            // gamepads have no confirmed Mac mapping.
            InputEvent::Button { button: 4, down } => Some(InputEvent::Button { button: 16, down }),
            InputEvent::Button { button: 8 | 16, .. } |
            InputEvent::PadConnect | InputEvent::PadUpdate(_) | InputEvent::PadDisconnect => None,
            _ => Some(event),
        }
    }
    /// Register a press BEFORE awaiting transport: a cancelled/failed send may have
    /// enqueued bytes. Keep it until a release succeeds. Repeated downs are suppressed,
    /// as in upstream Input::key/button; unmatched ups are allowed for recovery.
    pub fn before_send(&mut self, event: &InputEvent) -> Result<bool, &'static str> {
        match event {
            InputEvent::PadConnect => {
                if self.pad_attached { return Ok(false); }
                self.pad_attached = true;
            }
            InputEvent::PadUpdate(_) if !self.pad_attached => return Err("controller_not_attached"),
            InputEvent::Key { key, down: true } => {
                if self.keys.contains(key) { return Ok(false); }
                if self.keys.len() >= MAX_HELD_KEYS { return Err("held_key_limit"); }
                self.keys.insert(*key);
            }
            InputEvent::Button { button, down: true } => {
                if !self.buttons.insert(*button) { return Ok(false); }
            }
            _ => (),
        }
        Ok(true)
    }
    /// Call only after RTCDataChannel::send succeeds. This proves submission, not
    /// delivery/Windows execution; a release timeout must leave its key tracked.
    pub fn sent(&mut self, event: &InputEvent) {
        match event {
            InputEvent::PadDisconnect => self.pad_attached = false,
            InputEvent::Key { key, down: false } => { self.keys.remove(key); }
            InputEvent::Button { button, down: false } => { self.buttons.remove(button); }
            _ => (),
        }
    }
    pub fn releases(&self) -> Vec<InputEvent> {
        self.keys.iter().map(|key| InputEvent::Key { key: *key, down: false })
            .chain(self.buttons.iter().map(|button| InputEvent::Button { button: *button, down: false }))
            .chain(self.pad_attached.then(|| InputEvent::PadUpdate(PadState::default())))
            .chain(self.pad_attached.then_some(InputEvent::PadDisconnect))
            .collect()
    }
    pub fn key_count(&self) -> usize { self.keys.len() }
    pub fn button_count(&self) -> usize { self.buttons.len() }
    pub fn held_count(&self) -> usize { self.keys.len() + self.buttons.len() + usize::from(self.pad_attached) }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mac_physical_keys_and_windows_passthrough() {
        let cases: &[(u8, &[u8])] = &[
            (65, &[0,11,8,2,14,3,5,4,34,38,40,37,46,45,31,35,12,15,1,17,32,9,13,7,16,6]),
            (48, &[29,18,19,20,21,23,22,26,28,25]),
            (112, &[122,120,99,118,96,97,98,100,101,109,103,111,105,107,113,106,64,79,80]),
            (96, &[82,83,84,85,86,87,88,89,91,92,67,69,95]), (146,&[81]), (232,&[76]), (109, &[78,65,75]),
            (8, &[51,48]), (13, &[36]), (16, &[56,59,58,113,57]), (27, &[53]),
            (32, &[49,116,121,119,115,123,126,124,125]), (44, &[105,114,117]),
            (91, &[55,54,110]), (144, &[71,107]), (160, &[56,60,59,62,58,61]),
            (186, &[41,24,43,27,47,44,50]), (219, &[33,42,30,39]), (226, &[10]),
        ];
        let mut state = InputState::default();
        for &(start, codes) in cases {
            for (index, &code) in codes.iter().enumerate() {
                let vk = start + index as u8;
                for down in [true, false] {
                    let event = state.for_target(InputEvent::Key {key:vk, down}, true).unwrap();
                    assert_eq!(event.wire()["key"], code, "VK {vk}");
                    assert!(state.before_send(&event).unwrap());
                    state.sent(&event);
                }
                assert_eq!(state.key_count(), 0);
            }
        }
        for vk in 1..=254 {
            let event = InputEvent::Key {key:vk, down:true};
            let original = event.wire();
            if vk == 0xe8 {
                for down in [true,false] {
                    assert!(state.for_target(InputEvent::Key{key:vk,down},false).is_none());
                }
            } else {assert_eq!(state.for_target(event, false).unwrap().wire(), original);}
        }
        assert!(state.for_target(InputEvent::Key {key:254,down:true},true).is_none());
    }

    #[test]
    fn mac_logical_modifiers_keep_sides_and_release_wire_codes_once() {
        for (vk, code) in [(91,55),(92,54),(162,59),(163,62),(164,58),(165,61)] {
            let mut state = InputState::default();
            let down = || InputEvent::Key { key: vk, down: true };
            assert_eq!(state.for_target(down(),false).unwrap().wire()["key"], vk);
            let press = state.for_target(down(),true).unwrap();
            assert_eq!(press.wire()["key"], code);
            assert!(state.before_send(&press).unwrap());
            state.sent(&press);
            if matches!(vk,91|92) {
                assert!(state.for_target(InputEvent::Key { key:b'D', down:true },true).is_none());
            }
            if matches!(vk,164|165) {
                assert!(state.for_target(InputEvent::Key { key:9, down:true },true).is_none());
            }
            let releases=state.releases();
            assert_eq!(releases.len(),1);
            assert_eq!(releases[0].wire(),json!({"action":"kbd_release","key":code}));
            state.sent(&releases[0]);
            assert!(state.for_target(InputEvent::Key { key:vk, down:false },true).is_none());
            assert_eq!(state.held_count(),0);
        }
    }

    #[test]
    fn mac_release_retries_wire_codes_and_blocks_windows_combos() {
        let mut state = InputState::default();
        let key = |vk,down| InputEvent::Key {key:vk, down};
        for vk in [91,164,162,65,49,8,32] {
            let event = state.for_target(key(vk,true),true).unwrap();
            assert!(state.before_send(&event).unwrap());
            assert!(!state.before_send(&event).unwrap());
        }
        for vk in [68,9] {
            for down in [true,false] { assert!(state.for_target(key(vk,down),true).is_none()); }
        }
        let up = state.for_target(key(49,false),true).unwrap();
        assert_eq!(up.wire()["key"],18);
        state.sent(&up);
        let releases = state.releases();
        let codes:Vec<_> = releases.iter().map(|e|e.wire()["key"].as_u64().unwrap()).collect();
        assert_eq!(codes, [0,49,51,55,58,59]);
        for event in releases {
            assert_eq!(event.wire()["action"],"kbd_release");
            if event.wire()["key"]!=55 { state.sent(&event); }
        }
        assert_eq!(state.releases()[0].wire(),json!({"action":"kbd_release","key":55}));
        state.sent(&key(55,false));
        assert!(state.releases().is_empty());
        assert!(state.for_target(key(91,false),true).is_none());
    }

    #[test]
    fn idle_to_pressed_primes_watchdog_before_even_a_short_press() {
        let mut state=InputState::default();
        for down in [InputEvent::Button{button:1,down:true},InputEvent::Key{key:55,down:true}] {
            assert!(!state.starts_hold(&down,false));
            assert!(state.starts_hold(&down,true));
            assert!(state.before_send(&down).unwrap());
            assert!(!state.starts_hold(&down,true));
            assert!(!state.starts_hold(&InputEvent::Button{button:4,down:true},true));
            for up in state.releases() {
                assert!(!state.starts_hold(&up,true));
                state.sent(&up);
            }
            assert!(state.starts_hold(&down,true));
        }
        assert!(!state.starts_hold(&InputEvent::Heartbeat,true));
    }

    #[test]
    fn heartbeat_requires_held_keys_or_buttons_and_stops_even_on_failed_release() {
        let mut state=InputState::default();
        let hold=HoldHeartbeat::default();
        let mut ticks=hold.subscribe();
        assert!(!*ticks.borrow_and_update());
        for press in [InputEvent::Key{key:0,down:true},InputEvent::Button{button:16,down:true}] {
            assert!(state.before_send(&press).unwrap());
            state.sent(&press);
            hold.sent(&state,true);
            assert!(*ticks.borrow_and_update());
            hold.stop(); // blur / background, even if release times out
            assert!(ticks.has_changed().unwrap());
            assert!(!*ticks.borrow_and_update());
            assert_eq!(state.held_count(),1);
            hold.sent(&state,false); // watch
            assert!(!*ticks.borrow_and_update());
            state.sent(&state.releases()[0]);
            hold.sent(&state,true);
            assert!(!*ticks.borrow_and_update());
        }
        assert!(state.for_target(InputEvent::Heartbeat,true).is_none());
    }

    #[test]
    fn mac_middle_and_wheel_use_viewer_conventions() {
        let mut state=InputState::default();
        for (button,code) in [(1,1),(2,2),(4,16)] {
            let button_down=InputEvent::Button{button,down:true};
            let press=state.for_target(button_down,true).unwrap();
            assert_eq!(press.wire()["button"],code);
            assert!(state.before_send(&press).unwrap());
            assert_eq!(state.releases()[0].wire()["button"],code);
            state.sent(&state.for_target(InputEvent::Button{button,down:false},true).unwrap());
        }
        for event in [InputEvent::Absolute{x:0.2,y:0.8},InputEvent::Scroll{x:-120,y:120}] {
            let wire=event.wire();
            assert_eq!(state.for_target(event,true).unwrap().wire(),wire);
        }
    }

    #[test]
    fn gamepad_validation_order_and_release() {
        let mut state = InputState::default();
        let mut packet = InputEvent::PadUpdate(PadState::default()).wire();
        let neutral = packet.clone();
        assert!(state.before_send(&InputEvent::parse(&packet).unwrap()).is_err());
        sent(&mut state, InputEvent::PadConnect.wire());
        packet["buttons"] = json!(4096);
        packet["left_thumb_x"] = json!(-32768);
        sent(&mut state, packet.clone());
        assert_eq!(InputEvent::parse(&packet).unwrap().wire(), packet);
        packet["right_trigger"] = json!(256);
        assert!(InputEvent::parse(&packet).is_err());
        assert!(InputEvent::parse(&json!({"action":"gpd_connect","index":1})).is_err());
        let releases: Vec<_> = state.releases().iter().map(InputEvent::wire).collect();
        assert_eq!(releases, vec![neutral, InputEvent::PadDisconnect.wire()]);
        sent(&mut state, InputEvent::PadDisconnect.wire());
        assert!(state.releases().is_empty());
    }
    #[test]fn display_absolute_targets_confirmed_screen_only(){let e=InputEvent::parse(&json!({"action":"mouse_move_absolute","abs_x":0.25,"abs_y":0.75,"screen_id":999})).unwrap();assert_eq!(e.wire_for_screen(Some(7))["screen_id"],7);assert_eq!(e.wire_for_screen(Some(0))["screen_id"],0);assert!(e.wire_for_screen(None).get("screen_id").is_none());let key=InputEvent::Key{key:65,down:true};assert_eq!(key.wire_for_screen(Some(7)),key.wire());let relative=InputEvent::Relative{x:10,y:-8};assert_eq!(relative.wire_for_screen(Some(7)),relative.wire());}
    fn sent(state: &mut InputState, value: Value) {
        let event = InputEvent::parse(&value).unwrap();
        assert!(state.before_send(&event).unwrap());
        state.sent(&event);
    }
    #[test]
    fn exact_control_fields_and_numeric_conventions() {
        for value in [
            json!({"action":"mouse_move_absolute","abs_x":0.0,"abs_y":1.0}),
            json!({"action":"mouse_move_relative","delta_x":-4,"delta_y":5}),
            json!({"action":"mouse_scroll","delta_x":0,"delta_y":120}),
            json!({"action":"mouse_scroll","delta_x":30,"delta_y":-12}),
            json!({"action":"mouse_press","button":2}),
            json!({"action":"mouse_release","button":4}),
            json!({"action":"kbd_press","key":65}),
            json!({"action":"kbd_release","key":162}),
            json!({"action":"text_input","content":"Hello 你好\n\"\\🙂"}),
            json!({"heartbeat":"kbd_heartbeat"}),
        ] {
            assert_eq!(InputEvent::parse(&value).unwrap().wire(), value);
        }
        let event = InputEvent::parse(&json!({"action":"kbd_press","key":13,"arbitrary":"discard"})).unwrap();
        assert_eq!(event.wire(), json!({"action":"kbd_press","key":13}));
        assert!(!InputEvent::parse(&json!({"heartbeat":"kbd_heartbeat"})).unwrap().is_input());
        assert!(event.is_input());
    }
    #[test]
    fn rejects_invalid_or_ambiguous_payloads_without_coercing() {
        for value in [
            Value::Null, json!([]), json!({}),
            json!({"action":"kbd_press"}), json!({"action":"kbd_press","key":"65"}),
            json!({"action":"kbd_press","key":65.0}), json!({"action":"kbd_press","key":0}),
            json!({"action":"kbd_release","key":255}), json!({"action":"kbd_press","key":-1}),
            json!({"action":"mouse_press","button":3}), json!({"action":"mouse_press","button":1.0}),
            json!({"action":"mouse_scroll","delta_x":0}),
            json!({"action":"mouse_move_relative","delta_x":0.5,"delta_y":0}),
            json!({"action":"mouse_move_relative","delta_x":i64::MAX,"delta_y":0}),
            json!({"action":"mouse_move_absolute","abs_x":-0.01,"abs_y":0.5}),
            json!({"action":"mouse_move_absolute","abs_x":0.5,"abs_y":1.01}),
            json!({"action":"mouse_move_absolute","abs_x":null,"abs_y":0.5}),
            json!({"action":"text_input","text":"wrong field"}),
            json!({"action":"text_input","content":""}), json!({"action":"text_input","content":"a\0b"}),
            json!({"heartbeat":"wrong"}),
            json!({"heartbeat":"kbd_heartbeat","action":"kbd_press","key":65}),
            json!({"heartbeat":"kbd_heartbeat","action":"unknown"}),
            json!({"action":"mouse_click","button":1}), json!({"action":"release_all"}),
        ] { assert!(InputEvent::parse(&value).is_err(), "accepted {value}"); }
    }
    #[test]
    fn applies_finite_delta_vk_and_utf8_byte_limits() {
        for (action, limit) in [("mouse_move_relative", MAX_RELATIVE_DELTA), ("mouse_scroll", MAX_SCROLL_DELTA)] {
            for value in [-limit, limit] {
                assert!(InputEvent::parse(&json!({"action":action,"delta_x":value,"delta_y":-value})).is_ok());
            }
            for value in [-limit-1, limit+1] {
                assert!(InputEvent::parse(&json!({"action":action,"delta_x":value,"delta_y":0})).is_err());
            }
        }
        for key in [1, 13, 65, 160, 162, 164, 254] {
            assert!(InputEvent::parse(&json!({"action":"kbd_press","key":key})).is_ok());
        }
        assert!(InputEvent::parse(&json!({"action":"text_input","content":"x".repeat(MAX_TEXT_BYTES)})).is_ok());
        assert!(InputEvent::parse(&json!({"action":"text_input","content":"x".repeat(MAX_TEXT_BYTES+1)})).is_err());
        assert!(InputEvent::parse(&json!({"action":"text_input","content":"你".repeat(MAX_TEXT_BYTES/3)})).is_ok());
        assert!(InputEvent::parse(&json!({"action":"text_input","content":"你".repeat(MAX_TEXT_BYTES/3+1)})).is_err());
    }
    #[test]
    fn side_buttons_and_wheel_extremes_round_trip_and_release() {
        for button in [8, 16] {
            let press = json!({"action":"mouse_press","button":button});
            let release = json!({"action":"mouse_release","button":button});
            assert_eq!(InputEvent::parse(&press).unwrap().wire(), press);
            assert_eq!(InputEvent::parse(&release).unwrap().wire(), release);
        }
        for delta in [165, -165, MAX_SCROLL_DELTA, -MAX_SCROLL_DELTA] {
            let scroll = json!({"action":"mouse_scroll","delta_x":delta,"delta_y":-delta});
            assert_eq!(InputEvent::parse(&scroll).unwrap().wire(), scroll);
        }
        let mut state = InputState::default();
        for button in [8, 16] { sent(&mut state, json!({"action":"mouse_press","button":button})); }
        let releases: Vec<_> = state.releases().iter().map(InputEvent::wire).collect();
        assert_eq!(releases, vec![
            json!({"action":"mouse_release","button":8}),
            json!({"action":"mouse_release","button":16}),
        ]);
        for release in state.releases() { state.sent(&release); }
        assert_eq!(state.button_count(), 0);
        // A non-mask number stays invalid even though 8 and 16 are now accepted.
        assert!(InputEvent::parse(&json!({"action":"mouse_press","button":3})).is_err());
    }
    #[test]
    fn release_snapshot_covers_every_key_and_button_once() {
        let mut state = InputState::default();
        for key in [65, 162, 160] { sent(&mut state, json!({"action":"kbd_press","key":key})); }
        for button in [4, 2, 1] { sent(&mut state, json!({"action":"mouse_press","button":button})); }
        let duplicate = InputEvent::parse(&json!({"action":"kbd_press","key":65})).unwrap();
        assert!(!state.before_send(&duplicate).unwrap());
        let duplicate = InputEvent::parse(&json!({"action":"mouse_press","button":2})).unwrap();
        assert!(!state.before_send(&duplicate).unwrap());
        sent(&mut state, json!({"action":"kbd_release","key":160}));
        sent(&mut state, json!({"action":"mouse_release","button":1}));
        let releases = state.releases();
        assert_eq!(releases.iter().map(InputEvent::wire).collect::<Vec<_>>(), vec![
            json!({"action":"kbd_release","key":65}), json!({"action":"kbd_release","key":162}),
            json!({"action":"mouse_release","button":2}), json!({"action":"mouse_release","button":4}),
        ]);
        // Snapshot must not erase tracked state ahead of successful submission.
        assert_eq!((state.key_count(), state.button_count()), (2, 2));
        for release in releases { state.sent(&release); }
        assert_eq!(state.held_count(), 0);
        assert!(state.releases().is_empty());
        sent(&mut state, json!({"action":"kbd_release","key":65}));
        sent(&mut state, json!({"action":"mouse_release","button":2}));
        assert!(state.releases().is_empty());
    }
    #[test]
    fn failed_or_cancelled_send_cannot_forget_a_possible_press() {
        let mut state = InputState::default();
        let press = InputEvent::parse(&json!({"action":"kbd_press","key":65})).unwrap();
        assert!(state.before_send(&press).unwrap()); // transport fails/cancels here
        let release = state.releases().pop().unwrap();
        assert!(state.before_send(&release).unwrap()); // release send also fails
        assert_eq!(state.held_count(), 1);
        assert_eq!(state.releases()[0].wire(), json!({"action":"kbd_release","key":65}));
        state.sent(&release);
        assert_eq!(state.held_count(), 0);
    }
    #[test]
    fn partial_release_keeps_failed_item_and_clears_other_keys_and_buttons() {
        let mut state = InputState::default();
        sent(&mut state, json!({"action":"kbd_press","key":65}));
        sent(&mut state, json!({"action":"kbd_press","key":162}));
        sent(&mut state, json!({"action":"mouse_press","button":2}));
        for (index, release) in state.releases().into_iter().enumerate() {
            assert!(state.before_send(&release).unwrap());
            if index != 0 { state.sent(&release); } // First send fails; others proceed.
        }
        assert_eq!((state.key_count(), state.button_count()), (1, 0));
        assert_eq!(state.releases()[0].wire(), json!({"action":"kbd_release","key":65}));
    }
    #[test]
    fn bounds_simultaneous_keys_and_never_blocks_existing_key_release() {
        let mut state = InputState::default();
        for key in 1..=MAX_HELD_KEYS {
            sent(&mut state, json!({"action":"kbd_press","key":key}));
        }
        let extra = InputEvent::parse(&json!({"action":"kbd_press","key":200})).unwrap();
        assert_eq!(state.before_send(&extra), Err("held_key_limit"));
        assert_eq!(state.key_count(), MAX_HELD_KEYS);
        for button in [1, 2, 4] { sent(&mut state, json!({"action":"mouse_press","button":button})); }
        assert_eq!(state.releases().len(), MAX_HELD_KEYS + 3);
        sent(&mut state, json!({"action":"kbd_release","key":1}));
        assert!(state.before_send(&extra).unwrap());
    }
    #[test]
    fn mac_input_heartbeat_gates_strictly_and_preserves_windows_kbd_heartbeat() {
        assert_eq!(MAC_INPUT_HEARTBEAT_INTERVAL, std::time::Duration::from_millis(100));
        assert_eq!(MAC_INPUT_HEARTBEAT_WIRE, br#"{"heartbeat":true}"#);
        assert!(mac_input_heartbeat_due(true, true, false, false, false, false));
        // Stop on CONTROL close, disconnect, displayBlocked, or teardown.
        assert!(!mac_input_heartbeat_due(true, false, false, false, false, false));
        assert!(!mac_input_heartbeat_due(true, true, true, false, false, false));
        assert!(!mac_input_heartbeat_due(true, true, false, true, false, false));
        assert!(!mac_input_heartbeat_due(true, true, false, false, true, false));
        // Windows / HarmonyOS targets must never send {"heartbeat":true}.
        assert!(!mac_input_heartbeat_due(false, true, false, false, false, false));
        // Existing kbd_heartbeat contract remains completely unchanged.
        assert_eq!(InputEvent::Heartbeat.wire(), json!({"heartbeat":"kbd_heartbeat"}));
        assert!(InputEvent::parse(&json!({"heartbeat":true})).is_err());
    }
    #[test]
    fn mac_input_heartbeat_pauses_on_watch_and_resumes_on_control() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let watch = AtomicBool::new(true);
        let due = || mac_input_heartbeat_due(true, true, false, false, false, watch.load(Ordering::Acquire));
        assert!(!due());
        for enabled in [false, true, false] {
            watch.store(enabled, Ordering::Release);
            assert_eq!(due(), !enabled);
            assert!(!mac_input_heartbeat_due(false, true, false, false, false, enabled));
        }
    }
    #[tokio::test]
    async fn mac_input_heartbeat_ticks_and_stops_on_block_close_or_cancel() {
        let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
        let control_open = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let blocked = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let sent = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (co, bl, sc) = (control_open.clone(), blocked.clone(), sent.clone());
        let task = tokio::spawn(async move {
            let mut tick = tokio::time::interval(MAC_INPUT_HEARTBEAT_INTERVAL);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! { _ = stop_rx.changed() => break, _ = tick.tick() => () }
                if !mac_input_heartbeat_due(
                    true,
                    co.load(std::sync::atomic::Ordering::Relaxed),
                    false,
                    bl.load(std::sync::atomic::Ordering::Relaxed),
                    false,
                    false,
                ) {
                    continue;
                }
                sc.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(260)).await;
        let count_open = sent.load(std::sync::atomic::Ordering::Relaxed);
        assert!(count_open >= 2, "expected >=2 heartbeats in 260ms, got {count_open}");
        blocked.store(true, std::sync::atomic::Ordering::Relaxed);
        let count_before_block = sent.load(std::sync::atomic::Ordering::Relaxed);
        tokio::time::sleep(std::time::Duration::from_millis(240)).await;
        assert_eq!(sent.load(std::sync::atomic::Ordering::Relaxed), count_before_block);
        blocked.store(false, std::sync::atomic::Ordering::Relaxed);
        control_open.store(false, std::sync::atomic::Ordering::Relaxed);
        tokio::time::sleep(std::time::Duration::from_millis(240)).await;
        assert_eq!(sent.load(std::sync::atomic::Ordering::Relaxed), count_before_block);
        let _ = stop_tx.send(true);
        task.await.unwrap();
    }
}
