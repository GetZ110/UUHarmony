# 连接 Mac 桌面

支持同账号、在线、非本机 Mac 的桌面控制和观看。也可以通过验证码模式协助他人操作 Mac。以下功能仍需真机验收。

- **强制接管**。遇到 2002 提示时回到设备详情，确认接管。发送 `force_join=true` 前再次刷新列表，核对账号、设备、名称、平台和参与者。Mac 不提供整机断开全部控制。
- **协助码**。仅接受服务端明确返回的数字平台 `1`（Windows）或 `4`（macOS）。退出时只清理协助响应核实的本机唯一参与者，避免影响同房间的其他连接。
- **多屏**。列出 Mac 上报的物理屏（`screenType=0`）、普通虚拟屏（`screenType=1`）和实验性超级屏（`screenType=2`）。过滤未知屏型。协助码只可选择物理屏。普通虚拟屏最高 4K60，无 HDR。切换失败或目标移除时只尝试回退到唯一的物理主屏一次，回退失败允许手动重选。收到新映射和新画面后恢复输入。
- **分辨率**。只发送当前屏幕公布的逻辑宽高与像素宽高组合，以及对应的屏幕 ID。协议字段为 4、5、6、16、17。
- **隐私与锁屏**。按能力提供隐私屏保（`privacy_type=2`）。自有设备操作会话可按能力设置断开自动锁屏（指令 `19`），也可在「更多 → 设备控制」确认后释放输入并发送立即锁屏（指令 `10`）。协议不确认实际执行结果，请在 Mac 上核实。设备详情不提供独立锁屏。

关闭物理屏（`privacy_type=3`）仅适用于 Windows。Mac 暂未开放物理屏独立 Hz 调节。视频帧率只控制采集请求。

## 同账号 Mac 工具

只有设备列表明确上报 `platform=4` 且在线、非本机的自有 Mac 可以使用下列工具。仅靠系统名称识别的 Mac、协助码、观看模式和详情预览均不开放这三项工具。独立终端与独立映射会话只允许各自的操作。

- **终端（`TERM`）**。可从设备详情或桌面打开。先通过 CONTROL 发送 `check_env`，在 CONTROL 或 BINARY 等待响应。超时、拒绝或能力缺失时显示中文提示，保留桌面。终端会话 ID 可来自响应头或正文，冲突或无效时拒绝附加。
- **[TCP 端口映射](PORT-MAPPING.md)**。可以独立启动，也可以复用当前桌面。仅监听本机回环地址。FILE 通道先识别 Message 27，迟到的映射包或混合封包不会交给文件传输。目标拒绝连接或握手超时只停止对应规则。退房前先确认已停止监听。
- **文件传输**。可复用当前操作中的桌面会话，也可从设备详情进入独立文件窗口或移动文件页。独立 `filesOnly` 会话（`capture_type=5`）仅提供文件操作，不启用桌面输入、媒体和其他工具。支持 POSIX 路径 `/` 和 `~/`，拒绝盘符、反斜杠及 `.`、`..` 路径段。校验目录和文件名，区分大小写，拒绝同名覆盖。Mac 返回访问拒绝码 4 时显示系统隐私权限（TCC）中文提示，可换目录重试。

切到观看时，停止全部映射、取消文件收发并分离终端。若无法确认已撤销，客户端结束会话。恢复操作后需手动重新启动规则。

## 自有 Mac 桌面的预览功能

以下新增功能要求同账号、在线、非本机、明确上报 `platform=4` 的 Mac。普通桌面使用已接受的自有房间，Rust 校验账号、设备、客户端、房间代际、活动信令及操作角色。观看、协助、详情预览均不能发起。设备详情添加应用可另开只读目录会话。指令发送成功仅代表传输完成，SimpleAction 没有执行回执。记录 Mac 上实际结果及中文提示，勿把已发送记为已执行。

| 可测功能 | 协议出处和测试步骤 |
| --- | --- |
| ① 被控端静音 | `host-rust/src/control_protocol.rs` 的 Mac ActionType 表、`system_actions.rs` 与 `rust/src/center.rs` 一致。安全页确认后发 14、18，恢复发 16。测试拒收、部分发送和恢复，核对 Mac 实际音量。 |
| ② 隐私壁纸 | 自有 Mac 操作会话可选预设、已有自定义图或「上传并使用本地图片」。选图要求 JPG/PNG、至少 1920×1080、最多 2 MB，本地解码沿用 `WallpaperPolicy.ts` 的单边 8192 和总像素 16777216 上限。切换观看或房间后旧请求失效，不读写解锁凭据。 |
| ③ 快速启动 | `rust/src/signal.rs`、`app_catalog.rs`、`peer.rs` 与 `AppCatalog.ets`。详情添加应用走 capture 7，只扫描 RPC 23、取图标 24。由详情连接或会话内启动时重新扫描，仅用当前列表匹配的记录发 Message 4。检查拒收、空列表和 15 秒未响应提示，确认随后能重试。 |
| ④ 重启和关机 | Mac ActionType 9、12，见 `host-rust/src/control_protocol.rs`、`rust/src/center.rs` 和 `peer.rs`。先保存工作，最后再测。取消对话框不发送，确认后检查 echo 并先释放输入。拒收不主动断开，执行成功会中断会话。 |
| ⑤ 超级屏（Mac 实验性） | `rust/src/center.rs` 进入和退出 RPC 26、14，响应 22、10。检查 ACK 和新屏幕清单，再用 `advanced_controls.rs`、`peer.rs` 的轨道注册和动作 8 切屏。仅在唯一物理主屏可回退时试用。测试创建、切入、退出、拒绝、超时和热拔。主屏仍工作时保留，否则只回退一次。 |
| ⑥ 缩放和视频帧率 | `rust/src/advanced_controls.rs`、`center.rs` 仅接受本屏公布的 DPI 字段 9，独立于原四维分辨率。检查拒收时保留原设置。视频帧率走 CaptureSetting 字段 1、18，见 `host-rust/src/capture_setting.rs`、`viewer/sdl.rs`，观察实际视频帧率。 |
| ⑦ 独立视频窗口（Mac 实验性） | 鸿蒙电脑默认单窗口。显示页主动选择独立窗口并重连，沿用 `rust/src/multistream.rs`、`peer.rs`、`MultiVideoClient.ets` 的轨道协商、独立解码槽及焦点令牌。验证两屏独立画面、切换焦点、拔屏、观看撤权。协商失败可选单窗口重试。多窗不混用单轨超级屏。 |

### 自定义隐私壁纸

`PrivacyImagePicker.ets` 只读用户选中的单个文件。`PrivacyWallpapers.ets` 参照 `host-rust/src/wallpaper.rs` 取得 Filepicker 上传凭证，单独发送图片字节。按 GameViewer 4.52.0.7792 的接口，图片通过审核后用 `POST /screensaver/custom` 绑定 `image_url`，用 `PUT /screensaver` 选中 `custom`，再从 `GET /screensaver/detail` 核对选中图。屏保已开启时通知 Mac 更新，首次开启仍需确认。

真 Mac 待核对上传域名、审核状态与时延、绑定和列表回读、屏保实际画面。拒收或审核超时后应能继续操作桌面和选择预设。选图、上传期间切换观看或重连不应继续绑定、应用。

### 专项验证

- [自动解锁与凭据隔离](MACOS-AUTO-UNLOCK-PLAN.md)。工具会话、协助与观看不可投递密码。
- [剪贴板格式与分包](MACOS-CLIPBOARD-PLAN.md)。Mac 文本上限 1 MiB，支持接收 HTML 和图片。
- [文件复制粘贴和拖拽](MACOS-FILE-CLIPBOARD-DND.md)。文件需手动确认，每批 1 至 8 个，合计最多 128 MiB。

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
9. 混接 Retina 和普通屏，反复切屏、热拔插并切换已公布档位。核对逻辑尺寸、像素尺寸、光标热点和回退时机。再切到普通虚拟屏并移除该屏，确认只回退一次，新映射和首帧到达后才能输入。创建、删除普通虚拟屏，确认清单更新和应答均已到达。验证超级屏与普通虚拟屏操作互斥，未公布档位不可选。
10. 验证码协助 Mac 后退出，确认没有残留或误清其他参与者。自有 Mac 接管前切换账号或参与者，确认旧的接管请求失效。
11. 开启隐私屏保后查看 Mac 本地画面，用 `Control+Option+P` 退出。确认无关闭物理屏选项，检查壁纸选择、上传审核及回读。断开时核对自动锁屏，在会话中单独试立即锁屏。检查能力缺失、指令 10 或 19 拒收时的提示，确认不阻塞退出或重连。
12. 从详情和桌面分别打开终端，验证输入、分离、重新附加和关闭。检查锁屏、无权限、超时和能力缺失的提示，确认未打断正常桌面。
13. 在 `~/` 和 `/` 分别浏览多层目录，双向传输文件。验证同名保护、访问拒绝提示和改换目录重试。
14. 下载时并行运行两条 TCP 映射，令一条目标拒绝连接或握手超时，检查另一条与下载是否正常。切到观看，确认释放所有监听、停止传输并分离终端。恢复操作后核对旧回包不会影响新任务。用协助码、预览和观看模式复验入口限制。

## 协议依据与边界

| 项目 | 参考与本阶段处理 |
| --- | --- |
| 平台 | [VallierDev 的设备及房间识别](https://github.com/VallierDev/uu-remote-linux/blob/6c2f849/src/viewer/api.rs#L198-L213) 与本仓 `host-rust/src/viewer/api.rs` 区分发布端与控制端。房间缺少 `publisher_platform` 时沿用已选设备。明确冲突时停止连接并释放房间。设备平台缺失时才用 macOS、Darwin、OS X 作为本地兼容判断，排除移动端与冲突系统。 |
| 输入 | [键码与按键状态](https://github.com/VallierDev/uu-remote-linux/blob/6c2f849/src/viewer/input.rs)、本仓 `host-rust/src/viewer/input.rs` 及上游提交 `3d4d8d1`、`0e0d0bf` 说明物理键位与原生键码。Mac 端数字 1、空格、退格分别发 18、49、51。按已发送的目标码释放。 |
| 指针 | [中键修正](https://github.com/VallierDev/uu-remote-linux/commit/27c6795) 采用 16，左右键 1/2、归一化坐标和每格 120 保持原约定。[拖动心跳](https://github.com/VallierDev/uu-remote-linux/blob/6c2f849/docs/viewer-input-heartbeat.md) 采用 30 毫秒，网络停顿仍可能触发远端超时。 |
| Retina | 本仓 `host-rust/src/cursor.rs` 与[上游光标实现](https://github.com/VallierDev/uu-remote-linux/blob/6c2f849/src/viewer/cursor.rs) 区分 PNG 像素、光标逻辑点、视频像素。Mac 字段 7/8 为每点视频像素，移动端叠加层分别转换两轴，电脑原生指针使用逻辑点。缺失或异常时沿用旧尺寸。 |
| 文本剪贴板 | [上游平台路由](https://github.com/VallierDev/uu-remote-linux/blob/6c2f849/src/viewer/clipboard.rs#L124-L130) 与本仓 `host-rust/src/viewer/clipboard.rs` 一致。Mac 仅发格式通告（case 9），支持 `public.utf8-plain-text` 按需取数，Windows 继续发文本请求（case 10）。Mac 富格式和分包支持见上方专项验证。 |
| 其他来源 | [panxuc/uur](https://github.com/panxuc/uur/tree/8d8bff5) 是 Linux 兼容层。[openuur 的输入实现](https://github.com/Jel1ySpot/openuur/blob/fdb95a0/src/desktop/input_map.rs) 处理 Mac 作为控制端。本仓 `host-rust/src/file_trans.rs`、`terminal.rs` 提供协议参考。Mac 的权限、路径与终端交互仍需按验收清单实测。 |

上游曾报告 [CONTROL 未打开](https://github.com/VallierDev/uu-remote-linux/issues/233) 和 [Mac 首帧丢失](https://github.com/VallierDev/uu-remote-linux/pull/277)。本次沿用现有视频与重试路径。上述检查仍需实机完成。

## 改动索引

| 目录 | 文件与职责 |
| --- | --- |
| `entry/src/main/ets/pages/` | `DeviceListModel.ts`、`Devices.ets`、`LivePreviewModel.ts` 处理设备识别、入口与观看资格。 |
| 同上 | `AuthClient.ets`、`SessionClient.ets`、`RemoteDesktop.ets`、`RemoteConnectionModel.ets`、`RemoteOperationsPanel.ets`、`RemoteToolsRail.ets` 处理会话生命周期与工具隔离。 |
| 同上 | `RemotePreferences.ets`、`KeyboardShortcutModel.ts`、`HardwareInputModel.ts`、`RemoteKeyboardKeys.ts`、`RemoteKeyboardDock.ets`、`PcKeyboardWindow.ets` 适配键位及快捷键。`RemoteCursorModel.ts` 处理光标。`AdvancedClient.ets`、`AdvancedPanel.ets` 处理剪贴板。 |
| `entry/src/main/ets/pc/` | `PcKeyboardWindows.ets` 给独立键盘窗口传递目标平台。 |
| `entry/src/main/cpp/` | `napi_init.cpp` 与 `types/libs3c/index.d.ts` 支持撤销剪贴板同步和取消设置请求，按数组长度注册 NAPI 属性，确保导出 `cursorState`。 |
| `rust/src/` | `devices.rs`、`session.rs` 校验设备和房间。`peer.rs` 绑定平台、限制工具、调度心跳。`input.rs`、`cursor_shape.rs`、`clipboard.rs`、`clipboard_rich.rs` 处理输入、光标与剪贴板。`center.rs`、`advanced_controls.rs`、`setting_wait.rs` 处理安全能力、显示档位和等待取消。 |
| `scripts/` | `test-device-list.cjs`、`test-remote-recovery.cjs`、`test-keyboard-dock.cjs`、`test-hardware-input.cjs`、`test-cursor-shape.cjs`、`test-paste-proxy.cjs` 覆盖入口、释放、键盘、光标和剪贴板。`test-display-model.cjs`、`test-macos-privacy-lock.cjs` 覆盖多屏、分辨率、隐私与锁屏。 |
| `entry/src/main/ets/pages/` | `TerminalSessionModel.ts`、`PortMappingRules.ts`、`RemoteFilesModel.ts`、`FilesDestinationModel.ets` 处理工具提示、权限与路径。 |
| `rust/src/` | `session.rs`、`peer.rs` 复核工具权限和会话角色。`terminal_client.rs`、`wire.rs`、`port_mapping/`、`file_protocol.rs`、`files.rs` 处理终端、映射和文件传输。 |
| `scripts/` | `test-macos-batch2.cjs`、`test-port-mapping-rules.cjs` 等覆盖工具授权、路径、观看撤销和规则隔离。 |
| `docs/` | `MACOS-CONTROLLED.md` 记录依据与验收方法。 |
