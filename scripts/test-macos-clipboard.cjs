'use strict';
// Mac rich clipboard and >30 KiB ETS-side limits. No device, account or native bridge needed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/pages/AdvancedClient.ets'), 'utf8')
  .replace(/^import .*$/gm, '').replace(/^export /gm, '');

function load(options = {}) {
  const writes = [];
  const calls = [];
  const pasteboard = {
    MIMETYPE_TEXT_PLAIN: 'text/plain',
    MIMETYPE_TEXT_HTML: 'text/html',
    MIMETYPE_PIXELMAP: 'pixelMap',
    createData: (type, value) => ({ type, value }),
    getSystemPasteboard: () => ({
      getData: async () => {options.onRead?.(); return options.data || {
        hasType: () => true, getPrimaryText: () => options.localText || '',
      };},
      setData: async payload => { writes.push(payload); },
    }),
  };
  const env = {
    pasteboard,
    util: {
      TextEncoder: class { encodeInto(s) { return Buffer.from(s, 'utf8'); } },
      Base64Helper: options.Base64Helper || class { decodeSync() { return new Uint8Array([0]); } },
    },
    hilog: { warn() {}, info() {} },
    audioConfigure: () => '{}', audioStatus: () => '{}', audioStop() {},
    RemoteFiles: class { setForeground() {} disconnect() {} dispose() {} },
    displayStatus: () => '', displayErrorText: s => s,
    setInterval: () => 1, clearInterval() {},
    JSON, Math, Number, String, Date, Buffer,
  };
  if (options.image) env.image = options.image;
  const { AdvancedClient } = vm.runInNewContext(
    stripTypeScriptTypes(source + '\n({AdvancedClient})'), env);
  const client = new AdvancedClient(async command => {
    calls.push(command);
    if (options.replies && options.replies[command.event.action]) return JSON.stringify(options.replies[command.event.action]);
    return JSON.stringify({ sent: true, sentMessages: 1, totalMessages: 1 });
  }, () => options.mac === true, options.allowed);
  return { client, calls, writes };
}

test('Mac local push allows >30 KiB up to the 1 MiB cap while Windows keeps the 30 KiB contract', async () => {
  const text = 'a'.repeat(40 * 1024);
  const mac = load({ mac: true, localText: text });
  const ok = await mac.client.pushLocalClipboardNow(true);
  assert.equal(ok.ok, true);
  assert.equal(mac.calls.length, 1);
  assert.equal(mac.calls[0].event.action, 'send');
  assert.equal(mac.calls[0].event.richOffer, true);

  const win = load({ mac: false, localText: text });
  const rejected = await win.client.pushLocalClipboardNow(false);
  assert.equal(rejected.ok, false);
  assert.equal(win.calls.length, 0);
  assert.match(rejected.message, /超过上限/);

  const hard = load({ mac: true, localText: 'a'.repeat(1024 * 1024 + 1) });
  assert.equal((await hard.client.pushLocalClipboardNow(true)).ok, false);
  assert.equal(hard.calls.length, 0);
});

test('Mac manual capture and text push keep the larger chunked budget but reject NUL and over-cap', async () => {
  const text = '中'.repeat(12000);
  const mac = load({ mac: true, localText: text });
  await mac.client.captureLocalClipboard();
  assert.equal(mac.client.view.clipHasDraft, true);
  assert.equal(mac.client.view.clipDraftBytes, Buffer.byteLength(text));
  mac.client.draft = text;
  await mac.client.sendLocalClipboard();
  assert.equal(mac.calls.at(-1).event.text, text);
  const pushed = await mac.client.pushClipboardText(text, true);
  assert.equal(pushed.ok, true);
  assert.equal(mac.calls.at(-1).event.richOffer, true);

  const nul = load({ mac: true, localText: 'a\u0000b' });
  assert.equal((await nul.client.pushClipboardText('a\u0000b')).ok, false);
  const huge = load({ mac: true, localText: 'a'.repeat(1024 * 1024 + 1) });
  assert.equal((await huge.client.pushClipboardText('a'.repeat(1024 * 1024 + 1))).ok, false);
});

test('remote >30 KiB text applies through ETS while over-cap and NUL are refused before acknowledgement', async () => {
  const text = 'b'.repeat(64 * 1024);
  const ok = load({
    mac: true,
    replies: { peek: { version: 3, format: 'text', text, textBytes: text.length }, applied: { localPasteboardApplied: true } },
  });
  await ok.client.applyRemoteClipboard();
  assert.equal(ok.writes.length, 1);
  assert.equal(ok.writes[0].type, 'text/plain');
  assert.equal(ok.writes[0].value, text);
  assert.deepEqual(ok.calls.map(c => c.event.action), ['peek', 'applied']);

  const over = load({
    mac: true,
    replies: { peek: { version: 4, format: 'text', text: 'c'.repeat(1024 * 1024 + 1), textBytes: 1024 * 1024 + 1 } },
  });
  await over.client.applyRemoteClipboard();
  assert.equal(over.writes.length, 0);
  assert.deepEqual(over.calls.map(c => c.event.action), ['peek']);
  assert.match(over.client.view.clipText, /未应用/);

  const nul = load({
    mac: true,
    replies: { peek: { version: 5, format: 'text', text: 'x\u0000y', textBytes: 3 } },
  });
  await nul.client.applyRemoteClipboard();
  assert.equal(nul.writes.length, 0);
  assert.deepEqual(nul.calls.map(c => c.event.action), ['peek']);
});

test('Mac HTML and PNG rich content apply to the system pasteboard and acknowledge only after success', async () => {
  const html = load({
    mac: true,
    replies: { peek: { version: 6, format: 'html', text: '', html: '<b>富文本</b>', textBytes: 15 }, applied: { localPasteboardApplied: true } },
  });
  await html.client.applyRemoteClipboard();
  assert.deepEqual(html.writes.map(w => w.type), ['text/html']);
  assert.equal(html.writes[0].value, '<b>富文本</b>');
  assert.deepEqual(html.calls.map(c => c.event.action), ['peek', 'applied']);

  let released = 0;
  let sourceReleased = 0;
  const image = {
    PixelMapFormat:{RGBA_8888:3},
    createImageSource: buffer => ({
      getImageInfo:async()=>({mimeType:'image/png',size:{width:100,height:100}}),
      createPixelMap: async () => ({ buffer, release: async () => { released++; },
        getPixelBytesNumber:()=>40000,getImageInfo:async()=>({size:{width:100,height:100}}) }),
      release: async () => { sourceReleased++; },
    }),
  };
  const Base64Helper = class { decodeSync() { return new Uint8Array([0x89, 0x50, 0x4e, 0x47]); } };
  const png = load({
    mac: true,
    image, Base64Helper,
    replies: { peek: { version: 7, format: 'png', text: '', dataBase64: 'iVBORw==', textBytes: 4 }, applied: { localPasteboardApplied: true } },
  });
  png.client.foreground = true;
  await png.client.applyRemoteClipboard();
  assert.deepEqual(png.writes.map(w => w.type), ['pixelMap']);
  assert.equal(released, 1);
  assert.equal(sourceReleased, 1);
  assert.deepEqual(png.calls.map(c => c.event.action), ['peek', 'applied']);
});

test('unsupported RTF or failed image decode does not overwrite the local pasteboard or acknowledge', async () => {
  const rtf = load({
    mac: true,
    replies: { peek: { version: 8, format: 'rtf', text: '', dataBase64: 'e1xydGYx', textBytes: 7 } },
  });
  await rtf.client.applyRemoteClipboard();
  assert.equal(rtf.writes.length, 0);
  assert.deepEqual(rtf.calls.map(c => c.event.action), ['peek']);
  assert.match(rtf.client.view.clipText, /未应用/);

  const broken = load({
    mac: true,
    image: { createImageSource: () => ({ createPixelMap: async () => { throw new Error('decode'); }, release: async () => {} }) },
    Base64Helper: class { decodeSync() { return new Uint8Array([1, 2]); } },
    replies: { peek: { version: 9, format: 'png', text: '', dataBase64: 'AQI=', textBytes: 2 } },
  });
  await broken.client.applyRemoteClipboard();
  assert.equal(broken.writes.length, 0);
  assert.deepEqual(broken.calls.map(c => c.event.action), ['peek']);
});

test('auto sync applies remote rich content only after pasteboard write and keeps echo tracking clean', async () => {
  const html = load({
    mac: true,
    replies: {
      peek: { version: 10, format: 'html', text: '', html: '<i>auto</i>', textBytes: 11 },
      applied: { localPasteboardApplied: true },
    },
  });
  html.client.autoClipboardEnabled = true;
  html.client.foreground = true;
  await html.client.autoApplyRemote();
  assert.deepEqual(html.writes.map(w => w.type), ['text/html']);
  assert.deepEqual(html.calls.map(c => c.event.action), ['peek', 'applied']);
  assert.equal(html.client.appliedVersion, 10);
  assert.equal(html.client.lastRemoteText, '');

  const over = load({
    mac: true,
    replies: { peek: { version: 11, format: 'png', text: '', dataBase64: 'x'.repeat(1024 * 1024 * 2 + 1), textBytes: 1 } },
  });
  over.client.autoClipboardEnabled = true;
  over.client.foreground = true;
  await over.client.autoApplyRemote();
  assert.equal(over.writes.length, 0);
  assert.deepEqual(over.calls.map(c => c.event.action), ['peek']);
  assert.equal(over.client.appliedVersion, 0);
});

test('image size, MIME, cancellation and decoder failures never commit or acknowledge untrusted data',async()=>{
  for(const mode of ['dimensions','area','mime','decode','overflow','revoke','watch','stale','ok']){
    let allowed=true,decodes=0,release=0;
    const size=mode==='dimensions'?{width:8193,height:1}:mode==='area'?{width:5000,height:5000}:{width:2,height:2};
    const image={PixelMapFormat:{RGBA_8888:3},createImageSource:()=>({
      getImageInfo:async()=>({size,mimeType:mode==='mime'?'image/gif':'image/jpeg'}),
      release:async()=>{release++;},
      createPixelMap:async opts=>{
        decodes++;
        assert.equal(opts.index,0);
        if(mode==='decode')throw Error('bad image');
        if(mode==='watch')allowed=false;
        if(mode==='revoke')await sample.client.disableClipboard();
        return {
          getPixelBytesNumber:()=>mode==='overflow'?64*1024*1024:16,
          getImageInfo:async()=>({size:mode==='stale'?{width:9,height:7}:size}),
          release:async()=>{release++;}
        };
      }
    })};
    const sample=load({mac:true,image,allowed:()=>allowed,
      replies:{peek:{version:22,format:'jpeg',dataBase64:'/9j/',hasFallback:true}}});
    await sample.client.applyRemoteClipboard();
    const actions=sample.calls.map(c=>c.event.action);
    assert.equal(decodes,['dimensions','area','mime'].includes(mode)?0:1,mode);
    assert.equal(release,decodes&&mode!=='decode'?2:1,mode);
    assert.equal(sample.writes.length,mode==='ok'?1:0,mode);
    assert.equal(actions.includes('applied'),mode==='ok',mode);
    assert.equal(actions.includes('fallback'),!['watch','revoke','ok'].includes(mode),mode);
  }
});

test('clipboard role checks precede all OS reads and a stale peek cannot write after disable',async()=>{
  let reads=0;
  const blocked=load({mac:true,allowed:()=>false,onRead:()=>reads++});
  blocked.client.autoClipboardEnabled=true;
  await blocked.client.captureLocalClipboard();
  await blocked.client.pushLocalClipboardNow();
  await blocked.client.autoPushLocal();
  await blocked.client.autoApplyRemote();
  assert.equal(reads,0);
  assert.equal(blocked.calls.length,0);
  const sample=load({mac:true,replies:{peek:{version:23,text:'late'}}});
  const pending=sample.client.applyRemoteClipboard();
  await sample.client.disableClipboard();
  await pending;
  assert.equal(sample.writes.length,0);
  assert.deepEqual(sample.calls.map(c=>c.event.action),['peek','disable']);
  const win=load({replies:{peek:{version:24,text:'x'.repeat(30721)}}});
  await win.client.applyRemoteClipboard();
  assert.equal(win.writes.length,0);
});

test('Rust protocol keeps shared hard caps, named rich formats and the legacy case split', () => {
  const rust = name => fs.readFileSync(path.join(__dirname, '../rust/src', name), 'utf8');
  const clipboard = rust('clipboard.rs');
  const rich = rust('clipboard_rich.rs');
  const protocol = rust('clipboard_protocol.rs');
  assert.match(clipboard, /pub const MAX_TEXT:usize=30\*1024;/);
  assert.match(clipboard, /pub const MAX_CLIPBOARD_BYTES:usize=1024\*1024;/);
  assert.match(clipboard, /rich_offer=mac/);
  assert.match(clipboard, /if rich_offer\{let offer=self\.rich\.offer_any_host/);
  assert.match(clipboard, /else\{out\.push\(\(1,crate::wire::envelope\(id,21,&text::text_request\(id,s\)\)\)\);\}/);
  assert.match(protocol, /MAX_CLIPBOARD_BYTES/);
  assert.match(rich, /const MAX_BLOCKS:usize=64;/);
  assert.match(rich, /REASSEMBLY_TIMEOUT/);
  assert.match(rich, /"public\.html"/);
  assert.match(rich, /"public\.rtf"/);
  assert.match(rich, /"public\.png"/);
  assert.match(rich, /"public\.jpeg"/);
  assert.match(rich, /"public\.tiff"/);
  assert.match(rich, /switch_to_next/);
});
