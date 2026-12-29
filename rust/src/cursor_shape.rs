// SPDX-License-Identifier: GPL-3.0-only
//! Parses Message 15.2 (SystemStateChange.CursorShape) received on the control data channel
//! and exposes a deduplicated, lock-isolated snapshot for low-latency controller rendering.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex, OnceLock,
};

use crate::protocol::{decode_wire, WireValue};

const PNG_SIG: &[u8] = b"\x89PNG\r\n\x1a\n";
const MAX_PNG_BYTES: usize = 256 * 1024;
const MAX_CURSOR_DIM: u32 = 256;

#[derive(Debug, Clone, PartialEq)]
pub struct CursorShapeSnapshot {
    pub revision: u64,
    pub hash: String,
    pub cursor_type: u32,
    pub width: u32,
    pub height: u32,
    pub hot_x: u32,
    pub hot_y: u32,
    pub png_base64: Option<String>,
    pub screen_id: Option<u64>,
    pub video_scale: Option<[f64; 2]>,
}

impl CursorShapeSnapshot {
    pub fn to_json(&self) -> Value {
        let mut out = json!({
            "revision": self.revision,
            "hash": self.hash,
            "cursorType": self.cursor_type,
            "width": self.width,
            "height": self.height,
            "hotX": self.hot_x,
            "hotY": self.hot_y,
        });
        if let Some([x, y]) = self.video_scale {
            out["scaleX"] = json!(x);
            out["scaleY"] = json!(y);
        }
        if let Some(ref b64) = self.png_base64 {
            out["pngBase64"] = json!(b64);
        }
        if let Some(sid) = self.screen_id {
            out["screenId"] = json!(sid);
        }
        out
    }
}

#[derive(Default)]
pub struct CursorShapeState {
    revision: u64,
    last_digest: Option<[u8; 32]>,
    current: Option<CursorShapeSnapshot>,
}

fn png_dimensions(data: &[u8]) -> Option<(u32, u32)> {
    if data.len() > MAX_PNG_BYTES || data.len() < 24 || !data.starts_with(PNG_SIG) {
        return None;
    }
    if &data[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes([data[16], data[17], data[18], data[19]]);
    let h = u32::from_be_bytes([data[20], data[21], data[22], data[23]]);
    if w == 0 || h == 0 || w > MAX_CURSOR_DIM || h > MAX_CURSOR_DIM {
        return None;
    }
    Some((w, h))
}

fn clamp_hot(value: u32, dim: u32) -> u32 {
    if dim == 0 {
        0
    } else {
        value.min(dim - 1)
    }
}

fn compute_digest(
    cursor_type: u32,
    width: u32,
    height: u32,
    hot_x: u32,
    hot_y: u32,
    screen_id: Option<u64>,
    png: Option<&[u8]>,
    video_scale: Option<[f64; 2]>,
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(cursor_type.to_le_bytes());
    hasher.update(width.to_le_bytes());
    hasher.update(height.to_le_bytes());
    hasher.update(hot_x.to_le_bytes());
    hasher.update(hot_y.to_le_bytes());
    match screen_id {
        Some(sid) => {
            hasher.update([1u8]);
            hasher.update(sid.to_le_bytes());
        }
        None => hasher.update([0u8]),
    }
    if let Some(bytes) = png {
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
    } else {
        hasher.update(0u64.to_le_bytes());
    }
    if let Some([x, y]) = video_scale {
        hasher.update(x.to_le_bytes());
        hasher.update(y.to_le_bytes());
    }
    hasher.finalize().into()
}

pub struct ParsedCursor<'a> {
    pub cursor_type: u32,
    pub width: u32,
    pub height: u32,
    pub hot_x: u32,
    pub hot_y: u32,
    pub png: Option<&'a [u8]>,
    pub screen_id: Option<u64>,
    pub video_scale: Option<[f64; 2]>,
}

/// Parses Message.which=15 (SystemStateChange) -> sub-field 2 (CursorShape).
/// Observed Windows 4.52.0.7792 fields:
///   1: hot_x (varint, omitted when 0)
///   2: hot_y (varint, omitted when 0)
///   3: width (varint)
///   4: height (varint)
///   5: png bytes (starts with \x89PNG\r\n\x1a\n)
///   6: cursor_type (varint, Win32 IDC_* ID; note Windows may send 32512 for resize PNGs)
///   7, 8: Mac video pixels per screen point (fixed64), ignored for Windows
///   9: optional screen_id (varint, macOS/multi-monitor)
fn parse_message(data: &[u8], mac: bool) -> Option<ParsedCursor<'_>> {
    let outer = decode_wire(data).ok()?;
    let change = outer.iter().find_map(|f| match (f.number, &f.value) {
        (15, WireValue::Bytes(b)) => Some(*b),
        _ => None,
    })?;
    let sub = decode_wire(change).ok()?;
    let shape = sub.iter().find_map(|f| match (f.number, &f.value) {
        (2, WireValue::Bytes(b)) => Some(*b),
        _ => None,
    })?;
    let fields = decode_wire(shape).ok()?;

    let mut hot_x: u32 = 0;
    let mut hot_y: u32 = 0;
    let mut width: u32 = 0;
    let mut height: u32 = 0;
    let mut png: Option<&[u8]> = None;
    let mut cursor_type: u32 = 0;
    let mut screen_id: Option<u64> = None;
    let mut scale = [0.0; 2];

    for f in fields {
        match (f.number, f.value) {
            (1, WireValue::Varint(v)) => hot_x = u32::try_from(v).unwrap_or(0),
            (2, WireValue::Varint(v)) => hot_y = u32::try_from(v).unwrap_or(0),
            (3, WireValue::Varint(v)) => width = u32::try_from(v).unwrap_or(0),
            (4, WireValue::Varint(v)) => height = u32::try_from(v).unwrap_or(0),
            (5, WireValue::Bytes(b)) => png = Some(b),
            (6, WireValue::Varint(v)) => cursor_type = u32::try_from(v).unwrap_or(0),
            (axis @ 7..=8, WireValue::Fixed64(v)) if mac => {
                scale[(axis - 7) as usize] = f64::from_le_bytes(v);
            }
            (9, WireValue::Varint(v)) => screen_id = Some(v),
            _ => {}
        }
    }

    let valid_png = png.and_then(|bytes| png_dimensions(bytes).map(|dims| (bytes, dims)));
    // On Retina the PNG backing pixels can exceed the logical cursor size.
    // Keep the native pointer and hotspot in points. Only the video overlay
    // needs the video-per-point ratio. Require a complete, bounded pair.
    let video_scale = (valid_png.is_some()
        && (1..=MAX_CURSOR_DIM).contains(&width) && (1..=MAX_CURSOR_DIM).contains(&height)
        && scale.iter().all(|v| v.is_finite() && (1.0/16.0..=16.0).contains(v))).then_some(scale);
    let (final_w, final_h, final_png, final_hot_x, final_hot_y) = match valid_png {
        Some((bytes, _)) if video_scale.is_some() => (width, height, Some(bytes), hot_x, hot_y),
        Some((bytes, (pw, ph))) => {
            // When Mac falls back from logical points to backing PNG pixels
            // (missing or invalid fields 7/8), scale point hotspots to match.
            let (hx, hy) = if mac
                && (1..=MAX_CURSOR_DIM).contains(&width)
                && (1..=MAX_CURSOR_DIM).contains(&height)
                && (pw > width || ph > height)
                && hot_x < width
                && hot_y < height
            {
                let sx = f64::from(pw) / f64::from(width);
                let sy = f64::from(ph) / f64::from(height);
                (
                    (f64::from(hot_x) * sx).round() as u32,
                    (f64::from(hot_y) * sy).round() as u32,
                )
            } else {
                (hot_x, hot_y)
            };
            (pw, ph, Some(bytes), hx, hy)
        }
        None => {
            let safe_w = if width > 0 && width <= MAX_CURSOR_DIM {
                width
            } else {
                0
            };
            let safe_h = if height > 0 && height <= MAX_CURSOR_DIM {
                height
            } else {
                0
            };
            (safe_w, safe_h, None, hot_x, hot_y)
        }
    };

    if final_png.is_none() && cursor_type == 0 {
        return None;
    }

    Some(ParsedCursor {
        cursor_type,
        width: final_w,
        height: final_h,
        hot_x: clamp_hot(final_hot_x, final_w),
        hot_y: clamp_hot(final_hot_y, final_h),
        png: final_png,
        video_scale,
        screen_id,
    })
}

impl CursorShapeState {
    /// Returns Some(new_revision) if the cursor shape changed and was stored.
    fn observe_target(&mut self, data: &[u8], mac: bool) -> Option<u64> {
        let parsed = parse_message(data, mac)?;
        let digest = compute_digest(
            parsed.cursor_type,
            parsed.width,
            parsed.height,
            parsed.hot_x,
            parsed.hot_y,
            parsed.screen_id,
            parsed.png,
            parsed.video_scale,
        );
        if self.last_digest == Some(digest) {
            return None;
        }
        self.revision = self.revision.saturating_add(1);
        let hash = hex::encode(&digest[..8]);
        let png_base64 = parsed.png.map(|b| STANDARD.encode(b));
        self.last_digest = Some(digest);
        self.current = Some(CursorShapeSnapshot {
            revision: self.revision,
            hash,
            cursor_type: parsed.cursor_type,
            width: parsed.width,
            height: parsed.height,
            hot_x: parsed.hot_x,
            hot_y: parsed.hot_y,
            png_base64,
            screen_id: parsed.screen_id,
            video_scale: parsed.video_scale,
        });
        Some(self.revision)
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn snapshot_since(&self, since_rev: u64) -> Option<Value> {
        let cur = self.current.as_ref()?;
        if cur.revision <= since_rev {
            return None;
        }
        Some(cur.to_json())
    }

    pub fn reset(&mut self) {
        self.last_digest = None;
        self.current = None;
    }
}

static GLOBAL_REV: AtomicU64 = AtomicU64::new(0);
static GLOBAL_CURSOR: OnceLock<Mutex<CursorShapeState>> = OnceLock::new();

fn global_state() -> &'static Mutex<CursorShapeState> {
    GLOBAL_CURSOR.get_or_init(|| Mutex::new(CursorShapeState::default()))
}

pub fn observe_global(data: &[u8], mac: bool) {
    let Some(_) = data.first() else { return };
    if let Ok(mut guard) = global_state().lock() {
        if let Some(rev) = guard.observe_target(data, mac) {
            GLOBAL_REV.store(rev, Ordering::Release);
        }
    }
}

pub fn reset_global() {
    if let Ok(mut guard) = global_state().lock() {
        guard.reset();
        GLOBAL_REV.store(guard.revision(), Ordering::Release);
    }
}

pub fn snapshot_global_since(since_rev: u64) -> Option<Value> {
    if GLOBAL_REV.load(Ordering::Acquire) <= since_rev {
        return None;
    }
    global_state().lock().ok()?.snapshot_since(since_rev)
}

#[cfg(test)]
mod tests {
    use super::*;

    impl CursorShapeState {
        fn observe(&mut self, data: &[u8]) -> Option<u64> { self.observe_target(data, false) }
    }
    fn encode_varint(mut v: u64, out: &mut Vec<u8>) {
        loop {
            let mut b = (v & 0x7f) as u8;
            v >>= 7;
            if v != 0 {
                b |= 0x80;
            }
            out.push(b);
            if v == 0 {
                break;
            }
        }
    }

    fn field_varint(num: u32, val: u64, out: &mut Vec<u8>) {
        encode_varint(u64::from(num) << 3, out);
        encode_varint(val, out);
    }

    fn field_bytes(num: u32, bytes: &[u8], out: &mut Vec<u8>) {
        encode_varint((u64::from(num) << 3) | 2, out);
        encode_varint(bytes.len() as u64, out);
        out.extend_from_slice(bytes);
    }

    fn field_f64(num: u32, val: f64, out: &mut Vec<u8>) {
        encode_varint((u64::from(num) << 3) | 1, out);
        out.extend_from_slice(&val.to_le_bytes());
    }

    fn fake_png(w: u32, h: u32) -> Vec<u8> {
        let mut p = Vec::new();
        p.extend_from_slice(PNG_SIG);
        p.extend_from_slice(&13u32.to_be_bytes());
        p.extend_from_slice(b"IHDR");
        p.extend_from_slice(&w.to_be_bytes());
        p.extend_from_slice(&h.to_be_bytes());
        p.extend_from_slice(&[8, 6, 0, 0, 0]); // bit depth, color type, etc.
        p.extend_from_slice(&[0, 0, 0, 0]); // CRC placeholder
        p
    }

    fn wrap_cursor_shape(shape_fields: &[u8]) -> Vec<u8> {
        let mut sub = Vec::new();
        field_bytes(2, shape_fields, &mut sub);
        let mut outer = Vec::new();
        field_varint(1, 1926, &mut outer);
        field_bytes(15, &sub, &mut outer);
        outer
    }

    #[test]
    fn mac_retina_scale_uses_logical_hotspot_and_falls_back_as_a_pair() {
        let mut shape = Vec::new();
        field_varint(1, 5, &mut shape);
        field_varint(2, 6, &mut shape);
        field_varint(3, 16, &mut shape);
        field_varint(4, 12, &mut shape);
        field_bytes(5, &fake_png(32, 24), &mut shape);
        let packet = |x:Option<f64>, y:Option<f64>| {
            let mut data=shape.clone();
            if let Some(v)=x {field_f64(7,v,&mut data);}
            if let Some(v)=y {field_f64(8,v,&mut data);}
            wrap_cursor_shape(&data)
        };
        let mut st=CursorShapeState::default();
        let retina=packet(Some(2.),Some(1.5));
        assert_eq!(st.observe_target(&retina,true),Some(1));
        let snap=st.snapshot_since(0).unwrap();
        assert_eq!(snap["width"],16);
        assert_eq!(snap["height"],12);
        assert_eq!(snap["hotX"],5);
        assert_eq!(snap["hotY"],6);
        assert_eq!(snap["scaleX"],2.0);
        assert_eq!(snap["scaleY"],1.5);
        assert_eq!(st.observe_target(&retina,true),None);
        assert_eq!(st.observe_target(&packet(Some(2.),Some(2.)),true),Some(2));
        for bad in [None,Some(0.),Some(1e-310),Some(-1.),Some(f64::NAN),Some(f64::INFINITY),Some(17.)] {
            for msg in [packet(bad,Some(2.)),packet(Some(2.),bad),packet(bad,bad)] {
                let old=parse_message(&msg,true).unwrap();
                assert_eq!((old.width,old.height,old.video_scale),(32,24,None));
            }
        }
        let win=parse_message(&retina,false).unwrap();
        assert_eq!((win.width,win.height,win.video_scale),(32,24,None));
    }

    #[test]
    fn mac_fallback_png_scales_logical_hotspot_and_keeps_windows_unchanged() {
        let mut shape = Vec::new();
        field_varint(1, 5, &mut shape);
        field_varint(2, 6, &mut shape);
        field_varint(3, 16, &mut shape);
        field_varint(4, 12, &mut shape);
        field_bytes(5, &fake_png(32, 24), &mut shape);
        let msg = wrap_cursor_shape(&shape);

        let mac = parse_message(&msg, true).unwrap();
        assert_eq!((mac.width, mac.height, mac.hot_x, mac.hot_y, mac.video_scale), (32, 24, 10, 12, None));

        // Non-square ratio scales each axis independently and clamps within final dimensions.
        let mut shape_ns = Vec::new();
        field_varint(1, 15, &mut shape_ns);
        field_varint(2, 11, &mut shape_ns);
        field_varint(3, 16, &mut shape_ns);
        field_varint(4, 12, &mut shape_ns);
        field_bytes(5, &fake_png(48, 24), &mut shape_ns);
        let msg_ns = wrap_cursor_shape(&shape_ns);
        let mac_ns = parse_message(&msg_ns, true).unwrap();
        assert_eq!((mac_ns.width, mac_ns.height, mac_ns.hot_x, mac_ns.hot_y), (48, 24, 45, 22));

        // Already pixel-space hotspot (>= logical width/height) must not be double-scaled.
        let mut shape_px = Vec::new();
        field_varint(1, 20, &mut shape_px);
        field_varint(2, 16, &mut shape_px);
        field_varint(3, 16, &mut shape_px);
        field_varint(4, 12, &mut shape_px);
        field_bytes(5, &fake_png(32, 24), &mut shape_px);
        let msg_px = wrap_cursor_shape(&shape_px);
        let mac_px = parse_message(&msg_px, true).unwrap();
        assert_eq!((mac_px.width, mac_px.height, mac_px.hot_x, mac_px.hot_y), (32, 24, 20, 16));

        // Windows fallback stays completely untouched.
        let win = parse_message(&msg, false).unwrap();
        assert_eq!((win.width, win.height, win.hot_x, win.hot_y, win.video_scale), (32, 24, 5, 6, None));
    }

    #[test]
    fn parses_windows_ibeam_and_deduplicates() {
        let png = fake_png(32, 32);
        let mut shape = Vec::new();
        field_varint(1, 8, &mut shape);
        field_varint(2, 9, &mut shape);
        field_varint(3, 32, &mut shape);
        field_varint(4, 32, &mut shape);
        field_bytes(5, &png, &mut shape);
        field_varint(6, 32513, &mut shape);
        field_f64(7, 0.53, &mut shape);
        field_f64(8, 0.41, &mut shape);
        let msg1 = wrap_cursor_shape(&shape);

        let mut st = CursorShapeState::default();
        assert_eq!(st.observe(&msg1), Some(1));
        let snap = st.snapshot_since(0).unwrap();
        assert_eq!(snap["revision"], 1);
        assert_eq!(snap["cursorType"], 32513);
        assert_eq!(snap["width"], 32);
        assert_eq!(snap["height"], 32);
        assert_eq!(snap["hotX"], 8);
        assert_eq!(snap["hotY"], 9);
        assert_eq!(snap["pngBase64"], STANDARD.encode(&png));
        assert!(snap.get("screenId").is_none());

        // Same content with different normalized coords (f7/f8) must NOT bump revision
        let mut shape2 = Vec::new();
        field_varint(1, 8, &mut shape2);
        field_varint(2, 9, &mut shape2);
        field_varint(3, 32, &mut shape2);
        field_varint(4, 32, &mut shape2);
        field_bytes(5, &png, &mut shape2);
        field_varint(6, 32513, &mut shape2);
        field_f64(7, 0.88, &mut shape2);
        field_f64(8, 0.12, &mut shape2);
        let msg2 = wrap_cursor_shape(&shape2);
        assert_eq!(st.observe(&msg2), None);
        assert!(st.snapshot_since(1).is_none());
    }

    #[test]
    fn distinguishes_same_cursor_type_with_different_png_or_hotspot() {
        let png_arrow = fake_png(32, 32);
        let mut png_resize = fake_png(32, 32);
        png_resize.push(0x42);

        let mut s1 = Vec::new();
        field_varint(3, 32, &mut s1);
        field_varint(4, 32, &mut s1);
        field_bytes(5, &png_arrow, &mut s1);
        field_varint(6, 32512, &mut s1);

        let mut s2 = Vec::new();
        field_varint(1, 9, &mut s2);
        field_varint(2, 9, &mut s2);
        field_varint(3, 32, &mut s2);
        field_varint(4, 32, &mut s2);
        field_bytes(5, &png_resize, &mut s2);
        field_varint(6, 32512, &mut s2); // Windows sends IDC_ARROW even for resize PNG!

        let mut st = CursorShapeState::default();
        assert_eq!(st.observe(&wrap_cursor_shape(&s1)), Some(1));
        let first = st.snapshot_since(0).unwrap();
        assert_eq!(first["hotX"], 0);
        assert_eq!(st.snapshot_since(0).unwrap()["hotY"], 0);
        assert_eq!(st.observe(&wrap_cursor_shape(&s2)), Some(2));
        let snap2 = st.snapshot_since(1).unwrap();
        assert_eq!(snap2["cursorType"], 32512);
        assert_eq!(snap2["hotX"], 9);
        assert_eq!(snap2["hotY"], 9);
        assert_ne!(
            first["hash"],
            snap2["hash"]
        );
    }

    #[test]
    fn falls_back_to_cursor_type_when_png_invalid_or_oversized() {
        let mut bad = Vec::new();
        field_varint(3, 32, &mut bad);
        field_varint(4, 32, &mut bad);
        field_bytes(5, b"not-a-png", &mut bad);
        field_varint(6, 32644, &mut bad); // IDC_SIZEWE
        let mut st = CursorShapeState::default();
        assert_eq!(st.observe(&wrap_cursor_shape(&bad)), Some(1));
        let snap = st.snapshot_since(0).unwrap();
        assert_eq!(snap["cursorType"], 32644);
        assert!(snap.get("pngBase64").is_none());

        let huge = fake_png(512, 512);
        let mut big = Vec::new();
        field_bytes(5, &huge, &mut big);
        field_varint(6, 0, &mut big);
        assert!(parse_message(&wrap_cursor_shape(&big), false).is_none());
    }

    #[test]
    fn clamps_hotspot_and_preserves_screen_id() {
        let png = fake_png(32, 32);
        let mut shape = Vec::new();
        field_varint(1, 99, &mut shape);
        field_varint(2, 40, &mut shape);
        field_bytes(5, &png, &mut shape);
        field_varint(6, 32649, &mut shape);
        field_varint(9, 2, &mut shape);
        let mut st = CursorShapeState::default();
        assert_eq!(st.observe(&wrap_cursor_shape(&shape)), Some(1));
        let snap = st.snapshot_since(0).unwrap();
        assert_eq!(snap["hotX"], 31);
        assert_eq!(snap["hotY"], 31);
        assert_eq!(snap["width"], 32);
        assert_eq!(snap["height"], 32);
        assert_eq!(snap["screenId"], 2);
    }

    #[test]
    fn reset_clears_current_without_reusing_revision() {
        let png = fake_png(32, 32);
        let mut shape = Vec::new();
        field_bytes(5, &png, &mut shape);
        field_varint(6, 32512, &mut shape);
        let msg = wrap_cursor_shape(&shape);

        let mut st = CursorShapeState::default();
        assert_eq!(st.observe(&msg), Some(1));
        st.reset();
        assert!(st.snapshot_since(0).is_none());
        assert_eq!(st.observe(&msg), Some(2));
        assert!(st.snapshot_since(1).is_some());
    }
}
