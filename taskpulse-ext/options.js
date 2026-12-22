(() => {
  const ui = globalThis.TaskPulseUI, web = globalThis.TaskPulseWeb;
  const globalButton = document.getElementById("global"), status = document.getElementById("status");
  const group = document.getElementById("group");
  const symbolKinds = ["running", "attention", "stuck"];
  const symbolsToggle = document.getElementById("symbols-enabled");
  const symbolsStatus = document.getElementById("symbols-status");
  const symbolInputs = Object.fromEntries(symbolKinds.map(kind => [kind, document.getElementById("symbol-" + kind)]));
  const symbolChips = Object.fromEntries(symbolKinds.map(kind => [kind, document.getElementById("chip-" + kind)]));
  const openModeSelect = document.getElementById("open-mode");
  const openModeStatus = document.getElementById("open-mode-status");
  let enabled = false, mode = "dataagent", jumpMode = ui.openModeDefaults, symbols = ui.symbols(undefined), symbolTimer = 0;
  function paintSymbols() {
    symbolsToggle.checked = symbols.enabled;
    document.getElementById("symbol-editor").hidden = !symbols.enabled;
    for (const kind of symbolKinds) {
      if (document.activeElement !== symbolInputs[kind]) symbolInputs[kind].value = symbols[kind];
      ui.paintSymbol(symbolChips[kind], kind, symbols[kind]);
    }
  }
  function readSymbols() {
    return ui.symbols({ enabled: symbolsToggle.checked,
      running: symbolInputs.running.value, attention: symbolInputs.attention.value, stuck: symbolInputs.stuck.value });
  }
  async function saveSymbols(message) {
    clearTimeout(symbolTimer); symbolTimer = 0;
    await chrome.storage.local.set({ [ui.keys.symbols]: { ...symbols, version: ui.symbolVersion } });
    if (message) symbolsStatus.textContent = message;
  }
  function queueSymbolsSave() {
    clearTimeout(symbolTimer);
    symbolTimer = setTimeout(() => void saveSymbols("已保存，DataAgent 页面立即生效").catch(() => {}), 300);
  }
  symbolsToggle.addEventListener("change", () => {
    symbols = readSymbols();
    paintSymbols();
    symbolsToggle.disabled = true;
    void saveSymbols(symbols.enabled ? "已开启状态符号" : "已关闭状态符号")
      .catch(() => {}).finally(() => { symbolsToggle.disabled = false; });
  });
  for (const kind of symbolKinds) {
    const input = symbolInputs[kind];
    input.addEventListener("input", () => {
      symbols = readSymbols();
      ui.paintSymbol(symbolChips[kind], kind, symbols[kind]);
      queueSymbolsSave();
    });
    input.addEventListener("blur", () => {
      symbols = readSymbols();
      input.value = symbols[kind];
      ui.paintSymbol(symbolChips[kind], kind, symbols[kind]);
    });
  }
  document.getElementById("symbols-reset").addEventListener("click", () => {
    symbols = ui.symbols({ enabled: symbolsToggle.checked });
    for (const kind of symbolKinds) symbolInputs[kind].value = symbols[kind];
    paintSymbols();
    void saveSymbols("已恢复默认符号").catch(() => {});
  });
  async function refresh() {
    const saved = await chrome.storage.local.get([ui.keys.enabled, ui.keys.grouping, ui.keys.symbols, ui.keys.openMode]);
    enabled = saved[ui.keys.enabled] === true && await chrome.permissions.contains({ origins: ui.origins });
    mode = saved[ui.keys.grouping] === "tab" ? "tab" : "dataagent";
    jumpMode = ui.openMode(saved[ui.keys.openMode]);
    openModeSelect.value = jumpMode;
    if (!symbolTimer) { symbols = ui.savedSymbols(saved[ui.keys.symbols]); paintSymbols(); }
    globalButton.textContent = enabled ? "关闭全网页显示并撤销授权" : "启用全网页显示";
    group.textContent = mode === "tab" ? "切换为 DataAgent 分组" : "切换为标签组";
  }
  openModeSelect.addEventListener("change", async () => {
    const next = ui.openMode(openModeSelect.value);
    openModeSelect.disabled = true;
    try {
      await chrome.storage.local.set({ [ui.keys.openMode]: next });
      jumpMode = next;
      openModeStatus.textContent = next === "reuse" ?
        "已启用：优先复用最近的 DataAgent 标签页" : "已启用：目标会话未打开时新开标签页";
    } catch {
      openModeSelect.value = jumpMode;
      openModeStatus.textContent = "保存失败，请重试";
    } finally { openModeSelect.disabled = false; }
  });
  globalButton.addEventListener("click", async () => {
    globalButton.disabled = true;
    try {
      if (enabled) {
        await chrome.storage.local.set({ [ui.keys.enabled]: false });
        await chrome.permissions.remove({ origins: ui.origins });
        status.textContent = "已关闭全网页显示";
      } else {
        const granted = await chrome.permissions.request({ origins: ui.origins });
        await chrome.storage.local.set({ [ui.keys.enabled]: granted });
        status.textContent = granted ? "已授权，普通网页会自动显示胶囊" : "未授权，保持 DataAgent 网页模式";
      }
    } catch { status.textContent = "授权操作未完成，请重试"; }
    finally { globalButton.disabled = false; await refresh(); }
  });
  document.getElementById("reset").addEventListener("click", () =>
    chrome.storage.local.remove(ui.keys.position));
  group.addEventListener("click", async () => {
    await chrome.storage.local.set({ [ui.keys.grouping]: mode === "tab" ? "dataagent" : "tab" }); await refresh();
  });
  // 面板上的「×」会隐藏整个浮层；这里（以及工具栏图标）是恢复入口
  document.getElementById("show").addEventListener("click", async () => {
    await chrome.storage.local.set({ [ui.keys.hidden]: false });
    status.textContent = "已恢复显示，回到 DataAgent 页面即可看到胶囊";
  });
  document.getElementById("dataagent").addEventListener("click", () => chrome.tabs.create({ url: web.page }));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes[ui.keys.enabled] || changes[ui.keys.grouping] || changes[ui.keys.openMode]) void refresh();
    if (changes[ui.keys.symbols]) { symbols = ui.savedSymbols(changes[ui.keys.symbols].newValue); paintSymbols(); }
  });
  paintSymbols();
  void refresh();
})();
