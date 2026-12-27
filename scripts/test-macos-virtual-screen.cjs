'use strict';
// Batch 4 ②: Mac ordinary virtual screen create/delete (screenType=1 only).
// Pure offline checks of DisplayModel helpers, AdvancedClient command/error
// mapping, and SessionClient / RemoteDesktop / panel role gates. No real device.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const pageSource = name => read('entry/src/main/ets/pages/' + name);
const tsCode = text => stripTypeScriptTypes(text.replace(/^import .*$/gm, '').replace(/^export /gm, ''));

const M = vm.runInNewContext(tsCode(pageSource('DisplayModel.ts')) +
  '\n({ MAC_VIRTUAL_SCREEN_HINT, MAC_VIRTUAL_MAX_COUNT, macVirtualScreens, macOrdinaryVirtualScreen, virtualDisplayErrorText, virtualDisplayStatus, displayErrorText });', {});

const advFull = pageSource('AdvancedClient.ets');
const vsStart = advFull.indexOf('  async virtualScreen(create:boolean');
const vsEnd = advFull.indexOf('  // Physical resolution / DPI change.', vsStart);
assert.ok(vsStart > 0 && vsEnd > vsStart);
const vsMethod = advFull.slice(vsStart, vsEnd);
const Adv = vm.runInNewContext(tsCode(
  'export class Harness {' + vsMethod + '\n}'
) + '\n({ Harness });', {
  virtualDisplayErrorText: M.virtualDisplayErrorText,
  virtualDisplayStatus: M.virtualDisplayStatus,
  displayStatus: (s) => (s && s.inventoryReceived ? 'ready' : ''),
});

function makeClient(reply, options = {}) {
  const sent = [];
  const view = { controls: undefined, virtualScreenText: '' };
  const ctx = Object.assign(new Adv.Harness(), { run: 1, view, foreground: options.foreground !== false, show() {} });
  ctx.send = async (cmd) => {
    sent.push(cmd);
    if (options.throwError) { throw new Error('transport closed'); }
    return JSON.stringify(reply);
  };
  const runOp = async (create, id, inventory = 3) => ctx.virtualScreen(create, id, inventory);
  return { view, runOp, sent };
}

test('label and Mac ordinary virtual screen filter exclude physical (0) and super screen (2)', () => {
  assert.equal(M.MAC_VIRTUAL_SCREEN_HINT, 'Mac 普通虚拟屏（上限 4K60 无 HDR）');
  assert.equal(M.MAC_VIRTUAL_MAX_COUNT, 4);
  const rows = [
    { id: 0, screenType: 0 }, { id: 4, screenType: 1 }, { id: 7, screenType: 2 }, { id: 9, screenType: undefined },
  ];
  assert.deepEqual(Array.from(M.macVirtualScreens({ screens: rows }), s => s.id), [4]);
  assert.equal(M.macOrdinaryVirtualScreen(rows[0]), false);
  assert.equal(M.macOrdinaryVirtualScreen(rows[1]), true);
  assert.equal(M.macOrdinaryVirtualScreen(rows[2]), false);
});

test('virtualDisplayErrorText keeps reject/timeout/role errors non-fatal and super-screen untouched', () => {
  for (const code of ['mac_desktop_only', 'virtual_display_rejected', 'virtual_display_timeout', 'virtual_display_reply_invalid', 'text_channel_not_open', 'virtual_display_limit_reached']) {
    const text = M.virtualDisplayErrorText(code, 123);
    assert.ok(text.length >= 8, code + ' has Chinese explanation');
    assert.ok(text.includes('桌面控制不受影响') || text.includes('不可用') || text.includes('上限'), code + ': ' + text);
  }
  assert.ok(M.virtualDisplayErrorText('virtual_display_timeout').includes('当前桌面控制不受影响'));
  assert.ok(M.virtualDisplayErrorText('virtual_display_rejected', 7).includes('7'));
  assert.ok(M.displayErrorText('virtual_display_timeout').includes('超时'));
  assert.match(M.virtualDisplayErrorText('super_screen_pending'), /退出超级屏/);
  assert.match(M.virtualDisplayErrorText('virtual_display_super_active'), /实验性超级屏/);
});

test('virtualDisplayStatus distinguishes pending / ok / error states', () => {
  assert.ok(M.virtualDisplayStatus({ virtualDisplay: { state: 'pending', create: true, pending: true } }).includes('正在创建'));
  assert.ok(M.virtualDisplayStatus({ virtualDisplay: { state: 'pending', create: false, pending: true } }).includes('正在删除'));
  assert.ok(M.virtualDisplayStatus({ virtualDisplay: { state: 'error', error: 'virtual_display_timeout' } }).includes('超时'));
  assert.equal(M.virtualDisplayStatus({ virtualDisplay: { state: 'idle' } }), '');
});

test('AdvancedClient.virtualScreen sends screenType=1 create/delete and never closes session on failure', async () => {
  const create = makeClient({ sent: true, displayEpoch: 3, screens: [{ id: 0, screenType: 0 }, { id: 4, screenType: 1 }], inventoryReceived: true });
  const ok = await create.runOp(true);
  assert.equal(ok, true);
  assert.equal(create.sent.length, 1);
  assert.equal(create.sent[0].op, 'peer_advanced');
  assert.deepEqual({ ...create.sent[0].event }, { action: 'create_virtual_screen', confirmed: true, screenType: 1, width: 1920, height: 1080 });
  assert.ok(create.view.virtualScreenText.length > 0);

  const del = makeClient({ sent: true, displayEpoch: 4, screens: [{ id: 0, screenType: 0 }], inventoryReceived: true });
  await del.runOp(false, 4);
  assert.deepEqual({ ...del.sent[0].event }, { action: 'delete_virtual_screen', confirmed: true, screenType: 1, id: 4, inventoryGeneration: 3 });

  const badId = makeClient({ sent: true });
  assert.equal(await badId.runOp(false), false);
  assert.equal(await badId.runOp(false, 4, 0), false);
  assert.equal(badId.sent.length, 0);

  const rejected = makeClient({ error: 'virtual_display_rejected' });
  assert.equal(await rejected.runOp(true), false);
  assert.ok(rejected.view.virtualScreenText.includes('拒绝'));

  const timeout = makeClient({ sent: true, virtualDisplay: { state: 'error', error: 'virtual_display_timeout', pending: false } });
  await timeout.runOp(true);
  assert.ok(timeout.view.virtualScreenText.includes('超时'));

  const transportDown = makeClient(null, { throwError: true });
  assert.equal(await transportDown.runOp(true), false);
  assert.ok(transportDown.view.virtualScreenText.includes('不受影响'));

  const background = makeClient({ sent: true }, { foreground: false });
  assert.equal(await background.runOp(true), false);
  assert.equal(background.sent.length, 0);
});

test('SessionClient, RemoteDesktop and RemoteOperationsPanel gate virtual screen ops to owned Mac desktop', () => {
  const sc = pageSource('SessionClient.ets');
  assert.ok(sc.includes('macVirtualForbidden(command:AdvancedCommand)'));
  assert.ok(sc.includes("action!=='create_virtual_screen'&&action!=='delete_virtual_screen'"));
  assert.ok(sc.includes('return !this.ownedMacToolsAllowed||this.dataOnly||!this.windowActive||this.watch||!this.controlEcho||this.multiMode;'));
  assert.ok(sc.includes('this.macFilesForbidden(command)||this.macVirtualForbidden(command)'));

  const rd = pageSource('RemoteDesktop.ets');
  assert.ok(rd.includes('private macVirtualAvailable()'));
  assert.ok(rd.includes('session.macTarget && this.ownedFilesAvailable()'));
  assert.ok(rd.includes('confirmCreateMacVirtualScreen'));
  assert.ok(rd.includes('confirmDeleteMacVirtualScreen'));
  assert.ok(rd.includes('macOrdinaryVirtualScreen(screen)'));
  assert.ok(rd.includes('正在回退到物理主屏，等待新映射与首帧确认…'));
  assert.ok(rd.includes("virtualDisplayErrorText('virtual_display_timeout')"));

  const panel = pageSource('RemoteOperationsPanel.ets');
  assert.ok(panel.includes('createMacVirtualScreen'));
  assert.ok(panel.includes('deleteMacVirtualScreen'));
  assert.ok(panel.includes('this.watch&&!this.viewOnly') || panel.includes('!this.watch&&!this.viewOnly'));
  // panel's screen switcher stays on macScreenRows (physical + screenType 1 and 2), not raw unfiltered rows
  assert.ok(panel.includes('macVirtualScreens(this.display)'));

  const rs = fs.readFileSync(path.join(root, 'rust/src/session.rs'), 'utf8');
  assert.ok(rs.includes('Some("super_screen"|"create_virtual_screen"|"delete_virtual_screen")'));
  assert.ok(rs.includes('"super_screen"=>false') || rs.includes('super_screen'));
});

test('desktop waits for matching RPC and inventory, then waits for fallback frame after deletion', async () => {
  const rd = pageSource('RemoteDesktop.ets');
  const method = rd.slice(rd.indexOf('  private async applyMacVirtualScreen('), rd.indexOf('  private async pollMacVirtualSettled('));
  const session = { generation: 9 };
  const Page = vm.runInNewContext(tsCode('class Page {' + method + '}\nPage'), {
    session, snapshotView: v => ({ ...v }), displayStatus: () => '', virtualDisplayStatus: M.virtualDisplayStatus,
    virtualDisplayErrorText: M.virtualDisplayErrorText,
  });
  for (const create of [true, false]) {
    const primary = { id: 0, screenType: 0 }, ordinary = { id: 4, screenType: 1 };
    const reply = { seq: 21, screenId: 4, create, state: 'ok', pending: false };
    const display = { inventoryGeneration: 6, inventoryReceived: true, screens: create ? [primary, ordinary] : [primary],
      virtualDisplay: { ...reply, seq: 20 } };
    const page = Object.assign(new Page(), {
      visible: true, macVirtualAvailable: () => true, centerView: { display },
      advanced: { view: { controls: display }, lastVirtualScreenSeq: 21, virtualScreen: async () => true }
    });
    const settled = [];
    page.pollMacVirtualSettled = async done => {
      display.virtualDisplay = { ...reply, state: 'pending', pending: true };
      settled.push(done());
      display.virtualDisplay = reply;
      display.inventoryReceived = false;
      settled.push(done());
      display.inventoryReceived = true;
      if (create) {
        display.screens = [primary, { ...ordinary, screenType: 2 }];
        settled.push(done());
        display.screens = [primary, ordinary];
      } else {
        display.inputBlocked = true;
        settled.push(done());
        display.inputBlocked = false;
      }
      settled.push(done());
      return true;
    };
    await page.applyMacVirtualScreen(create, create ? undefined : 4);
    assert.deepEqual(settled, [false, false, false, true]);
    assert.match(page.virtualScreenStatusText, create ? /已创建/ : /已删除/);
    assert.equal(page.virtualScreenBusy, false);
  }
});
