'use strict';
// Run with Node 24. Exercises Mac privacy screensaver, auto-lock and lock-now gates
// without a device, native bridge, cloud account or Mac endpoint.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { stripTypeScriptTypes } = require('node:module');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const arkCode = file => read(file).replace(/^import .*\r?\n/gm, '').replace(/^export /gm, '');
const desktop = read('entry/src/main/ets/pages/RemoteDesktop.ets');
const sessionSource = read('entry/src/main/ets/pages/SessionClient.ets');
const panel = read('entry/src/main/ets/pages/RemoteOperationsPanel.ets');
const flush = () => new Promise(resolve => setImmediate(resolve));
const between = (source, start, end) => {
  const begin = source.indexOf(start);
  const finish = source.indexOf(end, begin + start.length);
  assert.ok(begin >= 0 && finish > begin, `missing anchors: ${start} / ${end}`);
  return source.slice(begin, finish);
};
const clientMethod = start => between(sessionSource, start, '\n  }') + '\n  }';

function clientHarness(view = {}) {
  const calls = [];
  const centerView = { privacyCurrent: 1, privacySupport: 1, privacyOwned: false, autoLockSupported: false, ...view };
  const env = {
    center: { view: centerView },
    hilog: { info() {} },
    invoke: async raw => {
      calls.push(JSON.parse(raw));
      return JSON.stringify({ sent: true, sentMessages: 1, totalMessages: 1, remoteAck: null });
    },
  };
  const code = stripTypeScriptTypes(`new class {
    get macTarget(){return this.cursorTargetOs==='mac';}
    ${sessionSource.split('\n').find(line=>line.includes('get ownedMacToolsAllowed()'))}
    ${clientMethod('async setting(request:')}
  }()`);
  const session = vm.runInNewContext(code, env);
  Object.assign(session, {
    cursorTargetOs: 'mac', busy: true, controlOpen: true, closing: false, foreground: true,
    windowActive: true, windowFocused: true, selected: 'a'.repeat(64), generation: 1, epoch: 1,
    macTools:true, detailOwner:0, peerGeneration:23, settingRevision:0, controlEcho:true,
    chain: Promise.resolve(), primaryScreen: 0, detailSettingAllowed: () => true,
  });
  return { session, calls, centerView };
}

test('Mac client guards screen-off, missing capabilities and power before any send', async () => {
  const { session, calls, centerView } = clientHarness({ privacySupport: 0 });
  const send = async request => { await session.setting(request); await flush(); return calls.length; };
  const privacy = value => session.setting({ kind: 'privacy', value, confirmed: true });
  assert.equal(JSON.parse(await privacy(3)).error, 'mac_privacy_screenoff_unsupported');
  assert.equal(JSON.parse(await privacy(2)).error, 'remote_privacy_capability_required');
  assert.equal(JSON.parse(await privacy(1)).error, 'remote_privacy_capability_required');
  assert.equal(JSON.parse(await session.setting({ kind: 'auto_lock', enabled: true, confirmed: true })).error,
    'remote_auto_lock_capability_required');
  for (const kind of ['reboot', 'shutdown', 'host_mute']) {
    assert.equal(JSON.parse(await session.setting({kind})).error,'explicit_remote_state_confirmation_required');
    session.controlEcho=false;
    assert.equal(JSON.parse(await session.setting({kind,confirmed:true})).error,'control_echo_required');
    session.controlEcho=true;
  }
  await flush();
  assert.equal(calls.length, 0);
  assert.equal(session.busy, true);
  assert.equal(session.controlOpen, true);
  assert.equal(session.closing, false);

  centerView.privacySupport = 1;
  centerView.privacySupport = 99;
  assert.equal(JSON.parse(await privacy(2)).error,'remote_privacy_capability_required');
  centerView.privacySupport = 1;
  assert.equal(await send({ kind: 'privacy', value: 2, confirmed: true }), 1);
  assert.deepEqual(calls.at(-1), { op: 'peer_setting', event: { kind: 'privacy', value: 2, confirmed: true }, roomGeneration:23, settingRevision:0 });
  assert.equal(await send({ kind: 'privacy', value: 1, confirmed: true }), 2);
  centerView.autoLockSupported = true;
  assert.equal(await send({ kind: 'auto_lock', enabled: true, confirmed: true }), 3);
  assert.equal(calls.at(-1).event.kind, 'auto_lock');
  assert.equal(await send({ kind: 'lock_now', confirmed: true }), 4);
  assert.equal(calls.at(-1).event.kind, 'lock_now');
  for (const call of calls) assert.equal(call.op, 'peer_setting');
});

test('Mac settings require the same foreground owned room until dispatch', async () => {
  for(const kind of ['host_mute','reboot','shutdown','fps']){
    const {session,calls}=clientHarness();
    const req={kind,enabled:true,confirmed:true,value:60};
    await session.setting(req);
    assert.deepEqual(calls,[{op:'peer_setting',event:req,roomGeneration:23,settingRevision:0}]);
    for(const change of [{watch:true},{assistancePending:true},{selected:'assistance'},{macTools:false},{detailOwner:2},{dataOnly:true},{foreground:false},{controlEcho:false}]){
      const next=clientHarness();
      const pending=next.session.setting(req);
      Object.assign(next.session,change);
      assert.ok(JSON.parse(await pending).error);
      assert.ok(JSON.parse(await next.session.setting(req)).error);
      assert.equal(next.calls.length,0);
    }
  }
});

test('Windows and HarmonyOS client behavior stays unchanged when target is not Mac', async () => {
  const { session, calls } = clientHarness({ privacySupport: 0, autoLockSupported: false });
  session.cursorTargetOs = '';
  const send = async request => { await session.setting(request); await flush(); };
  await send({ kind: 'privacy', value: 3, confirmed: true });
  await send({ kind: 'auto_lock', enabled: true, confirmed: true });
  await send({ kind: 'host_mute', enabled: true, confirmed: true });
  assert.deepEqual(calls.map(call => call.event.kind), ['privacy', 'auto_lock', 'host_mute']);
  assert.equal(session.cursorTargetOs, '');
});

function uiHarness(overrides = {}) {
  const dialogs = [], actions = [], remembered = [], settings = [], timers = [], toasts = [];
  const live = Object.assign({
    selected: 'a'.repeat(64), generation: 7, busy: true, firstFrame: true, macTarget: true, ownedMacToolsAllowed:true,
    harmonyDesktop: false, isClosing: false, windowFocused: true, setting: async request => {
      settings.push(request);
      return JSON.stringify({ sent: true, sentMessages: 1, totalMessages: 1 });
    }, requestVideoTrack: async () => {},
  }, overrides.session || {});
  const center = {
    apply: async (event, label) => {
      actions.push({ event, label });
      return overrides.sent !== false;
    },
  };
  const code = stripTypeScriptTypes(`new class {
    showDialog(options){ dialogs.push(options); }
    safeReset(){}
    securityReady(){return true;}
    ${between(desktop, '  private requestPrivacy(', '  private async applyPrivacy(')}
    ${between(desktop, '  private async applyPrivacy(', '  private privacyStatus(')}
    ${between(desktop, '  private privacyStatus(', '  private requestSystemAction(')}
    ${between(desktop, '  private requestSystemAction(', '  private showDesktop(')}
    ${between(desktop, '  private remoteToggle(', '  @Builder')}
  }()`);
  const ui = vm.runInNewContext(code, {
    session: live, center, dialogs, setTimeout: fn => timers.push(fn), clearTimeout() {},
    displayErrorText: code => code === 'privacy_remote_rejected' ? '电脑拒绝了防窥请求，已保持当前状态。' : '防窥切换失败',
    systemActionResult: raw => JSON.parse(raw).sent ? '指令已发送；协议没有执行确认，请观察电脑状态。' : '指令未完成发送',
    systemActionLabel: kind => kind === 'lock_now' ? '立即锁屏' : kind === 'reboot' ? '重新启动' : '关机',
  });
  Object.assign(ui, {
    getUIContext:()=>({getPromptAction:()=>({showToast:o=>toasts.push(o.message)})}),
    visible: true, controlEnabled: true, exitPending: false, exitConfirming: false,
    systemActionPending: false, systemActionText: '', windowFocused: true, requestedLock: false,
    requestedMute: false, privacyRequestId: 0, privacySending: false, privacyRecall: '',
    privacyRestoreGeneration: -1, privacyReadGeneration: -1, privacyRemembered: 0,
    privacyReadAt: 0, privacyRetryAt: 0, privacyRetryUsed: false, desktopName: 'Test Mac',
    centerView: {
      privacyCurrent: 1, privacySupport: 1, privacyOwned: false, privacyError: '', privacyErrorCode: 0,
      autoLockSupported: true,
    },
    preferences: {
      loadDevicePrivacy: () => overrides.saved ?? 0,
      saveDevicePrivacy: async (key, value) => { remembered.push(value); return true; },
    },
  });
  return { ui, live, dialogs, actions, remembered, settings, timers, toasts };
}

test('Mac privacy UI offers only the screensaver mode and fails closed with friendly text', async () => {
  const { ui, live, dialogs, actions, remembered } = uiHarness({ saved: 2 });
  ui.centerView.privacySupport = 2;
  ui.requestPrivacy(3);
  assert.equal(dialogs.length, 0);
  ui.requestPrivacy(2);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, '开启隐私屏保？');
  assert.match(dialogs[0].message, /Control \+ Option \+ P/);
  assert.doesNotMatch(dialogs[0].title, /关闭电脑物理屏幕|隐私壁纸/);

  ui.systemActionPending = false;
  ui.centerView.privacySupport = 0;
  ui.requestPrivacy(2);
  assert.equal(dialogs.length, 1, 'missing capability must not open a dialog');

  ui.centerView.privacySupport = 1;
  await ui.applyPrivacy(2, live.selected, live.generation, true);
  assert.equal(actions.at(-1).event.value, 2);
  assert.equal(actions.at(-1).label, '隐私屏保');
  assert.deepEqual(remembered, [2]);

  ui.centerView.privacyCurrent = 2;
  assert.match(ui.privacyStatus(), /隐私屏保已开启/);
  ui.centerView.privacyError = 'privacy_remote_rejected';
  assert.match(ui.privacyStatus(), /电脑拒绝了防窥请求/);
  assert.doesNotMatch(ui.privacyStatus(), /隐私壁纸|物理屏幕已关闭/);

  // A stale remembered screen-off selection must never be restored onto a Mac.
  ui.centerView.privacyError = '';
  ui.centerView.privacyCurrent = 1;
  ui.privacyReadGeneration = -1;
  ui.privacyRemembered = 0;
  ui.preferences.loadDevicePrivacy = () => 3;
  const before = actions.length;
  ui.restoreRememberedPrivacy();
  await flush();
  assert.equal(actions.length, before);
  assert.match(ui.privacyRecall, /关闭物理屏幕不适用于 Mac/);

  ui.preferences.loadDevicePrivacy = () => 2;
  ui.privacyReadGeneration = -1;
  ui.privacyRemembered = 0;
  ui.privacyRestoreGeneration = -1;
  ui.restoreRememberedPrivacy();
  await flush();
  assert.equal(actions.at(-1).event.value, 2);
});

test('Mac auto-lock requires reported capability and dialog uses Mac wording', () => {
  const { ui, dialogs, actions } = uiHarness();
  ui.centerView.autoLockSupported = false;
  ui.remoteToggle('auto_lock', true);
  assert.equal(dialogs.length, 0);
  ui.centerView.autoLockSupported = true;
  ui.remoteToggle('auto_lock', true);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, '确认影响 Mac 状态');
  assert.match(dialogs[0].message, /Mac本机解锁/);
  const confirm = dialogs[0].buttons.find(button => button.value === '确认发送');
  confirm.action();
  assert.equal(actions.length, 1);
  assert.equal(actions[0].event.kind, 'auto_lock');
  assert.equal(actions[0].event.confirmed, true);
});

test('Mac power and lock require explicit confirmation and a current role', async () => {
  for(const kind of ['lock_now','reboot','shutdown']){
    const {ui,live,dialogs,settings}=uiHarness();
    ui.requestSystemAction(kind);
    assert.equal(settings.length,0);
    assert.match(dialogs[0].message,/请在 Mac 上确认/);
    if(kind!=='lock_now') assert.match(dialogs[0].message,/未保存/);
    await dialogs[0].buttons[1].action();
    assert.equal(settings[0].kind,kind);
    assert.equal(settings[0].confirmed,true);
    assert.match(ui.systemActionText,/指令已发送/);
    ui.requestSystemAction(kind);
    live.watch=true;
    await dialogs[1].buttons[1].action();
    assert.equal(settings.length,1);
    assert.equal(ui.systemActionPending,false);
    assert.equal(ui.exitPending,false);
  }
});

test('Mac mute can restore audio and rolls back only the local choice on refusal',async()=>{
  for(const sent of [false,true]){
    const {ui,live,dialogs,actions,toasts}=uiHarness({sent});
    for(const enabled of [true,false]){
      ui.remoteToggle('host_mute',enabled);
      await dialogs.pop().buttons[1].action();
      assert.equal(actions.at(-1).event.enabled,enabled);
      assert.equal(actions.at(-1).event.confirmed,true);
      assert.equal(ui.requestedMute,sent&&enabled);
      assert.match(toasts.at(-1),sent?/确认效果/:/被拒绝/);
    }
    ui.remoteToggle('host_mute',true);
    live.ownedMacToolsAllowed=false;
    await dialogs.pop().buttons[1].action();
    assert.equal(actions.length,2);
    assert.equal(live.busy,true);
  }
});

test('error mappings are friendly Chinese and never throw', () => {
  const model = vm.runInNewContext(stripTypeScriptTypes(arkCode('entry/src/main/ets/pages/DisplayModel.ts') + '\n({displayErrorText})'));
  for (const code of ['remote_privacy_capability_required', 'mac_privacy_screenoff_unsupported',
    'privacy_screensaver_unconfirmed', 'privacy_remote_rejected', 'remote_auto_lock_capability_required',
    'mac_primary_required', 'mac_desktop_only']) {
    const text = model.displayErrorText(code);
    assert.ok(text.length > 0 && !text.includes(code) && !text.includes('设置未完成：'), code);
  }
  assert.match(model.displayErrorText('mac_privacy_screenoff_unsupported'), /隐私屏保/);
  assert.match(model.displayErrorText('remote_auto_lock_capability_required'), /不影响/);
  const action = vm.runInNewContext(stripTypeScriptTypes(arkCode('entry/src/main/ets/pages/RemoteSystemAction.ts') + '\n({systemActionResult})'));
  assert.match(action.systemActionResult('{"remoteAck":false,"sent":true,"sentMessages":1,"totalMessages":1}'),/拒绝/);
  assert.equal(action.systemActionResult('{"error":"control_echo_required"}'), '等待电脑确认控制通道后再试。');
  assert.match(action.systemActionResult('{"sent":true,"sentMessages":1,"totalMessages":1}'), /指令已发送/);
});

test('Rust and UI gates keep Mac screen-off, power and Windows unlock isolated', () => {
  const peer = read('rust/src/peer.rs'), center = read('rust/src/center.rs'), session = read('rust/src/session.rs');
  const actions = read('host-rust/src/system_actions.rs'), control = read('host-rust/src/control_protocol.rs');
  assert.match(peer, /center\.set_mac_target\(mac_target\)/);
  assert.doesNotMatch(peer, /async fn query_security\(p:&Peer\)->bool\{\s*if p\.mac_target\{return false\}/);
  assert.doesNotMatch(peer, /if !p\.mac_target&&!p\.files_only&&!p\.catalog_only&&!p\.lock_only&&p\.state\.echo[\s\S]{0,160}security_queried/);
  assert.match(peer, /p\.mac_target&&e\["value"\]==3\{return error\("mac_privacy_screenoff_unsupported"\)\}/);
  assert.match(center, /self\.mac_target&&mode==3\{return Err\("mac_privacy_screenoff_unsupported"\)\}/);
  assert.doesNotMatch(center,/mac_power_unsupported|self\.mac_target&&kind=="host_mute"/);
  assert.ok(peer.includes('Some("host_mute"|"reboot"|"shutdown"|"fps")'));
  assert.match(center, /"lock_now"=>10/);
  assert.match(session, /Some\("auto_lock"\|"lock_now"\) => role==MacRole::Desktop/);
  assert.match(session, /Some\("privacy"\) => matches!\(v\["event"\]\["value"\]\.as_u64\(\),Some\(1\|2\)\)/);
  assert.match(session, /if assist && \(v\["multiVideo"\]==true \|\| l\.multi_video\) \{return err\("assistance_multi_video_unsupported"\)\}/);
  assert.match(peer, /if matches!\(e\["kind"\]\.as_str\(\),Some\("lock_now"\|"auto_lock"\)\)&&\(p\.watch\|\|p\.assist\|\|p\.ending\)\{return error\("lock_setting_role_forbidden"\)\}/);
  assert.match(peer,/state\.settings\.cancel\(revision\)/);
  assert.match(peer,/query_security\(p,revision\)/);
  assert.match(peer, /flush_fallback_switch\(p\)\.await/);
  assert.match(actions, /pub const LOCK_SYSTEM: u64 = 10;/);
  assert.match(actions, /pub const SET_AUTO_LOCK: u64 = 19;/);
  assert.match(control, /"restart_capture", "reboot_system", "lock_system"/);

  assert.doesNotMatch(panel, /if\(!this\.macTarget\)\{GridCol\(\) \{ this\.category\('安全'/);
  assert.match(between(panel, "if(this.route==='security'){", "if(this.route==='privacy'){"),
    /if\(!this\.macTarget\)\{\s*this\.section\('自动解锁被控端'\)/);
  assert.match(between(panel, "if(this.route==='privacy'){", "if(this.route==='external'){"),
    /if \(this\.harmonyDesktop \|\| this\.macTarget\) \{\s*this\.privacyChoice\('开启隐私屏保'/);
  assert.match(between(panel, "if(this.route==='privacy'){", "if(this.route==='external'){"),
    /if \(this\.harmonyDesktop \|\| \(this\.macTarget \? this\.ownedFilesAvailable : this\.privacyCurrent === 2\)\)/);
  assert.match(panel, /mode===2\?this\.privacySupport>0:\(!this\.macTarget&&this\.privacySupport===2\)/);
  assert.match(between(panel, "if(this.route==='power'){", "if(this.route==='shortcuts'){"),
    /if\(this\.macTarget\)\{[\s\S]*lockNow[\s\S]*if\(!this\.macTarget\|\|this\.ownedFilesAvailable\)\{[\s\S]*rebootNow[\s\S]*shutdownNow/);
  assert.match(panel, /设备控制','','openPower',true/);
  assert.doesNotMatch(panel, /if\(!this\.macTarget\)\{\s*this\.action\('设备控制'/);
});

test('assistance and watch roles cannot send lock or auto-lock controls', async () => {
  for (const sessionOverride of [{ selected: 'assistance' }, { watch: true }]) {
    const { ui, dialogs, actions, live } = uiHarness({ session: sessionOverride });
    ui.centerView.autoLockSupported = true;
    ui.remoteToggle('auto_lock', true);
    assert.equal(dialogs.length, 0, JSON.stringify(sessionOverride));
    ui.requestSystemAction('lock_now');
    assert.equal(dialogs.length, 0, JSON.stringify(sessionOverride));
    assert.equal(actions.length, 0);
    assert.equal(live.macTarget, true);
  }
  const { session, calls } = clientHarness({ privacySupport: 2, autoLockSupported: true });
  session.watch = true;
  assert.equal(JSON.parse(await session.setting({ kind: 'auto_lock', enabled: true, confirmed: true })).error, 'lock_setting_role_forbidden');
  assert.equal(JSON.parse(await session.setting({ kind: 'lock_now', confirmed: true })).error, 'lock_setting_role_forbidden');
  session.watch = false;session.selected = 'assistance';
  assert.equal(JSON.parse(await session.setting({ kind: 'auto_lock', enabled: true, confirmed: true })).error, 'lock_setting_role_forbidden');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
  // The explicit device-detail lock flow remains a sanctioned one-shot exception.
  session.selected = 'a'.repeat(64);
  session.watch = true;
  session.directLockIntent = true;
  assert.equal(JSON.parse(await session.setting({ kind: 'lock_now', confirmed: true })).error,'lock_setting_role_forbidden');
  session.cursorTargetOs = 'windows';
  const allowed = JSON.parse(await session.setting({ kind: 'lock_now', confirmed: true }));
  assert.equal(JSON.parse(await session.setting({ kind: 'lock_now', confirmed: true })).error,'lock_setting_role_forbidden');
  assert.equal(allowed.error, undefined);
  assert.equal(calls.length, 1);
});

test('auto-lock send failure rolls back switch state and surfaces Chinese error', async () => {
  const { ui, dialogs } = uiHarness({ sent: false });
  ui.centerView.autoLockSupported = true;
  ui.remoteToggle('auto_lock', true);
  assert.equal(dialogs.length, 1);
  const confirm = dialogs[0].buttons.find(button => button.value === '确认发送');
  await confirm.action();
  await flush();
  assert.equal(ui.requestedLock, false);
  assert.match(ui.autoLockError, /发送失败/);
  assert.match(ui.autoLockError, /已恢复/);
});

test('napi registers cursorState by array length and Mac cursor policy is isolated', () => {
  const napi = read('entry/src/main/cpp/napi_init.cpp');
  assert.match(napi, /"cursorState",nullptr,CursorState/);
  assert.match(napi, /"cancelSettings",nullptr,CancelSettings/);
  assert.match(napi, /napi_define_properties\(env,exports,sizeof\(p\)\/sizeof\(p\[0\]\),p\)/);
  const session = read('entry/src/main/ets/pages/SessionClient.ets');
  assert.match(session, /private applyCursorTarget\(target:string\|undefined\):void/);
  assert.match(session, /if\(target==='mac'\)\{this\.cursorCaptureFlag=false;this\.resetCursorShape\(\);\}/);
  assert.match(session, /const cursorPreference=!this\.macTarget&&!assist&&this\.selected!=='assistance'\?this\.videoPreferences\?\.loadWindowsCursorCapture\(\):false;/);
});

test('role changes while confirming a lock invalidate both lock commands',async()=>{
  const {ui,dialogs,actions,settings,live}=uiHarness();
  ui.centerView.autoLockSupported=true;
  ui.remoteToggle('auto_lock',true);
  live.watch=true;
  await dialogs.pop().buttons[1].action();
  live.watch=false;
  ui.requestSystemAction('lock_now');
  live.watch=true;
  await dialogs.pop().buttons[1].action();
  assert.equal(actions.length,0);
  assert.equal(settings.length,0);
});
