import { MainWindowChrome, MainWindowTitle } from './MainWindowChrome';
import { AppNavigation, PcNavigationLayout } from '../pc/AppNavigation';
import { deviceInfo, pasteboard } from '@kit.BasicServicesKit';
import { preferences } from '@kit.ArkData';
import { phoneLandscape, compactPhoneLayout } from './DeviceLayoutModel';
import { LibraryTabs, libraryScrollBottom } from './LibraryTabs';
import { libraryTabState } from './LibraryTabState';
import { AssistanceInvite, parseInviteLink } from './InviteLinkParser';
import { inviteInbox, TOKEN_ONLY_HINT } from './InviteInbox';
import { readLocalClipboardText } from './AdvancedClient';
import { client } from './AuthClient';
import { activeDataOwner } from './AccountDataScope';
import { AssistDevice, assistScope, assistDeviceId, readAssistDevices, encodeAssistDevices,
  recordAssist, editAssist, clearAssistHistory } from './AssistFavorites';
import { session } from './SessionClient';
import { RemoteRoute } from './RemoteRoute';
import { pcHost, ShareView, emptyShare } from '../pc/PcHostService';
import { sameAssistDeviceId } from '../pc/PcHostModel';
import { UiColor, UiFont, UiSpace, UiActionButton, UiSecondaryButton, UiNotice, UiPageScaffold } from './UiFoundation';
import { showUiThemeDialog } from './UiThemeDialog';
@Entry
@Component
struct Assistance {
  private chrome: MainWindowChrome = new MainWindowChrome();
  private offInvites:()=>void=()=>{};
  private pasteRevision:number=0;
  private confirming:boolean=false;
  onPageHide(): void { this.chrome.hide();this.offInvites();this.pasteRevision++;this.revealCode=false;this.copyMessage=''; }
  @State private partnerId:string='';
  @State private code:string='';
  @State private message:string='';
  private leaving:boolean=false;
  @State private sessionBlocked:boolean=false;
  @State private sessionClosing:boolean=false;
  private offSession:()=>void=()=>{};
  private offShare:()=>void=()=>{};
  private offAccount:()=>void=()=>{};
  @State private share:ShareView=emptyShare();
  @State private revealCode:boolean=false;
  @State private copyMessage:string='';
  @State private devices:AssistDevice[]=[];
  @State private favorites:boolean=false;
  @State private storageMessage:string='';
  private store?:preferences.Preferences;
  private scope:string='';
  private remarkDialog?:CustomDialogController;
  @StorageLink('uuWindowWidth') private windowWidth:number=0;
  @StorageLink('uuWindowHeight') private windowHeight:number=0;
  @StorageLink('uuSafeTop') private safeTop:number=12;
  @StorageLink('uuSafeBottom') private safeBottom:number=12;
  private floatingTabs():boolean{return !pcHost.supported&&this.windowWidth<=this.windowHeight;}
  private sideNavigation():boolean{return phoneLandscape(deviceInfo.deviceType,this.windowWidth,this.windowHeight);}
  private compact():boolean{return compactPhoneLayout(deviceInfo.deviceType,this.windowWidth,this.windowHeight,this.safeTop,this.safeBottom);}
  aboutToAppear():void {
    libraryTabState.selected='assistance';
    this.offAccount=client.monitor(()=>this.bindHistory());
    this.offSession=session.monitorState((blocked:boolean)=>{
      if(this.sessionClosing&&!blocked&&session.assistanceLeaveMessage){this.message=session.assistanceLeaveMessage;}
      this.sessionBlocked=blocked;this.sessionClosing=session.isClosing;
      if(!blocked){inviteInbox.present();}
    });
    if(pcHost.supported){
      this.offShare=pcHost.observe((value:ShareView)=>{
        if(!value.online||!value.assistance||!value.deviceId||value.deviceId!==this.share.deviceId||value.code!==this.share.code){
          this.revealCode=false;this.copyMessage='';
        }
        this.share=value;
      });
      pcHost.syncAccount();
    }
  }
  onPageShow():void {
    this.chrome.show();
    this.leaving=false;this.sessionClosing=session.isClosing;this.sessionBlocked=session.busy||session.isClosing;
    const accepted=inviteInbox.takeAccepted();
    if(accepted){this.fillInvite(accepted);}
    this.offInvites=inviteInbox.listen({
      context:this.getUIContext(),
      ready:()=>!this.leaving&&!this.confirming&&!this.sessionBlocked,
      accept:(invite:AssistanceInvite)=>this.fillInvite(invite)
    });
  }
  private fillInvite(invite:AssistanceInvite):void {
    this.pasteRevision++;
    inviteInbox.remember(invite);
    if(!invite.deviceId){this.message=TOKEN_ONLY_HINT;return;}
    this.partnerId=invite.deviceId;
    this.code=invite.verifyCode;
    this.message='已填写协助信息，请核对对方设备 ID 后再发起协助。';
  }
  private recognizeInvite(text:string,event?:PasteEvent):boolean {
    const invite=parseInviteLink(text);
    if(!invite&&!/https?:|设备\s*ID|验证码|协助码|网易\s*UU/i.test(text)){return false;}
    event?.preventDefault?.();
    if(invite){this.fillInvite(invite);}
    else{this.message='邀请格式无效，请检查链接或粘贴完整分享文本。';}
    return true;
  }
  private editPartner(value:string):void {
    this.pasteRevision++;
    // Input methods can insert a complete share without firing onPaste.
    if(!this.recognizeInvite(value)){this.partnerId=value;}
  }
  private async pasteInvite(result:PasteButtonOnClickResult):Promise<void> {
    if(result!==PasteButtonOnClickResult.SUCCESS){this.message='请在设备 ID 输入框中粘贴邀请。';return;}
    const revision=++this.pasteRevision;
    try {
      const text=await readLocalClipboardText();
      if(revision!==this.pasteRevision){return;}
      const invite=parseInviteLink(text);
      if(invite){this.fillInvite(invite);return;}
      this.message='未识别到邀请，请粘贴网易 UU 远程的链接或完整分享文本。';
    }catch(_){
      if(revision===this.pasteRevision){this.message='无法读取，请在设备 ID 输入框中粘贴邀请。';}
    }
  }
  private navigate(tab:string):void {
    if(tab==='assistance'){return;}
    if(tab==='share'){this.code='';this.leaving=false;session.clearAssistance();this.getUIContext().getRouter().replaceUrl({url:'pages/PcShare'}).catch(()=>{this.message='暂时无法切换页面，请重试。';});return;}
    this.code='';this.leaving=false;session.clearAssistance();libraryTabState.selected=tab==='account'?'account':'devices';
    this.getUIContext().getRouter().replaceUrl({url:'pages/Devices'}).catch(()=>{libraryTabState.selected='assistance';this.message='暂时无法切换页面，请重试。';});
  }
  onBackPress():boolean {this.navigate('devices');return true;}
  aboutToDisappear():void {
    this.offInvites();this.pasteRevision++;
    this.offSession();this.offShare();this.offAccount();this.remarkDialog?.close();
    this.scope='';this.devices=[];this.code='';this.revealCode=false;
    if(!this.leaving){session.clearAssistance();}
  }
  private activeScope():string {return assistScope(client.activeSlot(),activeDataOwner());}
  private bindHistory():void {
    const scope=this.activeScope();
    if(scope===this.scope){return;}
    this.pasteRevision++;
    this.remarkDialog?.close();this.scope=scope;this.devices=[];this.favorites=false;
    this.partnerId='';this.code='';this.message='';this.storageMessage='';this.store=undefined;
    if(!scope){return;}
    try{
      const store=preferences.getPreferencesSync(this.getUIContext().getHostContext()!,{name:'uu.assist.devices'});
      const raw=store.getSync(scope,'[]');
      if(typeof raw!=='string'){throw Error('invalid_history');}
      this.devices=readAssistDevices(raw);this.store=store;
    }catch(_){this.storageMessage='暂时无法读取本账号的协助记录。';}
  }
  private save(rows:AssistDevice[],scope:string):void {
    if(!scope||scope!==this.scope||scope!==this.activeScope()||!this.store){return;}
    try{
      this.store.putSync(scope,encodeAssistDevices(rows));this.devices=rows;this.storageMessage='';
      this.store.flush().catch(()=>{if(scope===this.scope){this.storageMessage='协助记录保存失败，请重试。';}});
    }catch(_){this.storageMessage='协助记录保存失败，请重试。';}
  }
  private editRemark(row:AssistDevice):void {
    const scope=this.scope;
    this.remarkDialog=new CustomDialogController({
      builder:AssistRemarkDialog({initial:row.remark,onSave:(value:string)=>{
        this.save(editAssist(this.devices,row.deviceId,'remark',value),scope);
      }}),customStyle:true,maskColor:UiColor.scrim
    });
    this.remarkDialog.open();
  }
  private remove(row:AssistDevice):void {
    const scope=this.scope;
    if(!this.favorites){this.save(editAssist(this.devices,row.deviceId,'forget'),scope);return;}
    showUiThemeDialog(this.getUIContext(),{title:'移除收藏设备？',message:'同时删除这台设备的备注和最近连接记录。',
      buttons:[{tone:'cancel',value:'取消',action:()=>{}},{tone:'danger',value:'移除',action:()=>{
        this.save(editAssist(this.devices,row.deviceId,'remove'),scope);
      }}]});
  }
  private fill(row:AssistDevice):void {
    this.pasteRevision++;
    this.partnerId=row.deviceId;this.code='';this.message='';
    try{this.getUIContext().getFocusController().requestFocus('assistanceCode');}catch(_){/* The page may be hiding. */}
  }
  private changeCode():void {
    const id=this.share.deviceId;
    showUiThemeDialog(this.getUIContext(),{title:'更换临时验证码？',message:'旧验证码将失效，请将新验证码提供给可信联系人。',buttons:[{tone:'cancel',value:'保留当前',action:()=>{}},{tone:'primary',value:'更换验证码',action:()=>{
      if(this.share.online&&this.share.assistance&&id&&id===this.share.deviceId){this.revealCode=false;this.copyMessage='';pcHost.resetCode();}
    }}]});
  }
  private async copyCode():Promise<void> {
    const value=pcHost.view;
    if(!pcHost.supported||!value.online||!value.assistance||!value.deviceId||!value.code){return;}
    try{
      const data=pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN,'设备 ID：'+value.deviceId+'\n临时验证码：'+value.code);
      const property=data.getProperty();property.shareOption=pasteboard.ShareOption.LOCALDEVICE;data.setProperty(property);
      await pasteboard.getSystemPasteboard().setData(data);
      this.copyMessage='已复制到本机剪贴板，请只分享给可信的人。';
    }catch(_){this.copyMessage='复制失败，请重试。';}
  }
  private connect():void {
    if(!client.view.loggedIn||session.busy||session.isClosing){this.message='请先登录，并结束当前远控会话。';return;}
    if(sameAssistDeviceId(this.partnerId,pcHost.view.deviceId)){this.message='不能向本机发起远程协助，避免循环控制。';return;}
    const scope=this.scope;
    const id=assistDeviceId(this.partnerId);
    this.pasteRevision++;
    this.confirming=true;
    const cancel=():void=>{this.confirming=false;inviteInbox.present();};
    showUiThemeDialog(this.getUIContext(),{title:'发起远程协助？',message:'确认对方已同意共享此电脑。连接后可以查看画面，并在对方授权后操作键鼠。',cancel:cancel,buttons:[{tone:'cancel',value:'取消',action:cancel},{tone:'primary',value:'发起协助',action:()=>{
      this.confirming=false;
      if(!client.view.loggedIn||scope!==this.activeScope()||session.busy||session.isClosing){return;}
      if(sameAssistDeviceId(this.partnerId,pcHost.view.deviceId)){this.message='不能向本机发起远程协助，避免循环控制。';return;}
      if(!session.prepareAssistance(id||this.partnerId,this.code,()=>{
        if(id){this.save(recordAssist(this.devices,id,Date.now()),scope);}
      })){this.message='请填写有效的设备 ID 和临时验证码。';return;}
      this.code='';this.message='';this.leaving=true;
      const params:RemoteRoute={deviceKey:'assistance',confirmed:true};
      this.getUIContext().getRouter().pushUrl({url:'pages/RemoteDesktop',params:params}).catch(()=>{this.leaving=false;session.clearAssistance();this.message='暂时无法打开远程桌面，请重试。';});
    }}]});
  }
  build() {
    Column() {
      MainWindowTitle({ chrome: this.chrome })
      this.pageBody()
    }.width('100%').height('100%').backgroundColor(UiColor.background)
      .ignoreLayoutSafeArea([LayoutSafeAreaType.SYSTEM], [LayoutSafeAreaEdge.TOP, LayoutSafeAreaEdge.BOTTOM])
      .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
  @Builder
  private pageBody() {
    Row({space:pcHost.supported?PcNavigationLayout.gap:(this.sideNavigation()?8:20)}) {
      if(!pcHost.supported&&this.sideNavigation()){LibraryTabs({selected:'assistance',vertical:true,onSelect:(tab:string)=>this.navigate(tab)})}
      if(pcHost.supported&&this.windowWidth>=PcNavigationLayout.wideAt){AppNavigation({selected:'assistance',wide:true,onSelect:(page:string)=>this.navigate(page)})}
    Column({space:this.floatingTabs()?0:(this.compact()?UiSpace.gapSm:UiSpace.pageInset)}) {
      if(pcHost.supported&&this.windowWidth<PcNavigationLayout.wideAt){AppNavigation({selected:'assistance',onSelect:(page:string)=>this.navigate(page)})}
      Text('远程协助').id('assistanceTitle').fontSize(this.compact()?UiFont.section:UiFont.title).fontWeight(FontWeight.Bold).fontColor(UiColor.text).width('100%')
      if(this.floatingTabs()){
        Stack({alignContent:Alignment.Bottom}){
          Column(){this.assistanceForm()}.width('100%').height('100%')
          LibraryTabs({selected:'assistance',floating:true,onSelect:(tab:string)=>this.navigate(tab)})
        }.layoutWeight(1).width('100%').margin({top:UiSpace.pageInset})
      }else{
        this.assistanceForm()
        if(!pcHost.supported&&!this.sideNavigation()){
          Row(){LibraryTabs({selected:'assistance',floating:false,onSelect:(tab:string)=>this.navigate(tab)})}.width('100%')
        }
      }
    }.layoutWeight(1).height('100%')
    }.width('100%').layoutWeight(1).alignItems(VerticalAlign.Top)
      .padding(pcHost.supported?PcNavigationLayout.padding(this.safeTop,this.safeBottom):UiPageScaffold.padding(this.safeTop,this.safeBottom,
      this.compact()?UiSpace.compactPage:UiSpace.page,this.compact()?4:UiSpace.gap,this.floatingTabs()?0:(this.compact()?2:4))).backgroundColor(UiColor.background)
  }
  @Builder
  private localDevice() {
    Column({space:UiSpace.gap}) {
      Row({space:UiSpace.gapSm}){
        Text('本设备').fontSize(UiFont.heading).fontWeight(FontWeight.Bold).fontColor(UiColor.text)
        Text('允许他人远程协助').fontSize(UiFont.body).fontColor(UiColor.text).textAlign(TextAlign.End).layoutWeight(1)
        Toggle({type:ToggleType.Switch,isOn:this.share.assistance})
          .enabled(this.share.online===true&&this.share.deviceId.length>0).accessibilityText('允许他人远程协助')
          .onChange((value:boolean)=>{
            if(this.share.online&&this.share.deviceId.length>0&&value!==this.share.assistance){pcHost.setAssistance(value);}
          })
      }.width('100%').constraintSize({minHeight:48}).alignItems(VerticalAlign.Center)
      Divider().color(UiColor.divider)
      if(this.share.assistanceMessage){UiNotice({text:this.share.assistanceMessage,tone:'error'})}
      if(!this.share.online||!this.share.deviceId){
        Text('请先在「共享此电脑」中开启被控服务。').fontSize(UiFont.body).fontColor(UiColor.secondary)
      }else if(this.share.assistance){
        Row({space:UiSpace.gap}){
          Column({space:UiSpace.gapSm}){
            Text('本设备 ID').fontSize(UiFont.caption).fontColor(UiColor.secondary)
            Text(this.share.deviceId).fontSize(UiFont.titleSm).fontWeight(FontWeight.Bold).fontColor(UiColor.text).wordBreak(WordBreak.BREAK_ALL)
          }.layoutWeight(1).alignItems(HorizontalAlign.Start)
          Column({space:UiSpace.gapSm}){
            Text('临时验证码').fontSize(UiFont.caption).fontColor(UiColor.secondary)
            Text(!this.share.code?'生成中…':this.revealCode?this.share.code:'••••••••')
              .fontSize(UiFont.titleSm).fontWeight(FontWeight.Bold).fontColor(UiColor.text).wordBreak(WordBreak.BREAK_ALL)
          }.layoutWeight(1).alignItems(HorizontalAlign.Start)
        }.width('100%')
        Row({space:UiSpace.gapSm}){
          UiSecondaryButton({label:this.revealCode?'隐藏验证码':'显示验证码',available:!!this.share.code,onAction:()=>{this.revealCode=!this.revealCode;}}).id('pcRevealCode').layoutWeight(1)
          UiSecondaryButton({label:'更换验证码',onAction:()=>this.changeCode()}).id('pcResetCode').layoutWeight(1)
          UiActionButton({label:'复制并分享',available:!!this.share.code,onAction:()=>this.copyCode()}).id('pcCopyCode').layoutWeight(1)
        }.width('100%')
        Text(this.copyMessage||'下次共享时将自动开启。仅向可信的人提供设备 ID 和临时验证码。').fontSize(UiFont.caption).fontColor(UiColor.secondary)
      }else{
        Text('开启后，可向可信的人提供临时验证码。').fontSize(UiFont.body).fontColor(UiColor.secondary)
      }
    }.width('100%').padding(UiSpace.panel).alignItems(HorizontalAlign.Start).backgroundColor(UiColor.surface).borderRadius(UiSpace.radius)
  }
  @Builder
  private deviceChip(row:AssistDevice) {
    Row(){
      Button(row.starred?'★':'☆',{type:ButtonType.Normal}).fontSize(UiFont.titleSm).width(40).height(44)
        .backgroundColor(Color.Transparent).fontColor(row.starred?'#E5B100':UiColor.secondary)
        .accessibilityText(row.starred?'取消收藏':'收藏').onClick(()=>this.save(editAssist(this.devices,row.deviceId,'star'),this.scope))
      Button({type:ButtonType.Normal}){
        Text(row.remark||row.deviceId).fontSize(UiFont.bodySm).fontColor(UiColor.text).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
      }.backgroundColor(Color.Transparent).height(44).layoutWeight(1).padding(0)
        .accessibilityText('填入设备 ID '+(row.remark||row.deviceId)).onClick(()=>this.fill(row))
      Button('备注',{type:ButtonType.Normal}).fontSize(UiFont.caption).fontColor(UiColor.primary).backgroundColor(Color.Transparent)
        .height(44).padding(UiSpace.gapSm).accessibilityText(row.remark?'编辑备注':'添加备注').onClick(()=>this.editRemark(row))
      Button('×',{type:ButtonType.Normal}).fontSize(UiFont.section).fontColor(UiColor.secondary).backgroundColor(Color.Transparent)
        .width(40).height(44).accessibilityText(this.favorites?'移除收藏设备':'移除最近记录').onClick(()=>this.remove(row))
    }.width(this.windowWidth>=640?'48%':'100%').margin({bottom:UiSpace.gapSm})
      .backgroundColor(UiColor.neutralSoft).borderRadius(UiSpace.controlRadius)
  }
  private visibleDevices():AssistDevice[] {
    return this.devices.filter((row:AssistDevice)=>this.favorites?row.starred:row.lastUsedAt>0);
  }
  @Builder
  private historyTab(label:string,starred:boolean) {
    Button(label,{type:ButtonType.Normal}).fontSize(UiFont.bodySm).height(44).padding(UiSpace.gapSm)
      .fontColor(this.favorites===starred?UiColor.primary:UiColor.secondary)
      .backgroundColor(this.favorites===starred?UiColor.primarySoft:Color.Transparent).borderRadius(UiSpace.controlRadius)
      .accessibilityText(label+(this.favorites===starred?'，已选中':'')).onClick(()=>{this.favorites=starred;})
  }
  @Builder
  private history() {
    Column({space:UiSpace.gapSm}){
      Row(){
        this.historyTab('最近连接',false)
        this.historyTab('收藏设备',true)
        Blank()
        if(!this.favorites&&this.visibleDevices().length>0){
          Button('清除记录',{type:ButtonType.Normal}).fontSize(UiFont.caption).height(44).padding(UiSpace.gapSm)
            .backgroundColor(Color.Transparent).fontColor(UiColor.primary).accessibilityText('清除最近记录，保留收藏')
            .onClick(()=>this.save(clearAssistHistory(this.devices),this.scope))
        }
      }.width('100%')
      if(this.storageMessage){UiNotice({text:this.storageMessage,tone:'error'})}
      if(this.visibleDevices().length===0){
        Text(this.favorites?'点击最近连接中的星标，即可收藏设备。':'连接成功后，设备会显示在这里。')
          .fontSize(UiFont.bodySm).fontColor(UiColor.secondary).width('100%')
      }else{
        Flex({wrap:FlexWrap.Wrap,justifyContent:FlexAlign.SpaceBetween}){
          ForEach(this.visibleDevices(),(row:AssistDevice)=>{
            this.deviceChip(row)
          },(row:AssistDevice)=>row.deviceId+':'+row.starred+':'+row.remark)
        }.width('100%')
      }
    }.width('100%')
  }
  @Builder
  private assistanceForm() {
    Scroll(){
      Column({space:this.compact()?UiSpace.gapSm:UiSpace.card}) {
        if(pcHost.supported){this.localDevice()}
        Column({space:this.compact()?UiSpace.gapSm:UiSpace.gap}){
          Text('远控伙伴设备').fontSize(UiFont.heading).fontWeight(FontWeight.Bold).fontColor(UiColor.text).width('100%')
          Row({space:UiSpace.gap}){
            Text('粘贴邀请链接或分享文本').fontSize(UiFont.bodySm).fontColor(UiColor.secondary).layoutWeight(1)
            PasteButton({icon:PasteIconStyle.LINES,text:PasteDescription.PASTE,buttonType:ButtonType.Capsule})
              .onClick((_event:ClickEvent,result:PasteButtonOnClickResult)=>{this.pasteInvite(result);})
              .id('assistancePasteInvite')
          }.width('100%')
          TextInput({text:this.partnerId,placeholder:'对方设备 ID'}).enableAutoFill(false).height(this.compact()?44:undefined).fontColor(UiColor.text).placeholderColor(UiColor.secondary).caretColor(UiColor.primary).backgroundColor(UiColor.neutralSoft).maxLength(256).onChange((value:string)=>this.editPartner(value)).id('assistancePartnerId').accessibilityText('对方设备 ID')
            .onPaste((text:string,event:PasteEvent)=>{this.recognizeInvite(text,event);})
          TextInput({text:this.code,placeholder:'临时验证码（明文显示）'}).enableAutoFill(false).height(this.compact()?44:undefined).fontColor(UiColor.text).placeholderColor(UiColor.secondary).caretColor(UiColor.primary).backgroundColor(UiColor.neutralSoft).type(InputType.Normal).maxLength(1024).onChange((value:string)=>{this.pasteRevision++;this.code=value;}).id('assistanceCode').accessibilityText('临时验证码')
          if(this.sessionClosing){UiNotice({text:'正在断开连接，完成后即可再次协助。'})}
          else if(this.message){UiNotice({text:this.message})}
          UiActionButton({label:'发起远程协助',available:this.partnerId.trim().length>0&&this.code.trim().length>0&&!this.sessionBlocked,onAction:()=>this.connect()}).id('assistanceConnect')
          Text('验证码仅用于本次连接，不会保存。请只协助你认识且已同意的人。').fontSize(this.compact()?UiFont.captionSm:UiFont.caption).fontColor(UiColor.secondary).width('100%')
          Divider().color(UiColor.divider)
          this.history()
        }.width('100%').padding(this.compact()?UiSpace.gap:UiSpace.panel).backgroundColor(UiColor.surface).borderRadius(UiSpace.radius)
      }.width('100%').constraintSize(UiPageScaffold.content(760)).padding({bottom:libraryScrollBottom(this.floatingTabs(),UiSpace.panel)}).alignItems(HorizontalAlign.Start)
    }.id('assistanceFormScroll').layoutWeight(1).width('100%').align(Alignment.TopStart).scrollBar(BarState.Off)
  }
}

@CustomDialog
struct AssistRemarkDialog {
  controller?:CustomDialogController;
  initial:string='';
  onSave:(value:string)=>void=()=>{};
  @State private draft:string='';
  aboutToAppear():void {this.draft=this.initial;}
  build() {
    Column({space:UiSpace.gap}){
      Text(this.initial?'编辑备注':'添加备注').fontSize(UiFont.heading).fontWeight(FontWeight.Bold).fontColor(UiColor.text).width('100%')
      TextInput({text:this.draft,placeholder:'最多 32 个字符'}).maxLength(32).fontColor(UiColor.text).accessibilityText('设备备注')
        .backgroundColor(UiColor.neutralSoft).placeholderColor(UiColor.secondary).onChange((value:string)=>{this.draft=value;})
      Row({space:UiSpace.gapSm}){
        UiSecondaryButton({label:'取消',onAction:():void=>{this.controller?.close();}}).layoutWeight(1)
        UiActionButton({label:'保存',onAction:()=>{this.onSave(this.draft);this.controller?.close();}}).layoutWeight(1)
      }.width('100%')
    }.width('90%').constraintSize({maxWidth:420}).padding(UiSpace.card).backgroundColor(UiColor.surface).borderRadius(UiSpace.sheetRadius)
  }
}
