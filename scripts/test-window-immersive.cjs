'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { stripTypeScriptTypes } = require('node:module');
const vm = require('node:vm');

const root = path.join(__dirname, '../entry/src/main');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const page = name => read('ets/pages/' + name + '.ets');
const colors = theme => Object.fromEntries(JSON.parse(read('resources/' + theme + '/element/color.json'))
  .color.map(({ name, value }) => [name, value.toLowerCase()]));
const policySource = page('WindowPolicy').replace(/^import\s+\{[^}]+\}\s+from [^;]+;/gm, '');

function policyFixture(type, initialTheme = 'base') {
  const calls = [], timers = new Map(), storage = {};
  const areas = {system: [72, 0], cutout: [84, 0], indicator: [0, 48]};
  const theme = colors(initialTheme);
  let rejectFullscreen = false, sequence = 0, visible = true;
  const main = {
    getWindowDecorVisible: () => visible,
    setWindowDecorVisible(value) { visible = value; calls.push(['decor', value]); },
    getWindowDecorHeight: () => 40, getDecorButtonStyle: () => ({}),
    setWindowDecorHeight() {}, setDecorButtonStyle() {}, setWindowTitleMoveEnabled() {},
    getTitleButtonRect: () => ({width: 138, right: 8, top: 4, height: 32}),
    getWindowStatus: () => 0,
    on(name, fn) { calls.push(['listen', name]); }, off(name) { calls.push(['unlisten', name]); },
    getUIContext: () => ({px2vp: value => value / 2}),
    getWindowProperties: () => ({windowRect: {width: 1080, height: 2340}}),
    getWindowAvoidArea(kind) {
      const [top, bottom] = areas[kind] || [0, 0];
      return {topRect: {height: top}, bottomRect: {height: bottom}, leftRect: {width: 0}, rightRect: {width: 0}};
    },
    async setPreferredOrientation(value) { calls.push(['orientation', value]); },
    async setWindowLayoutFullScreen(value) {
      calls.push(['fullscreen', value]);
      if (rejectFullscreen) { throw { code: 1300002 }; }
    },
    async setWindowSystemBarEnable(value) { calls.push(['enable', value]); },
    setWindowBackgroundColor(value) { calls.push(['background', value]); },
    async setWindowSystemBarProperties(value) { calls.push(['bars', value]); }
  };
  const api = vm.runInNewContext(
    stripTypeScriptTypes(policySource.replace(/^export /gm, ''), { mode: 'transform' }) + '\n({ WindowPolicy })',
    {
      deviceInfo: { deviceType: type }, remoteLayout: () => ({}), hilog: { warn() {}, info() {} },
      window: { WindowStatusType: { UNDEFINED: 0 }, Orientation: { UNSPECIFIED: 0, AUTO_ROTATION_RESTRICTED: 1 },
        AvoidAreaType: { TYPE_CUTOUT: 'cutout', TYPE_SYSTEM: 'system', TYPE_NAVIGATION_INDICATOR: 'indicator' } },
      ConfigurationConstant: { ColorMode: {} }, $r: name => ({ id: name.split('.').pop() }),
      AppStorage: { setOrCreate(key, value) { storage[key] = value; } },
      setTimeout(fn) { timers.set(++sequence, fn); return sequence; }, clearTimeout(id) { timers.delete(id); }
    });
  const policy = new api.WindowPolicy(true);
  policy.attach({ getMainWindowSync: () => main },
    { resourceManager: { getColorSync: id => parseInt('ff' + theme[id].slice(1), 16) } });
  const last = kind => [...calls].reverse().find(call => call[0] === kind)?.[1];
  const all = kind => calls.filter(call => call[0] === kind).map(call => call[1]);
  return { policy, theme, calls, last, all, reject(value) { rejectFullscreen = value; } };
}

test('mobile immersive sync asserts full-screen layout, transparent bars and themed window background', async () => {
  const fixture = policyFixture('phone');
  fixture.reject(true);
  await fixture.policy.refreshSystemBars();
  fixture.reject(false);
  await fixture.policy.refreshSystemBars();
  assert.equal(fixture.last('fullscreen'), true);
  assert.equal(fixture.last('background'), '#fff4f6fa');
  const bars = fixture.last('bars');
  assert.equal(bars.statusBarColor, '#00000000');
  assert.equal(bars.navigationBarColor, '#00000000');
  assert.equal(bars.statusBarContentColor, '#ff182334');
  assert.equal(bars.navigationBarContentColor, '#ff182334');
  assert.equal(bars.enableStatusBarAnimation, false);
  assert.equal(bars.enableNavigationBarAnimation, false);
});

test('dark theme and foreground refresh keep transparent bars and follow the themed background', async () => {
  const fixture = policyFixture('phone');
  await fixture.policy.serial;
  Object.assign(fixture.theme, colors('dark'));
  await fixture.policy.refreshSystemBars();
  await fixture.policy.refreshSystemBars();
  const bars = fixture.last('bars');
  assert.equal(bars.statusBarColor, '#00000000');
  assert.equal(bars.navigationBarColor, '#00000000');
  assert.equal(bars.statusBarContentColor, '#ffedf2fa');
  assert.equal(bars.navigationBarContentColor, '#ffedf2fa');
  assert.equal(fixture.last('background'), '#ff10151e');
  assert.equal(fixture.last('fullscreen'), true);
  assert.equal(fixture.all('decor').length, 0);
});

test('phone remote mode hides system bars while keeping transparent bar properties and dark desktop background', async () => {
  const fixture = policyFixture('phone');
  fixture.policy.setRemoteOrientation(2);
  await fixture.policy.applyRemote(true);
  await fixture.policy.serial;
  assert.equal(fixture.last('enable').length, 0);
  assert.equal(fixture.last('background'), '#FF03070D');
  assert.equal(fixture.last('fullscreen'), true);
  const bars = fixture.last('bars');
  assert.equal(bars.statusBarColor, '#00000000');
  assert.equal(bars.navigationBarColor, '#00000000');
  assert.equal(bars.statusBarContentColor, '#FFF2F5FA');
  assert.equal(fixture.policy.getRemoteOrientation(), 2);
  await fixture.policy.applyRemote(false);
  assert.equal(fixture.policy.getRemoteOrientation(), 0);
});

test('entry abilities resync immersive state after content load, foreground and configuration changes', () => {
  const entry = read('ets/entryability/EntryAbility.ets');
  assert.match(entry, /windowPolicy\.attach\(stage,this\.context\);/);
  assert.match(entry, /loadContent\('pages\/Index',\s*\(err: BusinessError\) => \{[\s\S]*?windowPolicy\.refreshSystemBars\(\);/);
  assert.match(entry, /onConfigurationUpdate\([^)]*\):void \{windowPolicy\.refreshSystemBars\(\)/);
  assert.match(entry, /onForeground\(\):void \{[\s\S]*?windowPolicy\.refreshSystemBars\(\)/);
  assert.match(entry, /WindowStageEventType\.ACTIVE\)\{session\.setWindowActive\(true\);windowPolicy\.refreshSystemBars\(\)/);
  const detached = read('ets/viewability/DetachedViewAbility.ets');
  assert.match(detached, /loadContent\('pages\/DetachedView',\s*storage\)\.then\(\(\) => \{ this\.policy\.refreshSystemBars\(\); \}\)/);
  assert.match(detached, /onConfigurationUpdate\([^)]*\):void\{this\.policy\.refreshSystemBars\(\)/);
  assert.match(detached, /onForeground\(\): void \{ this\.policy\.setScreenForeground\(true\); this\.policy\.refreshSystemBars\(\)/);
});

test('immersive sync keeps PC immersive title dragging and mobile page safe-area layout unchanged', () => {
  const policy = page('WindowPolicy');
  assert.match(policy, /setWindowTitleMoveEnabled\(false\);current\.setWindowDecorVisible\(false\)/);
  assert.match(policy, /startWindowMove\(\):void[\s\S]*?startMoving\(\)/);
  assert.match(policy, /toggleWindowSize\(\):void \{if\(this\.homeChromeActive\)\{this\.toggleRemoteWindowSize\(\);\}\}/);
  for (const name of ['Index', 'Devices', 'RemoteDesktop', 'Terminal']) {
    const source = page(name).replace(/\s/g, '');
    assert.ok(source.includes('.expandSafeArea([SafeAreaType.SYSTEM],[SafeAreaEdge.TOP,SafeAreaEdge.BOTTOM])'), name);
  }
  const desktop = page('RemoteDesktop');
  assert.match(desktop, /\.backgroundColor\('#03070D'\)\.expandSafeArea\(\[SafeAreaType\.SYSTEM\],\[SafeAreaEdge\.TOP,SafeAreaEdge\.BOTTOM\]\)/);
  const terminal = page('Terminal');
  assert.match(terminal, /setKeyboardAvoidMode\(KeyboardAvoidMode\.RESIZE\)/);
});
