// Runnable state tests for the manual SMS sign-in path. These drive the real
// AuthClient class and the real SmsLoginModel inside a vm with a scripted core, so the
// UI predicates and the client transitions are exercised, not just grepped.
// Run: node --test scripts/test-sms-auth-state.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');

const pages = path.join(__dirname, '../entry/src/main/ets/pages');
const source = name => fs.readFileSync(path.join(pages, name), 'utf8');
const arkCode = name => source(name).replace(/^import .*\r?\n/gm, '').replace(/^export /gm, '');

const PHONE = '13800012345';
const MASKED = '138****2345';
const CODE = '135790';

const baseView = overrides => Object.assign({
  state: 'signed_out', message: '', loggedIn: false, accountLabel: '', qr: '', devices: [],
  devicesUpdatedAtMs: 0, devicesRefreshFailed: false, devicesIncomplete: 0, refreshes: 0,
  httpStatus: 0, apiCode: 0, pending: false, suspended: false, canResume: false,
  qrExpiresAtMs: 0, qrPersistence: 'none', qrExportAllowed: false, smsSupported: true,
  authMode: 'qr', smsState: 'idle', smsMessage: '', smsRetryAfterSec: 0,
  smsCodeExpiresInSec: 0, smsMaskedPhone: '', sameDeviceDeepLinkSupported: false,
}, overrides || {});

// The same closed set the Rust core enforces, so the fake refuses like the core does.
const CLOSED = ['challenge', 'rate_limited', 'expired', 'attempts_exhausted', 'invalid_response',
  'already_signed_in', 'unavailable', 'off', 'idle', 'registering', 'sending'];

// Load the real client plus the real UI model into one context.
function load({ verify = 'success', devices = 'ok', verifyResponse = null, restoredQr = false } = {}) {
  const state = {
    view: baseView(restoredQr ? {canResume:true, suspended:true, qrExpiresAtMs:Date.now()+300000} : {}),
    seq: 0,
    pending: null,
    verifyCount: 0,
    sendCount: 0,
    ops: [],
    observed: [],
  };
  const reply = (request, view) => JSON.stringify({ view: view || state.view, request: request || null });
  const httpPosts = [];
  const timers = new Map();
  let timerId = 0;
  const requestQr = kind => {
    state.pending = { id: ++state.seq, kind };
    state.view.pending = true;
    return reply({ ...state.pending, url:'https://synthetic.invalid/'+kind, method:'POST', headers:{}, body:'', timeoutMs:60000 });
  };
  const clearQr = () => {
    state.pending = null;
    Object.assign(state.view, {qr:'', canResume:false, pending:false, qrExpiresAtMs:0});
  };

  const core = {
    boot() { state.view.state = 'signed_out'; return reply(null); },
    begin() {
      clearQr();
      Object.assign(state.view, {state:'loading_qr', authMode:'qr', suspended:false, smsMaskedPhone:'', smsCodeExpiresInSec:0});
      return requestQr('generate');
    },
    poll() { return requestQr('poll'); },
    cancel() { clearQr(); state.view.state='cancelled'; return reply(null); },
    suspend() {
      state.pending = null;
      Object.assign(state.view, {authMode:'qr', suspended:true, pending:false, qr:'', smsMaskedPhone:'', smsCodeExpiresInSec:0});
      return reply(null);
    },
    resume() {
      state.view.suspended = false;
      return state.view.canResume ? core.poll() : reply(null);
    },
    logout() { state.view=baseView(); return reply(null); },
    sms_begin() {
      clearQr();
      state.view.state = 'sms_login';
      state.view.authMode = 'sms';
      state.view.smsState = 'idle';
      state.view.smsMessage = '输入手机号，手动获取短信验证码';
      return reply(null);
    },
    sms_send() {
      if (state.view.smsRetryAfterSec > 0) {
        // Mirrors the core: the resend gate answers with a countdown and no request.
        state.view.smsState = 'cooldown';
        state.view.smsMessage = '验证码请求过于频繁，请稍后手动重发';
        return reply(null);
      }
      state.sendCount += 1;
      state.seq += 1;
      state.pending = { id: state.seq, kind: 'sms_code' };
      state.view.pending = true;
      state.view.smsState = 'sending';
      state.view.smsRetryAfterSec = 60;
      return reply({ id: state.seq, kind: 'sms_code', url: 'https://synthetic.invalid/code', method: 'POST', headers: {}, body: '{}', timeoutMs: 12000 });
    },
    sms_submit() {
      if (CLOSED.indexOf(state.view.smsState) >= 0) {
        // The core refuses a closed transaction without touching the network.
        return reply(null);
      }
      state.verifyCount += 1;
      state.seq += 1;
      state.pending = { id: state.seq, kind: 'sms_verify' };
      state.view.pending = true;
      state.view.smsState = 'verifying';
      return reply({ id: state.seq, kind: 'sms_verify', url: 'https://synthetic.invalid/login', method: 'POST', headers: {}, body: '{}', timeoutMs: 12000 });
    },
    refresh() {
      if (devices === 'none') { return reply(null); }
      state.seq += 1;
      state.pending = { id: state.seq, kind: 'devices' };
      state.view.pending = true;
      return reply({ id: state.seq, kind: 'devices', url: 'https://synthetic.invalid/devices', method: 'GET', headers: {}, body: '', timeoutMs: 12000 });
    },
    response(command) {
      if (state.view.suspended || state.pending?.id !== command.id) return reply(null);
      const kind = state.pending ? state.pending.kind : '';
      state.pending = null;
      state.view.pending = false;
      if (kind === 'generate') {
        Object.assign(state.view, {state:'waiting_scan', qr:'synthetic-qr', canResume:true, qrExpiresAtMs:Date.now()+300000});
      } else if (kind === 'poll') {
        Object.assign(state.view, {state:'scanned'});
      } else if (kind === 'sms_code') {
        state.view.smsState = 'awaiting_code';
        state.view.smsMessage = '验证码已发送，请手动输入后提交';
        state.view.smsCodeExpiresInSec = 300;
        state.view.smsMaskedPhone = MASKED;
        state.view.smsRetryAfterSec = 60;
      } else if (kind === 'sms_verify') {
        state.verifyResponse = { httpStatus: command.httpStatus, body: command.body };
        if (verify === 'challenge' || verify === 'rate_limited') {
          state.view.smsState = verify;
          state.view.smsMessage = verify === 'challenge' ? '需要人机或安全校验，请改用扫码登录' : '请求过于频繁，请稍后手动重试';
          state.view.smsCodeExpiresInSec = 0;
          state.view.smsMaskedPhone = '';
          state.view.smsRetryAfterSec = 60;
        } else if (verify === 'rejected') {
          state.view.smsState = 'rejected';
          state.view.smsMessage = '验证码无效或请求被拒绝，请重新输入或手动重发';
          state.view.smsCodeExpiresInSec = 240;
          state.view.smsMaskedPhone = MASKED;
        } else {
          state.view.loggedIn = true;
          state.view.authMode = 'qr';
          state.view.state = 'signed_in';
          state.view.smsState = 'idle';
          state.view.smsCodeExpiresInSec = 0;
          state.view.smsMaskedPhone = '';
          state.view.smsRetryAfterSec = 0;
        }
      } else if (kind === 'devices') {
        if (devices === 'expired') {
          Object.assign(state.view,{loggedIn:false,state:'expired',devicesRefreshFailed:true});
        } else if (devices === 'fail') {
          state.view.devicesRefreshFailed = true;
        } else {
          state.view.refreshes += 1;
          state.view.devicesRefreshFailed = false;
          state.view.devicesUpdatedAtMs = 1;
          state.view.devices = [{ key: 'own', current: true, fields: {} }];
        }
      }
      return reply(null);
    },
    sms_cancel() {
      state.view.authMode = 'qr';
      state.view.smsState = 'idle';
      return reply(null);
    },
  };

  const invoke = async raw => {
    const command = JSON.parse(raw);
    state.ops.push(command.op);
    const handler = core[command.op];
    return handler ? handler(command) : reply(null);
  };
  const http = {
    HttpDataType: { STRING: 0 },
    RequestMethod: { GET: 0, POST: 1, PUT: 2 },
    createHttp() {
      let poll;
      return {
        request(url, options) {
          return new Promise(resolve => {
            const kind = state.pending ? state.pending.kind : '';
            httpPosts.push(kind);
            if (kind === 'poll') {
              // Deliberately allow a late callback after destroy().
              poll = state.poll = {destroyed:false, reply:()=>resolve({responseCode:200,result:'{}'})};
              return;
            }
            if (kind === 'sms_verify') {
              // What the page would render at the moment the verification is in flight.
              state.observed.push({ needs: client.smsLoginNeedsDevices(), loggedIn: client.view.loggedIn });
              if (verifyResponse) {
                resolve(verifyResponse);
                return;
              }
            }
            resolve({ responseCode: 200, result: JSON.stringify({ code: 0 }) });
          });
        },
        destroy() { if (poll) poll.destroyed = true; },
      };
    },
  };

  const controller = arkCode('Index.ets').split(/  build\(\)\s*\{/)[0]
    .replace(/@Entry|@Component|@State|@StorageLink\([^)]+\)/g,'').replace('struct Index','class Index') + '\n}';
  const code = stripTypeScriptTypes([arkCode('AuthClient.ets'), arkCode('SmsLoginModel.ts'), controller,
    '({ Index, client, emptyView, smsSubmitEnabled, smsSendEnabled, smsSubmitStateOpen });'].join('\n'));
  const api = vm.runInNewContext(code, {
    http, invoke, hilog: { info() {}, warn() {}, error() {} },
    preferences: { getPreferencesSync: () => { throw new Error('unused'); } },
    emptyClientVersionOverride: () => ({ version: '', build: '' }),
    validatedLocalName: () => '', Date, JSON, Math, Promise,
    setTimeout(fn,ms){ timers.set(++timerId,{fn,ms}); return timerId; },
    clearTimeout(id){ timers.delete(id); }, setInterval:()=>1, clearInterval(){},
    deviceInfo:{deviceType:'phone'}, Scroller:class {}, MainWindowChrome:class { show(){} hide(){} }, takeLoginSlot:()=>-1,
    accounts:{bootAll:()=>client.boot(), activateDefault(){}, completeLogin:async ()=>'ok', logout:()=>client.logout()},
  });
  const client = api.client.slotClient(0);
  const index = new api.Index();
  index.getUIContext = () => ({getRouter:()=>({replaceUrl: async ({url})=>{state.route=url;}})});
  const firePoll = () => {
    const delay = [...timers].find(([,timer])=>timer.ms===350);
    assert.ok(delay,'QR is waiting to poll');
    timers.delete(delay[0]);
    delay[1].fn();
  };
  return { client, model: api, state, httpPosts, index, firePoll, timers };
}

async function beginAndSend(client) {
  await client.boot();
  await client.smsBegin();
  await client.smsSend(PHONE);
  assert.equal(client.view.smsState, 'awaiting_code');
}

const tick = () => new Promise(resolve => setImmediate(resolve));
async function openLogin(options) {
  const harness = load(options);
  harness.index.aboutToAppear();
  harness.index.onPageShow();
  await tick();
  return harness;
}

test('cold start and restored QR both enter working SMS without a QR request or poll', async () => {
  for (const restoredQr of [false,true]) {
    const {index,state,httpPosts,client,timers} = await openLogin({restoredQr});
    assert.equal(index.qrSelected,false);
    assert.equal(index.smsReady(),true);
    assert.equal(index.view.qr,'');
    assert.equal(index.view.canResume,false);
    assert.equal(client.busy,false);
    assert.equal(timers.size,0);
    assert.deepEqual(httpPosts,[]);
    assert.deepEqual(state.ops,restoredQr?['boot','sms_begin','resume']:['boot','sms_begin']);
    index.smsPhone=PHONE;
    assert.equal(index.canSendSms(),true);
    await index.sendSmsCode();
    assert.equal(index.canSendSms(),false);
    index.smsCode=CODE;
    assert.equal(index.canSubmitSms(),true,'the resend cooldown does not block a live code');
    await index.submitSmsCode();
    assert.deepEqual(httpPosts,['sms_code','sms_verify','devices']);
    assert.equal(state.route,'pages/Devices');
    index.aboutToDisappear();
  }
});

test('switching out of a pending poll allows SMS before the old reply, preserving a verification error', async () => {
  const {index,client,state,httpPosts,firePoll,timers}=await openLogin({verify:'rejected'});
  const qr=index.switchToQr();
  await tick();
  assert.deepEqual(httpPosts,['generate']);
  assert.equal(index.view.qr,'synthetic-qr');
  firePoll();
  await tick();
  assert.equal(index.view.pending,true);
  assert.equal(client.busy,true);
  assert.deepEqual(httpPosts,['generate','poll']);
  const sms=index.switchToSms();
  assert.equal(index.qrSelected,false);
  assert.equal(state.poll.destroyed,true,'abort is synchronous');
  await sms;
  assert.equal(timers.size,0);
  assert.equal(client.busy,false);
  assert.equal(index.view.pending,false);
  assert.equal(index.view.qr,'');
  index.smsPhone=PHONE;
  assert.equal(index.canSendSms(),true);
  await index.sendSmsCode();
  index.smsCode=CODE;
  assert.equal(index.canSubmitSms(),true);
  await index.submitSmsCode();
  const before=state.ops.slice();
  state.poll.reply();
  await qr;
  assert.deepEqual(state.ops,before,'late poll must not reach the core');
  assert.equal(index.view.smsState,'rejected');
  assert.match(index.view.smsMessage,/验证码无效/);
  assert.equal(index.smsReady(),true);
  index.smsCode='246802';
  assert.equal(index.canSubmitSms(),true);
  assert.equal(state.route,undefined);
  index.aboutToDisappear();
});

test('rapid back-switch invalidates a QR start before boot completes and cancels a scheduled poll', async () => {
  const {index,client,httpPosts,timers}=await openLogin();
  const first=index.switchToQr();
  await index.switchToSms();
  await first;
  assert.deepEqual(httpPosts,[]);
  const next=index.switchToQr();
  await tick();
  await index.switchToSms();
  await next;
  assert.equal(timers.size,0);
  assert.deepEqual(httpPosts,['generate']);
  assert.equal(client.busy,false);
  assert.equal(index.smsReady(),true);
  index.aboutToDisappear();
});

test('hide, disappear and a foreground cycle retire the QR generation even during a long poll', async () => {
  for(const event of ['onPageHide','aboutToDisappear','foreground']){
    const {index,client,model,state,firePoll,httpPosts,timers}=await openLogin();
    const qr=index.switchToQr();
    await tick();
    firePoll();
    await tick();
    if(event==='foreground'){
      model.client.suspend();
      assert.equal(index.qrSelected,false);
      await model.client.resume();
    }else{
      index[event]();
      if(event==='onPageHide')index.onPageShow();
    }
    await tick();
    assert.equal(state.poll.destroyed,true,event);
    assert.equal(timers.size,0,event);
    assert.equal(index.qrSelected,false,event);
    assert.equal(client.view.canResume,false,event);
    assert.equal(client.busy,false,event);
    if(event!=='aboutToDisappear')assert.equal(index.smsReady(),true,event);
    const before=state.ops.slice();
    state.poll.reply();
    await qr;
    assert.deepEqual(state.ops,before,event);
    assert.deepEqual(httpPosts,['generate','poll'],event);
    if(event!=='aboutToDisappear')index.aboutToDisappear();
  }
});

test('a fast background/foreground cycle drops SMS input but preserves the resend deadline', async () => {
  const {index,model,httpPosts}=await openLogin();
  index.smsPhone=PHONE;
  await index.sendSmsCode();
  index.smsCode=CODE;
  model.client.suspend();
  assert.equal(index.smsPhone,'');
  assert.equal(index.smsCode,'');
  await model.client.resume();
  assert.equal(index.smsReady(),true);
  index.smsPhone=PHONE;
  assert.equal(index.canSendSms(),false);
  assert.equal(index.canSubmitSms(),false);
  assert.deepEqual(httpPosts,['sms_code']);
  index.aboutToDisappear();
});

test('exiting device confirmation returns to the SMS form without fetching a QR', async () => {
  const {index,state,httpPosts}=await openLogin({devices:'fail'});
  index.smsPhone=PHONE;
  await index.sendSmsCode();
  index.smsCode=CODE;
  await index.submitSmsCode();
  assert.equal(index.smsDevicesPending,true);
  assert.equal(state.route,undefined);
  await index.logoutPending();
  assert.equal(index.smsDevicesPending,false);
  assert.equal(index.smsReady(),true);
  assert.equal(index.smsPhone,'');
  assert.deepEqual(httpPosts,['sms_code','sms_verify','devices']);
  index.aboutToDisappear();
});

test('expiry during own-device confirmation reopens SMS with an error and a working send button', async () => {
  const {index,client,state,httpPosts}=await openLogin({devices:'expired'});
  index.smsPhone=PHONE;
  await index.sendSmsCode();
  index.smsCode=CODE;
  await index.submitSmsCode();
  await tick();
  assert.equal(state.route,undefined);
  assert.equal(index.smsSessionExpired,true);
  assert.equal(index.smsDevicesPending,false);
  assert.equal(client.busy,false);
  index.smsPhone=PHONE;
  assert.equal(index.canSendSms(),true);
  await index.sendSmsCode();
  assert.equal(index.smsSessionExpired,false);
  assert.deepEqual(httpPosts,['sms_code','sms_verify','devices','sms_code']);
  index.aboutToDisappear();
});

test('the reported repro: a challenge or a limit must disable the submit button', () => {
  // Exactly the reported call: a well-formed synthetic code with a live TTL.
  const { model } = load();
  assert.equal(model.smsSubmitEnabled('challenge', CODE, 300), false);
  assert.equal(model.smsSubmitEnabled('rate_limited', CODE, 300), false);
  // Control: an ordinary error keeps the code correctable.
  assert.equal(model.smsSubmitEnabled('rejected', CODE, 300), true);
  assert.equal(model.smsSubmitEnabled('network_error', CODE, 300), true);
  // The state table is shared with the core's own closed set.
  for (const closed of ['challenge', 'rate_limited', 'expired', 'attempts_exhausted', 'invalid_response']) {
    assert.equal(model.smsSubmitStateOpen(closed), false, closed);
  }
});

test('a challenge on verification stops the code and sends nothing more', async () => {
  const { client, model, state, httpPosts } = load({ verify: 'challenge' });
  await beginAndSend(client);
  const accepted = await client.smsSubmit(CODE);
  assert.equal(accepted, false, 'a challenge is not a completed login');
  assert.equal(client.view.smsState, 'challenge');
  assert.equal(client.view.smsCodeExpiresInSec, 0);
  assert.equal(client.view.smsMaskedPhone, '');
  assert.equal(model.smsSubmitEnabled(client.view.smsState, CODE, 300), false);
  const posts = httpPosts.length;
  // A second manual submit cannot be used to re-open the challenged transaction.
  assert.equal(await client.smsSubmit(CODE), false);
  assert.equal(httpPosts.length, posts, 'no verification request after a challenge');
  assert.equal(state.verifyCount, 1);
  // ...and the resend path is gated by the policy cooldown as well.
  await client.smsSend(PHONE);
  assert.equal(httpPosts.length, posts, 'no send request while cooling down');
  assert.equal(state.sendCount, 1);
});

test('a 429 on verification cools down and spends the code', async () => {
  const { client, model, state, httpPosts } = load({ verify: 'rate_limited' });
  await beginAndSend(client);
  assert.equal(await client.smsSubmit(CODE), false);
  assert.equal(client.view.smsState, 'rate_limited');
  assert.equal(client.view.smsCodeExpiresInSec, 0);
  assert.ok(client.view.smsRetryAfterSec > 0, 'the limited attempt arms a cooldown');
  assert.equal(model.smsSubmitEnabled(client.view.smsState, CODE, 300), false);
  assert.equal(model.smsSendEnabled(client.view.smsState, PHONE, client.view.smsRetryAfterSec), false);
  const posts = httpPosts.length;
  await client.smsSubmit(CODE);
  await client.smsSend(PHONE);
  assert.equal(httpPosts.length, posts, 'neither path may repeat the limited transaction');
  assert.equal(state.verifyCount, 1);
  assert.equal(state.sendCount, 1);
});

test('an oversized SMS response keeps the HTTP status for the core', async () => {
  const verifyResponse = { responseCode: 429, result: '<html>' + 'x'.repeat(1048576) + '</html>' };
  const { client, state } = load({ verify: 'rate_limited', verifyResponse });
  await beginAndSend(client);
  assert.equal(await client.smsSubmit(CODE), false);
  assert.deepEqual(state.verifyResponse, { httpStatus: 429, body: '' });
  assert.equal(client.view.smsState, 'rate_limited');
});

test('an ordinary error code still allows a hand correction', async () => {
  const { client, model, state, httpPosts } = load({ verify: 'rejected' });
  await beginAndSend(client);
  assert.equal(await client.smsSubmit(CODE), false, 'a wrong code is not a login');
  assert.equal(client.view.smsState, 'rejected');
  assert.ok(client.view.smsCodeExpiresInSec > 0, 'the code stays usable');
  assert.equal(model.smsSubmitEnabled(client.view.smsState, '246802', client.view.smsCodeExpiresInSec), true);
  const posts = httpPosts.length;
  assert.equal(await client.smsSubmit('246802'), false);
  assert.equal(httpPosts.length, posts + 1, 'the corrected code is submitted once');
  assert.equal(state.verifyCount, 2);
});

test('no device confirmation is shown before the session exists', async () => {
  const { client, state } = load({ verify: 'success', devices: 'ok' });
  await beginAndSend(client);
  assert.equal(client.smsLoginNeedsDevices(), false, 'no session, nothing to confirm yet');
  const done = await client.smsSubmit(CODE);
  assert.equal(done, true);
  // The page only saw "verifying" while the request was in flight.
  assert.equal(state.observed.length, 1);
  assert.equal(state.observed[0].loggedIn, false);
  assert.equal(state.observed[0].needs, false, 'the device panel must not appear early');
  assert.equal(client.view.loggedIn, true);
  assert.equal(client.smsLoginNeedsDevices(), false, 'a fresh own-device list was fetched');
});

test('a session without a fresh device list is not reported as success', async () => {
  const { client, state } = load({ verify: 'success', devices: 'fail' });
  await beginAndSend(client);
  const done = await client.smsSubmit(CODE);
  assert.equal(done, false, 'a token alone is not success');
  assert.equal(client.view.loggedIn, true);
  assert.equal(client.view.devicesRefreshFailed, true);
  assert.equal(client.smsLoginNeedsDevices(), true, 'the page shows the device-confirm panel');
  // Retrying while the refresh keeps failing still reports no success.
  assert.equal(await client.smsRetryDevices(), false);
  assert.equal(state.observed[0].needs, false);
});

test('a second tap cannot overwrite the submission already in flight', async () => {
  const { client, state, httpPosts } = load({ verify: 'success', devices: 'ok' });
  await beginAndSend(client);
  const first = client.smsSubmit(CODE);
  const second = client.smsSubmit('246802');
  const [a, b] = await Promise.all([first, second]);
  assert.equal(b, false, 'the duplicate is refused');
  assert.equal(a, true);
  assert.equal(state.verifyCount, 1, 'only one verification was attempted');
  assert.equal(httpPosts.filter(kind => kind === 'sms_verify').length, 1);
});
