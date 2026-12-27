export interface TerminalItem {createdAt?:number;session:number;sessionToken:number;listed:boolean;name:string;phase:string;attached:boolean;killPending:boolean;killUncertain:boolean;}
export function terminalCanEnter(item:TerminalItem):boolean {
  return item.phase!=='exited'&&item.phase!=='failed'&&!item.killPending&&!item.killUncertain&&(item.attached||item.listed);
}
export function terminalCanKill(item:TerminalItem):boolean {
  return item.phase!=='exited'&&item.phase!=='failed'&&!item.killPending&&!item.killUncertain&&(item.attached||item.listed);
}
export function terminalCommandErrorText(error:string,mac:boolean):string {
  if(error==='mac_terminal_unavailable'){return 'Mac 终端不可用（可能处于锁屏、未授权或拒绝终端请求）；桌面控制不受影响。';}
  if(mac&&error==='terminal_channel_not_ready'){return '正在等待 Mac 终端通道就绪…';}
  if(error==='terminal_watch_mode'){return '观看模式下不开放终端。';}
  if(error==='terminal_reconnect_required'){return '本会话已打开过终端；请重新连接电脑后再打开，避免旧响应与新请求混淆。';}
  return '终端操作未完成，请检查会话状态。';
}
export function terminalFailureText(errorDetail:string,mac:boolean):string {
  if(mac){
    if(errorDetail==='open_rejected'){return 'Mac 拒绝了终端请求（可能处于锁屏、未授权终端或已禁用）；桌面控制不受影响。';}
    if(errorDetail==='open_timeout_unknown'||errorDetail==='open_error_unknown'||errorDetail==='open_send_uncertain'||
      errorDetail==='open_cancelled_unknown'||errorDetail==='invalid_open_response'||errorDetail==='invalid_open_id'||
      errorDetail==='ambiguous_open_id'||errorDetail==='invalid_frame'){
      return 'Mac 终端打开未确认（可能锁屏、拒绝或不支持）；请返回后重新连接，桌面控制不受影响。';
    }
  }
  return '终端请求未完成';
}

export class TerminalNames {
  private names:Map<number,string>=new Map<number,string>();
  private next:number=1;
  name(token:number):string {
    let value=this.names.get(token);
    if(!value){value='session'+this.next;this.next++;this.names.set(token,value);}
    return value;
  }
}
