const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');

const source = name => fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/pages', name), 'utf8');
const arkCode = name => source(name)
  .replace(/^import .*\r?\n/gm, '')
  .replace(/^export /gm, '');

const code = stripTypeScriptTypes(arkCode('MobileInput.ts') + '\n' + arkCode('HardwareInputModel.ts') + `
  ({ harmonyKeyToVk, isModifierVk, isAtomicEditKey, isRepeatableNavigationKey, HardwareInput });
`);

function load() {
  let now = 1000;
  const context = {
    Date: class extends Date { static now() { return now; } },
    Math, Number, Map, JSON, console,
  };
  const api = vm.runInNewContext(code, context);
  return { api, advance: ms => { now += ms; } };
}

test('Mac keypad retains extended Enter, separator and equals across cancellation',()=>{
  const {api}=load();
  const events=[];
  const input=new api.HardwareInput(batch=>{events.push(...batch);return true;},()=>true);
  input.setGate(true,true,true);
  for(const code of [2054,2119,2118,2120])assert.equal(input.key(code,true),true);
  assert.deepEqual(events.map(e=>e.key),[13,0xe8,108,0x92]);
  assert.equal(input.cancel(),true);
  assert.deepEqual(events.slice(4).map(e=>e.key),[0x92,108,0xe8,13]);
  assert.equal(api.harmonyKeyToVk(2119),13);
  assert.equal(api.harmonyKeyToVk(2118),108);
  assert.equal(api.harmonyKeyToVk(2120),undefined);
});
const BACKSPACE = 2055;
const TAB = 2049;
const DELETE = 2071;
const KEY_A = 2017;
const CTRL_LEFT = 2072;
const ALT_LEFT = 2045;
const DPAD_RIGHT = 2015;
const same = (actual, expected) => assert.equal(JSON.stringify(actual), JSON.stringify(expected));

test('Mac physical swaps are bidirectional and side preserving, other targets retain every VK', () => {
  const { api } = load();
  const codes = [2072,2073,2045,2046,2076,2077,2047,2048,2119,2120];
  const expected = {
    standard:[162,163,164,165,91,92,160,161,0xe8,0x92],
    ctrl:[91,92,164,165,162,163,160,161,0xe8,0x92],
    alt:[162,163,91,92,164,165,160,161,0xe8,0x92],
  };
  for (const [mode, keys] of Object.entries(expected)) {
    assert.deepEqual(codes.map(code => api.harmonyKeyToVk(code,true,mode)),keys);
    const events=[];
    const input = new api.HardwareInput(batch => {events.push(...batch);return true;},()=>true);
    input.setGate(true,true,true);
    input.setKeyboardContext('mac',mode);
    for (const code of codes) {
      assert.ok(input.key(code,true));
      assert.ok(input.key(code,false));
    }
    assert.deepEqual(events.map(e=>e.key),keys.flatMap(key=>[key,key]));
    assert.equal(input.pressedCount(),0);
    for (const target of ['windows','harmony']) {
      const output=[];
      const other=new api.HardwareInput(batch=>{output.push(...batch);return true;},()=>false);
      other.setGate(true,true,true);
      other.setKeyboardContext(target,mode);
      for(const code of codes) other.key(code,true);
      assert.deepEqual(output.map(e=>e.key),[162,163,164,165,91,92,160,161,13]);
      assert.ok(other.cancel());
    }
  }
});

test('mapping, focus, device and platform changes release original logical modifiers once', () => {
  const {api}=load();
  let mac=true, accepting=true;
  const events=[];
  const input=new api.HardwareInput(batch=>{
    if(!accepting)return false;
    events.push(...batch);return true;
  },()=>mac);
  input.setGate(true,true,true);
  input.setKeyboardContext('one','ctrl');
  input.key(2073,true);input.key(2076,true);
  accepting=false;
  assert.equal(input.setKeyboardContext('one','alt'),false);
  assert.equal(input.pressedCount(),2);
  accepting=true;
  assert.ok(input.setKeyboardContext('one','alt'));
  assert.equal(input.key(2073,false),false);
  input.key(2045,true);
  input.setGate(true,false,true);
  assert.equal(input.pressedCount(),0);
  input.setGate(true,true,true);
  input.key(2077,true);
  input.setKeyboardContext('two','alt');
  input.key(2046,true);
  mac=false;
  input.setKeyboardContext('two','alt');
  input.key(2046,true);
  input.cancel();
  assert.deepEqual(events.filter(e=>e.action==='kbd_release').map(e=>e.key),[162,92,91,165,92,165]);
  assert.equal(input.pressedCount(),0);
});

test('physical Ctrl+Alt+Enter always exits Mac fullscreen and capture, swapped Meta combos do not', () => {
  const {api}=load();
  const desktop=source('RemoteDesktop.ets');
  const method=desktop.slice(desktop.indexOf('  private physicalKey('),desktop.indexOf("  @State private desktopFileProgress"));
  for(const mode of ['standard','ctrl','alt']){
    for(const side of [0,1]){
      const events=[];
      let exits=0;
      const input=new api.HardwareInput(batch=>{events.push(...batch);return true;},()=>true);
      input.setGate(true,true,true);input.setKeyboardContext('mac',mode);
      const page=vm.runInNewContext(stripTypeScriptTypes('new class { '+method+' }()'),{
        session:{macTarget:true},pcHost:{supported:true},windowPolicy:{exitRemoteImmersive(){exits++;}},
        KeySource:{Keyboard:1,JOYSTICK:2},KeyType:{Down:1,Up:2},
        harmonyKeyToVk:api.harmonyKeyToVk,isAtomicEditKey:api.isAtomicEditKey,
      });
      Object.assign(page,{hardware:input,externalKeyboard:true,remoteFullscreen:true,hardwareGates(){},safeReset(){input.cancel();}});
      const press=code=>page.physicalKey({keyCode:code,keySource:1,type:1,stopPropagation(){}});
      if(mode!=='standard'){
        press(2076+side);press((mode==='ctrl'?2045:2072)+side);press(2054);
        assert.equal(exits,0);input.cancel();events.length=0;
      }
      press(2072+side);press(2045+side);
      assert.equal(press(side?2119:2054),true);
      assert.equal(exits,1);
      assert.equal(page.externalKeyboard,false);
      assert.equal(input.pressedCount(),0);
      assert.ok(events.every(e=>e.key!==13&&e.key!==0xe8));
    }
  }
});

function recorder(accept = true) {
  const batches = [];
  const sink = events => {
    batches.push(events.map(event => ({ action: event.action, key: event.key })));
    return accept;
  };
  return { batches, sink };
}

function hardware(api, sink) {
  const input = new api.HardwareInput(sink);
  input.setGate(true, true, true);
  return input;
}

test('unmodified Backspace sends one atomic press+release batch and Up sends nothing extra', () => {
  const { api } = load();
  const { batches, sink } = recorder();
  const input = hardware(api, sink);
  assert.equal(api.harmonyKeyToVk(BACKSPACE), 8);
  assert.equal(input.key(BACKSPACE, true), true);
  same(batches, [[{ action: 'kbd_press', key: 8 }, { action: 'kbd_release', key: 8 }]]);
  assert.equal(input.key(BACKSPACE, false), true);
  assert.equal(batches.length, 1);
  assert.equal(input.pressedCount(), 0);
});

test('unmodified Delete sends one atomic press+release batch and Up sends nothing extra', () => {
  const { api } = load();
  const { batches, sink } = recorder();
  const input = hardware(api, sink);
  assert.equal(api.harmonyKeyToVk(DELETE), 46);
  assert.equal(input.key(DELETE, true), true);
  same(batches, [[{ action: 'kbd_press', key: 46 }, { action: 'kbd_release', key: 46 }]]);
  assert.equal(input.key(DELETE, false), true);
  assert.equal(batches.length, 1);
});

test('held Backspace auto-repeat throttles at 140ms and skips congested ticks', () => {
  const { api, advance } = load();
  const { batches, sink } = recorder();
  const input = hardware(api, sink);
  assert.equal(input.key(BACKSPACE, true), true);
  advance(100);
  assert.equal(input.key(BACKSPACE, true), true);
  assert.equal(batches.length, 1, 'repeat inside 140ms is throttled');
  advance(40);
  assert.equal(input.key(BACKSPACE, true), true);
  assert.equal(batches.length, 2, 'repeat at 140ms is emitted');
  advance(200);
  let congested = true;
  input.setCongestionCheck(() => congested);
  assert.equal(input.key(BACKSPACE, true), true);
  assert.equal(batches.length, 2, 'congested repeat tick is skipped');
  congested = false;
  advance(200);
  assert.equal(input.key(BACKSPACE, true), true);
  assert.equal(batches.length, 3, 'repeat resumes once congestion clears');
});

test('held direction key replays OS repeat and releases only on Up', () => {
  const { api, advance } = load();
  const { batches, sink } = recorder();
  const input = hardware(api, sink);
  assert.equal(api.isRepeatableNavigationKey(39), true);
  assert.equal(input.key(DPAD_RIGHT, true), true);
  advance(140);
  assert.equal(input.key(DPAD_RIGHT, true), true);
  same(batches, [[{ action: 'kbd_press', key: 39 }], [{ action: 'kbd_press', key: 39 }, { action: 'kbd_release', key: 39 }]]);
  assert.equal(input.key(DPAD_RIGHT, false), true);
  same(batches.at(-1), [{ action: 'kbd_release', key: 39 }]);
  assert.equal(input.pressedCount(), 0);
});

test('cancel releases non-atomic keys but never re-releases an atomic edit key', () => {
  const { api } = load();
  const { batches, sink } = recorder();
  const input = hardware(api, sink);
  assert.equal(input.key(BACKSPACE, true), true);
  assert.equal(input.key(KEY_A, true), true);
  assert.equal(input.cancel(), true);
  const released = batches.at(-1).filter(event => event.action === 'kbd_release').map(event => event.key);
  assert.equal(released.includes(8), false, 'atomic Backspace must not send kbd_release');
  assert.equal(released.includes(65), true, 'held A still gets its release');
  assert.equal(input.pressedCount(), 0);
});

test('Ctrl+Backspace keeps separate raw press and release events', () => {
  const { api } = load();
  const { batches, sink } = recorder();
  const input = hardware(api, sink);
  assert.equal(input.key(CTRL_LEFT, true), true);
  assert.equal(input.key(BACKSPACE, true), true);
  same(batches, [[{ action: 'kbd_press', key: 162 }], [{ action: 'kbd_press', key: 8 }]]);
  assert.equal(input.key(BACKSPACE, false), true);
  same(batches.at(-1), [{ action: 'kbd_release', key: 8 }]);
  assert.equal(input.key(CTRL_LEFT, false), true);
  same(batches.at(-1), [{ action: 'kbd_release', key: 162 }]);
});

test('holding Backspace then pressing Ctrl suppresses subsequent unmodified repeats', () => {
  const { api, advance } = load();
  const { batches, sink } = recorder();
  const input = hardware(api, sink);
  assert.equal(input.key(BACKSPACE, true), true);
  assert.equal(batches.length, 1);
  assert.equal(input.key(CTRL_LEFT, true), true);
  const afterCtrl = batches.length;
  advance(500);
  assert.equal(input.key(BACKSPACE, true), true);
  assert.equal(batches.length, afterCtrl, 'a held modifier suppresses atomic auto-repeat');
});

test('ordinary key A keeps separate raw press and release events', () => {
  const { api } = load();
  const { batches, sink } = recorder();
  const input = hardware(api, sink);
  assert.equal(input.key(KEY_A, true), true);
  same(batches, [[{ action: 'kbd_press', key: 65 }]]);
  assert.equal(input.key(KEY_A, false), true);
  same(batches.at(-1), [{ action: 'kbd_release', key: 65 }]);
  assert.equal(batches.length, 2);
});

test('unmodified Tab sends one atomic press+release batch and Up/cancel send nothing extra', () => {
  const { api } = load();
  const { batches, sink } = recorder();
  const input = hardware(api, sink);
  assert.equal(api.harmonyKeyToVk(TAB), 9);
  assert.equal(input.key(TAB, true), true);
  same(batches, [[{ action: 'kbd_press', key: 9 }, { action: 'kbd_release', key: 9 }]]);
  assert.equal(input.cancel(), true);
  assert.equal(batches.length, 1);
  assert.equal(input.key(TAB, true), true);
  assert.equal(input.key(TAB, false), true);
  assert.equal(batches.length, 2);
  assert.equal(input.pressedCount(), 0);
});

test('Alt+Tab keeps separate raw press and release events', () => {
  const { api } = load();
  const { batches, sink } = recorder();
  const input = hardware(api, sink);
  assert.equal(input.key(ALT_LEFT, true), true);
  assert.equal(input.key(TAB, true), true);
  same(batches, [[{ action: 'kbd_press', key: 164 }], [{ action: 'kbd_press', key: 9 }]]);
  assert.equal(input.key(TAB, false), true);
  same(batches.at(-1), [{ action: 'kbd_release', key: 9 }]);
  assert.equal(input.key(ALT_LEFT, false), true);
  same(batches.at(-1), [{ action: 'kbd_release', key: 164 }]);
});

test('Cmd+Tab dropping Tab Up releases VK_TAB when Cmd is released on Mac', () => {
  const { api } = load();
  const { batches, sink } = recorder();
  const input = new api.HardwareInput(sink, () => true);
  input.setGate(true, true, true);
  assert.equal(input.key(2076, true), true); // Left Cmd down
  assert.equal(input.key(TAB, true), true);  // non-atomic Tab down
  same(batches, [[{ action: 'kbd_press', key: 91 }], [{ action: 'kbd_press', key: 9 }]]);
  // Tab Up swallowed; releasing Cmd must release VK_TAB first, then Cmd.
  assert.equal(input.key(2076, false), true);
  same(batches.at(-1), [{ action: 'kbd_release', key: 9 }, { action: 'kbd_release', key: 91 }]);
  assert.equal(input.pressedCount(), 0);
  // Windows target keeps existing modifier-release behavior unchanged.
  const win = recorder();
  const winInput = new api.HardwareInput(win.sink, () => false);
  winInput.setGate(true, true, true);
  assert.equal(winInput.key(2076, true), true);
  assert.equal(winInput.key(TAB, true), true);
  assert.equal(winInput.key(2076, false), true);
  same(win.batches.at(-1), [{ action: 'kbd_release', key: 91 }]);
  assert.equal(winInput.pressedCount(), 1);
});

test('stale modifier KeyUp before plain Tab is cleared and Tab sends atomic press+release', () => {
  const { api } = load();
  const events = [];
  const input = new api.HardwareInput(batch => { events.push(batch); return true; }, () => true);
  input.setGate(true, true, true);
  const desktop = source('RemoteDesktop.ets');
  const method = desktop.slice(desktop.indexOf('  private physicalKey('), desktop.indexOf('  @State private desktopFileProgress'));
  const page = vm.runInNewContext(stripTypeScriptTypes('new class { ' + method + ' }()'), {
    session: { macTarget: true },
    pcHost: { supported: true },
    windowPolicy: { exitRemoteImmersive() {} },
    KeySource: { Keyboard: 1, JOYSTICK: 2 },
    KeyType: { Down: 1, Up: 2 },
    harmonyKeyToVk: api.harmonyKeyToVk,
    isAtomicEditKey: api.isAtomicEditKey,
    shouldInterceptPasteShortcut: () => false,
  });
  Object.assign(page, {
    dragRoom: -1, hardware: input, externalKeyboard: true, imeFocused: false,
    keyboard: false, canvasFocused: true, proxyPasteConsumedV: false,
    hardwareGates() {}, safeReset() { input.cancel(); },
  });
  const makeEvent = (keyCode, type, modState = false) => {
    let stopped = false;
    return {
      keyCode, keySource: 1, type,
      getModifierKeyState: () => modState,
      stopPropagation() { stopped = true; },
      get stopped() { return stopped; },
    };
  };
  // Simulate Shift down whose KeyUp was lost while canvas stayed focused.
  const shiftDown = makeEvent(2047, 1, true);
  assert.equal(page.physicalKey(shiftDown), true);
  assert.equal(input.hasPressedModifier(), true);
  // Next plain Tab reports all OS modifiers up: must release Shift, then send atomic Tab.
  const tabDown = makeEvent(TAB, 1, false);
  assert.equal(page.physicalKey(tabDown), true);
  assert.equal(tabDown.stopped, true);
  same(events, [
    [{ action: 'kbd_press', key: 160 }],
    [{ action: 'kbd_release', key: 160 }],
    [{ action: 'kbd_press', key: 9 }, { action: 'kbd_release', key: 9 }],
  ]);
  assert.equal(input.hasPressedModifier(), false);
  // Stray Tab Up in PC capture mode must stop propagation so ArkUI cannot jump focus.
  assert.equal(page.physicalKey(makeEvent(TAB, 2, false)), true);
  const strayTabUp = makeEvent(TAB, 2, false);
  assert.equal(page.physicalKey(strayTabUp), true);
  assert.equal(strayTabUp.stopped, true);
});
