// SPDX-License-Identifier: GPL-3.0-only
// ArkTS-compatible Engine.IO 4 HTTPS Polling transport (Layer 3 signaling fallback).
// Design adapted from MIT-licensed lukedd666-sudo/UU-HarmonyOS (web/src/nativePolling.ts,
// entry/src/main/ets/bridge/NativeBridge.ets); see THIRD_PARTY_NOTICES.md.
// Security: HTTPS-only, no redirects, serial GET loop, serial POST queue, strict
// generation/cancel abort, and zero logging of sid, X-NRD-AUTH, tokens, or full URLs.

export const SIGNAL_HEADER_CONTROLLING: string = '0';
export const SIGNAL_HEADER_STREAMER_VERSION: string = 'V3.1.14';
export const SIGNAL_HEADER_STREAMER_FLAG: string = '{"sdp_flags":{"gzip_sdp":false}}';
export const EIO_RECORD_SEPARATOR: string = '\x1e';
export const POLLING_CONNECT_TIMEOUT_MS: number = 12000;
export const POLLING_READ_TIMEOUT_MS: number = 40000;
export const POLLING_MAX_FRAME_BYTES: number = 1048576;

export interface PollingPacket {
  kind: 'text' | 'binary';
  data: string;
}

export interface PollingHttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: string;
  connectTimeout: number;
  readTimeout: number;
}

export interface PollingHttpResponse {
  status: number;
  body: string;
}

export interface PollingHttpTask {
  promise: Promise<PollingHttpResponse>;
  abort: () => void;
}

export interface PollingTransport {
  request(req: PollingHttpRequest): PollingHttpTask;
}

export interface PollingCallbacks {
  onOpen: (pingInterval: number, pingTimeout: number) => void;
  onText: (text: string) => void;
  onBinary: (base64: string) => void;
  onFailure: (httpStatus: number, detail: string) => void;
  onClosed: () => void;
  isCurrent?: () => boolean;
}

export interface PollingOptions {
  autoPong?: boolean;
  nonce?: () => string;
  now?: () => number;
}

interface EngineOpenPayload {
  sid?: string;
  pingInterval?: number;
  pingTimeout?: number;
}

const B64_CHARS: string = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
  let out: string = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a: number = bytes[i];
    const hasB: boolean = i + 1 < bytes.length;
    const hasC: boolean = i + 2 < bytes.length;
    const b: number = hasB ? bytes[i + 1] : 0;
    const c: number = hasC ? bytes[i + 2] : 0;
    const triplet: number = (a << 16) | (b << 8) | c;
    out += B64_CHARS.charAt((triplet >> 18) & 63);
    out += B64_CHARS.charAt((triplet >> 12) & 63);
    out += hasB ? B64_CHARS.charAt((triplet >> 6) & 63) : '=';
    out += hasC ? B64_CHARS.charAt(triplet & 63) : '=';
  }
  return out;
}

export function base64ToBytes(b64: string): Uint8Array | null {
  const clean: string = b64.replace(/\s+/g, '');
  if (clean.length === 0) {
    return new Uint8Array(0);
  }
  if (clean.length % 4 !== 0) {
    return null;
  }
  let padding: number = 0;
  if (clean.endsWith('==')) {
    padding = 2;
  } else if (clean.endsWith('=')) {
    padding = 1;
  }
  const outLen: number = (clean.length * 3) / 4 - padding;
  const out: Uint8Array = new Uint8Array(outLen);
  let pos: number = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0: number = B64_CHARS.indexOf(clean.charAt(i));
    const c1: number = B64_CHARS.indexOf(clean.charAt(i + 1));
    const ch2: string = clean.charAt(i + 2);
    const ch3: string = clean.charAt(i + 3);
    const c2: number = ch2 === '=' ? 0 : B64_CHARS.indexOf(ch2);
    const c3: number = ch3 === '=' ? 0 : B64_CHARS.indexOf(ch3);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      return null;
    }
    const triplet: number = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (pos < outLen) { out[pos++] = (triplet >> 16) & 0xff; }
    if (pos < outLen) { out[pos++] = (triplet >> 8) & 0xff; }
    if (pos < outLen) { out[pos++] = triplet & 0xff; }
  }
  return out;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code: number = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function defaultNonce(): string {
  return Math.random().toString(36).slice(2, 10) || '0';
}

export function extractPollingOrigin(wsUrl: string): string {
  if (!wsUrl || wsUrl.length > 4096 || hasControlChar(wsUrl) ||
    wsUrl.indexOf('@') >= 0 || wsUrl.indexOf('#') >= 0) {
    return '';
  }
  let rest: string = '';
  if (wsUrl.startsWith('wss://')) {
    rest = wsUrl.slice(6);
  } else if (wsUrl.startsWith('https://')) {
    rest = wsUrl.slice(8);
  } else {
    return '';
  }
  const slashIdx: number = rest.indexOf('/');
  const queryIdx: number = rest.indexOf('?');
  let endIdx: number = rest.length;
  if (slashIdx >= 0 && slashIdx < endIdx) { endIdx = slashIdx; }
  if (queryIdx >= 0 && queryIdx < endIdx) { endIdx = queryIdx; }
  const hostPort: string = rest.slice(0, endIdx);
  if (!hostPort || hostPort.indexOf(' ') >= 0 || hostPort.indexOf('\\') >= 0) {
    return '';
  }
  if (!/^[a-zA-Z0-9._\-\[\]:]+$/.test(hostPort)) {
    return '';
  }
  return 'https://' + hostPort;
}

export function toPollingUrl(wsUrl: string, sid: string = '', ts: number = Date.now(), nonce: string = ''): string {
  const origin: string = extractPollingOrigin(wsUrl);
  if (!origin) {
    return '';
  }
  const safeNonce: string = nonce && /^[a-zA-Z0-9]+$/.test(nonce) ? nonce : defaultNonce();
  const safeTs: number = Number.isFinite(ts) && ts >= 0 ? Math.floor(ts) : Date.now();
  let url: string = origin + '/socket.io/?EIO=4&transport=polling&t=' + safeTs + '-' + safeNonce;
  if (sid.length > 0) {
    if (sid.length > 256 || hasControlChar(sid)) {
      return '';
    }
    url += '&sid=' + encodeURIComponent(sid);
  }
  return url;
}

export function isSharedRootOrigin(url: string): boolean {
  return /^https:\/\/nrd\.nie\.163\.com(?::[0-9]+)?\//i.test(url);
}

export function buildPollingHeaders(token: string, method: 'GET' | 'POST', url: string): Record<string, string> {
  const headers: Record<string, string> = {
    'X-NRD-AUTH': token,
    'X-NRD-CONTROLLING': SIGNAL_HEADER_CONTROLLING,
    'streamer_version': SIGNAL_HEADER_STREAMER_VERSION,
    'streamer_flag': SIGNAL_HEADER_STREAMER_FLAG,
  };
  if (method === 'POST') {
    headers['Content-Type'] = 'text/plain;charset=UTF-8';
  }
  if (isSharedRootOrigin(url)) {
    headers['Connection'] = 'close';
  }
  return headers;
}

/**
 * Encode an outbound binary frame for Engine.IO 4 polling ('b' + base64).
 * SignalCore already prepends 0x04 to control attachments; never double-prefix.
 */
export function encodePollingBinary(base64: string): string {
  const raw: Uint8Array | null = base64ToBytes(base64);
  if (raw === null) {
    return '';
  }
  if (raw.length > 0 && raw[0] === 0x04) {
    return 'b' + bytesToBase64(raw);
  }
  const prefixed: Uint8Array = new Uint8Array(raw.length + 1);
  prefixed[0] = 0x04;
  prefixed.set(raw, 1);
  return 'b' + bytesToBase64(prefixed);
}

export function encodePollingPayload(packets: string[]): string {
  const clean: string[] = [];
  for (let i = 0; i < packets.length; i++) {
    if (packets[i].length > 0) {
      clean.push(packets[i]);
    }
  }
  return clean.join(EIO_RECORD_SEPARATOR);
}

/**
 * Decode an Engine.IO 4 polling payload into text and binary packets.
 * Binary frames ('b' + base64) keep their leading byte intact so SignalCore's
 * receive_binary handles legacy 0x04 + gzip framing uniformly with WebSocket.
 */
export function decodePollingPayload(body: string): PollingPacket[] {
  if (!body) {
    return [];
  }
  const parts: string[] = body.split(EIO_RECORD_SEPARATOR);
  const packets: PollingPacket[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part: string = parts[i];
    if (part.length === 0) {
      continue;
    }
    if (part.charAt(0) === 'b') {
      packets.push({ kind: 'binary', data: part.slice(1) });
    } else {
      packets.push({ kind: 'text', data: part });
    }
  }
  return packets;
}

export class SignalPollingClient {
  private readonly transport: PollingTransport;
  private readonly callbacks: PollingCallbacks;
  private readonly autoPong: boolean;
  private readonly nonceFn: () => string;
  private readonly nowFn: () => number;

  private baseUrl: string = '';
  private token: string = '';
  private sid: string = '';
  private opened: boolean = false;
  private stopped: boolean = false;
  private getInFlight: boolean = false;
  private postInFlight: boolean = false;
  private activeGet: PollingHttpTask | undefined = undefined;
  private activePost: PollingHttpTask | undefined = undefined;
  private postQueue: string[] = [];
  private generation: number = 0;
  private closing: boolean = false;
  private finishPost: ((ok: boolean) => void) | undefined = undefined;

  constructor(transport: PollingTransport, callbacks: PollingCallbacks, options?: PollingOptions) {
    this.transport = transport;
    this.callbacks = callbacks;
    this.autoPong = options?.autoPong === true;
    this.nonceFn = options?.nonce ?? defaultNonce;
    this.nowFn = options?.now ?? ((): number => Date.now());
  }

  get isActive(): boolean {
    return !this.stopped && this.baseUrl.length > 0;
  }

  get isOpen(): boolean {
    return this.opened && !this.stopped;
  }

  start(wsUrl: string, token: string): boolean {
    this.stop();
    const origin: string = extractPollingOrigin(wsUrl);
    if (!origin || !token || token.length > 8192 || hasControlChar(token)) {
      return false;
    }
    this.generation++;
    this.stopped = false;
    this.opened = false;
    this.baseUrl = origin;
    this.token = token;
    this.sid = '';
    this.postQueue = [];
    this.pollLoop(this.generation);
    return true;
  }

  // Ignore the outstanding long poll while keeping the serial POST lane alive.
  beginClose(): void {
    this.closing = true;
  }

  sendFinalTexts(texts: string[]): Promise<boolean> {
    if (!this.closing || !this.isOpen || !this.sid || this.finishPost || texts.length === 0 ||
        texts.some((text: string) => !text || text.length > POLLING_MAX_FRAME_BYTES)) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve: (ok: boolean) => void) => {
      // One deadline includes any earlier POST ahead of the disconnect batch.
      const timer: number = setTimeout(() => this.stop(), 2000);
      this.finishPost = (ok: boolean): void => {
        clearTimeout(timer);
        this.finishPost = undefined;
        resolve(ok);
      };
      for (const text of texts) { this.postQueue.push(text); }
      this.flushPosts(this.generation);
    });
  }

  sendText(text: string): boolean {
    if (this.stopped || this.closing || !this.opened || !this.sid || text.length > POLLING_MAX_FRAME_BYTES) {
      return false;
    }
    if (text.length === 0) {
      return true;
    }
    this.postQueue.push(text);
    this.flushPosts(this.generation);
    return true;
  }

  sendBinary(base64: string): boolean {
    if (this.stopped || this.closing || !this.opened || !this.sid || base64.length > 1500000) {
      return false;
    }
    const encoded: string = encodePollingBinary(base64);
    if (!encoded) {
      return false;
    }
    this.postQueue.push(encoded);
    this.flushPosts(this.generation);
    return true;
  }

  stop(): void {
    this.stopped = true;
    this.closing = false;
    if (this.finishPost) { this.finishPost(false); }
    this.generation++;
    this.baseUrl = '';
    this.token = '';
    this.sid = '';
    this.opened = false;
    this.postQueue = [];
    this.getInFlight = false;
    this.postInFlight = false;
    const getTask: PollingHttpTask | undefined = this.activeGet;
    const postTask: PollingHttpTask | undefined = this.activePost;
    this.activeGet = undefined;
    this.activePost = undefined;
    if (getTask) {
      try { getTask.abort(); } catch (_) {}
    }
    if (postTask) {
      try { postTask.abort(); } catch (_) {}
    }
  }

  private validGen(gen: number): boolean {
    if (this.stopped || gen !== this.generation) {
      return false;
    }
    if (this.callbacks.isCurrent && !this.callbacks.isCurrent()) {
      this.stop();
      return false;
    }
    return true;
  }

  private fail(gen: number, httpStatus: number, detail: string): void {
    if (!this.validGen(gen)) {
      return;
    }
    this.stop();
    this.callbacks.onFailure(httpStatus, detail);
  }

  private close(gen: number): void {
    if (!this.validGen(gen)) {
      return;
    }
    this.stop();
    this.callbacks.onClosed();
  }

  private pollLoop(gen: number): void {
    if (this.closing || !this.validGen(gen) || this.getInFlight) {
      return;
    }
    const url: string = toPollingUrl(this.baseUrl, this.sid, this.nowFn(), this.nonceFn());
    if (!url) {
      this.fail(gen, 0, 'url');
      return;
    }
    const req: PollingHttpRequest = {
      method: 'GET',
      url: url,
      headers: buildPollingHeaders(this.token, 'GET', url),
      connectTimeout: POLLING_CONNECT_TIMEOUT_MS,
      readTimeout: POLLING_READ_TIMEOUT_MS,
    };
    this.getInFlight = true;
    let task: PollingHttpTask;
    try {
      task = this.transport.request(req);
    } catch (_) {
      this.getInFlight = false;
      this.fail(gen, 0, 'io');
      return;
    }
    this.activeGet = task;
    task.promise.then((res: PollingHttpResponse): void => {
      if (this.activeGet !== task || this.closing) { return; }
      this.activeGet = undefined;
      this.getInFlight = false;
      if (!this.validGen(gen)) {
        return;
      }
      if (res.status < 200 || res.status >= 300 || typeof res.body !== 'string') {
        this.fail(gen, res.status, 'http');
        return;
      }
      const packets: PollingPacket[] = decodePollingPayload(res.body);
      for (let i = 0; i < packets.length; i++) {
        if (this.closing || !this.validGen(gen)) {
          return;
        }
        const packet: PollingPacket = packets[i];
        if (packet.kind === 'binary') {
          this.callbacks.onBinary(packet.data);
          continue;
        }
        const text: string = packet.data;
        if (text === '1') {
          this.close(gen);
          return;
        }
        if (!this.opened && text.charAt(0) === '0') {
          let parsed: EngineOpenPayload;
          try {
            parsed = JSON.parse(text.slice(1)) as EngineOpenPayload;
          } catch (_) {
            this.fail(gen, 0, 'protocol');
            return;
          }
          if (!parsed || typeof parsed.sid !== 'string' || parsed.sid.length === 0 || parsed.sid.length > 256) {
            this.fail(gen, 0, 'protocol');
            return;
          }
          const pingInterval: number = typeof parsed.pingInterval === 'number' && parsed.pingInterval > 0 ? parsed.pingInterval : 25000;
          const pingTimeout: number = typeof parsed.pingTimeout === 'number' && parsed.pingTimeout > 0 ? parsed.pingTimeout : 20000;
          this.sid = parsed.sid;
          this.opened = true;
          this.callbacks.onOpen(pingInterval, pingTimeout);
          if (!this.validGen(gen)) {
            return;
          }
          this.callbacks.onText(text);
          continue;
        }
        if (this.autoPong && text.charAt(0) === '2') {
          this.sendText('3' + text.slice(1));
        }
        this.callbacks.onText(text);
      }
      if (this.validGen(gen) && this.opened) {
        this.pollLoop(gen);
      }
    }).catch((): void => {
      if (this.activeGet !== task || this.closing) { return; }
      this.activeGet = undefined;
      this.getInFlight = false;
      this.fail(gen, 0, 'io');
    });
  }

  private flushPosts(gen: number): void {
    if (!this.validGen(gen) || this.postInFlight || this.postQueue.length === 0 || !this.sid) {
      return;
    }
    const batch: string[] = this.postQueue.splice(0, this.postQueue.length);
    const body: string = encodePollingPayload(batch);
    if (body.length === 0) {
      return;
    }
    const url: string = toPollingUrl(this.baseUrl, this.sid, this.nowFn(), this.nonceFn());
    if (!url) {
      this.fail(gen, 0, 'url');
      return;
    }
    const req: PollingHttpRequest = {
      method: 'POST',
      url: url,
      headers: buildPollingHeaders(this.token, 'POST', url),
      body: body,
      connectTimeout: POLLING_CONNECT_TIMEOUT_MS,
      readTimeout: POLLING_READ_TIMEOUT_MS,
    };
    this.postInFlight = true;
    let task: PollingHttpTask;
    try {
      task = this.transport.request(req);
    } catch (_) {
      this.postInFlight = false;
      this.fail(gen, 0, 'io');
      return;
    }
    this.activePost = task;
    task.promise.then((res: PollingHttpResponse): void => {
      if (this.activePost !== task) { return; }
      this.activePost = undefined;
      this.postInFlight = false;
      if (!this.validGen(gen)) {
        return;
      }
      if (res.status < 200 || res.status >= 300) {
        this.fail(gen, res.status, 'http');
        return;
      }
      if (this.postQueue.length > 0) {
        this.flushPosts(gen);
      } else if (this.finishPost) {
        this.finishPost(true);
      }
    }).catch((): void => {
      if (this.activePost !== task) { return; }
      this.activePost = undefined;
      this.postInFlight = false;
      this.fail(gen, 0, 'io');
    });
  }
}
