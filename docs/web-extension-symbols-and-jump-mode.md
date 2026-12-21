# TaskPulse 网页版扩展：状态符号 / 一键清理进展 + 复用标签页跳转模式需求

> 本文件供专家调研、复核使用。对应分支 `feat/web-extension-reuse-jump-symbols`（基于 `fix/web-extension-brush-symbols` / `origin/master` @ `6d40542`），`taskpulse-ext/` 已更新为构建 **v2.2.5**（`data-build = 2026-12-21.1`），相对 master 的本地补丁见 `taskpulse-ext/CHANGELOG-local.md`（共 10 条）。

## 1. 本轮已完成（第 9、10 条补丁，v2.2.3 / v2.2.4）

### 1.1 胶囊状态符号（已实现）

- **需求**：在「显示设置」打开的页面中增加配置项，可以给胶囊的三个颜色增加符号，用符号表示 agent 的三个状态：**思考中 / 待回复 / 阻塞**。原因：部分使用者容易忘记三种颜色的含义。
- **行为**：
  - 新增存储键 `tp-web-symbols`，结构 `{ enabled: boolean, running: string, attention: string, stuck: string }`；默认 `{ enabled: true, running: "▶", attention: "Ⅱ", stuck: "■" }`。
  - 符号显示在胶囊每个数字的上方（紧凑竖排胶囊 `28×96` 与面板头部横向胶囊 `96×28` 都显示），颜色仍分别对应 蓝=思考中（running）、黄=待回复（attention）、红=阻塞（stuck）。
  - 「显示设置」页新增「状态符号」区块：开关 + 三个颜色各自的符号输入框（最多 2 个 Unicode grapheme cluster、去空白与控制字符、**留空表示该颜色不显示符号**）+ 颜色预览块 + 「恢复默认符号」；输入 300ms 防抖保存，`chrome.storage.onChanged` 同步到所有页面。
  - 相关文件：`ui-rules.js`（`keys.symbols`、`symbols()`、`symbolDefaults`）、`capsule.js`（`.number-symbol` 渲染 + storage 监听）、`capsule.css`、`options.html / options.js / options.css`。
- **当前尺寸（v2.2.4 放大后）**：符号字号 11px / 字重 700 / 不透明度 .95；开符号时数字 14px；符号不裁切。

### 1.2 一键清理（小刷子）（已实现）

- **需求**：业务方反馈需要一键清理功能——在面板下方（位于 WEB 右侧）增加一个小刷子，点击后清空当前小窗列表里的 agent 对话记录，**不实际关闭标签页**。
- **行为**：
  - 面板 footer 新增 `.brush` 按钮（SVG 小刷子，16px 图标 / 20px 点击区；v2.2.4 由 12px/16px 放大），位于「显示设置」左侧；列表为空时置灰。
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
- 没有安全候选或导航在开始前失败时回退新建；若目标已经开始加载，则保持提醒可重试，避免重复开出第二个目标标签。

### 2.4 与现有跳转及已读机制
所有入口（列表行、网页提示条、系统通知、侧栏）仍然统一进入 openTask → focusConversation。
- 前端只提交会话 ID、回复 revision 与意图；目标 URL 由后台 conversationUrl 生成。
- 在 tabs.update 前先持久化新的 jumpTabs guard；复用落地仍使用 waitForLanding。
- 落地后重新核验实际前台 Tab、会话、agent、回复 revision、账号可访问性与 guard token。
- acknowledge、deferredRead、opening、navigationLane 原样保留；失败、失焦或版本过期不会推进已读水位。

### 2.5 测试与验收
- VM worker 回归覆盖默认 newtab、已打开目标优先、当前窗口活动标签优先、窗口 MRU、跨窗口全局 MRU、pinned 允许、audible 跳过、jump guard 跳过、无候选回退、session 重启恢复。
- 独立 headless Chromium profile 覆盖实际设置项、单 DataAgent 标签连续切换两个会话、复用采集 leader 后重新选举、已有目标会话优先。
- 不操作用户前台浏览器，不读取草稿或页面正文，不新增权限。
