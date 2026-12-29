export interface AssistDevice {
  deviceId: string;
  remark: string;
  starred: boolean;
  // Zero keeps a favorite out of recent connections after history is cleared.
  lastUsedAt: number;
}

export function assistScope(slot: number, owner: string): string {
  return Number.isSafeInteger(slot) && slot >= 0 && /^[a-f0-9]{64}$/.test(owner) ? slot + '.' + owner : '';
}

export function assistDeviceId(value: string): string {
  const id = value.replace(/ /g, '');
  return /^\d{9}$/.test(id) ? id : '';
}

export function cleanAssistRemark(value: string): string {
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return Array.from(text).slice(0, 32).join('').trim();
}

// Project every row onto the storage schema, including when reading older data.
function cleanRows(rows: AssistDevice[]): AssistDevice[] {
  const result: AssistDevice[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row.deviceId !== 'string') { continue; }
    const id = assistDeviceId(row.deviceId);
    const time = Number.isSafeInteger(row.lastUsedAt) && row.lastUsedAt > 0 ? row.lastUsedAt : 0;
    if (!id || seen.has(id) || (!time && row.starred !== true)) { continue; }
    seen.add(id);
    result.push({ deviceId: id, remark: typeof row.remark === 'string' ? cleanAssistRemark(row.remark) : '',
      starred: row.starred === true, lastUsedAt: time });
  }
  return result.sort((a: AssistDevice, b: AssistDevice) => b.lastUsedAt - a.lastUsedAt);
}

export function readAssistDevices(raw: string): AssistDevice[] {
  try {
    const rows = JSON.parse(raw) as AssistDevice[];
    return Array.isArray(rows) ? cleanRows(rows) : [];
  } catch (_) { return []; }
}

export function encodeAssistDevices(rows: AssistDevice[]): string {
  return JSON.stringify(cleanRows(rows));
}

export function recordAssist(rows: AssistDevice[], input: string, now: number): AssistDevice[] {
  const id = assistDeviceId(input);
  if (!id || !Number.isSafeInteger(now) || now <= 0) { return rows; }
  const current = rows.find((row: AssistDevice) => row.deviceId === id);
  const updated: AssistDevice = { deviceId: id, remark: current?.remark || '', starred: current?.starred === true, lastUsedAt: now };
  return cleanRows([updated, ...rows]);
}

export type AssistEdit = 'star' | 'remark' | 'forget' | 'remove';

export function editAssist(rows: AssistDevice[], id: string, action: AssistEdit, remark: string = ''): AssistDevice[] {
  const result: AssistDevice[] = [];
  for (const row of rows) {
    if (row.deviceId !== id) { result.push(row); continue; }
    if (action === 'remove') { continue; }
    result.push({ deviceId: id, remark: action === 'remark' ? cleanAssistRemark(remark) : row.remark,
      starred: action === 'star' ? !row.starred : row.starred, lastUsedAt: action === 'forget' ? 0 : row.lastUsedAt });
  }
  return cleanRows(result);
}

export function clearAssistHistory(rows: AssistDevice[]): AssistDevice[] {
  return rows.filter((row: AssistDevice) => row.starred).map((row: AssistDevice): AssistDevice =>
    ({ deviceId: row.deviceId, remark: row.remark, starred: true, lastUsedAt: 0 }));
}
