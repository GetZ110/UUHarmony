'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { stripTypeScriptTypes } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '../entry/src/main/ets', file), 'utf8');
const code = ['pc/PcDownloads.ets',
  'pc/PcTransferLocations.ets', 'pc/PcHostModel.ets', 'pc/PcSharePreferences.ets', 'pc/PcHostService.ets']
  .map(read).join('\n').replace(/^import .*$/gm, '').replace(/^export /gm, '')
  .replace("import('./PcHostNative')", 'Promise.resolve({hostNative})')
  .replace("import('./PcReceiveNative')", 'Promise.resolve({receiveNative})');
const script = new vm.Script(stripTypeScriptTypes(code + '\npcHost', { mode: 'transform' }));
const tick = () => new Promise(resolve => setImmediate(resolve));

test('the PC cover contains the full image at 110 vp and keeps the sync destination and errors', () => {
  const cover = read('pages/PcDeviceCover.ets');
  assert.doesNotMatch(cover, /previewRatio|DEVICE_COVER_RATIO|\.aspectRatio\(|\.crop\(/);
  assert.match(cover, /Image\(this\.preview\).*\.objectFit\(ImageFit\.Contain\)\.width\('100%'\)\.height\(110\)/);
  assert.match(cover, /const picture = this\.preview;[\s\S]*packer\.packToData\(picture,/);
  assert.doesNotMatch(cover, /可选用和桌面相同的图片/);
  assert.match(cover, /确认同步后，图片将显示在 UU 设备卡片上。/);
  assert.match(cover, /if \(this\.message\) \{ Text\(this\.message\)/);
  assert.match(read('pages/PcShare.ets'), /PcDeviceCover\(\{online: this\.share\.online === true\}\)/);
});

test('PC sharing switches align and retain the sound limitation and assistance trust warnings', () => {
  const share = read('pages/PcShare.ets');
  const assistance = read('pages/Assistance.ets');
  for (const [page,label] of [[share,'共享系统声音'], [share,'离开前准备主屏'], [assistance,'允许他人远程协助']]) {
    const start = page.indexOf("Text('" + label + "')");
    assert.ok(start >= 0, label);
    const row = page.slice(start, page.indexOf("}.width('100%')", start) + 100);
    assert.match(row, /^Text\(.*\.fontSize\(UiFont\.body\).*\.layoutWeight\(1\)\s*Toggle\(/);
    assert.ok(row.includes("}.width('100%').constraintSize({minHeight:48}).alignItems(VerticalAlign.Center)"), label);
  }
  assert.match(share, /受系统授权与应用音频捕获策略限制/);
  assert.match(assistance, /仅向可信的人提供设备 ID 和临时验证码/);
  assert.match(share, /远程协助码已移至『远程协助』/);
  assert.doesNotMatch(share, /setAssistance|resetCode|revealCode|this\.share\.code/);
  assert.match(assistance, /if\(pcHost\.supported\)\{this\.localDevice\(\)\}/);
  assert.match(assistance, /if\(pcHost\.supported\)\{\s*this\.offShare=pcHost\.observe/);
  assert.match(assistance, /isOn:this\.share\.assistance[\s\S]+pcHost\.setAssistance\(value\)/);
  assert.match(assistance, /pcHost\.resetCode\(\)/);
  assert.match(assistance, /pasteboard\.ShareOption\.LOCALDEVICE/);
  assert.match(read('pc/PcHostModel.ets'), /type==='2in1'\|\|type==='pc'/);
});

// Each boot starts a new VM with cold native flags. Only flushed settings survive.
async function boot(disk = new Map(), options = {}) {
  const owner = options.owner || 'account-a';
  const stores = new Map();
  const preferences = { getPreferencesSync(_, {name}) {
    if (!stores.has(name)) {
      const data = new Map(disk.get(name));
      stores.set(name, {
        getSync: (key, fallback) => data.has(key) ? data.get(key) : fallback,
        putSync: (key, value) => data.set(key, value),
        flush: async () => disk.set(name, new Map(data))
      });
    }
    return stores.get(name);
  }};
  const state = { online: true, serverRunning: true, assistanceDeviceId: options.id ?? 'ready',
    assistanceEnabled: false, assistanceCode: 'temporary', receiving: false, granted: options.granted ?? true,
    prompts: 0, opens: 0, closes: 0, changes: [] };
  const hostNative = {
    initialize: () => 0, adoptLegacyAccount: () => 0, bindSharedAccount: () => 0,
    configureDisplay: () => 0, startHost: () => 0, getState: () => state,
    setAssistanceEnabled(value) {
      if (options.fail) return -1;
      state.assistanceEnabled = value;
      return 0;
    },
    async stopAsync() { state.online = state.serverRunning = state.receiving = state.assistanceEnabled = false; return 0; },
    clearSharedAccount: () => 0
  };
  const receiveNative = {
    isReceiving: () => state.receiving,
    async setReceiving(value, fd, root) {
      if (options.fail) return -1;
      if (value && options.blockEnable) await options.blockEnable;
      state.changes.push([value, fd, root]);
      state.receiving = value;
      return 0;
    }
  };
  const displayInfo = { id: 1, width: 1280, height: 720 };
  const host = script.runInNewContext({
    preferences, hostNative, receiveNative, deviceInfo: { deviceType: '2in1' },
    display: { getAllDisplays: async () => [displayInfo], getDefaultDisplaySync: () => displayInfo },
    session: {}, pcPrivacy: { attach() {}, stop() {} }, ownsLegacyData: () => true,
    accountMeta: { defaultSlot: () => 0, observeDefault: () => () => {} },
    client: { slotClient: () => ({slot: 0, view: {loggedIn: true, wallpaperAccountKey: owner}}), monitorSlots: () => () => {} },
    Environment: { getUserDownloadDir: () => '/Downloads' },
    bundleManager: { BundleFlag: {}, getBundleInfoForSelfSync: () => ({ appInfo: { accessTokenId: 1 } }) },
    abilityAccessCtrl: { GrantStatus: { PERMISSION_GRANTED: 0 }, createAtManager: () => ({
      checkAccessTokenSync: (_, permission) => permission === 'ohos.permission.READ_WRITE_DOWNLOAD_DIRECTORY' && state.granted ? 0 : -1,
      requestPermissionsFromUser: async () => { state.prompts++; return {authResults: [-1]}; }
    }) },
    canIUse: () => options.folderAuth !== false,
    fileShare: { OperationMode: {READ_MODE: 1, WRITE_MODE: 2}, async activatePermission(policies) {
      if (policies[0].operationMode !== 3 || options.revoked) throw Error('no grant');
    }},
    fileIo: { OpenMode: { READ_ONLY: 1, NOFOLLOW: 2 }, access: async () => true, lstat: async () => ({isDirectory: () => true}),
      async open() { state.opens++; if (options.blockOpen) await options.blockOpen; return { fd: 8 }; },
      async close() { state.closes++; } },
    setInterval: () => 1, clearInterval() {}, setTimeout, clearTimeout
  });
  const poll = async () => { host.update(); await tick(); host.update(); };
  await host.initialize({filesDir: '/sandbox'});
  await tick();
  await poll();
  return { host, state, poll };
}

test('online host defaults to an authorized Downloads folder without opening PcShare or saving the default', async () => {
  const disk = new Map();
  const {state, host, poll} = await boot(disk);
  await poll();
  assert.equal(host.view.receiving, true);
  assert.deepEqual(state.changes, [[true, 8, '/Downloads/UUHarmony']]);
  assert.equal(state.opens, state.closes);
  assert.equal(state.prompts, 0);
  assert.equal(disk.size, 0);
  state.granted = false;
  host.onForeground();
  await poll();
  assert.equal(host.view.receiving, false);
  assert.match(host.view.receiveMessage, /授权/);
  assert.equal(disk.size, 0);
});

test('no grant prevents automatic Downloads reception and restore never prompts', async () => {
  const {state, host, poll} = await boot(new Map(), {granted: false});
  assert.equal(state.prompts, 0);
  assert.equal(state.opens, 0);
  assert.equal(host.view.receiving, false);
  host.setReceiving(true);
  await poll();
  assert.equal(state.prompts, 1);
  assert.equal(host.view.receiving, false);
  state.granted = true;
  host.onForeground();
  await poll();
  assert.equal(host.view.receiving, true);
});

test('only a usable persisted read/write folder restores in picker mode', async () => {
  const disk = new Map([['uu.pc.transfer_locations', new Map([['receive', 'file://folder/inbox']])]]);
  const ok = await boot(disk, {granted: false});
  assert.deepEqual(ok.state.changes, [[true, 8, 'file://folder/inbox']]);
  for (const opt of [{revoked: true}, {folderAuth: false}]) {
    const denied = await boot(disk, opt);
    assert.equal(denied.state.opens, 0);
    assert.equal(denied.host.view.receiving, false);
  }
});

test('changing the folder rechecks access but keeps an explicit off preference', async () => {
  const { host, state, poll } = await boot(new Map(), {granted: false});
  state.granted = true;
  host.refreshReceiveFolder();
  await poll();
  assert.equal(host.view.receiving, true);
  host.setReceiving(false);
  await poll();
  host.refreshReceiveFolder();
  await poll();
  assert.equal(host.view.receiving, false);
  assert.equal(state.opens, 1);
  assert.equal(state.prompts, 0);
});

test('manual choices survive cold starts, foreground and lost grants, scoped to the host owner', async () => {
  const disk = new Map();
  const first = await boot(disk);
  assert.equal(first.host.view.assistance, false);
  first.host.setReceiving(false);
  first.host.setAssistance(true);
  await first.poll();
  assert.deepEqual([...disk.get('uu.pc.host')].sort(), [['assistance.account-a', true], ['receiving.account-a', false]]);
  const second = await boot(disk, {id: ''});
  assert.equal(second.host.view.receiving, false);
  assert.equal(second.state.opens, 0);
  assert.equal(second.host.view.assistance, false);
  second.state.assistanceDeviceId = 'now-ready';
  await second.poll();
  assert.equal(second.host.view.assistance, true);
  second.state.assistanceEnabled = false;
  second.host.onForeground();
  await second.poll();
  assert.equal(second.host.view.assistance, true);
  assert.equal(second.host.view.receiving, false);
  const other = await boot(disk, {owner: 'account-b'});
  assert.equal(other.host.view.assistance, false);
  assert.equal(other.host.view.receiving, true);
  second.host.setReceiving(true);
  second.host.setAssistance(false);
  await second.poll();
  const third = await boot(disk, {granted: false});
  assert.equal(third.host.view.receiving, false);
  assert.equal(third.host.view.assistance, false);
  assert.equal(third.state.prompts, 0);
  assert.equal(disk.get('uu.pc.host').get('receiving.account-a'), true);
  third.state.granted = true;
  third.host.onForeground();
  await third.poll();
  assert.equal(third.host.view.receiving, true);
});

test('reconnecting restores both switches even if the device ID is unchanged', async () => {
  const disk = new Map([['uu.pc.host', new Map([['assistance.account-a', true]])]]);
  const {state, host, poll} = await boot(disk);
  assert.equal(host.view.assistance, true);
  state.online = state.assistanceEnabled = state.receiving = false;
  await poll();
  assert.equal(host.view.receiving, false);
  assert.equal(host.view.assistance, false);
  state.online = true;
  await poll();
  assert.equal(host.view.receiving, true);
  assert.equal(host.view.assistance, true);
  assert.equal(state.prompts, 0);
  assert.equal(state.opens, 2);
});

test('failed native operations and an old directory handle cannot grant or save access', async () => {
  const disk = new Map();
  const failed = await boot(disk, {fail: true});
  failed.host.setReceiving(true);
  failed.host.setAssistance(true);
  await failed.poll();
  assert.equal(failed.host.view.receiving, false);
  assert.ok(failed.host.view.receiveMessage && failed.host.view.assistanceMessage);
  assert.equal(disk.size, 0);
  let release;
  const blockOpen = new Promise(resolve => { release = resolve; });
  const paused = await boot(disk, {blockOpen});
  assert.equal(paused.state.opens, 1);
  await paused.host.stop();
  release();
  await tick();
  assert.equal(paused.state.closes, 1);
  assert.equal(paused.state.changes.length, 0);
  const blockEnable = new Promise(resolve => { release = resolve; });
  const stopping = await boot(disk, {blockEnable});
  await stopping.host.stop();
  release();
  await tick();
  assert.equal(stopping.state.closes, 1);
  assert.deepEqual(stopping.state.changes.map(([enabled]) => enabled), [true, false]);
  assert.equal(stopping.state.receiving, false);
  assert.equal(disk.size, 0);
});
