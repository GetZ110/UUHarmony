// SPDX-License-Identifier: GPL-3.0-only
export interface PortMappingOptions { ruleId:number; localPort:number; remoteHost:string; remotePort:number; }

export function mappingRule(id:number, local:string, address:string, remote:string):PortMappingOptions|undefined {
  let host=address.trim();
  if(host.startsWith('[')&&host.endsWith(']')){host=host.slice(1,-1);}
  if(!Number.isInteger(id)||id<1||id>0xffffffff||!host||host.length>255||/[\s\u0000-\u001f\u007f]/.test(host)){return undefined;}
  if(!/^\d{1,5}$/.test(local)||!/^\d{1,5}$/.test(remote)){return undefined;}
  const l=Number(local),r=Number(remote);
  if(l<1||l>65535||r<1||r>65535){return undefined;}
  return {ruleId:id,localPort:l,remoteHost:host,remotePort:r};
}

export function readMappingRule(key:string, prefix:string, raw:string):PortMappingOptions|undefined {
  if(!key.startsWith(prefix)){return undefined;}
  try {
    const v=JSON.parse(raw) as PortMappingOptions;
    if(!v||typeof v.remoteHost!=='string'||typeof v.localPort!=='number'||typeof v.remotePort!=='number'||key!==prefix+v.ruleId){return undefined;}
    return mappingRule(v.ruleId,String(v.localPort),v.remoteHost,String(v.remotePort));
  }catch(_){return undefined;}
}

export function mappingEndpoint(rule:PortMappingOptions):string {
  const host=rule.remoteHost.includes(':')?'['+rule.remoteHost+']':rule.remoteHost;
  return '127.0.0.1:'+rule.localPort+' → '+host+':'+rule.remotePort;
}
export function portMappingErrorText(error:string):string {
  const code=error.trim();
  if(!code){return '';}
  if(code==='mac_desktop_only'||code==='port_mapping_desktop_required'||code==='port_mapping_requires_pc_and_windows'){
    return '目标电脑拒绝或暂不可用端口映射；本地监听已清理，桌面控制不受影响。';
  }
  if(code==='port_mapping_desktop_not_ready'){return '等待电脑确认控制与文件通道后再试。';}
  if(code==='port_mapping_device_mismatch'||code==='port_mapping_listener_required'){return '未能确认目标电脑或映射监听，请刷新设备列表后重试。';}
  if(code==='port_mapping_rule_active'){return '该映射规则已在运行，请先停止后再重试。';}
  if(code==='port_mapping_stop_failed'||code==='port_mapping_start_failed'){return '端口映射操作未完成，请检查会话状态后重试。';}
  if(/SYN_ACK timed out|stream closed before SYN_ACK/i.test(code)){return '被控端未响应端口映射请求（可能锁屏、拒绝或不支持）；已停止该映射。';}
  if(/connect failed|connect timeout|refused|rejected/i.test(code)){return '被控端拒绝连接到目标端口；已停止该映射。';}
  if(/disabled|unsupported|not supported/i.test(code)){return '被控端未开启或不支持端口映射；本地监听已清理。';}
  if(/^Mac mapping handshake:/.test(code)){return 'Mac 未确认端口映射握手，已停止该映射。';}
  if(/Port mapping/i.test(code)){return '端口映射通道中断，已停止该映射；请重新启动。';}
  return code;
}
