'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { stripTypeScriptTypes } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = name => fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/pages', name), 'utf8');
const model = read('DeviceListModel.ts') + '\n' + read('LivePreviewModel.ts');
const { deviceCards, visibleDeviceCards, detailSessionInvalidated, createTakeoverBinding, takeoverBindingMatches, ownedMacToolAllowed } = vm.runInNewContext(
  stripTypeScriptTypes(model.replace(/^export /gm, '') + '\n({deviceCards, visibleDeviceCards, detailSessionInvalidated, createTakeoverBinding, takeoverBindingMatches, ownedMacToolAllowed})'));
const key = 'a'.repeat(64);
const card = (fields, current = false) => deviceCards([{
  key, current, fields: { status: 'CONNECTED', name: '测试设备', ...fields }
}], false)[0];

test('Devices.enter drops a stale forceJoin confirmation when platform or participant changes', async () => {
  const devices = read('Devices.ets');
  const enter = devices.slice(devices.indexOf('  private async enter('), devices.indexOf('  private compact('));
  let selected = 0, pushed = 0;
  const liveSession = { busy: false, isClosing: false, generation: 0, startTiming() {}, markTiming() {},
    async select(device,name,current,platform,token) { selected++; assert.equal(platform.macTarget,true); assert.equal(platform.harmonyHost,false); assert.equal(token,'tok-1'); return true; } };
  const liveClient = { activeSlot: () => 0 };
  const Page = vm.runInNewContext(stripTypeScriptTypes('class Page {\n' + enter + '\n}\nPage'), {
    session: liveSession, client: liveClient, selectionMatches: () => true,
    deviceLockRequest: { create: () => 'lock', cancel() {} },
    takeoverBindingMatches,
  });
  const key = 'a'.repeat(64);
  const base = { key, name: '办公 Mac', participantToken: 'tok-1', macProtocol: true, windowsProtocol: false,
    controlState: 'active', connectable: true, current: false };
  const page = new Page();
  Object.assign(page, {
    cards: [base], actionEpoch: 1, visible: true, navigating: false, stale: false, message: '', pendingTakeover: undefined,
    rebuild() {}, accountKey: () => 'acct-a', freshTarget: async () => base,
    getUIContext: () => ({ getRouter: () => ({ pushUrl: async () => { pushed++; } }) }),
  });
  for (const changed of [
    { ...base, macProtocol: false, windowsProtocol: true },
    { ...base, participantToken: 'tok-2' },
  ]) {
    page.pendingTakeover = createTakeoverBinding('acct-a', base);
    page.freshTarget = async () => changed;
    await page.enter(key, base.name, '', true);
    assert.equal(selected, 0, 'stale platform/participant must not send forceJoin');
    assert.equal(pushed, 0);
    assert.match(page.message, /重新确认接管/);
  }
  page.pendingTakeover = createTakeoverBinding('acct-a', base);
  page.freshTarget = async () => base;
  await page.enter(key, base.name, '', true);
  assert.equal(selected, 1);
  assert.equal(pushed, 1);
  page.navigating=false;
  page.pendingTakeover=createTakeoverBinding('acct-a',base);
  liveSession.select=async()=>{page.cards=[{...base,participantToken:'new-controller'}];return true;};
  await page.enter(key,base.name,'',true);
  assert.equal(pushed,1,'ignores a participant change during native selection');
});

test('takeover confirmation is bound to account, key, platform and participant and invalidates on change', () => {
  const row = { key, current: false, fields: { platform: 4, name: '办公 Mac', status: 'CONNECTED' }, participants: ['other'], participantToken: 'tok-1' };
  const mac = deviceCards([row], false)[0];
  const binding = createTakeoverBinding('acct-a', mac);
  assert.equal(takeoverBindingMatches(binding, 'acct-a', mac), true);
  for (const incomplete of [{...mac,participantToken:''},{...mac,participantToken:undefined}]) {
    assert.equal(takeoverBindingMatches(createTakeoverBinding('acct-a',incomplete),'acct-a',incomplete),false);
  }
  assert.equal(takeoverBindingMatches(createTakeoverBinding('',mac),'',mac),false);
  const windows={...mac,macProtocol:false,windowsProtocol:true,platformLabel:'Windows'};
  assert.equal(takeoverBindingMatches(createTakeoverBinding('acct-a',windows),'acct-a',{...windows,platformLabel:'HarmonyOS'}),false);
  assert.equal(takeoverBindingMatches(binding, 'acct-b', mac), false);
  const changedPlatform = deviceCards([{ ...row, fields: { ...row.fields, platform: 1, os: 'Windows' } }], false)[0];
  assert.equal(changedPlatform.key, mac.key);
  assert.equal(changedPlatform.name, mac.name);
  assert.equal(changedPlatform.macProtocol, false);
  assert.equal(takeoverBindingMatches(binding, 'acct-a', changedPlatform), false);
  const changedParticipant = deviceCards([{ ...row, participantToken: 'tok-2' }], false)[0];
  assert.equal(takeoverBindingMatches(binding, 'acct-a', changedParticipant), false);
  const idle = deviceCards([{ ...row, participants: [], participantToken: 'tok-1' }], false)[0];
  assert.equal(takeoverBindingMatches(binding, 'acct-a', idle), false);
});

test('controller names stay separate from the status prefix and keep punctuation and all participants', () => {
  const participantMarker = 'active';
  const row = { key, current: false, fields: { platform: 1, status: 'CONNECTED' },
    participantToken: participantMarker, participants: [' MATEBOOK-X-GT ', 'PC:控制端：张三', '  '] };
  const active = deviceCards([row], false)[0];
  assert.equal(active.controllerNames, 'MATEBOOK-X-GT、PC:控制端：张三、名称未知');
  assert.equal(active.controlLabel, '被控中 控制端 ' + active.controllerNames);
  assert.equal(active.participantToken, participantMarker);
  const withoutToken = deviceCards([{ ...row, participantToken: null }], false)[0];
  assert.equal(withoutToken.controllerNames, active.controllerNames);
  assert.equal(withoutToken.participantToken, '');
  for (const [participants, stale, ended, state, label] of [
    [row.participants, true, '', 'stale', '被控状态已过期'],
    [[], false, '', 'idle', '未被控制'],
    [null, false, '', 'unknown', '被控状态未知'],
    [['本机'], false, key, 'locally-ended', '本机已断开，等待服务端确认']
  ]) {
    const result = deviceCards([{ ...row, participants, fields: { ...row.fields, localControllerOnly: true } }], stale, ended)[0];
    assert.equal(result.controlState, state);
    assert.equal(result.controlLabel, label);
    assert.equal(result.controllerNames, '');
    assert.equal(result.participantToken, '');
  }
});

test('4:3 thumbnails leave room for single-line names and statuses on narrow and split lists', () => {
  const devices = read('Devices.ets');
  const item = devices.split('  deviceCard(card:DeviceCard,slot:number){')[1].split('  @Builder')[0];
  assert.doesNotMatch(devices.replace(item, ''), /\.aspectRatio\(DEVICE_COVER_RATIO\)/);
  const layout = read('DeviceLayoutModel.ts').replace(/^export /gm, '');
  const methods = devices.slice(devices.indexOf('  private libraryWidth('), devices.indexOf('  private selected()'));
  const size = item.match(/\.width\((this\.smallThumbnail\(\)\?\d+:\d+)\)\.aspectRatio\(DEVICE_COVER_RATIO\)/)[1];
  const model = vm.runInNewContext(stripTypeScriptTypes(layout + '\nnew class {\n' + methods +
    '\nmeasure(){ const w=' + size + '; return [w,w/DEVICE_COVER_RATIO]; }\n}()'));
  for (const [windowWidth, split, compact, width, height] of [
    [320,false,false,80,60], [360,false,false,80,60], [390,false,false,104,78],
    [680,false,true,80,60], [1000,true,false,80,60], [1100,true,false,104,78]
  ]) {
    Object.assign(model, { windowWidth, split: () => split, compact: () => compact });
    assert.deepEqual([...model.measure()], [width,height], 'viewport ' + windowWidth);
  }
  assert.match(item, /Stack\(\{alignContent:Alignment.BottomStart\}\)\{\s*Image\(this.artwork\(card,slot\)\).*ImageFit.Cover.*\s+Text\(card.statusLabel\).*borderRadius\(UiSpace.chipRadius\).margin\(UiSpace.gapSm\)\s*\}.width\(this.smallThumbnail\(\)\?80:104\).aspectRatio\(DEVICE_COVER_RATIO\).borderRadius\(UiSpace.controlRadius\).clip\(true\)/);
  assert.match(item, /Text\(card\.name\).*\.maxLines\(1\)\.textOverflow\(\{overflow:TextOverflow.Ellipsis\}\)/);
  assert.match(item, /Row\(\{space:this\.smallThumbnail\(\)\?8:14\}\)[\s\S]*\.padding\(\{right:this\.smallThumbnail\(\)\?8:16\}\)/);
  assert.match(item, /Text\(this.controlSummary\(card,slot\)\).*?\s*\.maxLines\(1\).textOverflow\(\{overflow:TextOverflow.Ellipsis\}\)/);
  assert.match(item, /\.accessibilityDescription\(this.controlSummary\(card,slot\)\)/);
});

test('HarmonyOS PCs keep the desktop protocol, list visibility and preview lifecycle', () => {
  for (const os of ['HarmonyOS', 'HarmonyOS 6', 'HarmonyOS-7.0.0', ' OpenHarmony-7.0.0 ', ' OpenHarmony-7.0.0.312 ', 'ohos 5.0']) {
    const pc = card({ platform: 1, os, name: 'MOR-M1' });
    assert.equal(pc.platformLabel, 'HarmonyOS');
    assert.equal(pc.category, 'computer');
    assert.ok(pc.windowsProtocol && pc.connectable);
    assert.equal(visibleDeviceCards([pc], false).length, 1);
    assert.equal(detailSessionInvalidated([pc], key, pc.name, 1, 2, false), false);
    assert.equal(detailSessionInvalidated([{ ...pc, presence: 'offline' }], key, pc.name, 1, 2, false), true);
    assert.equal(detailSessionInvalidated([{ ...pc, windowsProtocol: false }], key, pc.name, 1, 2, false), true);
  }
});

test('current installation is local even with missing OS or an older registration', () => {
  for (const [platform, localDeviceType, category] of [
    [1, '2in1', 'computer'], [1, 'pc', 'computer'], [2, 'phone', 'mobile'], [1, 'tablet', 'mobile']
  ]) {
    const local = card({ platform, localDeviceType, localMobile: category === 'mobile' }, true);
    assert.equal(local.platformLabel, 'HarmonyOS');
    assert.equal(local.category, category);
    assert.equal(local.tablet, localDeviceType === 'tablet');
    assert.equal(local.connectable, false);
    assert.equal(visibleDeviceCards([local], false).length, 0);
    assert.equal(visibleDeviceCards([local], true).length, 1);
  }
  const previous = card({ platform: 1, localMobile: true, previousMobile: true, os: 'HarmonyOS' });
  assert.equal(previous.platformLabel, '历史本机手机或平板');
  assert.equal(previous.connectable, false);
});

test('explicit system evidence identifies mobile HarmonyOS without granting PC controls', () => {
  for (const fields of [
    { platform: 2, os: 'HarmonyOS NEXT', name: 'SGT-AL10' },
    { platform: 5, os: 'HarmonyOS-7.0.0' },
    { platform: 6, os: 'OpenHarmony 7' },
    { platform: 'HarmonyOS', device_type: 'phone' },
    { os: 'OpenHarmony-7', device_type: 'tablet' }
  ]) {
    const mobile = card(fields);
    assert.equal(mobile.platformLabel, 'HarmonyOS');
    assert.equal(mobile.category, 'mobile');
    assert.equal(mobile.tablet, fields.device_type === 'tablet');
    assert.equal(mobile.windowsProtocol, false);
    assert.equal(mobile.connectable, false);
    assert.equal(visibleDeviceCards([mobile], false).length, 0);
  }
});

test('all devices groups phones and tablets below PCs even on a local PC, while home excludes them', () => {
  const devices = read('Devices.ets');
  const groupMethod = devices.slice(devices.indexOf('  private categoryCardsFor('), devices.indexOf('  private artwork('));
  const page = vm.runInNewContext(stripTypeScriptTypes('new class {\n' + groupMethod + '\n}()'));
  const fields = [
    { platform: 1, localDeviceType: '2in1' }, { platform: 1 }, { platform: 2 }, { platform: 3, device_type: 'tablet' },
    { platform: 5, os: 'HarmonyOS 7' }, { platform: 5 }, { platform: 5, os: 'HarmonyOS', device_type: 'tv' }
  ];
  const cards = deviceCards(fields.map((fields, i) => ({
    key: String(i).repeat(64), current: i === 0, fields: { ...fields, name: String(i), status: 'DISCONNECTED' }
  })), false);
  page.accountGroups = [{slot: 0, cards}];
  const names = list => Array.from(list, row => row.name);
  assert.deepEqual(names(page.categoryCardsFor(0, 'computer')), ['0', '1']);
  assert.deepEqual(names(page.categoryCardsFor(0, 'mobile')), ['2', '3', '4']);
  assert.deepEqual(names(page.categoryCardsFor(0, 'unknown')), ['5', '6']);
  assert.deepEqual(names(visibleDeviceCards(cards, false)), ['1']);
  const all = devices.slice(devices.indexOf('  allDeviceSection('), devices.indexOf('  accountFilterBar('));
  assert.match(all, /if\(this\.categoryCardsFor\(group\.slot,category\)\.length>0\)/);
  assert.match(all, /Scroll\(\)[\s\S]*this\.allDeviceSection\(group,'电脑','computer'\)\s*this\.allDeviceSection\(group,'手机\/平板','mobile'\)/);
  assert.doesNotMatch(all, /pcHost\.supported|this\.controllable\(|visibleDeviceCards\(/);
});

test('names, hardware models, substrings and a controller header number are not device OS evidence', () => {
  for (const [platform, os, label] of [
    [1, 'Windows 11', 'Windows'], [1, 'Windows HarmonyOS', 'Windows'], [1, '', 'Windows'],
    [1, 'HarmonyOSLike', 'Windows'], [2, 'Android 15', '安卓手机或平板'], [3, 'iOS', 'iPhone 或 iPad'],
    [4, 'macOS', 'Mac 电脑'], [5, '', '电视'], [9, '', '设备类型未知'], ['9', '', '设备类型未知']
  ]) {
    const row = card({ platform, os, name: 'HUAWEI MateBook Pro S', alias: 'HarmonyOS',
      device_name: 'OpenHarmony', model: 'MOR-M1', device_type: 'SGT-AL10' });
    assert.equal(row.platformLabel, label);
    assert.equal(row.connectable, platform === 1 || platform === 4);
    assert.equal(row.windowsProtocol, platform === 1);
    assert.equal(row.macProtocol, platform === 4);
  }
});

test('Mac desktop and watch are independent of Windows tools', () => {
  for (const fields of [{platform:4}, {platform:4, os:'macOS'}, {os:'Apple macOS 15'},
    {os:'Darwin 24'}, {os:'Mac OS X 14'}, {os:'macOS',model:'Mac14,2'}, {os:'Darwin',device_model:'Mac16,10'}]) {
    const mac = card(fields);
    assert.equal(mac.platformLabel, 'Mac 电脑');
    assert.equal(mac.category, 'computer');
    assert.ok(mac.connectable && mac.macProtocol && !mac.windowsProtocol);
    assert.equal(visibleDeviceCards([mac], false).length, 1);
    assert.equal(detailSessionInvalidated([mac], key, mac.name, 1, 2, false), false);
    assert.equal(detailSessionInvalidated([{...mac,presence:'offline'}], key, mac.name, 1, 2, false), true);
  }
  for (const fields of [{platform:4, status:'DISCONNECTED'}, {platform:4,status:'UNKNOWN'},
    {platform:4,previousMobile:true}, {platform:4,localMobile:true}, {platform:4,os:'Windows 11'},
    {platform:4,os:'HarmonyOS'}, {platform:4,os:'iOS Darwin'}, {platform:4,os:'Android'},
    {platform:2,os:'macOS'}, {platform:3,os:'Darwin'}, {platform:5,os:'OS X'},
    {platform:'4',os:'macOS'}, {os:'macOS',device_type:'tablet'}, {os:'Darwin',type:'phone'},
    {os:'macOS',model:'Mac14,2',type:'iPhone15,2'}, {os:'OpenHarmony Darwin'}, {os:'NotMacOS'}, {os:'Windows OS X'}]) {
    assert.equal(card(fields).connectable, false, JSON.stringify(fields));
  }
  for (const kind of ['Mac14','Mac,2','Mac14,','Mac14,2xx','Mac14,2,3','iPhone15,2','iPad12,1','iPod9','Android14','HarmonyOS 5','OHOS4','unknown',123]) {
    for (const field of ['type','device_type','device_model','model','localDeviceType']) {
      assert.equal(card({os:'Darwin',[field]:kind}).connectable,false,field+' '+kind);
    }
  }
  assert.equal(card({platform:4}, true).connectable, false);
  for(const os of ['Windows 11','macOS','Darwin','HarmonyOS 6']) {
    const pc=card({platform:1,os});
    assert.ok(pc.windowsProtocol && pc.connectable && !pc.macProtocol);
  }
});

test('device views share a themed system symbol and never gate desktop actions on a translated label', () => {
  const devices = read('Devices.ets');
  assert.match(devices, /SymbolGlyph\(\$r\('sys\.symbol\.HarmonyOS'\)\)\.fontSize\('16vp'\)\.fontColor\(\[UiColor\.secondary\]\)/);
  for (const method of ['deviceCard', 'details']) {
    const start = devices.indexOf('  ' + method + '(');
    assert.ok(start >= 0);
    assert.match(devices.slice(start, devices.indexOf('  @Builder', start)), /this\.platformLine\(card,/);
  }
  for (const source of [devices, read('PortMapping.ets'), read('LivePreviewModel.ts')]) {
    assert.doesNotMatch(source, /platformLabel\s*[!=]==?\s*['"]Windows/);
    assert.match(source, /\.windowsProtocol/);
  }
});

test('owned online Mac opens terminal and port mapping entries while other Mac tools stay closed', () => {
  const online = card({ platform: 4, os: 'macOS' });
  assert.equal(ownedMacToolAllowed(online, 'terminal'), true);
  assert.equal(ownedMacToolAllowed(online, 'port_mapping'), true);
  assert.equal(ownedMacToolAllowed(online, 'files'), true);
  for (const tool of ['more', 'lock_now', 'wake', 'watch']) {
    assert.equal(ownedMacToolAllowed(online, tool), false, tool);
  }
  for (const fields of [{ os: 'macOS', platform: undefined }, { platform: 4, status: 'DISCONNECTED' }, { platform: 4, status: 'UNKNOWN' },
    { platform: 4, previousMobile: true }, { platform: 4, localMobile: true }, { platform: 2, os: 'macOS' }]) {
    const cardRow = card(fields);
    assert.equal(ownedMacToolAllowed(cardRow, 'files'), false, JSON.stringify(fields));
    assert.equal(ownedMacToolAllowed(cardRow, 'terminal'), false, JSON.stringify(fields));
    assert.equal(ownedMacToolAllowed(cardRow, 'port_mapping'), false, JSON.stringify(fields));
  }
  assert.equal(ownedMacToolAllowed(card({ platform: 4 }, true), 'terminal'), false);
  const windows = card({ platform: 1, os: 'Windows 11' });
  assert.equal(ownedMacToolAllowed(windows, 'terminal'), false);
  assert.equal(ownedMacToolAllowed(windows, 'port_mapping'), false);
  const devices = read('Devices.ets');
  assert.match(devices, /if\(card\.windowsProtocol\|\|ownedMacToolAllowed\(card,'terminal'\)\)\{this\.actionRow\(card,\$r\('app\.media\.device_grid'\),'终端'/);
  assert.match(devices, /if\(pcHost\.supported&&\(card\.windowsProtocol\|\|ownedMacToolAllowed\(card,'port_mapping'\)\)&&!card\.current\)/);
  assert.doesNotMatch(devices, /if\(card\.macProtocol&&tool!=='watch'\)\{this\.message='Mac 仅支持桌面控制/);
});

test('takeover refresh is independent and cannot fall back to a cached participant',async()=>{
  const src=read('Devices.ets');
  const start=src.indexOf('  private async freshTarget(');
  const body=src.slice(start,src.indexOf('\n  }',start)+4);
  const calls=[];
  const client={view:{loggedIn:true,devicesUpdatedAtMs:20},refreshDevices:async(...args)=>{calls.push(args);return false;}};
  const page=vm.runInNewContext(stripTypeScriptTypes('new class { '+body+' }()'),{client});
  Object.assign(page,{visible:true,actionEpoch:0,rebuild(){},cards:[{key,name:'Mac',connectable:true}]});
  assert.equal(await page.freshTarget(key,'Mac',true),undefined);
  assert.deepEqual(calls,[[true,true]]);
  assert.equal((await page.freshTarget(key,'Mac')).key,key);
});
