// Dedicated protocol operations only. No executable, command line or credential fields.
export type RemoteSystemAction='lock_now'|'reboot'|'shutdown';
export function systemActionLabel(kind:RemoteSystemAction):string{return kind==='lock_now'?'立即锁屏':kind==='reboot'?'重新启动':'关机';}
export function systemActionResult(raw:string):string {
  try{const reply=JSON.parse(raw) as {sent?:boolean;sentMessages?:number;totalMessages?:number;error?:string};
    if(reply.sent===true&&reply.sentMessages===1&&reply.totalMessages===1){return '指令已发送；协议没有执行确认，请观察电脑状态。';}
    if(reply.error==='mac_power_unsupported'){return 'Mac 被控端暂不支持重新启动或关机。';}
    if(reply.error==='mac_desktop_only'){return '该功能暂未对 Mac 被控端开放。';}
    if(reply.error==='control_echo_required'){return '等待电脑确认控制通道后再试。';}
    if(reply.error==='active_foreground_session_required'){return '请保持远控窗口在前台后再操作。';}
    if(reply.error==='control_not_open'){return '控制通道尚未就绪，请稍后重试。';}
    if(reply.error==='explicit_remote_state_confirmation_required'){return '需要明确确认后才能发送此操作。';}
    return '指令未完成发送，请检查连接后手动重试。';
  }catch(_){return '无法读取发送结果；未确认电脑状态，请勿连续重复操作。';}
}
