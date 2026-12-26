import { windowPolicy } from './WindowPolicy';

// A transparent immersive title strip. It only owns blank window chrome:
// pressing it starts a native window move and double-click toggles a plain
// maximize/restore, never the remote immersive fullscreen.
@Component
export struct WindowDragStrip {
  @Prop rightInset: number = 0;
  @Prop stripHeight: number = 40;

  build() {
    Row() {
      Blank().layoutWeight(1).height('100%')
        .onTouch((event: TouchEvent) => {
          if (event.type === TouchType.Down) {
            event.stopPropagation();
            windowPolicy.startWindowMove();
          }
        })
        .gesture(TapGesture({ count: 2 }).onAction(() => windowPolicy.toggleWindowSize()))
    }
      .id('windowDragStrip')
      .width('100%')
      .height(this.stripHeight > 0 ? this.stripHeight : 40)
      .padding({ left: 8, right: this.rightInset > 0 ? this.rightInset : 168 })
      .backgroundColor(Color.Transparent)
  }
}
