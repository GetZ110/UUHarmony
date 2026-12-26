import { WindowDragStrip } from './WindowDragStrip';
import { windowPolicy } from './WindowPolicy';

// Router pages can stay mounted while hidden. Only @Entry receives show/hide,
// so each route owns a controller and the frame only owns its layout state.
export class MainWindowChrome {
  keepRemoteOrientation: boolean = false;
  private observer?: (active: boolean, right: number, height: number) => void;
  private owner: number = 0;
  private shown: boolean = false;

  attach(observer: (active: boolean, right: number, height: number) => void): void {
    this.observer = observer;
    this.show();
  }

  show(): void {
    if (this.shown || !this.observer) { return; }
    this.shown = true;
    windowPolicy.applyRemote(false, this.keepRemoteOrientation);
    this.owner = windowPolicy.beginHomeChrome(this.observer);
  }

  hide(): void {
    this.shown = false;
    if (this.owner) { windowPolicy.endHomeChrome(this.owner); }
    this.owner = 0;
  }

  detach(): void {
    this.hide();
    this.observer = undefined;
  }
}

@Component
export struct MainWindowTitle {
  chrome: MainWindowChrome = new MainWindowChrome();
  @State private active: boolean = false;
  @State private rightInset: number = 0;
  @State private stripHeight: number = 40;

  aboutToAppear(): void {
    this.chrome.attach((active: boolean, right: number, height: number) => {
      this.active = active;
      this.rightInset = right;
      this.stripHeight = height;
    });
  }

  aboutToDisappear(): void { this.chrome.detach(); }

  build() {
    Row() {
      if (this.active) {
        WindowDragStrip({ rightInset: this.rightInset, stripHeight: this.stripHeight })
      }
    }.width('100%').height(this.active ? this.stripHeight : 0)
  }
}
