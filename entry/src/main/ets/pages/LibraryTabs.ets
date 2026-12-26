import { UiColor, UiFont, UiSpace } from './UiFoundation';

class Capsule {
  static readonly inset: number = 4;
  static readonly button: number = 44;
  static readonly height: number = 52;
}

// The page reserves safeBottom. The last item needs the capsule height and a gap above it.
export function libraryScrollBottom(floating: boolean, padding: number = 0): number {
  return padding + (floating ? Capsule.height + UiSpace.gapSm : 0);
}

@Component
export struct LibraryTabs {
  @Prop selected:string='devices';
  @Prop vertical:boolean=false;
  @Prop floating:boolean=true;
  @Prop assistanceAvailable:boolean=true;
  onSelect:(tab:string)=>void=()=>{};
  @Builder
  tab(label:string,value:string){
    if(this.floating&&value==='assistance'&&!this.assistanceAvailable){
      // A disabled button can skip hit testing. Shield only its 44 vp slot.
      Row(){this.tabButton(label,value)}.layoutWeight(1).height(Capsule.button).hitTestBehavior(HitTestMode.Block)
    }else{
      this.tabButton(label,value)
    }
  }
  @Builder
  private tabButton(label:string,value:string){
    Button(label,{type:ButtonType.Normal}).id('libraryTab_'+value).layoutWeight(1)
      .height(this.floating?Capsule.button:52).padding({left:4,right:4}).fontSize(this.floating?UiFont.bodySm:UiFont.item)
      .fontColor(this.selected===value?UiColor.primary:UiColor.secondary)
      .backgroundColor(this.selected===value?UiColor.primarySoft:Color.Transparent).borderRadius(this.floating?Capsule.button/2:UiSpace.buttonRadius)
      .accessibilityText(label).accessibilitySelected(this.selected===value)
      .hitTestBehavior(HitTestMode.Default)
      .enabled(value!=='assistance'||this.assistanceAvailable).onClick(()=>this.onSelect(value))
  }
  @Builder
  sideTab(label:string,value:string){
    Button(label,{type:ButtonType.Normal}).id('libraryTab_'+value).width('100%').height(44).padding({left:2,right:2}).fontSize(UiFont.captionSm)
      .fontColor(this.selected===value?UiColor.primary:UiColor.secondary)
      .backgroundColor(this.selected===value?UiColor.primarySoft:Color.Transparent).borderRadius(UiSpace.controlRadius)
      .accessibilityText(label).accessibilitySelected(this.selected===value)
      .enabled(value!=='assistance'||this.assistanceAvailable).onClick(()=>this.onSelect(value))
  }
  @Builder
  horizontalTabs(){
    Row({space:this.floating?Capsule.inset:UiSpace.gapSm}){
      this.tab('我的设备','devices')
      this.tab('远程协助','assistance')
      this.tab('我的','account')
    }.width('100%').padding(this.floating?Capsule.inset:0)
      .hitTestBehavior(this.floating?HitTestMode.None:HitTestMode.Default)
  }
  build(){
    Stack(){
      if(this.vertical){
        Column({space:6}){
          this.sideTab('我的设备','devices')
          this.sideTab('远程协助','assistance')
          this.sideTab('我的','account')
        }.width(72).height('100%')
      }else if(!this.floating){
        // The wide landscape tablet keeps its original unframed row.
        Row(){this.horizontalTabs()}.width('100%').padding({top:UiSpace.gapSm})
      }else{
        Stack({alignContent:Alignment.Center}){
          this.horizontalTabs()
          // The inner stroke is independent of the 44 vp touch targets.
          Row().width('100%').height('100%').borderRadius(Capsule.height/2)
            .border({width:1,color:UiColor.divider}).hitTestBehavior(HitTestMode.None).accessibilityLevel('no')
        }.width('100%').height(Capsule.height).borderRadius(Capsule.height/2)
          .backgroundColor(UiColor.floatingTabBg).backdropBlur(24)
          .shadow({radius:8,offsetY:2,color:UiColor.tabShadow}).hitTestBehavior(HitTestMode.None)
      }
    }.id('libraryTabs').width(this.vertical?72:'100%').height(this.vertical?'100%':undefined)
      .hitTestBehavior(this.floating&&!this.vertical?HitTestMode.None:HitTestMode.Default)
  }
}
