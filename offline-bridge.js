(function() {
  'use strict';

  const DB_NAME = 'rumo_estrelato_offline_db';
  const DB_VERSION = 1;
  const STORE_NAME = 'records';
  const LS_KEY = 'rumo_estrelato_records_v1';

  let dbPromise = null;
  let memoryCache = null;

  function loadLS() {
    try {
      const raw = window.localStorage.getItem(LS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (e) {}
    return [];
  }

  function saveLS(arr) {
    try {
      window.localStorage.setItem(LS_KEY, JSON.stringify(arr));
    } catch (e) {}
  }

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      try {
        if (!window.indexedDB) {
          resolve(null);
          return;
        }
        const req = window.indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (ev) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
            store.createIndex('collection', 'collection', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    });
    return dbPromise;
  }

  async function idbGetAll() {
    const db = await openDB();
    if (!db) {
      if (!memoryCache) memoryCache = loadLS();
      return memoryCache.slice();
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => {
          if (!memoryCache) memoryCache = loadLS();
          resolve(memoryCache.slice());
        };
      } catch (e) {
        if (!memoryCache) memoryCache = loadLS();
        resolve(memoryCache.slice());
      }
    });
  }

  async function idbPut(rec) {
    const db = await openDB();
    if (!db) {
      if (!memoryCache) memoryCache = loadLS();
      const idx = memoryCache.findIndex((r) => r.id === rec.id);
      if (idx >= 0) memoryCache[idx] = rec;
      else memoryCache.push(rec);
      saveLS(memoryCache);
      return rec;
    }
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.put(rec);
        req.onsuccess = () => resolve(rec);
        req.onerror = () => {
          if (!memoryCache) memoryCache = loadLS();
          const idx = memoryCache.findIndex((r) => r.id === rec.id);
          if (idx >= 0) memoryCache[idx] = rec;
          else memoryCache.push(rec);
          saveLS(memoryCache);
          resolve(rec);
        };
      } catch (e) {
        reject(e);
      }
    });
  }

  async function idbDelete(id) {
    const db = await openDB();
    if (!db) {
      if (!memoryCache) memoryCache = loadLS();
      memoryCache = memoryCache.filter((r) => r.id !== id);
      saveLS(memoryCache);
      return;
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.delete(id);
        req.onsuccess = () => resolve();
        req.onerror = () => {
          if (!memoryCache) memoryCache = loadLS();
          memoryCache = memoryCache.filter((r) => r.id !== id);
          saveLS(memoryCache);
          resolve();
        };
      } catch (e) {
        resolve();
      }
    });
  }

  function makeId() {
    if (window.crypto && crypto.randomUUID) return 'rec_' + crypto.randomUUID();
    return 'rec_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function jsonResponse(obj, status) {
    return new Response(JSON.stringify(obj), {
      status: status || 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  async function handleAction(action, args) {
    const a = args || {};
    const col = a.collection || 'default';
    const now = new Date().toISOString();

    if (action === 'records.list') {
      const limit = Number(a.limit) || 100;
      const all = await idbGetAll();
      const filtered = all
        .filter((r) => r.collection === col)
        .sort((x, y) => String(y.updated_at || y.created_at).localeCompare(String(x.updated_at || x.created_at)))
        .slice(0, limit);
      return jsonResponse({ data: { records: filtered } });
    }

    if (action === 'records.create') {
      if (a.idempotency_key) {
        const all = await idbGetAll();
        const existing = all.find((r) => r.collection === col && r.idempotency_key === a.idempotency_key);
        if (existing) {
          return jsonResponse({ data: existing });
        }
      }
      const rec = {
        id: makeId(),
        collection: col,
        value: a.value,
        idempotency_key: a.idempotency_key || null,
        created_at: now,
        updated_at: now
      };
      await idbPut(rec);
      return jsonResponse({ data: rec });
    }

    if (action === 'records.replace') {
      const all = await idbGetAll();
      const existing = all.find((r) => r.id === a.id);
      const rec = {
        id: a.id || makeId(),
        collection: col,
        value: a.value,
        idempotency_key: existing ? existing.idempotency_key : null,
        created_at: existing ? existing.created_at : now,
        updated_at: now
      };
      await idbPut(rec);
      return jsonResponse({ data: rec });
    }

    if (action === 'records.delete') {
      if (a.id) await idbDelete(a.id);
      return jsonResponse({ data: { deleted: true, id: a.id } });
    }

    return jsonResponse({ error: 'Ação não suportada offline: ' + action }, 400);
  }

  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function(input, init) {
    try {
      const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      const cleanPath = urlStr.split('?')[0].split('#')[0];
      const isActions = cleanPath === 'actions' || cleanPath === '/actions' || cleanPath.endsWith('/actions');
      if (isActions && init && String(init.method || 'GET').toUpperCase() === 'POST') {
        let payload = {};
        try {
          payload = typeof init.body === 'string' ? JSON.parse(init.body) : {};
        } catch (e) {}
        return handleAction(payload.action, payload.args);
      }
    } catch (e) {
      return Promise.resolve(jsonResponse({ error: String(e && e.message || e) }, 500));
    }
    if (origFetch) return origFetch(input, init);
    return Promise.reject(new Error('fetch indisponível'));
  };

  // Intercept <a download="file.json" href="blob:..."> so Android WebView can save/share the file cleanly
  const origAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function() {
    try {
      const dl = this.getAttribute('download');
      const href = this.getAttribute('href') || '';
      if (dl && href.startsWith('blob:') && window.AndroidBridge && typeof window.AndroidBridge.saveFile === 'function') {
        const filename = dl || 'rumo-ao-estrelato-save.json';
        if (origFetch) {
          origFetch(href)
            .then((res) => res.text())
            .then((txt) => window.AndroidBridge.saveFile(filename, txt))
            .catch(() => {});
          return;
        }
      }
    } catch (e) {}
    return origAnchorClick.apply(this, arguments);
  };

  // ================= OTA Auto-Update UI Overlay =================
  let toastTimer = null;
  let toastEl = null;

  function ensureToast() {
    if (toastEl && document.body && document.body.contains(toastEl)) return toastEl;
    if (!document.body) return null;
    const el = document.createElement('div');
    el.id = 'ota-update-toast';
    el.style.cssText = [
      'position:fixed',
      'left:12px',
      'right:12px',
      'bottom:max(14px,var(--safe-area-inset-bottom,0px))',
      'z-index:99999',
      'max-width:440px',
      'margin:0 auto',
      'padding:14px 16px',
      'border-radius:16px',
      'background:rgba(7,46,24,0.97)',
      'color:#ffffff',
      'border:2px solid #22c55e',
      'box-shadow:0 12px 32px rgba(0,0,0,0.45)',
      'font-family:system-ui,-apple-system,sans-serif',
      'font-size:14px',
      'line-height:1.4',
      'transition:opacity 0.25s ease,transform 0.25s ease',
      'opacity:0',
      'transform:translateY(12px)'
    ].join(';');
    document.body.appendChild(el);
    toastEl = el;
    requestAnimationFrame(() => {
      if (toastEl) {
        toastEl.style.opacity = '1';
        toastEl.style.transform = 'translateY(0)';
      }
    });
    return el;
  }

  function hideToast() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (toastEl) {
      const old = toastEl;
      toastEl = null;
      old.style.opacity = '0';
      old.style.transform = 'translateY(12px)';
      setTimeout(() => { try { old.remove(); } catch (e) {} }, 260);
    }
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  window.__otaStatus = function(payload) {
    try {
      const data = typeof payload === 'string' ? JSON.parse(payload) : (payload || {});
      const state = data.state || '';
      const manual = !!data.manual;
      const ver = escapeHtml(data.version || '');

      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }

      if (state === 'checking') {
        if (!manual) return;
        const el = ensureToast();
        if (!el) return;
        el.innerHTML = '<div style="font-weight:800;">🔄 Procurando atualização…</div><div style="opacity:.85;font-size:13px;margin-top:2px;">Verificando se há versão nova disponível.</div>';
        return;
      }

      if (state === 'downloading') {
        const done = Number(data.done) || 0;
        const total = Number(data.total) || 1;
        const pct = Math.min(100, Math.round((done / total) * 100));
        const el = ensureToast();
        if (!el) return;
        el.innerHTML =
          '<div style="font-weight:800;">⬇️ Baixando versão ' + ver + ' (' + pct + '%)</div>' +
          '<div style="margin-top:8px;height:8px;border-radius:99px;background:rgba(255,255,255,0.18);overflow:hidden;">' +
            '<div style="height:100%;width:' + pct + '%;background:#22c55e;transition:width 0.15s ease;"></div>' +
          '</div>' +
          '<div style="opacity:.8;font-size:12px;margin-top:5px;">Seus saves continuam seguros no aparelho.</div>';
        return;
      }

      if (state === 'updated') {
        const notes = data.notes ? '<div style="opacity:.92;font-size:13px;margin-top:4px;">' + escapeHtml(data.notes) + '</div>' : '';
        const el = ensureToast();
        if (!el) return;
        el.innerHTML =
          '<div style="font-weight:900;font-size:15px;">🎉 Atualização v' + ver + ' pronta!</div>' +
          notes +
          '<div style="display:flex;gap:8px;margin-top:10px;">' +
            '<button id="ota-apply-btn" style="flex:1;padding:10px 12px;border:0;border-radius:10px;background:#22c55e;color:#052e16;font-weight:900;font-size:14px;">▶ Atualizar agora</button>' +
            '<button id="ota-later-btn" style="padding:10px 12px;border:1px solid rgba(255,255,255,0.35);border-radius:10px;background:transparent;color:#fff;font-weight:700;font-size:13px;">Depois</button>' +
          '</div>';
        const applyBtn = document.getElementById('ota-apply-btn');
        const laterBtn = document.getElementById('ota-later-btn');
        if (applyBtn) applyBtn.onclick = () => window.location.reload();
        if (laterBtn) laterBtn.onclick = () => hideToast();
        return;
      }

      if (state === 'up_to_date') {
        if (!manual) return;
        const el = ensureToast();
        if (!el) return;
        el.innerHTML = '<div style="font-weight:800;">✅ Você já está na última versão (v' + ver + ')!</div>';
        toastTimer = setTimeout(hideToast, 3200);
        return;
      }

      if (state === 'offline') {
        if (!manual) return;
        const el = ensureToast();
        if (!el) return;
        el.innerHTML = '<div style="font-weight:800;">📴 Sem internet agora</div><div style="opacity:.85;font-size:13px;margin-top:2px;">Seguindo offline com a versão ' + ver + ' salva no aparelho.</div>';
        toastTimer = setTimeout(hideToast, 3500);
        return;
      }

      if (state === 'error') {
        if (!manual) return;
        const el = ensureToast();
        if (!el) return;
        el.innerHTML = '<div style="font-weight:800;">⚠️ Não consegui verificar agora</div><div style="opacity:.85;font-size:13px;margin-top:2px;">' + escapeHtml(data.message || 'Tente novamente em instantes.') + '</div>';
        toastTimer = setTimeout(hideToast, 4000);
      }
    } catch (e) {}
  };

  // Hook the existing in-game "Procurar atualização agora" button directly to the native OTA updater
  document.addEventListener('click', function(ev) {
    try {
      if (!window.AndroidBridge || typeof window.AndroidBridge.checkForUpdateNow !== 'function') return;
      const btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
      if (!btn) return;
      const txt = (btn.innerText || btn.textContent || '').toLowerCase();
      if (txt.includes('procurar atualização agora')) {
        ev.preventDefault();
        ev.stopPropagation();
        window.AndroidBridge.checkForUpdateNow();
      }
    } catch (e) {}
  }, true);
})();
