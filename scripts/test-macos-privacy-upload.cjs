'use strict';
// Node 24, no device, account or network. Execute the picker, guards, HTTP flow and panel.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {stripTypeScriptTypes}=require('node:module');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const read=name=>fs.readFileSync(path.join(__dirname,'../entry/src/main/ets/pages',name),'utf8')
  .replace(/\r/g,'').replace(/^(import |export \{).*$/gm,'').replace(/^export /gm,'');
const part=(src,start,end)=>{
  const i=src.indexOf(start),j=src.indexOf(end,i+1);
  assert.ok(i>=0&&j>i,start);
  return src.slice(i,j);
};
const clientSrc=read('SessionClient.ets');
const clientMethods=['get ownedMacToolsAllowed()','private get dataOnly()','get generation()'].map(key=>
  clientSrc.split('\n').find(line=>line.includes(key))).join('\n')+'\n'+
  part(clientSrc,'  windowsUnlockAllowed()', '  async windowsUnlock(');
const panelMethods=part(read('RemoteOperationsPanel.ets'),'  private privacyRevision:', '  aboutToAppear()');
const loader=['WallpaperPolicy.ts','PrivacyPresets.ets','PrivacyImagePicker.ets','PrivacyWallpapers.ets'].map(read).join('\n');
const run=(src,env)=>vm.runInNewContext(stripTypeScriptTypes(src),env);
const device='d'.repeat(64), object='https://nrd-ugc.fp.ps.netease.com/file/upload_1';
const upload='https://nrd-ugc.fp.ps.netease.com/upload';
const png=[137,80,78,71,13,10,26,10],jpg=[255,216,255,224];
const apiMethods={upload_ticket:'GET',bind_custom:'POST',select:'PUT',list:'GET'};
const secret='private-local-name';
const sensitive=/private-local-name|fixture-ticket|fixture-account|Authorization|Cookie|file:\/\//;
function harness(cfg={}){
  const calls=[],sent=[],applied=[],released=[],picked=[];
  const client={activeSlot:()=>0,view:{loggedIn:true,wallpaperAccountKey:'owner',suspended:false}};
  const session=run('new class { '+clientMethods+' }()', {client,invoke:async raw=>{
    const cmd=JSON.parse(raw);
    calls.push(cmd);
    if(cmd.action==='check_upload')return JSON.stringify({allowed:!cfg.revoke});
    return JSON.stringify({request:{url:cmd.action,method:apiMethods[cmd.action],body:cmd.imageUrl||cmd.selectedType,
      headers:{Authorization:'fixture-account',Cookie:'fixture-account'}}});
  }});
  Object.assign(session,{epoch:4,peerGeneration:22,macTarget:true,macTools:true,selected:device,detailOwner:0,
    controlOpen:true,controlEcho:true,busy:true,windowActive:true,foreground:true,chain:Promise.resolve(),...cfg.room});
  const bytes=new Uint8Array(cfg.size??32);
  if(bytes.length>=8)bytes.set(cfg.magic??png);
  const picker={DocumentSelectOptions:class {},DocumentViewPicker:class {
    async select(opts){picked.push(opts);cfg.afterPick?.(session,client);return cfg.cancel?[]:['file:///'+secret+'.jpg'];}
  }};
  const fileIo={OpenMode:{READ_ONLY:0},open:async()=>({fd:7}),stat:async()=>({size:bytes.length,isFile:()=>true}),
    read:async(fd,data)=>{new Uint8Array(data).set(bytes);return bytes.length-(cfg.short?1:0);},
    close:async()=>released.push('file')};
  const image={createImageSource:()=>({
    getImageInfo:async()=>({size:{width:cfg.width??1920,height:cfg.height??1080}}),
    createPixelMap:async()=>{if(cfg.corrupt)throw Error(secret);return {release:async()=>released.push('pixel')};},
    release:async()=>released.push('image')
  })};
  const http={RequestMethod:{POST:'POST',PUT:'PUT',GET:'GET'},HttpDataType:{STRING:'string'},createHttp:()=>({
    request:async(url,opts)=>{
      const stage=url===upload?'bytes':url===object+'/review_status'?'review':url;
      sent.push({stage,...opts});
      cfg.afterRequest?.(stage,session,client);
      if(cfg.throwAt===stage)throw Error(secret+' Authorization fixture-account');
      const replies={
        upload_ticket:{code:0,data:{token:'fixture-ticket',req_url:upload,max_size:2097152,...cfg.ticket}},
        bytes:{url:object,fsize:bytes.length,...cfg.file},
        review:{review_status:cfg.review??0},
        bind_custom:{code:0},select:{code:0},
        list:{code:0,data:{selected_type:'custom',custom_image:cfg.readback??object,preset_config:[{preset_id:'8'}]}}
      };
      const result=cfg.deny===stage?{code:503,message:secret}:replies[stage];
      return {responseCode:cfg.httpError===stage?403:200,result:JSON.stringify(result)};
    },destroy(){released.push('http');}
  })};
  const api=run(loader+'\n({uploadPrivacyWallpaper,privacyWallpaperApi})',
    {session,http,picker,fileIo,image,setTimeout:f=>f(),Uint8Array,ArrayBuffer});
  const panel=run('new class { '+panelMethods+' }()',api);
  Object.assign(panel,{route:'privacy',macTarget:true,deviceKey:device,securityReady:true,ownedFilesAvailable:true,
    privacySupport:1,privacyChoices:[{key:'old',selected:true}],getUIContext:()=>({getHostContext:()=>({})}),
    onPrivacy:(...args)=>applied.push(args),...cfg.panel});
  const execute=async()=>{
    await panel.choosePrivacyImage();
    assert.equal(session.busy,true);
    assert.ok(!panel.privacyLoading);
    assert.doesNotMatch(panel.privacyWallpaperHint||'',sensitive);
    assert.doesNotMatch(JSON.stringify(calls),sensitive);
    return panel.privacyWallpaperHint||'';
  };
  return {execute,api,session,panel,calls,sent,applied,picked,released,bytes};
}

test('Mac picks exactly one actual JPG/PNG, uploads raw bytes, binds, auto-selects and verifies refreshed choice',async()=>{
  for(const [magic,mime] of [[png,'image/png'],[jpg,'image/jpeg']]){
    const h=harness({magic,size:2097152});
    assert.match(await h.execute(),/已保存并选中/);
    assert.equal(h.picked[0].maxSelectNumber,1);
    assert.match(h.picked[0].fileSuffixFilters[0],/\.jpg,\.jpeg,\.png/);
    assert.deepEqual(h.calls.map(c=>c.action),['upload_ticket','check_upload','bind_custom','select','list']);
    assert.ok(h.calls.every(c=>c.roomGeneration===22&&c.deviceKey===device));
    assert.deepEqual(h.calls[0].upload,{width:1920,height:1080,size:2097152,mime});
    assert.equal(h.calls[2].imageUrl,object);
    assert.equal(h.calls[3].selectedType,'custom');
    assert.equal(h.calls[3].presetId,'');
    assert.deepEqual(h.sent.map(r=>r.method),['GET','POST','GET','POST','PUT','GET']);
    assert.deepEqual(new Uint8Array(h.sent[1].extraData),h.bytes);
    assert.deepEqual({...h.sent[1].header},{Authorization:'fixture-ticket','Content-Type':mime});
    assert.deepEqual({...h.sent[2].header},{});
    assert.ok(h.sent.every(r=>r.maxRedirects===0&&!r.usingCache));
    assert.deepEqual(h.released.slice(0,3),['pixel','image','file']);
    assert.equal(h.released.filter(x=>x==='http').length,6);
    assert.equal(h.panel.privacyChoices[1].selected,true);
    assert.equal(h.panel.privacyChoices[1].url,object);
    assert.deepEqual(h.applied,[[2,true]]);
  }
});

test('invalid, empty, oversized, truncated and corrupt files never reach the bridge or HTTP',async()=>{
  for(const [cfg,reason] of [[{cancel:true},/取消/],[{size:0},/为空/],[{size:2097153},/2 MB/],
    [{magic:[82,73,70,70,0,0,0,0,87,69,66,80]},/不支持/],[{corrupt:true},/解码/],
    [{short:true},/不完整/],[{width:1919},/1920/],[{height:1079},/1080/],[{width:8193},/超限/],
    [{width:4096,height:4097},/超限/]]){
    const h=harness(cfg);
    assert.match(await h.execute(),reason);
    assert.equal(h.calls.length+h.sent.length+h.applied.length,0);
    assert.equal(h.panel.privacyChoices[0].key,'old');
    if(!cfg.cancel)assert.ok(h.released.includes('file'));
  }
});

test('assist, watch, view-only, non-desktop and stale picker returns cannot start uploading',async()=>{
  for(const room of [{selected:'assistance'},{assistancePending:true},{watch:true},{detailOwner:1},{macTools:false},
    {foreground:false},{windowActive:false},{controlEcho:false},{closing:true},{catalogOnly:true},{filesOnly:true},
    {lockOnly:true},{peerGeneration:0},{macTarget:false}]){
    const h=harness({room});await h.execute();
    assert.equal(h.picked.length+h.calls.length+h.sent.length,0);
  }
  for(const panel of [{watch:true},{viewOnly:true},{deviceKey:'assistance'},{ownedFilesAvailable:false},{macTarget:false}]){
    const h=harness({panel});await h.execute();
    assert.equal(h.picked.length+h.calls.length+h.sent.length,0);
  }
  for(const afterPick of [s=>s.watch=true,s=>s.peerGeneration++,s=>s.epoch++,s=>s.selected='e'.repeat(64),
    (s,c)=>c.view.wallpaperAccountKey='other',(s,c)=>c.view.suspended=true]){
    const h=harness({afterPick});await h.execute();
    assert.equal(h.calls.length+h.sent.length,0);
  }
});

test('ticket and peer revalidation refuse unsafe destinations and service limits without sending bytes',async()=>{
  for(const cfg of [{revoke:true},{ticket:{max_size:31}},{ticket:{token:'bad\r\nheader'}},
    {ticket:{req_url:'https://nrd-ugc.fp.ps.netease.com.invalid/upload'}},{ticket:{req_url:'http://nrd-ugc.fp.ps.netease.com/upload'}},
    {afterRequest:(stage,s)=>{if(stage==='upload_ticket')s.watch=true;}}]){
    const h=harness(cfg);
    assert.ok(await h.execute());
    assert.deepEqual(h.sent.map(x=>x.stage),['upload_ticket']);
    assert.equal(h.applied.length,0);
  }
});

test('upload, moderation, bind, PUT and readback failures never claim success or interrupt desktop',async()=>{
  for(const [cfg,expected] of [[{throwAt:'bytes'},/上传失败/],[{httpError:'bytes'},/上传失败/],
    [{file:{url:'file:///private-local-name'}},/上传失败/],[{file:{fsize:31}},/上传失败/],[{file:{code:1}},/上传失败/],
    [{review:3},/未通过审核/],[{review:1},/审核尚未/],[{deny:'bind_custom'},/未接受新壁纸/],
    [{deny:'select'},/未接受应用/],[{deny:'list'},/尚未确认/],[{readback:object+'old'},/尚未确认/]]){
    const h=harness(cfg);
    assert.match(await h.execute(),expected);
    assert.equal(h.applied.length,0);
    if(!cfg.deny&&!cfg.readback)assert.ok(!h.calls.some(c=>c.action==='bind_custom'));
    if(cfg.deny==='bind_custom')assert.ok(!h.calls.some(c=>c.action==='select'));
    if(cfg.deny==='select')assert.equal(h.calls.at(-1).action,'list');
    if(!cfg.readback&&cfg.deny!=='select')assert.equal(h.panel.privacyChoices[0].key,'old');
    if(cfg.review===1)assert.equal(h.sent.filter(r=>r.stage==='review').length,5);
    if(cfg.deny!=='select')assert.equal((await h.api.privacyWallpaperApi('select',{type:'preset',presetId:'8'})).saved,true);
  }
});

test('revocation after upload or binding stops follow-up requests, unsupported Mac keeps the saved choice',async()=>{
  for(const stage of ['bytes','review','bind_custom','select','list']){
    const h=harness({afterRequest:(name,s)=>{if(stage===name)s.peerGeneration++;}});
    await h.execute();
    assert.equal(h.sent.at(-1).stage,stage);
    assert.equal(h.applied.length,0);
    assert.equal(h.panel.privacyChoices[0].key,'old');
  }
  const h=harness({panel:{privacySupport:0}});
  assert.match(await h.execute(),/已选中.*暂未确认/);
  assert.equal(h.applied.length,0);
});

test('Windows still lists and selects server presets and saved custom pictures without Mac commands',async()=>{
  const h=harness({room:{macTarget:false}});
  const list=await h.api.privacyWallpaperApi('list');
  for(const choice of list.choices)assert.equal((await h.api.privacyWallpaperApi('select',choice)).saved,true);
  for(const action of ['upload_ticket','bind_custom','check_upload']){
    assert.ok(JSON.parse(await h.session.privacyWallpaperRequest(action)).error);
  }
  assert.deepEqual(h.sent.map(x=>x.method),['GET','PUT','PUT']);
  assert.ok(h.calls.every(x=>x.roomGeneration===undefined));
  assert.equal(h.picked.length,0);
});

test('an active Mac refreshes immediately, while first activation requires consent in the same room',async()=>{
  const methods=part(read('RemoteDesktop.ets'),'  private requestPrivacy(', '  private restoreRememberedPrivacy(');
  for(const mode of ['active','refused','inactive','replaced','watch']){
    const h=harness(),events=[],dialogs=[],saved=[];
    const center={apply:async request=>{events.push(request);return mode!=='refused';}};
    const ui=run('new class { '+methods+' }()', {session:h.session,center});
    h.session.windowFocused=true;
    Object.assign(ui,{centerView:{privacySupport:1,privacyCurrent:['active','refused'].includes(mode)?2:1},
      privacyRequestId:0,securityReady:()=>true,safeReset(){},showDialog:d=>dialogs.push(d),
      preferences:{saveDevicePrivacy:async(k,v)=>{saved.push(v);return true;}}});
    h.panel.onPrivacy=(...args)=>ui.requestPrivacy(...args);
    await h.execute();
    if(mode==='active'||mode==='refused'){
      assert.equal(dialogs.length+saved.length,0);
      assert.match(ui.privacyRecall,mode==='active'?/已请求更新壁纸/:/未确认壁纸更新/);
    }else{
      assert.equal(dialogs.length,1);
      assert.equal(events.length,0);
      if(mode==='replaced')h.session.peerGeneration++;
      if(mode==='watch')h.session.watch=true;
      await dialogs[0].buttons[1].action();
      assert.deepEqual(saved,mode==='inactive'?[2]:[]);
    }
    assert.deepEqual(events.map(e=>[e.kind,e.value,e.confirmed]),
      mode==='replaced'||mode==='watch'?[]:[['privacy',2,true]]);
    assert.equal(h.session.busy,true);
  }
});
