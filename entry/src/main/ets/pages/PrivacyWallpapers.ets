import { PrivacyData, PrivacyChoice, privacyChoices, saverChoices } from './PrivacyPresets';
import { common } from '@kit.AbilityKit';
import { http } from '@kit.NetworkKit';
import { session } from './SessionClient';
import { pickPrivacyImage } from './PrivacyImagePicker';

export { PrivacyChoice, privacyChoices } from './PrivacyPresets';
interface SignedRequest {url:string;method:string;headers:Record<string,string>;body:string;}
interface Envelope {request?:SignedRequest;error?:string;allowed?:boolean;}
interface UploadTicket {req_url:string;token:string;max_size?:number;}
interface TicketReply {code:number;data?:UploadTicket;}
interface FileReply {code?:number;url?:string;fsize?:number;review_status?:number;}
interface ApiReply {code:number;data?:PrivacyData;}
export interface PrivacyWallpaperResult {choices:PrivacyChoice[];message:string;saved?:boolean;}
const changed:string='连接已变化，请重新打开防窥设置。';

function failed(message:string):PrivacyWallpaperResult{return {choices:[],message:message};}

async function sendWallpaper(request:SignedRequest,current:()=>boolean,bytes?:ArrayBuffer):Promise<string>{
  const task=http.createHttp();
  try{
    if(!current()){return '';}
    const method=request.method==='POST'?http.RequestMethod.POST:request.method==='PUT'?http.RequestMethod.PUT:http.RequestMethod.GET;
    const options:http.HttpRequestOptions={method:method,header:request.headers,connectTimeout:10000,readTimeout:12000,
      expectDataType:http.HttpDataType.STRING,usingCache:false,maxLimit:1048576,maxRedirects:0};
    if(bytes){options.extraData=bytes;}
    else if(request.body){options.extraData=request.body;}
    const response=await task.request(request.url,options);
    if(!current()||response.responseCode!==200||typeof response.result!=='string'||response.result.length>1048576){return '';}
    return response.result;
  }catch(_){return '';}
  finally{
    request.headers={};request.body='';
    try{task.destroy();}catch(_){}
  }
}

export async function privacyWallpaperApi(action:string,choice?:PrivacyChoice,active?:()=>boolean):Promise<PrivacyWallpaperResult>{
  const generation=session.generation,key=session.selected;
  const current=():boolean=>generation===session.generation&&key===session.selected&&session.privacyWallpaperAllowed()&&(!active||active());
  if((action!=='list'&&action!=='select')||!current()){return failed('当前连接无法读取这台电脑的隐私壁纸');}
  try{
    const raw=await session.privacyWallpaperRequest(action,choice?.type||'',choice?.presetId||'');
    const envelope=JSON.parse(raw) as Envelope;
    if(!envelope?.request||envelope.error){return failed('当前连接无法读取这台电脑的隐私壁纸');}
    const text=await sendWallpaper(envelope.request,current);
    if(!current()){return failed(changed);}
    if(!text){return failed('隐私壁纸请求未完成，请重试');}
    const result=JSON.parse(text) as ApiReply;
    if(result.code!==0){return failed('电脑隐私壁纸暂不可用，请重试');}
    const choices=session.harmonyDesktop?saverChoices(result.data??{}):result.data?privacyChoices(result.data):[];
    if(session.macTarget&&action==='list'&&!choices.length){return failed('Mac 未返回可选壁纸，请稍后刷新。');}
    return {choices:choices,saved:action==='select',message:action==='select'?'壁纸设置已保存，正在通知电脑更新':'请选择电脑防窥时显示的壁纸'};
  }catch(_){return failed('隐私壁纸请求失败，请重试');}
}

function validTicket(ticket:UploadTicket):boolean{
  return typeof ticket.req_url==='string'&&ticket.req_url.length<=4096&&
    /^https:\/\/([a-z0-9-]+\.)?fp\.ps\.netease\.com\/[^\s\\#]*$/.test(ticket.req_url)&&
    typeof ticket.token==='string'&&ticket.token.length>0&&ticket.token.length<=8192&&!/[\x00-\x1f\x7f]/.test(ticket.token);
}

// Filepicker review is anonymous. Only status 0 permits binding the new image.
async function reviewImage(url:string,current:()=>boolean):Promise<string>{
  for(let attempt=0;attempt<5&&current();attempt++){
    if(attempt>0){await new Promise<void>((resolve)=>{setTimeout(resolve,1000);});}
    const text=await sendWallpaper({url:url+'/review_status',method:'GET',headers:{},body:''},current);
    if(!text){break;}
    const reply=JSON.parse(text) as FileReply;
    if(reply.code!==undefined&&reply.code!==0){break;}
    const status=reply.review_status;
    if(status===0){return '';}
    if(status===3){return '图片未通过审核，请选择其他图片。';}
    if(status!==1&&status!==2){break;}
  }
  return '图片审核尚未确认，壁纸未更改，请稍后重试。';
}

export async function uploadPrivacyWallpaper(context:common.UIAbilityContext,active:()=>boolean,
  progress:(message:string)=>void):Promise<PrivacyWallpaperResult>{
  const sameRoom=session.macWallpaperScope();
  const current=():boolean=>active()&&sameRoom();
  let failure='图片上传失败，请重试或选择已有壁纸。';
  try{
    if(!current()){return failed('仅可在自己的 Mac 操作会话中上传壁纸。');}
    const selected=await pickPrivacyImage(context,current);
    if(!current()){return failed(changed);}
    if(!selected.data||!selected.info){return failed(selected.message);}
    progress('正在上传隐私壁纸…');
    const grant=JSON.parse(await session.privacyWallpaperRequest('upload_ticket','','',selected.info)) as Envelope;
    if(!grant.request||grant.error||!current()){return failed('当前连接无法上传壁纸，请重新打开防窥设置。');}
    const reply=JSON.parse(await sendWallpaper(grant.request,current)) as TicketReply;
    const ticket=reply.data;
    if(reply.code!==0||!ticket||!validTicket(ticket)){return failed('暂时无法上传图片，请稍后重试。');}
    if(ticket.max_size!==undefined&&ticket.max_size!==0&&(!Number.isSafeInteger(ticket.max_size)||selected.data.byteLength>ticket.max_size)){
      return failed('图片超过服务端大小限制，请压缩后重试。');
    }
    if(!current()||(JSON.parse(await session.privacyWallpaperRequest('check_upload')) as Envelope).allowed!==true){return failed(changed);}
    // Never forward device API cookies or account authorization to the upload host.
    const upload:SignedRequest={url:ticket.req_url,method:'POST',headers:{'Authorization':ticket.token,'Content-Type':selected.info.mime},body:''};
    ticket.token='';
    const file=JSON.parse(await sendWallpaper(upload,current,selected.data)) as FileReply;
    const url=file.url;
    if(!current()){return failed(changed);}
    if(file.code!==undefined&&file.code!==0){return failed(failure);}
    if(typeof url!=='string'||url.length>4096||!/^https:\/\/[a-z0-9-]+\.fp\.ps\.netease\.com\/file\/[A-Za-z0-9_.-]+$/.test(url)||
      url.endsWith('/.')||url.endsWith('/..')||(file.fsize!==undefined&&file.fsize!==selected.info.size)){return failed(failure);}
    progress('正在等待图片审核…');
    const issue=await reviewImage(url,current);
    if(!current()){return failed(changed);}
    if(issue){return failed(issue);}
    failure='Mac 未接受新壁纸，请重试或选择已有壁纸。';
    progress('正在为 Mac 设置隐私壁纸…');
    const bind=JSON.parse(await session.privacyWallpaperRequest('bind_custom','','',undefined,url)) as Envelope;
    if(!bind.request||bind.error||(JSON.parse(await sendWallpaper(bind.request,current)) as ApiReply).code!==0){return failed(failure);}
    if(!current()){return failed(changed);}
    const custom:PrivacyChoice={key:'custom',type:'custom',presetId:'',title:'自定义壁纸',url:url,selected:false};
    const selection=await privacyWallpaperApi('select',custom,current);
    if(!current()){return failed(changed);}
    const list=await privacyWallpaperApi('list',undefined,current);
    if(!current()){return failed(changed);}
    if(!selection.saved){return {choices:list.choices,message:'图片已上传，Mac 未接受应用请求，请在列表中重试。'};}
    if(!list.choices.some((item:PrivacyChoice)=>item.type==='custom'&&item.selected&&item.url===url)){
      return {choices:list.choices,message:'图片已上传，尚未确认选中新壁纸，请刷新列表。'};
    }
    return {choices:list.choices,saved:true,message:'新隐私壁纸已保存并选中。'};
  }catch(_){return failed(current()?failure:changed);}
}
