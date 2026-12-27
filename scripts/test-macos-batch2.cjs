'use strict';
// Batch 2 for macOS controlled peers: ordinary virtual screens (screenType 1 only)
// and POSIX file transfer for owned desktop sessions. Pure offline checks.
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
  '\n({ macScreenRows, isPhysicalScreen, isMacSupportedScreen, MAC_VIRTUAL_SCREEN_HINT, displayErrorText });', {});
const T = vm.runInNewContext(tsCode(pageSource('RemoteToolbarModel.ts')) +
  '\n({ adjacentScreen, toolbarScreenLabel });', {});
const R = vm.runInNewContext(tsCode(pageSource('RemoteFilesModel.ts')) +
  '\n({ normalizeMacRemotePath, macParentDirectory, remoteFileErrorText });', {});

function between(text, start, end) {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, 'missing anchors ' + start + ' / ' + end);
  return text.slice(a, b);
}

test('Mac display rows and toolbar navigation include only physical (0) and ordinary virtual (1)', () => {
  const screens = [
    { id: 0, name: '物理', screenType: 0 },
    { id: 4, name: '普通虚拟', screenType: 1 },
    { id: 7, name: '超级屏', screenType: 2 },
    { id: 9, name: '未知', screenType: null },
  ];
  assert.deepEqual(M.macScreenRows(screens).map(s => s.id), [0, 4]);
  assert.equal(M.MAC_VIRTUAL_SCREEN_HINT, 'Mac 仅支持普通虚拟屏，最高 4K60 无 HDR');
  assert.equal(M.displayErrorText('mac_screen_unsupported'), 'Mac 仅支持切换物理屏和普通虚拟屏。');

  const state = {
    inventoryReceived: true, switchCommandSupported: true, displayPending: false,
    inputBlocked: false, displayError: null, selectedScreen: 0, screens,
  };
  assert.equal(T.adjacentScreen(state, 1, true), 4);
  assert.equal(T.adjacentScreen({ ...state, selectedScreen: 4 }, 1, true), 0);
  assert.equal(T.adjacentScreen({ ...state, selectedScreen: 4 }, -1, true), 0);
  assert.equal(T.toolbarScreenLabel({ ...state, selectedScreen: 4 }, true), '屏幕 2/2');
});

test('Mac POSIX path normalization accepts / and ~/, rejects traversal, drives and UNC', () => {
  assert.equal(R.normalizeMacRemotePath(''), '~/');
  assert.equal(R.normalizeMacRemotePath('~/'), '~/');
  assert.equal(R.normalizeMacRemotePath('~'), '~/');
  assert.equal(R.normalizeMacRemotePath('/'), '/');
  assert.equal(R.normalizeMacRemotePath('~/Downloads'), '~/Downloads/');
  assert.equal(R.normalizeMacRemotePath('/Users/u/Desktop/'), '/Users/u/Desktop/');
  for (const bad of ['../etc', '~/..', '/Users/../etc', '/a/./b', 'C:/Users/u', 'C:\\Users\\u', ':/', '//Volumes/a', 'relative/path', 'a/b']) {
    assert.equal(R.normalizeMacRemotePath(bad), '', bad);
  }
  assert.equal(R.normalizeMacRemotePath('~/bad\\n'), '');
  assert.equal(R.normalizeMacRemotePath('\\t/Users/u'), '');
  assert.equal(R.macParentDirectory('/Users/u/Desktop/'), '/Users/u/');
  assert.equal(R.macParentDirectory('/Users/'), '/');
  assert.equal(R.macParentDirectory('/'), '/');
  assert.equal(R.macParentDirectory('~/'), '~/');
});

test('mobile upload matches Mac root and the complete home suffix while preserving Windows drive matching',()=>{
  const matches=vm.runInNewContext(tsCode(pageSource('FilesDestinationModel.ets'))+'\nuploadListingMatches;',R);
  const request={target:'~/Docs/Projects/',generation:2};
  const state={mode:'list',state:'complete',generation:3,directory:'/Users/alice/Docs/Projects'};
  assert.equal(matches(state,request,true),true);
  assert.equal(matches({...state,generation:2},request,true),false);
  for(const directory of ['/Users/alice/Docs','/Users/alice/else/Docs/Projects','/Users/alice/../Docs/Projects','C:\\Docs\\Projects']){
    assert.equal(matches({...state,directory},request,true),false,directory);
  }
  assert.equal(matches({...state,directory:'/'},{...request,target:'/'},true),true);
  assert.equal(matches({...state,directory:'/Users/alice/Documents'},{...request,target:'~/'},true),false);
  assert.equal(matches({...state,directory:'C:\\Docs\\'},{...request,target:'c:/docs'}),true);
});

test('TCC permission denial maps to clear non-fatal Chinese guidance in failureText', () => {
  const rf = pageSource('RemoteFiles.ets');
  const fnSrc = between(rf, 'function safeLocalName', '// UI invokes picker only in foreground.');
  const failureText = vm.runInNewContext(tsCode(fnSrc) + '\n;failureText;', { remoteFileErrorText: R.remoteFileErrorText });
  assert.doesNotMatch(failureText('remote_file_error_4'), /Mac|TCC/);
  const tcc = failureText('remote_file_error_4', true);
  assert.match(tcc, /Mac/);
  assert.match(tcc, /TCC/);
  assert.match(tcc, /权限/);
  assert.match(tcc, /更换其他目录/);
  assert.match(tcc, /连接不会中断/);
  assert.match(failureText('remote_file_error_9', true), /不存在/);
  assert.match(failureText('remote_file_error_5', true), /空间不足/);
  assert.match(failureText('remote_traversal_rejected', true), /路径无效/);
  assert.equal(failureText('local_file_io'), '文件操作未完成（local_file_io）。');
});

function remoteFilesHarness(macPosix) {
  const sent = [];
  const rf = pageSource('RemoteFiles.ets');
  const body = between(rf, 'export class RemoteFiles', '  async selectUpload(') + '\n}\n';
  const harness = tsCode(body)
    .replace('export class RemoteFiles', 'class RemoteFiles') + '\n;globalThis.__RF = RemoteFiles;';
  const sandbox = {
    console, clearInterval, setInterval: () => 1, hilog: { warn() {}, info() {} },
    remoteFileErrorText: R.remoteFileErrorText, failureText: () => "", normalizeMacRemotePath: R.normalizeMacRemotePath,
    activeDataOwner: () => '', fileIo: {}, picker: {}, filesNative: {}, util: { Base64Helper: class {} }, BLOCK: 32768, MAX_SAFE: 9007199254740991,
  };
  vm.runInNewContext(harness, sandbox);
  const rfInstance = new sandbox.__RF(async cmd => {
    sent.push(cmd);
    if (cmd.op === 'peer_files_status') {
      return JSON.stringify({ generation: 1, task: 0, state: 'complete', mode: 'list', directory: '~/', entries: [] });
    }
    return JSON.stringify({ generation: 2, task: 1, state: 'listing', mode: 'list', directory: cmd.event.path, entries: [] });
  }, () => macPosix);
  rfInstance.observe(() => {});
  rfInstance.setForeground(true);
  return { rfInstance, sent };
}

test('RemoteFiles.list validates and normalizes Mac POSIX paths without touching Windows paths', async () => {
  const mac = remoteFilesHarness(true);
  await mac.rfInstance.list('~/Documents');
  const listCmd = mac.sent.find(c => c.op === 'peer_files_prepare' && c.event.op === 'list');
  assert.equal(listCmd.event.path, '~/Documents/');
  const count = mac.sent.filter(c => c.event && c.event.op === 'list').length;
  await mac.rfInstance.list('../etc/passwd');
  await mac.rfInstance.list('C:\\Users');
  assert.equal(mac.sent.filter(c => c.event && c.event.op === 'list').length, count, 'traversal and drive paths never reach native RPC');

  const win = remoteFilesHarness(false);
  await win.rfInstance.list('C:\\Users');
  assert.equal(win.sent.find(c => c.op === 'peer_files_prepare' && c.event.op === 'list').event.path, 'C:\\Users');
});

test('SessionClient, RemoteDesktop and Devices UI gates allow only owned non-watch non-assist Mac file sessions', () => {
  const sessionSrc = pageSource('SessionClient.ets');
  assert.match(sessionSrc, /command\.op\.startsWith\('peer_files_'\)&&\(!this\.ownedMacToolsAllowed\|\|this\.dataOnly\)/);

  const desktop = pageSource('RemoteDesktop.ets');
  const ownedFn = between(desktop, '  private ownedFilesAvailable():boolean {', '  private stepScreen(');
  const sandbox = { session: { macTarget: true, ownedMacToolsAllowed: true, watch: false, assistancePending: false, selected: 'a'.repeat(64) } };
  vm.runInNewContext(stripTypeScriptTypes('class Page { ' + ownedFn + ' }') + '\n;this.P = Page;', sandbox);
  const page = sandbox.P;
  const instance = new page();
  instance.watching = () => false; instance.viewOnly = false;
  assert.equal(instance.ownedFilesAvailable(), true);
  instance.watching = () => true; assert.equal(instance.ownedFilesAvailable(), false);
  instance.watching = () => false; instance.viewOnly = true; assert.equal(instance.ownedFilesAvailable(), false);
  instance.viewOnly = false; sandbox.session.assistancePending = true; assert.equal(instance.ownedFilesAvailable(), false);
  sandbox.session.assistancePending = false; sandbox.session.watch = true; assert.equal(instance.ownedFilesAvailable(), false);
  assert.match(desktop, /page===3&&\(!this\.ownedFilesAvailable\(\)\)/);
  assert.match(desktop, /if\(session\.macTarget&&tool!=='watch'&&!\(tool==='files'&&this\.ownedFilesAvailable\(\)\)\)\{return;\}/);

  const panel = pageSource('RemoteOperationsPanel.ets');
  assert.match(panel, /else if\(this\.ownedFilesAvailable\)\{this\.action\('文件传输','Mac 文件','openFiles',this\.ready&&!this\.watch&&!this\.viewOnly,this\.onFiles\)\}/);
  assert.match(panel, /MAC_VIRTUAL_SCREEN_HINT/);

  const devices = pageSource('Devices.ets');
  const actionLine = between(devices, '  private action(card:DeviceCard,tool:string):void{', '\n  private async openPortMapping');
  const opened = [];
  const ownedMacToolAllowed = vm.runInNewContext(tsCode(pageSource('DeviceListModel.ts')) + '\nownedMacToolAllowed', {});
  const dSandbox = { ownedMacToolAllowed, session: { busy: false, isClosing: false } };
  vm.runInNewContext(stripTypeScriptTypes('class D { ' + actionLine + ' }') + '\n;this.D = D;', dSandbox);
  const dPage = dSandbox.D;
  const d = Object.assign(new dPage(), {
    clearNotice() {}, message: '',
    openTerminalHub() { opened.push('terminal'); }, openPortMapping() { opened.push('port_mapping'); },
    more() { opened.push('more'); }, openFiles() { opened.push('winFiles'); },
    connect(card, tool) { opened.push('macConnect:' + tool); }, requestDetailSession() { opened.push('lock'); },
  });
  const macCard = { macProtocol: true, macTools: true, windowsProtocol: false, connectable: true, key: 'k', name: 'Mac' };
  d.action(macCard, 'files');
  assert.deepEqual(opened, ['macConnect:files']);
  opened.length = 0;
  d.action({ ...macCard, connectable: false }, 'files');
  for(const tool of ['files','terminal','port_mapping']) d.action({...macCard,macTools:false},tool);
  d.action(macCard, 'terminal');
  d.action(macCard, 'port_mapping');
  d.action({ ...macCard, macProtocol: false, windowsProtocol: true }, 'files');
  assert.deepEqual(opened, ['terminal', 'port_mapping', 'winFiles']);
  assert.ok(d.message.includes('自有在线设备可用的终端、端口映射和文件传输'));

  const rustPeer = read('rust/src/peer.rs');
  assert.match(rustPeer, /!p\.mac_target\|\|\(!p\.files_only&&!p\.watch&&!p\.assist&&!p\.ending/);
  assert.match(rustPeer, /set_tools_blocked\(true,now_ms\(\)\)/);
  assert.match(rustPeer, /send_files\(&p\.state,&p\.channels,cancel\)/);
  assert.match(rustPeer, /Some\("peer_files_prepare"\)[^\n]*if !peer_files_permitted\(p\)\{return error\("mac_desktop_only"\)\}/);
  assert.doesNotMatch(rustPeer, /if mac_target \|\| mapping\.receive/);
});
