// SPDX-License-Identifier: GPL-3.0-only
//! Ordinary virtual screens (`screenType=1`) via official RPC 12 / 13 and replies 8 / 9.
//! Separate from switch_screen, super_screen (RPC 26/14) and resolution/DPI settings.
//! A send or RPC ack alone never confirms inventory; removal of the current view
//! never switches screens locally here and leaves fallback to AdvancedControls.
use serde_json::{json,Value};
use std::time::{Duration,Instant};
use crate::protocol::{decode_wire,WireValue};
use crate::wire::{int,bytes,envelope};

pub(crate) const MAX_VIRTUAL_SCREENS:u64=4;
pub(crate) const VIRTUAL_OP_TIMEOUT:Duration=Duration::from_secs(20);

#[derive(Debug,PartialEq,Eq)]
pub(crate) struct VirtualOpRequest {pub create:bool,pub id:Option<u64>,pub width:u64,pub height:u64}

struct Pending {
    seq:u64,
    create:bool,
    id:Option<u64>,
    before_ids:Vec<u64>,
    started:Instant,
    accepted:Option<bool>,
    error:Option<&'static str>,
    error_code:Option<i32>,
}

pub fn create_rpc(seq:u64,width:u64,height:u64)->Vec<u8>{
    let mut resolution=vec![];int(1,width,&mut resolution);int(2,height,&mut resolution);
    let mut payload=vec![];bytes(1,&resolution,&mut payload);int(2,1,&mut payload);
    rpc_packet(seq,12,&payload)
}
pub fn remove_rpc(seq:u64,screen_id:u64)->Vec<u8>{
    let mut payload=vec![];int(1,screen_id,&mut payload);
    rpc_packet(seq,13,&payload)
}
fn rpc_packet(seq:u64,case:u32,payload:&[u8])->Vec<u8>{
    let mut header=vec![];int(1,seq,&mut header);
    let mut rpc=vec![];bytes(1,&header,&mut rpc);bytes(case,payload,&mut rpc);
    envelope(seq,21,&rpc)
}

fn top_field<'a>(data:&'a [u8],field:u32)->Option<Vec<u8>>{
    decode_wire(data).ok()?.into_iter().find_map(|f|if f.number==field{match f.value{WireValue::Bytes(b)=>Some(b.to_vec()),_=>None}}else{None})
}
fn num(data:&[u8],field:u32)->Option<u64>{
    decode_wire(data).ok()?.into_iter().find_map(|f|if f.number==field{match f.value{WireValue::Varint(v)=>Some(v),_=>None}}else{None})
}
fn nested_bytes<'a>(fields:&'a [crate::protocol::WireField<'_>],field:u32)->Option<&'a [u8]>{
    fields.iter().find_map(|f|if f.number==field{match &f.value{WireValue::Bytes(b)=>Some(*b),_=>None}}else{None})
}
fn screen_type_of(row:&Value)->Option<u64>{row["screenType"].as_u64()}

#[derive(Default)]
pub(crate) struct VirtualDisplayOps {
    pending:Option<Pending>,
    last_status:Option<Value>,
}

impl VirtualDisplayOps {
    pub fn pending(&self)->bool{self.pending.is_some()}
    pub fn removing_id(&self)->Option<u64>{self.pending.as_ref().and_then(|p|if p.create{None}else{p.id})}
    pub fn tick_timeout(&mut self)->bool{
        let expired=self.pending.as_ref().is_some_and(|p|p.started.elapsed()>=VIRTUAL_OP_TIMEOUT);
        if expired{let p=self.pending.take().unwrap();self.set_error("virtual_display_timeout",None,p.create,p.id);}
        expired
    }

    pub fn snapshot(&self)->Value {
        let mut out=self.last_status.clone().unwrap_or_else(||json!({"state":"idle","error":Value::Null}));
        out["pending"]=json!(self.pending.is_some());
        out
    }

    pub fn begin(&mut self,op:&VirtualOpRequest,seq:u64,screens:&[Value],super_screen_active:bool,display_busy:bool)->Result<(),&'static str>{
        if self.pending.is_some(){return Err("virtual_display_pending")}
        if super_screen_active{return Err("virtual_display_super_active")}
        if display_busy{return Err("display_change_in_progress")}
        if !screens.iter().any(|s|screen_type_of(s)==Some(0)){return Err("virtual_display_physical_required")}
        let before_ids:Vec<u64>=screens.iter().filter_map(|s|s["id"].as_u64()).collect();
        let before_virtuals=screens.iter().filter(|s|screen_type_of(s)==Some(1)).count();
        let id=match (op.create,op.id){
            (true,None)=>{
                if op.width<320||op.width>3840||op.height<200||op.height>2160{return Err("invalid_virtual_display_size")}
                if before_virtuals>=MAX_VIRTUAL_SCREENS as usize{return Err("virtual_display_limit_reached")}
                None
            }
            (false,Some(id))=>{
                let target=screens.iter().find(|s|s["id"].as_u64()==Some(id)).ok_or("virtual_display_not_found")?;
                if screen_type_of(target)!=Some(1){return Err("virtual_display_target_not_ordinary")}
                Some(id)
            }
            _=>return Err("invalid_virtual_display_action"),
        };
        self.last_status=Some(json!({
            "state":"pending","create":op.create,"seq":seq,"screenId":id,
            "width":if op.create{json!(op.width)}else{Value::Null},
            "height":if op.create{json!(op.height)}else{Value::Null},
            "error":Value::Null,"errorCode":Value::Null,"addedIds":[],"removedIds":[]
        }));
        self.pending=Some(Pending{seq,create:op.create,id,before_ids,started:Instant::now(),accepted:None,error:None,error_code:None});
        Ok(())
    }

    pub fn mark_sent(&mut self,seq:u64,sent:bool){
        if self.pending.as_ref().map(|p|p.seq)!=Some(seq){return;}
        if !sent {
            let p=self.pending.take().unwrap();
            self.set_error("display_send_incomplete",None,p.create,p.id);
        }
    }

    /// Returns Some(code==0) when a Message 22 RPC reply belongs to this request.
    pub fn observe_rpc(&mut self,data:&[u8],screens:&[Value])->Option<bool>{
        if self.pending.is_none()||self.tick_timeout(){return None;}
        let rpc=top_field(data,22)?;
        let seq=num(&top_field(&rpc,1)?,1)?;
        if self.pending.as_ref().map(|p|p.seq)!=Some(seq){return None;}
        let fields=decode_wire(&rpc).ok()?;
        let create=self.pending.as_ref().is_some_and(|p|p.create);
        let case=if create{8}else{9};
        let body=nested_bytes(&fields,case)?;
        // A different RPC is never an acknowledgement. Proto3 may omit a zero result.
        let code=decode_wire(body).ok().and_then(|reply|{
            if fields.iter().filter(|f|matches!(f.number,8|9)).count()!=1{return None;}
            let mut codes=reply.iter().filter(|f|f.number==1);
            match codes.next().map(|f|&f.value){
                None=>Some(0),
                Some(WireValue::Varint(v)) if codes.next().is_none() && (*v<=u32::MAX as u64 || *v>=i32::MIN as u64)=>Some(*v as i32),
                _=>None,
            }
        });
        let Some(code)=code else{
            let p=self.pending.take().unwrap();
            self.set_error("virtual_display_reply_invalid",None,p.create,p.id);
            return Some(false);
        };
        if let Some(p)=self.pending.as_mut(){
            p.accepted=Some(code==0);
            if code!=0{p.error=Some("virtual_display_rejected");p.error_code=Some(code);}
        }
        if let Some(st)=self.last_status.as_mut(){st["errorCode"]=json!(code);}
        self.finish_if_ready(screens);
        Some(code==0)
    }

    pub fn observe_inventory(&mut self,screens:&[Value]){
        if !self.tick_timeout(){self.finish_if_ready(screens);}
    }

    fn set_error(&mut self,error:&'static str,code:Option<i32>,create:bool,id:Option<u64>){
        let seq=self.last_status.as_ref().and_then(|status|status["seq"].as_u64());
        let mut st=json!({"state":"error","seq":seq,"create":create,"screenId":id,"error":error,"addedIds":[],"removedIds":[]});
        st["errorCode"]=code.map(|v|json!(v)).unwrap_or(Value::Null);
        self.last_status=Some(st);
    }

    fn finish_if_ready(&mut self,screens:&[Value]){
        let Some(p)=self.pending.as_ref() else{return};
        if let Some(err)=p.error{
            let p=self.pending.take().unwrap();
            self.set_error(err,p.error_code,p.create,p.id);
            return;
        }
        if p.accepted!=Some(true)||screens.is_empty(){return;}
        if p.create {
            let added:Vec<u64>=screens.iter()
                .filter(|s|screen_type_of(s)==Some(1)&&s["id"].as_u64().is_some_and(|id|!p.before_ids.contains(&id)))
                .filter_map(|s|s["id"].as_u64()).collect();
            if added.len()==1 {
                let id=added[0];
                self.last_status=Some(json!({"state":"ok","create":true,"seq":p.seq,"screenId":id,"addedIds":[id],"removedIds":[],"error":Value::Null,"errorCode":0}));
                self.pending=None;
            }
        } else if let Some(id)=p.id {
            let actual_ids:Vec<u64>=screens.iter().filter_map(|s|s["id"].as_u64()).collect();
            if !actual_ids.contains(&id){
                self.last_status=Some(json!({"state":"ok","create":false,"seq":p.seq,"screenId":id,"addedIds":[],"removedIds":[id],"error":Value::Null,"errorCode":0}));
                self.pending=None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn screen(id:u64,kind:u64)->Value{json!({"id":id,"screenType":kind,"primary":kind==0&&id==0})}
    fn base()->Vec<Value>{vec![screen(0,0),screen(4,1)]}

    #[test]
    fn create_and_remove_wire_cases_match_official_proto(){
        let create=create_rpc(77,1920,1080);
        let rpc=top_field(&create,21).unwrap();
        assert_eq!(num(&top_field(&rpc,1).unwrap(),1),Some(77));
        let p12=top_field(&rpc,12).unwrap();
        assert_eq!(num(&p12,2),Some(1));
        let res=top_field(&p12,1).unwrap();
        assert_eq!(num(&res,1),Some(1920));assert_eq!(num(&res,2),Some(1080));

        let remove=remove_rpc(78,4);
        let rpc2=top_field(&remove,21).unwrap();
        assert_eq!(num(&top_field(&rpc2,1).unwrap(),1),Some(78));
        assert_eq!(num(&top_field(&rpc2,13).unwrap(),1),Some(4));
        assert!(top_field(&rpc2,26).is_none()&&top_field(&rpc2,14).is_none());
    }

    fn reply(seq:u64,case:u32,code:i32)->Vec<u8>{
        let mut h=vec![];int(1,seq,&mut h);
        let mut r=vec![];int(1,code as u32 as u64,&mut r);
        let mut rpc=vec![];bytes(1,&h,&mut rpc);bytes(case,&r,&mut rpc);
        envelope(seq,22,&rpc)
    }

    #[test]
    fn create_requires_ack_and_exactly_one_new_ordinary_screen(){
        let mut ops=VirtualDisplayOps::default();
        ops.begin(&VirtualOpRequest{create:true,id:None,width:1920,height:1080},10,&base(),false,false).unwrap();
        ops.mark_sent(10,true);
        assert!(ops.snapshot()["pending"].as_bool()==Some(true));
        // Inventory before ack does not complete the request.
        let mut next=base();next.push(screen(5,1));
        ops.observe_inventory(&next);
        assert!(ops.pending());
        // Wrong case 9 is not a create reply (case 8).
        assert_eq!(ops.observe_rpc(&reply(10,9,0),&next),None);
        assert!(ops.pending());
        assert_eq!(ops.observe_rpc(&reply(10,8,0),&next),Some(true));
        assert!(!ops.pending()&&ops.snapshot()["state"]=="ok");
        assert_eq!(ops.snapshot()["screenId"].as_u64(),Some(5));

        let mut ops2=VirtualDisplayOps::default();
        ops2.begin(&VirtualOpRequest{create:true,id:None,width:1920,height:1080},11,&base(),false,false).unwrap();
        ops2.mark_sent(11,true);
        let mut next2=base();next2.push(screen(9,2)); // super screen is not counted
        ops2.observe_inventory(&next2);ops2.observe_rpc(&reply(11,8,0),&next2);
        assert!(ops2.pending());
        ops2.observe_rpc(&reply(11,8,5),&next2);
        assert!(!ops2.pending());assert_eq!(ops2.snapshot()["state"],"error");
        assert_eq!(ops2.snapshot()["error"],"virtual_display_rejected");assert_eq!(ops2.snapshot()["errorCode"].as_i64(),Some(5));
    }

    #[test]
    fn gates_reject_assist_or_watch_flags_are_caller_level_and_local_gates_hold(){
        let mut ops=VirtualDisplayOps::default();
        // Super screen active or screenType=2 target blocked.
        let with_super=vec![screen(0,0),screen(7,2)];
        assert_eq!(ops.begin(&VirtualOpRequest{create:true,id:None,width:1920,height:1080},12,&with_super,true,false),Err("virtual_display_super_active"));
        assert_eq!(ops.begin(&VirtualOpRequest{create:false,id:Some(7),width:0,height:0},13,&with_super,false,false),Err("virtual_display_target_not_ordinary"));
        assert_eq!(ops.begin(&VirtualOpRequest{create:false,id:Some(0),width:0,height:0},14,&base(),false,false),Err("virtual_display_target_not_ordinary"));
        assert_eq!(ops.begin(&VirtualOpRequest{create:false,id:Some(99),width:0,height:0},15,&base(),false,false),Err("virtual_display_not_found"));
        assert_eq!(ops.begin(&VirtualOpRequest{create:true,id:None,width:5000,height:200},16,&base(),false,false),Err("invalid_virtual_display_size"));
        let mut full=base();for i in 0..4{full.push(screen(10+i,1));}
        assert_eq!(ops.begin(&VirtualOpRequest{create:true,id:None,width:1920,height:1080},17,&full,false,false),Err("virtual_display_limit_reached"));
    }

    #[test]
    fn empty_inventory_malformed_reply_and_late_ack_never_confirm_deletion(){
        let mut ops=VirtualDisplayOps::default();
        let remove=VirtualOpRequest{create:false,id:Some(4),width:0,height:0};
        ops.begin(&remove,31,&base(),false,false).unwrap();
        ops.observe_rpc(&reply(31,9,0),&[]);
        assert!(ops.pending());
        ops.pending.as_mut().unwrap().started=Instant::now()-Duration::from_secs(21);
        ops.observe_inventory(&[screen(0,0)]);
        assert_eq!(ops.snapshot()["error"],"virtual_display_timeout");
        ops.begin(&remove,32,&base(),false,false).unwrap();
        assert_eq!(ops.observe_rpc(&reply(31,9,0),&[screen(0,0)]),None);
        let mut hdr=vec![];int(1,32,&mut hdr);
        let mut rpc=vec![];bytes(1,&hdr,&mut rpc);bytes(9,&[10,0],&mut rpc);
        assert_eq!(ops.observe_rpc(&envelope(32,22,&rpc),&[screen(0,0)]),Some(false));
        assert_eq!(ops.snapshot()["error"],"virtual_display_reply_invalid");
        assert_eq!(ops.snapshot()["seq"],32);
        assert!(!ops.pending());
    }

    #[test]
    fn remove_completes_only_when_acknowledged_and_absent_and_timeout_is_nonfatal(){
        let mut ops=VirtualDisplayOps::default();
        ops.begin(&VirtualOpRequest{create:false,id:Some(4),width:0,height:0},20,&base(),false,false).unwrap();
        ops.mark_sent(20,true);
        // Ack ok alone is not enough while id 4 remains listed.
        ops.observe_rpc(&reply(20,9,0),&base());
        assert!(ops.pending());
        ops.observe_inventory(&[screen(0,0)]);
        assert!(!ops.pending());assert_eq!(ops.snapshot()["state"],"ok");
        assert_eq!(ops.snapshot()["removedIds"][0].as_u64(),Some(4));

        // Timeout never blocks subsequent requests and never invents removal.
        let mut slow=VirtualDisplayOps::default();
        slow.begin(&VirtualOpRequest{create:false,id:Some(4),width:0,height:0},21,&base(),false,false).unwrap();
        slow.mark_sent(21,true);
        slow.pending.as_mut().unwrap().started=Instant::now()-Duration::from_secs(21);
        slow.tick_timeout();
        assert!(!slow.pending());assert_eq!(slow.snapshot()["error"],"virtual_display_timeout");
        assert_eq!(slow.snapshot()["state"],"error");
        assert_eq!(slow.begin(&VirtualOpRequest{create:true,id:None,width:1920,height:1080},22,&base(),false,false),Ok(()));
        slow.mark_sent(22,false);
        assert_eq!(slow.snapshot()["error"],"display_send_incomplete");
    }
}
