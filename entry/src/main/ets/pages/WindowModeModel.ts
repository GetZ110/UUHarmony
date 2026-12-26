// Pure window-mode decisions shared by WindowPolicy. Status numbers match
// @ohos.window.WindowStatusType: FULL_SCREEN=1, MAXIMIZE=2.

export const STATUS_FULL_SCREEN: number = 1;
export const STATUS_MAXIMIZE: number = 2;

export type WindowAction =
  'recover' | 'maximize_exit_immersive' | 'maximize_enter_immersive' | 'none';

// Blank-title double-click and the system maximize gesture only resize the
// window; they must never enter the immersive remote fullscreen mode.
export function windowSizeToggleAction(status: number): WindowAction {
  return status === STATUS_MAXIMIZE || status === STATUS_FULL_SCREEN
    ? 'recover'
    : 'maximize_exit_immersive';
}

// The custom "全屏" text button is the only path into true remote fullscreen.
export function immersiveToggleAction(status: number): WindowAction {
  return status === STATUS_FULL_SCREEN ? 'recover' : 'maximize_enter_immersive';
}

// The system maximize button uses ENTER_IMMERSIVE by default. When fullscreen
// was not requested by our own button, convert it to a plain maximized window
// with its taskbar, title and app header kept.
export function shouldCorrectSystemMaximize(status: number, remoteImmersive: boolean): boolean {
  return status === STATUS_FULL_SCREEN && !remoteImmersive;
}

// Leaving fullscreen through any system gesture drops our immersive intent.
export function shouldClearImmersiveIntent(previousStatus: number, status: number): boolean {
  return previousStatus === STATUS_FULL_SCREEN && status !== STATUS_FULL_SCREEN;
}
