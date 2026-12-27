# Mac 自动解锁（动作 15）凭据隔离与登录窗口投递方案

在自有 Mac 的操作会话中，按设备单独设置自动解锁。需要 Mac 报告当前锁定且支持自动解锁。登录窗口的实际投递与失败回报仍需实测。

## 1. 凭据严格隔离模型 `(account, deviceKey, platform=4)`

1. **独立绑定槽位**：`Lab` 保留原 `desktop`（仅 Windows，`platform=1`）不动，新增独立 `mac_desktop: BoundDesktop`（仅 `platform=4`）。协助码加入、观看模式（`watch=true`）、独立工具会话（`filesOnly/catalogOnly/lockOnly/terminalOnly/portMapping`）均不创建 `mac_desktop`，统一重置为 `Default`。
2. **独立哈希域与平台因子**：
   - Windows 保持 `"UUHarmony/WindowsUnlock/1"` 原文不变（存量凭据别名与哈希不受影响）。
   - Mac 使用域分隔串 `"UUHarmony/MacUnlock/1"`，输入按长度前缀编码 `(user_id, client_id, platform=4, device_key)`。即使账号和 `device_key` 相同，Mac 与 Windows 的 scope 哈希也完全不同；`account.user_id` 或平台改变立即使 `account_device` 不匹配而失效。
   - `BoundDesktop` 记录 `platform`；`current()` 要求 `c.logged() && !c.suspended`、设备列表中该 `key` 行的 `fields.platform == self.platform` 且 `fields.status == "CONNECTED"`，并复用既有信令答案 SDP SHA-256 与 DTLS `a=fingerprint:sha-256` 证书钉扎 + `peer::bind_unlock(generation, scope, platform)`。
3. **独立 Asset Store 命名空间**：`napi_init.cpp` 新增独立 NAPI 导出 `macUnlockEnroll/Status/SetEnabled/Delete/Use`（不复用 `windowsUnlock*`），走独立的 `s5_mac_unlock_*` C ABI（只接受当前账号槽位、房间代际及 `platform=4` 上下文），别名固定为 `uus5.mac.password.v1.<scope64>`，与 Windows 的 `uus5.windows.password.v1.` 前缀永不交叉读写。记录内部仍做 `SameUnlockDevice`（前 64 位 scope）一致性比对，不一致只返回 `peer_identity_changed`（需重新设置密码），绝不提交旧凭据。
4. **Peer 与角色复核**：`peer.rs` 记录 `unlock_platform`。平台 4 绑定要求 `p.mac_target && !p.assist && !p.watch` 且非 files/catalog/lock/terminal/mapping 独立会话；`unlock_transport` 同时校验 `p.assist == false`、`unlock_platform` 与 `p.mac_target` 匹配。观看切换、退出会话、换账号、设备下线或平台字段变化都会撤销/拒绝。

## 2. 动作 15 投递、登录窗口确认与重试上限

- **报文与通道**：继续使用 `unlock.rs::desktop_packet` 生成 `SimpleAction{1:15, 2:{"key":password}}` 的 Message 3 二进制封包，经 TEXT 通道（`channels[1]`）`send_text_bytes` 发送（与 Windows 现有路径一致，不经过键盘输入事件或剪贴板）。
- **投递前门禁**：Mac 分支不复用 Windows 的一次性 `UnlockLifecycle::reserve()`，改由 `Center` 内独立的 Mac 门禁判定（`UnlockLifecycle` 代码路径与规则不变）：
  - 必须满足 `unlock_active()`、`remote_locked == Some(true)`、`auto_unlock_supported == Some(true)`、当前无在途未确认请求（`mac_unlock_pending == false`）；
  - 本 peer 在编码成功、提交传输前占用尝试次数。已占用次数必须小于上限 `MAC_UNLOCK_MAX_ATTEMPTS = 2`（即每次连接最多 1 次自动尝试 + 最多 1 次用户主动重试）。
- **确认状态机**（在 `Center::observe` 内观察，不记录密码或报文正文）：
  - **成功确认**：收到有效 `SecureDesktopState { locked: false }`（`remote_locked` 变 `false`）→ 清除 `mac_unlock_pending`，标记已解锁并清除重试阻断。UI 显示「电脑已确认解锁」。
  - **拒绝/失败确认**：在 `mac_unlock_pending` 期间收到 `Message 12 ReportError` 且 `error_code = field 2 = -5`（Mac 官方解锁失败码）→ 结束 pending、累计 `mac_unlock_failures`。未达上限时允许用户手动再试 1 次（绝不自动循环重发）；达到上限后返回稳定原因码 `mac_unlock_retry_exhausted` 并禁止本次连接再次投递。
  - **超时兜底**：pending 超过 15 秒未收到已解锁回报或 `-5` 报告 → 清除 pending 并计 1 次失败（防 Mac 密码框卡死导致状态悬挂），同样受 2 次上限约束。
  - 本地发送失败（通道关闭/超时）不伪造成功；编码失败不消耗次数。进入传输后即使本地超时，也保留已占用次数以防对端实际收到，不计为密码拒绝，返回非致命 `sent:false`。
  - 重试计数由本次连接的 Rust 内存门禁在 peer 锁内原子记账（`Center.mac_unlock`，解锁成功或 UI 重建均不重置次数），不依赖跨进程持久标志；进程重启或重连建立新 peer 后重新计数（新 peer 上限仍为 2）。Asset label 的第 135 字节在 Mac 分支保持 `0`，每次投递前 `s5_mac_unlock_permitted` 都实时查询 Rust 门禁。Mac 面板另提供「立即尝试自动解锁」手动重试入口（未达上限且已开启时可用）。
- **非致命中文提示**：Rust/原生层只返回固定英文原因码；ETS 映射为固定中文文案（不含任何服务器错误正文、不含密码、不含设备凭据哈希）：
  - `mac_unlock_retry_exhausted`：「自动解锁已连续未成功，已停止重试以防账号被锁定；请在 Mac 本机手动解锁。」（会话保持连接）
  - `mac_unlock_rejected`：「Mac 未接受该登录密码，请确认密码后手动重试一次或在本机解锁。」
  - `mac_unlock_unconfirmed`：「Mac 登录窗口暂未确认解锁，请在电脑本机查看登录状态。」
  - `peer_identity_changed` / `unlock_state_unknown` 等沿用安全重设密码或手动解锁提示，均不中断桌面、不关闭会话、不触发断连。

## 3. 明文密码保护红线

- 密码只存在于：ETS 密码输入框局部变量（提交后立即清空）→ NAPI `Work.input` / `UnlockRecord.bytes`（析构与工作结束 `Wipe`）→ 栈上短生命周期切片 → `Zeroizing<Vec<u8>>` 编码后的封包。进程内明文不跨 NAPI 读取接口返回（无任何密码 getter）。
- 持久化只写入 HarmonyOS Asset Store（`ASSET_ACCESSIBILITY_DEVICE_UNLOCKED`、`ASSET_SYNC_TYPE_NEVER`），标签 label 中**只放非密元数据**（scope、证书摘要、开关位、状态位），密码只放在加密 secret blob。
- 所有日志（`hilog` / `log` / `eprintln`）、错误 JSON、诊断快照只输出 `error`/`reason` 固定码与计数/布尔状态，绝不输出密码、含密码的 JSON/字节、SDP 外的敏感串或原始 `ReportError` 消息字段。

## 4. 回归检查

- 切换账号、设备、房间或观看模式，确认无法使用原会话凭据。保存的密码须为非空且不含 NUL 的字符串，最多 1024 个 UTF-8 字节。
- 独立验证 Windows 原凭据仍可用。关闭或删除 Mac 自动解锁后，隐私壁纸上传权限应保持不变。
