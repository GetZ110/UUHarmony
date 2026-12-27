import { UiColor, UiFont, UiSpace, UiActionButton, UiSecondaryButton, UiSegmentControl } from './UiFoundation';
import { showUiThemeDialog } from './UiThemeDialog';
import { client, AuthClient, AuthView, emptyView } from './AuthClient';
import { accounts } from './AccountRegistry';
import { takeLoginSlot } from './AccountIntent';
import { MainWindowChrome, MainWindowTitle } from './MainWindowChrome';
import { deviceInfo } from '@kit.BasicServicesKit';
import { smsPhoneDigits, smsPhoneValid, smsCodeDigits, smsEntryVisible, smsCodeEntryVisible, smsBusy, smsCooldownSec, smsSendEnabled, smsSubmitEnabled, smsSendLabel, smsSendShortLabel, smsStatusTone, smsDeadline } from './SmsLoginModel';

@Entry
@Component
struct Index {
  private chrome: MainWindowChrome = new MainWindowChrome();
  private phone:boolean=deviceInfo.deviceType==='phone';
  @State private view:AuthView=emptyView();
  @State private qrSelected:boolean=false;
  @State private smsSessionExpired:boolean=false;
  @State private smsPhone:string='';
  @State private smsCode:string='';
  @State private smsCooldownUntilMs:number=0;
  @State private smsCodeDeadlineMs:number=0;
  @State private smsDevicesPending:boolean=false;
  @State private smsPhoneFocused:boolean=false;
  @State private smsCodeFocused:boolean=false;
  @State private nowMs:number=Date.now();
  @StorageLink('uuSafeTop') private safeTop:number=12;
  @StorageLink('uuSafeBottom') private safeBottom:number=12;
  private leaving:boolean=false;
  @State private restored:boolean=false;
  private loginChecked:boolean=false;
  private loginChecking:boolean=false;
  private loginTarget:number=-1;
  private loginPending:boolean=false;
  private directed:AuthClient|undefined=undefined;
  private scroller:Scroller=new Scroller();
  private visible:boolean=false;
  private timer:number=-1;
  private stopObserving:()=>void=()=>{};
  aboutToAppear():void {
    this.visible=true;this.restored=false;this.loginChecked=false;this.loginChecking=false;
    this.loginTarget=takeLoginSlot();
    this.loginPending=this.loginTarget>=0;
    // A directed add-account login drives the target AuthClient directly and never
    // activates it, so the account that is sharing or waiting keeps ownership.
    this.directed=this.loginTarget>=0?client.slotClient(this.loginTarget):undefined;
    if(this.directed){this.stopObserving=client.observeLogin(this.directed,(v:AuthView)=>{this.handleView(v);});}
    else{this.stopObserving=client.observe((v:AuthView)=>{this.handleView(v);});}
    this.boot();this.timer=setInterval(()=>{this.nowMs=Date.now();},1000);
  }
  private handleView(v:AuthView):void{
    const expiredDuringConfirmation=this.smsDevicesPending&&!v.loggedIn&&v.state==='expired';
    this.view=v;this.syncSmsTimers(v);this.smsDevicesPending=this.loginClient().smsLoginNeedsDevices();
    if(v.suspended||v.state==='storage_error'){this.qrSelected=false;this.clearSmsInputs();return;}
    if(v.loggedIn){this.clearSmsInputs();}else if(v.authMode!=='sms'){this.smsCode='';}
    if(expiredDuringConfirmation&&this.visible&&!this.leaving){
      this.smsSessionExpired=true;
      this.loginClient().smsBegin();
    }
    if(v.loggedIn&&this.visible&&!this.smsDevicesPending){if(this.loginPending){this.finishLogin();}else if(this.restored){this.toDevices();}}
  }
  private loginClient():AuthClient{return this.directed?this.directed:client.slotClient(client.activeSlot());}
  private async boot():Promise<void>{
    if(this.directed){await this.directed.boot();}else{await accounts.bootAll();}
    if(!this.visible||this.leaving){return;}
    if(!this.directed){accounts.activateDefault();}
    this.restored=true;
    const target=this.loginClient();
    await target.resume();
    if(this.visible&&!this.leaving){this.handleView(target.view);}
  }
  // ArkTS strings cannot be zeroized; the UI only drops its references as early as it can.
  private clearSmsInputs():void {this.smsPhone='';this.smsCode='';}
  private closeLogin():void {
    if(!this.visible){return;}
    this.visible=false;
    this.clearSmsInputs();
    const target=this.loginClient();
    if(!this.leaving&&!target.view.loggedIn&&target.view.state!=='storage_error'){
      if(this.qrSelected||target.view.canResume){target.cancel();}
      else if(target.view.authMode==='sms'){target.smsCancel();}
    }
    this.qrSelected=false;
  }
  aboutToDisappear():void {this.closeLogin();this.loginPending=false;this.stopObserving();if(this.timer>=0){clearInterval(this.timer);this.timer=-1;}}
  onPageShow():void{
    this.chrome.show();
    if(!this.visible){this.visible=true;this.restored=false;this.boot();}
  }
  private async finishLogin():Promise<void>{
    if(!this.loginPending){return;}
    const signedIn=this.directed?this.directed.view.loggedIn:client.view.loggedIn;
    if(this.leaving||!this.restored||this.loginChecked||this.loginChecking||!this.visible||!signedIn||this.loginClient().smsLoginNeedsDevices()){return;}
    this.loginChecking=true;
    try {
      const slot=this.directed?this.loginTarget:client.activeSlot();
      const result=await accounts.completeLogin(slot);
      if(!this.visible||this.leaving){return;}
      if(result==='duplicate'){
        await accounts.logout(slot);
        if(!this.directed){const remaining=accounts.loggedSlots();if(remaining.length>0){client.activate(remaining[0]);}}
        this.loginPending=false;
        this.loginChecked=true;this.toDevices();
        return;
      }
      // Directed add-account success keeps the original account active; the newly
      // logged-in slot is available in My without taking over the current share.
      this.loginPending=false;
      this.loginChecked=true;
      this.toDevices();
    } finally {
      this.loginChecking=false;
    }
  }
  onPageHide():void{this.chrome.hide();this.closeLogin();}
  private toDevices():void {
    if(!this.visible||this.leaving){return;}
    if(this.loginTarget>=0){this.leaving=true;this.getUIContext().getRouter().back();return;}
    if(!client.view.loggedIn){return;}
    this.leaving=true;
    this.getUIContext().getRouter().replaceUrl({url:'pages/Devices'}).catch(()=>{this.leaving=false;this.loginChecked=false;});
  }
  onBackPress():boolean {
    if(this.loginTarget<0){return false;}
    this.cancelAddition();
    return true;
  }
  private async cancelAddition():Promise<void> {
    if(this.leaving||this.loginTarget<0){return;}
    this.leaving=true;
    this.loginPending=false;
    this.clearSmsInputs();
    const target=this.loginClient();
    if(this.restored&&target.view.state!=='storage_error'){
      const pendingConfirmation=target.smsLoginNeedsDevices();
      if(!target.view.loggedIn||pendingConfirmation){
        if(!this.qrSelected&&target.view.authMode==='sms'){await target.smsCancel();}else{await target.cancel();}
        if(target.view.loggedIn){await accounts.logout(target.slot);}
      }
    }
    // The original active account was never changed, so it remains current.
    if(this.visible){this.getUIContext().getRouter().back();}
  }
  private refreshQr():void{if(this.view.canResume){showUiThemeDialog(this.getUIContext(),{title:'刷新登录二维码？',message:'会替换当前未过期二维码，请勿在官方UU中继续确认旧二维码。',buttons:[{tone:'cancel',value:'保留当前',action:()=>{}},{tone:'primary',value:'刷新',action:()=>this.newQr()}]});}else{this.newQr();}}
  private async newQr():Promise<void>{
    if(!this.visible||this.leaving||!this.qrSelected||this.view.loggedIn){return;}
    this.loginPending=true;
    await this.loginClient().start('begin');
  }
  // Deadlines come from the auth snapshot; the local tick only renders the countdown.
  private syncSmsTimers(v:AuthView):void {
    const now:number=Date.now();
    this.nowMs=now;
    this.smsCooldownUntilMs=smsDeadline(now,v.smsRetryAfterSec||0);
    this.smsCodeDeadlineMs=smsDeadline(now,v.smsCodeExpiresInSec||0);
  }
  private smsReady():boolean {
    return this.restored&&!this.qrSelected&&this.view.authMode==='sms'&&this.view.smsSupported&&!this.view.suspended&&!this.view.loggedIn;
  }
  private cooldownSec():number {return smsCooldownSec(this.smsCooldownUntilMs,this.nowMs);}
  private codeLeftSec():number {return smsCooldownSec(this.smsCodeDeadlineMs,this.nowMs);}
  private smsBusyNow():boolean {return smsBusy(this.view.smsState);}
  private canSendSms():boolean {return this.smsReady()&&smsSendEnabled(this.view.smsState,this.smsPhone,this.cooldownSec());}
  private canSubmitSms():boolean {return this.smsReady()&&smsSubmitEnabled(this.view.smsState,this.smsCode,this.codeLeftSec());}
  private async sendSmsCode():Promise<void> {
    if(!this.canSendSms()){return;}
    this.smsSessionExpired=false;
    this.smsCode='';
    await this.loginClient().smsSend(this.smsPhone);
    if(this.view.smsState==='awaiting_code'){
      setTimeout(()=>{if(this.visible&&this.smsReady()&&this.view.smsState==='awaiting_code'){this.getUIContext().getFocusController().requestFocus('smsCode');}},60);
    }
  }
  private async submitSmsCode():Promise<void> {
    if(!this.canSubmitSms()){return;}
    this.loginPending=true;
    const code:string=this.smsCode;
    const confirmed:boolean=await this.loginClient().smsSubmit(code);
    this.smsCode='';
    this.smsDevicesPending=this.loginClient().smsLoginNeedsDevices();
    if(confirmed){this.finishLogin();}
  }
  private async switchToQr():Promise<void> {
    if(!this.visible||this.leaving||this.qrSelected||!this.restored||this.view.loggedIn||this.view.suspended||this.smsBusyNow()){return;}
    this.smsSessionExpired=false;
    this.clearSmsInputs();
    this.qrSelected=true;
    await this.newQr();
  }
  private async switchToSms():Promise<void> {
    if(!this.qrSelected||this.view.loggedIn){return;}
    this.qrSelected=false;
    this.loginPending=this.loginTarget>=0;
    await this.loginClient().smsBegin();
  }
  private async logoutPending():Promise<void>{
    await accounts.logout(this.loginClient().slot);
    if(this.visible&&!this.leaving&&this.view.state!=='storage_error'){await this.loginClient().resume();}
  }
  private async retrySmsDevices():Promise<void> {this.loginPending=true;const loaded:boolean=await this.loginClient().smsRetryDevices();this.smsDevicesPending=this.loginClient().smsLoginNeedsDevices();if(loaded){this.finishLogin();}}
  private primaryLabel():string {
    if(this.view.state==='storage_error'){return '重试恢复登录';}
    if(this.view.pending){return this.view.qr.length>0||this.view.state==='scanned'?'正在检查授权…':'正在获取二维码…';}
    if(this.view.state==='scanned'){return '检查确认结果';}
    if(this.view.canResume){return this.view.suspended?'继续登录':'检查授权结果';}
    return this.view.qr.length>0?'重新获取二维码':'获取登录二维码';
  }
  private primaryAction():void {
    if(this.view.state==='storage_error'){this.loginClient().resume();}
    else if(this.qrSelected&&this.view.canResume){this.loginClient().resume(true);}
    else if(this.qrSelected){this.refreshQr();}
  }
  private confirmResetLogin():void {
    showUiThemeDialog(this.getUIContext(),{title:'清除旧登录',message:'本机保存的登录凭据或设备身份已无法恢复。清除后需要重新扫码或短信登录，云端账号数据不受影响。',buttons:[{tone:'cancel',value:'取消',action:()=>{}},{tone:'danger',value:'清除并重新登录',action:()=>{this.resetLogin();}}]});
  }
  private async resetLogin():Promise<void>{this.loginPending=false;await accounts.resetLocalLogin(this.loginClient().slot);}
  build() {
    Column() {
      MainWindowTitle({ chrome: this.chrome })
      this.pageBody()
    }.width('100%').height('100%').backgroundColor(UiColor.background)
      .ignoreLayoutSafeArea([LayoutSafeAreaType.SYSTEM],[LayoutSafeAreaEdge.TOP,LayoutSafeAreaEdge.BOTTOM])
      .expandSafeArea([SafeAreaType.SYSTEM],[SafeAreaEdge.TOP,SafeAreaEdge.BOTTOM])
  }
  @Builder
  private pageBody() {
    Scroll(this.scroller){
      Column({space:UiSpace.panel}){
        Row({space:UiSpace.gap}){
          Text('UH').fontColor(UiColor.onPrimary).fontWeight(FontWeight.Bold).fontSize(UiFont.section).width(46).height(46)
            .textAlign(TextAlign.Center).backgroundColor(UiColor.primary).borderRadius(UiSpace.buttonRadius)
          Column({space:3}){
            Text('UUHarmony').fontSize(UiFont.section).fontWeight(FontWeight.Bold).fontColor(UiColor.text).width('100%')
            Text('UU远控 · 非官方客户端').fontSize(UiFont.captionSm).fontColor(UiColor.secondary).width('100%')
          }.layoutWeight(1)
        }.width('100%')
        Row({space:UiSpace.gapSm}){
          Text(this.loginTarget>=0?'登录另一个账号':'登录账号').fontSize(UiFont.titleSm).fontWeight(FontWeight.Bold)
            .fontColor(UiColor.text).layoutWeight(1)
          if(this.loginTarget>=0){
            Button('取消添加').id('cancelAddAccount').height(44).fontColor(UiColor.primary)
              .backgroundColor(Color.Transparent).accessibilityText('取消添加，返回我的').onClick(()=>{this.cancelAddition();})
          }
        }.width('100%')
        Column({space:UiSpace.gap}){
          if(this.smsDevicesPending){
            Text('正在确认自有设备').fontSize(UiFont.heading).fontWeight(FontWeight.Medium).fontColor(UiColor.text).width('100%')
            Text('账号已登录，但还没取到本账号最新的设备列表，本次登录尚未完成。').fontSize(UiFont.caption).fontColor(UiColor.secondary).lineHeight(19).width('100%')
            Text(this.view.message).id('smsDeviceStatus').fontSize(UiFont.body).fontColor(UiColor.text).textAlign(TextAlign.Center).lineHeight(24).width('100%')
            UiActionButton({label:'重试加载设备列表',available:!this.view.pending,onAction:()=>{this.retrySmsDevices();}}).id('smsRetryDevices')
            UiSecondaryButton({label:'退出登录',danger:true,available:!this.view.pending,onAction:()=>{this.logoutPending();}}).id('smsPendingLogout')
          }else if(this.view.state==='storage_error'){
            Text(this.view.message).fontSize(UiFont.body).fontColor(UiColor.error).width('100%')
            UiActionButton({label:this.primaryLabel(),onAction:()=>this.primaryAction()}).id('loginRecovery')
            UiSecondaryButton({label:'清除旧登录并重新登录',danger:true,onAction:()=>this.confirmResetLogin()}).id('loginReset')
          }else if(!this.view.loggedIn){
            if(this.view.state==='starting'||smsEntryVisible(this.view.smsSupported,this.view.loggedIn)){
              UiSegmentControl({keys:['sms','qr'],labels:['验证码登录','扫码登录'],selectedKey:this.qrSelected?'qr':'sms',
                segmentId:'loginMethod',itemIdPrefix:'loginMethod_',
                available:this.qrSelected||(this.restored&&!this.view.suspended&&!this.smsBusyNow()),
                onSelect:(key:string)=>{if(key==='qr'){this.switchToQr();}else{this.switchToSms();}}})
            }
            if(this.qrSelected){
              this.qrForm()
            }else if(this.view.state==='starting'||this.view.smsSupported){
              this.smsForm()
            }else{
              Text('当前版本暂不支持验证码登录').fontSize(UiFont.body).fontColor(UiColor.secondary)
              UiActionButton({label:'扫码登录',onAction:()=>{this.switchToQr();}}).id('loginQrFallback')
            }
          }else{
            Text(this.view.message).fontSize(UiFont.body).fontColor(UiColor.text)
          }
        }.padding(UiSpace.panel).width('100%').backgroundColor(UiColor.surface).borderRadius(UiSpace.radius)
      }.padding({left:UiSpace.pageInset,right:UiSpace.pageInset,top:UiSpace.panel,bottom:UiSpace.card}).width('100%').constraintSize({maxWidth:560})
    }.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Off)
      .padding({top:this.safeTop,bottom:this.safeBottom})
  }

  @Builder
  smsForm(){
    Row({space:8}){
      Text('+86').fontSize(UiFont.body).fontColor(UiColor.secondary).width(34)
      TextInput({placeholder:'11 位手机号',text:this.smsPhone}).id('smsPhone').type(InputType.PhoneNumber).maxLength(11)
        .layoutWeight(1).height(48).backgroundColor(UiColor.neutralSoft).borderRadius(UiSpace.controlRadius).enabled(!this.smsBusyNow())
        .borderWidth(1).borderColor(this.smsPhoneFocused?UiColor.primary:UiColor.neutralSoft)
        .onFocus(()=>{this.smsPhoneFocused=true;}).onBlur(()=>{this.smsPhoneFocused=false;})
        .onChange((value:string)=>{this.smsPhone=smsPhoneDigits(value);})
    }.width('100%')
    if(this.smsPhone.length>0&&!smsPhoneValid(this.smsPhone)){
      Text('请输入 11 位手机号').fontSize(UiFont.caption).fontColor(UiColor.warning).width('100%')
    }
    Row({space:8}){
      TextInput({placeholder:'短信验证码',text:this.smsCode}).id('smsCode').type(InputType.Number).maxLength(8)
        .layoutWeight(1).height(48).backgroundColor(UiColor.neutralSoft).borderRadius(UiSpace.controlRadius)
        .enabled(this.smsReady()&&this.view.smsMaskedPhone.length>0&&!this.smsBusyNow())
        .borderWidth(1).borderColor(this.smsCodeFocused?UiColor.primary:UiColor.neutralSoft)
        .onFocus(()=>{this.smsCodeFocused=true;this.scroller.scrollEdge(Edge.Bottom);}).onBlur(()=>{this.smsCodeFocused=false;})
        .onChange((value:string)=>{this.smsCode=smsCodeDigits(value);})
      Button({type:ButtonType.Normal}){
        Text(smsSendShortLabel(this.cooldownSec())).fontSize(UiFont.bodySm).fontWeight(FontWeight.Medium)
          .fontColor(this.canSendSms()?UiColor.primary:UiColor.secondary)
      }.id('smsSendCode').height(48).constraintSize({minWidth:88}).padding({left:10,right:10}).backgroundColor(UiColor.neutralSoft).borderRadius(UiSpace.controlRadius)
        .enabled(this.canSendSms()).accessibilityText(smsSendLabel(this.cooldownSec())).onClick(()=>{this.sendSmsCode();})
    }.width('100%')
    if(this.view.smsMaskedPhone.length>0&&this.smsCodeDeadlineMs>0&&!this.smsBusyNow()){
      if(smsCodeEntryVisible(this.codeLeftSec())){
        Text('验证码已发送至 '+this.view.smsMaskedPhone+'，剩余 '+this.codeLeftSec()+' 秒').fontSize(UiFont.caption).fontColor(UiColor.secondary).width('100%')
      }else if(this.view.smsState!=='expired'){
        Text('验证码已过期，请重新获取').fontSize(UiFont.caption).fontColor(UiColor.warning).width('100%')
      }
    }
    UiActionButton({label:this.view.smsState==='verifying'?'正在登录…':'登录',available:this.canSubmitSms(),onAction:()=>{this.submitSmsCode();}}).id('smsSubmitCode')
    if(this.smsSessionExpired){
      Text('确认设备时登录已失效，请重新获取验证码。').fontSize(UiFont.bodySm).fontColor(UiColor.warning).width('100%')
    }
    if(this.view.smsMessage.length>0&&this.view.smsState!=='idle'&&this.view.smsState!=='awaiting_code'){
      Text(this.view.smsMessage).id('smsStatus').fontSize(UiFont.body)
        .fontColor(smsStatusTone(this.view.smsState)==='error'?UiColor.error:smsStatusTone(this.view.smsState)==='warning'?UiColor.warning:UiColor.text)
        .backgroundColor(smsStatusTone(this.view.smsState)==='error'?UiColor.errorSoft:smsStatusTone(this.view.smsState)==='warning'?UiColor.warningSoft:Color.Transparent)
        .padding(this.smsBusyNow()?0:UiSpace.gap).borderRadius(UiSpace.buttonRadius).textAlign(TextAlign.Center).lineHeight(24).width('100%')
    }
    Text('登录由 UU 账号服务完成。手机号和验证码仅用于本次登录，不保存、不写日志。请勿向他人分享验证码。')
      .fontSize(UiFont.caption).fontColor(UiColor.secondary).lineHeight(19).width('100%')
  }

  @Builder
  qrForm(){
    if(this.view.qr.length>0){
      Column(){
        QRCode(this.view.qr).id('authQrCode').width('100%').aspectRatio(1).constraintSize({maxWidth:236,maxHeight:236})
          .color('#152039').backgroundColor('#FFFFFF')
      }.padding(14).width('100%').constraintSize({maxWidth:264}).backgroundColor('#FFFFFF').borderRadius(UiSpace.radius)
      if(this.view.canResume){
        Text('二维码剩余 '+smsCooldownSec(this.view.qrExpiresAtMs,this.nowMs)+' 秒').fontSize(UiFont.caption).fontColor(UiColor.secondary)
      }
    }else if(this.view.pending){
      LoadingProgress().width(32).height(32).color(UiColor.primary)
    }
    Text(this.view.authMode==='sms'?'正在获取二维码…':this.view.message).id('authStatus').fontSize(UiFont.body)
      .fontColor(UiColor.text).textAlign(TextAlign.Center).lineHeight(24).width('100%')
    if(!this.view.canResume||(!this.view.pending&&this.view.state!=='waiting_scan'&&this.view.state!=='scanned')){
      UiActionButton({label:this.primaryLabel(),available:!this.view.pending,onAction:()=>this.primaryAction()}).id('loginButton')
    }
    if(this.view.canResume){
      UiSecondaryButton({label:'更换二维码',onAction:()=>this.refreshQr()}).id('refreshLoginQr')
    }
    Text(this.phone?'请用另一台设备上的官方 UU 远程扫码。离开本页将取消授权。':'请勿向他人分享登录二维码或授权链接。')
      .fontSize(UiFont.caption).fontColor(UiColor.secondary).lineHeight(19).width('100%')
  }
}
