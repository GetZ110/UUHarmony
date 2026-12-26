import { preferences } from '@kit.ArkData';
import { UiColor, UiSpace, UiFont } from './UiFoundation';
import { APP_STORE, PinnedApp, onAppsChanged, readPinnedApps } from './AppCatalog';

interface CatalogRoute {deviceKey:string;deviceName:string;}
@Component
export struct PinnedApplications {
  @Prop @Watch('load') deviceKey:string='';
  @Prop deviceName:string='';
  @Prop ready:boolean=false;
  @Prop compact:boolean=false;
  launch:(id:string,name:string)=>void=()=>{};
  @State private apps:PinnedApp[]=[];
  private off:()=>void=()=>{};
  aboutToAppear():void {this.load();this.off=onAppsChanged(()=>this.load());}
  aboutToDisappear():void {this.off();}
  private load():void {
    try {this.apps=readPinnedApps(preferences.getPreferencesSync(this.getUIContext().getHostContext()!,{name:APP_STORE}),this.deviceKey);}
    catch(_) {this.apps=[];}
  }
  private open():void{
    if(!this.ready){return;}
    const route:CatalogRoute={deviceKey:this.deviceKey,deviceName:this.deviceName};
    this.getUIContext().getRouter().pushUrl({url:'pages/AppPicker',params:route}).catch(()=>{this.getUIContext().getPromptAction().showToast({message:'暂时无法打开应用列表'});});
  }
  build(){
    Column(){
      Row({space:this.compact?8:12}){
        Image($r('app.media.device_grid')).accessibilityLevel('no').width(this.compact?20:24).height(this.compact?20:24).fillColor(UiColor.primary)
        Text('快速启动').fontSize(this.compact?UiFont.bodySm:UiFont.body).fontColor(UiColor.text).layoutWeight(1)
        Button(this.apps.length?'编辑':'添加应用').height(44).constraintSize({minWidth:44}).padding(0)
          .fontSize(this.compact?UiFont.bodySm:UiFont.body).enabled(this.ready).backgroundColor(Color.Transparent).fontColor(UiColor.primary).onClick(()=>this.open())
      }.width('100%').alignItems(VerticalAlign.Center).constraintSize({minHeight:UiSpace.deviceActionHeight(this.compact)})
        .padding(UiSpace.deviceActionPadding(this.compact))
      if(this.apps.length>0){
        Flex({wrap:FlexWrap.Wrap}){
          ForEach(this.apps,(app:PinnedApp)=>{
            Button(app.name).height(44).margin({right:6,bottom:4}).fontColor(UiColor.primary).backgroundColor(UiColor.primarySoft)
              .enabled(this.ready).onClick(()=>this.launch(app.id,app.name))
          },(app:PinnedApp)=>app.id)
        }.width('100%').padding(UiSpace.deviceActionPadding(this.compact)).margin({bottom:UiSpace.gapSm})
      }
    }.width('100%').borderRadius(UiSpace.radius).backgroundColor(UiColor.surface)
  }
}
