import { abilityAccessCtrl, bundleManager, common } from '@kit.AbilityKit';
import { UIContext } from '@kit.ArkUI';
import { readLocalClipboardText } from './AdvancedClient';
import { AssistanceInvite, parseInviteLink, parseInviteUri } from './InviteLinkParser';
import { showUiThemeDialog } from './UiThemeDialog';

const READ_CLIPBOARD = 'ohos.permission.READ_PASTEBOARD';
const MAX_WAIT_MS = 30 * 60 * 1000;
export const TOKEN_ONLY_HINT = '链接只含邀请码，无法自动获取设备 ID 和验证码。请粘贴完整分享文本，或向对方索取后手动填写。';

type InviteSource = '浏览器链接' | '剪贴板';

interface PendingInvite {
  invite: AssistanceInvite;
  source: InviteSource;
  received: number;
}

interface InvitePage {
  context: UIContext;
  ready: () => boolean;
  accept: (invite: AssistanceInvite) => void;
}

// A process-local duplicate filter. Keep only a fingerprint after dismissal,
// never the original clipboard, verification code or token in the history.
function fingerprint(invite: AssistanceInvite): number {
  // A full share copied after a token-only link adds the missing credentials.
  const key = invite.deviceId ? invite.deviceId + ':' + invite.verifyCode : invite.inviteCode;
  let value = 0;
  for (let i = 0; i < key.length; i++) { value = (Math.imul(31, value) + key.charCodeAt(i)) | 0; }
  return value;
}

function mayReadClipboard(context: common.UIAbilityContext): boolean {
  try {
    const info = bundleManager.getBundleInfoForSelfSync(bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_REQUESTED_PERMISSION);
    if (!info.reqPermissionDetails.some((item) => item.name === READ_CLIPBOARD)) { return false; }
    const token = context.applicationInfo.accessTokenId;
    return token > 0 && abilityAccessCtrl.createAtManager().checkAccessTokenSync(token, READ_CLIPBOARD) ===
      abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED;
  } catch (_) {
    return false;
  }
}

// Only the visible library page subscribes. Login, navigation and an active
// session can delay presentation. No secrets are stored in Want/router params.
class InviteInbox {
  private page: InvitePage | undefined = undefined;
  private pending: PendingInvite | undefined = undefined;
  private showing: PendingInvite | undefined = undefined;
  private accepted: AssistanceInvite | undefined = undefined;
  private seen: number[] = [];
  private foreground: boolean = false;
  private revision: number = 0;

  receiveUri(uri: string | undefined): void {
    if (uri) { this.offer(parseInviteUri(uri), '浏览器链接'); }
  }

  async onForeground(context: common.UIAbilityContext): Promise<void> {
    this.foreground = true;
    const revision = ++this.revision;
    this.present();
    try {
      if (!mayReadClipboard(context)) { return; }
      const text = await readLocalClipboardText();
      if (revision === this.revision) { this.offer(parseInviteLink(text), '剪贴板'); }
    } catch (_) {
      // Missing capability, revoked grant, and unreadable clipboard are normal.
    }
  }

  onBackground(): void {
    this.foreground = false;
    this.revision++;
  }

  reset(): void {
    this.onBackground();
    this.page = undefined;
    this.pending = undefined;
    this.showing = undefined;
    this.accepted = undefined;
    this.seen = [];
  }

  listen(page: InvitePage): () => void {
    this.page = page;
    this.present();
    return () => { if (this.page === page) { this.page = undefined; } };
  }

  // One-shot handoff across replaceUrl, cleared also on navigation failure.
  forAssistance(invite: AssistanceInvite): void { this.accepted = invite; }
  takeAccepted(): AssistanceInvite | undefined {
    const invite = this.accepted;
    this.accepted = undefined;
    return invite;
  }

  remember(invite: AssistanceInvite): void {
    const key = fingerprint(invite);
    if (this.pending && fingerprint(this.pending.invite) === key) { this.pending = undefined; }
    if (this.seen.includes(key)) { return; }
    if (this.seen.length >= 64) { this.seen.shift(); }
    this.seen.push(key);
  }

  private offer(invite: AssistanceInvite | undefined, source: InviteSource): void {
    if (!invite || this.seen.includes(fingerprint(invite))) { return; }
    // A passive clipboard read must never displace an explicit browser launch.
    if (source === '剪贴板' && (this.pending?.source === '浏览器链接' || this.showing || this.accepted)) { return; }
    this.pending = { invite: invite, source: source, received: Date.now() };
    this.present();
  }

  present(): void {
    const page = this.page;
    const item = this.pending;
    if (!this.foreground || !page || !item || this.showing || this.accepted || !page.ready()) { return; }
    this.pending = undefined;
    if (Date.now() - item.received >= MAX_WAIT_MS) { return; }
    this.showing = item;
    const id = item.invite.deviceId;
    const detail = id ? '设备 ID ' + id.slice(0, 3) + ' *** ' + id.slice(-3) + '。填写后仍需确认连接。' : TOKEN_ONLY_HINT;
    try {
      showUiThemeDialog(page.context, {
        title: '检测到远程协助邀请，是否发起远控？',
        message: '来源为' + item.source + '。' + detail,
        cancel: () => this.finish(item, false),
        buttons: [
          { tone: 'cancel', value: '取消', action: () => this.finish(item, false) },
          { tone: 'primary', value: id ? '填写协助信息' : '前往填写', action: () => this.finish(item, true) }
        ]
      });
      this.remember(item.invite);
    } catch (_) {
      this.showing = undefined;
      this.pending = item;
    }
  }

  private finish(item: PendingInvite, confirm: boolean): void {
    if (this.showing !== item) { return; }
    this.showing = undefined;
    const page = this.page;
    if (confirm && this.foreground && page?.ready() && Date.now() - item.received < MAX_WAIT_MS) {
      page.accept(item.invite);
    }
    this.present();
  }
}

export const inviteInbox = new InviteInbox();
