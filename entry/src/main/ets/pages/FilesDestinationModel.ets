import { FilesStatus } from './RemoteFiles';
import { normalizeMacRemotePath } from './RemoteFilesModel';
export interface UploadListRequest {generation:number;target:string;media:boolean;}
export function sameRemoteDirectory(a:string,b:string):boolean{
  const normalize=(value:string):string=>value.replace(/\\/g,'/').replace(/\/+$/,'');
  const left=normalize(a),right=normalize(b);
  return left.length>0&&right.length>0&&((/^[A-Za-z]:/.test(left)||/^[A-Za-z]:/.test(right))?left.toLowerCase()===right.toLowerCase():left===right);
}
function macListingMatches(reported:string,target:string):boolean{
  if(!reported||!target){return false;}
  const actual=normalizeMacRemotePath(reported);
  const expected=normalizeMacRemotePath(target);
  if(!actual||!expected){return false;}
  if(actual===expected){return true;}
  if(!expected.startsWith('~/')||!actual.startsWith('/Users/')){return false;}
  const userEnd=actual.indexOf('/',7);
  return userEnd>7&&actual.slice(userEnd+1)===expected.slice(2);
}
export function uploadListingMatches(state:FilesStatus,request:UploadListRequest,mac:boolean=false):boolean{
  return state.generation>request.generation&&state.mode==='list'&&state.state==='complete'&&
    (mac?macListingMatches(state.directory,request.target):sameRemoteDirectory(state.directory,request.target));
}
