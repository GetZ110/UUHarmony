import { common } from '@kit.AbilityKit';
import { fileIo, picker } from '@kit.CoreFileKit';
import { image } from '@kit.ImageKit';
import { wallpaperFormat, wallpaperSize } from './WallpaperPolicy';
import { PrivacyUploadInfo } from './SessionClient';

export interface PrivacyImageSelection {
  message:string;
  data?:ArrayBuffer;
  info?:PrivacyUploadInfo;
}

// Keep the URI and descriptor local. Validate and upload the same bounded snapshot.
export async function pickPrivacyImage(context:common.UIAbilityContext,current:()=>boolean):Promise<PrivacyImageSelection>{
  let file:fileIo.File|undefined=undefined;
  let source:image.ImageSource|undefined=undefined;
  let preview:image.PixelMap|undefined=undefined;
  try{
    const options=new picker.DocumentSelectOptions();
    options.maxSelectNumber=1;
    options.fileSuffixFilters=['图片|.jpg,.jpeg,.png'];
    const uris=await new picker.DocumentViewPicker(context).select(options);
    if(!current()||!uris.length){return {message:'已取消选择，壁纸未更改。'};}
    if(uris.length!==1||!uris[0].startsWith('file://')){return {message:'请选择一张本地 JPG 或 PNG 图片。'};}
    file=await fileIo.open(uris[0],fileIo.OpenMode.READ_ONLY);
    const stat=await fileIo.stat(file.fd);
    if(!stat.isFile()||!Number.isSafeInteger(stat.size)||stat.size<1){return {message:'图片为空或无法读取，请重新选择。'};}
    if(stat.size>2*1024*1024){return {message:'图片超过 2 MB，请压缩后重试。'};}
    const data=new ArrayBuffer(stat.size);
    if(await fileIo.read(file.fd,data)!==stat.size||(await fileIo.stat(file.fd)).size!==stat.size){
      return {message:'图片读取不完整，请重新选择。'};
    }
    const mime=wallpaperFormat(new Uint8Array(data));
    if(mime!=='image/jpeg'&&mime!=='image/png'){return {message:'不支持此格式，请选择 JPG 或 PNG 图片。'};}
    source=image.createImageSource(data);
    const info=await source.getImageInfo();
    const width=info.size.width,height=info.size.height;
    if(!wallpaperSize(width,height)){return {message:'图片尺寸超限，单边最多 8192 像素，总像素最多 16777216。'};}
    if(width<1920||height<1080){return {message:'图片尺寸不足，请选择至少 1920×1080 的图片。'};}
    // A valid header alone does not guarantee decodable image data.
    preview=await source.createPixelMap({desiredSize:{width:192,height:Math.max(1,Math.round(height*192/width))}});
    return {message:'',data:data,info:{mime:mime,width:width,height:height,size:stat.size}};
  }catch(_){
    return {message:'无法读取或解码图片，请重新选择 JPG 或 PNG。'};
  }finally{
    if(preview){await preview.release().catch(()=>{});}
    if(source){await source.release().catch(()=>{});}
    if(file){await fileIo.close(file).catch(()=>{});}
  }
}
