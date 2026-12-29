import { window, display } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { common, ConfigurationConstant } from '@kit.AbilityKit';
import { deviceInfo, BusinessError } from '@kit.BasicServicesKit';
import { RemoteLayout, remoteLayout } from './RemoteLayoutModel';
import {
  WindowAction, immersiveToggleAction, shouldClearImmersiveIntent, shouldCorrectSystemMaximize,
  windowSizeToggleAction
} from './WindowModeModel';

// One Stage window; page orientation changes never own or recreate the WebRTC session.
export interface WindowInsets {left:number;right:number;top:number;bottom:number;}
export interface WindowSnapshot {
  width:number;height:number;insets:WindowInsets;keyboardHeight:number;layout:RemoteLayout;fullscreen:boolean;
}
export class WindowPolicy {
  private publishGlobal:boolean=false;
  constructor(publishGlobal:boolean=false) {this.publishGlobal=publishGlobal;}
  private main:window.Window|undefined=undefined;
  private remoteClose:(()=>void)|undefined=undefined;
  private titleActive:boolean=false;
  private homeChromeActive:boolean=false;
  private homeOwner:number=0;
  private homeSerial:number=0;
  private homeOldVisible:boolean=true;
  private homeRight:number=0;
  private homeHeight:number=40;
  private homeButtonsBottom:number=48;
  private decorRestoreTimer:number=-1;
  private homeObserver:((active:boolean,right:number,height:number)=>void)|undefined=undefined;
  private homeEpoch:number=0;
  private homeListener:((value:window.TitleButtonRect)=>void)|undefined=undefined;
  private titleOldVisible:boolean=true;
  private titleOldHeight:number=0;
  private titleOldButtonStyle:window.DecorButtonStyle|undefined=undefined;
  private titleRight:number=0;
  private titleEpoch:number=0;
  private titleRetryTimer:number=-1;
  private titleRetryEpoch:number=0;
  // SceneBoard can re-show the system decor after the fullscreen exit animation,
  // so the merged caption is re-asserted and re-measured a couple of times.
  private titleReassertTimers:number[]=[];
  private usingTitleFallback:boolean=false;
  private titleListener:((value:window.TitleButtonRect)=>void)|undefined=undefined;
  private titleObserver:((active:boolean,right:number)=>void)|undefined=undefined;
  private screenOwners:Map<number,boolean>=new Map();
  private screenOwnerSerial:number=0;
  private screenForeground:boolean=false;
  private screenSerial:Promise<void>=Promise.resolve();
  private screenRevision:number=0;
  private serial:Promise<void>=Promise.resolve();
  private wantedRemote:boolean=false;
  private panelSurface:boolean=false;
  private terminalSurfaceOwner:number=0;
  private terminalSurfaceSerial:number=0;
  private context:common.UIAbilityContext|undefined=undefined;
  private generation:number=0;
  private pixelWidth:number=0;private pixelHeight:number=0;private fallbackDensity:number=1;
  private status:window.WindowStatusType=window.WindowStatusType.UNDEFINED;
  // True only while the user entered remote fullscreen from our own button.
  // WINDOW_MAXIMIZED is a plain window state and must never set this.
  private remoteImmersive:boolean=false;
  private systemMaximizeCorrected:boolean=false;
  private keyboardPixels:number=0;
  private appliedOrientation:window.Orientation|undefined=undefined;
  private policyQueued:boolean=false;private published:string='';
  private observerSerial:number=0;
  private observers:Map<number,(value:WindowSnapshot)=>void> = new Map();
  private avoidChanged:(()=>void)|undefined=undefined;
  private sizeChanged:((value:window.Size)=>void)|undefined=undefined;
  private statusChanged:((value:window.WindowStatusType)=>void)|undefined=undefined;
  private densityChanged:((value:number)=>void)|undefined=undefined;
  private keyboardChanged:((value:number)=>void)|undefined=undefined;
  attach(stage:window.WindowStage,context:common.UIAbilityContext):void {
    const previous=this.main;this.remoteClose=undefined;this.endRemoteTitle();this.unbind();this.main=undefined;this.screenRevision++;
    if(previous){this.screenSerial=this.screenSerial.then(async()=>{try{await previous.setWindowKeepScreenOn(false);}catch(_){}}).catch(()=>{});}
    this.context=context;
    try{this.main=stage.getMainWindowSync();}catch(_){this.main=undefined;}
    const run=++this.generation;
    this.appliedOrientation=undefined;this.published='';this.keyboardPixels=0;this.remoteImmersive=false;this.systemMaximizeCorrected=false;this.homeChromeActive=false;this.homeRight=0;
    this.readWindowSize();
    try{this.status=this.main?.getWindowStatus()||window.WindowStatusType.UNDEFINED;}catch(_){this.status=window.WindowStatusType.UNDEFINED;}
    this.avoidChanged=()=>{if(run===this.generation){this.publishSnapshot();}};
    this.sizeChanged=(value:window.Size)=>{
      if(run!==this.generation){return;}
      const before=this.orientation();this.pixelWidth=value.width;this.pixelHeight=value.height;
      this.publishSnapshot();
      // Only a phone becoming a large/folded window changes the orientation policy.
      // Ordinary resize and a phone rotating retain the same short edge and do not enqueue it.
      if(before!==this.orientation()){this.queuePolicy();}
    };
    this.statusChanged=(value:window.WindowStatusType)=>{
      if(run!==this.generation){return;}
      const previous=this.status;const changed=previous!==value;this.status=value;
      if(shouldClearImmersiveIntent(previous,value)){this.remoteImmersive=false;this.systemMaximizeCorrected=false;}
      if((this.titleActive||this.homeChromeActive)&&shouldCorrectSystemMaximize(value,this.remoteImmersive)&&!this.systemMaximizeCorrected){
        // The system maximize button defaults to ENTER_IMMERSIVE; keep it a
        // normal maximized window so the taskbar and pcHeader stay visible.
        this.systemMaximizeCorrected=true;
        try{this.main?.maximize(window.MaximizePresentation.EXIT_IMMERSIVE).catch(()=>{});}catch(_){}
      }
      if(changed&&this.titleActive){if(value!==window.WindowStatusType.MAXIMIZE&&value!==window.WindowStatusType.FULL_SCREEN){try{this.main?.setWindowDecorVisible(false);}catch(_){}this.scheduleTitleReassert();}}
      if(changed&&this.homeChromeActive){
        try{this.main?.setWindowDecorVisible(false);if(this.main){this.updateHomeRect(this.main.getTitleButtonRect());}}catch(_){}
      }
      this.publishSnapshot();if(changed){this.queuePolicy();}
    };
    this.densityChanged=(value:number)=>{if(run!==this.generation){return;}const before=this.orientation();if(value>0){this.fallbackDensity=value;}this.publishSnapshot();if(before!==this.orientation()){this.queuePolicy();}};
    this.keyboardChanged=(value:number)=>{if(run!==this.generation){return;}this.keyboardPixels=Math.max(0,value);this.publishSnapshot();};
    try{this.main?.on('avoidAreaChange',this.avoidChanged);}catch(_){}
    try{this.main?.on('windowSizeChange',this.sizeChanged);}catch(_){}
    try{this.main?.on('windowStatusChange',this.statusChanged);}catch(_){}
    try{this.main?.on('systemDensityChange',this.densityChanged);}catch(_){}
    try{this.main?.on('keyboardHeightChange',this.keyboardChanged);}catch(_){}
    this.publishSnapshot();
    this.refreshSystemBars();this.queueScreenPolicy();
  }
  private readWindowSize():void {try{const rect=this.main?.getWindowProperties().windowRect;this.pixelWidth=rect?.width||0;this.pixelHeight=rect?.height||0;}catch(_){}}
  private vp(value:number):number {
    if(!Number.isFinite(value)||value<=0){return 0;}
    try{const result=this.main?.getUIContext().px2vp(value);if(result!==undefined&&Number.isFinite(result)&&result>=0){return result;}}catch(_){}
    try{const density=this.main?.getWindowDensityInfo();const current=density&&density.customDensity>0?density.customDensity:density?.systemDensity;if(current&&current>0){return value/current;}}catch(_){}
    try{this.fallbackDensity=display.getDefaultDisplaySync().densityPixels||this.fallbackDensity;}catch(_){}
    return value/this.fallbackDensity;
  }
  private phoneWindow():boolean {
    let phone:boolean=false;try{phone=deviceInfo.deviceType==='phone';}catch(_){}
    if(!phone||![window.WindowStatusType.UNDEFINED,window.WindowStatusType.FULL_SCREEN].includes(this.status)){return false;}
    const w=this.vp(this.pixelWidth),h=this.vp(this.pixelHeight);
    // A normal landscape phone can be wide; its short edge still distinguishes it from a large window.
    return w===0||h===0||Math.min(w,h)<600;
  }
  private remoteOrientation:number=0;
  setRemoteOrientation(value:number):void{if(!Number.isInteger(value)||value<0||value>4){return;}this.remoteOrientation=value;this.queuePolicy();}
  getRemoteOrientation():number{return this.remoteOrientation;}
  private orientation():window.Orientation{return this.phoneWindow()?(this.wantedRemote?([window.Orientation.USER_ROTATION_LANDSCAPE,window.Orientation.PORTRAIT,window.Orientation.LANDSCAPE,window.Orientation.PORTRAIT_INVERTED,window.Orientation.LANDSCAPE_INVERTED][this.remoteOrientation]):window.Orientation.AUTO_ROTATION_RESTRICTED):window.Orientation.UNSPECIFIED;}
  observeDisplay(listener:(value:display.Display|undefined)=>void):()=>void {
    const current=this.main;
    const read=(displayId?:number):void=>{
      let value:display.Display|undefined;
      try{
        const id=displayId??current?.getWindowProperties().displayId;
        value=id===undefined?display.getDefaultDisplaySync():display.getDisplayByIdSync(id);
      }catch(_){try{value=display.getDefaultDisplaySync();}catch(_){}}
      listener(value);
    };
    const changed=(_id:number):void=>{read();};
    const moved=(id:number):void=>{read(id);};
    try{display.on('change',changed);}catch(_){}
    try{current?.on('displayIdChange',moved);}catch(_){}
    read();
    return ()=>{
      try{display.off('change',changed);}catch(_){}
      try{current?.off('displayIdChange',moved);}catch(_){}
    };
  }
  ownWindowId():number{try{return this.main?.getWindowProperties().id??0;}catch(_){return 0;}}
  ownWindowFocused():boolean{try{return this.main?.isFocused()===true;}catch(_){return false;}}
  bindRemoteClose(action:()=>void):()=>void {
    this.remoteClose=action;
    return ()=>{if(this.remoteClose===action){this.remoteClose=undefined;}};
  }
  requestRemoteClose():boolean {
    const action=this.remoteClose;
    if(!action){return false;}
    // Return the window close veto before starting session cleanup.
    setTimeout(()=>{
      if(this.remoteClose!==action){return;}
      try{action();}catch(_){hilog.warn(0x0303,'UUTitle','remote_close_failed');}
    },0);
    return true;
  }
  async focusOwnWindow(sourceId:number):Promise<boolean>{const current=this.main;if(!current){return false;}try{await current.showWindow();if(sourceId>0&&sourceId!==this.ownWindowId()){await window.shiftAppWindowFocus(sourceId,this.ownWindowId());try{await current.restore();}catch(_){}}else{await current.restore();}return this.main===current;}catch(_){return false;}}
  async showMainWindow():Promise<boolean>{const current=this.main;if(!current){return false;}try{try{await current.restore();}catch(_){}await current.showWindow();return this.main===current;}catch(_){return false;}}
  containsDisplayPoint(x:number,y:number,headerOnly:boolean=false):boolean {
    if(!Number.isFinite(x)||!Number.isFinite(y)){return false;}
    try{const w=this.main;if(!w){return false;}const rect=w.getWindowProperties().windowRect;const ui=w.getUIContext();const left=ui.px2vp(rect.left),top=ui.px2vp(rect.top),width=ui.px2vp(rect.width),height=ui.px2vp(rect.height);return x>=left&&x<=left+width&&y>=top&&y<=top+(headerOnly?Math.min(80,height):height);}catch(_){return false;}
  }
  snapshot():WindowSnapshot {
    const width=this.vp(this.pixelWidth),height=this.vp(this.pixelHeight),insets=this.insets();
    let keyboard=this.vp(this.keyboardPixels);
    try{const area=this.main?.getWindowAvoidArea(window.AvoidAreaType.TYPE_KEYBOARD);if(area){keyboard=Math.max(keyboard,this.vp(area.bottomRect.height));}}catch(_){}
    return {width:width,height:height,insets:insets,keyboardHeight:keyboard,
      layout:remoteLayout(Math.max(0,width-insets.left-insets.right),Math.max(0,height-insets.top-insets.bottom)),
      fullscreen:this.remoteImmersive};
  }
  observe(listener:(value:WindowSnapshot)=>void):()=>void {
    const id=++this.observerSerial;this.observers.set(id,listener);
    try{listener(this.snapshot());}catch(_){hilog.warn(0x0303,'UUP0UI','window_observer_failed');}
    return ()=>{this.observers.delete(id);};
  }
  videoInsets():WindowInsets {
    const result:WindowInsets={left:0,right:0,top:0,bottom:0};
    if(!this.phoneWindow()){return result;}
    for(const type of [window.AvoidAreaType.TYPE_CUTOUT,window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR]){
      try{const area=this.main?.getWindowAvoidArea(type);if(area){result.left=Math.max(result.left,this.vp(area.leftRect.width));result.right=Math.max(result.right,this.vp(area.rightRect.width));result.top=Math.max(result.top,this.vp(area.topRect.height));result.bottom=Math.max(result.bottom,this.vp(area.bottomRect.height));}}catch(_){}
    }
    return result;
  }
  insets():WindowInsets {
    const result:WindowInsets={left:18,right:18,top:12,bottom:12};
    const types:window.AvoidAreaType[]=[window.AvoidAreaType.TYPE_CUTOUT,window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR];
    if(!this.wantedRemote||!this.phoneWindow()){types.push(window.AvoidAreaType.TYPE_SYSTEM);}
    for(const type of types){
      try{const area=this.main?.getWindowAvoidArea(type);if(area){
        result.left=Math.max(result.left,this.vp(area.leftRect.width)+8);
        result.right=Math.max(result.right,this.vp(area.rightRect.width)+8);
        result.top=Math.max(result.top,this.vp(area.topRect.height)+8);
        result.bottom=Math.max(result.bottom,this.vp(area.bottomRect.height)+8);
      }}catch(_){}
    }
    // The blank PC strip already occupies this much of the top inset.
    if(this.homeChromeActive&&!this.wantedRemote){
      result.top=Math.max(0,Math.max(result.top,this.homeButtonsBottom)-this.homeHeight);
    }
    return result;
  }
  private publishSnapshot():void {
    const value=this.snapshot(),key=JSON.stringify(value);if(key===this.published){return;}this.published=key;
    if(this.publishGlobal){AppStorage.setOrCreate('uuSafeTop',value.insets.top);AppStorage.setOrCreate('uuSafeBottom',value.insets.bottom);
    AppStorage.setOrCreate('uuSafeLeft',value.insets.left);AppStorage.setOrCreate('uuSafeRight',value.insets.right);
    AppStorage.setOrCreate('uuWindowWidth',value.width);AppStorage.setOrCreate('uuWindowHeight',value.height);}
    this.observers.forEach((listener:(value:WindowSnapshot)=>void)=>{try{listener(this.snapshot());}catch(_){hilog.warn(0x0303,'UUP0UI','window_observer_failed');}});
  }
  private unbind():void {
    if(this.homeChromeActive){this.endHomeChrome(this.homeOwner);}
    if(this.decorRestoreTimer>=0){
      clearTimeout(this.decorRestoreTimer);this.decorRestoreTimer=-1;
      try{this.main?.setWindowDecorVisible(true);}catch(_){}
    }
    if(this.avoidChanged){try{this.main?.off('avoidAreaChange',this.avoidChanged);}catch(_){}}
    if(this.sizeChanged){try{this.main?.off('windowSizeChange',this.sizeChanged);}catch(_){}}
    if(this.statusChanged){try{this.main?.off('windowStatusChange',this.statusChanged);}catch(_){}}
    if(this.densityChanged){try{this.main?.off('systemDensityChange',this.densityChanged);}catch(_){}}
    if(this.keyboardChanged){try{this.main?.off('keyboardHeightChange',this.keyboardChanged);}catch(_){}}
    this.generation++;
  }
  detach():void {this.remoteClose=undefined;this.terminalSurfaceOwner=0;this.cancelTitleRetry();const old=this.main;this.endRemoteTitle();this.unbind();this.main=undefined;this.screenRevision++;if(old){this.screenSerial=this.screenSerial.then(async()=>{try{await old.setWindowKeepScreenOn(false);}catch(_){}}).catch(()=>{});}this.context=undefined;this.pixelWidth=0;this.pixelHeight=0;this.keyboardPixels=0;this.appliedOrientation=undefined;this.published='';this.remoteImmersive=false;this.homeChromeActive=false;this.homeRight=0;this.observers.clear();}
  private updateTitleRect(rect:window.TitleButtonRect):void {
    if(!this.titleActive){return;}
    // TitleButtonRect is already in vp and measured from the window's upper right.
    const width=this.vp(this.pixelWidth);
    if(!Number.isFinite(rect.width)||!Number.isFinite(rect.right)||!Number.isFinite(rect.top)||!Number.isFinite(rect.height)||rect.width<=0||rect.height<=0||rect.right<0||rect.top<0||rect.top+rect.height>48||(width>0&&rect.width+rect.right>width)){
      this.useTitleInsetFallback();return;
    }
    this.usingTitleFallback=false;
    this.titleRight=Math.ceil(rect.width+rect.right+8);this.titleObserver?.(true,this.titleRight);
  }
  private useTitleInsetFallback():void {
    // Never drop the merged title during an animation. Schedule one retry pair per
    // invalid sequence so a permanently unavailable rect cannot poll forever.
    if(!this.titleActive||this.usingTitleFallback){return;}
    this.usingTitleFallback=true;
    this.titleRight=Math.max(this.titleRight,168);
    this.titleObserver?.(true,this.titleRight);
    this.scheduleTitleReassert();
  }
  private clearTitleReassert():void {
    for(const timer of this.titleReassertTimers){if(timer>=0){clearTimeout(timer);}}
    this.titleReassertTimers=[];
  }
  private reassertTitleDecor():void {
    if(!this.titleActive||!this.main){return;}
    try{this.main.setWindowDecorVisible(false);}catch(_){}
    try{this.updateTitleRect(this.main.getTitleButtonRect());}catch(_){this.useTitleInsetFallback();}
  }
  private scheduleTitleReassert():void {
    const current=this.main;
    if(!this.titleActive||!current){return;}
    this.clearTitleReassert();
    for(const delay of [150,400]){
      const timer=setTimeout(()=>{
        if(this.main!==current||!this.titleActive){return;}
        this.reassertTitleDecor();
      },delay);
      this.titleReassertTimers.push(timer);
    }
  }
  // A route may hide before its successor shows. Transfer the original decor
  // visibility across that gap without briefly rendering a second title bar.
  private takeDecorVisibility(current:window.Window):boolean {
    if(this.decorRestoreTimer<0){
      try{return current.getWindowDecorVisible();}catch(_){return true;}
    }
    clearTimeout(this.decorRestoreTimer);this.decorRestoreTimer=-1;
    return true;
  }
  private restoreDecor(current:window.Window,visible:boolean):void {
    if(!visible||!this.publishGlobal){try{current.setWindowDecorVisible(visible);}catch(_){}return;}
    this.decorRestoreTimer=setTimeout(()=>{
      this.decorRestoreTimer=-1;
      if(this.main!==current||this.homeChromeActive||this.titleActive){return;}
      try{current.setWindowDecorVisible(true);}catch(_){}
    },350);
  }
  // Home/main-frame immersive chrome: hide the system decor, keep the window
  // buttons' inset, and let the page render its own draggable top strip.
  beginHomeChrome(observer:(active:boolean,right:number,height:number)=>void):number {
    const current=this.main;
    if(!current||!['pc','2in1'].includes(deviceInfo.deviceType)){observer(false,0,40);return 0;}
    this.cancelTitleRetry();
    if(this.titleActive){this.endRemoteTitle();}
    this.homeObserver=observer;
    if(this.homeChromeActive){this.homeOwner=++this.homeSerial;observer(true,this.homeRight||168,this.homeHeight);return this.homeOwner;}
    this.homeOldVisible=this.takeDecorVisibility(current);
    this.homeChromeActive=true;
    this.homeOwner=++this.homeSerial;
    try{current.setWindowTitleMoveEnabled(false);current.setWindowDecorVisible(false);}catch(_){
      this.endHomeChrome(this.homeOwner);observer(false,0,40);return 0;
    }
    this.homeRight=Math.max(this.homeRight,168);
    const epoch=++this.homeEpoch;
    try{
      this.homeListener=(rect:window.TitleButtonRect)=>{if(this.main===current&&this.homeEpoch===epoch){this.updateHomeRect(rect);}};
      current.on('windowTitleButtonRectChange',this.homeListener);
      this.updateHomeRect(current.getTitleButtonRect());
    }catch(_){}
    observer(true,this.homeRight||168,this.homeHeight);
    this.publishSnapshot();
    return this.homeOwner;
  }
  private updateHomeRect(rect:window.TitleButtonRect):void {
    if(!this.homeChromeActive){return;}
    const width=this.vp(this.pixelWidth);
    if(!Number.isFinite(rect.width)||!Number.isFinite(rect.right)||!Number.isFinite(rect.top)||!Number.isFinite(rect.height)||rect.width<=0||rect.height<=0||rect.right<0||rect.top<0||rect.top+rect.height>48||(width>0&&rect.width+rect.right>width)){
      this.homeRight=Math.max(this.homeRight,168);this.notifyHome();return;
    }
    this.homeRight=Math.ceil(rect.width+rect.right+8);
    this.homeButtonsBottom=Math.ceil(rect.top+rect.height);
    // Match the original non-immersive title bar instead of adding extra space.
    this.homeHeight=Math.max(36,Math.min(40,Math.ceil(rect.height)));
    this.notifyHome();
  }
  private notifyHome():void {
    this.homeObserver?.(true,this.homeRight||168,this.homeHeight);
    this.publishSnapshot();
  }
  endHomeChrome(owner:number):void {
    if(!this.homeChromeActive||owner!==this.homeOwner){return;}
    this.homeChromeActive=false;this.homeOwner=0;this.homeEpoch++;this.homeObserver=undefined;
    const current=this.main;
    if(this.homeListener){try{current?.off('windowTitleButtonRectChange',this.homeListener);}catch(_){}this.homeListener=undefined;}
    if(current&&!this.titleActive){
      try{current.setWindowTitleMoveEnabled(true);}catch(_){}
      this.restoreDecor(current,this.homeOldVisible);
    }
    this.homeRight=0;this.homeHeight=40;this.homeButtonsBottom=48;
  }
  startWindowMove():void {if(!this.main){return;}try{this.main.startMoving().catch(()=>{});}catch(_){}}
  toggleWindowSize():void {if(this.homeChromeActive){this.toggleRemoteWindowSize();}}
  beginScopedRemoteTitle(observer:(active:boolean,right:number)=>void):void {
    this.cancelTitleRetry();const run=++this.titleRetryEpoch;let attempts=0;
    const attempt=()=>{if(run!==this.titleRetryEpoch){return;}attempts++;this.beginRemoteTitle((active:boolean,right:number)=>{
      observer(active,right);
      if(active&&this.titleRetryTimer>=0){clearTimeout(this.titleRetryTimer);this.titleRetryTimer=-1;}
      if(!active&&attempts<10&&run===this.titleRetryEpoch&&this.titleRetryTimer<0){this.titleRetryTimer=setTimeout(()=>{this.titleRetryTimer=-1;attempt();},150);}
    });};attempt();
  }
  cancelTitleRetry():void {this.titleRetryEpoch++;if(this.titleRetryTimer>=0){clearTimeout(this.titleRetryTimer);this.titleRetryTimer=-1;}}
  beginRemoteTitle(observer:(active:boolean,right:number)=>void):void {
    if(this.homeChromeActive){this.endHomeChrome(this.homeOwner);}
    this.endRemoteTitle();this.titleObserver=observer;
    const current=this.main;if(!current||!['pc','2in1'].includes(deviceInfo.deviceType)){hilog.info(0x0303,'UUTitle','stage=0 global=%{public}d code=0 inset=0',this.publishGlobal?1:0);observer(false,0);return;}
    try{this.titleOldHeight=current.getWindowDecorHeight();this.titleOldButtonStyle=current.getDecorButtonStyle();this.titleOldVisible=this.takeDecorVisibility(current);}catch(error){hilog.warn(0x0303,'UUTitle','stage=1 global=%{public}d code=%{public}d inset=0',this.publishGlobal?1:0,(error as BusinessError).code||0);this.titleObserver=undefined;observer(false,0);return;}
    this.titleActive=true;
    try{
      current.setWindowDecorHeight(48);
      current.setWindowTitleMoveEnabled(false);
      current.setDecorButtonStyle({colorMode:this.captionMode()});
      current.setWindowDecorVisible(false);
    }catch(error){hilog.warn(0x0303,'UUTitle','stage=2 global=%{public}d code=%{public}d inset=0',this.publishGlobal?1:0,(error as BusinessError).code||0);this.endRemoteTitle();observer(false,0);return;}
    // The decor is hidden now. Measuring the window buttons can still fail on
    // the first frame; fall back to a safe right inset and keep the immersive
    // title instead of restoring the system title bar.
    const epoch=++this.titleEpoch;
    try{
      this.titleListener=(rect:window.TitleButtonRect)=>{if(this.main===current&&this.titleEpoch===epoch){this.updateTitleRect(rect);}};
      current.on('windowTitleButtonRectChange',this.titleListener);
      this.updateTitleRect(current.getTitleButtonRect());
    }catch(error){hilog.warn(0x0303,'UUTitle','stage=4 global=%{public}d code=%{public}d rect unavailable',this.publishGlobal?1:0,(error as BusinessError).code||0);this.useTitleInsetFallback();}
    this.scheduleTitleReassert();
    hilog.info(0x0303,'UUTitle','stage=%{public}d global=%{public}d code=0 inset=%{public}d',this.titleActive?3:2,this.publishGlobal?1:0,this.titleRight);
  }
  endRemoteTitle():void {
    this.titleEpoch++;
    this.clearTitleReassert();this.usingTitleFallback=false;
    const current=this.main;const observer=this.titleObserver;this.titleObserver=undefined;
    const wasActive=this.titleActive;this.titleActive=false;
    if(this.titleListener){try{current?.off('windowTitleButtonRectChange',this.titleListener);}catch(_){}this.titleListener=undefined;}
    if(wasActive&&current){try{current.setWindowTitleMoveEnabled(true);}catch(_){}try{if(this.titleOldButtonStyle){current.setDecorButtonStyle(this.titleOldButtonStyle);}}catch(_){}try{if(this.titleOldHeight>=37&&this.titleOldHeight<=112){current.setWindowDecorHeight(this.titleOldHeight);}}catch(_){}this.restoreDecor(current,this.titleOldVisible);}
    this.titleOldButtonStyle=undefined;
    this.titleRight=0;observer?.(false,0);
  }
  moveRemoteWindow():void {if(!this.titleActive||!this.main){return;}try{this.main.startMoving().catch(()=>{});}catch(_){}}
  private runWindowAction(current:window.Window,action:WindowAction):void {
    try{
      if(action==='recover'){current.recover().then(()=>{if(this.main===current&&this.titleActive){this.scheduleTitleReassert();}}).catch(()=>{});}
      else if(action==='maximize_exit_immersive'){current.maximize(window.MaximizePresentation.EXIT_IMMERSIVE).then(()=>{if(this.main===current&&this.titleActive){this.scheduleTitleReassert();}}).catch(()=>{});}
      else if(action==='maximize_enter_immersive'){current.maximize(window.MaximizePresentation.ENTER_IMMERSIVE).then(()=>{if(this.main===current&&this.titleActive){this.scheduleTitleReassert();}}).catch(()=>{if(this.main===current){this.remoteImmersive=false;this.publishSnapshot();}});}
    }catch(_){if(action==='maximize_enter_immersive'){this.remoteImmersive=false;this.publishSnapshot();}}
  }
  // Blank title drag and double-click: plain window move/maximize only.
  toggleRemoteWindowSize():void {
    if(!this.main){return;}
    const current=this.main;
    let status:window.WindowStatusType=window.WindowStatusType.UNDEFINED;
    try{status=current.getWindowStatus();}catch(_){return;}
    this.remoteImmersive=false;
    this.publishSnapshot();
    this.runWindowAction(current,windowSizeToggleAction(status));
  }
  // Custom "全屏" text button: the only path into immersive remote fullscreen.
  toggleRemoteImmersive():void {
    if(!this.main){return;}
    const current=this.main;
    let status:window.WindowStatusType=window.WindowStatusType.UNDEFINED;
    try{status=current.getWindowStatus();}catch(_){return;}
    const action=immersiveToggleAction(status);
    this.remoteImmersive=action==='maximize_enter_immersive';
    this.publishSnapshot();
    this.runWindowAction(current,action);
  }
  // Control-center "退出全屏" leaves immersive mode and restores the header.
  exitRemoteImmersive():void {
    const current=this.main;
    if(!current){return;}
    this.remoteImmersive=false;
    this.publishSnapshot();
    let status:window.WindowStatusType=window.WindowStatusType.UNDEFINED;
    try{status=current.getWindowStatus();}catch(_){return;}
    if(status===window.WindowStatusType.FULL_SCREEN){this.runWindowAction(current,'recover');}
  }
  acquireVideoScreen():number{const id=++this.screenOwnerSerial;this.screenOwners.set(id,false);return id;}
  setVideoScreen(owner:number,active:boolean):void{if(!this.screenOwners.has(owner)||this.screenOwners.get(owner)===active){return;}this.screenOwners.set(owner,active);this.queueScreenPolicy();}
  releaseVideoScreen(owner:number):void{if(this.screenOwners.delete(owner)){this.queueScreenPolicy();}}
  setScreenForeground(value:boolean):void{if(this.screenForeground===value){return;}this.screenForeground=value;if(!value){this.screenOwners.forEach((_active:boolean,id:number)=>this.screenOwners.set(id,false));}this.queueScreenPolicy();}
  private queueScreenPolicy():void{
    const revision=++this.screenRevision;
    this.screenSerial=this.screenSerial.then(async()=>{const current=this.main;if(!current||revision!==this.screenRevision){return;}
      const wanted=this.screenForeground&&Array.from(this.screenOwners.values()).some((value:boolean)=>value);
      try{await current.setWindowKeepScreenOn(wanted);}catch(error){const code=(error as BusinessError).code||0;hilog.warn(0x0303,'UUP0UI','window_keep_screen_on_failed code=%{public}d',code);}
      // A later change is serialized after this call; it restores the newest state.
    }).catch(()=>{});
  }
  acquireTerminalSurface():number {const owner=++this.terminalSurfaceSerial;this.terminalSurfaceOwner=owner;this.refreshSystemBars();return owner;}
  releaseTerminalSurface(owner:number):void {if(owner===0||owner!==this.terminalSurfaceOwner){return;}this.terminalSurfaceOwner=0;this.refreshSystemBars();}
  setPanelSurface(value:boolean):void {if(this.panelSurface===value){return;}this.panelSurface=value;this.refreshSystemBars();}
  private color(resource:Resource):string {
    const manager=this.context?.resourceManager;if(!manager){throw new Error('window_context_unavailable');}
    return '#'+(manager.getColorSync(resource.id)>>>0).toString(16).padStart(8,'0');
  }
  private captionMode():ConfigurationConstant.ColorMode {
    const color=this.context?.resourceManager.getColorSync($r('app.color.ui_surface').id)??0xFFFFFFFF;
    const r=(color>>>16)&255,g=(color>>>8)&255,b=color&255;
    return r*299+g*587+b*114<128000?ConfigurationConstant.ColorMode.COLOR_MODE_DARK:ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT;
  }
  private async paintSystemBars(current:window.Window):Promise<void>{
    try{
      const background:string=this.terminalSurfaceOwner!==0?this.color($r('app.color.ui_terminal_background')):this.wantedRemote?(this.panelSurface?this.color($r('app.color.ui_surface')):'#FF03070D'):this.color($r('app.color.ui_background'));
      const foreground:string=this.terminalSurfaceOwner!==0?this.color($r('app.color.ui_terminal_text')):this.wantedRemote&&!this.panelSurface?'#FFF2F5FA':this.color($r('app.color.ui_text'));
      if(this.titleActive||this.homeChromeActive){try{current.setDecorButtonStyle({colorMode:this.captionMode()});}catch(_){}}
      current.setWindowBackgroundColor(background);
      await current.setWindowSystemBarProperties({statusBarColor:'#00000000',navigationBarColor:'#00000000',statusBarContentColor:foreground,navigationBarContentColor:foreground,enableStatusBarAnimation:false,enableNavigationBarAnimation:false});
    }catch(error){const code=(error as BusinessError).code||0;hilog.warn(0x0303,'UUP0UI','window_system_bar_colors_failed code=%{public}d',code);}
  }
  private async ensureLayoutFullScreen(current:window.Window):Promise<void>{
    try{await current.setWindowLayoutFullScreen(true);}catch(_){hilog.warn(0x0303,'UUP0UI','window_fullscreen_request_failed');}
  }
  refreshSystemBars():Promise<void>{
    this.serial=this.serial.then(async()=>{const current=this.main;if(current){this.readWindowSize();await this.ensureLayoutFullScreen(current);if(current!==this.main){return;}await this.paintSystemBars(current);this.publishSnapshot();}}).catch(()=>{});
    return this.serial;
  }
  applyRemote(remote:boolean,keepRemoteOrientation:boolean=false):Promise<void>{
    this.wantedRemote=remote;
    if(!remote){
      this.panelSurface=false;
      if(!keepRemoteOrientation){this.remoteOrientation=0;}
      if(this.remoteImmersive){this.exitRemoteImmersive();}
    }
    return this.queuePolicy();
  }
  private queuePolicy():Promise<void> {
    if(this.policyQueued){return this.serial;}this.policyQueued=true;
    this.serial=this.serial.then(async()=>{
      this.policyQueued=false;
      const current=this.main,run=this.generation;if(!current){return;}
      const direction=this.orientation();
      if(this.appliedOrientation!==direction){try{await current.setPreferredOrientation(direction);if(this.main===current&&run===this.generation){this.appliedOrientation=direction;}}catch(_){hilog.warn(0x0303,'UUP0UI','window_orientation_request_failed');}}
      if(run!==this.generation||current!==this.main){return;}
      await this.ensureLayoutFullScreen(current);
      if(run!==this.generation||current!==this.main){return;}
      try{await current.setWindowSystemBarEnable(this.wantedRemote&&this.phoneWindow()?[]:['status','navigation']);}catch(_){hilog.warn(0x0303,'UUP0UI','window_system_bars_request_failed');}
      if(run!==this.generation||current!==this.main){return;}
      await this.paintSystemBars(current);
      this.publishSnapshot();
    }).catch(()=>{this.policyQueued=false;});return this.serial;
  }
}
export const windowPolicy:WindowPolicy=new WindowPolicy(true);
