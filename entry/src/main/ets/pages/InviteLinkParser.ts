// Only the two explicit fields can be passed to assist_join. The path token
// is opaque and is never a device ID, verification code or URL to follow.
export interface AssistanceInvite {
  deviceId: string;
  verifyCode: string;
  inviteCode: string;
}

const MAX_INVITE_LENGTH = 2048;

function digits(text: string): string {
  return text.replace(/[０-９]/g, (digit: string): string => String.fromCharCode(digit.charCodeAt(0) - 0xFEE0));
}

function credentials(id: string, code: string, token: string): AssistanceInvite | undefined {
  const deviceId = digits(id).replace(/[ \u3000]/g, '');
  const verifyCode = digits(code).replace(/[ \u3000]/g, '');
  if (!/^[0-9]{9}$/.test(deviceId) || !/^[a-zA-Z0-9]{4,16}$/.test(verifyCode)) { return undefined; }
  return { deviceId: deviceId, verifyCode: verifyCode, inviteCode: token };
}

// Match the entire authority and path before decoding any query values.
// In particular, never extract a trusted-looking URL from an untrusted URI.
export function parseInviteUri(uri: string): AssistanceInvite | undefined {
  if (uri.length > MAX_INVITE_LENGTH || /[\s\u0000-\u001f\u007f]/.test(uri)) { return undefined; }
  const match = /^https:\/\/uuyc\.163\.com\/invite(?:\/([a-z0-9_-]{1,128}))?\/?(?:\?([^#]+))?$/i.exec(uri);
  if (!match) { return undefined; }
  const token = match[1] || '';
  let id = '';
  let code = '';
  if (match[2]) {
    for (const pair of match[2].split('&')) {
      const field = /^([a-zA-Z_]+)=([^=]+)$/.exec(pair);
      if (!field) { return undefined; }
      let value: string;
      try { value = decodeURIComponent(field[2].replace(/\+/g, ' ')); } catch (_) { return undefined; }
      const key = field[1].toLowerCase();
      if (key === 'deviceid' || key === 'device_id' || key === 'id') {
        if (id) { return undefined; }
        id = value;
      } else if (key === 'verifycode' || key === 'pin' || key === 'code') {
        if (code) { return undefined; }
        code = value;
      } else {
        return undefined;
      }
    }
  }
  if (id || code) { return credentials(id, code, token); }
  if (!token) { return undefined; }
  return { deviceId: '', verifyCode: '', inviteCode: token };
}

export function parseInviteLink(input: string): AssistanceInvite | undefined {
  if (input.length > MAX_INVITE_LENGTH || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(input)) {
    return undefined;
  }
  const text = input.trim();
  if (/http:/i.test(text)) { return undefined; }
  if (/^https:/i.test(text)) { return parseInviteUri(text); }

  // Both UU share templates, plus the two labelled lines copied on their own.
  // Anchor the whole text so malformed links, duplicate fields and command
  // suffixes cannot be silently discarded while extracting credentials.
  const start = text.search(/https:/i);
  const url = start >= 0 ? text.slice(start).replace(/。$/, '') : '';
  // The Mac share ends with a download URL. It is never a standalone invitation.
  const download = /^https:\/\/uuyc\.163\.com\/?$/i.test(url);
  const link = download ? undefined : parseInviteUri(url);
  if (start >= 0 && !download && !link) { return undefined; }
  let fields = (start >= 0 ? text.slice(0, start) : text).replace(/[ \t\r\n\u3000\u00a0]+/g, ' ').trim();
  fields = fields.replace(/^【网易 *UU *远程】 *(?:邀请您进行远程协助|完整复制本消息[，,] *打开 *UU *远程「开始协助」即可对我发起远程协助)?[。.]? */i, '')
    .replace(/^使用 *网易 *UU *远程 *即可对我发起远程协助[。.]? */i, '');
  if (download) {
    fields = fields.replace(/网易 *UU *远程 *下载地址 *[：:]? *$/i, '').trim();
  }
  if (link) {
    fields = fields.replace(/(?:(?:您也可以)?直接点击链接加入协助|点击链接可直接发起远程协助) *[：:]? *$/, '').trim();
  }
  const match = /^设备 *ID *[：:] *([0-9０-９][0-9０-９ ]{8,16}) *[,，。;；.]? *(?:设备 *)?(?:验证码|协助码) *[：:] *([a-zA-Z0-9０-９][a-zA-Z0-9０-９ ]{3,30})[。.,，;；]?$/i.exec(fields);
  if (!match) { return undefined; }
  const result = credentials(match[1], match[2], link?.inviteCode || '');
  if (!result || (link?.deviceId && (link.deviceId !== result.deviceId || link.verifyCode !== result.verifyCode))) {
    return undefined;
  }
  return result;
}
