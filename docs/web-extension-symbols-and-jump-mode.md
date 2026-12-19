# TaskPulse 网页版扩展：状态符号 / 一键清理进展 + 复用标签页跳转模式需求

> 本文件供专家调研、复核使用。对应分支 `fix/web-extension-brush-symbols`（基于 `origin/master` @ `6d40542`），`taskpulse-ext/` 已同步为当前本地构建 **v2.2.4**（`data-build = 2026-12-20.4`），相对 master 的本地补丁见 `taskpulse-ext/CHANGELOG-local.md`（共 10 条）。

## 1. 本轮已完成（第 9、10 条补丁，v2.2.3 / v2.2.4）

### 1.1 胶囊状态符号（已实现）

- **需求**：在「显示设置」打开的页面中增加配置项，可以给胶囊的三个颜色增加符号，用符号表示 agent 的三个状态：**思考中 / 待回复 / 阻塞**。原因：部分使用者容易忘记三种颜色的含义。
- **行为**：
  - 新增存储键 `tp-web-symbols`，结构 `{ enabled: boolean, running: string, attention: string, stuck: string }`；默认 `{ enabled: true, running: "…", attention: "✉", stuck: "!" }`。
  - 符号显示在胶囊每个数字的上方（紧凑竖排胶囊 `28×96` 与面板头部横向胶囊 `96×28` 都显示），颜色仍分别对应 蓝=思考中（running）、黄=待回复（attention）、红=阻塞（stuck）。
  - 「显示设置」页新增「状态符号」区块：开关 + 三个颜色各自的符号输入框（最多 2 个 Unicode code point、去空白与控制字符、**留空表示该颜色不显示符号**）+ 颜色预览块 + 「恢复默认符号」；输入 300ms 防抖保存，`chrome.storage.onChanged` 同步到所有页面。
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

## 2. 待研究 / 待开发需求：点击会话时复用「最新的 DataAgent 标签页」

### 2.1 问题与现状根因

- 部分同学习惯只保留**一个** DataAgent 标签页，在里面来回切换不同会话；目前点击会话（列表行、网页提示条、系统通知、侧边栏）都走 `openTask` → `focusConversation`（`taskpulse-ext/background.js:722`）：
  1. 先在所有 DataAgent 标签里找 URL 正好是目标会话的标签，有则切过去；
  2. 找不到就 `chrome.tabs.create({ url: web.conversationUrl(...), active: false })` 新开标签（`background.js:740`），再聚焦。
- 单标签习惯下，原标签的 URL 已被下一个会话覆盖，点回来时匹配不到任何标签 → 每次点击都新开一个标签页。

### 2.2 期望行为

增加一种**可配置的跳转模式**：

- 模式一（现状，默认）：已打开就切过去，否则新开标签页。
- 模式二（本次需求）：**复用最近一个 DataAgent 标签页**：
  1. 目标会话已存在于某个标签页 → 仍优先切到那个标签（不重复打开同一会话）；
  2. 目标会话未打开 → 取「最近使用的 DataAgent 标签页」，用 `chrome.tabs.update(tabId, { url: 目标会话 URL })` 在同一标签内跳转到目标对话，并聚焦其所在窗口；
  3. 浏览器里没有任何 DataAgent 标签时，才新开一个。

### 2.3 待确认/待研究的设计点

1. **默认值**：新模式是默认开启还是保留「新开」为默认、用户手动切换？（当前倾向保留现状默认，复用作为可选项。）
2. **「最新」的定义**：建议「当前窗口正在聚焦的 DataAgent 标签 > 后台记录的最近激活 DataAgent 标签（跨窗口，需在 Service Worker 重启后保留，如 `storage.session`）」；还是只认当前窗口的标签？
3. **页面状态丢失**：复用标签整页跳转会丢掉该标签内未发送的草稿、滚动位置；是否接受（不做草稿检测），或需要额外保护？
4. **特殊标签**：pinned / 正在播放声音的标签，是「有其它候选就跳过，没有仍复用」还是照常复用？
5. **生效范围**：列表行、网页提示条、系统通知、侧边栏是否统一生效（推荐统一，全部经过 `openTask`）。
6. **实现注意点**：
   - 现有已读确认 / jump guard / `waitForLanding` 均按 `tabId` 工作（`background.js:690`）；复用时需在导航前清理该 tab 上旧 guard，再写入新 guard，落地后仍由前台校验决定 `acknowledge` / `deferredRead`，不要放宽安全边界。
   - 目标 URL 继续由后台用 `web.conversationUrl(cid, agentId)` 生成，不接收前端传入的任意 URL/tabId。
   - 复用标签若恰好是采集 leader，导航会触发页面重载，现有 `refreshLeader` / `probe` 机制负责重新选举（可能短暂采集空窗，属预期）。
   - 并发点击多个消息时沿用 `opening` / `navigationLane` 串行化，避免互相覆盖 guard。
   - 设置持久化建议 `tp-web-open-mode`（`"newtab" | "reuse"`），放在「显示设置」页；改动需即时同步到所有页面/全网页胶囊 iframe。

### 2.4 验收标准（建议）

- 默认模式下行为与现状完全一致（回归）。
- 复用模式：无已打开目标标签时不调用 `tabs.create`，而是 `tabs.update` 复用最近标签并聚焦；目标已存在时切已有标签；最近标签已关闭时正确回退；无任何 DataAgent 标签时新开。
- 复用模式跳转后已读/未读与 jump guard 行为与现有「新开」路径一致（确认后 ack、延迟已读等）。
- 设置页开关可保存、跨页同步；标准版与 dataagent-only 版都可用。
- 测试必须使用 vm/jsdom 或 headless 隔离 profile，**不得操作用户前台浏览器**；所有 JS `node --check` 通过；现有扩展测试不回归。

## 3. 可直接发给专家的提示词

### 提示词 A（较完整，含背景与两部分需求）

```text
你在 TaskPulse 仓库中工作（远程 https://github.com/daybreak98/taskpulse.git）。
请先 fetch 并切到分支 fix/web-extension-brush-symbols（基于 origin/master 6d40542），重点看 taskpulse-ext/ 与 taskpulse-ext/CHANGELOG-local.md（当前本地构建 v2.2.4，data-build=2026-12-20.4）。

背景：TaskPulse 网页版是一个 Chrome/Edge MV3 扩展，在 DataAgent 页面上显示三色胶囊（蓝=运行中/思考中，黄=待处理/待回复，红=疑似阻塞）与会话列表；采集和点击跳转都在 background.js（service worker）中。

第一部分（已实现，请复核实现质量与潜在问题）：
1. 状态符号：胶囊三个颜色需要显示符号提示含义（思考中/待回复/阻塞）。已在「显示设置」页加配置（tp-web-symbols，默认开启，默认符号 … / ✉ / !，可自定义最多 2 字符、留空表示不显示），胶囊紧凑竖排与面板横向计数都显示符号；涉及 ui-rules.js、capsule.js、capsule.css、options.html/js/css。
2. 一键清理：面板底部「显示设置」左侧新增小刷子，一键清空当前列表视图内会话（不关闭任何标签页）。新消息 tp.clear → background.js dismissTasks(items)，逐条按 {id, displayVersion} 校验后沿用 dismiss 语义（已确认回复同时 acknowledge，运行中/待回复也可被一键移出但新回复会重新出现）；原生页面/侧边栏/全网页 iframe（token）三通道都需授权校验。
3. 图标尺寸（v2.2.4）：状态符号字号 8→11px/字重 700；刷子 12→16px（按钮 16→20px）、footer 22→25px，竖排与横向胶囊都不能裁切。
请核对：动画/布局边界、storage 默认值与清理、canDismiss 与批量清理语义差异是否合理、无障碍（aria-label/title）、测试覆盖；如发现问题请给出具体文件行号和修法。

第二部分（尚未开发，请先研究并给出方案，不要直接改代码）：
需求：增加一种跳转模式，让习惯「只用一个 DataAgent 标签页来回切」的用户在点击 agent 消息（列表行 / 网页提示条 / 系统通知 / 侧边栏）时，默认跳到最近使用的 DataAgent 标签页并在该标签内切换到目标会话，而不是每次新开标签页；多标签用户保持现有「已打开就切过去，否则新开」模式。
现状根因：background.js focusConversation (~line 722) 先找 URL 匹配目标会话的现有标签，找不到就 chrome.tabs.create 新开（line 740）；单标签用户的旧会话 URL 已被覆盖，永远匹配不到，所以永远新开。
请重点回答并给出推荐方案：
- 新旧模式的默认值与设置项放置（建议 tp-web-open-mode: newtab|reuse，显示设置页）；
- 「最新 DataAgent 标签页」的精确定义与跨窗口/Service Worker 重启后的恢复方式；
- 目标会话已在其它标签打开时是否仍优先切已有标签；
- 整页 tabs.update 跳转导致草稿/滚动丢失、pinned/audible 标签、采集 leader 标签重载的处理策略；
- 如何复用现有 jump guard / waitForLanding / acknowledge / deferredRead 机制并保持现有已读安全边界；
- 并发点击、标签关闭、frames/侧栏/通知入口的边界处理；
- 完整测试计划（必须用 vm/jsdom 或独立 headless profile，不要操作用户前台页面）与验收标准。
输出：现状分析 + 方案对比 + 推荐设计 + 风险与测试计划，待确认后再实现。
```

### 提示词 B（短版，只聚焦跳转模式研究）

```text
请研究 TaskPulse 网页版扩展（分支 fix/web-extension-brush-symbols，目录 taskpulse-ext/）的「复用标签页跳转」需求，先给方案不要直接改代码。
现象：taskpulse-ext/background.js 的 focusConversation（约 line 722）/ openTask（约 line 753）在目标会话没有已打开标签时会 chrome.tabs.create 新开标签；习惯单 DataAgent 标签来回切的用户每次点击消息都会新开。
目标：增加可配置模式（建议 tp-web-open-mode: newtab|reuse，选项放「显示设置」页）：reuse 模式优先切到已打开目标会话的标签；否则取最近使用的 DataAgent 标签，用 chrome.tabs.update 在同一标签内导航到目标会话 URL 并聚焦窗口；没有任何 DataAgent 标签时才新开。newtab 模式保持现状。
请给出：①「最新标签」的定义与持久化（跨窗口、SW 重启）；②草稿丢失、pinned/audible、采集 leader 重载的处理取舍；③与现有 jumpTabs guard、waitForLanding、acknowledge、deferredRead、并发 opening 队列的衔接方式；④边界回退；⑤基于 vm/jsdom mock 的测试计划（禁止操作真实前台浏览器页面）。输出方案对比与推荐设计，待我确认后再实现。
```

## 4. 相关文件索引

- `taskpulse-ext/background.js`：`focusConversation` / `openTask` / `waitForLanding`（跳转现状）、`dismissTask` / `dismissTasks`（v2.2.3 新增）、`tp.clear` 分发。
- `taskpulse-ext/capsule.js`：计数与符号渲染、`.brush` 按钮与 `clearList()`。
- `taskpulse-ext/capsule.css`：`.number-symbol` / `.window.symbols` / `.brush` / `.footer`。
- `taskpulse-ext/ui-rules.js`：`keys.symbols`、`symbols()`、`symbolDefaults`。
- `taskpulse-ext/options.html / options.js / options.css`：状态符号配置区块。
- `taskpulse-ext/state.js`：导出 `preferenceVisible` 供批量清理校验。
- `taskpulse-ext/CHANGELOG-local.md`：本地补丁第 1–10 条（第 9、10 条为本轮）。
