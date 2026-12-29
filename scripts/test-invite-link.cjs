'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '../entry/src/main', file), 'utf8');
const page = file => read('ets/pages/' + file);
const parser = page('InviteLinkParser.ts');
const code = source => stripTypeScriptTypes(source.replace(/^import .*\r?\n/gm, '').replace(/^export (default )?/gm, ''));
const { parseInviteLink: parse, parseInviteUri } = vm.runInNewContext(code(parser + '\n({parseInviteLink,parseInviteUri})'));
const host = 'https://uuyc.163.com/invite';
const url = host + '/Synthetic_token-42';
const query = url + '?deviceId=123456789&verifyCode=A2b4';
const share = '【网易UU远程】邀请您进行远程协助。设备ID：123456789，验证码：A2b4。您也可以直接点击链接加入协助：' + url;
const pair = { deviceId: '123456789', verifyCode: 'A2b4' };
const full = { ...pair, inviteCode: 'Synthetic_token-42' };

test('Mac download footer, Windows invite and copied fields carry the same explicit credentials', () => {
  const expected = { deviceId: '123456789', verifyCode: 'ABCD1234', inviteCode: '' };
  const fields = '设备ID：123456789\n设备验证码：ABCD1234';
  const home = 'https://uuyc.163.com/';
  const token = '0123456789abcdef0123456789abcdef';
  const mac = '使用 网易UU远程 即可对我发起远程协助\n' + fields + '\n网易UU远程 下载地址：' + home;
  const windows = '【网易UU远程】完整复制本消息，打开 UU远程「开始协助」即可对我发起远程协助\n' +
    fields + '\n点击链接可直接发起远程协助：' + host + '/' + token;
  for (const input of [fields, fields + '\n' + home, mac, mac.replaceAll('\n', '\r\n')]) {
    assert.deepEqual({ ...parse(input) }, expected);
  }
  assert.deepEqual({ ...parse(windows) }, { ...expected, inviteCode: token });
  for (const input of [mac, windows]) {
    for (const invalid of [input.replace('https:', 'http:'), input.replace('uuyc.163.com', 'uuyc.163.com.invalid'),
      input.replace('123456789', '12345678'), input.replace('ABCD1234', 'ABC'), input.replace('ABCD1234', 'ABCD!234'),
      input.replace('ABCD1234', 'ABCD1234ABCD1234X'), input + '/extra']) {
      assert.equal(parse(invalid), undefined);
    }
  }
  assert.equal(parse(home), undefined);
  assert.equal(parseInviteUri(home), undefined);
});

test('an opaque path code never supplies either credential', () => {
  for (const input of [url, '  ' + url + '/\n', url.replace('https://uuyc', 'HTTPS://UUYC')]) {
    assert.deepEqual({ ...parse(input) }, { deviceId: '', verifyCode: '', inviteCode: full.inviteCode });
  }
  assert.equal(parse(host + '/123456789').deviceId, '');
  assert.equal(parseInviteUri(share), undefined);
});

test('reject plaintext invitations in URIs, manual paste and otherwise valid UU share messages', () => {
  for (const input of [url, query, share]) {
    for (const scheme of ['http:', 'HTTP:']) {
      const insecure = input.replace('https:', scheme);
      assert.equal(parseInviteUri(insecure), undefined);
      assert.equal(parse(insecure), undefined);
    }
  }
  assert.deepEqual({ ...parseInviteUri(query) }, full);
  assert.deepEqual({ ...parse(share) }, full);
});

test('explicit query pairs work in either order, with or without a path code', () => {
  for (const id of ['deviceId', 'device_id', 'id']) {
    for (const pin of ['code', 'pin', 'verifyCode']) {
      assert.deepEqual({ ...parse(url + '?' + pin + '=A2b4&' + id + '=123456789') }, full);
      assert.deepEqual({ ...parse(host + '?' + id + '=１２３%20456+789&' + pin + '=A%32b４') }, { ...pair, inviteCode: '' });
    }
  }
});

test('both UU share messages, grouped digits, fullwidth punctuation and labelled fields', () => {
  assert.deepEqual({ ...parse(share) }, full);
  const lines = '使用 网易UU远程 即可对我发起远程协助\r\n设备 ID : １２３　456 789\r\n设备验证码：A2b4C6D8\n点击链接可直接发起远程协助：';
  assert.deepEqual({ ...parse(lines + url) }, { ...full, verifyCode: 'A2b4C6D8' });
  for (const text of ['设备ID:123456789,协助码：A２b４', '设备 ID ： 123 456 789  验证码 : A2b4', '设备ID:123456789\n设备验证码:A2b4']) {
    assert.deepEqual({ ...parse(text) }, { ...pair, inviteCode: '' });
  }
  assert.deepEqual({ ...parse(share.replace(url, query)) }, full);
});

test('reject foreign authorities, embedded links, ambiguous paths and injected query values', () => {
  for (const authority of ['uuyc.163.com.evil.invalid', 'evil.invalid@uuyc.163.com', 'uuyc.163.com@evil.invalid',
    'uuyc.163.com:8443', 'uuyc.163.com.', 'uuyc.１６３.com', 'uuyc%2e163.com', 'evil.invalid\\uuyc.163.com']) {
    const fake = url.replace('uuyc.163.com', authority);
    assert.equal(parse(fake), undefined);
    assert.equal(parse(share.replace(url, fake)), undefined);
  }
  for (const invalid of [host, host + '/', host + 's/abc', host + '/a/b', host + '/%2E%2E', url + '#redirect',
    'javascript:' + url, 'https://evil.invalid/?next=' + url, 'http://' + url, url + '\n' + url,
    query + '&id=123456789', query + '&pin=A2b4', query + '&redirect=https://evil.invalid', query + '%0D%0A',
    query + '%26id%3D123456789', query + '%', query + '%00', query + '%253C', query + "'",
    url + '?id=123456789', url + '?pin=1234', share.replace(url, query.replace('A2b4', 'zzzz'))]) {
    assert.equal(parse(invalid), undefined);
  }
});

test('strict length and character boundaries apply to the full input and both credential sources', () => {
  for (const id of ['12345678', '1234567890', '12345678x', '123456789;', '1234\u200b56789']) {
    assert.equal(parse(share.replace(pair.deviceId, id)), undefined);
    assert.equal(parse(query.replace(pair.deviceId, id)), undefined);
  }
  for (const pin of ['123', 'x'.repeat(17), '1234#', 'a2b4\u0000', 'a2b4<script>', 'A2b4;rm', '验证码']) {
    assert.equal(parse(share.replace('A2b4', pin)), undefined);
    assert.equal(parse(query.replace('A2b4', pin)), undefined);
  }
  for (const bad of [' '.repeat(2048) + share, host + '/' + 'a'.repeat(129), share + '。恶意后缀',
    share + ' https://evil.invalid', '123456789 1234', '您的登录验证码：1234', '设备ID:123456789,验证码:Abcd,验证码:Efgh']) {
    assert.equal(parse(bad), undefined);
  }
});

test('EntryAbility keeps home and limits browser routing to the SDK invite prefix', () => {
  const entry = JSON.parse(read('module.json5')).module.abilities.find(item => item.name === 'EntryAbility');
  assert.ok(entry.skills.some(skill => skill.actions.includes('ohos.want.action.home')));
  const browser = entry.skills.find(skill => skill.actions.includes('ohos.want.action.viewData'));
  assert.ok(browser.entities.includes('entity.system.browsable'));
  assert.deepEqual(browser.uris, [{ scheme: 'https', host: 'uuyc.163.com', pathStartWith: 'invite' }]);
});

// Run the real ability, permission gates, dialog callbacks and form handlers.
// Only the platform, navigation and unrelated session dependencies are stubbed.
const section = (source, start, end) => {
  const from = source.indexOf(start), to = source.indexOf(end, from + 1);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
};
const devices = page('Devices.ets'), assistance = page('Assistance.ets');
const program = code([
  parser,
  section(page('AdvancedClient.ets'), 'export async function readLocalClipboardText', 'export interface ClipboardPushResult'),
  page('InviteInbox.ets'), read('ets/entryability/EntryAbility.ets'),
  'class Devices {', section(devices, '  onPageShow()', '  private prepareSlots('),
  section(devices, '  private selectLibraryTab(', '  @Builder'), '}',
  section(assistance, 'struct Assistance', '  build()').replace('struct Assistance', 'class Assistance')
    .replace(/@State |@StorageLink\('[^']+'\) /g, ''), '}',
  '({EntryAbility, Devices, Assistance, inviteInbox})'
].join('\n'));
const tick = () => new Promise(resolve => setImmediate(resolve));
const noop = () => {};
const permission = 'ohos.permission.READ_PASTEBOARD';

function harness(options = {}) {
  const calls = { reads: 0, grants: 0, dialogs: [], routes: [], joins: [] };
  const ui = { getRouter: () => ({
    replaceUrl: async route => { calls.routes.push(route); if (options.routingFailed) throw Error('route'); },
    pushUrl: async route => { calls.routes.push(route); }
  }) };
  const session = {
    busy: false, isClosing: false, monitorState: () => noop, resumeMobileDesktop: noop, suspendMobileDesktop: noop,
    prepareAssistance: (...args) => { calls.joins.push(args); return true; }
  };
  const api = vm.runInNewContext(program, {
    UIAbility: class { context = { applicationInfo: { accessTokenId: options.invalidToken ? 0 : 1 } }; }, MainWindowChrome: class { show() {} hide() {} },
    client: { view: { loggedIn: true }, activeSlot: () => 0, resume: noop, suspend: noop, restoreSlots: noop, setRegistrationStore: noop,
      activate: noop, slotClient: () => ({ monitor: () => noop }), monitor: () => noop, setDeviceProfileProvider: noop },
    accountMeta: { attach: noop, slotCount: () => 1, selectedSlot: () => 0, filterAllAccounts: () => false },
    deviceWallpapers: { setVisible: noop }, deviceLockRequest: { takeResult: noop }, accounts: { views: () => [] },
    libraryTabState: {}, appAppearance: { initialize: noop }, virtualLibraryLifecycle: { suspend: noop },
    windowPolicy: { setScreenForeground: noop, refreshSystemBars: noop }, pcHost: { supported: false, view: {} },
    session, sameAssistDeviceId: () => false, showUiThemeDialog: (_, dialog) => calls.dialogs.push(dialog),
    diag: {addSession: noop}, emptyShare: () => ({}), assistDeviceId: id => id, assistScope: () => '', activeDataOwner: noop,
    bundleManager: {
      BundleFlag: { GET_BUNDLE_INFO_WITH_REQUESTED_PERMISSION: 16, GET_BUNDLE_INFO_WITH_APPLICATION: 1 },
      getBundleInfoForSelfSync: flag => {
        if (options.brokenBundle) throw Error('unavailable');
        return flag === 16 ? { reqPermissionDetails: options.declared ? [{ name: permission }] : [] }
          : { appInfo: { accessTokenId: 1 } };
      }
    },
    abilityAccessCtrl: { GrantStatus: { PERMISSION_GRANTED: 0 }, createAtManager: () => ({
      checkAccessTokenSync: (_, name) => { calls.grants++; return options.granted && name === permission ? 0 : -1; }
    }) },
    PasteButtonOnClickResult: { SUCCESS: 0 },
    pasteboard: { MIMETYPE_TEXT_PLAIN: 'text/plain', getSystemPasteboard: () => ({
      getData: async () => {
        calls.reads++;
        if (options.failRead) throw Error('revoked');
        const text = await options.text;
        return { hasType: type => !options.nonText && type === 'text/plain', getPrimaryText: () => text };
      }
    }) }
  });
  const ability = new api.EntryAbility(), form = new api.Assistance();
  const home = Object.assign(new api.Devices(), {
    chrome: { show: noop, hide: noop }, showUnconfirmedLeave: noop, prepareSlots: noop, clearNotice: noop, ensureActiveAccount: noop,
    autoRefresh: noop, rebuild: noop, closeDetailSession: noop, getUIContext: () => ui
  });
  form.getUIContext = () => ui;
  return { ability, home, form, calls, inbox: api.inviteInbox, session };
}

test('cold start waits for home, redacts details, and hands off exactly once without opening a session', async () => {
  const { ability, home, form, calls, inbox } = harness();
  ability.onCreate({ uri: query });
  ability.onForeground();
  await tick();
  assert.equal(calls.dialogs.length, 0);
  home.onPageShow();
  const dialog = calls.dialogs[0];
  assert.match(dialog.message, /浏览器链接.*123 \*\*\* 789/);
  assert.doesNotMatch(JSON.stringify(dialog), /123456789|A2b4|Synthetic_token/);
  assert.equal(calls.routes.length, 0);
  dialog.buttons[1].action();
  assert.deepEqual({ ...calls.routes[0] }, { url: 'pages/Assistance' });
  home.onPageHide();
  form.onPageShow();
  assert.deepEqual([form.partnerId, form.code], ['123456789', 'A2b4']);
  assert.equal(inbox.takeAccepted(), undefined);
  assert.equal(calls.joins.length, 0);
  form.connect();
  assert.equal(calls.joins.length, 0);
  calls.dialogs[1].buttons[1].action();
  assert.deepEqual(calls.joins.map(args => args.slice(0, 2)), [['123456789', 'A2b4']]);
  assert.equal(typeof calls.joins[0][2], 'function');
  assert.equal(calls.routes[1].url, 'pages/RemoteDesktop');
});

test('warm launch validates the entire URI, discards cancellation and never replaces fields with a path code', () => {
  const { ability, form, calls } = harness();
  ability.onCreate({});
  ability.onForeground();
  form.onPageShow();
  form.partnerId = 'manual'; form.code = 'keep';
  ability.onNewWant({ uri: share });
  ability.onNewWant({ uri: query.replace('uuyc.163.com', 'bad.invalid') });
  assert.equal(calls.dialogs.length, 0);
  ability.onNewWant({ uri: query });
  calls.dialogs[0].buttons[0].action();
  ability.onNewWant({ uri: query });
  assert.equal(calls.dialogs.length, 1);
  ability.onNewWant({ uri: host + '/anotherToken' });
  calls.dialogs[1].buttons[1].action();
  assert.match(form.message, /只含邀请码.*完整分享文本/);
  assert.deepEqual([form.partnerId, form.code], ['manual', 'keep']);
  assert.equal(calls.joins.length, 0);
});

test('automatic checks skip undeclared, ungranted, invalid token and unavailable clipboard access', async () => {
  for (const options of [{ granted: true }, { declared: true }, { declared: true, granted: true, invalidToken: true },
    { brokenBundle: true }]) {
    const { ability, calls, home } = harness({ ...options, text: share });
    ability.onCreate({});
    home.onPageShow();
    ability.onForeground();
    await tick();
    assert.equal(calls.reads, 0);
    if (!options.declared) assert.equal(calls.grants, 0);
    assert.equal(calls.dialogs.length, 0);
  }
});

test('foreground reads once, ignores repeated and previously cancelled content, and asks before filling', async () => {
  const options = { declared: true, granted: true, text: share };
  const { ability, calls, form } = harness(options);
  ability.onCreate({});
  form.onPageShow();
  assert.equal(calls.reads, 0);
  for (const text of [share, share, host + '/different', share]) {
    options.text = text;
    ability.onForeground();
    await tick();
    calls.dialogs.at(-1).cancel();
    ability.onBackground();
  }
  assert.equal(calls.reads, 4);
  assert.equal(calls.dialogs.length, 2);
  assert.match(calls.dialogs[0].message, /剪贴板/);
  options.text = '设备 ID：123456789，验证码：abcd';
  ability.onForeground();
  await tick();
  assert.equal(form.partnerId, '');
  calls.dialogs[2].buttons[1].action();
  assert.deepEqual([form.partnerId, form.code], ['123456789', 'abcd']);
  assert.equal(calls.joins.length, 0);
});

test('revocation, nontext data and a late read after background do not create prompts', async () => {
  for (const options of [{ failRead: true }, { nonText: true }, { background: true }]) {
    const { ability, calls, home } = harness({ ...options, declared: true, granted: true, text: share });
    home.onPageShow();
    ability.onForeground();
    if (options.background) ability.onBackground();
    await tick();
    assert.equal(calls.reads, 1);
    assert.equal(calls.dialogs.length, 0);
  }
});

test('a complete share copied after a token-only launch is actionable, then equivalent shares are deduplicated', async () => {
  const options = { declared: true, granted: true, text: url };
  const { ability, calls, form } = harness(options);
  ability.onCreate({ uri: url });
  form.onPageShow();
  ability.onForeground();
  await tick();
  assert.equal(calls.dialogs.length, 1);
  calls.dialogs[0].cancel();
  ability.onBackground();
  options.text = share;
  ability.onForeground();
  await tick();
  assert.equal(calls.dialogs.length, 2);
  calls.dialogs[1].buttons[1].action();
  assert.equal(form.code, pair.verifyCode);
  ability.onBackground();
  options.text = '设备 ID: 123 456 789 协助码: A2b4';
  ability.onForeground();
  await tick();
  assert.equal(calls.dialogs.length, 2);
});

test('manual paste and IME insertion work without permissions, plain IDs retain native editing', async () => {
  const { form, calls } = harness({ text: share });
  let prevented = 0;
  const event = { preventDefault: () => prevented++ };
  form.recognizeInvite('123456789', event);
  assert.equal(prevented, 0);
  form.editPartner('manual');
  form.code = 'keep';
  form.recognizeInvite(url, event);
  form.recognizeInvite(query.replace('uuyc.163.com', 'bad.invalid'), event);
  form.editPartner(share.replace('uuyc.163.com', 'bad.invalid'));
  assert.equal(prevented, 2);
  assert.deepEqual([form.partnerId, form.code], ['manual', 'keep']);
  form.recognizeInvite(share, event);
  assert.deepEqual([form.partnerId, form.code], ['123456789', 'A2b4']);
  form.editPartner(query.replace('A2b4', 'zyxw'));
  assert.equal(form.code, 'zyxw');
  assert.equal(calls.reads, 0);
  await form.pasteInvite(1);
  assert.equal(calls.reads, 0);
  await form.pasteInvite(0);
  assert.equal(calls.reads, 1);
  assert.equal(form.code, 'A2b4');
  assert.equal(calls.joins.length, 0);
  assert.match(assistance, /PasteButton\([\s\S]*?this\.pasteInvite\(result\)/);
  assert.match(assistance, /\.onPaste\(.*this\.recognizeInvite\(/);
});

test('late PasteButton data cannot overwrite edits, and failed routing discards the accepted credentials', async () => {
  const { form, home, ability, calls, inbox } = harness({ text: share, routingFailed: true });
  const reading = form.pasteInvite(0);
  form.editPartner('newer');
  await reading;
  assert.equal(form.partnerId, 'newer');
  const pending = form.pasteInvite(0);
  form.fill({ deviceId: 'favorite' });
  await pending;
  assert.deepEqual([form.partnerId, form.code], ['favorite', '']);
  ability.onCreate({ uri: query });
  ability.onForeground();
  home.onPageShow();
  calls.dialogs[0].buttons[1].action();
  await tick();
  assert.equal(inbox.takeAccepted(), undefined);
});
