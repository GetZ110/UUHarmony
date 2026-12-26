'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { stripTypeScriptTypes } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = name => fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/pages', name), 'utf8');
const model = read('DeviceListModel.ts') + '\n' + read('LivePreviewModel.ts');
const { deviceCards, visibleDeviceCards, detailSessionInvalidated } = vm.runInNewContext(
  stripTypeScriptTypes(model.replace(/^export /gm, '') + '\n({deviceCards, visibleDeviceCards, detailSessionInvalidated})'));
const key = 'a'.repeat(64);
const card = (fields, current = false) => deviceCards([{
  key, current, fields: { status: 'CONNECTED', name: '测试设备', ...fields }
}], false)[0];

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
    assert.equal(row.connectable, platform === 1);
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
