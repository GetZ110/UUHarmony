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

test('Mac display rows and toolbar navigation include reported super screens and exclude unknown types', () => {
  const screens = [
    { id: 0, name: '物理', screenType: 0 },
    { id: 4, name: '普通虚拟', screenType: 1 },
    { id: 7, name: '超级屏', screenType: 2 },
    { id: 9, name: '未知', screenType: null },
  ];
  assert.deepEqual(M.macScreenRows(screens).map(s => s.id), [0, 4, 7]);
  assert.equal(M.MAC_VIRTUAL_SCREEN_HINT, 'Mac 普通虚拟屏（上限 4K60 无 HDR）');
  assert.equal(M.displayErrorText('mac_screen_unsupported'), 'Mac 未报告可用的屏幕类型。');

  const state = {
    inventoryReceived: true, switchCommandSupported: true, displayPending: false,
    inputBlocked: false, displayError: null, selectedScreen: 0, screens,
  };
  const assisted = { ...state, screens: [...screens, { id: 10, screenType: 0 }] };
  assert.equal(T.adjacentScreen(assisted, 1, true, false, false), 10);
  assert.equal(T.toolbarScreenLabel(assisted, true, false, false), '屏幕 1/2');
  assert.equal(T.adjacentScreen(state, 1, true, false, false), undefined);
  assert.equal(T.adjacentScreen(state, 1, true), 4);
  assert.equal(T.adjacentScreen({ ...state, selectedScreen: 4 }, 1, true), 0);
  assert.equal(T.adjacentScreen({ ...state, selectedScreen: 4 }, 1, true, true), 7);
  assert.equal(T.adjacentScreen({ ...state, selectedScreen: 4 }, -1, true), 0);
  assert.equal(T.toolbarScreenLabel({ ...state, selectedScreen: 4 }, true), '屏幕 2/2');
  assert.equal(T.toolbarScreenLabel({ ...state, selectedScreen: 4 }, true, true), '屏幕 2/3');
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
  assert.match(sessionSrc, /command\.op\.startsWith\('peer_files_'\)&&\(!this\.ownedMacToolsAllowed\|\|\(this\.dataOnly&&!this\.filesOnly\)\)/);
  assert.match(sessionSrc, /joinFilesConfirmed\(deviceKey:string\):Promise<void>\{if\(\(this\.macTarget&&!this\.ownedMacToolsAllowed\)/);
  assert.match(sessionSrc, /get filesReady\(\):boolean\{return \(!this\.macTarget\|\|\(this\.ownedMacToolsAllowed&&\(!this\.dataOnly\|\|this\.filesOnly\)\)\)&&this\.controlOpen&&this\.fileChannelOpen&&this\.controlEcho;\}/);
  assert.match(sessionSrc, /const macFilesJoin=this\.macTarget&&this\.filesOnly&&this\.ownedMacToolsAllowed;/);
  assert.match(sessionSrc, /watch:this\.watch\|\|this\.detailOwner!==0\|\|\(this\.filesOnly&&!macFilesJoin\)\|\|\(!this\.macTarget&&this\.catalogOnly\)\|\|this\.lockOnly/);
  assert.match(sessionSrc, /if\(this\.macTarget&&this\.filesOnly&&!\[[\x27']peer_files_prepare[\x27'],[\x27']peer_files_status[\x27'],[\x27']peer_files_read[\x27']\]\.includes\(command\.op\)\)\{return false;\}/);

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
  assert.ok(desktop.includes("if(session.macTarget&&tool!=='watch'&&!((tool==='files'||/^app-[a-f0-9]{64}$/.test(tool))&&this.ownedFilesAvailable())){return;}"));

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
  assert.deepEqual(opened, ['winFiles']);
  opened.length = 0;
  d.action({ ...macCard, connectable: false }, 'files');
  for(const tool of ['files','terminal','port_mapping']) d.action({...macCard,macTools:false},tool);
  d.action(macCard, 'terminal');
  d.action(macCard, 'port_mapping');
  d.action({ ...macCard, macProtocol: false, windowsProtocol: true }, 'files');
  assert.deepEqual(opened, ['terminal', 'port_mapping', 'winFiles']);
  assert.ok(d.message.includes('该工具需要已确认的自有在线 Mac。'));

  const rustPeer = read('rust/src/peer.rs');
  assert.match(rustPeer, /!p\.mac_target\|\|\(!p\.watch&&!p\.assist&&!p\.ending/);
  assert.match(rustPeer, /set_tools_blocked\(true,now_ms\(\)\)/);
  assert.match(rustPeer, /send_files\(&p\.state,&p\.channels,cancel\)/);
  assert.match(rustPeer, /Some\("peer_files_prepare"\)[^\n]*if !peer_files_permitted\(p\)\{return error\("mac_desktop_only"\)\}/);
  assert.doesNotMatch(rustPeer, /if mac_target \|\| mapping\.receive/);
});

test('Mac filesOnly is a standalone file entry and stays isolated from desktop tools', () => {
  const devices = pageSource('Devices.ets');
  assert.match(devices, /else if\(tool==='files'\)\{this\.openFiles\(card\);\}/);
  assert.match(devices, /private async openFiles\(card:DeviceCard\):Promise<void>\{\s*if\(!this\.visible\|\|this\.navigating\|\|this\.confirming\)\{return;\}if\(card\.macProtocol&&!ownedMacToolAllowed\(card,'files'\)\)/);
  const pcWindow = pageSource('PcFileWindow.ets');
  assert.match(pcWindow, /if \(session\.macTarget && !session\.ownedMacToolsAllowed\) \{ this\.statusText = /);
  assert.match(pcWindow, /session\.joinFilesConfirmed\(route\.deviceKey\);/);
  assert.doesNotMatch(pcWindow, /请从自有 Mac 桌面会话中打开文件传输/);
  const shared = pageSource('SharedFileTransfer.ets');
  assert.match(shared, /if\(session\.macTarget&&!session\.ownedMacToolsAllowed\)\{this\.message='Mac 文件传输仅支持自有在线设备，观看或协助模式不可用。';this\.connectionFailed=true;return;\}/);
  assert.doesNotMatch(shared, /Mac 文件传输请在桌面会话中打开/);
  const sessionSrc = pageSource('SessionClient.ets');
  assert.match(sessionSrc, /!this\.ownedMacToolsAllowed\|\|\(this\.dataOnly&&!this\.filesOnly\)/);
  assert.match(sessionSrc, /this\.macTarget&&this\.filesOnly&&this\.ownedMacToolsAllowed/);
  assert.match(sessionSrc, /this\.macTarget&&\(!this\.ownedMacToolsAllowed\|\|\(this\.dataOnly&&!this\.terminalOnly\)\)/);

  const rustSession = read('rust/src/session.rs');
  assert.ok(rustSession.includes('let mac_tool_ok=mac_owner&&(mapping.is_some() || v["terminalOnly"]==true || v["catalogOnly"]==true || v["filesOnly"]==true)'));
  assert.ok(rustSession.includes('if mac && ((data_only && !mac_tool_ok) || (v["multiVideo"]==true &&'));
  assert.match(rustSession, /if v\["filesOnly"\]==true \{return err\("assistance_file_transfer_forbidden"\)\}/);
  assert.match(rustSession, /matches!\(l\.capture_type,5\|7\|8\|PORT_MAPPING\)\|\|l\.multi_video\) && !l\.mac_tool_room\(c\)/);
  assert.match(rustSession, /\(l\.capture_type==5\)!=\(v\["filesOnly"\]==true\)/);
  assert.match(rustSession, /\(l\.capture_type==5 \|\| l\.capture_type==8 \|\| l\.capture_type==PORT_MAPPING \|\| v\["terminalOnly"\]==true\) && \(l\.mac_watch \|\| l\.assistance\)/);
  assert.match(rustSession, /l\.capture_type==5 && matches!\(request\["op"\]\.as_str\(\),Some\("peer_files_prepare"\|"peer_files_status"\|"peer_files_read"\)\)/);
  assert.match(rustSession, /Some\("peer_files_prepare"\|"peer_files_status"\|"peer_files_read"\) => role==MacRole::Desktop/);

  const rustPeer = read('rust/src/peer.rs');
  assert.match(rustPeer, /set_tools_blocked\(mac_target&&\(mac_watch\|\|assist\|\|\(data_only&&!files_only\)\),now_ms\(\)\)/);
  assert.match(rustPeer, /echo_request_with_clipboard\(1, !lock_only && !terminal_only && !mapping_only && !\(mac_target && \(files_only \|\| catalog_only\)\)\)/);
  assert.match(rustPeer, /if terminal_mac && \(files_only\|\|assist\|\|st\.disconnected/);
  assert.match(rustPeer, /if !lock_only && !terminal_only && !\(mac_target && \(files_only \|\| catalog_only\)\)/);
  assert.match(rustPeer, /!p\.mac_target\|\|\(!p\.watch&&!p\.assist&&!p\.ending&&!p\.state\.disconnected/);
  assert.ok(rustPeer.includes('p.files_only)&&!crate::session::files_only_operation'));
  assert.ok(rustSession.includes('if op!="peer_start" && !files_only_operation(op)'));
  assert.ok(rustPeer.includes('echo_response_with_clipboard(seq.wrapping_add(1_000_000), seq, !lock_only && !terminal_only && !mapping_only && !(mac_target && (files_only || catalog_only)))'));
});
