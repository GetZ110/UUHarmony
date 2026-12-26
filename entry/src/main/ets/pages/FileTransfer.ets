import { MainWindowChrome, MainWindowTitle } from './MainWindowChrome';
import { UiColor } from './UiFoundation';
import { SharedFileTransfer } from './SharedFileTransfer';

@Entry
@Component
struct FileTransfer {
  private chrome: MainWindowChrome = new MainWindowChrome();
  onPageShow(): void { this.chrome.show(); }
  onPageHide(): void { this.chrome.hide(); }
  @State private browsing:boolean=false;
  onBackPress():boolean{if(this.browsing){this.browsing=false;return true;}return false;}
  build() {
    Column() {
      MainWindowTitle({ chrome: this.chrome })
      Column() { SharedFileTransfer({ browsing: $browsing }) }.width('100%').layoutWeight(1)
    }.width('100%').height('100%').backgroundColor(UiColor.background)
      .ignoreLayoutSafeArea([LayoutSafeAreaType.SYSTEM], [LayoutSafeAreaEdge.TOP, LayoutSafeAreaEdge.BOTTOM])
      .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}
