// Pure remote-path and error text helpers shared by file-transfer UI and Node tests.

// Mac remote roots are POSIX only. Normalizes '~/', home-relative or '/' into a
// safe directory string; returns '' for traversal, backslashes, drive letters or
// embedded null/control characters.
export function normalizeMacRemotePath(path:string):string {
  const raw=path;
  if(!raw){return '~/';}
  if(raw.length>4096||raw.includes('\\')||raw.includes('//')||/[\x00-\x1f\x7f-\x9f:*?"<>|]/.test(raw)){return '';}
  if(raw!=='~'&&!raw.startsWith('~/')&&!raw.startsWith('/')){return '';}
  for(const part of raw.split('/')){
    if(part==='.'||part==='..'){return '';}
  }
  const trimmed=raw.replace(/\/+$/,'');
  return trimmed.length>=4096?'':trimmed.length>0?trimmed+'/':'/';
}

export function macParentDirectory(path:string):string {
  const norm=normalizeMacRemotePath(path);
  if(!norm||norm==='/'||norm==='~/'){return norm||'~/';}
  const trimmed=norm.replace(/\/+$/,'');
  const index=trimmed.lastIndexOf('/');
  if(index<=0){return '/';}
  return trimmed.slice(0,index+1);
}

// Returns a non-empty Chinese message for remote path/file errors that the
// caller should surface directly; returns '' to use generic failure text.
export function remoteFileErrorText(reason:string):string {
  if(reason==='remote_file_error_4'||reason==='mac_remote_permission'){
    return 'Mac 拒绝访问该目录或文件，可能受系统隐私权限（TCC，例如桌面、文稿、下载或完全磁盘访问权限）保护。请在 Mac 的系统设置中授权，或更换其他目录；连接不会中断。';
  }
  if(reason==='remote_file_error_9'){return '远端文件或目录不存在，可能已被移动或删除，请刷新后重试。';}
  if(reason==='remote_file_error_5'){return '远端磁盘空间不足，无法完成写入，请清理空间或更换目录。';}
  if(reason==='mac_absolute_path_required'||reason==='unsafe_remote_path'||reason==='remote_traversal_rejected'||reason==='unsafe_remote_name'||reason==='drive_relative_rejected'||reason==='remote_ads_rejected'){
    return '远端路径无效：仅支持以 / 或 ~/ 开头的安全路径，不能包含 .. 或盘符。';
  }
  return '';
}
