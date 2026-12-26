import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { fileIo } from '@kit.CoreFileKit';
import type { HostNative } from './PcHostService';
import type { PcReceiveNative } from './PcReceiveNative';
import { configuredReceiveFolder } from './PcTransferLocations';

// The host can come online without PcShare ever being mounted. Keep saved choices
// separate from live native flags, which are cleared when sharing stops.
export class PcSharePreferences {
  private context: common.UIAbilityContext;
  private store: preferences.Preferences;
  private host: HostNative;
  private receiver?: PcReceiveNative;
  private owner: string = '';
  private epoch: number = 0;
  private deviceId: string = '';
  private checkFolder: boolean = true;
  receiving: boolean = false;
  changing: boolean = false;
  receiveMessage: string = '';
  assistanceMessage: string = '';

  constructor(context: common.UIAbilityContext, store: preferences.Preferences, host: HostNative) {
    this.context = context;
    this.store = store;
    this.host = host;
  }

  reset(): void {
    this.epoch++;
    this.owner = '';
    this.deviceId = '';
    this.checkFolder = true;
    this.receiving = false;
    this.receiveMessage = '';
    this.assistanceMessage = '';
  }

  refreshFolder(): void { this.checkFolder = true; }
  onForeground(): void { this.refreshFolder(); this.deviceId = ''; }

  sync(owner: string, deviceId: string, assistance: boolean): void {
    if (owner !== this.owner) {
      this.reset();
      this.owner = owner;
    }
    if (!owner) { return; }
    // The device ID can arrive after the online event. Only restore at readiness
    // or foreground transitions, never on every host status poll.
    if (deviceId !== this.deviceId) {
      this.deviceId = deviceId;
      if (deviceId) {
        try {
          const enabled = this.store.getSync('assistance.' + owner, false) === true;
          if (enabled !== assistance) { this.setAssistance(enabled, false); }
        } catch (_) { this.assistanceMessage = '无法读取验证码连接偏好，请检查共享设置。'; }
      }
    }
    if (this.checkFolder && !this.changing) {
      this.checkFolder = false;
      try {
        const enabled = this.store.getSync('receiving.' + owner, true) === true;
        this.setReceiving(enabled, false);
      } catch (_) { this.receiveMessage = '无法读取接收偏好，请检查共享设置。'; }
    }
  }

  async setAssistance(enabled: boolean, manual: boolean = true): Promise<void> {
    if (!this.owner || !this.deviceId) { return; }
    const epoch = this.epoch;
    this.assistanceMessage = '';
    try {
      if (this.host.setAssistanceEnabled(enabled) !== 0) {
        this.assistanceMessage = '无法更新验证码连接，请稍后重试。';
        return;
      }
      if (manual) {
        this.store.putSync('assistance.' + this.owner, enabled);
        await this.store.flush();
      }
    } catch (_) {
      if (epoch === this.epoch) { this.assistanceMessage = '未能保存验证码连接设置，请重试。'; }
    }
  }

  async setReceiving(enabled: boolean, manual: boolean = true): Promise<void> {
    if (!this.owner || this.changing) { return; }
    const epoch = this.epoch;
    this.changing = true;
    this.receiveMessage = '';
    try {
      const receiver = this.receiver ?? (await import('./PcReceiveNative')).receiveNative;
      this.receiver = receiver;
      if (epoch !== this.epoch) { return; }
      // Automatic restore must never open a permission dialog or bypass the
      // Downloads or persistent folder grant. Losing a grant is not a user edit.
      let root = '';
      if (enabled) {
        try { root = await configuredReceiveFolder(this.context, manual); } catch (_) {}
        if (epoch !== this.epoch) { return; }
        if (!root) { this.receiveMessage = '请授权接收文件夹后再开启接收。'; }
      }
      let code = 0;
      if (root && !receiver.isReceiving()) {
        const directory = await fileIo.open(root, fileIo.OpenMode.READ_ONLY | fileIo.OpenMode.NOFOLLOW);
        try {
          if (epoch !== this.epoch) { return; }
          code = await receiver.setReceiving(true, directory.fd, root);
        } finally {
          // The host has already taken its own handle. A close error must not
          // leave the switch reporting "off" while native reception is active.
          try { await fileIo.close(directory); } catch (_) {}
        }
      } else if (!root && receiver.isReceiving()) {
        code = await receiver.setReceiving(false);
      }
      if (epoch !== this.epoch) {
        if (root && receiver.isReceiving()) { await receiver.setReceiving(false); }
        return;
      }
      this.receiving = receiver.isReceiving();
      if (code !== 0 || this.receiving !== !!root) {
        this.receiveMessage = '未能更新接收权限，请确认共享服务已上线后重试。';
      } else if (manual && enabled === this.receiving) {
        this.store.putSync('receiving.' + this.owner, enabled);
        await this.store.flush();
      }
    } catch (_) {
      if (epoch === this.epoch) { this.receiveMessage = '未能更新或保存文件接收设置，请重试。'; }
    } finally { this.changing = false; }
  }
}
