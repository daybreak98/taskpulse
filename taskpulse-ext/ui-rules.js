// Shared, pure presentation rules. No browsing or collection here.
(() => {
  const keys = {
    enabled: "tp-web-global-enabled", position: "tp-web-position",
    grouping: "tp-web-grouping", tabGroups: "tp-web-tab-groups", hidden: "tp-web-hidden",
    symbols: "tp-web-symbols", openMode: "tp-web-open-mode",
    surface: tabId => "tp-web-surface:" + tabId,
    toast: tabId => "tp-web-toast:" + tabId
  };
  const origins = ["http://*/*", "https://*/*"];
  // 胶囊三个颜色的状态符号：默认关闭，可按状态自定义（最长 2 个字符，留空表示不显示）。
  // Draw matching defaults as monochrome icons, independent of the system emoji font.
  const symbolVersion = 3;
  const symbolDefaults = Object.freeze({ running: "↻", attention: "💬", stuck: "⚠" });
  const symbolPaths = {
    running: "M9.25 2.5A4.9 4.9 0 1 0 10.75 7.2A.93.93 0 0 0 8.95 6.75A3.05 3.05 0 1 1 7.92 3.78L6.85 4.8Q6.4 5.36 7.14 5.4H10.55Q11 5.4 11 4.95V1.55Q11 .8 10.48 1.3Z",
    attention: "M3.5 1.25H8.5Q11.5 1.25 11.5 4.25V6.5Q11.5 9.5 8.5 9.5H5.6L2.85 11.18Q2.2 11.56 2.3 10.78L2.52 9.4Q.5 8.95 .5 6.5V4.25Q.5 1.25 3.5 1.25Z" +
      "M2.5 5.4a.8.8 0 1 0 1.6 0a.8.8 0 1 0-1.6 0M5.2 5.4a.8.8 0 1 0 1.6 0a.8.8 0 1 0-1.6 0M7.9 5.4a.8.8 0 1 0 1.6 0a.8.8 0 1 0-1.6 0",
    stuck: "M5 .97Q6-.57 7 .97L11.55 9.35Q12.3 10.95 10.5 10.95H1.5Q-.3 10.95 .45 9.35Z" +
      "M5.12 4.14a.88.88 0 1 1 1.76 0L6.72 6.65a.72.72 0 0 1-1.44 0ZM5.1 8.94a.9.9 0 1 0 1.8 0a.9.9 0 1 0-1.8 0"
  };
  function paintSymbol(node, kind, glyph) {
    if (node.dataset.symbol === glyph) return;
    node.dataset.symbol = glyph;
    if (glyph !== symbolDefaults[kind]) {
      node.textContent = glyph;
      return;
    }
    const element = name => node.ownerDocument.createElementNS("http://www.w3.org/2000/svg", name);
    const icon = element("svg"), path = element("path"), desc = element("desc");
    icon.setAttribute("viewBox", "0 0 12 12");
    icon.setAttribute("width", "1em");
    icon.setAttribute("height", "1em");
    icon.setAttribute("display", "block");
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("focusable", "false");
    desc.textContent = glyph;
    path.setAttribute("fill", "currentColor");
    path.setAttribute("fill-rule", "evenodd");
    path.setAttribute("d", symbolPaths[kind]);
    icon.append(desc, path);
    node.replaceChildren(icon);
  }
  const openModeDefaults = "newtab";
  function openMode(value) { return value === "reuse" ? "reuse" : openModeDefaults; }
  function symbols(value) {
    const raw = value && typeof value === "object" ? value : {};
    const glyph = (v, fallback) => {
      if (typeof v !== "string") return fallback;
      const clean = v.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").replace(/\s+/gu, "");
      if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
        return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(clean)]
          .slice(0, 2).map(item => item.segment).join("");
      }
      return Array.from(clean).slice(0, 2).join("");
    };
    return {
      enabled: raw.enabled === true,
      running: glyph(raw.running, symbolDefaults.running),
      attention: glyph(raw.attention, symbolDefaults.attention),
      stuck: glyph(raw.stuck, symbolDefaults.stuck)
    };
  }
  function savedSymbols(value) {
    // Older builds saved the entire preset even when only the switch changed.
    // Preserve partial customizations, intentional blanks and newly typed legacy glyphs.
    if (value && value.version === undefined && value.running === "▶" &&
        value.attention === "Ⅱ" && value.stuck === "■") return symbols();
    // Counts only on upgrade. Keep custom glyphs for an explicit opt-in.
    const saved = symbols(value);
    if (value?.version !== symbolVersion) saved.enabled = false;
    return saved;
  }
  const twoDigits = n => String(n).padStart(2, "0");
  function durationLabel(ms, options = {}) {
    // Accept the original boolean countdown flag as well as named options.
    const countdown = options === true || options.countdown;
    const precise = options.precise;
    // Round once at the second boundary. A positive countdown must never read 0s.
    const value = Number.isFinite(ms) ? Math.max(0, ms) / 1_000 : 0;
    const seconds = countdown ? Math.ceil(value) : Math.floor(value);
    if (seconds < 60) return seconds + "s";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + "m" + twoDigits(seconds % 60) + "s";
    const hours = Math.floor(minutes / 60);
    const head = hours < 24 ? hours + "h" : Math.floor(hours / 24) + "d" + twoDigits(hours % 24) + "h";
    if (hours >= 24 && !precise) return head;
    return head + twoDigits(minutes % 60) + "m" + (precise ? twoDigits(seconds % 60) + "s" : "");
  }
  // innerWidth/Height include classic scrollbars; fixed overlay geometry
  // must use the drawable content viewport, including in quirks mode.
  function viewportSize(win) {
    const doc = win.document;
    const root = doc?.compatMode === "BackCompat" ? doc.body : doc?.documentElement;
    const dimension = (client, inner) => Math.max(1, Math.floor(
      Number.isFinite(client) && client > 0 ? Math.min(client, Number.isFinite(inner) && inner > 0 ? inner : client) :
        Number.isFinite(inner) && inner > 0 ? inner : 1));
    return { width: dimension(root?.clientWidth, win.innerWidth),
      height: dimension(root?.clientHeight, win.innerHeight) };
  }
  const clamp = (value, lo, hi) => Math.min(Math.max(value, lo), Math.max(lo, hi));
  const normalized = value => ({
    x: Number.isFinite(value?.x) ? clamp(value.x, 0, 1) : 1,
    y: Number.isFinite(value?.y) ? clamp(value.y, 0, 1) : null,
    ...(value?.edge === "top" ? { edge: "top" } : {})
  });
  // One geometry for every presentation, including the expanded header.
  // The vertical capsule is an exact 90-degree rotation; digits stay upright.
  const pill = Object.freeze({ long: 96, short: 28 });
  const pillSize = horizontal => horizontal ? { width: pill.long, height: pill.short } :
    { width: pill.short, height: pill.long };
  function move(value, dx, dy, w, h) {
    const p = normalized(value), wasTop = p.edge === "top";
    const before = pillSize(wasTop);
    const oldW = Math.min(w, before.width), oldH = Math.min(h, before.height);
    const x = p.x * Math.max(0, w - oldW) + oldW / 2 + dx;
    const y = (wasTop ? 8 : p.y === null ? 22 : p.y * Math.max(0, h - oldH)) + dy;
    const edge = y <= (wasTop ? 64 : 42) ? "top" : "";
    const after = pillSize(Boolean(edge));
    const cw = Math.min(w, after.width), ch = Math.min(h, after.height);
    return { x: clamp((x - cw / 2) / Math.max(1, w - cw), 0, 1),
      y: edge ? 0 : clamp(y / Math.max(1, h - ch), 0, 1), ...(edge ? { edge } : {}) };
  }
  function place(value, viewportWidth, viewportHeight, width, height) {
    const p = normalized(value);
    const anchorX = p.x * Math.max(0, viewportWidth - 44);
    const anchorY = p.y === null ? 22 : p.y * Math.max(0, viewportHeight - 84);
    return { left: Math.round(clamp(anchorX - (width - 44) * p.x, 0, viewportWidth - width)),
      top: Math.round(clamp(anchorY, 0, viewportHeight - height)) };
  }
  const rect = (left, top, width, height) => ({
    left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height)
  });
  function glassLayout(value, w, h, expanded = false, panelHeight = 0) {
    const p = normalized(value), horizontal = p.edge === "top";
    w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
    const size = pillSize(horizontal);
    const cw = Math.min(w, size.width), ch = Math.min(h, size.height);
    const x = Math.round(p.x * (w - cw));
    const y = Math.round(clamp(horizontal ? 8 : p.y === null ? 22 : p.y * (h - ch), 0, h - ch));
    if (expanded) {
      // Restore the original replacement interaction: the panel occupies
      // the capsule's anchor, with a horizontal counter inside its header.
      // Cover the previous capsule so hover expansion cannot flicker.
      const pw = Math.min(240, w);
      const ph = Math.min(h, Math.max(ch, Math.round(panelHeight) || 0));
      const left = clamp(x - (pw - cw) * p.x, 0, w - pw);
      const top = clamp(y, 0, h - ph);
      return { ...rect(left, top, pw, ph), horizontal, capsule: null, panel: rect(0, 0, pw, ph) };
    }
    return { ...rect(x, y, cw, ch), horizontal, capsule: rect(0, 0, cw, ch), panel: null };
  }
  // Clip to the rounded shapes, not to their bounding rectangles: a
  // rectangular iframe clip leaves visibly cut-off shadow corners on light pages.
  function glassClip(layout) {
    const rounded = (r, radius) => {
      const x = r.left, y = r.top, right = x + r.width, bottom = y + r.height;
      const k = Math.min(radius, r.width / 2, r.height / 2);
      if (!k) return "M" + x + " " + y + "H" + right + "V" + bottom + "H" + x + "Z";
      const arc = (a, b) => "A" + k + " " + k + " 0 0 1 " + a + " " + b;
      return "M" + (x + k) + " " + y + "H" + (right - k) + arc(right, y + k) +
        "V" + (bottom - k) + arc(right - k, bottom) + "H" + (x + k) +
        arc(x, bottom - k) + "V" + (y + k) + arc(x + k, y) + "Z";
    };
    return "path('" + (layout.panel ? rounded(layout.panel, 12) : rounded(layout.capsule, 999)) + "')";
  }
  function ordinary(value) {
    try {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) ? url : null;
    } catch { return null; }
  }
  const colors = { grey: "#9aa6ae", blue: "#78a6db", red: "#d28d8e", yellow: "#d2b46e",
    green: "#78b99b", pink: "#cb95b6", purple: "#a99ad8", cyan: "#75b8c4", orange: "#d9a077" };
  const clean = value => String(value ?? "").replace(/\s+/gu, " ").trim().slice(0, 80);
  function buildGroups(tabs, groups, web) {
    const byId = new Map(groups.map(group => [group.id, group]));
    const selected = new Map();
    // Prefer the active copy within grouped tabs, then deterministic tab ID.
    // A duplicate open conversation contributes exactly one row.
    const sorted = [...tabs].sort((a,b) => Number(b.groupId >= 0) - Number(a.groupId >= 0) ||
      Number(Boolean(b.active)) - Number(Boolean(a.active)) || a.id - b.id);
    for (const tab of sorted) {
      const url = web.conversationPage(tab.url);
      const cid = web.conversationId(tab.url);
      if (!url || !cid || selected.has(cid)) continue;
      const agentId = web.id(url.searchParams.get("agentId"));
      const group = byId.get(tab.groupId);
      selected.set(cid, tab.groupId >= 0 ? { agentId, key: "tab:" + tab.groupId,
        name: group ? clean(group.title) || "未命名标签组" : "标签组名称待更新",
        color: colors[group?.color] || colors.grey } :
        { agentId, key: "tab:ungrouped", name: "未分组标签页", color: "" });
    }
    return Object.fromEntries(selected);
  }
  function groupFor(task, mode, mapping = {}) {
    if (mode === "tab") {
      const match = mapping[task.id];
      return match && match.key?.startsWith("tab:") && (!match.agentId || match.agentId === task.agentId) ? match : null;
    }
    const platform = clean(task.group) || "未分组";
    return { key: "da:" + platform, name: platform, color: "" };
  }
  globalThis.TaskPulseUI = { keys, origins, viewportSize, normalized, place, move, pill, glassLayout, glassClip, ordinary, buildGroups, groupFor, durationLabel, symbols, savedSymbols, symbolVersion, symbolDefaults, paintSymbol, openMode, openModeDefaults };
})();
