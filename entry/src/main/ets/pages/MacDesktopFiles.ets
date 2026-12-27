import { deviceInfo, pasteboard } from '@kit.BasicServicesKit';
import { common } from '@kit.AbilityKit';
import { unifiedDataChannel, uniformDataStruct } from '@kit.ArkData';
import { fileUri } from '@kit.CoreFileKit';
import { FilesCommand, FilesEvent, FilesStatus, FileEntry, RemoteFiles, failureText } from './RemoteFiles';
import { normalizeMacRemotePath } from './RemoteFilesModel';

export const MAC_FILE_COUNT:number=8;
const MAX_BYTES:number=128*1024*1024;
const INBOX:string='~/Downloads/';
export type MacFileSource='paste'|'copy'|'drop';
export interface MacFileBatch { source:MacFileSource; items:string[]; version?:number; }
export interface MacFileResult { ok:boolean; message:string; }

function checkCount(count:number):void {
  if(!Number.isInteger(count)||count<1||count>MAC_FILE_COUNT){throw Error('mac_file_count_limit');}
}

// System picker/provider grants only. Never open raw local paths, app sandbox
// URLs, remote file:// URLs, or equivalent text supplied by a drag source.
function localName(uri:string):string {
  if(typeof uri!=='string'||uri.length>4096||!/^file:\/\/(docs|media)\/[^/?#]/.test(uri)||
     /[?#\\]|%(2f|5c|25)/i.test(uri)){throw Error('mac_file_uri');}
  let path='';
  try{path=decodeURIComponent(uri.slice(uri.indexOf('/',7)));}catch(_){throw Error('mac_file_uri');}
  if(!normalizeMacRemotePath(path)||path.endsWith('/')||/[\u202a-\u202e\u2066-\u2069]/.test(path)){throw Error('mac_file_uri');}
  const name=path.slice(path.lastIndexOf('/')+1);
  const leaf=new fileUri.FileUri(uri).name;
  if(!name||name.length>255||name.endsWith('.')||name.endsWith(' ')||name.startsWith('.uu-partial-')||
     (leaf!==name&&leaf!==uri.slice(uri.lastIndexOf('/')+1))){throw Error('mac_file_uri');}
  return name;
}

export function batchNames(batch:MacFileBatch):string[] {
  checkCount(batch.items.length);
  const names:string[]=[];
  for(const item of batch.items){
    let name='';
    if(batch.source==='copy'){
      if(!Number.isSafeInteger(batch.version)||!batch.version||batch.version<0||!normalizeMacRemotePath(item)||
         !/^\/Users\/[^/]+\/.+/.test(item)||item.endsWith('/')||/[%\u202a-\u202e\u2066-\u2069]/.test(item)){
        throw Error('mac_file_home_unverified');
      }
      name=item.slice(item.lastIndexOf('/')+1);
    }else{name=localName(item);}
    if(names.includes(name)){throw Error('remote_name_exists_no_overwrite');}
    names.push(name);
  }
  return names;
}

export function pastedFiles(data:pasteboard.PasteData):MacFileBatch {
  const count=data.getRecordCount();
  checkCount(count);
  const items:string[]=[];
  for(let i=0;i<count;i++){
    try{
      const record=data.getRecord(i);
      if(record.mimeType!==pasteboard.MIMETYPE_TEXT_URI){throw Error('mac_file_uri');}
      items.push(record.uri);
    }catch(_){throw Error('mac_file_uri');}
  }
  const batch:MacFileBatch={source:'paste',items:items};
  batchNames(batch);
  return batch;
}

export function droppedFiles(records:unifiedDataChannel.UnifiedRecord[]):MacFileBatch {
  checkCount(records.length);
  const items:string[]=[];
  for(const record of records){
    if(record.getType()==='general.file-uri'){
      if(deviceInfo.sdkApiVersion>=15){
        const entry=record.getValue() as uniformDataStruct.FileUri;
        if(!entry||entry.uniformDataType!=='general.file-uri'){throw Error('mac_file_uri');}
        items.push(entry.oriUri);
      }else{throw Error('mac_file_uri');}
    }else if(['general.file','general.image','general.video','general.audio'].includes(record.getType())){
      items.push((record as unifiedDataChannel.File).uri);
    }else{throw Error('mac_file_uri');}
  }
  const batch:MacFileBatch={source:'drop',items:items};
  batchNames(batch);
  return batch;
}

export function macFileMessage(reason:string):string {
  switch(reason){
    case 'mac_file_count_limit':return '每次请选择 1 至 8 个文件。';
    case 'mac_file_size_limit':return '所选文件合计不能超过 128 MiB。';
    case 'mac_file_home_unverified':return '无法核实 Mac 个人目录或剪贴板已变更，请重新复制。';
    case 'file_operation_busy':return '文件通道正忙，请等待当前传输结束。';
    case 'mac_file_uri':case 'upload_regular_safe_size_required':return '仅支持系统授权的普通文件，请从文件管理器重新选择。';
    case 'mac_desktop_only':case 'session_changed':case 'stale_clipboard_command':case 'file_ui_generation_changed':
      return '会话或授权已变化，文件传输已停止。';
    case 'mac_file_cancel':return '已取消文件传输。';
    case 'mac_file_publish':return '文件已保存到应用内接收文件，未能写入系统剪贴板。';
    default:return failureText(reason,true);
  }
}

// Each invocation has its own local descriptors. The existing peer_files_*
// state machine remains the sole network queue, including preflight and ACKs.
export class MacDesktopTransfer {
  private stopped:boolean=false;
  private generation:number=0;
  private cancelGeneration:number=0;
  private pendingCancel:Promise<string>=Promise.resolve('');
  private remaining:number=MAX_BYTES;
  private files:RemoteFiles;
  private batch:MacFileBatch;
  private revision:number;
  private valid:()=>boolean;
  private send:(command:FilesCommand,stillValid?:()=>boolean)=>Promise<string>;
  private progress:(message:string)=>void;
  constructor(batch:MacFileBatch,revision:number,context:common.UIAbilityContext,valid:()=>boolean,
    send:(command:FilesCommand,stillValid?:()=>boolean)=>Promise<string>,progress:(message:string)=>void){
    this.batch=batch;this.revision=revision;this.valid=valid;this.send=send;this.progress=progress;
    this.files=new RemoteFiles((command:FilesCommand)=>this.scoped(command),()=>true,()=>!this.stopped&&valid());
    this.files.setContext(context);this.files.enableHistory();this.files.setForeground(true);
  }
  cancel():void{this.stopped=true;this.cancelCurrent();}
  private cancelCurrent():Promise<string>{
    // Do not wait for a slow local read or fsync. A prepare already in
    // flight may return a newer generation, which needs its own cleanup.
    if(this.generation&&this.cancelGeneration!==this.generation){
      this.cancelGeneration=this.generation;
      const cancel=this.scopedEvent({op:'cancel',generation:this.generation});
      this.pendingCancel=this.send({op:'peer_files_prepare',event:cancel}).catch(()=>'');
    }
    return this.pendingCancel;
  }
  private check():void{
    if(this.stopped){throw Error('mac_file_cancel');}
    if(!this.valid()){throw Error('session_changed');}
  }
  private scopedEvent(event:FilesEvent):FilesEvent{
    event.desktopSource=this.batch.source;event.clipboardRevision=this.revision;
    event.clipboardVersion=this.batch.version;event.budget=this.remaining;event.batchCount=this.batch.items.length;
    return event;
  }
  private async scoped(command:FilesCommand):Promise<string>{
    this.check();
    const event=this.scopedEvent(command.event??{op:'status'});
    if(command.op==='peer_files_status'&&this.generation){event.generation=this.generation;}
    if(command.op==='peer_files_read'){
      event.generation=this.files.status.generation;
      event.task=this.files.status.task;
    }
    const raw=await this.send({op:command.op,event:event},()=>!this.stopped&&this.valid());
    const state=JSON.parse(raw) as FilesStatus;
    if(command.op==='peer_files_prepare'&&state.state){this.generation=state.generation;}
    this.check();
    if(command.op==='peer_files_status'&&this.generation&&state.generation!==this.generation){
      throw Error(state.error||'file_operation_busy');
    }
    return raw;
  }
  private async complete(index:number):Promise<void>{
    for(;;){
      this.check();
      const status=this.files.status;
      if(status.error||status.requiresReconnect||status.cleanupPending||['failed','canceled','disconnected'].includes(status.state)){
        throw Error(status.error||'file_operation_busy');
      }
      if(status.state==='complete'&&status.remoteComplete){return;}
      const step=status.mode==='list'?'正在核实目录':(status.mode==='upload'?'发送到 Mac':'从 Mac 接收')+
        ' '+Math.floor(100*status.transferred/Math.max(1,status.total))+'%';
      this.progress((index+1)+'/'+this.batch.items.length+'  '+step);
      await new Promise<void>((resolve:()=>void)=>setTimeout(resolve,60));
      this.check();
      await this.files.refresh();
    }
  }
  private size(bytes:number):void{
    if(!Number.isSafeInteger(bytes)||bytes<0||bytes>this.remaining){throw Error('mac_file_size_limit');}
  }
  async run():Promise<MacFileResult>{
    const saved:string[]=[];
    let finished=0;
    try{
      const names=batchNames(this.batch);
      const download=this.batch.source==='copy';
      for(let i=0;i<names.length;i++){
        this.check();
        const item=this.batch.items[i];
        const relative=download?item.replace(/^\/Users\/[^/]+\//,'~/'):'';
        const parent=download?relative.slice(0,relative.lastIndexOf('/')+1):INBOX;
        await this.files.list(parent);
        await this.complete(i);
        let bytes=0;
        if(download){
          const entry=this.files.status.entries.find((e:FileEntry)=>e.kind===4&&e.name===names[i]&&e.path===item);
          if(!entry){throw Error('mac_file_home_unverified');}
          bytes=entry.size;this.size(bytes);
          await this.files.download(entry,true);
        }else{
          await this.files.selectLocalUpload(item,names[i],INBOX);
          this.check();
          const choice=this.files.choice;
          if(!choice){throw Error('mac_file_uri');}
          bytes=choice.size;this.size(bytes);
          await this.files.confirmUpload();
          if(this.files.status.state==='complete'){await this.files.refresh();}
        }
        await this.complete(i);
        if(download){
          const uri=this.files.savedDesktopUri();
          if(!uri){throw Error('mac_file_publish');}
          saved.push(uri);
        }
        finished++;this.remaining-=bytes;
      }
      this.check();
      if(download){
        // History writes, descriptor close and the final ACK may all yield.
        // Check the same live native clipboard version again before publishing.
        const current=JSON.parse(await this.scoped({op:'peer_files_status'})) as FilesStatus;
        this.check();
        if(current.error||current.state!=='complete'||!current.localSaved){throw Error('stale_clipboard_command');}
        try{
          const data=pasteboard.createData(pasteboard.MIMETYPE_TEXT_URI,saved[0]);
          for(let i=1;i<saved.length;i++){data.addRecord(pasteboard.MIMETYPE_TEXT_URI,saved[i]);}
          const property=data.getProperty();
          property.shareOption=pasteboard.ShareOption.LOCALDEVICE;
          data.setProperty(property);
          this.check();
          await pasteboard.getSystemPasteboard().setData(data);
        }catch(_){throw Error('mac_file_publish');}
        this.check();
      }
      return {ok:true,message:download?'已保存并复制 '+finished+' 个文件，可在本机粘贴。':'已发送 '+finished+' 个文件到 Mac 下载目录。'};
    }catch(error){
      await this.cancelCurrent();
      const reason=this.stopped?'mac_file_cancel':error instanceof Error?error.message:'mac_file_uri';
      return {ok:false,message:(finished?'已完成 '+finished+' 个文件。':'')+macFileMessage(reason)};
    }finally{await this.files.dispose();}
  }
}
