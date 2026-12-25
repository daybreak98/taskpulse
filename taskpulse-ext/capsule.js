(async () => {
  const web = globalThis.TaskPulseWeb, rules = globalThis.TaskPulseState, ui = globalThis.TaskPulseUI;
  const hostId = "taskpulse-web-capsule";
  const native = !!web.conversationPage(location.href);
  const side = !native && location.href === chrome.runtime.getURL("sidepanel.html");
  const [frameMode, token] = !native && !side ? location.hash.slice(1).split("/") : [];
  const frame = !native && !side && ["panel", "toast"].includes(frameMode);
  const toastOnly = frame && frameMode === "toast";
  if ((!native && !side && !frame) || !ui || globalThis.taskPulseCapsule?.alive()) return;

  document.getElementById(hostId)?.remove();
  function alive() {
    try { return Boolean(chrome.runtime?.id); } catch { return false; }
  }
  globalThis.taskPulseCapsule = { alive };
  let attached = null;
  if (frame || side) {
    attached = await chrome.runtime.sendMessage({ kind: "tp.surface.attach", token }).catch(() => null);
    if (!attached?.ok) return;
  }
  const post = message => { if (frame) parent.postMessage(message, attached.origin); };
  const request = async (kind, fields = {}) => {
    const result = await chrome.runtime.sendMessage({ kind, ...fields, ...(frame ? { token } : {}) });
    if (frame && result?.surfaceInvalid) post({ type: "tp-frame-invalid", token });
    return result;
  };

  const names = { running: "运行中", attention: "待处理", stuck: "疑似卡住", seen: "已查看", done: "已处理" };
  const kinds = ["running", "attention", "stuck"];
  const severity = { stuck: 3, attention: 2, running: 1, seen: 0, done: 0 };
  const pinKey = "tp-web-pinned";
  const host = document.createElement("div");
  host.id = hostId;
  host.dataset.surface = native ? "native" : side ? "side" : frameMode;
  // 便于排查「不同窗口跑着不同版本」：控制台可查 host.dataset.build
  host.dataset.build = "2026-12-26.1";
  host.style.setProperty("--pill-long", ui.pill.long + "px");
  host.style.setProperty("--pill-short", ui.pill.short + "px");
  const root = host.attachShadow({ mode: "open" });

  function counter(layout) {
    return `<div class="capsule ${layout}" role="group" aria-label="任务状态">${kinds.map(kind =>
      `<button class="number" type="button" data-filter="${kind}" aria-controls="tp-conversations"><span class="number-value">–</span></button>`
    ).join("")}</div>`;
  }

  root.innerHTML = `
    <aside class="window" hidden aria-label="TaskPulse">
      ${counter("compact")}
      <section class="panel" id="tp-conversations" aria-label="会话列表" hidden>
        <header class="header">
          ${counter("horizontal")}
          <button type="button" class="header-blank" aria-label="拖动面板或双击切换全部分组" title="拖动 · 双击切换分组"></button>
          <div class="source group-mode" role="group" aria-label="分组方式">
            <button type="button" data-mode="dataagent" aria-label="DataAgent 分组" title="DataAgent 内部分组">DA</button>
            <button type="button" data-mode="tab" aria-label="浏览器标签组" title="Chrome / Edge 原生标签组">TAB</button>
          </div>
          <button type="button" class="pin" aria-label="固定展开" aria-pressed="false"></button>
          <button type="button" class="close" aria-label="关闭 TaskPulse，可用扩展工具栏图标重新显示" title="关闭（工具栏图标可重新显示）"></button>
        </header>
        <p class="note" role="status" hidden></p>
        <div class="groups"></div>
        <footer class="footer"><span>WEB</span><span class="footer-tools"><button type="button" class="brush" aria-label="清理当前分组视图"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path class="brush-handle" d="M12.7 2.1l1.2 1.2-3.3 3.3-1.2-1.2z"/><path class="brush-head" d="M8.6 6.5l1.8 1.8-1.2 1.2c-1.2 1.2-2.8 1.7-4.4 2.2-.5.2-.9.5-1.3.9.2-.6.3-1.2.7-1.8 1-1.3 1.3-2.7 2.5-3.8z"/><path class="brush-bristle" d="M5.9 9.7l2 2M4.9 11.2l1.4 1.4"/></svg></button><button type="button" class="settings" aria-label="显示设置">显示设置</button></span></footer>
      </section>
    </aside>
    <div class="toast-stack" aria-live="polite" hidden></div>`;

  // The destination owns the control. It must survive disposal of the original toast iframe.
  const back = element("button", "return-pill");
  back.type = "button";
  back.hidden = true;
  back.setAttribute("aria-label", "返回原页面");
  back.title = "返回点击提醒前的标签页，保留此会话";
  back.innerHTML = `<svg aria-hidden="true" viewBox="0 0 18 18"><path d="M7 3.5 2.5 8 7 12.5M3 8h8a4 4 0 0 1 4 4v2"/></svg>
    <span>返回原页</span><span class="return-time" aria-hidden="true"></span>`;
  if (native) root.append(back);
  const remaining = back.querySelector(".return-time");
  let returnInfo = null, returnTimer = 0, returnEpoch = 0;

  const box = root.querySelector(".window");
  const compact = root.querySelector(".compact");
  const panel = root.querySelector(".panel");
  const header = root.querySelector(".header"), footer = root.querySelector(".footer");
  const pin = root.querySelector(".pin");
  const note = root.querySelector(".note");
  const list = root.querySelector(".groups");
  const stack = root.querySelector(".toast-stack");
  const brush = root.querySelector(".brush");
  const buttons = [...root.querySelectorAll("[data-filter]")];
  const counters = [...root.querySelectorAll(".capsule")];
  const choices = new Map();
  const toasts = [];
  const locallyClosedToasts = new Set();
  const textMeasure = document.createElement("canvas").getContext("2d");
  let state = rules.blank();
  let groups = [];
  let rowViews = [];
  let groupViews = [];
  let filter = "";
  let lastRows = "";
  let actionError = "", flash = "", flashTimer = null, menu = null, menuSerial = 0, totalCounts = null;
  let symbols = ui.symbols(undefined);
  // 用户主动关掉浮层：整页隐藏，靠工具栏图标或设置页重新唤出
  let hiddenFlag = false, hiddenChanged = false;
  let stickyActive = null, toastLayoutPending = false;
  let expanded = side;
  let pinned = false;
  let hovered = false;
  let hoverTimer = null;
  let panelClock = null;
  let position, groupMode = "dataagent", tabGroups = {};
  let viewport = ui.viewportSize(window), frameGeometryReady = !frame;
  let lastSize = "", drag = null, dragFrame = 0, suppressClickUntil = 0, gestureSerial = 0;
  let styled = false, prefsChanged = new Set(), toastLoaded = !toastOnly;
  const groupButtons = [...root.querySelectorAll("[data-mode]")];

  document.documentElement.append(host);
  let styleLoading = null;
  function ensureStyle() {
    if (styled || styleLoading || !alive()) return;
    styleLoading = (async () => {
      // A transient resource failure must not permanently hide a new page.
      for (const delay of [0, 250, 750]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (!alive()) return;
        try {
          // 样式按需取向磁盘读；不绕过 HTTP 缓存的话，改完 css 刷新页面拿到的仍是旧样式
          const response = await fetch(chrome.runtime.getURL("capsule.css"), { cache: "no-store" });
          if (!response.ok) throw new Error("无法读取胶囊样式");
          const style = new CSSStyleSheet();
          style.replaceSync(await response.text());
          root.adoptedStyleSheets = [style];
          styled = true;
          box.hidden = toastOnly;
          stack.hidden = frame && !toastOnly || side;
          render();
          if (native) void refreshReturn();
          if (frame) {
            post({ type: "tp-frame-ready" });
            layoutSurface();
            if (toastOnly) void refreshToasts();
          }
          return;
        } catch {}
      }
      console.warn("TaskPulse: 无法读取胶囊样式");
    })().finally(() => { styleLoading = null; });
  }
  ensureStyle();

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }
  const oneLine = name => String(name ?? "").replace(/\s+/gu, " ").trim();

  function fitText(node, title) {
    const width = node.clientWidth;
    if (!width || !textMeasure || node.dataset.width === String(width)) return;
    node.dataset.width = String(width);
    const css = getComputedStyle(node);
    textMeasure.font = `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
    if (textMeasure.measureText(title).width <= width) {
      node.textContent = title;
      return;
    }
    const chars = Array.from(title);
    let low = 1;
    let high = chars.length - 1;
    let best = "…";
    while (low <= high) {
      const keep = Math.floor((low + high) / 2);
      const end = Math.floor(keep * .30);
      const candidate = chars.slice(0, keep - end).join("") + "…" + (end ? chars.slice(-end).join("") : "");
      if (textMeasure.measureText(candidate).width <= width) {
        best = candidate;
        low = keep + 1;
      } else {
        high = keep - 1;
      }
    }
    node.textContent = best;
  }

  function explain(view) {
    if (actionError) return actionError;
    // 采集暂停是用户预期内的静默，不是"取数失败"；计时仍按本地时钟走
    if (state.pausedAt) return "已暂停采集（30 分钟无操作），计时仍在本地继续";
    if (!state.at) return "等待首次采样…";
    if (state.authBlocked || rules.authError(view.error)) return "请登录 DataAgent 后继续";
    if (view.error) return "取数暂时失败，显示上次快照";
    if (view.stale) return "取数暂未更新，显示上次快照";
    const uncertain = view.tasks.filter(task => task.uncertain).length;
    return uncertain ? uncertain + " 个会话状态待确认" : "";
  }

  const checkedTask = task => task.displayStatus === "seen" && !!task.checkedRevision &&
    rules.canAcknowledge(task) && task.checkedRevision === rules.revision(task);
  // Consume the same projection as the counter; uncertainty alone is not
  // a reason to hide a confirmed unread reply.
  const isLive = (task, kind) => task.displayStatus === kind;

  function taskStatus(task) {
    return checkedTask(task) ? "done" : task.displayStatus;
  }
  function progress(task, now) {
    if (checkedTask(task)) return 1;
    const phase = task.runAt || task.phaseAt;
    const until = task.uncertain ? task.observedAt || phase : now;
    return phase ? Math.max(0, Math.min(1, (until - phase) / rules.stuckMs)) : 0;
  }
  function timeLabel(task, now) {
    if (checkedTask(task)) return "已读";
    if (task.uncertain) return "待确认";
    if (task.status === "stuck" && task.failed) return "限流";
    if (task.deadlineAt) {
      const remaining = task.deadlineAt - now;
      return remaining <= 0 ? "超时" : "剩 " + ui.durationLabel(remaining, { countdown: true });
    }
    const since = task.status === "running" || task.status === "stuck"
      ? task.runAt || task.phaseAt : task.update;
    return ui.durationLabel(now - (since || now));
  }

  function showFlash(text) {
    flash = text;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      if (flash !== text) return;
      flash = "";
      flashTimer = null;
      render();
    }, 3_000);
  }

  function cancelHover() {
    clearTimeout(hoverTimer);
    hoverTimer = null;
  }

  function setExpanded(value) {
    if (toastOnly) return;
    expanded = side || value;
    if (!value) { actionError = ""; flash = ""; menu = null; }
    cancelHover();
    render();
  }

  function closePanel(focus = false) {
    if (pinned) savePin(false);
    setExpanded(false);
    if (focus) compact.querySelector("button").focus({ preventScroll: true });
  }

  // 「×」是关闭，不是收起：整个浮层（胶囊 + 面板）一起隐藏，
  // 直到点扩展工具栏图标或在设置页点「重新显示胶囊」。
  function hideOverlay() {
    hiddenFlag = true;
    if (pinned) savePin(false);
    expanded = false;
    cancelHover();
    void chrome.storage.local.set({ [ui.keys.hidden]: true }).catch(() => {});
    render();
  }
  function showOverlay() {
    if (!hiddenFlag) return false;
    hiddenFlag = false;
    void chrome.storage.local.set({ [ui.keys.hidden]: false }).catch(() => {});
    render();
    return true;
  }

  function savePin(value) {
    pinned = value;
    void chrome.storage.local.set({ [pinKey]: value }).catch(() => {});
  }

  async function command(kind, task, fields = {}) {
    const { id } = task;
    const revision = task.revision || rules.revision(task);
    try {
      const result = await request(kind, { id, revision, ...fields });
      if (result?.ok) return result;
    } catch { /* A worker restart or tab navigation can invalidate a pending action. */ }
    actionError = kind === "tp.open" ? "暂时无法打开此会话，请重试" : "任务状态已变化，请重试";
    if (kind === "tp.open" && !expanded) setExpanded(true);
    else render();
    return false;
  }

  // 一键清理：把当前列表视图里的会话全部移出（与逐行「已处理」同一套 dismiss 语义），
  // 只动扩展状态，不关闭任何浏览器标签页；有新回复/新活动时会重新出现。
  async function clearList() {
    const view = rules.view(state, Date.now(), groupMode === "tab"
      ? task => Boolean(ui.groupFor(task, groupMode, tabGroups)) : undefined);
    const items = view.tasks.map(task => ({ id: task.id, version: rules.displayVersion(task) }));
    if (!items.length) return;
    brush.disabled = true;
    const result = await request("tp.clear", { items }).catch(() => null);
    if (!result?.ok) {
      actionError = "清理失败，请重试";
      render();
      setTimeout(() => { if (actionError === "清理失败，请重试") { actionError = ""; render(); } }, 3_000);
      return;
    }
    const cleared = new Set(result.ids || []);
    if (cleared.size) {
      const tasks = { ...state.tasks };
      for (const item of items) {
        const task = tasks[item.id];
        if (!cleared.has(item.id) || !task || rules.displayVersion(task) !== item.version || rules.isDismissed(task)) continue;
        tasks[item.id] = rules.dismiss(task, result.dismissedAt || Date.now());
      }
      state = { ...state, tasks };
    }
    showFlash(result.cleared > 0 ? "已清理 " + result.cleared + " 条会话（标签页保留）" : "列表已更新，请重试");
    render();
  }

  function openTaskMenu(task) {
    const next = { id: task.id, version: rules.displayVersion(task), serial: ++menuSerial, preview: null, confirm: "" };
    menu = next;
    render();
    void request("tp.close.preview").then(result => {
      if (menu !== next) return;
      next.preview = result?.ok ? result : { counts: {} };
      render();
    }).catch(() => { if (menu === next) { next.preview = { counts: {} }; render(); } });
  }

  function taskMenu(task) {
    const popup = element("div", "task-menu");
    popup.setAttribute("role", "menu");
    popup.setAttribute("aria-label", "会话操作");
    const entry = (label, action, options = {}) => {
      const button = element("button", "menu-item" + (options.selected ? " selected" : ""), label);
      button.type = "button";
      button.setAttribute("role", options.toggle ? "menuitemcheckbox" : "menuitem");
      if (options.toggle) button.setAttribute("aria-checked", String(!!options.selected));
      if (options.key) button.dataset.action = options.key;
      button.disabled = !!options.disabled;
      button.addEventListener("click", event => { event.stopPropagation(); if (event.isTrusted) void action(); });
      popup.append(button);
    };
    const separator = () => popup.append(element("div", "menu-divider"));
    const configure = async (kind, fields) => {
      const version = menu?.version;
      menu = null;
      render();
      await command(kind, task, { version, ...fields });
    };
    entry((task.important ? "✓ " : "") + "完成后提醒我",
      () => configure("tp.important", { enabled: !task.important }),
      { toggle: true, selected: task.important, key: "important" });
    separator();
    for (const [label, minutes] of [["10 分钟后要完成", 10], ["30 分钟后", 30], ["1 小时后", 60]])
      entry(label, () => configure("tp.deadline", { minutes }), { key: "deadline-" + minutes });
    entry("清除截止时间", () => configure("tp.deadline", { minutes: 0 }),
      { disabled: !task.deadlineAt, key: "deadline-clear" });
    separator();
    const closeLabels = { idle: "关闭未工作的标签页", "1h": "关闭 1 小时无活动的", "6h": "关闭 6 小时无活动的", "24h": "关闭 24 小时无活动的" };
    for (const [mode, label] of Object.entries(closeLabels)) {
      const count = menu.preview?.counts?.[mode] || 0;
      const confirmed = menu.confirm === mode;
      entry(confirmed ? "确认关闭 " + count + " 个标签页" :
        label + (menu.preview ? "（" + count + "）" : "…"), async () => {
        if (menu?.confirm !== mode) { menu.confirm = mode; render(); return; }
        const ticket = menu.preview?.ticket;
        menu = null;
        render();
        const result = await request("tp.close.execute", { mode, ticket }).catch(() => null);
        actionError = result?.ok ? "已关闭 " + result.count + " 个标签页" : "清理预览已失效，请重试";
        render();
        const message = actionError;
        setTimeout(() => { if (actionError === message) { actionError = ""; render(); } }, 3_000);
      }, { disabled: !count, key: "close-" + mode });
    }
    return popup;
  }

  function taskRow(task) {
    const done = checkedTask(task);
    const tint = taskStatus(task);
    const row = element("div", "row " + tint +
      (task.important ? " important" : "") + (filter && !isLive(task, filter) ? " off-filter" : ""));
    row.addEventListener("contextmenu", event => {
      event.preventDefault(); event.stopPropagation();
      if (event.isTrusted) openTaskMenu(task);
    });
    row.addEventListener("keydown", event => {
      if (event.key === "ContextMenu" || event.shiftKey && event.key === "F10") {
        event.preventDefault(); event.stopPropagation(); if (event.isTrusted) openTaskMenu(task);
      }
    });
    const plate = element("i", "row-plate");
    const link = element("button", "task-open");
    link.type = "button";
    link.dataset.cid = task.id;
    const title = oneLine(task.name);
    link.title = title;
    link.setAttribute("aria-label", title + "，" + (task.uncertain && !done ? "状态待确认" : names[taskStatus(task)]));
    const name = element("span", "task-name", title);
    const time = element("span", "task-time");
    const phase = task.runAt || task.phaseAt;
    if (phase && kinds.includes(tint) && !task.uncertain) {
      // Keep second precision available on demand without widening the row.
      time.addEventListener("pointerenter", () => {
        const elapsed = ui.durationLabel(Date.now() - phase, { precise: true });
        time.title = (task.runAt ? "本轮运行 " : "回复待处理 ") + elapsed + " · 满格 " + ui.durationLabel(rules.stuckMs);
      });
    }
    time.setAttribute("aria-hidden", "true");
    link.append(element("i", "task-dot"), name, time);
    link.addEventListener("click", async () => {
      if (await command("tp.open", task, { intent: "row" }) && !pinned) setExpanded(false);
    });

    const check = element("button", "task-check");
    check.type = "button";
    check.dataset.check = task.id;
    check.setAttribute("aria-pressed", String(done));
    const checkLabel = task.uncertain ? "移除此待确认会话" : "标记本轮已处理并移除";
    check.setAttribute("aria-label", checkLabel + " · " + title);
    check.title = checkLabel;
    check.disabled = !rules.canDismiss(state, task, Date.now());
    check.addEventListener("click", async () => {
      check.disabled = true;
      const version = rules.displayVersion(task);
      const result = await command("tp.dismiss", task, { version });
      // Storage broadcasts can lag the acknowledgment: hide the exact
      // version immediately, never a newer version already in local state.
      if (result?.ok && state.tasks[task.id] &&
          rules.displayVersion(state.tasks[task.id]) === version) {
        if (!rules.isDismissed(state.tasks[task.id]))
          state = { ...state, tasks: { ...state.tasks, [task.id]:
            rules.dismiss(state.tasks[task.id], result.dismissedAt) } };
        render();
      } else if (!result?.ok) check.disabled = false;
    });
    row.append(plate, link, check);
    rowViews.push({ task, row, plate, name, time, title });
    if (menu?.id === task.id && menu.version === rules.displayVersion(task)) {
      const entry = element("div", "task-entry");
      entry.append(row, taskMenu(task));
      return entry;
    }
    return row;
  }

  function makeGroups(tasks) {
    const buckets = new Map();
    for (const task of [...tasks].sort((a, b) =>
      severity[taskStatus(b)] - severity[taskStatus(a)] || b.update - a.update)) {
      const identity = ui.groupFor(task, groupMode, tabGroups);
      if (!identity) continue;
      if (!buckets.has(identity.key)) buckets.set(identity.key, { ...identity, tasks: [], active: 0, worst: "seen", matched: [] });
      const group = buckets.get(identity.key);
      group.tasks.push(task);
      const status = taskStatus(task);
      if (!severity[status]) continue;
      group.active++;
      if (severity[status] > severity[group.worst]) group.worst = status;
      if (filter && isLive(task, filter)) group.matched.push(task);
    }
    return [...buckets.values()].sort((a, b) => severity[b.worst] - severity[a.worst] || a.name.localeCompare(b.name));
  }

  const isOpen = group => choices.get(group.key) ??
    (filter ? group.matched.length > 0 : severity[group.worst] > 1);

  function groupRow(group) {
    const open = isOpen(group);
    const badge = filter ? group.matched.length : group.active;
    const box = element("section", "group " + (filter || group.worst) + (badge ? "" : " quiet"));
    const button = element("button", "group-head");
    button.type = "button";
    button.dataset.group = group.key;
    if (group.color) {
      button.classList.add("tab-group");
      button.style.setProperty("--group-color", group.color);
    }
    button.title = group.name;
    button.setAttribute("aria-expanded", String(open));
    const chars = Array.from(group.name);
    const title = chars.length > 10 ? chars.slice(0, 10).join("") + "…" : group.name;
    const meta = (filter ? group.matched.length + "/" : "") + group.tasks.length + " 个会话";
    const line = element("i", "group-line");
    button.append(element("i", "chevron"), element("span", "group-name", title),
      element("span", "group-count", meta), element("span", "group-open", String(badge)), line);
    button.addEventListener("click", () => { choices.set(group.key, !open); render(); });
    box.append(button);
    groupViews.push({ group, line });
    if (open) {
      // Explicit expand (including expand-all) reveals the whole group.
      // Automatic filter expansion still shows matches only.
      const tasks = filter && choices.get(group.key) !== true ? group.matched : group.tasks;
      for (const task of tasks) box.append(taskRow(task));
    }
    return box;
  }

  function drawRows(tasks, unavailable) {
    const key = JSON.stringify([filter, groupMode, [...choices], unavailable, menu, tasks.map(task => [
      rules.displayVersion(task), ui.groupFor(task, groupMode, tabGroups), task.name, task.status, task.displayStatus, task.uncertain,
      task.checkedRevision, task.uncertain ? task.observedAt : 0, task.runAt, task.phaseAt, task.failed, task.messageUncertain,
      task.important, task.deadlineAt
    ])]);
    if (key === lastRows) return;
    lastRows = key;
    const focused = root.activeElement?.dataset;
    const priorScroll = list.scrollTop;
    rowViews = [];
    groupViews = [];
    groups = makeGroups(tasks);
    const content = document.createDocumentFragment();
    if (!filter && groupMode === "dataagent" && groups.length === 1 && groups[0].name === "未分组") {
      for (const task of filter ? groups[0].matched : groups[0].tasks) content.append(taskRow(task));
    } else {
      for (const group of groups) content.append(groupRow(group));
    }
    if ((!groups.length || filter && !groups.some(group => group.matched.length)) && !unavailable) {
      // 分组视图可能遮住全量里的待处理项：这时要说清「本视图没有」而不是「没有」
      const elsewhere = filter && totalCounts && totalCounts[filter] > 0;
      content.append(element("p", "empty", filter
        ? (elsewhere
            ? "当前分组视图里没有" + names[filter] + "的会话（全量 " + totalCounts[filter] + " 条，切到 DA 查看）"
            : "没有" + names[filter] + "的会话，点开分组可看全部")
        : "没有正在跑的任务"));
    }
    list.replaceChildren(content);
    list.scrollTop = priorScroll;
    if (focused) {
      const target = [...list.querySelectorAll("button")].find(button =>
        (focused.cid && focused.cid === button.dataset.cid) ||
        (focused.check && focused.check === button.dataset.check) ||
        (focused.group && focused.group === button.dataset.group));
      target?.focus({ preventScroll: true });
    }
  }

  function updateTimes(now, resized = false) {
    for (const { group, line } of groupViews) {
      const fraction = group.tasks.reduce((sum, task) => sum + progress(task, now), 0) / group.tasks.length;
      line.style.setProperty("--progress", (fraction * 100).toFixed(1) + "%");
    }
    for (const { task, row, plate, name, time, title } of rowViews) {
      row.classList.toggle("deadline-overdue", !!task.deadlineAt && task.deadlineAt <= now);
      const label = timeLabel(task, now);
      // Tabular digits keep their width, but changing the suffix can resize the title.
      const previous = time.textContent;
      const widthChanged = previous.length !== label.length || previous.at(-1) !== label.at(-1);
      if (previous !== label) time.textContent = label;
      plate.style.setProperty("--progress", ((checkedTask(task) ? 0 : progress(task, now)) * 100).toFixed(1) + "%");
      if (widthChanged || resized || !name.dataset.width) fitText(name, title);
    }
  }

  function placeReturn() {
    if (back.hidden || document.hidden || host.hidden) return;
    const view = ui.viewportSize(window);
    const w = back.offsetWidth, h = back.offsetHeight;
    const rect = (expanded ? panel : compact).getBoundingClientRect();
    const top = !stack.hidden && toasts.length ? 14 + 64 + 44 * (toasts.length - 1) + 8 : 14;
    let y = Math.max(0, Math.min(view.height - h, top)), x = Math.max(0, view.width - w - 14);
    if (!box.hidden && x < rect.right + 8 && x + w + 8 > rect.left && y < rect.bottom + 8 && y + h + 8 > rect.top) {
      if (rect.left >= w + 14) x = rect.left - w - 8;
      else if (rect.bottom + h + 8 <= view.height) y = rect.bottom + 8;
      else if (rect.top >= top + h + 8) y = rect.top - h - 8;
    }
    back.style.left = Math.round(x) + "px";
    back.style.top = Math.round(y) + "px";
  }

  function showReturn(info) {
    clearTimeout(returnTimer);
    returnInfo = info?.ticket && info.cid === web.conversationId(location.href) &&
      info.until > Date.now() ? info : null;
    back.hidden = !returnInfo || !styled;
    if (native && hiddenFlag) syncOverlayVisibility();
    if (!returnInfo) return;
    back.disabled = false;
    remaining.textContent = Math.ceil((info.until - Date.now()) / 1000) + "s";
    placeReturn();
    // Absolute expiry includes time spent in a background tab or a throttled renderer.
    returnTimer = setTimeout(() => showReturn(info), Math.min(1000, Math.max(1, info.until - Date.now())));
  }

  async function refreshReturn() {
    if (!native || !alive()) return;
    const epoch = ++returnEpoch;
    const info = await request("tp.return.peek").catch(() => null);
    if (epoch === returnEpoch) showReturn(info);
  }

  back.addEventListener("click", async event => {
    event.stopPropagation();
    if (!event.isTrusted || !returnInfo || document.hidden) return;
    const info = returnInfo;
    if (info.until <= Date.now()) return showReturn(null);
    clearTimeout(returnTimer);
    back.disabled = true;
    const epoch = ++returnEpoch;
    const result = await request("tp.return.use", { ticket: info.ticket }).catch(() => null);
    if (epoch !== returnEpoch) return;
    if (result?.retry || !result) return void refreshReturn();
    showReturn(null);
  });

  function layoutSurface() {
    if (!styled || host.hidden) return;
    if (toastOnly) {
      if (!toastLoaded) return;
      const height = toasts.length ? 64 + (toasts.length - 1) * 44 : 0;
      const key = "toast/" + height;
      if (key !== lastSize) { lastSize = key; post({ type: "tp-frame-size", height }); }
      return;
    }
    if (side || !frameGeometryReady) return;
    if (native && hiddenFlag) { placeReturn(); return; }
    const { width: w, height: h } = frame ? viewport : ui.viewportSize(window);
    // Measure natural row height, not the previously constrained scroll area.
    // This lets the panel shrink on filter changes and prevents resize loops.
    const naturalListHeight = 10 + [...list.children].reduce((sum, node, index) =>
      sum + node.offsetHeight + (index && node.classList.contains("group") ? 4 : 0), 0);
    const panelHeight = expanded ? header.offsetHeight + footer.offsetHeight + note.offsetHeight + naturalListHeight : 0;
    const layout = ui.glassLayout(position, w, h, expanded, panelHeight);
    compact.classList.toggle("dock-horizontal", layout.horizontal);
    const setRect = (node, r) => {
      if (r) Object.assign(node.style, { left: r.left + "px", top: r.top + "px",
        width: r.width + "px", height: r.height + "px" });
    };
    setRect(compact, layout.capsule);
    setRect(panel, layout.panel);
    Object.assign(box.style, { left: (frame ? 0 : layout.left) + "px", top: (frame ? 0 : layout.top) + "px",
      right: "auto", width: layout.width + "px", height: layout.height + "px" });
    if (native) placeReturn();
    if (frame) {
      const key = JSON.stringify([layout.width, layout.height, expanded, panelHeight]);
      if (key !== lastSize) { lastSize = key; post({ type: "tp-frame-size", expanded, panelHeight }); }
    }
  }

  function syncOverlayVisibility() {
    // A system-notification click can offer a return without reopening a hidden capsule.
    if (native) {
      box.hidden = stack.hidden = !styled || hiddenFlag;
      host.hidden = !web.conversationPage(location.href) || (hiddenFlag && back.hidden);
    } else host.hidden = !side && hiddenFlag;
  }

  function render() {
    if (native && !document.hidden && web.conversationPage(location.href) && !host.isConnected)
      document.documentElement.append(host);
    // The explicitly opened browser side panel is independent of the floating overlay.
    syncOverlayVisibility();
    if (toastOnly) { reconcileSticky(); layoutSurface(); return; }
    if (document.hidden || host.hidden || native && hiddenFlag) {
      if (panelClock !== null) { clearInterval(panelClock); panelClock = null; }
      return;
    }
    reconcileSticky();
    const now = Date.now();
    const view = rules.view(state, now, groupMode === "tab"
      ? task => Boolean(ui.groupFor(task, groupMode, tabGroups)) : undefined);
    // 三个数字是「有多少事要处理」的指标，不随当前分组视图收缩：
    // TAB 模式只列已打开标签组里的会话，但回复/通知是按全量判定的，
    // 两套口径不一致就会出现「弹了提醒、计数还是 0」。
    const counts = groupMode === "tab" ? rules.view(state, now).counts : view.counts;
    totalCounts = counts;
    const warning = explain(view);
    const allZero = !view.stale && kinds.every(kind => counts[kind] === 0);
    box.classList.toggle("symbols", symbols.enabled);
    for (const counter of counters) {
      counter.classList.toggle("all-zero", allZero);
      counter.classList.toggle("alerting", Boolean(warning));
    }
    for (const button of buttons) {
      const kind = button.dataset.filter;
      const count = counts[kind];
      const value = view.stale ? "–" : String(count);
      button.querySelector(".number-value").textContent = value;
      let icon = button.querySelector(".number-symbol");
      if (symbols.enabled && symbols[kind]) {
        if (!icon) {
          icon = element("i", "number-symbol");
          icon.setAttribute("aria-hidden", "true");
          button.prepend(icon);
        }
        ui.paintSymbol(icon, kind, symbols[kind]);
      } else icon?.remove();
      button.setAttribute("aria-pressed", String(filter === kind));
      button.setAttribute("aria-expanded", String(expanded));
      button.classList.toggle("zero", !count || view.stale);
      button.classList.toggle("dimmed", Boolean(filter && filter !== kind));
      button.title = names[kind] + " · " + (view.stale ? "待更新" : value);
      button.setAttribute("aria-label", button.title);
    }
    // The brush follows DA/TAB membership, including collapsed and filtered rows.
    const scope = groupMode === "tab" ? "TAB" : "DA";
    brush.title = "清理 " + scope + " 视图全部 " + view.tasks.length + " 条会话（含筛选外，保留标签页）";
    brush.setAttribute("aria-label", brush.title);
    brush.disabled = !view.tasks.length;
    compact.hidden = side || expanded;
    panel.hidden = !expanded;
    for (const button of groupButtons) button.setAttribute("aria-pressed", String(button.dataset.mode === groupMode));
    pin.setAttribute("aria-pressed", String(pinned));
    pin.title = pinned ? "已固定展开（点击取消）" : "固定展开";
    const clockWanted = expanded && !document.hidden && !host.hidden;
    if (!clockWanted && panelClock !== null) {
      clearInterval(panelClock);
      panelClock = null;
    } else if (clockWanted && panelClock === null) {
      panelClock = setInterval(() => updateTimes(Date.now()), 1_000);
    }
    if (!expanded) { layoutSurface(); return; }
    const age = state.at ? now - state.at : 0;
    const panelNote = flash || warning || (age > 12_000 ? "数据 " + ui.durationLabel(age) + " 前" : "");
    note.textContent = panelNote;
    note.hidden = !panelNote;
    note.classList.toggle("flash", Boolean(flash && !warning));
    drawRows(view.tasks, view.stale);
    updateTimes(now);
    layoutSurface();
  }

  for (const button of buttons) {
    button.addEventListener("click", event => {
      const kind = button.dataset.filter;
      filter = filter === kind ? "" : kind;
      menu = null;
      choices.clear();
      actionError = "";
      setExpanded(true);
      if (event.detail === 0) root.querySelector(`.horizontal [data-filter="${kind}"]`).focus({ preventScroll: true });
    });
  }
  const blank = root.querySelector(".header-blank");
  function toggleGroups() {
    const allClosed = groups.some(isOpen);
    for (const group of groups) choices.set(group.key, !allClosed);
    render();
  }
  blank.addEventListener("dblclick", event => { if (Date.now() >= suppressClickUntil) toggleGroups(); });
  blank.addEventListener("click", event => { if (event.detail === 0) toggleGroups(); });
  for (const button of groupButtons) button.addEventListener("click", () => {
    groupMode = button.dataset.mode === "tab" ? "tab" : "dataagent";
    menu = null;
    choices.clear(); lastRows = "";
    void chrome.storage.local.set({ [ui.keys.grouping]: groupMode }).catch(() => {});
    render();
  });
  root.querySelector(".settings").addEventListener("click", () => { void request("tp.settings").catch(() => {}); });
  brush.addEventListener("click", () => { void clearList(); });
  pin.addEventListener("click", () => { savePin(!pinned); render(); });
  root.querySelector(".close").addEventListener("click", event => { if (event.isTrusted || event.detail !== undefined) hideOverlay(); });
  function hoverPanel(event) {
    if (event.pointerType === "touch" || drag || toastOnly || side) return;
    hovered = true;
    cancelHover();
    if (!expanded && !event.buttons) hoverTimer = setTimeout(() => setExpanded(true), 120);
  }
  box.addEventListener("pointerenter", hoverPanel);
  // After docking a cross-origin frame Chromium can deliver movement over
  // the pill without a new pointerenter. Arm once, never reset on each move.
  if (frame && !toastOnly) compact.addEventListener("pointermove", event => {
    if (!expanded && hoverTimer === null && !event.buttons) hoverPanel(event);
  });
  box.addEventListener("pointerleave", () => {
    hovered = false;
    cancelHover();
    if (!drag && !side && !pinned && expanded && !root.activeElement?.matches(":focus-visible")) {
      hoverTimer = setTimeout(() => setExpanded(false), 150);
    }
  });
  // The cross-origin iframe moves during a drag. Chromium may transfer
  // pointer events to its parent when its clipped hit region changes. Start
  // the parent gesture on pointerdown, so it can continue the same drag.
  box.addEventListener("pointerdown", event => {
    if (event.button !== 0) return;
    // A new deliberate click is not the synthetic click from a prior drag.
    suppressClickUntil = 0;
    if (side || toastOnly || drag || !event.target.closest(".compact,.horizontal,.header-blank")) return;
    cancelHover();
    drag = { pointer: event.pointerId, gesture: ++gestureSerial, x: event.screenX, y: event.screenY,
      start: ui.normalized(position), dx: 0, dy: 0, moved: false, target: event.target };
    if (frame) post({ type: "tp-frame-drag-start", gesture: drag.gesture, x: drag.x, y: drag.y });
    try { event.target.setPointerCapture(event.pointerId); } catch {}
  });
  function applyDrag(done = false) {
    if (!drag) return;
    if (frame) {
      post({ type: "tp-frame-drag", gesture: drag.gesture,
        x: drag.x + drag.dx, y: drag.y + drag.dy, done });
    } else if (drag.moved) {
      const { width, height } = ui.viewportSize(window);
      position = ui.move(drag.start, drag.dx, drag.dy, width, height);
      layoutSurface();
      if (done) void chrome.storage.local.set({ [ui.keys.position]: position }).catch(() => {});
    }
  }
  function measureDrag(event) {
    drag.dx = event.screenX - drag.x; drag.dy = event.screenY - drag.y;
    drag.moved ||= Math.hypot(drag.dx, drag.dy) >= 5;
  }
  function clearDrag(moved = false) {
    if (dragFrame) cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    if (moved || drag?.moved) suppressClickUntil = Date.now() + 350;
    const previous = drag;
    drag = null;
    try {
      if (previous?.target.hasPointerCapture(previous.pointer)) previous.target.releasePointerCapture(previous.pointer);
    } catch {}
  }
  box.addEventListener("pointermove", event => {
    if (!drag || event.pointerId !== drag.pointer) return;
    measureDrag(event);
    if (!drag.moved) return;
    event.preventDefault();
    if (!dragFrame) dragFrame = requestAnimationFrame(() => { dragFrame = 0; applyDrag(); });
  });
  function endDrag(event) {
    if (!drag || event.pointerId !== drag.pointer) return;
    if (event.type === "pointerup") measureDrag(event);
    if (dragFrame) cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    applyDrag(true);
    clearDrag();
  }
  box.addEventListener("pointerup", endDrag);
  box.addEventListener("pointercancel", endDrag);
  root.addEventListener("click", event => {
    if (Date.now() < suppressClickUntil) { event.preventDefault(); event.stopImmediatePropagation(); return; }
    if (menu && !event.target.closest?.(".task-menu")) {
      menu = null;
      setTimeout(render, 0);
    }
  }, true);
  root.addEventListener("keydown", event => {
    if (event.key === "Escape" && expanded) {
      event.stopPropagation();
      if (menu) { menu = null; render(); }
      else closePanel(true);
    }
  });

  function layoutToasts() {
    toasts.sort((a, b) => Number(b.important) - Number(a.important));
    toasts.forEach(({ button }, index) => {
      button.style.setProperty("--index", index);
      button.style.zIndex = toasts.length - index;
    });
    // Replace/remove/add within the same turn before reporting the iframe
    // height. A transient zero must not tear down a sticky successor.
    if (!toastLayoutPending) {
      toastLayoutPending = true;
      queueMicrotask(() => { toastLayoutPending = false; layoutSurface(); });
    }
  }

  function removeToast(key) {
    const index = toasts.findIndex(item => item.key === key);
    if (index < 0) return;
    const [item] = toasts.splice(index, 1);
    clearTimeout(item.timer);
    item.button.remove();
    layoutToasts();
  }

  function closeToast(task, key) {
    // Start the durable update before tearing down the last toast iframe.
    // The local suppression prevents the sticky renderer immediately
    // re-creating the toast while the storage broadcast is in flight.
    locallyClosedToasts.add(key);
    while (locallyClosedToasts.size > 128) locallyClosedToasts.delete(locallyClosedToasts.values().next().value);
    void request("tp.toast.close", { id: task.id, key, alertKey: task.alertKey }).catch(() => {});
    removeToast(key);
    reconcileSticky();
  }

  function showToast(task, duration = 15_000, snapshot = state) {
    const key = task?.eventKey || task?.revision;
    if (!web.id(task?.id) || !task.revision || !key || locallyClosedToasts.has(key) ||
        rules.toastClosed(snapshot, task.id, key, task.alertKey) ||
        rules.toastClosed(state, task.id, key, task.alertKey) ||
        toasts.some(item => item.key === key)) return;
    const important = task.important === true;
    if (!important && toasts.length >= 3 && toasts.every(t => t.important)) return;
    const title = oneLine(task.name);
    const toastTitle = task.title || "Agent 回话了";
    const button = element("div", "toast" + (task.failed ? " stuck" : "") + (important ? " important" : ""));
    const open = element("button", "toast-open");
    open.type = "button";
    open.title = title;
    open.setAttribute("aria-label", toastTitle + " · " + title);
    const body = element("span", "toast-body", title);
    open.append(element("span", "toast-title", toastTitle), body);
    const close = element("button", "toast-close", "×");
    close.type = "button";
    close.title = "关闭提醒（保留未读）";
    close.setAttribute("aria-label", "关闭提醒 · " + title);
    close.addEventListener("click", event => {
      event.stopPropagation();
      if (event.isTrusted) closeToast(task, key);
    });
    button.append(open, close);
    if (!important && !task.eventKey && !task.failed) {
      const later = element("button", "toast-later", "5 分钟后提醒");
      later.type = "button";
      later.title = "保留未读，提前查看或收到新回复后自动取消";
      later.setAttribute("aria-label", "5 分钟后提醒 · " + title);
      later.addEventListener("click", async event => {
        event.stopPropagation();
        if (!event.isTrusted || later.disabled) return;
        later.disabled = true;
        const result = await request("tp.snooze", { id: task.id, revision: task.revision }).catch(() => null);
        if (result?.ok) removeToast(key);
        else {
          later.disabled = false;
          later.textContent = "未设置 · 重试";
        }
      });
      button.append(later);
    }
    open.addEventListener("click", async event => {
      if (!event.isTrusted) return;
      const result = await command("tp.open", task, {
        intent: task.eventKey && !task.snoozed ? "row" : "notice", fromToast: true
      });
      // Important replies are removed by durable acknowledgment, not by
      // a click response alone. A failed or deferred jump remains retryable.
      if (!important && (task.eventKey ? result?.ok : rules.mayDismissNotice(result))) {
        button.setAttribute("data-dismissing", "");
        setTimeout(() => removeToast(key), 110);
      }
    });
    toasts.unshift({ id: task.id, key, revision: task.revision, important, alertKey: task.alertKey,
      button, timer: important ? null : setTimeout(() => removeToast(key), Math.max(100, duration)) });
    if (toasts.length > 3) {
      const victim = [...toasts].reverse().find(t => !t.important);
      if (victim) removeToast(victim.key);
      else removeToast(toasts.at(-1).key);
    }
    if (!toasts.some(t => t.key === key)) return;
    stack.prepend(button);
    layoutToasts();
    fitText(body, title);
  }

  function reconcileSticky() {
    if (!styled || side || document.hidden) return;
    const selected = rules.importantNotices(state)
      .filter(task => !locallyClosedToasts.has(task.revision)).slice(0, 3);
    if (frame && !toastOnly) {
      // The ordinary host receives a boolean only, never names or IDs.
      const signature = selected.map(t => t.revision).join("\n");
      if (signature !== stickyActive) {
        stickyActive = signature;
        post({ type: "tp-frame-sticky", active: selected.length > 0 });
      }
      return;
    }
    if (!native && !toastOnly) return;
    const revisions = new Set(selected.map(t => t.revision));
    for (const toast of [...toasts])
      if (toast.important && !revisions.has(toast.revision)) removeToast(toast.key);
    for (const task of [...selected].reverse()) {
      const ordinary = toasts.find(t => t.key === task.revision && !t.important);
      if (ordinary) removeToast(ordinary.key);
      showToast(task);
    }
  }

  function eventToast(event, saved, duration) {
    if (!rules.localAlertAccessible(saved, event) || saved.taskAlerts?.[event.key]?.eventKey !== event.eventKey ||
        rules.toastClosed(saved, event.id, event.eventKey, event.key)) return;
    const task = saved.tasks[event.id];
    showToast({ id: task.id, name: task.name, revision: event.revision, eventKey: event.eventKey,
      alertKey: event.key, title: event.title, snoozed: event.kind === "snooze",
      failed: event.kind !== "snooze" }, duration, saved);
  }

  const toastSeen = new Set();
  let toastRequest = 0;
  async function refreshToasts() {
    if (!toastOnly) return;
    const generation = ++toastRequest;
    const result = await request("tp.surface.toasts").catch(() => null);
    if (generation !== toastRequest) return;
    toastLoaded = true;
    // Read the authorized snapshot again; an acknowledgment may have arrived
    // while this isolated frame was loading.
    const epoch = stateEpoch;
    const saved = await chrome.storage.local.get(web.keys.state).catch(() => null);
    if (generation !== toastRequest) return;
    if (saved && result?.ok && epoch === stateEpoch) state = saved[web.keys.state] ?? rules.blank();
    if (result?.ok) reconcileSticky();
    for (const task of [...(result?.tasks || [])].reverse()) {
      if (toastSeen.has(task.revision)) continue;
      toastSeen.add(task.revision);
      const current = state.tasks[task.id];
      if (current?.pending && rules.revision(current) === task.revision &&
          rules.taskAccessible(state, current) && !rules.isDismissed(current)) showToast(task, result.remaining);
    }
    for (const event of result?.events || []) {
      if (toastSeen.has(event.eventKey)) continue;
      toastSeen.add(event.eventKey);
      eventToast(event, state, Math.max(100, 15_000 - (Date.now() - event.at)));
    }
    while (toastSeen.size > 128) toastSeen.delete(toastSeen.values().next().value);
    layoutSurface();
  }

  let stateChanged = false, stateEpoch = 0;
  let pinChanged = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes[web.keys.state]) {
      stateChanged = true;
      stateEpoch++;
      state = changes[web.keys.state].newValue ?? rules.blank();
      for (const toast of [...toasts]) {
        const task = state.tasks[toast.id];
        if (rules.toastClosed(state, toast.id, toast.key, toast.alertKey)) {
          removeToast(toast.key);
        } else if (toast.alertKey) {
          const event = state.taskAlerts?.[toast.alertKey];
          if (!event || event.eventKey !== toast.key || !rules.localAlertAccessible(state, event)) removeToast(toast.key);
        } else if (!toast.important && (!task?.pending || !rules.taskAccessible(state, task) || rules.isDismissed(task) ||
            !rules.recentNoticeActivity(task, Date.now()) || rules.revision(task) !== toast.revision)) removeToast(toast.key);
      }
    }
    if (changes[pinKey]) {
      pinChanged = true;
      pinned = changes[pinKey].newValue === true;
      if (pinned || !hovered) expanded = side || pinned;
    }
    if (changes[ui.keys.hidden]) { hiddenFlag = changes[ui.keys.hidden].newValue === true; hiddenChanged = true; }
    if (changes[ui.keys.position] || changes[ui.keys.grouping] || changes[ui.keys.tabGroups] || changes[ui.keys.symbols]) {
      for (const key of [ui.keys.position, ui.keys.grouping, ui.keys.tabGroups, ui.keys.symbols]) if (changes[key]) prefsChanged.add(key);
      if (changes[ui.keys.position] && !drag && !frame) position = changes[ui.keys.position].newValue;
      if (changes[ui.keys.grouping]) {
        groupMode = changes[ui.keys.grouping].newValue === "tab" ? "tab" : "dataagent";
        choices.clear(); lastRows = "";
      }
      if (changes[ui.keys.tabGroups]) tabGroups = changes[ui.keys.tabGroups].newValue || {};
      if (changes[ui.keys.symbols]) symbols = ui.savedSymbols(changes[ui.keys.symbols].newValue);
    }
    if (changes[web.keys.state] || changes[pinKey] || changes[ui.keys.position] ||
        changes[ui.keys.grouping] || changes[ui.keys.tabGroups] || changes[ui.keys.hidden] ||
        changes[ui.keys.symbols]) render();
  });
  chrome.storage.local.get([web.keys.state, pinKey, ui.keys.position, ui.keys.grouping, ui.keys.tabGroups, ui.keys.hidden, ui.keys.symbols]).then(items => {
    if (!stateChanged) state = items[web.keys.state] ?? rules.blank();
    if (!pinChanged) {
      pinned = items[pinKey] === true;
      if (pinned) expanded = true;
    }
    if (!frame && !prefsChanged.has(ui.keys.position)) position = items[ui.keys.position];
    if (!prefsChanged.has(ui.keys.grouping)) groupMode = items[ui.keys.grouping] === "tab" ? "tab" : "dataagent";
    if (!prefsChanged.has(ui.keys.tabGroups)) tabGroups = items[ui.keys.tabGroups] || {};
    if (!prefsChanged.has(ui.keys.symbols)) symbols = ui.savedSymbols(items[ui.keys.symbols]);
    if (!hiddenChanged) hiddenFlag = items[ui.keys.hidden] === true;
    render();
  }).catch(() => {});
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (native && msg?.kind === "tp.return.refresh") {
      void refreshReturn();
      reply({ ok: true });
      return false;
    }
    if (native && msg?.kind === "tp.route") {
      if (returnInfo && returnInfo.cid !== web.conversationId(location.href)) showReturn(null);
      ensureStyle();
      render();
      reply({ ok: true });
      return false;
    }
    if (native && msg?.kind === "tp.show") {
      ensureStyle();
      // 之前关掉过浮层：这次点击就是重新显示 + 展开
      showOverlay();
      setExpanded(true);
      reply({ ok: true });
    }
    if (native && msg?.kind === "tp.local-events" && !document.hidden && web.conversationPage(location.href)) {
      void chrome.storage.local.get(web.keys.state).then(items => {
        if (document.hidden || !web.conversationPage(location.href)) return reply({ ok: false });
        const saved = items[web.keys.state] ?? rules.blank(), keys = new Set(msg.keys || []);
        for (const event of Object.values(saved.taskAlerts || {}))
          if (keys.has(event.eventKey) && Date.now() - event.at < 15_000)
            eventToast(event, saved, Math.max(100, 15_000 - (Date.now() - event.at)));
        reply({ ok: true });
      }).catch(() => reply({ ok: false }));
      return true;
    }
    if (native && msg?.kind === "tp.replies" && !document.hidden && web.conversationPage(location.href)) {
      // Storage changes and worker messages can be delivered in either order.
      // Revalidate the exact reply before displaying a delayed toast.
      void chrome.storage.local.get(web.keys.state).then(items => {
        if (document.hidden || !web.conversationPage(location.href)) return reply({ ok: false });
        const saved = items[web.keys.state] ?? rules.blank();
        for (const task of msg.tasks ?? []) {
          const current = saved.tasks[task.id];
          if (current?.pending && rules.taskFresh(saved, current, Date.now()) && rules.canAcknowledge(current) &&
              !rules.isDismissed(current) && rules.recentNoticeActivity(current, Date.now()) &&
              rules.revision(current) === task.revision) showToast(task, 15_000, saved);
        }
        reply({ ok: true });
      }).catch(() => reply({ ok: false }));
      return true;
    }
  });
  // A real interaction with the DataAgent page (not the capsule) is an
  // independent visit after an old notification landed on this conversation.
  let lastVisitAt = 0, lastVisitKey = "";
  function userVisit(event) {
    if (!event.isTrusted || document.hidden || !document.hasFocus() ||
        event.composedPath().includes(host)) return;
    const id = web.conversationId(location.href);
    if (!id) return;
    const task = state.tasks[id];
    const key = id + "/" + (task ? rules.revision(task) : "");
    const now = Date.now();
    // Debounce repeated input for the same reply, never a newer reply version.
    if (key === lastVisitKey && now - lastVisitAt < 2_000) return;
    lastVisitAt = now;
    lastVisitKey = key;
    void chrome.runtime.sendMessage({ kind: "tp.visit", id, at: now }).catch(() => {});
  }
  if (native) {
    document.addEventListener("pointerdown", userVisit, true);
    document.addEventListener("keydown", userVisit, true);
    document.addEventListener("wheel", userVisit, { capture: true, passive: true });
  }
  if (frame) window.addEventListener("message", event => {
    if (event.source !== parent || event.origin !== attached.origin) return;
    if (event.data?.type === "tp-host-drag-ended" && drag?.gesture === event.data.gesture)
      clearDrag(event.data.moved === true);
    if (event.data?.type === "tp-host-open" && !toastOnly) setExpanded(!expanded);
    if (event.data?.type === "tp-host-refresh" && toastOnly) void refreshToasts();
    if (event.data?.type === "tp-host-viewport" && !toastOnly) {
      viewport = { width: Math.max(1, Math.min(10000, Number(event.data.width) || 240)),
        height: Math.max(1, Math.min(10000, Number(event.data.height) || 600)) };
      position = ui.normalized(event.data.position);
      frameGeometryReady = true;
      layoutSurface();
    }
  });
  function resumeSurface() {
    if (!alive() || document.hidden) return;
    ensureStyle();
    if (native && returnInfo) {
      showReturn(returnInfo);
      void refreshReturn();
    }
    render();
  }
  document.addEventListener("visibilitychange", resumeSurface);
  window.addEventListener("pageshow", resumeSurface);
  window.addEventListener("resize", () => { if (expanded) updateTimes(Date.now(), true); layoutSurface(); });
  if (!toastOnly && !side) {
    const observer = new ResizeObserver(layoutSurface);
    observer.observe(list);
    observer.observe(note);
    if (native) observer.observe(document.compatMode === "BackCompat" ? document.body : document.documentElement);
  }
  const clock = toastOnly ? null : setInterval(() => {
    if (!alive()) {
      clearInterval(clock);
      clearInterval(panelClock);
      host.remove();
    } else if (!document.hidden) render();
  }, 15_000);
})().catch(error => console.warn("TaskPulse:", error?.message || error));
