// SPDX-License-Identifier: GPL-3.0-only
//! Manual, session-scoped Windows text clipboard. No OS access or payload logging.
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use std::time::{Duration,Instant};
use crate::{clipboard_protocol as text,clipboard_rich as rich,protocol::{decode_wire,WireValue}};
pub const MAX_TEXT:usize=30*1024;
fn hash(s:&str)->[u8;32]{Sha256::digest(s.as_bytes()).into()}
fn field(data:&[u8],n:u32)->Option<&[u8]>{decode_wire(data).ok()?.into_iter().find_map(|f|match f.value{WireValue::Bytes(b)if f.number==n=>Some(b),_=>None})}
fn number(data:&[u8],n:u32)->Option<u64>{decode_wire(data).ok()?.into_iter().find_map(|f|match f.value{WireValue::Varint(v)if f.number==n=>Some(v),_=>None})}
fn valid(s:&str)->bool{s.len()<=MAX_TEXT&&!s.contains('\0')}
struct Incoming {text:String,version:u64,header:Option<Vec<u8>>}
pub struct Clipboard {
 #[cfg(any(test,target_env="ohos"))]
 replies:tokio::sync::watch::Sender<()>,
 revision:u64,seq:u64,window:Option<Instant>,persistent:bool,assembly:text::Assembly,rich:rich::State,incoming:Option<Incoming>,version:u64,last_sent:Option<[u8;32]>,last_applied:Option<[u8;32]>,pending:Option<(u64,[u8;32])>,sent:bool,ack:Option<bool>,received:u64,rejected:u64,remote_revision:u64}
impl Default for Clipboard {fn default()->Self{Self{
 #[cfg(any(test,target_env="ohos"))]
 replies:tokio::sync::watch::channel(()).0,
 revision:0,seq:4_000_000,window:None,persistent:false,assembly:Default::default(),rich:Default::default(),incoming:None,version:0,last_sent:None,last_applied:None,pending:None,sent:false,ack:None,received:0,rejected:0,remote_revision:0}}}
impl Clipboard {
 // The UI revokes synchronously, independently of the transport queue. An older
 // listen/send waiting behind a blocked transport must never repopulate the cache.
 pub fn revoke(&mut self,revision:u64)->bool {
    if revision<=self.revision{return false;}
    self.revision=revision;
    self.disable();
    true
 }
 pub fn current(&self,revision:Option<u64>)->bool {revision==Some(self.revision)}
 fn next(&mut self)->u64{self.seq+=1;self.seq}
 fn listening(&self)->bool{self.persistent||self.window.is_some()}
 fn expire(&mut self){if !self.persistent&&self.window.is_some_and(|until|Instant::now()>=until){self.disable();}}
 // Each peer owns a separate sender. A watch transition, shutdown or a new
 // offer invalidates both queued blocks and a send already waiting for capacity.
 #[cfg(any(test,target_env="ohos"))]
 pub fn reply_generation(&self)->tokio::sync::watch::Receiver<()> {self.replies.subscribe()}
 fn invalidate_replies(&self) {
  #[cfg(any(test,target_env="ohos"))]
  self.replies.send_replace(());
 }
 pub fn disable(&mut self){self.invalidate_replies();self.last_sent=None;self.last_applied=None;self.window=None;self.persistent=false;self.incoming=None;self.assembly=Default::default();self.rich=Default::default();self.pending=None;self.ack=None;self.sent=false;}
 pub fn snapshot(&mut self)->Value{self.expire();json!({"manualOnly":true,"listening":self.listening(),"persistent":self.persistent,"incomingAvailable":self.incoming.is_some(),"incomingBytes":self.incoming.as_ref().map(|v|v.text.len()),"incomingVersion":self.incoming.as_ref().map(|v|v.version),"localMessageSent":self.sent,"remoteAck":self.ack,"pendingSeq":self.pending.as_ref().map(|p|p.0),"receivedTexts":self.received,"rejectedMessages":self.rejected,"remoteRevision":self.remote_revision,"windowsCompatibility":"offline_protocol_only","maxTextBytes":MAX_TEXT})}
 #[cfg(test)]
 pub fn command(&mut self,v:&Value)->Result<(Value,Vec<(usize,Vec<u8>)>),&'static str>{
    self.command_for_target(v,false)
 }
 // All senders (manual, automatic and paste proxy) use the bound peer.
 pub fn command_for_target(&mut self,v:&Value,mac:bool)->Result<(Value,Vec<(usize,Vec<u8>)>),&'static str>{self.expire();let mut out=vec![];
  let response=match v["action"].as_str(){
   // Extending a live window must preserve pending text, rich blocks and versions.
   Some("listen")=>{if v["persistent"].as_bool()==Some(true){self.persistent=true;self.window=None;}else if !self.persistent{self.window=Some(Instant::now()+Duration::from_secs(60));}out.push((0,crate::wire::echo_request_with_clipboard(1,true)));self.snapshot()},
   Some("disable")=>{self.disable();out.push((0,crate::wire::echo_request_with_clipboard(1,false)));self.snapshot()},
   Some("send")=>{let s=v["text"].as_str().filter(|s|valid(s)).ok_or("clipboard_text_invalid_or_over_30kib")?;let h=hash(s);if v["force"]!=true&&(self.last_sent==Some(h)||self.last_applied==Some(h)){json!({"deduplicated":true,"sent":false})}else{self.invalidate_replies();let id=self.next();let rich_offer=mac;self.pending=Some((id,h));self.sent=false;self.ack=None;self.window=Some(Instant::now()+Duration::from_secs(60));out.push((0,crate::wire::echo_request_with_clipboard(1,true)));if rich_offer{let offer=self.rich.offer_any_host(id,s.to_owned())?;out.push((1,crate::wire::envelope(id,21,&offer)));}else{out.push((1,crate::wire::envelope(id,21,&text::text_request(id,s))));}json!({"seq":id,"sent":false,"remoteAck":null,"queuedMessages":out.len(),"textBytes":s.len(),"richOffer":rich_offer})}},
   Some("peek")=>{if let Some(i)=&self.incoming{json!({"version":i.version,"text":i.text,"textBytes":i.text.len()})}else{json!({"error":"no_remote_clipboard_text"})}},
   Some("applied")=>{let version=v["version"].as_u64().ok_or("clipboard_version_required")?;if !self.incoming.as_ref().is_some_and(|i|i.version==version){return Err("stale_clipboard_version")};let i=self.incoming.take().unwrap();self.last_sent=None;self.pending=None;self.last_applied=Some(hash(&i.text));if let Some(header)=i.header{let seq=self.next();out.push((1,crate::wire::envelope(seq,22,&text::text_response(&header))));}json!({"localPasteboardApplied":true,"version":version,"remoteAckSent":false})},
   Some("status")=>self.snapshot(),_=>return Err("invalid_clipboard_action")
  };Ok((response,out))
 }
 pub fn mark_sent(&mut self,seq:u64,sent:bool){if let Some((id,h))=self.pending{if id==seq{self.sent=sent;if sent{self.last_applied=None;self.incoming=None;self.last_sent=Some(h)}}}}
 fn receive_inner(&mut self,data:&[u8])->Result<Vec<Vec<u8>>,&'static str>{
  if data.len()>MAX_TEXT*2+1024{return Err("clipboard_message_too_large")};let fields=decode_wire(data).map_err(|_|"clipboard_invalid_envelope")?;let mut replies=vec![];let mut remote_change=false;
  for f in fields{let WireValue::Bytes(payload)=f.value else{continue};let mut incoming=None;let mut header=None;
   match f.number {
    17=>{remote_change=true;incoming=self.assembly.accept(payload)?;},
    21=>{remote_change=true;let mut next=self.seq;let result=self.rich.request(payload,&mut||{next+=1;next})?;self.seq=next;incoming=result.text;for(kind,body)in result.messages{let id=self.next();replies.push(crate::wire::envelope(id,kind,&body));}if let Some((h,s))=text::read_text_request(payload)?{incoming=Some(s);header=Some(h);}},
    22=>{remote_change=true;if let Some((seq,_))=self.pending{if field(payload,1).and_then(|h|number(h,1))==Some(seq){if let Some(status)=field(payload,6){if let Some(err)=number(status,1){self.ack=Some(err==1);}}}}if let Some(s)=self.rich.response(payload)?{incoming=Some(s)}},_=>{}
   }
   if let Some(s)=incoming{if !valid(&s){return Err("clipboard_invalid_text")};if s.is_empty()&&header.is_none(){/* Host clipboard no longer carries text (e.g. files); keep the local pasteboard. */}else if self.last_applied!=Some(hash(&s))||self.incoming.is_some(){self.last_sent=None;self.pending=None;self.version+=1;self.incoming=Some(Incoming{text:s,version:self.version,header});self.received+=1;}}
  }if remote_change{self.remote_revision+=1;}Ok(replies)
 }
 pub fn receive(&mut self,data:&[u8])->Vec<Vec<u8>>{self.expire();if !self.listening(){return vec![];}match self.receive_inner(data){Ok(v)=>v,Err(_)=>{self.rejected+=1;self.incoming=None;self.assembly=Default::default();self.rich=Default::default();vec![]}}}
}
// Subscribe immediately after command_for_target under the same clipboard lock.
// Poll cancellation before every packet, including when transport capacity and
// revocation become ready together. Already submitted bytes cannot be recalled.
#[cfg(any(test,target_env="ohos"))]
pub async fn send_packets<F,Fut>(
    packets:Vec<(usize,Vec<u8>)>, mut generation:tokio::sync::watch::Receiver<()>, mut send:F,
)->usize
where F:FnMut(usize,Vec<u8>)->Fut, Fut:std::future::Future<Output=bool> {
    let mut sent=0;
    for (channel,data) in packets {
        tokio::select! {
            biased;
            _=generation.changed()=>break,
            result=tokio::time::timeout(Duration::from_secs(2),async{send(channel,data).await})=>{
                if !matches!(result,Ok(true)){break}
                sent+=1;
            }
        }
    }
    sent
}
#[cfg(test)]mod tests{
 use super::*;
 #[test]
 fn revoke_before_first_poll_never_starts_transport(){
   let mut c=Clipboard::default();
   let (_,packets)=c.command(&json!({"action":"send","text":"queued"})).unwrap();
   let generation=c.reply_generation();
   c.disable();
   let rt=tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
   assert_eq!(rt.block_on(send_packets(packets,generation,|_,_|async{panic!("revoked send was polled")})),0);
 }
 #[tokio::test]
 async fn revocation_wins_while_control_or_text_is_blocked(){
   for mac in [false,true] {
     for blocked in [0,1] {
       let mut c=Clipboard::default();
       let (_,packets)=c.command_for_target(&json!({"action":"send","text":"queued"}),mac).unwrap();
       let generation=c.reply_generation();
       let started=tokio::sync::Notify::new();
       let resume=tokio::sync::Notify::new();
       let attempts=std::cell::RefCell::new(Vec::new());
       let delivered=std::cell::RefCell::new(Vec::new());
       let sending=send_packets(packets,generation,|channel,_|{
         let (attempts,delivered,started,resume)=(&attempts,&delivered,&started,&resume);
         async move {
           attempts.borrow_mut().push(channel);
           if channel==blocked {started.notify_one();resume.notified().await;}
           delivered.borrow_mut().push(channel);
           true
         }
       });
       let revoke=async {
         started.notified().await;
         assert!(c.revoke(1));
         resume.notify_one();
       };
       let (sent,())=tokio::join!(sending,revoke);
       assert_eq!(sent,blocked);
       assert_eq!(attempts.into_inner(),(0..=blocked).collect::<Vec<_>>());
       assert_eq!(delivered.into_inner(),(0..blocked).collect::<Vec<_>>());
       assert_eq!(c.snapshot()["listening"],false);
     }
   }
 }
 #[test]
 fn revoke_invalidates_block_replies_and_old_offers_across_generations(){
   let mut c=Clipboard::default();
   let (_,packets)=c.command_for_target(&json!({"action":"send","text":"first"}),true).unwrap();
   let mut host=rich::State::default();
   let asked=host.request(field(&packets[1].1,21).unwrap(),&mut||42).unwrap();
   let ask=crate::wire::envelope(43,21,&asked.messages[1].1);
   assert_eq!(c.receive(&ask).len(),2);
   let generation=c.reply_generation();
   assert!(!generation.has_changed().unwrap());
   assert!(c.current(Some(0)));
   assert!(c.revoke(2));
   assert!(!c.current(Some(0)) && !c.current(None));
   assert!(!c.revoke(1));
   assert!(c.current(Some(2)));
   assert!(generation.has_changed().unwrap());
   assert!(c.receive(&ask).is_empty());
   c.command(&json!({"action":"listen"})).unwrap();
   assert_eq!(c.receive(&ask).len(),1); // refusal only, no block
   let next=c.reply_generation();
   assert!(!next.has_changed().unwrap());
   assert!(generation.has_changed().unwrap());
 }
 #[test]
 fn upgrading_live_manual_window_keeps_unread_text_and_its_version(){
   let mut c=Clipboard::default();
   c.command(&json!({"action":"listen"})).unwrap();
   c.receive(&crate::wire::envelope(42,21,&text::text_request(42,"in flight")));
   let before=c.snapshot();
   assert_eq!(before["persistent"],false);
   assert_eq!(before["incomingAvailable"],true);
   for persistent in [true,false,true] {
    let (status,_)=c.command(&json!({"action":"listen","persistent":persistent})).unwrap();
    assert_eq!(status["persistent"],true);
    assert_eq!(status["incomingVersion"],before["incomingVersion"]);
    assert_eq!(c.command(&json!({"action":"peek"})).unwrap().0["text"],"in flight");
   }
   c.command(&json!({"action":"disable"})).unwrap();
   assert_eq!(c.snapshot()["incomingAvailable"],false);
 }
 #[test]
 fn newest_text_supersedes_previous_applied_and_sent_hashes(){
   for mac in [true,false]{
    let mut c=Clipboard::default();
    let send=|c:&mut Clipboard,s:&str|{
     let (r,p)=c.command_for_target(&json!({"action":"send","text":s}),mac).unwrap();
     assert!(!p.is_empty());
     c.mark_sent(r["seq"].as_u64().unwrap(),true);
    };
    let incoming=|c:&mut Clipboard,s:&str|{
     c.receive(&crate::wire::envelope(42,21,&text::text_request(42,s)));
     let (peek,_)=c.command(&json!({"action":"peek"})).unwrap();
     assert_eq!(peek["text"],s);
     c.command(&json!({"action":"applied","version":peek["version"]})).unwrap();
    };
    send(&mut c,"A");incoming(&mut c,"B");send(&mut c,"A");
    incoming(&mut c,"B");send(&mut c,"A");incoming(&mut c,"B");
    let (duplicate,p)=c.command_for_target(&json!({"action":"send","text":"B"}),mac).unwrap();
    assert_eq!(duplicate["deduplicated"],true);assert!(p.is_empty());
   }
 }
 #[test]fn disabled_never_collects_or_replies(){let mut c=Clipboard::default();let msg=crate::wire::envelope(1,21,&text::text_request(1,"private"));assert!(c.receive(&msg).is_empty());assert_eq!(c.snapshot()["incomingAvailable"],false);}
 #[test]fn windows_outbound_uses_only_case10_not_rich_offer(){let mut c=Clipboard::default();let(r,p)=c.command(&json!({"action":"send","text":"中文\nEnglish"})).unwrap();assert!(r["remoteAck"].is_null());assert_eq!(r["richOffer"],false);assert_eq!(p.len(),2);assert_eq!(p[1].0,1);let rpc=field(&p[1].1,21).unwrap();assert_eq!(text::read_text_request(rpc).unwrap().unwrap().1,"中文\nEnglish");assert!(field(rpc,9).is_none());c.mark_sent(r["seq"].as_u64().unwrap(),true);assert_eq!(c.snapshot()["localMessageSent"],true);assert!(c.snapshot()["remoteAck"].is_null());}
 #[test]
 fn bound_mac_auto_and_manual_sends_use_only_rich_text() {
    for event in [json!({"action":"send","text":"Mac"}),json!({"action":"send","text":"Mac","force":true,"richOffer":false}),json!({"action":"send","text":"Mac","richOffer":true})] {
        for mac in [false,true] {
            let mut c=Clipboard::default();
            let (reply,packets)=c.command_for_target(&event,mac).unwrap();
            assert_eq!(reply["richOffer"],mac);
            assert_eq!(packets.len(),2);
            let rpc=field(&packets[1].1,21).unwrap();
            assert_eq!(field(rpc,9).is_some(),mac);
            assert_eq!(field(rpc,10).is_some(),!mac);
            if mac { assert_eq!(rich::format_ids(rpc),vec![13,0]); }
        }
    }
 }
 #[test]fn mac_outbound_offers_rich_and_completes_ask(){let mut c=Clipboard::default();let(r,p)=c.command_for_target(&json!({"action":"send","text":"中文\nEnglish","richOffer":true}),true).unwrap();assert_eq!(r["richOffer"],true);assert_eq!(p.len(),2);assert_eq!(p[1].0,1);let offer_rpc=field(&p[1].1,21).unwrap();assert_eq!(rich::format_ids(offer_rpc),vec![13,0]);assert!(text::read_text_request(offer_rpc).unwrap().is_none());let mut mac_host=rich::State::default();let mut hid=100;let asked=mac_host.request(offer_rpc,&mut||{hid+=1;hid}).unwrap();assert_eq!(asked.messages.len(),2);let ask_env=crate::wire::envelope(501,asked.messages[1].0,&asked.messages[1].1);let replies=c.receive(&ask_env);assert_eq!(replies.len(),2);let confirm_rpc=field(&replies[0],22).unwrap();let block_rpc=field(&replies[1],21).unwrap();assert_eq!(mac_host.response(confirm_rpc).unwrap(),None);assert_eq!(mac_host.request(block_rpc,&mut||{hid+=1;hid}).unwrap().text.as_deref(),Some("中文\nEnglish"));}
 #[test]fn incoming_ack_waits_for_native_pasteboard_commit(){let mut c=Clipboard::default();c.command(&json!({"action":"listen"})).unwrap();let msg=crate::wire::envelope(1,21,&text::text_request(88,"多行\ntext"));assert!(c.receive(&msg).is_empty());let (peek,_)=c.command(&json!({"action":"peek"})).unwrap();assert_eq!(peek["text"],"多行\ntext");assert!(c.command(&json!({"action":"applied","version":0})).is_err());let (_,replies)=c.command(&json!({"action":"applied","version":peek["version"]})).unwrap();assert_eq!(replies.len(),1);assert_eq!(c.snapshot()["incomingAvailable"],false);assert!(c.receive(&msg).is_empty());}
 #[test]fn no_payload_in_status_and_no_echo_loop(){let mut c=Clipboard::default();c.command(&json!({"action":"listen"})).unwrap();let msg=crate::wire::envelope(1,21,&text::text_request(1,"sensitive-value"));c.receive(&msg);assert!(!c.snapshot().to_string().contains("sensitive-value"));let(peek,_)=c.command(&json!({"action":"peek"})).unwrap();c.command(&json!({"action":"applied","version":peek["version"]})).unwrap();let(r,p)=c.command(&json!({"action":"send","text":"sensitive-value"})).unwrap();assert_eq!(r["deduplicated"],true);assert!(p.is_empty());}
  #[test]fn utf8_byte_limit_nul_and_window_expiry(){let mut c=Clipboard::default();assert!(c.command(&json!({"action":"send","text":"中".repeat(MAX_TEXT/3+1)})).is_err());assert!(c.command(&json!({"action":"send","text":"a\0b"})).is_err());c.command(&json!({"action":"listen"})).unwrap();c.window=Some(Instant::now()-Duration::from_secs(1));assert_eq!(c.snapshot()["listening"],false);}
 #[test]fn persistent_listen_survives_expiry_and_disable_closes(){let mut c=Clipboard::default();let(r,_)=c.command(&json!({"action":"listen","persistent":true})).unwrap();assert_eq!(r["listening"],true);assert_eq!(r["persistent"],true);c.window=Some(Instant::now()-Duration::from_secs(1));assert_eq!(c.snapshot()["listening"],true);let msg=crate::wire::envelope(1,21,&text::text_request(1,"persist"));c.receive(&msg);assert_eq!(c.snapshot()["incomingAvailable"],true);let(r2,_)=c.command(&json!({"action":"disable"})).unwrap();assert_eq!(r2["listening"],false);assert_eq!(r2["persistent"],false);assert!(c.receive(&msg).is_empty());}
 #[test]fn remote_changes_bump_revision_and_empty_text_keeps_local_pasteboard(){let mut c=Clipboard::default();c.command(&json!({"action":"listen"})).unwrap();let before=c.snapshot()["remoteRevision"].as_u64().unwrap();assert!(c.receive(&crate::wire::envelope(1,17,&text::encode(1,"",false))).is_empty());let snap=c.snapshot();assert_eq!(snap["remoteRevision"].as_u64().unwrap(),before+1);assert_eq!(snap["incomingAvailable"],false);assert!(c.receive(&crate::wire::envelope(2,17,&text::encode(2,"remote",false))).is_empty());let snap=c.snapshot();assert_eq!(snap["remoteRevision"].as_u64().unwrap(),before+2);assert_eq!(snap["incomingAvailable"],true);}
 }
