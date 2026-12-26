import { UiColor, UiSpace, UiFont, UiPageScaffold } from '../pages/UiFoundation';

export class PcNavigationLayout {
  static readonly wideAt: number = 840;
  static readonly width: number = 156;
  static readonly gap: number = UiSpace.page;

  static padding(safeTop: number, safeBottom: number): Padding {
    return UiPageScaffold.padding(safeTop, safeBottom, UiSpace.page, UiSpace.gap, 0);
  }
}

@Component
export struct AppNavigation {
  @Prop selected:string='devices';
  @Prop wide:boolean=false;
  onSelect:(page:string)=>void=()=>{};
  @Builder item(page:string,label:string) {
    Button({type:ButtonType.Normal}) {
      Text(label).fontSize(UiFont.action).fontColor(this.selected===page?UiColor.primary:UiColor.secondary)
        .minFontSize(UiFont.caption).maxFontSize(UiFont.action).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
        .textAlign(TextAlign.Start).width('100%')
    }.id(page==='devices'?'navDevices':page==='share'?'navPcHost':page==='assistance'?'navAssistance':'navAccount').height('auto').constraintSize({minHeight:48})
      .width('100%').padding(14).borderRadius(UiSpace.buttonRadius).backgroundColor(this.selected===page?UiColor.primarySoft:Color.Transparent)
      .accessibilityText(label).accessibilitySelected(this.selected===page).onClick(()=>{if(this.selected!==page){this.onSelect(page);}})
  }
  build() {
    if(this.wide){
      Column({space:16}) {
        Text('UUHarmony').fontSize(UiFont.titleSm).fontWeight(FontWeight.Bold).fontColor(UiColor.text)
          .minFontSize(UiFont.heading).maxFontSize(UiFont.titleSm).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
          .width('100%').padding({bottom:4})
        this.item('devices','我的设备')
        this.item('share','共享此电脑')
        this.item('assistance','远程协助')
        this.item('account','我的')
      }.width(PcNavigationLayout.width).height('100%').alignItems(HorizontalAlign.Start).padding({right:16})
    }else{
      Row({space:4}) {Column(){this.item('devices','设备')}.layoutWeight(1);Column(){this.item('share','共享')}.layoutWeight(1);Column(){this.item('assistance','协助')}.layoutWeight(1);Column(){this.item('account','我的')}.layoutWeight(1)}.width('100%')
    }
  }
}
