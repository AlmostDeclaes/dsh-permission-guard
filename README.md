# 权限守卫 · Permission guard

为 DSH `0.3.0-rc.1` 重做，并已适配至 `0.4.0-rc.1` 的会话权限插件（`@local/dsh-permission-guard` v2.1.0）。它保留 DSH 原生沙箱作为唯一执法层，用官方组件恢复权限控件，并补上模型可主动申请、用户可编辑的授权流程。

> **制作说明**：本插件从需求分析、协议调研、设计、编码、测试、界面验收到文档与发布，全程由 AI 编程代理（DeepSeek Harness）制作；用户负责提出需求、确认授权并验收。

## 使用界面

- **权限按钮**：复用 `@deepseek-ai/dsh-client-ui-primitives` 的官方 `Menu`、`RiskConfirmation`、`PermissionIcon*` 和 `IconChevronDownOutlineRegular`，不再手写菜单或风险弹窗。原版的勾选状态、三档/自动模式、风险勾选确认、键盘操作由官方组件负责。**生成期间也可随时点击并确认**：本插件不复用输入栏给其他工具的 `locked` 禁用状态，只在本插件自己的提交中或会话离线时禁用；会话绑定在首次渲染后才就绪或重启恢复时，轮询会自动解除过期的离线状态。切换立即更新 DSH 原生预设与账本；插件不会在切换时向模型 `inject`，模型在下一次原生请求的运行时上下文中看到新权限（DSH 原生 `setSandboxMode` 对后续受限调用立即生效，模型可见的策略上下文在每个新请求前读取）。
- **非活跃子代理**：点开其他会话中已经停止、没有活跃会话实例的子代理时，权限控件按官方 `PermissionSelect` 的只读 `Custom` 外观显示（本插件中文/英文字典沿用官方名称规则），不轮询 `permission-guard` 账本，不显示内部会话 UUID 或 `session is not live` 错误，也不会打开切换菜单。
- **临时额度显示**：临时授权激活时，按钮显示申请的权限名及实时余额（`· 剩余 N 次` 或 `MM:SS`）。剩最后一次、最后 30 秒或达到 80% 阈值时转为黄色告警。
- **临时权限图标**：每次实际消耗临时权限后，在对应 DSH 工具调用行 `[data-chat-call-id]` 原有图标前只加一个黄色的 DSH 官方档位图标，按临时授权的 `target` 选择：仅可查看 / 工作区内修改 / 完全权限（16px，使用官方 `PermissionIcon*` 的 SVG 路径）。不加边框、底色或文字徽标，也不替换任何官方工具渲染器。映射按真实工具 `callId` 关联并持久化在账本中，刷新或重启后仍能重画。**折叠的 PTC 程序调用**：DSH 折叠时会卸载内层 `SubCallList`，此时改为在外层 PTC 根调用行的图标前镜像同一官方黄色图标。内层 `callId` 形如 `<根callId>:ptc:<n>`；仅当这批已扣费子调用没有任何对应行挂载在 DOM 中时，才在外层根行显示一个图标（多个隐藏子调用取最高权限档位的图标），展开后自动移除外层图标、只保留各内层行原图标，不重复显示，不改 DSH 折叠组件、不新增文字或徽标。
- **用户撤销临时权限**：只要存在生效中的临时授权（按次数/按时间额度，或已领取的一次性凭证），点击权限按钮打开的菜单就会多出「撤销临时权限」按钮（破坏性样式）。点击后无需二次确认，立即清除该会话全部临时授权并恢复基础权限；永久预设不受影响。
- **按钮闪烁**：扣减成功时，该权限所有者当前会话的按钮会以黄色闪一下（650 ms，支持减少动效偏好）。一次性凭证同样会闪；子代理消耗自己的额度只闪子代理的按钮，不误闪父代理。

## 模型工具

| 工具 | 作用 |
| --- | --- |
| `permission_request` | 向用户（根代理）或直接父代理（子代理）申请权限。`targetMode` 是 `read-only / workspace-write / danger-full-access`；`grantType` 是 `once / count / time / permanent`，必须给出简洁具体的原因。 |
| `permission_relinquish` | 模型自撤：只丢弃未用完的 `count/time` 额度，立即恢复基础权限；一次性凭证与永久切换不可用它撤销。用户则可通过权限菜单的「撤销临时权限」立即清除全部临时授权（含一次性凭证）。 |
| `permission_review` | 父代理审核子代理申请：`approve / reject / escalate_to_user`，可修改授权类型与数量。 |
| `permission_subagent` / `permission_subagent_fork` | 创建新/继承上下文的子代理时显式指定其权限，不得超过父代理当前有效权限。 |

另注册运行时 `permission-guard` 技能；首次权限失败时只注入一次该技能；每会话的「已注入」标记写入账本，插件热重载或 DSH 重启后仍保留。同一模型步骤内的重复失败不会重复注入，后续失败只附一条简短提醒。

### 四种授权

- **仅此一次 (`once`)**：下一次实际越过原权限的操作使用一张一次性凭证；普通不越权的读写不消耗，也不长期抬高权限。
- **按次数 (`count`)**：模型填写期望次数，用户可在审批面板改成任意其他类型和实际数值。只有实际越过原权限的操作才扣 1 次。
- **按时间 (`time`)**：模型填写分/秒，用户可改。只在模型思考/生成时计时；工具执行、等待审批、空闲、进程停止均不计时。每个实际使用临时权限的操作都会消耗一次使用记录并标记。
- **永久 (`permanent`)**：真正调用 DSH 原生 `permissionPresets.set` 改变基础权限；以后不会自动过期。若属于提高权限，审批面板还要再通过官方风险确认并勾选已知风险；降级或同档不弹永久升级警告。

配额提醒：**普通成功使用不逐次注入回执**（按钮实时余额与黄色调用标记不受影响）。剩余 20% 阈值只提醒一次，最后 1 次与最后 30 秒各提醒一次；这三种提醒都会说明如不够用可再次调用 `permission_request` 追加额度。额度耗尽时单独提醒临时权限已结束、原基础权限已恢复；如仍确实需要可重新申请。

### 怎么判断一次调用真的要临时权限

不按工具名猜，也不按模型“声称”扣费。DSH 原生工具收到 `sandbox_permissions` 后，由沙箱层确认目标模式并调用 `approval.request`；请求中携带真实 `toolName` 与 `callId`。宿主/客户端在真正放行这次升权前调用 `claimEscalation`，账本按 `callId` 原子扣减一次并返回 `allowed-once`。结果：

- 在基础权限内的读取或写入不会触发审批，不会扣次数/时间；模型即使拿着临时额度做普通事也不收费。
- 真正越界的 shell 命令（如 `bash` / `pwsh`）、文件写入、外部命令以及 PTC 内层调用（只要走原生升权）会触发，并由 `claimEscalation` 标记为临时权限使用。
- 重复 `callId` 不会重复扣费；耗尽的授权不会放行。
- 模型自己不能调用 `claimEscalation` 或 `manualSwitch`：它们是仅连接内可供本插件客户端调用的 RPC；模型工具只能提出申请或自撤。

原生调用是否可用某临时授权，最终仍由 DSH 沙箱决定；插件只自动回答“这次原生升权请求”。

## 审批面板与权限申请

审批面板由输入框 composer 的插件卡片呈现。普通申请中，用户可把模型请求的任意类型改成 `once/count/time/permanent`，并编辑实际次数或分秒；批准后按实际选择生效。取消/拒绝/超时均不放行也不扣现有额度；切换永久权限失败会留在面板显示错误。

**追加额度（Top-up）**：模型已有生效中的 `count` 或 `time` 临时额度时，继续用同一个 `permission_request`，传相同的 `targetMode` 与相同的临时类型及要追加的 `count` 或分秒即可。弹窗仍是同一个可编辑面板，但追加模式**不提供「仅此一次」**：次数只能加次数，时间只能加时间（也可选择永久）；次数追加保留原剩余并累加总额，时间追加保留原剩余并累加总时长，并重置新阶段的安全提醒。追加请求与普通申请走同一审核链（子代理由直接父代理审核，父代理不知道或超出能力时可转交用户）；服务端也拒绝在追加时选 `once` 或切换到另一临时类型。若需要换成另一种限时类型或改变目标，先 `permission_relinquish` 放弃剩余额度再申请。时间表单的输入顺序为输入框在前、单位在后（`x 分 y 秒`）。

`permission_request` **始终**走插件自己的浏览器表单通道：权限按钮每 500 ms 拉取的会话快照里带上 `pendingUserRequests`，客户端把它注册为 composer 审批卡片，用户仍然必须点“同意授予/拒绝”。不走 DSH 原生 `approval.request()`：原生卡片只有“拒绝 / 允许一次”，不能携带可编辑的类型与实际额度。无论基础是 `workspace-write` 还是完全权限（含模型申请自我降级），都使用同一表单。这条通道不改变 DSH 原生沙箱或权限默认；模型不能用它自己批准。

若基础不是完全权限、但用户人为把原生 approval policy 设为 `never`，原生沙箱不会发出 `approval/request`，因此次数/时间临时额度无法自动兑现；这种状态下只应批准永久授权，或把审批策略恢复为 `ask`。正常三档预设不会出现这个组合（`workspace-write` 对应 `ask`）。

原生工具的超出基础权限操作：插件在宿主 `approval/request` waterfall 最前层（`{ prepend: true }`）拦截**沙箱升权**请求（原始 reason 为 `escalate sandbox to <mode>...`）。有覆盖的临时额度时，直接认领并返回 `allowed-once`；无覆盖时直接返回 `unavailable`（fail closed），不进入 DSH 自带的浏览器审批桥，也不再弹“允许一次 / 拒绝”卡片。随后 `tools/post-execute` 给模型注入引导，要求调用一次 `permission_request` 申请可编辑授权。非沙箱类的原生审批不拦截，保留 DSH 原有处理。

## 子代理

- 每个代理按自己的 `agent.id/sessionId` 有独立账本、基础权限和余额。打开子代理会话时按钮读取该子会话自己的状态。
- `permission_subagent*` 创建时指定子权限。低于父基础权限：在 `subagent/start`（DSH 写完继承策略后、提交初始任务前）写入子代理自己的基础预设，避免被继承覆盖。高于父基础权限：只可从父代理当前 `count/time` 临时额度划拨，**全部剩余额度**转给子代理并成为子代理独立同类型额度，父余额相应扣减；独立计时/计数，不共享。没有可用额度则返回 `requires_escalation`，让父代理先申请或降低要求。
- 子代理的 `permission_request` 通过 `subagents.sendMessage` 发给直接父代理并阻塞。父代理必须调用 `permission_review`：在自己基础权限内的授权可直接批准；高于父基础权限只能用父自己的同类型临时额度划拨；否则 `approve` 返回 `requires_escalation` 且申请保持等待，父可 `escalate_to_user` 让用户编辑表单。父代理自批会记录独立子额度并扣父额度；只是把父基础权限覆盖的请求转给子代理不扣父额度。

## 拒绝引导与防碰壁

`tools/post-execute` 只把**结构化的失败结果**（`isError: true`）当作候选，并仅读取其规范化的 `error.message`；成功工具输出里引用拒绝日志、源码或测试文案不会触发提示。识别为 DSH 原生沙箱/审批拒绝后，只向下一轮模型上下文追加提示，不重写工具结果、不重试、不代授权：

- **首次权限失败**：只注入一次完整的 `permission-guard` 运行时技能（开头即写明立即行动：不要重试或绕过；确实需要时申请一次最窄足够权限），不再同时追加另一条重复的短通知。
- **PTC 在根调用结束统一注入**：内层子调用不各自返回 `additionalContexts`；首次失败得到的技能/提醒先按 `rootCallId` 暂存，到根 `run_code` 的 `tools/post-execute` 才作为一条上下文消息交付。同一模型步骤内的多个失败仍共享 `ToolStep` 去重，只保留最早的一份引导；新的模型步骤失败才附一条简短提醒。
- **逐次扣费、静默记录、只报保护性节点**：每次真实升权仍逐次扣费、逐条标黄并写入 `recentUses`，但普通成功使用不再生成或注入用量回执。只有进入最后 20%、仅剩最后一次、仅剩最后 30 秒（均附可再申请追加的提示）和额度耗尽（告知原权限恢复）会产生模型上下文提醒；同一次扣除同时命中多个阈值时合并到一条消息。PTC 内层提醒仍延迟到根调用统一交付，因此一个根内跨过多个节点时最多得到一条合并消息。
- **后续再次失败**：技能不重复发送，每个新的模型步骤只附一条简短提醒；同时仍按当前授权状态说明应如何正确重试或申请。
- 首次沙箱拒绝且没有生效授权：停止换命令/换路径/换工具；如果任务确实需要，只调用一次 `permission_request` 申请最窄足够权限，并说明原因。
- 已有覆盖的一次性/次数/限时授权：明确告诉模型无需再次申请，只重试**完全相同的操作**一次，并带 `sandbox_permissions` 与理由；插件自动扣额放行。
- 无覆盖的原生沙箱升权：不弹原生卡片，工具返回 `sandbox escalation ... no approval channel is available`，引导模型改走一次 `permission_request`。
- 用户拒绝/取消：停止并解释，不自动重试或绕过。

## 安装、停用与回滚

仓库：<https://github.com/AlmostDeclaes/dsh-permission-guard>。克隆后，安装必须由用户在确认后执行 `plugin_manager install_bundle`（或 DSH 官方插件管理界面），不要手改 profile 清单。

- 安装后按 DSH 提示重载/重启；若需要重启桌面端，先征求用户同意。
- 停用：在「插件」中关闭 **权限守卫**，重启后恢复官方控件与原生权限控制。
- 回滚：插件管理器卸载；不修改全局权限默认值，不安装服务/端口。
- 运行时账本：`%DSH_PROFILE_DIR%\permission-guard\ledger.json`（测试可用环境变量 `DSH_PERMISSION_GUARD_STATE` 覆盖；空字符串禁持久化）。保存权限档、临时额度/已用 ID、次数/时间余额、最近使用记录以及每会话是否已注入过技能的标记；不保存模型输出、对话内容或凭据。模型生成中的墙钟基准不持久化，重启不会对停机时间计费。

## 安全边界与已知限制

- 不是新沙箱：DSH Windows ACL/沙箱/原生审批仍是执法者。永久授权与 DSH 原生切到 Full access 等同；此后没原生审批提示，请用权限按钮随时降级。
- 一次/次数/时间经拦截原生升权后自动应答；无覆盖时返回 `unavailable` 失败关闭，不弹原生卡片，也未绕过原生沙箱或改写沙箱策略。
- 撤销/手动切档会清除或取代未用完的临时额度并恢复基础权限；已经完成的操作、永久切换与历史黄色标记不会撤回。
- 超时/取消等状态只释放等待；子代理请求等待 30 分钟超时。
- 识别只针对 `isError: true` 的工具失败，并仅使用 `error.message`；成功结果中引用拒绝文案不会误报。极端情况下，一个确实失败的命令若其规范错误文本恰好完整引用这些标记，仍可能多注入一条提示，但不会改变权限或账本。
- 黄色临时权限图标基于 DSH 0.3.0-rc.1 的 `data-chat-call-id` DOM 契约与官方 `PermissionIcon*` SVG 路径；DSH 升级若改动属性或主题 token，需要更新 `client.js`（可降级为按钮余额仍工作，不影响权限安全）。
- 若基础不是完全权限、但用户人为把原生 approval policy 设为 `never`，DSH 在进入 waterfall 前直接返回 `rejected`，因此次数/时间临时额度无法自动兑现，见上节。

## 开发与验证

零构建、无第三方运行时依赖（仅 Node 内置 + DSH 注入的 React/官方 primitives）。

| 文件 | 职责 |
| --- | --- |
| `index.js` | Host 注册工具/技能/RPC/事件、子代理包装、拒绝引导注入 |
| `client.js` | 权限按钮、官方 Menu/RiskConfirmation、审批卡片、按钮闪烁、调用行黄色标记 |
| `lib/ledger.js` | 纯账本：四种授权、计数、时间、分配、撤销、序列化 |
| `lib/service.js` | 授权服务、申请记录、用户/父代理审核、自动应答、持久化 |
| `lib/protocol.js` / `lib/notices.js` / `lib/guidance.js` | 参数校验、模型提示、拒绝识别 |
| `skills/permission-guard/SKILL.md` | 运行时技能正文 |

单元测试（受限终端里逐个直接运行；`node --test` 子进程派发会被本机沙箱拦为 `spawn EPERM`）：

```powershell
cd dsh-permission-guard
node test/ledger.test.mjs
node test/service.test.mjs
node test/guidance.test.mjs
node test/client.test.mjs
node test/host.test.mjs
```

覆盖四种授权、次数只在真实升权扣减、一次性不透支、普通成功使用静默、20%/最后一次/最后 30 秒提醒含追加邀请、耗尽恢复通知、同类型次数/时间追加不覆盖且禁止 `once`、用户编辑实际增量、时间输入框在前、限时仅在生成时计费、撤销/切档、重启持久化、父代理审核与额度划拨、`never` 策略下的浏览器表单回退、`callId` 映射/黄色标记/一次性闪烁记录、子代理分配顺序、拒绝引导、每会话技能只注入一次（含跨插件重载），以及 rc.2 可选服务延迟出现时的 RPC 路由、模型工具与运行时技能注册。

## 运行验收记录（2026-12-15，DSH 0.3.0-rc.1）

- 已安装并在当前桌面 GUI 热重载；Client 插槽检查确认 `conversation.input.permission` 由优先级 -100 的插件控件接管（原生为 0，数值越小越优先）。
- 通过插件权限菜单在 `workspace-write` ↔ `danger-full-access` 间切换：官方 `Menu` / `RiskConfirmation` 弹窗、风险勾选、账本同步均通过。
- `permission_request`（完全权限，按次数 2）在真实 GUI 显示可编辑表单并被用户批准；返回 `ok:true / kind:count / grant.remaining:2`，账本持久化。
- 两次在工作区外写入文件的真实 PTC 内层调用均自动放行，账本依次 `remaining 2→1→0`、`uses 0→1→2`、`exhausted`；按钮显示「完全权限 · 剩余 1 次」告警并自动回到「工作区内修改」，提示消息在 2→1（剩最后一次）和 1→0（耗尽）时注入。
- 额度耗尽后原始越界写入被 Windows ACL 拒绝，文件未创建；额度仍为 0/2。无覆盖时带 `sandbox_permissions` 的升权返回 `sandbox escalation ... no approval channel is available` 并注入 `permission_request` 引导，期间没有再弹原生审批卡。
- 图标最终验收：修复后重新授予一次临时完全权限并越界写入，底部新调用行只显示黄色官方 Full-access 小图标，紧贴在原有 `>_` 图标之前，无边框、底色、右侧徽标；不再悬在外层块中间。另一次同类授予（once）也验证了临时权限用完自动恢复。`data-permission-guard-temp-mode` 对 read-only / workspace-write / danger-full-access 三种图标的映射由客户端单测覆盖。
- 模型自撤验收：用户把模型期望的「完全权限、按次数 2」在表单中改为「完全权限、按时间 01:00」并批准；模型没有执行任何越界操作，随即调用 `permission_relinquish`，返回 `Self-revocation succeeded: discarded 00:56 unused active time`，账本中该 `time` 额度为 `revoked / remainingMs:0 / uses:0`，基线仍为 `workspace-write`，按钮回到「工作区内修改」。
- 用户主动撤销验收（追加）：临时按次数授权生效（剩余 3 次）时，打开权限菜单实际出现红色危险行「撤销临时权限」；点击后账本中的活动额度立即变为 `revoked`、`remaining:0`，有效权限回到 `workspace-write`，按钮随即显示「工作区内修改」。用户撤销不改永久预设；一次性/计时/按次数统一清理由服务端单测覆盖（48 项测试通过）。
- HMR 注意：客户端改动可经 HMR 立即更新，但宿主 RPC/服务改动只有重载插件（停用/启用或重启）后才生效；仅更新客户端时点击撤销会显示 `unknown permission-guard endpoint`。
- 待人工或后续确认：计时授权的倒计时条与时间警告、用户在表单中改选永久时的二次风险确认、输入非默认的分钟/秒数、子代理审批/额度划拨。这些逻辑有单元测试覆盖，但未逐项在真实 GUI 点击验收。

### v2.1.0：DSH 0.4.0-rc.1 升级兼容

- **问题**：DSH 自动升级到 `0.4.0-rc.1` 后，桌面日志显示 `skipping profile bundle "@local/dsh-permission-guard": ... requirements {"engines.dsh":"^0.3.0-rc.1"}`。插件代码与账本没有问题；旧声明把整个 0.4 系列都排除在 SemVer 范围之外，启动器因此整包跳过，五个权限工具和客户端控件都没有加载。
- **修复**：`package.json` 升至 `2.1.0`，`engines.dsh` 从 `^0.3.0-rc.1` 改为 `^0.3.0-rc.1 || ^0.4.0-rc.1`，保留旧版支持并接受 `0.4.0-rc.1` 及后续 0.4 prerelease/正式版；没有使用任何版本豁免。
- **0.4 接口核对**：按升级指南 v0.4.0-alpha.3 → v0.3.0-rc.4 核对插件实际使用的面：`tools.register`、`tools/post-execute` 的 `additionalContexts`、`approval/request` 的 `allowed-once` 词表、`permissionPresets.set(session,name)`/`current(session)`、`ctx.subagents.startActivation`、`conversation.input.permission`/`conversation.composer` 客户端插槽及官方 `Menu`/`RiskConfirmation` 入口都保持兼容；本插件已经使用 `ctx.on(..., { prepend: true })` 对象参数，无需迁移。`llm-type-map-declarations` 只影响 TypeScript 声明，纯 JS 运行时消息结构未变。
- **验证**：现有 62 项单测全部通过（ledger 14、guidance 11、host 12、service 19、client 6）。真实 DSH 0.4.0-rc.1 中 `plugin_manager.set_bundle('@local/dsh-permission-guard', enabled=true)` 返回 `application: applied`；五个权限工具重新出现在运行时会话，`permission_relinquish` 正常返回本会话无剩余临时额度；客户端 `Slots` 检查 `conversation.input.permission` 的占用者中本插件（priority -100）`active:true`，官方内置项（priority 0）被覆盖。账本及历史会话保留，未清除或重建；未调整其他插件或版本豁免。

- **原因**：`ToolCallBranch` 给外层 PTC 根行和内层子调用都写了 `data-chat-call-id`；使用记录里的 `useId` 是 `<rootCallId>:ptc:<n>`。展开时内层行挂载，现有精确匹配能正常标黄；折叠时 `ProgramCallBranch` 不渲染 `SubCallList`，内层行整个从 DOM 消失，外层根行 ID 又不等于任何 `useId`，于是图标看不到。
- **修复**：`paintTemporaryUseMarks` 先记录当前已渲染的全部 `callId`。对没有直接使用记录的根行，按 `${id}:` 前缀查找对应子使用；如果找到子使用且它们没有任何行渲染在 DOM 中，就给根行写同一组 `data-permission-guard-temp-*` 属性，复用已有的官方黄色 `PermissionIcon*` 路径和 `::before` 位置样式。多个隐藏子使用的 `target` 不同时取最高档位的图标，诊断标签取最新一次使用；前缀必须带冒号，不会误标相似 ID。展开后子行存在，根行不再聚合、旧属性会被清除；快照里没有使用时也会清除外层标记。
- **验证**：`test/client.test.mjs` 新增动态 DOM 回归：折叠根行仅挂载根和无关行时出现官方图标标记并选最高权限档；展开挂载两条内层行后根标记移除、两条内层各自标黄；再次折叠恢复外层；空快照清除全部属性。客户端 6 项、其余 56 项，共 **62 项全部通过**。本次客户端改动支持已运行插件热更新，实际折叠外观需在会话里收起该 PTC 调用后目视确认；未改 Host/账本或权限逻辑。

### v2.0.8：生成期间权限按钮置灰且重启后不恢复

- **根因**：`PermissionControl` 用首次渲染时的 `!isLive()` 初始化 `offline`，并让轮询副作用在 `offline` 时直接 `return`；DSH 刚重启打开会话时 `ctx.sessions.binding(sessionId)?.session` 尚未就绪，`offline=true` 就被永久锁住，即使会话早已活跃、账本正常也永远不再拉快照。与此同时触发器与 `RiskConfirmation` 还把 composer 传入的 `locked` 当作禁用条件；生成期间的 `locked` 把按钮置灰。
- **修复**：轮询不再因 `offline` 提前停止；每 500 ms 检查 `isLive()`，只要绑定已就绪就清除 `offline` 并读取新快照，成功返回也清除；归档/真正未知会话仍不发起无谓的 `snapshot` RPC，再次变为活跃时自动恢复。触发按钮、风险确认和目录重试只受插件自身 `busy`（提交中或离线）控制，不再因 `locked` 置灰。切换仍调用 DSH 原生 `permissionPresets.set` 并同步账本；切换不调用 `agent.inject`，因此模型只在当前回答结束后的下一次请求中获得新的权限上下文，不会收到插件的提前通知。
- **验证**：`client.test.mjs` 更新旧断言，检查不再存在 `if (offline) return undefined`、含活跃时 `setOffline(false)` 与成功快照恢复、且不再存在 `disabled: locked || busy`。全部 61 项测试通过。实际桌面窗口辅助功能树在模型正在生成时显示 `Button expanded=false "访问模式，当前：工作区内修改"`（未标记 `disabled`），且本次未代替用户点击或修改权限设置。

### v2.0.7：提醒噪声、追加额度、时间输入顺序与每会话技能只注入一次

- **逐次提醒噪声**：删除 v2.0.6 对每次权限使用都生成的成功回执（包括普通顶层工具和 PTC 根汇总），只保留保护性提醒：剩余 20% 一次（`count80/time80`）、最后一次（`countLast`）、最后 30 秒（`time30`）及耗尽（`exhausted`）。前三种都附带 `If this is not enough, you may call permission_request again to request additional quota from the user.`；耗尽提示明确 `original standing permission is restored`。两种计数阈值同时命中时由 `warningsMessage` 合并在同一条上下文中；限时耗尽只注入一次恢复提示。黄色调用图标、按钮实时余额和闪烁逻辑保留。
- **同工具申请追加**：已有生效 `count/time` 时再次调用 `permission_request`，传相同 `targetMode` 和相同临时 `grantType` 即识别为 top-up。`getRequest` / `pendingUserRequests` 返回 `topUp` 与 `topUpKind`；追加弹窗只有当前类型与永久可选，不能选 `once`，并显示「模型申请追加」和累加说明。批准后 `ledger.addGrant` 走同类型同目标合并：`total` 与 `remaining` 均加上用户实际批准的新增量（次数/毫秒），不重置旧余额；激活消息使用实际编辑后的增量。服务端在直接批准、父代理自批、用户升级路径均拒绝追加时选择 `once` 或其他临时类型；错误申请返回 `increase-required` / `increase-must-match`，并指引同类型同目标追加或先自撤再切换。
- **工具/技能说明**：`permission_request`、`permission_review` 描述与运行时技能新增加速追加说明（含示例「原 4 次用掉 2 次再申请追加 2 次→总共 4 次，保留剩余」）；保留旧的首次失败引导，并提示三种阈值提醒都可申请追加。
- **时间表单顺序**：`buildTimeFields` 先渲染 `<input>` 再渲染单位后缀，中文为 `[x] 分 [y] 秒`、英文为 `[x] min [y] sec`；`aria-label` 仍为可访问名称。
- **每会话只注入一次完整技能**：原 `skillInjected` 仅在插件闭包内存中，热重载后清空会重发整份技能。现把 `skillInjected` 标记存到账本所有者并随 `save()` 持久化，`fromJSON()` 恢复；`service.claimSkillInjection()` 原子认领，首个失败发技能，以后（包括新 host 实例/热重载后）仅发简短提醒。旧账本没有该字段的会话首次升级后会再收到一次技能，随后持久记住；无会话注册表的纯单元环境回退到内存。
- **验证**：`ledger` 14、`guidance` 11、`host` 12、`service` 19、`client` 5，共 **61 项全部通过**。新增用例覆盖次数/时间追加合并、编辑增量、禁止 `once`、不同临时类型拒绝、阈值/最后提醒的追加邀请、耗尽恢复文案、时间输入在前，以及同一会话跨插件 host 重载不再重发技能。

### v2.0.6：一次 PTC 调用内的多次权限使用重复注入上下文

在 DSH rc.3 的一次 PTC `run_code` 里，模型连续三次调用 `plugin_manager`，账本正确逐次扣减 2→1→0，但每次内层调用都立即把一条 `[permission-guard] This operation used ...` 注入到记录中，导致一次 PTC 出现三条 `上下文注入 · permission-guard`。

- **原因**：`lib/service.js` 的 `_finishUse` 每次扣费都把逐次余额文案排进 `notices`；`index.js` 的 `tools/post-execute` 在每个 PTC 内层调用结束都执行 `drainNotices`，与已按 `ToolStep/rootCallId` 去重的拒绝引导不是同一套路径。
- **修复**：服务层保存结构化的使用回执，`drainNotices` 一次排空时由 `usageBatchMessage` 合并为单个最终摘要（总消耗操作数、最终剩余、最终告警），不再生成中间余额通知；逐次 `recentUses`、黄标与扣费逻辑不变。Host 层让 PTC 内层只把拒绝引导暂存到按所有者+`rootCallId` 索引的 pending 表，根调用结束时把暂存的引导和一次排空的摘要/通知合并成**一条** `createNoticeMessage` 返回。
- **验证**：新增 Host 回归用例模拟按次数 4 次授权、1 次独立顶层使用后，同一 PTC 根内三次 `plugin_manager`/`danger-full-access` 使用：三个内层回调都没有 `additionalContexts`；根只返回一条 `[permission-guard] This PTC call used 3 temporary privileged uses (danger-full-access). 0 of 4 uses remain. ... quota is exhausted ...`，不含中间余额；账本仍记录 4 条独立使用且临时授权为 null。失败链单次引导回归也改为断言在根调用交付。全套 57 项测试通过。
- **rc.3 热重载实测**：重载 Host 后，在同一个 PTC 根调用内依次执行两次工作区外写入与一次清理删除，三个底层操作均成功。账本的计时授权逐条记录 3 次真实使用（grant uses 2→3→4），但只在根调用结束时收到一条 `[permission-guard] This PTC call used 3 temporary privileged uses (danger-full-access). 01:38 of active model-generation time remains.`，没有逐次中间余额提示；随后调用 `permission_relinquish` 主动归还剩余 01:31，授权状态为 `revoked`，有效权限回到 `workspace-write`，两个探针文件均已清理。


## 兼容性更新（2026-12-17，DSH 0.3.0-rc.3）

运行时 `Runtime.getVersion` 返回 `0.3.0-rc.3`；本次实际活跃的是 `desktop` profile（端口 3080、运行时 bundle 列表一致），旧 `core-020` 不是当前 profile。

- **官方升级指南**：从 rc.2 起（`docs/upgrade-guide/README.md` 的 `v0.3.0-rc.2` 节）只有 Chat 工具/工作目录、`computer-use` 同名技能、CUA 默认启用和 CUA 构建清理四项，均不涉及本插件使用的权限、工具钩子或客户端 slot。
- **API 对照**：`dsh-tools/lib/index.js` 与 `dsh-tool-registry-ptc/lib/index.js` 和 rc.2 存档字节级一致；运行时 Inspect 也确认 `tools/post-execute`、`approval/request` 仍是 waterfall，权限预设仍有 `catalog()/current()/set()`，官方客户端仍注册 `conversation.input.permission`，`dsh-agent-loop` 仍向 PTC 嵌套调用传递同一 `ToolStep`。
- **适配**：rc.3 当前 PTC 工具集提供 `tools.bash`，不再有旧示例工具名 `tools.pwsh`；运行时技能示例改用 `tools.bash(...)`，其余 Host 钩子、账本和客户端逻辑通用，无需修改。`engines.dsh` 维持 `^0.3.0-rc.1`，在 SemVer 上已接受 `0.3.0-rc.3`，无需版本豁免。
- **重新安装**：通过 `plugin_manager.install_bundle` 把工作区包安装到活跃的 `desktop` profile，返回 `stage=enable, changed=true, application=applied, version=2.0.5`。安装后 `desktop/package.json` 依赖为 `"@local/dsh-permission-guard": "link:E:/dsh-Default/dsh-permission-rebuild"` 且 bundle 选择已包含；模型工具列表出现五个权限工具、运行时 `permission-guard` 技能可用；在 rc.3 上调用 `permission_relinquish({})` 返回预期的 `nothing-to-revoke`；窗口底部恢复权限控件，客户端轮询也在新 profile 创建了账本。安装时唯一 warning 是此前已有的 `llm-deepseek-account` 配置项（与插件无关）。
- **验证**：56 项单测全部通过；Host 测试额外断言技能示例使用 `tools.bash` 且不再出现旧 `tools.pwsh` 示例。


## 兼容性更新（2026-12-16，DSH 0.3.0-rc.2）

DSH 更新到 `0.3.0-rc.2` 后，可选服务改为异步就绪。本插件在当天暴露出两处同源的启动时序问题，分别由 v2.0.1 与 v2.0.2 修复。

### v2.0.4：空闲子代理的权限控件显示 `custom · session is not live`

从其他会话点开已停止、没有活跃实例的子代理时，底部权限控件显示 `custom · session is not live: <uuid>`。

- **原因**：DSH 只物化活跃会话，`ctx.sessions.binding(sessionId)?.session` 对空闲子代理为空；原生 `permissions` 投影仍给出 `custom`。旧客户端每 500 ms 轮询本插件 `snapshot`，Host 的 `ensureOwner` 因拿不到活跃会话抛出 `UNKNOWN_SESSION`，控件又把异常消息原样拼到模式名后。该子代理从未在本插件建立账户，所以这不是账本数据丢失，也不代表它仍在运行。
- **修复**：`client.js` 在注入时用 `sessions.binding(sessionId)?.session` 判断会话是否活跃；非活跃会话跳过 `snapshot` / `revokeTemporary` 轮询并锁定控件，按官方 `displayPermissionPreset` 的规则显示标题化的 `Custom`。活跃会话的快照 `callGuard` 现在保留 `error.code`，如果会话在轮询途中变为空闲，收到 `UNKNOWN_SESSION` 后立即清掉临时授权显示并转为只读状态，不再把传输错误写进按钮文字。Host 权限判定和账本均未改变。
- **验证**：`test/client.test.mjs` 新增非活跃会话不调用 RPC 且返回只读空快照、活跃会话仍使用 RPC 且错误保留 `code` 的回归；`test/guidance.test.mjs` 11 项、`test/host.test.mjs` 10 项、`test/client.test.mjs` 4 项、`test/ledger.test.mjs` 14 项、`test/service.test.mjs` 17 项，共 56 项全部通过。

### v2.0.3：一次权限失败重复注入三份上下文

在音效会话里一次 PTC `pwsh` 越界写入被拒绝后，界面连续出现三次 `上下文注入 · permission-guard`：事件日志里两条 670 字符的 `[permission-guard] No temporary grant covered...` 字节级完全相同，另一条才是 6423 字符的运行时技能全文。

- **原因**：DSH 的 `tools/post-execute` 对 PTC 每个嵌套子调用和最后的根 `run_code` 各触发一次；v2.0.2 对两次失败各追加一份相同引导，技能则由 `skillInjected` 去重只发一次。且旧逻辑把成功工具输出的文本也拿来做正则匹配，读取包含拒绝字样的源码/日志时会产生伪命中。
- **修复**：`lib/guidance.js` 只接受 `isError === true` 的规范失败结果并检查 `error.message`（同时支持结构化错误码），忽略成功输出与普通 stdout/stderr。`index.js` 用同一 `ToolStep` 对象和 `rootCallId` 对引导去重，覆盖嵌套→根的同一次失败及同一步骤的并行失败。首次权限失败只注入一次完整技能，之后每次新步骤失败只注入一条简短提醒；技能顶部补充了立即行动说明。
- **验证**：`test/guidance.test.mjs` 新增成功输出引用拒绝文本、失败但 stdout 引用文本、规范化错误码的回归；`test/host.test.mjs` 新增首次仅技能、后续仅一条提醒、PTC 子调用与根调用/同步骤兄弟调用去重、无 `ToolStep` 时按 `rootCallId` 去重的回归。54 项测试全部通过。
- **热重载实测**：本会话读取含旧匹配字样的源码成功结果，注入 0 条；首次真实 PTC 越界写入失败（嵌套子调用冒泡到根 `run_code`），事件中只新增 1 条完整技能（6794 字符），无额外提醒；下一模型步骤内两次并发越界写入均被拒绝，事件中只新增 1 条短提醒（887 字符），无技能重复。三处探针写入均未落盘。

### v2.0.1：权限按钮 `transport failure … HTTP 405`

DSH 自动更新后，重启桌面端时所有会话的权限按钮都显示 `工作区内修改 · transport failure for /permission-guard/snapshot: HTTP 405`。

- **原因**：rc.2 的 `connection` 服务由内置插件通过 `ctx.inject` 延迟提供。旧版 Host 只在自身 `apply` 时同步采样一次 `ctx.get('connection')`；当时服务还未就绪，于是静默跳过 RPC 通道注册。POST 请求落到 WebServer 的静态回退路由，得到 `405 Allow: GET, HEAD`。
- **修复**：Host 改用 `ctx.inject(['connection', 'webServer'], callback)`，等两个可选服务都就绪后再调用 `connection.rpc.handle('/permission-guard', handler)`；服务或插件卸载时由 Cordis 自动释放路由。
- **验证**：`test/host.test.mjs` 新增「connection / webServer 晚到后自动挂上 RPC 通道」的回归用例，`test/guidance.test.mjs` 的测试桩同步支持 `ctx.inject`。修复后实际端点不再返回 405：未认证探针改为 `401`（前缀路由已挂载、凭据由 DSH 校验），桌面窗口底部权限按钮恢复为正常的「工作区内修改」。

### v2.0.2：冷启动后模型工具缺失，引导与实际能力不一致

再次冷启动后，新会话的 PTC SDK 里没有 `permission_request` 等工具；模型尝试 `tools.permission_request` 得到 `is not a function`。但本插件的 `approval/request` 拦截和拒绝引导照常生效，所以界面出现「去申请许可」的提示却没有申请入口，`plugin_manager` 等越权操作只能返回 `sandbox escalation ... no approval channel is available`。

- **原因**：v2.0.1 只把 `connection/webServer` 改成注入等待；`tools` 与 `skills` 仍在 `apply` 时用 `ctx.get` 采样一次。冷启动时这两个可选服务尚未提供，五个模型工具和运行时技能被静默跳过。热重载时服务已就绪，因此上一轮热重载验收没有暴露它。
- **修复**：模型工具注册移入 `ctx.inject(['tools'], toolsCtx => …)`，并在 `toolsCtx` 上注册清理效果；运行时技能同理改用 `ctx.inject(['skills'], …)`。服务就绪后自动注册，服务或插件卸载时自动释放。`engines.dsh` 保持 `^0.3.0-rc.1`，没有跳过或放宽版本检查。
- **验证**：`test/host.test.mjs` 新增冷启动回归：`tools`/`skills` 尚未出现时不注册，随后到达时五个工具与 `permission-guard` 技能补齐；`approval/request` 钩子和 RPC 仍正常。50 项测试全部通过。热重载后的实际 PTC `tools` 已包含 `permission_request / permission_relinquish / permission_review / permission_subagent / permission_subagent_fork`，技能目录也恢复了 `permission-guard`。**仍需重启一次 DSH 做最终冷启动验收**（不能用热重载代替）。
