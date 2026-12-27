use super::*;

// Only metadata crosses the bridge. The picker validates the bytes before we
// issue a Filepicker ticket, and the upload never receives account headers.
fn valid_image(info:&Value)->bool {
    let (Some(w),Some(h),Some(size))=(info["width"].as_u64(),info["height"].as_u64(),info["size"].as_u64()) else{return false};
    matches!(info["mime"].as_str(),Some("image/jpeg"|"image/png"))
        && (1..=2*1024*1024).contains(&size) && (1920..=8192).contains(&w)
        && (1080..=8192).contains(&h) && w*h<=16*1024*1024
}

fn custom_image_url(url:&str)->bool {
    crate::device_wallpaper::trusted(url) && url.strip_prefix("https://")
        .and_then(|s|s.split_once(".fp.ps.netease.com/file/"))
        .is_some_and(|(label,object)|!label.contains('/') && !object.is_empty()
            && object.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)))
}

pub(crate) fn request(c:&Core,target:&Value,v:&Value)->Value {
    let Some(id)=target["device_id"].as_str() else{return json!({"error":"device_required"})};
    let id=id.bytes().map(|b|if b.is_ascii_alphanumeric()||b"-._~".contains(&b){(b as char).to_string()}else{format!("%{b:02X}")}).collect::<String>();
    let mac=target["platform"]==4;
    if mac && v["action"]=="upload_ticket" {
        if !valid_image(&v["upload"]){return json!({"error":"invalid_screensaver_image"})}
        let path="/api/v1/tool/fp/token?filetype=1";
        return json!({"request":{"url":format!("{BASE}{path}"),"method":"GET","headers":c.headers("GET",path,"","wallpaper"),"body":""}});
    }
    let (method,suffix,body)=match v["action"].as_str() {
        Some("list")=>("GET","/screensaver/detail",String::new()),
        Some("bind_custom") if mac=>{
            let Some(url)=v["imageUrl"].as_str().filter(|url|custom_image_url(url)) else{return json!({"error":"invalid_screensaver_url"})};
            ("POST","/screensaver/custom",json!({"image_url":url}).to_string())
        },
        Some("select")=>{
            let Some(kind)=v["selectedType"].as_str().filter(|s|["preset","custom"].contains(s)) else{return json!({"error":"invalid_screensaver_type"})};
            let Some(preset)=v["presetId"].as_str().filter(|s|s.len()<=128&&!s.chars().any(char::is_control)) else{return json!({"error":"invalid_screensaver_preset"})};
            ("PUT","/screensaver",json!({"selected_type":kind,"selected_preset_id":preset}).to_string())
        },
        _=>return json!({"error":"invalid_screensaver_action"}),
    };
    let path=format!("/api/v1/device/{id}{suffix}");
    json!({"request":{"url":format!("{BASE}{path}"),"method":method,"headers":c.headers(method,&path,&body,"wallpaper"),"body":body}})
}
#[cfg(test)] mod tests {
    use super::*;
    #[test]fn windows_read_and_selection_shapes_only(){
        let c=Core::default();let d=json!({"device_id":"owned/pc","platform":1});
        let r=request(&c,&d,&json!({"action":"list"}));assert_eq!(r["request"]["method"],"GET");assert!(r["request"]["url"].as_str().unwrap().ends_with("owned%2Fpc/screensaver/detail"));
        let r=request(&c,&d,&json!({"action":"select","selectedType":"preset","presetId":"preset-1"}));
        assert_eq!(r["request"]["method"],"PUT");assert_eq!(serde_json::from_str::<Value>(r["request"]["body"].as_str().unwrap()).unwrap(),json!({"selected_type":"preset","selected_preset_id":"preset-1"}));
        assert!(request(&c,&d,&json!({"action":"select","selectedType":"execute"}))["error"].is_string());
        let custom=request(&c,&d,&json!({"action":"select","selectedType":"custom","presetId":""}));
        assert_eq!(custom["request"]["method"],"PUT");
        assert_eq!(serde_json::from_str::<Value>(custom["request"]["body"].as_str().unwrap()).unwrap(),
            json!({"selected_type":"custom","selected_preset_id":""}));
        for action in ["upload_ticket","check_upload","bind_custom"] {
            assert_eq!(request(&c,&d,&json!({"action":action}))["error"],"invalid_screensaver_action");
        }
    }

    #[test]fn mac_ticket_validates_picker_metadata_before_signing(){
        let c=Core::default();
        let d=json!({"device_id":"owned/mac","platform":4});
        let mut upload=json!({"mime":"image/jpeg","width":1920,"height":1080,"size":2097152});
        for mime in ["image/jpeg","image/png"] {
            upload["mime"]=json!(mime);
            let ticket=request(&c,&d,&json!({"action":"upload_ticket","upload":upload}));
            assert_eq!(ticket["request"]["method"],"GET");
            assert_eq!(ticket["request"]["url"],format!("{BASE}/api/v1/tool/fp/token?filetype=1"));
            assert_eq!(ticket["request"]["body"],"");
        }
        for (key,value) in [("size",json!(0)),("size",json!(2097153)),("size",json!(2.5)),
            ("width",json!(1919)),("height",json!(1079)),("width",json!(8193)),("height",json!(8193)),
            ("width",json!(u64::MAX)),("mime",json!("image/webp")),("mime",Value::Null)] {
            let mut invalid=upload.clone();invalid[key]=value;
            let result=request(&c,&d,&json!({"action":"upload_ticket","upload":invalid}));
            assert_eq!(result,json!({"error":"invalid_screensaver_image"}));
        }
        upload["width"]=json!(4096);upload["height"]=json!(4096);
        assert!(valid_image(&upload));
        upload["height"]=json!(4097);assert!(!valid_image(&upload));
    }

    #[test]fn mac_binds_only_the_uploaded_filepicker_image_then_selects_custom(){
        let c=Core::default();let d=json!({"device_id":"owned/mac","platform":4});
        let url="https://nrd-ugc.fp.ps.netease.com/file/image_01";
        let bind=request(&c,&d,&json!({"action":"bind_custom","imageUrl":url,"path":"private-local-name"}));
        assert_eq!(bind["request"]["url"],format!("{BASE}/api/v1/device/owned%2Fmac/screensaver/custom"));
        assert_eq!(bind["request"]["method"],"POST");
        assert_eq!(serde_json::from_str::<Value>(bind["request"]["body"].as_str().unwrap()).unwrap(),json!({"image_url":url}));
        let select=request(&c,&d,&json!({"action":"select","selectedType":"custom","presetId":""}));
        assert_eq!(select["request"]["method"],"PUT");
        assert_eq!(select["request"]["url"],format!("{BASE}/api/v1/device/owned%2Fmac/screensaver"));
        assert_eq!(serde_json::from_str::<Value>(select["request"]["body"].as_str().unwrap()).unwrap(),
            json!({"selected_type":"custom","selected_preset_id":""}));
        for invalid in ["file:///private-local-name","http://nrd-ugc.fp.ps.netease.com/file/id",
            "https://a.fp.ps.netease.com.evil.invalid/file/id","https://a.fp.ps.netease.com/file/a?secret=value",
            "https://a.fp.ps.netease.com/file/..","https://a.fp.ps.netease.com/file/id/review_status",
            "https://example.res.netease.com/a.fp.ps.netease.com/file/id","https://a.fp.ps.netease.com/file/"]{
            let result=request(&c,&d,&json!({"action":"bind_custom","imageUrl":invalid}));
            assert_eq!(result,json!({"error":"invalid_screensaver_url"}));
        }
    }
}
