//! Local policy for explicit desktop file gestures. No new fields on the UU wire.
use crate::file_protocol::{mac_path, name};

pub const MAX_FILES: usize = 8;
pub const MAX_BYTES: u64 = 128 * 1024 * 1024;
pub const MAX_LIST_BYTES: usize = 32 * 1024;

// Decode only URI components. Never accept encoded separators, controls or a
// second escaping layer. Unlike a URL normalizer, reject dot segments outright.
fn decode_path(raw: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(raw.len());
    let mut input = raw.bytes();
    while let Some(b) = input.next() {
        if b == b'%' {
            let hi = (input.next()? as char).to_digit(16)?;
            let lo = (input.next()? as char).to_digit(16)?;
            let decoded = (hi * 16 + lo) as u8;
            if matches!(decoded, b'/' | b'%' | b'\\') {
                return None;
            }
            bytes.push(decoded);
        } else {
            bytes.push(b);
        }
    }
    String::from_utf8(bytes).ok()
}

pub fn parse_list(data: &[u8]) -> Result<Vec<String>, &'static str> {
    const INVALID: &str = "invalid_mac_file_list";
    if data.is_empty() || data.len() > MAX_LIST_BYTES {
        return Err(INVALID);
    }
    let mut paths = Vec::new();
    for line in std::str::from_utf8(data).map_err(|_| INVALID)?.lines() {
        if paths.len() >= MAX_FILES || line.contains(['?', '#']) {
            return Err(INVALID);
        }
        let raw = line.strip_prefix("file://").filter(|s| s.starts_with('/')).ok_or(INVALID)?;
        let path = decode_path(raw).ok_or(INVALID)?;
        mac_path(&path).map_err(|_| INVALID)?;
        let (user, tail) = path.strip_prefix("/Users/").and_then(|s| s.split_once('/')).ok_or(INVALID)?;
        name(user).map_err(|_| INVALID)?;
        name(tail.rsplit('/').next().ok_or(INVALID)?).map_err(|_| INVALID)?;
        if paths.contains(&path) || path.chars().any(|c| matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')) {
            return Err(INVALID);
        }
        paths.push(path);
    }
    if paths.is_empty() { Err(INVALID) } else { Ok(paths) }
}

/// Address the parent via ~/ so the host must prove the expansion. An
/// arbitrary /Users/<name> supplied in a clipboard is never an authority.
pub fn parent(path: &str) -> Option<String> {
    let (_, tail) = path.strip_prefix("/Users/")?.split_once('/')?;
    let n = tail.rfind('/').map_or(0, |i| i + 1);
    Some(format!("~/{}", &tail[..n]))
}

#[cfg(test)]
mod copy_tests {
    use super::*;
    use crate::{clipboard::Clipboard, file_protocol::*, wire};
    use serde_json::json;

    #[test]
    fn strict_local_file_urls_and_list_limits() {
        let items = parse_list("file:///Users/m/Documents/a%20b\r\nfile:///Users/m/二\n".as_bytes()).unwrap();
        assert_eq!(items, ["/Users/m/Documents/a b", "/Users/m/二"]);
        assert_eq!(parent(&items[0]).unwrap(), "~/Documents/");
        assert_eq!(parent(&items[1]).unwrap(), "~/");
        for invalid in ["", "file://host/Users/m/a", "file:///tmp/x", "file:///Users/m",
            "file:///Users/../a", "file:///Users/m/foo/%2e%2E/x", "file:///Users/m/x%2fy",
            "file:///Users/m/x%5Cy", "file:///Users/m/x%252fy", "file:///Users/m/a%00",
            "file:///Users/m/%252e%252E/a","file:///Users/m/C%3a/a","file:///Users/m/..\\a",
            "file:///Users/m/a%2500","file:///Users/m/a%E2%80%AEtxt",
            "file:///Users/m/%FF", "file:///Users/m/z#file", "file:///Users/m/dir/",
            "file:///Users/m/x\nfile:///Users/m/x", "file:///Users/m//z", "file:///Users/m/xy%"] {
            assert!(parse_list(invalid.as_bytes()).is_err(), "{invalid}");
        }
        let mut raw = (0..MAX_FILES).map(|i| format!("file:///Users/m/{i}\n")).collect::<String>();
        assert_eq!(parse_list(raw.as_bytes()).unwrap().len(), MAX_FILES);
        raw.push_str("file:///Users/m/extra");
        assert!(parse_list(raw.as_bytes()).is_err());
        assert!(parse_list(&vec![b'a'; MAX_LIST_BYTES + 1]).is_err());
    }

    fn message(reply:bool,case:u32,body:&[u8])->Vec<u8>{
        let mut rpc=nested(1,&[8,1]);
        wire::bytes(if reply{5}else{9},&nested(case,body),&mut rpc);
        wire::envelope(1,if reply{22}else{21},&rpc)
    }

    #[test]
    fn case9_echoes_advertised_id_name_and_revokes_metadata_only_on_mac(){
        for uti in ["public.file-url","text/uri-list"]{
            let mut format=vec![];
            wire::int(1,797,&mut format);
            wire::bytes(3,uti.as_bytes(),&mut format);
            let offer=message(false,1,&nested(1,&format));
            let mut clip=Clipboard::default();
            clip.command_for_target(&json!({"action":"listen"}),false).unwrap();
            assert_eq!(clip.receive(&offer).len(),1); // no Windows AskData
            assert_eq!(clip.snapshot()["receiving"],false);
            clip.command_for_target(&json!({"action":"listen"}),true).unwrap();
            assert_eq!(clip.receive(&offer).len(),1); // no platform-4 ownership proof
            clip.allow_file_offers(true);
            let replies=clip.receive(&offer);
            assert_eq!(replies.len(),2);
            let ask=blob(blob(blob(&replies[1],21).unwrap(),9).unwrap(),2).unwrap();
            assert_eq!(uint(ask,1),797);
            assert_eq!(text(ask,3).unwrap(),uti);
            let key=blob(ask,2).unwrap();
            let mut confirm=vec![8,1];
            wire::bytes(2,key,&mut confirm);
            wire::int(3,1,&mut confirm);
            clip.receive(&message(true,2,&confirm));
            let mut block=nested(1,key);
            wire::bytes(3,b"file:///Users/alice/a%20b",&mut block);
            assert_eq!(clip.receive(&message(false,3,&block)).len(),1);
            let peek=clip.command(&json!({"action":"peek"})).unwrap().0;
            assert_eq!(peek["format"],"files");
            assert!(peek.get("text").is_none());
            assert_eq!(peek["paths"],json!(["/Users/alice/a b"]));
            assert!(clip.file_paths(Some(0)).is_none());
            assert!(clip.file_paths(peek["version"].as_u64()).is_some());
            let current=json!({"desktopSource":"copy","clipboardRevision":0,"clipboardVersion":peek["version"],"op":"status"});
            assert!(clip.desktop_current(&current));
            let copy=clip.copy_guard();
            let drop=clip.desktop_guard();
            assert_eq!(clip.receive(&offer).len(),2);
            assert!(copy.has_changed().unwrap());
            assert!(!drop.has_changed().unwrap());
            assert!(!clip.desktop_current(&current));
            let pending=clip.reply_generation();
            clip.allow_file_offers(false);
            assert!(pending.has_changed().unwrap());
            assert_eq!(clip.snapshot()["receiving"],false);
            clip.allow_file_offers(true);
            let old=clip.reply_generation();
            assert!(clip.revoke(5));
            assert!(old.has_changed().unwrap());
            assert!(drop.has_changed().unwrap());
            assert!(clip.file_paths(peek["version"].as_u64()).is_none());
            assert!(clip.receive(&message(false,3,&block)).is_empty());
        }
    }

    #[test]
    fn file_advertisement_cannot_fall_back_to_plain_text_or_hide_after_format_limit(){
        let mut clip=Clipboard::default();
        clip.command_for_target(&json!({"action":"listen"}),true).unwrap();
        clip.allow_file_offers(true);
        let plain=nested(1,&nested(2,b"public.utf8-plain-text"));
        let file=nested(1,&nested(2,b"public.file-url"));
        let mut list=plain.clone();
        list.extend_from_slice(&file);
        let replies=clip.receive(&message(false,1,&list));
        let ask=blob(blob(blob(&replies[1],21).unwrap(),9).unwrap(),2).unwrap();
        assert_eq!(text(ask,3).unwrap(),"public.file-url");
        let mut denied=vec![8,2];
        wire::bytes(2,blob(ask,2).unwrap(),&mut denied);
        assert!(clip.receive(&message(true,2,&denied)).is_empty());
        assert_eq!(clip.snapshot()["receiving"],false);
        let mut many=plain.repeat(32);
        many.extend(file);
        assert!(clip.receive(&message(false,1,&many)).is_empty());
        let mut mixed=nested(2,b"public.utf8-plain-text");
        mixed.extend(nested(3,b"text/uri-list"));
        assert!(clip.receive(&message(false,1,&nested(1,&mixed))).is_empty());
    }
}
