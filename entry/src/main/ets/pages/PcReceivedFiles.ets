import { pcHost } from '../pc/PcHostService';
import { PcTransferSettings } from './PcTransferSettings';
import { UiColor, UiFont, UiSpace } from './UiFoundation';

@Component
export struct PcReceivedFiles {
  @Prop sharingOpen: boolean = false;
  @Prop receiving: boolean = false;
  @Prop changing: boolean = false;
  @Prop message: string = '';
  @State private showSettings: boolean = false;

  build() {
    Column({ space: 12 }) {
      Text('文件传输').fontSize(UiFont.heading).fontWeight(FontWeight.Bold).fontColor(UiColor.text).width('100%')
      Column({ space: 12 }) {
        Row({ space: 12 }) {
          Text('允许 Windows 发送文件').fontSize(UiFont.body).fontColor(UiColor.text).layoutWeight(1)
          Toggle({ type: ToggleType.Switch, isOn: this.receiving })
            .enabled(this.sharingOpen && !this.changing)
            .accessibilityText('允许 Windows 发送文件')
            .onChange((enabled: boolean) => { if (enabled !== this.receiving) { pcHost.setReceiving(enabled); } })
        }.width('100%')
        Text(this.receiving ? '从 Windows 发送到 UUHarmony。完成后可在传输历史查看。' :
          '共享上线后可开启，文件直接保存到所选接收文件夹。')
          .fontSize(UiFont.caption).fontColor(UiColor.secondary).width('100%')
        Row({space: 8}) {
          Button(this.showSettings ? '收起设置' : '传输设置').onClick(() => { this.showSettings = !this.showSettings; })
          Button('传输历史').onClick(() => { this.getUIContext().getRouter().pushUrl({url: 'pages/TransferHistory'}).catch(() => {}); })
        }.width('100%')
        if (this.showSettings) {
          PcTransferSettings({receiving: this.receiving || this.changing, onChange: () => pcHost.refreshReceiveFolder()})
        }
        if (this.message) {
          Text(this.message).fontSize(UiFont.caption).fontColor(UiColor.secondary).width('100%')
        }
      }.padding(UiSpace.card).width('100%').backgroundColor(UiColor.surface).borderRadius(UiSpace.radius)
    }.width('100%').alignItems(HorizontalAlign.Start)
  }
}
