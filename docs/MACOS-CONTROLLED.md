# 连接自有 Mac 桌面

本阶段支持同账号、在线、非本机的 Mac 单屏桌面控制和观看。设备详情与会话内均不提供文件、终端、端口映射、快速启动、自动解锁、锁屏、电源、防窥、超级屏或多屏控制。暂不支持协助码连接 Mac、强制接管和远端显示模式调整。

## 真机验收清单

从已解锁、已允许屏幕录制和辅助功能的 Mac 开始。分别用鸿蒙电脑与手机验证，记录系统版本、UU 版本和异常步骤，不记录账号、剪贴板内容或连接凭据。

1. 查看设备详情。在线 Mac 显示电脑图标、进入桌面和观看模式。离线、本机、历史移动端不能连接。未开放工具在详情和会话菜单均不可执行。
2. 先观看再控制。确认有首帧、画面持续更新，观看时键鼠不生效。恢复操作后试左右键、中键、拖动超过两秒和双向滚动，分别检查鼠标和触控板自然滚动方向。
3. 在文本编辑器输入 `A1 C`，用退格、向前删除、方向、标点和功能键。实体验证 Win 对应 Command、Alt 对应 Option、Ctrl 保留 Control。屏幕键盘测试 Cmd+A/C/V/Z 和 Cmd+Tab。确认不会误发 Win+D、Alt+Tab。
4. 分别按住左右修饰键或鼠标，切换窗口、切到后台、断开重连。返回后单独输入字母和移动鼠标，不应残留修饰键或拖动状态。
5. 在 Retina 和普通屏上检查箭头、文本光标、边缘缩放光标的尺寸与点击热点。缩放画面后重测。通过系统授权的粘贴按钮或已有自动同步功能双向复制中文、英文、换行及表情，确认不重复回写。
6. 断开后改连 Windows 和 HarmonyOS 电脑，复核键盘、剪贴板、4K、原窗口模式、原工具权限和移动端列表布局。若无画面，区分控制通道未打开、未收到视频和收到视频但无首帧。
7. 慢网退出并快速重连同一台 Mac，检查清理提示和 2002 错误。远端未能确认唯一参与者时，不清除其他会话。手机切后台断线后，只有原平台能直接恢复。
8. 连续短按后立即长拖，再断网检查释放。关闭独立键盘后检查 Cmd 状态。剪贴板发送中途切换观看或关闭同步，确认未提交的文本不会再发出，恢复后同步开关保留用户选择。已交给传输层的数据无法撤回。

## 协议依据与边界

| 项目 | 参考与本阶段处理 |
| --- | --- |
| 平台 | [VallierDev 的设备及房间识别](https://github.com/VallierDev/uu-remote-linux/blob/6c2f849/src/viewer/api.rs#L198-L213) 与本仓 `host-rust/src/viewer/api.rs` 区分发布端与控制端。房间缺少 `publisher_platform` 时沿用已选设备。明确冲突时停止连接并释放房间。设备平台缺失时才用 macOS、Darwin、OS X 作为本地兼容判断，排除移动端与冲突系统。 |
| 输入 | [键码与按键状态](https://github.com/VallierDev/uu-remote-linux/blob/6c2f849/src/viewer/input.rs)、本仓 `host-rust/src/viewer/input.rs` 及上游提交 `3d4d8d1`、`0e0d0bf` 说明物理键位与原生键码。Mac 端数字 1、空格、退格分别发 18、49、51。按已发送的目标码释放。 |
| 指针 | [中键修正](https://github.com/VallierDev/uu-remote-linux/commit/27c6795) 采用 16，左右键 1/2、归一化坐标和每格 120 保持原约定。[拖动心跳](https://github.com/VallierDev/uu-remote-linux/blob/6c2f849/docs/viewer-input-heartbeat.md) 采用 30 毫秒，网络停顿仍可能触发远端超时。 |
| Retina | 本仓 `host-rust/src/cursor.rs` 与[上游光标实现](https://github.com/VallierDev/uu-remote-linux/blob/6c2f849/src/viewer/cursor.rs) 区分 PNG 像素、光标逻辑点、视频像素。Mac 字段 7/8 为每点视频像素，移动端叠加层分别转换两轴，电脑原生指针使用逻辑点。缺失或异常时沿用旧尺寸。 |
| 文本剪贴板 | [上游平台路由](https://github.com/VallierDev/uu-remote-linux/blob/6c2f849/src/viewer/clipboard.rs#L124-L130) 与本仓 `host-rust/src/viewer/clipboard.rs` 一致。Mac 仅发格式通告（case 9），支持 `public.utf8-plain-text` 按需取数，Windows 继续发文本请求（case 10）。本阶段只传纯文本。 |
| 其他来源 | [panxuc/uur](https://github.com/panxuc/uur/tree/8d8bff5) 是 Linux 兼容层。[openuur 的输入实现](https://github.com/Jel1ySpot/openuur/blob/fdb95a0/src/desktop/input_map.rs) 处理 Mac 作为控制端。本仓 `host-rust/src/file_trans.rs`、`terminal.rs` 有协议线索，尚不足以确认本客户端的文件路径和终端交互兼容。 |

上游曾报告 [CONTROL 未打开](https://github.com/VallierDev/uu-remote-linux/issues/233) 和 [Mac 首帧丢失](https://github.com/VallierDev/uu-remote-linux/pull/277)。本次沿用现有视频与重试路径。上述检查仍需实机完成。

## 改动索引

| 目录 | 文件与职责 |
| --- | --- |
| `entry/src/main/ets/pages/` | `DeviceListModel.ts`、`Devices.ets`、`LivePreviewModel.ts` 处理设备识别、入口与观看资格。 |
| 同上 | `AuthClient.ets`、`SessionClient.ets`、`RemoteDesktop.ets`、`RemoteConnectionModel.ets`、`RemoteOperationsPanel.ets`、`RemoteToolsRail.ets` 处理会话生命周期与工具隔离。 |
| 同上 | `RemotePreferences.ets`、`KeyboardShortcutModel.ts`、`HardwareInputModel.ts`、`RemoteKeyboardKeys.ts`、`RemoteKeyboardDock.ets`、`PcKeyboardWindow.ets` 适配键位及快捷键。`RemoteCursorModel.ts` 处理光标。`AdvancedClient.ets`、`AdvancedPanel.ets` 处理剪贴板。 |
| `entry/src/main/ets/pc/` | `PcKeyboardWindows.ets` 给独立键盘窗口传递目标平台。 |
| `entry/src/main/cpp/` | `napi_init.cpp` 与 `types/libs3c/index.d.ts` 提供剪贴板同步撤销入口。 |
| `rust/src/` | `devices.rs`、`session.rs` 校验设备和房间。`peer.rs` 绑定平台、限制工具、调度心跳。`input.rs`、`cursor_shape.rs`、`clipboard.rs`、`clipboard_rich.rs` 处理输入、光标与剪贴板。 |
| `scripts/` | `test-device-list.cjs`、`test-remote-recovery.cjs`、`test-keyboard-dock.cjs`、`test-hardware-input.cjs`、`test-cursor-shape.cjs`、`test-paste-proxy.cjs` 覆盖入口、释放、键盘、光标和剪贴板。 |
| `docs/` | `MACOS-CONTROLLED.md` 记录依据与验收方法。 |
