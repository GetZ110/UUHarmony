const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const readPage = name => fs.readFileSync(path.join(root, 'entry/src/main/ets/pages', name), 'utf8');
const stripArk = src => src.replace(/^import .*\r?\n/gm, '').replace(/^export /gm, '');

const feedbackCode = stripTypeScriptTypes(stripArk(readPage('FeedbackUrl.ts')) + `
  ({
    GITHUB_ISSUE_NEW_URL,
    GITHUB_ISSUE_TEMPLATE,
    MAX_FEEDBACK_URL_BYTES,
    CLIPBOARD_FALLBACK_NOTE,
    sanitizeFeedbackText,
    safeEncodeQueryValue,
    utf8ByteLength,
    buildGithubFeedbackUrl
  });
`);
const feedback = vm.runInNewContext(feedbackCode, {});

const diagCode = stripTypeScriptTypes(stripArk(readPage('ConnectionDiagnostics.ets')) + `
  ({ BUILD_TAG, diag });
`);

function parseQuery(url) {
  const idx = url.indexOf('?');
  assert.ok(idx > 0, 'URL must contain query string');
  const params = new Map();
  for (const part of url.slice(idx + 1).split('&')) {
    const eq = part.indexOf('=');
    assert.ok(eq > 0, 'Query part must have =');
    const k = decodeURIComponent(part.slice(0, eq));
    const v = decodeURIComponent(part.slice(eq + 1));
    params.set(k, v);
  }
  return params;
}

function makeDiag() {
  return vm.runInNewContext(diagCode, {
    Date,
    bundleManager: { BundleFlag: { GET_BUNDLE_INFO_DEFAULT: 0 }, async getBundleInfoForSelf() { return { versionName: '1.2.10', versionCode: 1002010 }; } },
    deviceInfo: { deviceType: '2in1', sdkApiVersion: 26, firstApiVersion: 20 },
    connection: { getDefaultNetSync() { return {}; }, getNetCapabilitiesSync() { return { bearerTypes: [1] }; } },
    pasteboard: { MIMETYPE_TEXT_PLAIN: 'text/plain', createData: () => ({}), getSystemPasteboard: () => ({ async setData() {} }) },
  });
}

test('bug_report.yml template IDs match prefilled URL parameters', () => {
  const yaml = fs.readFileSync(path.join(root, '.github/ISSUE_TEMPLATE/bug_report.yml'), 'utf8');
  const ids = [...yaml.matchAll(/^\s*id:\s*([a-z_]+)\s*$/gm)].map(m => m[1]);
  assert.ok(ids.includes('version'));
  assert.ok(ids.includes('devices'));
  assert.ok(ids.includes('diagnostics'));

  const result = feedback.buildGithubFeedbackUrl({
    report: 'UUHarmony connection diagnostics (local only)\napp: 1.2.10(1002010) buildTag=v1.2.11-macos-beta.9\ndevice: 2in1\nenv api=26 first=20\n---\n[1.00s] epoch=1 first_render',
    appVersion: '1.2.10(1002010)',
    buildTag: 'v1.2.11-macos-beta.9',
    deviceType: '2in1',
    osApi: 26,
  });

  assert.ok(result.url.startsWith(feedback.GITHUB_ISSUE_NEW_URL + '?'));
  assert.equal(result.copiedFullReport, false);
  assert.equal(result.truncated, false);
  assert.equal(result.urlBytes, Buffer.byteLength(result.url, 'utf8'));
  assert.ok(result.urlBytes <= feedback.MAX_FEEDBACK_URL_BYTES);

  const q = parseQuery(result.url);
  assert.equal(q.get('template'), 'bug_report.yml');
  assert.equal(q.get('labels'), 'bug');
  assert.match(q.get('title'), /^\[Bug\]: /);
  assert.equal(q.get('version'), '1.2.10(1002010) / v1.2.11-macos-beta.9');
  assert.match(q.get('devices'), /HarmonyOS 2in1 \/ API 26/);
  assert.match(q.get('diagnostics'), /first_render/);
  assert.equal(q.has('body'), false);
});

test('generic fallback mode prefills title, labels=bug, and Markdown body', () => {
  const result = feedback.buildGithubFeedbackUrl({
    report: 'line1\nline2',
    appVersion: '1.2.10(1002010)',
    buildTag: 'v1.2.11-macos-beta.9',
    deviceType: 'phone',
    osApi: 26,
    useTemplate: false,
  });
  const q = parseQuery(result.url);
  assert.equal(q.has('template'), false);
  assert.equal(q.get('labels'), 'bug');
  assert.match(q.get('title'), /1\.2\.10\(1002010\)/);
  assert.match(q.get('body'), /### 版本\n1\.2\.10\(1002010\) \/ v1\.2\.11-macos-beta\.9/);
  assert.match(q.get('body'), /### 设备与系统\n控制端：HarmonyOS phone \/ API 26/);
  assert.match(q.get('body'), /```text\nline1\nline2\n```/);
});

test('encoding handles Chinese, CRLF newlines, RFC 3986 punctuation, emoji, and lone surrogates', () => {
  const raw = "中文反馈！\r\n第二行(test)*!'()\n表情😀\uD800结束";
  const encoded = feedback.safeEncodeQueryValue(raw);
  assert.doesNotMatch(encoded, /[!'()*]/);
  assert.doesNotMatch(encoded, /[\r\n]/);
  const decoded = decodeURIComponent(encoded);
  assert.equal(decoded, "中文反馈！\r\n第二行(test)*!'()\n表情😀\uFFFD结束");
  assert.equal(feedback.utf8ByteLength(encoded), Buffer.byteLength(encoded, 'utf8'));
  assert.equal(feedback.utf8ByteLength('中文😀'), Buffer.byteLength('中文😀', 'utf8'));
});

test('secondary redaction strips paths, tokens, cookies, private IPv4, phones, and emails', () => {
  const raw = [
    'win=C:\\Users\\alice\\Documents\\debug.log',
    'win2=C:/Users/bob/Desktop/a.txt',
    'win3=C:\\\\Users\\\\carol\\\\secret.txt',
    'mac=/Users/alice/Library/Logs/uu.log',
    'linux=/home/ubuntu/.config/uu.conf',
    'Authorization: Bearer abcDEF123._~+/=-',
    'hdr=Bearer standaloneTok777',
    'Cookie: session=supersecret; uid=42',
    'Set-Cookie: sid=xyz789; HttpOnly',
    'url=https://example.com/ws?token=topsecret123&access_token=tok999&api_key=k123',
    'password="myPassword!" secret=mySecret',
    'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'ips=192.168.1.25 10.0.0.8 172.16.5.1 172.31.255.254 127.0.0.1 169.254.12.34 100.64.1.2',
    'public_or_ver=4.49.0.6162 172.32.0.1 buildTag=v1.2.11-macos-beta.9 env api=26',
    'phones=13800138000 13912345678 +86 137-1234-5678',
    'nums=1002010 1766934000000',
    'mail=alice.wang@example.com',
  ].join('\r\n');

  const clean = feedback.sanitizeFeedbackText(raw);
  for (const leaked of [
    'alice', 'bob', 'carol', 'ubuntu',
    'abcDEF123', 'standaloneTok777', 'supersecret', 'xyz789', 'topsecret123', 'tok999', 'k123',
    'myPassword', 'mySecret', 'eyJhbGciOiJIUzI1NiJ9',
    '192.168.1.25', '10.0.0.8', '172.16.5.1', '172.31.255.254', '127.0.0.1', '169.254.12.34', '100.64.1.2',
    '13800138000', '13912345678', '137-1234-5678',
    'alice.wang@example.com',
    '\r',
  ]) {
    assert.equal(clean.includes(leaked), false, `Must redact: ${leaked}\nGot:\n${clean}`);
  }
  assert.match(clean, /<user-path>\//);
  assert.match(clean, /Authorization: <redacted>/);
  assert.match(clean, /Bearer <redacted>/);
  assert.match(clean, /Cookie: <redacted>/);
  assert.match(clean, /Set-Cookie: <redacted>/);
  assert.match(clean, /<redacted-jwt>/);
  assert.match(clean, /<private-ip>/);
  assert.match(clean, /<phone>/);
  assert.match(clean, /<email>/);
  // Safe versions, public IP boundary, and non-phone numeric IDs must stay intact.
  assert.ok(clean.includes('4.49.0.6162'));
  assert.ok(clean.includes('172.32.0.1'));
  assert.ok(clean.includes('v1.2.11-macos-beta.9'));
  assert.ok(clean.includes('env api=26'));
  assert.ok(clean.includes('1002010'));
  assert.ok(clean.includes('1766934000000'));
});

test('over-length report truncates middle, keeps head and tail, sets copiedFullReport, and stays <= 6000 bytes', () => {
  const { diag, BUILD_TAG } = makeDiag();
  for (let i = 0; i < 80; i++) {
    diag.addSocket(i, i === 79 ? 'failure' : 'upgrade', 'after_engineio', i === 79 ? -1001 : 0, i === 79 ? 502 : 101, 'timeout');
  }
  const report = diag.render('1.2.10(1002010)', 'HarmonyOS / 2in1');
  const padded = report + '\n[99.99s] leak=C:\\Users\\bob\\f.log token=secret999 phone=13800138000' +
    '\n[100.00s] final_key_event=disconnect_confirmed';
  assert.ok(Buffer.byteLength(feedback.safeEncodeQueryValue(padded), 'utf8') > 6000);

  const result = feedback.buildGithubFeedbackUrl({
    report: padded,
    appVersion: '读取中',
    buildTag: BUILD_TAG,
    deviceType: '2in1',
    osApi: 26,
  });

  assert.equal(result.truncated, true);
  assert.equal(result.copiedFullReport, true);
  assert.equal(result.urlBytes, Buffer.byteLength(result.url, 'utf8'));
  assert.ok(result.urlBytes <= 6000, `URL bytes ${result.urlBytes} exceeded 6000`);
  assert.equal(result.sanitizedReport.includes('secret999'), false);
  assert.equal(result.sanitizedReport.includes('13800138000'), false);
  assert.equal(result.sanitizedReport.includes('bob'), false);
  assert.ok(result.sanitizedReport.includes('final_key_event=disconnect_confirmed'));

  const q = parseQuery(result.url);
  assert.equal(q.get('version'), '1.2.10(1002010) / ' + BUILD_TAG);
  const diagText = q.get('diagnostics');
  assert.ok(diagText.includes(feedback.CLIPBOARD_FALLBACK_NOTE));
  assert.ok(diagText.includes('UUHarmony connection diagnostics (local only)'));
  assert.ok(diagText.includes('final_key_event=disconnect_confirmed'));
  assert.equal(diagText.includes('secret999'), false);
  assert.equal(diagText.includes('13800138000'), false);
});

test('single giant line with Chinese and emoji stays strictly <= 6000 bytes', () => {
  const giant = '日志😀'.repeat(2000);
  const result = feedback.buildGithubFeedbackUrl({
    report: giant,
    appVersion: '1.2.10(1002010)',
    buildTag: 'v1.2.11-macos-beta.9',
    deviceType: 'tablet',
    osApi: 26,
  });
  assert.equal(result.truncated, true);
  assert.equal(result.copiedFullReport, true);
  assert.equal(result.urlBytes, Buffer.byteLength(result.url, 'utf8'));
  assert.ok(result.urlBytes <= 6000);
  // Must remain valid UTF-8 / decodable URI component with no lone surrogates.
  const q = parseQuery(result.url);
  assert.ok(q.get('diagnostics').includes(feedback.CLIPBOARD_FALLBACK_NOTE));
  assert.doesNotMatch(q.get('diagnostics'), /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
});

test('tiny maxUrlBytes never throws and still honors limit when metadata fits', () => {
  const result = feedback.buildGithubFeedbackUrl({
    report: 'line\n'.repeat(20) + 'end',
    appVersion: '1.2.10(1002010)',
    buildTag: 'v1.2.11-macos-beta.9',
    deviceType: 'pc',
    osApi: 26,
    maxUrlBytes: 450,
  });
  assert.equal(result.truncated, true);
  assert.equal(result.copiedFullReport, true);
  assert.equal(result.urlBytes, Buffer.byteLength(result.url, 'utf8'));
  assert.ok(result.urlBytes <= 450, `Expected <= 450 bytes, got ${result.urlBytes}`);
});

test('AppSettings places GitHub feedback entry strictly inside diagnostics page and handles fallbacks', async () => {
  const settings = readPage('AppSettings.ets');
  const diagStart = settings.indexOf("}else if(this.page==='diagnostics'){");
  const diagEnd = settings.indexOf("}else if(this.page==='update'){");
  assert.ok(diagStart > 0 && diagEnd > diagStart);
  const diagSection = settings.slice(diagStart, diagEnd);
  assert.match(diagSection, /settingsRunSelfCheck/);
  assert.match(diagSection, /settingsCopyDiagnostics/);
  assert.match(diagSection, /settingsFeedbackGithub/);
  assert.match(diagSection, /settingsClearDiagnostics/);
  assert.equal((settings.match(/settingsFeedbackGithub/g) || []).length, 1);

  const methodStart = settings.indexOf('  private async submitGithubFeedback(');
  const methodEnd = settings.indexOf('  private async openQingqiStore(');
  assert.ok(methodStart > 0 && methodEnd > methodStart);
  const method = settings.slice(methodStart, methodEnd);
  const harness = vm.runInNewContext(stripTypeScriptTypes('new class {\n' + method + '\n}()'), {
    BUILD_TAG: 'v1.2.11-macos-beta.9',
    deviceInfo: { deviceType: '2in1', sdkApiVersion: 26 },
    buildGithubFeedbackUrl: feedback.buildGithubFeedbackUrl,
    diag: { count: () => 1, report: async () => 'app: 1.2.10(1002010) buildTag=v1.2.11-macos-beta.9\ndevice: 2in1\nenv api=26', copyText: async () => false },
    openExternal: async () => true,
  });
  const toasts = [];
  harness.saving = false;
  harness.version = '1.2.10';
  harness.versionCode = 1002010;
  harness.diagCount = 0;
  harness.getUIContext = () => ({ getHostContext: () => ({}), getPromptAction: () => ({ showToast: ({ message }) => toasts.push(message) }) });

  await harness.submitGithubFeedback();
  assert.equal(toasts.pop(), '已打开 GitHub 反馈页面');
  assert.equal(harness.saving, false);

  // Simulate over-length report with clipboard failure -> should not crash and still open browser.
  const hugeHarness = vm.runInNewContext(stripTypeScriptTypes('new class {\n' + method + '\n}()'), {
    BUILD_TAG: 'v1.2.11-macos-beta.9',
    deviceInfo: { deviceType: '2in1', sdkApiVersion: 26 },
    buildGithubFeedbackUrl: feedback.buildGithubFeedbackUrl,
    diag: { count: () => 80, report: async () => 'event=ws\n'.repeat(1000), copyText: async () => false },
    openExternal: async () => true,
  });
  Object.assign(hugeHarness, { saving: false, version: '1.2.10', versionCode: 1002010, diagCount: 0,
    getUIContext: () => ({ getHostContext: () => ({}), getPromptAction: () => ({ showToast: ({ message }) => toasts.push(message) }) }) });
  await hugeHarness.submitGithubFeedback();
  assert.match(toasts.pop(), /复制完整诊断失败/);

  // Simulate over-length report with clipboard success + browser open success.
  const copiedUrls = [];
  const okHarness = vm.runInNewContext(stripTypeScriptTypes('new class {\n' + method + '\n}()'), {
    BUILD_TAG: 'v1.2.11-macos-beta.9',
    deviceInfo: { deviceType: '2in1', sdkApiVersion: 26 },
    buildGithubFeedbackUrl: feedback.buildGithubFeedbackUrl,
    diag: { count: () => 80, report: async () => 'event=ws\n'.repeat(1000), copyText: async (text) => { copiedUrls.push(text); return true; } },
    openExternal: async (_ctx, url) => { assert.ok(Buffer.byteLength(url, 'utf8') <= 6000); return true; },
  });
  Object.assign(okHarness, { saving: false, version: '1.2.10', versionCode: 1002010, diagCount: 0,
    getUIContext: () => ({ getHostContext: () => ({}), getPromptAction: () => ({ showToast: ({ message }) => toasts.push(message) }) }) });
  await okHarness.submitGithubFeedback();
  assert.equal(copiedUrls.length, 1);
  assert.equal(toasts.pop(), '完整诊断已复制到剪贴板，已打开反馈页面');
});
