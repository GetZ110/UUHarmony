'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {stripTypeScriptTypes} = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/pages', file), 'utf8');
const model = read('AssistFavorites.ts').replace(/^export /gm, '');
const page = read('Assistance.ets');
const methods = (from, until) => page.slice(page.indexOf(from), page.indexOf(until));
const owner = 'a'.repeat(64);
const id = '001002003';
const second = '000000004';
const source = stripTypeScriptTypes(model + `
class Page {
  ${methods('  private activeScope()', '  private editRemark(')}
  ${methods('  private fill(', '  private changeCode(')}
  ${methods('  private async copyCode(', '  build() {')}
}
({Page,assistScope,assistDeviceId,cleanAssistRemark,readAssistDevices,encodeAssistDevices,recordAssist,editAssist,clearAssistHistory})
`);
const {assistScope,assistDeviceId,cleanAssistRemark,readAssistDevices,encodeAssistDevices,
  recordAssist,editAssist,clearAssistHistory} = vm.runInNewContext(source);

test('normalize nine digits, reject invalid identifiers, sanitize and bound Unicode remarks',()=>{
  assert.equal(assistDeviceId(' 001 002 003 '),id);
  for(const value of ['123',id+'9',id+'\n',id+'x','001-002-003']){
    assert.equal(assistDeviceId(value),'');
    assert.equal(recordAssist([],value,100).length,0);
  }
  assert.equal(cleanAssistRemark(' \n客\u0000厅\u007f\u202e \t'),'客厅');
  assert.equal(cleanAssistRemark('🙂'.repeat(33)),'🙂'.repeat(32));
  assert.equal(assistScope(-1,owner),'');
  assert.equal(assistScope(0,''),'');
});

test('recency deduplicates and preserves favorites, clear and individual removal keep starred remarks',()=>{
  let rows=recordAssist([],id,1);
  rows=editAssist(rows,id,'star');
  rows=editAssist(rows,id,'remark','  书房  ');
  rows=recordAssist(rows,second,2);
  assert.equal(rows[0].deviceId,second);
  rows=recordAssist(rows,'001 002 003',3);
  assert.equal(rows.length,2);
  assert.equal(rows[0].remark,'书房');
  assert.equal(rows[0].starred,true);
  const cleared=clearAssistHistory(rows);
  assert.equal(cleared.length,1);
  assert.equal(cleared[0].lastUsedAt,0);
  assert.equal(cleared[0].remark,'书房');
  assert.deepEqual(editAssist(editAssist(rows,id,'forget'),second,'forget'),cleared);
  assert.equal(editAssist(cleared,id,'star').length,0);
  assert.equal(editAssist(rows,id,'star').length,2);
  assert.equal(editAssist(rows,id,'remove').length,1);
  assert.equal(editAssist(rows,id,'remark','').find(r=>r.deviceId===id).remark,'');
});

test('serialization and recovery whitelist fields even for contaminated data',()=>{
  const dirty={deviceId:id,starred:true,remark:'study',lastUsedAt:42,code:'private',connectCode:'private'};
  const raw=encodeAssistDevices([dirty]);
  assert.doesNotMatch(raw,/private|code/i);
  assert.deepEqual(Object.keys(JSON.parse(raw)[0]).sort(),['deviceId','lastUsedAt','remark','starred']);
  assert.equal(JSON.stringify(readAssistDevices(JSON.stringify([null,dirty,dirty,{deviceId:'bad'}]))),raw);
  assert.equal(readAssistDevices('{').length,0);
});

test('real page methods only save joined IDs and isolate active slot, replaced owner and late callbacks',()=>{
  const disk=new Map();
  const store={getSync:(key,fallback)=>disk.get(key)??fallback,putSync:(key,value)=>disk.set(key,value),flush:async()=>{}};
  let slot=0, current=owner, joined;
  const {Page}=vm.runInNewContext(source,{
    client:{view:{loggedIn:true},activeSlot:()=>slot}, activeDataOwner:()=>current,
    preferences:{getPreferencesSync:()=>store},pcHost:{view:{}},sameAssistDeviceId:()=>false,
    showUiThemeDialog:(_,options)=>options.buttons[1].action(),
    session:{prepareAssistance(device,code,callback){joined=callback;return true;}}
  });
  const ui=new Page();
  ui.getUIContext=()=>({getHostContext:()=>({}),getRouter:()=>({pushUrl:async()=>{}})});
  ui.bindHistory();
  ui.partnerId='001 002 003';ui.code='private';ui.connect();
  assert.equal(disk.size,0);
  joined();
  assert.equal(ui.devices[0].deviceId,id);
  assert.doesNotMatch(disk.get(ui.scope),/private|code/i);
  ui.save(editAssist(ui.devices,id,'remark','desk'),ui.scope);
  ui.code='private';ui.fill(ui.devices[0]);assert.equal(ui.code,'');
  ui.code='private';ui.connect();
  slot=1;ui.bindHistory();joined();
  assert.equal(ui.devices.length,0);
  assert.equal(ui.partnerId,'');
  assert.equal(disk.size,1);
  slot=0;current='b'.repeat(64);ui.bindHistory();
  assert.equal(ui.devices.length,0);
  current=owner;ui.bindHistory();assert.equal(ui.devices[0].remark,'desk');
  current='';ui.bindHistory();assert.equal(ui.devices.length,0);
});

test('copy uses only the enabled online PC host and restricts sharing to the local clipboard',async()=>{
  const host={supported:false,view:{deviceId:id,code:'fixture',online:true,assistance:true}};
  const copies=[];
  const {Page}=vm.runInNewContext(source,{pcHost:host,pasteboard:{
    ShareOption:{LOCALDEVICE:1},createData:(_,text)=>({text,getProperty:()=>({}),setProperty(p){this.range=p.shareOption;}}),
    getSystemPasteboard:()=>({setData:async data=>copies.push(data)})
  }});
  const ui=new Page();
  await ui.copyCode();
  host.supported=true;host.view.online=false;await ui.copyCode();
  host.view.online=true;host.view.assistance=false;await ui.copyCode();
  host.view.assistance=true;await ui.copyCode();
  assert.equal(copies.length,1);
  assert.equal(copies[0].range,1);
  assert.ok(copies[0].text.includes(id)&&copies[0].text.includes('fixture'));
});
