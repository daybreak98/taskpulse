// An interruption is a pair of live tabs, never a saved page URL or a history operation.
(() => {
  const key = "tp-web-return-tabs-v1";
  const ttl = 30_000;

  function create({ signal, foregroundPage, matchesConversation, focusTab }) {
    const entries = new Map();
    const valid = entry => entry && entry.until > Date.now() && entry.until <= Date.now() + ttl;
    let lane = chrome.storage.session.get(key).then(saved => {
      const list = saved[key] || [];
      for (const entry of list) if (valid(entry)) entries.set(entry.target, entry);
      if (list.length !== entries.size) return persist();
    }).catch(() => {});
    // Keep return actions independent of collection and the read-acknowledgment lane.
    function queue(fn) {
      const result = lane.then(fn);
      lane = result.catch(() => {});
      return result;
    }
    async function persist() {
      for (const [id, entry] of entries) if (!valid(entry)) entries.delete(id);
      await chrome.storage.session.set({ [key]: [...entries.values()] });
    }
    const refresh = tabId => { void signal(tabId, { kind: "tp.return.refresh" }); };
    const describe = entry => ({ ticket: entry.ticket, until: entry.until, cid: entry.cid });

    async function capture(tabId) {
      const win = await chrome.windows.getLastFocused({});
      if (!win || !Number.isInteger(win.id) || win.id < 0) return null;
      const [tab] = await chrome.tabs.query({ windowId: win.id, active: true });
      if (!tab?.active || !Number.isInteger(tab.id) || (tabId != null && tab.id !== tabId)) return null;
      return { id: tab.id, url: tab.url, incognito: !!tab.incognito };
    }

    function offer(source, target, cid, agentId) {
      return queue(async () => {
        if (!source || target === source.id) return;
        const original = await chrome.tabs.get(source.id).catch(() => null);
        const current = await foregroundPage();
        if (!original || original.url !== source.url || original.discarded ||
            original.pendingUrl && original.pendingUrl !== original.url ||
            current?.id !== target || !!current.incognito !== source.incognito ||
            !matchesConversation(current, cid, agentId)) return;
        entries.set(target, { target, source: source.id, cid, agentId, ticket: crypto.randomUUID(), until: Date.now() + ttl });
        await persist();
        refresh(target);
      });
    }

    function peek(sender) {
      return queue(async () => {
        const entry = entries.get(sender.tab.id);
        if (!valid(entry) || !matchesConversation({ url: sender.url || sender.tab.url }, entry.cid, entry.agentId)) return {};
        return describe(entry);
      });
    }

    function use(sender, ticket) {
      return queue(async () => {
        const entry = entries.get(sender.tab.id);
        if (!valid(entry) || entry.ticket !== ticket || !matchesConversation({ url: sender.url || sender.tab.url }, entry.cid, entry.agentId))
          return { ok: false };
        const source = await chrome.tabs.get(entry.source).catch(() => null);
        const current = await foregroundPage();
        if (!valid(entry) || current?.id !== entry.target || !matchesConversation(current, entry.cid, entry.agentId))
          return { ok: false };
        if (!source || source.discarded || source.pendingUrl && source.pendingUrl !== source.url ||
            !!source.incognito !== !!current.incognito) {
          entries.delete(entry.target);
          await persist();
          return { ok: false, gone: true };
        }
        // A failed focus can be retried within the original deadline. Never reopen a closed tab.
        const landed = await focusTab(source).catch(() => null);
        if (!landed?.focused || !landed.tab?.active) return { ok: false, retry: true };
        entries.delete(entry.target);
        await persist();
        return { ok: true };
      });
    }

    function invalidate(tabId, url) {
      return queue(async () => {
        const before = entries.size;
        const dropped = [];
        for (const [id, entry] of entries) {
          if (!valid(entry) || entry.source === tabId ||
              (id === tabId && !matchesConversation({ url }, entry.cid, entry.agentId))) {
            entries.delete(id);
            if (id !== tabId || url) dropped.push(id);
          }
        }
        if (entries.size !== before) await persist();
        for (const id of dropped) refresh(id);
      });
    }
    return { capture, offer, peek, use, invalidate };
  }
  globalThis.TaskPulseReturnWorker = { create };
})();
