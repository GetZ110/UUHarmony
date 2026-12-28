'use strict';
// Verify the real ArkTS guard/dispatch methods without a live room or native bridge.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {stripTypeScriptTypes}=require('node:module');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const pages=path.join(__dirname,'../entry/src/main/ets/pages');
const read=name=>fs.readFileSync(path.join(pages,name+'.ets'),'utf8')
  .replace(/\r/g,'').replace(/^(import |export \{).*$/gm,'').replace(/^export /gm,'');
const slice=(src,start,end)=>{
  const a=src.indexOf(start),b=src.indexOf(end,a+1);
  assert.ok(a>=0&&b>a,start);
  return src.slice(a,b);
};
const run=(src,env)=>vm.runInNewContext(stripTypeScriptTypes(src),env);
const device='a'.repeat(64);
const client=read('SessionClient');

function makeSession(overrides={},responder=async()=>({})){
  const calls=[];
  const lines=client.split('\n');
  const ownedLine=lines.find(l=>l.includes('get ownedMacToolsAllowed()'));
  const dataOnlyLine=lines.find(l=>l.includes('private get dataOnly()'));
  const methods=ownedLine+'\n'+dataOnlyLine+'\n'+slice(client,'  windowsUnlockAllowed()','  async windowsUnlock(')+
    slice(client,'  macUnlockAllowed()', '\n  filesOnly:boolean')+
    slice(client,'  private inputPending:number=', '  private ws:webSocket');
  const auth={activeSlot:()=>0,view:{wallpaperAccountKey:'acct',loggedIn:true,devices:[{key:device,fields:{platform:4,status:'CONNECTED'}}]}};
  const s=run('new class { '+methods+' }()',{
    client:auth,hilog:{info(){}},
    windowsUnlockStatus:async()=>{calls.push(['windows','status']);return JSON.stringify(responder('windows','status'));},
    windowsUnlockEnroll:async p=>{calls.push(['windows','enroll',p]);return JSON.stringify(responder('windows','enroll'));},
    windowsUnlockSetEnabled:async e=>{calls.push(['windows','enable',e]);return JSON.stringify(responder('windows','enable'));},
    windowsUnlockDelete:async()=>{calls.push(['windows','delete']);return JSON.stringify(responder('windows','delete'));},
    windowsUnlockUse:async()=>{calls.push(['windows','use']);return JSON.stringify(responder('windows','use'));},
    macUnlockStatus:async(slot,room)=>{calls.push(['mac','status',slot,room]);return JSON.stringify(await responder('mac','status'));},
    macUnlockEnroll:async p=>{calls.push(['mac','enroll',p]);return JSON.stringify(responder('mac','enroll'));},
    macUnlockSetEnabled:async e=>{calls.push(['mac','enable',e]);return JSON.stringify(responder('mac','enable'));},
    macUnlockDelete:async()=>{calls.push(['mac','delete']);return JSON.stringify(responder('mac','delete'));},
    macUnlockUse:async()=>{calls.push(['mac','use']);return JSON.stringify(responder('mac','use'));},
  });
  Object.assign(s,{unlockSlot:0,unlockDevice:device,macTarget:true,macTools:true,watch:false,detailOwner:0,assistancePending:false,selected:device,
    foreground:true,windowActive:true,busy:true,closing:false,controlOpen:true,controlEcho:true,filesOnly:false,catalogOnly:false,
    lockOnly:false,terminalOnly:false,portMappingOptions:undefined,peerGeneration:11,epoch:5,chain:Promise.resolve()},overrides);
  return {session:s,calls,auth};
}

test('Mac unlock only opens for owned desktop Mac; assistance, watch and Windows use their own gates',async()=>{
  for(const change of [
    {}, {macTarget:false}, {watch:true}, {macTools:false}, {detailOwner:2},
    {assistancePending:true}, {selected:'assistance'}, {selected:'bad-key'},
    {unlockDevice:'b'.repeat(64)}, {lockOnly:true}, {portMappingOptions:{}}, {filesOnly:true}, {catalogOnly:true}, {terminalOnly:true}, {peerGeneration:0},
    {foreground:false}, {controlEcho:false}
  ]){
    const {session}=makeSession(change);
    const allowed=Object.keys(change).length===0;
    assert.equal(session.macUnlockAllowed(),allowed,JSON.stringify(change));
    if(session.macTarget) assert.equal(session.windowsUnlockAllowed(),false,'Windows unlock never opens on a Mac session');
    const r=await session.macUnlock('status');
    if(allowed) assert.notEqual(r.error,'session_unavailable');
    else assert.equal(r.error,'session_unavailable');
  }
  // Windows behavior unchanged: windowsUnlockAllowed only for non-Mac.
  const win=makeSession({macTarget:false,macTools:false,selected:device}).session;
  assert.equal(win.windowsUnlockAllowed(),true);
  assert.equal(win.macUnlockAllowed(),false);
  await win.windowsUnlock('status');
});

test('Mac vault binds the active slot and live room even when ownership changes in the queue',async()=>{
  for(const mutate of [
    ({auth})=>{auth.activeSlot=()=>1;},
    ({auth})=>{auth.view.devices[0].fields.platform=1;},
    ({auth})=>{auth.view.devices[0].fields.status='DISCONNECTED';},
    ({auth})=>{auth.view.suspended=true;},
    ({session})=>{session.peerGeneration++;},
    ({session})=>{session.watch=true;},
    ({session})=>{session.filesOnly=true;},
    ({session})=>{session.selected='assistance';},
  ]){
    const sample=makeSession();
    const pending=sample.session.macUnlock('use');
    mutate(sample);
    assert.equal((await pending).error,'session_changed');
    assert.equal(sample.calls.length,0);
  }
  const live=makeSession();await live.session.macUnlock('status');
  assert.deepEqual(live.calls,[['mac','status',0,11]]);
});

test('a stalled Mac status read cannot delay peer_input or release_all, and stale replies are discarded',async()=>{
  let resolveStatus;
  const stalled=new Promise(resolve=>{resolveStatus=resolve;});
  const sent=[];
  const {session,calls}=makeSession({
    peer:true,firstFrame:true,cancelSettingsNow(){},
    async peerCommand(command){sent.push(command.op);return {};},
  },()=>stalled);
  const status=session.macUnlock('status');
  await new Promise(setImmediate);
  assert.equal(calls.length,1);
  assert.equal(session.sendInput([{action:'kbd_press',key:91}]),true);
  await new Promise(setImmediate);
  session.releaseInputs();
  await new Promise(setImmediate);
  assert.deepEqual(sent,['peer_input','peer_release_all']);
  assert.equal(session.unlockPending,true);
  session.peerGeneration++;
  resolveStatus({available:true,enabled:true,enrolled:true});
  assert.equal((await status).error,'session_changed');
  assert.equal(session.unlockPending,false);
});

test('every libs3c API is registered exactly once and each registration uses the complete array',()=>{
  const native=name=>fs.readFileSync(path.join(pages,'../../cpp',name),'utf8');
  const declared=[...native('types/libs3c/index.d.ts').matchAll(/export const (\w+):/g)].map(m=>m[1]);
  const names=[];
  for(const file of ['napi_init.cpp','video.cpp','native_audio.cpp']){
    const cpp=native(file);
    const arrays=[...cpp.matchAll(/napi_property_descriptor\s+(\w+)\[\]\s*=\s*\{([\s\S]*?)\};/g)];
    assert.equal(arrays.length,file==='napi_init.cpp'?2:1);
    for(const [,array,body] of arrays){
      assert.ok(cpp.replace(/\s/g,'').includes('napi_define_properties(env,exports,sizeof('+array+')/sizeof('+array+'[0]),'+array+')'));
      names.push(...Array.from(body.matchAll(/\{\s*"(\w+)"\s*,\s*nullptr\s*,\s*\w+/g),m=>m[1]));
    }
  }
  assert.equal(names.length,34);
  assert.equal(new Set(names).size,names.length);
  assert.deepEqual(names.sort(),declared.sort());
  assert.match(native('napi_init.cpp'),/S4VideoExports\(env,exports\);InitAdvancedAudio\(env,exports\)/);
});

test('native Mac status binds in the worker outside the shared input gate and keeps vault serialization',()=>{
  const cpp=fs.readFileSync(path.join(pages,'../../cpp/napi_init.cpp'),'utf8');
  const worker=slice(cpp,'void Execute(napi_env','void Complete(');
  const status=slice(worker,'if (w->vault == kMacStatus)', 'std::lock_guard<std::mutex> lock(gate)');
  assert.match(worker,/vaultLock\(macVault,[\s\S]+vaultLock\.lock\(\)/);
  assert.match(status,/s5_mac_unlock_binding\(.+w->account, w->room\)/);
  assert.match(status,/ExecuteVault\(w\);\s+return;/);
  assert.doesNotMatch(status,/accounts\[|s3a_call\(/);
  const bridge=slice(cpp,'napi_value VaultInvoke(', 'void Cleanup(');
  assert.match(bridge,/if \(w->vault != kMacStatus\) \{\s+std::lock_guard<std::mutex> lock\(gate\)/);
});

test('Mac vault methods use only macUnlock* native functions and never Windows aliases',async()=>{
  let useCount=0;
  const {session,calls}=makeSession({},(scope,action)=>({available:true,enrolled:action==='status',enabled:false,ok:scope==='mac',echoed:action==='enroll'}));
  await session.macUnlock('status');
  await session.macUnlock('enroll','Top-Secret-Mac-Pw');
  await session.macUnlock('enable');
  await session.macUnlock('disable');
  await session.macUnlock('delete');
  // session.windowsUnlock is untouched and rejected on Mac target.
  await session.windowsUnlock('status');
  assert.ok(calls.every(c=>c[0]==='mac'),'only mac namespace called: '+JSON.stringify(calls));
  const text=JSON.stringify(calls.filter(c=>c[1]!=='enroll'));
  assert.ok(!text.includes('Top-Secret-Mac-Pw'),'password never retained in status/toggle payloads');
  // No password or host body appears in errors when native bridge rejects.
  const failing=makeSession({},()=>{throw new Error('Top-Secret-Mac-Pw raw stack');});
  const err=await failing.session.macUnlock('status');
  assert.deepEqual(JSON.parse(JSON.stringify(err)),{error:'secure_storage_or_bridge_unavailable'});
  assert.ok(!JSON.stringify(err).includes('Top-Secret-Mac-Pw'));
  const useSess=makeSession({},()=>({ok:true,sent:true,pendingConfirmation:true,password:'should-not-be-trusted'})).session;
  const useReply=await useSess.macUnlock('use');
  assert.equal(useReply.sent,true);
  assert.equal(useReply.password,undefined);
  // Native never returns password; ETS UI only renders fixed text (verified below).
});

test('RemoteDesktop Mac unlock feedback is non-fatal Chinese, capped and does not expose secrets',async()=>{
  const rd=read('RemoteDesktop');
  const methods=slice(rd,'  private refreshUnlockEntry()', '  private async refreshWindowsUnlock(');
  const secret='SuperSecretPassword123';
  let bridgeReply={ok:false,sent:false,error:'unlock_send_failed',detail:secret};
  const toasts=[];
  const session={
    macTarget:true,generation:3,selected:device,visible:true,exitPending:false,exitConfirming:false,
    windowsUnlockAllowed:()=>false,macUnlockAllowed:()=>session._allowed!==false,_allowed:true,
    macUnlock:async(action)=>{session.lastAction=action;return bridgeReply;},
    windowsUnlock:async()=>{throw new Error('Windows vault must not be touched for Mac');}
  };
  const ui=run('new class { constructor(){this.visible=true;this.exitPending=false;this.exitConfirming=false;this.unlockBusy=false;this.unlockTogglePending=false;this.unlockToggleFailure="";this.unlockText="";this.unlockAvailable=false;this.unlockEnrolled=false;this.unlockEnabled=false;this.unlockReenrollmentRequired=false;this.unlockStatusEpoch=-1;this.unlockStatusAt=0;this.unlockAutoEpoch=-1;this.centerView={remoteLockKnown:true,remoteLocked:true,unlockCapabilityKnown:true,autoUnlockSupported:true,macUnlockBlockReason:""};}\n'+methods+' }()',{
    session,Date:{now:()=>Date.now()}
  });
  // Use action surfaces fixed non-secret Chinese text and never closes or changes busy session.
  bridgeReply={ok:false,sent:false,error:'mac_unlock_retry_exhausted'};
  await ui.macUnlockAction('use','');
  assert.match(ui.unlockText,/已停止重试以防账号被锁定/);
  assert.ok(!ui.unlockText.includes(secret));
  bridgeReply={ok:false,sent:false,error:'unlock_send_failed',detail:secret};
  await ui.macUnlockAction('use','');
  assert.match(ui.unlockText,/未能送达 Mac/);
  assert.ok(!ui.unlockText.includes(secret));
  // Success sends on use show login-window delivery pending confirmation, never false unlocked.
  bridgeReply={ok:true,sent:true};
  await ui.macUnlockAction('use','');
  assert.match(ui.unlockText,/已投递到 Mac 登录窗口/);
  assert.ok(!ui.unlockText.includes('已解锁')||!ui.unlockText.includes('电脑报告：已解锁'));
  // Retry cap reached reason in center view also maps to non-fatal Chinese.
  ui.centerView.macUnlockBlockReason='mac_unlock_retry_exhausted';
  bridgeReply={ok:false,sent:false,reason:'mac_gate_blocked'};
  await ui.macUnlockAction('use','');
  assert.match(ui.unlockText,/请在 Mac 本机手动解锁/);
  assert.equal(session.macTarget,true);
  assert.equal(ui.unlockAutoEpoch,3);
  session.lastAction='';
  ui.centerView.macUnlockBlockReason='ready';
  ui.centerView.macUnlockFailureReason='mac_unlock_unconfirmed';
  ui.centerView.macUnlockLastFailure=true;
  ui.centerView.macUnlockAttempts=1;
  bridgeReply={available:true,enrolled:true,enabled:true};
  await ui.refreshMacUnlock();
  assert.equal(session.lastAction,'status');
  assert.match(ui.unlockText,/暂未确认/);
  ui.unlockAutoEpoch=-1;ui.unlockStatusAt=0;
  await ui.refreshMacUnlock();
  assert.equal(session.lastAction,'status','a remounted panel cannot automatically retry');
  ui.centerView.macUnlockAttempts=0;ui.unlockStatusAt=0;
  await ui.refreshMacUnlock();
  assert.equal(session.lastAction,'use');
});

test('Wallpaper authorization stays independent of Mac unlock state and credentials',()=>{
  const {session}=makeSession();
  assert.equal(session.privacyWallpaperAllowed(),true);
  // Disabling/unenrolling Mac unlock does not change wallpaper scope or permission.
  const before=session.privacyWallpaperAllowed();
  const scopeFn=session.macWallpaperScope();
  session._macEnrolled=false;session._macEnabled=false;
  assert.equal(session.privacyWallpaperAllowed(),before);
  assert.equal(typeof scopeFn,'function');
  // Watch revokes wallpaper independently; Windows wallpaper condition still equals windowsUnlockAllowed.
  session.watch=true;
  assert.equal(session.privacyWallpaperAllowed(),false);
  const win=makeSession({macTarget:false}).session;
  assert.equal(win.privacyWallpaperAllowed(),win.windowsUnlockAllowed());
  // Rust session must not read or mutate unlock bindings on privacy_wallpaper_request for Mac.
  const rustSession=fs.readFileSync(path.join(__dirname,'../rust/src/session.rs'),'utf8');
  const wpBranch=rustSession.slice(rustSession.indexOf('"privacy_wallpaper_request"=>{'),rustSession.indexOf('// Foreground account/list refresh'));
  assert.ok(wpBranch.includes('if l.mac_target {')&&!wpBranch.slice(0,wpBranch.indexOf('if !matches!')).includes('l.mac_desktop'));
});

test('Panel renders Mac-specific unlock labels without altering Windows block or privacy controls',()=>{
  const panel=fs.readFileSync(path.join(pages,'RemoteOperationsPanel.ets'),'utf8').replace(/\r/g,'');
  assert.ok(panel.includes("if(this.macTarget&&this.ownedFilesAvailable&&!this.watch&&!this.viewOnly&&this.deviceKey!=='assistance'){"));
  assert.ok(panel.includes("placeholder:'Mac 登录密码'")&&panel.includes("id('macUnlockSave')"));
  assert.ok(panel.includes("if(!this.macTarget){\n        this.section('自动解锁被控端')"));
  // Password input state is cleared on disappear / security loss, never logged.
  assert.ok(panel.includes("aboutToDisappear():void{this.unlockPassword='';this.unlockEditing=false;this.privacyRevision++;}"));
  const block=slice(panel,"this.section('自动解锁被控端')","if(!this.macTarget){");
  assert.ok(!block.includes('windowsUnlock'));
  for(const id of ['macUnlockEnroll','macUnlockDelete','macUnlockToggle','macUnlockNow'])assert.ok(block.includes(id));
  assert.ok(!/hilog[^\n]*unlockPassword/.test(panel));
});

test('NAPI keeps all five core properties and two independently numbered vaults',()=>{
  const cpp=fs.readFileSync(path.join(pages,'../../cpp/napi_init.cpp'),'utf8');
  const types=fs.readFileSync(path.join(pages,'../../cpp/types/libs3c/index.d.ts'),'utf8');
  for(const core of ['invoke','wsCall','revokeClipboard','cancelSettings','cursorState']){
    assert.ok(cpp.includes('{"'+core+'",nullptr,'));
  }
  assert.ok(cpp.includes('sizeof(vault)/sizeof(vault[0])'));
  for(const [domain,offset] of [['windows',1],['mac',11]]){
    for(const [i,op] of ['Enroll','Status','SetEnabled','Delete','Use'].entries()){
      const name=domain+'Unlock'+op;
      assert.ok(types.includes('export const '+name+':'));
      assert.ok(cpp.includes('{"'+name+'",nullptr,VaultInvoke,nullptr,nullptr,nullptr,napi_default,reinterpret_cast<void*>('+(offset+i)+')}'));
    }
    assert.ok(cpp.includes('uus5.'+domain+'.password.v1.'));
  }
});
