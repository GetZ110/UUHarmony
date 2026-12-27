// Pure presentation logic over the real native projection, shared by ArkUI and offline checks.
export interface DeviceRow {
  key: string;
  current: boolean;
  participants?: string[] | null;
  participantToken?: string | null;
  wallpaperRevision?: string;
  wallpaperState?: string;
  fields: Record<string, string | number | boolean>;
}
export type DeviceControlState = 'active' | 'idle' | 'locally-ended' | 'stale' | 'unknown';
export interface DeviceCard {
  key: string;
  name: string;
  recordLabel: string;
  wallpaperRevision: string;
  wallpaperState: string;
  presence: string;
  statusLabel: string;
  controlState: DeviceControlState;
  controlLabel: string;
  controllerNames: string;
  participantToken: string;
  platformLabel: string;
  windowsProtocol: boolean;
  macProtocol: boolean;
  macTools?: boolean;
  category: string;
  tablet: boolean;
  current: boolean;
  connectable: boolean;
  actionLabel: string;
  rank: number;
}
export interface TakeoverBinding {
  account: string;
  key: string;
  name: string;
  platform: string;
  participant: string;
}
export function takeoverPlatform(card: DeviceCard): string {
  return card.macProtocol ? 'mac' : card.windowsProtocol ? (card.platformLabel === 'HarmonyOS' ? 'harmony' : 'windows') : 'unknown';
}
export function createTakeoverBinding(account: string, card: DeviceCard): TakeoverBinding {
  return { account: account, key: card.key, name: card.name, platform: takeoverPlatform(card), participant: card.participantToken };
}
export function takeoverBindingMatches(expected: TakeoverBinding | undefined, account: string, card: DeviceCard): boolean {
  return !!expected && !!account && !!expected.participant && expected.platform !== 'unknown' && expected.account === account && expected.key === card.key && expected.name === card.name &&
    expected.platform === takeoverPlatform(card) && expected.participant === card.participantToken && card.controlState === 'active';
}
export const DEVICE_FRESH_MS: number = 60000;
export function listIsStale(updatedAt: number, failed: boolean, now: number): boolean {
  return failed || !(updatedAt > 0) || now < updatedAt || now - updatedAt >= DEVICE_FRESH_MS;
}
export function deviceName(row: DeviceRow): string {
  for (const field of ['alias', 'name', 'device_name']) {
    const value = row.fields[field];
    if (typeof value === 'string' && value.trim().length > 0) { return value.trim(); }
  }
  return '未命名设备';
}
export function devicePresence(row: DeviceRow): string {
  // Only these values have a pinned upstream meaning. Other values remain unknown.
  if (row.fields['status'] === 'CONNECTED') { return 'online'; }
  if (row.fields['status'] === 'DISCONNECTED') { return 'offline'; }
  return 'unknown';
}
function harmonySystem(value: string | number | boolean): boolean {
  return typeof value === 'string' && /^(harmonyos|openharmony|ohos)(?:$|[\s-])/i.test(value.trim());
}
// Mirrors devices::mac_desktop. Never override a reported non-Mac platform.
function macDesktop(row: DeviceRow): boolean {
  const platform = row.fields['platform'];
  if ((platform !== undefined && platform !== 4) || row.fields['localMobile'] === true || row.fields['previousMobile'] === true) { return false; }
  for (const field of ['device_type', 'type', 'localDeviceType', 'model', 'device_model']) {
    const kind = row.fields[field];
    if (kind === undefined) { continue; }
    if (typeof kind !== 'string') { if (platform === undefined) { return false; } continue; }
    if (/(^|[^a-z0-9])(phone|tablet|mobile|iphone|ipad|ipod|android|ios|harmony|openharmony|ohos|windows|linux)/i.test(kind)) { return false; }
    if (platform === undefined && kind.trim() && !/^(pc$|desktop$|computer$|laptop$|mac$|macos$|mac[0-9]+,[0-9]+$|macbook|imac|macmini|macpro|macstudio)/i.test(kind.trim())) { return false; }
  }
  const os = row.fields['os'];
  const words = typeof os === 'string' ? os.toLowerCase().split(/[^a-z0-9]+/).join(' ') : '';
  if (/(^| )(windows|harmonyos|openharmony|ohos|android|ios|ipados|iphone|ipad|ipod|mobile|phone|tablet|harmony|linux)/.test(words)) { return false; }
  return platform === 4 || /(^| )(macos|darwin|os x)( |$)/.test(words);
}
function platformLabel(row: DeviceRow, harmony: boolean, mac: boolean): string {
  const platform = row.fields['platform'];
  if (row.fields['previousMobile'] === true) { return '历史本机手机或平板'; }
  if (harmony) { return 'HarmonyOS'; }
  if (platform === 1) { return 'Windows'; }
  if (mac) { return 'Mac 电脑'; }
  if (platform === 2) { return '安卓手机或平板'; }
  if (platform === 3) { return 'iPhone 或 iPad'; }
  if (platform === 5) { return '电视'; }
  return '设备类型未知';
}
function recordLabel(row: DeviceRow, rows: DeviceRow[]): string {
  if (!rows.some((other: DeviceRow) => other.key !== row.key && deviceName(other) === deviceName(row))) { return ''; }
  let length: number = 8;
  while (length < 64 && rows.some((other: DeviceRow) => other.key !== row.key && other.key.slice(0, length) === row.key.slice(0, length))) { length += 4; }
  return '同名设备 ' + row.key.slice(0, length).toUpperCase() + '，建议改名';
}
export function deviceCards(rows: DeviceRow[], stale: boolean, checkingEndedDevice:string=''): DeviceCard[] {
  const cards: DeviceCard[] = [];
  for (const row of rows) {
    if (!/^[a-f0-9]{64}$/.test(row.key) || cards.some((card: DeviceCard) => card.key === row.key)) { continue; }
    const presence: string = devicePresence(row);
    // Rust marks this UUHarmony installation by device_id. Names and models are not OS evidence.
    // controller_platform in the connection header is separate from the device list's platform.
    const platform = row.fields['platform'];
    const harmony = row.current || harmonySystem(row.fields['os']) || harmonySystem(platform);
    const kind = row.fields['localDeviceType'] || row.fields['device_type'];
    const localMobile = row.fields['localMobile'] === true;
    // HarmonyOS mobile registration can return a non-desktop platform without a device_type
    // (rust/src/local_device.rs). Require OS evidence for remote rows, never a platform ID alone.
    const harmonyMobile = !kind && harmonySystem(row.fields['os']) && typeof platform === 'number' &&
      Number.isInteger(platform) && platform > 0 && platform !== 1 && platform !== 4;
    const mobile = platform === 2 || platform === 3 || harmonyMobile || (harmony && (kind === 'phone' || kind === 'tablet'));
    const macProtocol = !harmony && macDesktop(row);
    const category = localMobile ? 'mobile' : platform === 1 || macProtocol ? 'computer' : mobile ? 'mobile' : 'unknown';
    // Keep the existing Windows-compatible desktop controls independent of the displayed OS.
    const windows = platform === 1;
    const windowsProtocol = windows && !localMobile && row.fields['previousMobile'] !== true;
    const desktop = windowsProtocol || macProtocol;
    const connectable: boolean = !row.current && desktop && presence === 'online';
    let statusLabel: string = presence === 'online' ? '在线' : presence === 'offline' ? '离线' : '状态未知';
    const participants = row.participants;
    const locallyEnded = row.key === checkingEndedDevice && Array.isArray(participants) &&
      participants.length === 1 && row.fields['localControllerOnly'] === true;
    const controllerNames = !stale && !locallyEnded && Array.isArray(participants)
      ? participants.map((name: string) => name.trim() || '名称未知').join('、') : '';
    const control: { state: DeviceControlState; label: string } =
      locallyEnded ? { state: 'locally-ended', label: '本机已断开，等待服务端确认' } :
      stale ? { state: 'stale', label: '被控状态已过期' } :
      !Array.isArray(participants) ? { state: 'unknown', label: '被控状态未知' } :
      participants.length === 0 ? { state: 'idle', label: '未被控制' } :
      { state: 'active', label: '被控中 控制端 ' + controllerNames };
    const participantToken = control.state === 'active' && typeof row.participantToken === 'string' ? row.participantToken : '';
    cards.push({ key: row.key, controlState: control.state, controlLabel: control.label, controllerNames: controllerNames,
      participantToken: participantToken, name: deviceName(row), recordLabel: recordLabel(row, rows), wallpaperRevision: typeof row.wallpaperRevision === 'string' && /^[a-f0-9]{64}$/.test(row.wallpaperRevision) ? row.wallpaperRevision : '', wallpaperState: typeof row.wallpaperState==='string'?row.wallpaperState:'none', presence: presence,
      statusLabel: statusLabel, platformLabel: platformLabel(row, harmony, macProtocol), windowsProtocol: windowsProtocol, macProtocol: macProtocol, macTools: macProtocol && platform===4, category:category, tablet:kind==='tablet', current: row.current,
      connectable: connectable, actionLabel: row.current ? '本机身份，无需连接' : !desktop ? '暂不支持此设备' : presence === 'offline' ? '设备离线' : presence === 'unknown' ? '等待状态确认' : '进入远程桌面',
      rank: row.current ? 4 : presence === 'online' ? (desktop ? 0 : 1) : presence === 'unknown' ? 2 : 3 });
  }
  return cards.sort((a: DeviceCard, b: DeviceCard) => a.rank - b.rank || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
}
export function visibleDeviceCards(cards:DeviceCard[],allDevices:boolean):DeviceCard[]{return allDevices?cards:cards.filter((card:DeviceCard)=>card.category==='computer'&&!card.current);}
export function ownedMacToolAllowed(card:DeviceCard,tool:string):boolean {
  return card.macProtocol&&card.macTools===true&&card.connectable&&!card.current&&(tool==='terminal'||tool==='port_mapping'||tool==='files'||tool==='catalog');
}
export function selectionMatches(cards: DeviceCard[], key: string, name: string): boolean {
  return cards.some((card: DeviceCard) => card.key === key && card.name === name && card.connectable);
}
function two(value: number): string { return value.toString().padStart(2, '0'); }
export function refreshTimeLabel(updatedAt: number, now: number): string {
  if (!(updatedAt > 0)) { return '尚未成功更新'; }
  const date: Date = new Date(updatedAt);
  const current: Date = new Date(now);
  const prefix: string = date.getFullYear() === current.getFullYear() && date.getMonth() === current.getMonth() && date.getDate() === current.getDate()
    ? '' : (date.getMonth() + 1).toString() + '月' + date.getDate().toString() + '日 ';
  return '上次更新 ' + prefix + two(date.getHours()) + ':' + two(date.getMinutes()) + ':' + two(date.getSeconds());
}
