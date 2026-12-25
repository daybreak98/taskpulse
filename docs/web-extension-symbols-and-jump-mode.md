# TaskPulse 网页版扩展：状态符号 / 一键清理 / 复用标签页跳转实现

> 本文件供专家调研、复核使用。对应分支 `feat/web-extension-reuse-jump-symbols`（基于 `fix/web-extension-brush-symbols` / `origin/master` @ `6d40542`），`taskpulse-ext/` 已更新为构建 **v2.2.6**（`data-build = 2026-12-26.1`），相对 master 的本地补丁见 `taskpulse-ext/CHANGELOG-local.md`。

## 1. 状态符号与一键清理（v2.2.3 / v2.2.4，基线功能）

### 1.1 胶囊状态符号（已实现）

- **需求**：在「显示设置」打开的页面中增加配置项，可以给胶囊的三个颜色增加符号，用符号表示 agent 的三个状态：**思考中 / 待回复 / 阻塞**。原因：部分使用者容易忘记三种颜色的含义。
- **行为**：
  - 新增存储键 `tp-web-symbols`，结构 `{ version: 3, enabled: boolean, running: string, attention: string, stuck: string }`；默认 `{ enabled: false, running: "↻", attention: "💬", stuck: "⚠" }`。
  - 开启后符号显示在胶囊每个数字的上方（紧凑竖排胶囊 `28×96` 与面板头部横向胶囊 `96×28` 都显示），颜色仍分别对应 蓝=思考中（running）、黄=待回复（attention）、红=阻塞（stuck）。
  - 「显示设置」页新增「状态符号」区块：开关 + 三个颜色各自的符号输入框（最多 2 个 Unicode grapheme cluster、去空白与控制字符、**留空表示该颜色不显示符号**）+ 颜色预览块 + 「恢复默认符号」；输入 300ms 防抖保存，`chrome.storage.onChanged` 同步到所有页面。
  - 相关文件：`ui-rules.js`（`keys.symbols`、`symbols()`、`symbolDefaults`）、`capsule.js`（`.number-symbol` 渲染 + storage 监听）、`capsule.css`、`options.html / options.js / options.css`。
- **当前尺寸（v2.2.5 延续）**：默认只显示 16px 数字。开启符号后，预设图标使用 11px 圆角 SVG，设置页预览使用相同路径。自定义符号字号 11px / 字重 650 / 不透明度 .96；开符号时数字 14px；符号不裁切。
- 2026-12-22.3 将默认图标换为运转环、消息气泡、警告三角。读取完整的旧预设时跟随新版，保留开关；已有自定义组合和留空不变。新版保存时带 `version: 2`，手动输入整套旧符号也会保留。
- 行内进度沿用 `runAt` 或 `phaseAt` 到当前时间相对 `stuckMs` 的比例。蓝、黄、红任务行通过底色渐变显示进度，悬停时间查看精确值。原有组内平均进度和提示阈值保持不变。
- 2026-12-22.4 用 `durationLabel` 统一会话计时、截止倒计时和快照年龄。在 60 秒、60 分钟、24 小时处进位，次级单位固定两位，如 `3m05s`、`1h08m`、`2d03h`。已用时向下取整到秒，倒计时向上取整到秒。悬停保留当前阶段的秒级明细。沿用原有 24 小时展示范围及重要任务、截止时间例外。
- 2026-12-22.5 默认只显示数字。读取旧设置时保留自定义字符及留空项，用户手动开启后按 `version: 3` 保存并同步。横竖胶囊共用短边一半的圆角半径和等分网格。面板与提醒恢复蓝色磨砂。任务行保留整行渐变，分组标题恢复 1px 分隔线。

### 1.2 一键清理（小刷子）（已实现）

- **需求**：业务方反馈需要一键清理功能——在面板下方（位于 WEB 右侧）增加一个小刷子，点击后清空当前小窗列表里的 agent 对话记录，**不实际关闭标签页**。
- **行为**：
  - 面板 footer 新增 `.brush` 按钮（SVG 小刷子，16px 图标 / 20px 点击区；v2.2.4 由 12px/16px 放大），位于「显示设置」左侧；悬停和无障碍名称同时给出当前视图名称与待清理条数。颜色筛选与折叠不缩小清理范围，列表为空时置灰。
  - 点击后 capsule 取当前列表视图（遵循 DA / TAB 分组模式，TAB 模式仅包含有标签映射的会话）下每条会话的 `{id, displayVersion}`，发送 `tp.clear`。
  - `background.js` 新增 `dismissTasks(items)`：逐条校验 `displayVersion`、`taskAccessible`、`listedAt === state.listAt`、`preferenceVisible`；与逐行 dismiss 同一套语义（已确认的待回复会同时 `acknowledge` 并清理通知；待确认会话只移出展示不推进已读水位）；**运行中 / 待回复的会话也允许被一键移出**（逐行 dismiss 仍保留原有 `canDismiss` 保护），有新回复或新活动时会重新出现；上限 400 条；不触碰任何 `chrome.tabs`。
  - 消息通道：原生页面 / 侧边栏 / 全网页胶囊 iframe（需要 surface token 校验）三条路径均已接入。
  - 清理成功后底部绿色提示「已清理 N 条会话（标签页保留）」，3 秒后消失；失败提示「清理失败，请重试」并保留列表。
  - 相关文件：`capsule.js`（brush、`clearList()`、flash 提示）、`background.js`（`dismissTasks`、消息分发）、`capsule.css`。
- **当前尺寸（v2.2.4 放大后）**：footer 高 25px、刷子图标 16px（按钮 20px）、「显示设置」10.5px。

### 1.3 本轮测试记录（不触碰前台页面）

- 使用 jsdom + vm（真实 `background.js` / `capsule.js` / `options.html+js`）+ 独立 profile 的 headless Edge 截图，共 68 条断言全部通过：
  - worker 21 条：批量清理的 ack/dismiss 语义、版本/列表过期跳过、非法入参、不关标签、TAB/帧 token/侧栏通道、单行 dismiss 回归。
  - capsule 28 条：默认/自定义/关闭/留空/恢复符号、清理请求内容、TAB 视图范围、成功与失败提示、3 秒消失、计数归零。
  - options 19 条：标准版 + dataagent-only 版默认值、开关、输入清洗/emoji 截断、恢复默认、外部存储同步。
- 三目录全部 JS `node --check` 通过；manifest 引用的文件无缺失。

## 2. 已实现：复用最近 DataAgent 标签页跳转（v2.2.5）

### 2.1 设置与默认值
- 新增 tp-web-open-mode，只接受 newtab / reuse，缺失或异常回退 newtab。
- 设置位于「显示设置 → 会话跳转」。默认「新开标签页」，不改变既有用户习惯。
- 选择「复用最近的 DataAgent 标签页」时，先检查目标会话是否已打开；已打开时永远优先切换到已有目标标签。

### 2.2 最近标签定义与持久化
优先级：
1. 当前聚焦窗口的活动 DataAgent 标签；
2. 当前聚焦窗口最近激活的 DataAgent 标签；
3. 全局最近激活的 DataAgent 标签；
4. 无安全候选时按原逻辑新建标签。

- tp-web-recent-da-tabs-v1 存入 chrome.storage.session，保存全局 MRU、分窗口 MRU 与最近聚焦窗口 ID。
- 通过 tabs.onActivated、tabs.onUpdated、tabs.onRemoved、windows.onFocusChanged 维护记录。
- Service Worker 重启后 session MRU 仍在；完整浏览器重启导致 session 清空时，以 Chrome Tab 的 lastAccessed 作为重建排序的兜底。
- 每次选择前重新查询并校验真实 Tab；关闭、离开 DataAgent、冻结或丢弃的标签不会被复用。

### 2.3 可复用边界
- pinned 标签允许复用，导航后保留固定状态。
- audible、loading、discarded、frozen、pendingUrl 与 url 不一致的标签跳过。
- 带有 jumpTabs 保护（尤其 deferredRead）的标签跳过，避免覆盖尚未完成的回复版本保护。
- 当前采集 leader 可以复用；整页导航期间允许出现短暂采集空窗，沿用 tabs.onUpdated → refreshLeader → tp.ready 重新选举。
- 设置页明确提示：复用模式会整页导航，未发送草稿与滚动位置可能丢失。
- 没有安全候选或导航在开始前失败时回退新建；若已有目标聚焦失败、导航已被接受或目标正在加载，保留重试机会。重定向、焦点丢失时也不重复新开。

### 2.4 与现有跳转及已读机制
所有入口（列表行、网页提示条、系统通知、侧栏）仍然统一进入 openTask → focusConversation。
- 前端只提交会话 ID、回复 revision 与意图；目标 URL 由后台 conversationUrl 生成。
- 在 tabs.update 前先持久化新的 jumpTabs guard；复用落地仍使用 waitForLanding。
- 落地后重新核验实际前台 Tab、会话、agent、回复 revision、账号可访问性与 guard token。
- 保留 acknowledge、deferredRead、opening、navigationLane。已接受的导航在 pendingUrl 阶段保持版本保护，程序触发的标签激活不将旧回复的延迟已读重新绑定到新回复。

### 2.5 测试与验收
- VM worker 回归覆盖默认 newtab、已打开目标优先、当前窗口活动标签优先、窗口 MRU、跨窗口全局 MRU、pinned 允许、audible 跳过、jump guard 跳过、无候选回退、session 重启恢复。
- 独立 headless Chromium profile 覆盖实际设置项、单 DataAgent 标签连续切换两个会话、复用采集 leader 后重新选举、已有目标会话优先。
- 不操作用户前台浏览器，不读取草稿或页面正文，不新增权限。

### 2.6 从提醒返回原页与延后提醒（2026-12-26.1）

- 网页提醒在 `tp.open` 中标记 `fromToast`。原标签由后台核对浏览器前台和已验证的发送标签。系统通知走同一条路径。目标已打开时直接聚焦，复用将覆盖原标签时新开。会话行与侧栏仍按原设置跳转。
- 后台确认落地并校验版本后，`return-worker.js` 在 `storage.session` 中按目标标签记住原标签 ID、目标会话、随机票据和 30 秒有效期。原页面地址仅用于跳转过程中的临时校验。点击时重验前台、会话、有效期和原标签状态，直接激活原标签及所在窗口，保留目标会话。重载或后台重启沿用原到期时间。
- 普通回复的 `tp.snooze` 绑定回复版本，关闭该次浮层并保留未读，5 分钟后由本地单次闹钟和已有同步流程核对可访问性及回复状态。已读、已移除、新任务和新回复均取消旧提醒。提醒走现有独立事件通道，沿用普通通知的版本确认。重要、失败和计时提醒没有延后入口。
- 自动化覆盖同页、跨窗口、网页嵌入框、复用保护、关闭原页、路由切换、过期、后台恢复、重复点击和旧提醒取消。浏览器端使用合成会话。

## 3. 续接检查点（2026-12-26）

[PR #20](https://github.com/daybreak98/taskpulse/pull/20) 从 `3fea58b` 继续，保留默认新开、可选复用、单采集者、按回复版本确认和原有请求预算。仅调整独立扩展及其测试、说明。

- `50985ba` 区分 Esc 收起与面板「×」持久隐藏。全网页隐藏时移除嵌入框，设置页或工具栏消息可恢复。提醒条「×」仅关闭当次提醒。
- `9a2e207` 共用矢量图标。复用测试按每次跳转分别核对原标签 ID、新页面 ID、新采集租约、实际列表请求和新快照。
- `fb9a7c5` 修复已有目标聚焦失败、复用后重定向引起的重复开页，以及旧通知在等待跳转时误读新回复的风险。
- `304b2a8` 修正吸顶后只有鼠标移动、缺少进入事件时无法展开的问题。小刷子显示真实范围与数量。[该提交的隔离 Chromium 测试通过](https://github.com/daybreak98/taskpulse/actions/runs/51038362950/job/157579896668)，覆盖单标签两次复用、分组清理、浮层恢复、账号隔离和限流交接。
- 本次收尾补充程序激活与真实访问的区分。曾复现点击 A 的旧提醒后，标签激活把 A 的延迟已读转给 B。修复后 B 保留未读，用户主动切回可正常确认。Node 回归 145 项通过，含四个入口的两种模式及 30 分钟待机恢复。相同 24 个冷会话模拟在预热后计时 10 分钟，续接前后均为 116 次请求。
- `2026-12-22.5` 在 `a6cd842` 基础上统一数字胶囊和蓝色磨砂，撤下独立进度条。新增升级偏好、三种胶囊布局、进度渐变和符号开关回归。
- [最新提交的检查结果](https://github.com/daybreak98/taskpulse/pull/20/checks)以对应提交的两个任务为准。浏览器用例只连接本地模拟服务。合并或发布前仍需在已登录的 DataAgent 环境检查草稿、滚动位置和实际浏览器工具栏交互。
