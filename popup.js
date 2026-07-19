let allLeads = [];
// AI provider configuration. `apiKey` is kept as a mirror of
// aiConfig.apiKey so the older gating code paths keep working.
let aiConfig = { provider: 'openai', apiKey: '', openaiModel: '', baseUrl: '', localModel: '' };
let apiKey = '';
let scrapeTabId = null;
let scrapeWindowId = null;
let hiddenTabPoll = null;

const elements = {
  notMaps: document.getElementById('not-maps'),
  noKey: document.getElementById('no-key'),
  controls: document.getElementById('controls'),
  btnScrape: document.getElementById('btn-scrape'),
  btnStop: document.getElementById('btn-stop'),
  progress: document.getElementById('progress'),
  progressFill: document.getElementById('progress-fill'),
  progressText: document.getElementById('progress-text'),
  stats: document.getElementById('stats'),
  leadCount: document.getElementById('lead-count'),
  actions: document.getElementById('actions'),
  btnExport: document.getElementById('btn-export'),
  btnClear: document.getElementById('btn-clear'),
  preview: document.getElementById('preview'),
  previewCount: document.getElementById('preview-count'),
  leadsBody: document.getElementById('leads-body'),
  // Settings panel
  btnSettings: document.getElementById('btn-settings'),
  settingsPanel: document.getElementById('settings-panel'),
  aiProvider: document.getElementById('ai-provider'),
  openaiSettings: document.getElementById('openai-settings'),
  localSettings: document.getElementById('local-settings'),
  apiKeyInput: document.getElementById('api-key'),
  openaiModelInput: document.getElementById('openai-model'),
  localBaseUrlInput: document.getElementById('local-base-url'),
  localModelInput: document.getElementById('local-model'),
  btnDetectModels: document.getElementById('btn-detect-models'),
  localModelStatus: document.getElementById('local-model-status'),
  btnSaveKey: document.getElementById('btn-save-key'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  settingsStatus: document.getElementById('settings-status'),
};

// ── Detach to a standalone window (stays open when you switch tabs) ─
// Browser popups close on focus loss by Chrome's design. Opening the
// same UI as a `chrome.windows.create({ type: 'popup' })` window
// produces a free-standing window that survives tab switches.
const isDetached = new URLSearchParams(location.search).get('win') === '1';
if (isDetached) {
  elements.btnDetach = null; // ignore — we're already detached
} else {
  elements.btnDetach = document.getElementById('btn-detach');
}
if (elements.btnDetach) {
  elements.btnDetach.addEventListener('click', async () => {
    await chrome.windows.create({
      url: chrome.runtime.getURL('popup.html?win=1'),
      type: 'popup',
      width: 440,
      height: 720,
    });
    window.close();
  });
} else {
  // Hide the button when already in a window so we don't duplicate.
  const btn = document.getElementById('btn-detach');
  if (btn) btn.style.display = 'none';
}

// ── Scrape mode (full vs test) ──────────────────────────────────────
const modeFull = document.getElementById('mode-full');
const modeTest = document.getElementById('mode-test');
const scrapeHint = document.getElementById('scrape-hint');

function applyModeUI() {
  if (modeTest?.checked) {
    elements.btnScrape.textContent = 'Scrape 1 (test)';
    if (scrapeHint) scrapeHint.textContent = 'Test mode — only the first result will be scraped.';
  } else {
    elements.btnScrape.textContent = 'Scrape All Leads';
    if (scrapeHint) scrapeHint.textContent = 'Opens each result to capture full details';
  }
}

if (modeFull && modeTest) {
  chrome.storage.local.get(['scrapeMode'], (data) => {
    if (data.scrapeMode === 'test') modeTest.checked = true;
    else modeFull.checked = true;
    applyModeUI();
  });
  const save = (v) => chrome.storage.local.set({ scrapeMode: v });
  modeFull.addEventListener('change', () => { if (modeFull.checked) { save('full'); applyModeUI(); } });
  modeTest.addEventListener('change', () => { if (modeTest.checked) { save('test'); applyModeUI(); } });
}

// ── Settings (AI provider: OpenAI or local Qwen) ────────────────────
// `local` needs no credentials — the base URL and model both have
// sensible defaults — so the config is "ready" the moment local is
// selected. OpenAI still requires an API key.
function isConfigReady() {
  if (aiConfig.provider === 'local') return true;
  return !!aiConfig.apiKey.trim();
}

// The trimmed, default-filled config we actually hand to the content
// script for a run.
function runtimeAIConfig() {
  return {
    provider: aiConfig.provider,
    apiKey: aiConfig.apiKey.trim(),
    baseUrl: (aiConfig.baseUrl || 'http://localhost:11434/v1').trim(),
    model: aiConfig.provider === 'local'
      ? (aiConfig.localModel || 'qwen2.5').trim()
      : (aiConfig.openaiModel || 'gpt-4o-mini').trim(),
  };
}

// Show only the fields for the selected provider.
function applyProviderUI() {
  const isLocal = aiConfig.provider === 'local';
  elements.aiProvider.value = aiConfig.provider;
  elements.openaiSettings.classList.toggle('hidden', isLocal);
  elements.localSettings.classList.toggle('hidden', !isLocal);
}

// Fill the model <select> with the given options, selecting `chosen`.
// The saved model is always kept selectable even if detection didn't
// return it, so Save never loses the user's value.
function populateModelOptions(models, chosen) {
  const sel = elements.localModelInput;
  sel.innerHTML = '';
  const list = models.slice();
  if (chosen && !list.includes(chosen)) list.unshift(chosen);
  if (list.length === 0) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '(no models detected)';
    sel.appendChild(o);
    return;
  }
  for (const m of list) {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = m;
    if (m === chosen) o.selected = true;
    sel.appendChild(o);
  }
}

// Ask Ollama (via the background worker) which models are installed and
// populate the dropdown automatically. Picks the previously-saved model
// if it's still available, otherwise the first one — so the user never
// has to type an exact tag.
let detecting = false;
async function detectLocalModels() {
  if (detecting) return;
  detecting = true;
  const baseUrl = elements.localBaseUrlInput.value.trim() || 'http://localhost:11434/v1';
  elements.localModelStatus.textContent = 'Detecting installed models…';
  let resp;
  try {
    resp = await chrome.runtime.sendMessage({ action: 'aiModels', baseUrl });
  } catch (e) {
    resp = { error: (e && e.message) || 'messaging error' };
  }
  detecting = false;

  if (!resp || resp.error || !Array.isArray(resp.models) || resp.models.length === 0) {
    const reason = resp && resp.error ? resp.error : 'no models found';
    elements.localModelStatus.textContent =
      `⚠ Couldn't detect models (${reason}). Make sure Ollama is running with OLLAMA_ORIGINS=* and a model is pulled.`;
    // Keep the saved value selectable so Save still works.
    populateModelOptions([], aiConfig.localModel);
    updateNoKeyNotice();
    return;
  }

  const models = resp.models;
  const chosen = models.includes(aiConfig.localModel) ? aiConfig.localModel : models[0];
  populateModelOptions(models, chosen);
  if (aiConfig.localModel !== chosen) {
    aiConfig.localModel = chosen;
    // Persist quietly so the auto-picked model sticks across reopens/runs.
    chrome.storage.local.set({ aiConfig });
  }
  elements.localModelStatus.textContent = `✓ Found ${models.length} model(s). Using "${chosen}".`;
  updateNoKeyNotice();
}

chrome.storage.local.get(['aiConfig', 'openaiApiKey'], (data) => {
  const saved = data.aiConfig || {};
  aiConfig = {
    provider: saved.provider || 'openai',
    // Migrate the pre-1.12 standalone key into the unified config.
    apiKey: saved.apiKey != null ? saved.apiKey : (data.openaiApiKey || ''),
    openaiModel: saved.openaiModel || '',
    baseUrl: saved.baseUrl || '',
    localModel: saved.localModel || '',
  };
  apiKey = aiConfig.apiKey;

  elements.apiKeyInput.value = aiConfig.apiKey;
  elements.openaiModelInput.value = aiConfig.openaiModel;
  elements.localBaseUrlInput.value = aiConfig.baseUrl;
  // Seed the dropdown with the saved model so it's valid before
  // detection returns, then auto-detect the real installed list.
  populateModelOptions([], aiConfig.localModel);
  applyProviderUI();
  updateNoKeyNotice();
  if (aiConfig.provider === 'local') detectLocalModels();

  // First-run UX: if nothing is configured yet, pop the settings panel
  // open so the user can set up a provider and go.
  if (!isConfigReady()) {
    elements.settingsPanel.classList.remove('hidden');
    elements.apiKeyInput.focus();
  }
});

function updateNoKeyNotice() {
  const ready = isConfigReady();
  elements.noKey.classList.toggle('hidden', ready);
  elements.btnScrape.disabled = !ready;
}

// Switching provider updates the UI immediately; it's persisted on Save.
elements.aiProvider.addEventListener('change', () => {
  aiConfig.provider = elements.aiProvider.value === 'local' ? 'local' : 'openai';
  applyProviderUI();
  updateNoKeyNotice();
  if (aiConfig.provider === 'local') detectLocalModels();
});

// Re-detect when the base URL changes (e.g. a non-default port).
elements.localBaseUrlInput.addEventListener('change', () => {
  if (aiConfig.provider === 'local') detectLocalModels();
});

// Manual re-detect button.
elements.btnDetectModels.addEventListener('click', detectLocalModels);

elements.btnSettings.addEventListener('click', () => {
  elements.settingsPanel.classList.toggle('hidden');
  // Refresh the model list whenever the panel is opened on local.
  const nowOpen = !elements.settingsPanel.classList.contains('hidden');
  if (nowOpen && aiConfig.provider === 'local') detectLocalModels();
});

elements.btnCloseSettings.addEventListener('click', () => {
  elements.settingsPanel.classList.add('hidden');
  elements.settingsStatus.textContent = '';
});

function saveConfig() {
  aiConfig.provider = elements.aiProvider.value === 'local' ? 'local' : 'openai';
  aiConfig.apiKey = elements.apiKeyInput.value.trim();
  aiConfig.openaiModel = elements.openaiModelInput.value.trim();
  aiConfig.baseUrl = elements.localBaseUrlInput.value.trim();
  aiConfig.localModel = elements.localModelInput.value.trim();

  if (aiConfig.provider === 'openai' && !aiConfig.apiKey) {
    elements.settingsStatus.textContent = 'Enter an API key first.';
    return;
  }

  apiKey = aiConfig.apiKey;
  // Persist the unified config; keep `openaiApiKey` in sync for any
  // older code path that still reads it.
  chrome.storage.local.set({ aiConfig, openaiApiKey: aiConfig.apiKey }, () => {
    elements.settingsStatus.textContent = 'Saved.';
    updateNoKeyNotice();
    // Auto-close the panel a moment after saving so the user can scrape.
    setTimeout(() => {
      elements.settingsStatus.textContent = '';
      elements.settingsPanel.classList.add('hidden');
    }, 800);
  });
}

elements.btnSaveKey.addEventListener('click', saveConfig);
elements.apiKeyInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); saveConfig(); }
});
// The model dropdown auto-saves the detected pick; changing it manually
// just updates the in-memory config so the next run uses it.
elements.localModelInput.addEventListener('change', () => {
  aiConfig.localModel = elements.localModelInput.value.trim();
});

// ── Reset all data ──────────────────────────────────────────────────
const btnResetAll = document.getElementById('btn-reset-all');
if (btnResetAll) {
  btnResetAll.addEventListener('click', () => {
    if (!confirm(
      'Reset ALL extension data?\n\n' +
      'This will clear:\n' +
      '  • AI provider settings (key / model / URL)\n' +
      '  • Current/last scrape state and captured leads\n' +
      '  • Diagnostic logs\n' +
      '  • Last auto-saved CSV record\n' +
      '  • Scrape mode preference (full/test)\n\n' +
      'CSV files already saved to your Downloads folder are NOT touched.'
    )) return;

    chrome.storage.local.clear(() => {
      // If a scrape was somehow still active in the content script,
      // try to stop it too — best-effort, ignore errors.
      chrome.tabs.query({ url: 'https://www.google.com/maps/*' }).then((tabs) => {
        for (const t of tabs) {
          try { chrome.tabs.sendMessage(t.id, { action: 'stopScraping' }, () => void chrome.runtime.lastError); } catch {}
        }
      });
      // Reset in-memory state.
      allLeads = [];
      aiConfig = { provider: 'openai', apiKey: '', openaiModel: '', baseUrl: '', localModel: '' };
      apiKey = '';
      scrapeTabId = null;
      scrapeWindowId = null;
      stopHiddenTabWatcher();
      // Rebuild the UI in its initial state.
      elements.stats.classList.add('hidden');
      elements.actions.classList.add('hidden');
      elements.preview.classList.add('hidden');
      elements.progress.classList.add('hidden');
      elements.leadsBody.innerHTML = '';
      elements.apiKeyInput.value = '';
      elements.openaiModelInput.value = '';
      elements.localBaseUrlInput.value = '';
      populateModelOptions([], '');
      elements.localModelStatus.textContent = '';
      applyProviderUI();
      updateNoKeyNotice();
      updateLogCount(0);
      // Banners that may be lingering.
      hideError();
      hideHiddenTabBanner();
      const autosave = document.getElementById('autosave-banner');
      if (autosave) autosave.remove();
      // Default mode back to full.
      if (modeFull) modeFull.checked = true;
      if (modeTest) modeTest.checked = false;
      applyModeUI();
      elements.settingsStatus.textContent = 'Cleared. Configure a provider to begin.';
      elements.apiKeyInput.focus();
      setTimeout(() => { elements.settingsStatus.textContent = ''; }, 3000);
    });
  });
}

// Find a Google Maps tab. In normal popup mode we'd just use
// `currentWindow: true`, but when the popup is detached into its own
// window, "currentWindow" is the popup window — so we explicitly query
// for the Maps URL and pick the most recently active one.
async function getActiveTab() {
  const isDetached = new URLSearchParams(location.search).get('win') === '1';

  let tab = null;
  if (!isDetached) {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  }
  if (!tab || !tab.url || !tab.url.includes('google.com/maps')) {
    // Fall back to any Maps tab (preferring the most recently active).
    const mapsTabs = await chrome.tabs.query({ url: 'https://www.google.com/maps/*' });
    if (mapsTabs.length) {
      mapsTabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
      tab = mapsTabs[0];
    } else {
      tab = null;
    }
  }

  if (!tab) {
    elements.notMaps.classList.remove('hidden');
    elements.controls.classList.add('hidden');
    return null;
  }
  elements.notMaps.classList.add('hidden');
  elements.controls.classList.remove('hidden');
  return tab;
}

function updateUI(leads) {
  allLeads = leads;
  elements.stats.classList.remove('hidden');
  elements.leadCount.textContent = leads.length;

  if (leads.length > 0) {
    elements.actions.classList.remove('hidden');
    elements.preview.classList.remove('hidden');
    elements.previewCount.textContent = `(${leads.length})`;
    renderTable(leads);
  }
}

function renderTable(leads) {
  elements.leadsBody.innerHTML = '';
  const displayLeads = leads.slice(0, 50);

  displayLeads.forEach((lead) => {
    const socials = [];
    if (lead.facebook) socials.push('FB');
    if (lead.instagram) socials.push('IG');
    if (lead.twitter) socials.push('X');
    if (lead.linkedin) socials.push('LI');
    if (lead.youtube) socials.push('YT');
    if (lead.tiktok) socials.push('TT');
    if (lead.whatsapp) socials.push('WA');

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td title="${esc(lead.name)}">${esc(trunc(lead.name, 22))}</td>
      <td>${esc(lead.primaryPhone || '-')}</td>
      <td>${lead.website ? 'Yes' : '-'}</td>
      <td>${socials.length ? socials.join(', ') : '-'}</td>
    `;
    elements.leadsBody.appendChild(tr);
  });

  if (leads.length > 50) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td colspan="4" class="more-text">...and ${leads.length - 50} more in CSV</td>`;
    elements.leadsBody.appendChild(tr);
  }
}

function esc(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function trunc(str, max) {
  return str.length > max ? str.substring(0, max) + '...' : str;
}

function leadsToCSV(leads) {
  const headers = [
    'Name', 'Rating', 'Reviews', 'Category', 'Status', 'Description',
    'Address',
    'Primary Phone', 'Landline Phone', 'WhatsApp Phone', 'Phone Numbers', 'Email', 'Website',
    'Booking Link', 'Menu Link', 'Order Link',
    'Hours', 'Services', 'Price Level',
    'Facebook', 'Instagram', 'Twitter', 'LinkedIn',
    'YouTube', 'TikTok', 'Pinterest', 'WhatsApp',
    'Google CID', 'Google Maps URL',
  ];

  const rows = leads.map((lead) =>
    [
      lead.name, lead.rating, lead.reviews, lead.category, lead.status, lead.description,
      lead.address,
      lead.primaryPhone, lead.landlinePhone, lead.whatsappPhone, lead.phoneNumbers, lead.email, lead.website,
      lead.bookingLink, lead.menuLink, lead.orderLink,
      lead.hours, lead.services, lead.priceLevel,
      lead.facebook, lead.instagram, lead.twitter, lead.linkedin,
      lead.youtube, lead.tiktok, lead.pinterest, lead.whatsapp,
      lead.cid, lead.mapsUrl,
    ].map((field) => `"${String(field || '').replace(/"/g, '""')}"`)
  );

  return '\uFEFF' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\r\n');
}

function downloadCSV(csv) {
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
  const filename = `google-maps-leads-${timestamp}.csv`;

  const dataUrl = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);

  chrome.downloads.download({
    url: dataUrl,
    filename: filename,
    saveAs: true,
  }, (downloadId) => {
    if (chrome.runtime.lastError) {
      console.error('Download failed:', chrome.runtime.lastError.message);
    }
  });
}

// ── Rehydrate from persisted scrape state ──────────────────────────
// The content script writes scrape state to chrome.storage as it goes,
// so the popup can show progress / leads even if it was closed during
// the run. This makes "switch tab → popup closes" non-destructive.
const STATE_KEY = 'scrapeState';

function applyState(s) {
  if (!s) return;

  const skippedNote = s.skipped ? `, ${s.skipped} skipped` : '';

  // Leads list (preview + count + actions).
  if (Array.isArray(s.leads)) {
    allLeads = s.leads;
    if (s.leads.length > 0) {
      elements.stats.classList.remove('hidden');
      elements.leadCount.textContent = `${s.leads.length}${skippedNote}`;
      elements.preview.classList.remove('hidden');
      elements.previewCount.textContent = `(${s.leads.length})`;
      renderTable(s.leads);
    }
  }

  // Error banner (sticky — visible whether the run is active or done).
  if (s.error) {
    showError(s.error);
  } else {
    hideError();
  }

  // Progress UI based on phase.
  if (s.active) {
    elements.progress.classList.remove('hidden');
    elements.btnScrape.disabled = true;
    elements.btnScrape.textContent = 'Scraping...';
    if (s.stopping) {
      elements.btnStop.disabled = true;
      elements.btnStop.textContent = 'Stopping...';
    } else {
      elements.btnStop.disabled = false;
      elements.btnStop.textContent = 'Stop';
    }
    // If the popup was reopened during an active run, hook up the
    // visibility watcher on the current Maps tab.
    if (!hiddenTabPoll && scrapeTabId == null) {
      chrome.tabs.query({ url: 'https://www.google.com/maps/*' }).then((tabs) => {
        if (tabs.length) {
          scrapeTabId = tabs[0].id;
          scrapeWindowId = tabs[0].windowId;
          startHiddenTabWatcher();
        }
      });
    }

    if (s.phase === 'scrolling') {
      elements.progressText.textContent = `Loading results... ${s.current || 0} found`;
      elements.progressFill.style.width = '10%';
    } else if (s.phase === 'scraping' && s.total) {
      const pct = Math.round((s.current / s.total) * 100);
      elements.progressFill.style.width = `${pct}%`;
      const nm = s.currentName ? ` — ${s.currentName}` : '';
      elements.progressText.textContent = `Opening ${s.current} of ${s.total}${nm}${skippedNote}`;
    } else if (s.phase === 'extracting' && s.total) {
      const pct = Math.round((s.current / s.total) * 100);
      elements.progressFill.style.width = `${pct}%`;
      const nm = s.currentName ? ` — ${s.currentName}` : '';
      elements.progressText.textContent = `🤖 Extracting ${s.current} of ${s.total}${nm}${skippedNote}`;
    }
  } else {
    // Run is done / stopped / errored.
    elements.progress.classList.add('hidden');
    elements.btnScrape.disabled = !isConfigReady();
    elements.btnScrape.textContent = 'Scrape All Leads';
    if (allLeads.length > 0) {
      elements.actions.classList.remove('hidden');
    }
    // Run ended → stop polling the Maps tab visibility.
    stopHiddenTabWatcher();
  }
}

function showError(msg) {
  let el = document.getElementById('error-banner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'error-banner';
    el.style.cssText = 'background:#fee;border:1px solid #fbb;color:#900;padding:8px 10px;border-radius:6px;margin:8px 0;font-size:12px;line-height:1.4';
    elements.controls.parentNode.insertBefore(el, elements.controls);
  }
  el.textContent = `⚠ ${msg}`;
}
function hideError() {
  const el = document.getElementById('error-banner');
  if (el) el.remove();
}

// Initial hydrate on popup open.
chrome.storage.local.get([STATE_KEY, 'lastAutoSave'], (data) => {
  applyState(data[STATE_KEY]);
  applyLastAutoSave(data.lastAutoSave);
});

// Live update while popup is open.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[STATE_KEY]) applyState(changes[STATE_KEY].newValue);
  if (changes.lastAutoSave) applyLastAutoSave(changes.lastAutoSave.newValue);
});

function applyLastAutoSave(info) {
  let el = document.getElementById('autosave-banner');
  if (!info) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'autosave-banner';
    el.style.cssText = 'background:#e8f5e9;border:1px solid #a5d6a7;color:#1b5e20;padding:8px 10px;border-radius:6px;margin:8px 0;font-size:11.5px;line-height:1.45';
    elements.controls.parentNode.insertBefore(el, elements.controls);
  }
  const ago = relativeTime(info.savedAt);
  const skipNote = info.skipped ? `, ${info.skipped} skipped` : '';
  el.innerHTML = `💾 Last run auto-saved ${ago} — <strong>${info.leadCount} leads${skipNote}</strong> → <code style="font-size:10.5px">Downloads/${escapeHtml(info.filename)}</code>`;
}

function relativeTime(ts) {
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'just now';
  if (diff < 3600_000) return `${Math.round(diff / 60_000)} min ago`;
  if (diff < 86400_000) return `${Math.round(diff / 3600_000)} h ago`;
  return new Date(ts).toLocaleString();
}

function escapeHtml(s) {
  const d = document.createElement('div');
  d.textContent = String(s);
  return d.innerHTML;
}

// Scrape button
elements.btnScrape.addEventListener('click', async () => {
  if (!isConfigReady()) {
    elements.noKey.classList.remove('hidden');
    return;
  }
  const tab = await getActiveTab();
  if (!tab) return;

  const inDetachedWindow = new URLSearchParams(location.search).get('win') === '1';

  elements.btnScrape.disabled = true;
  elements.btnScrape.textContent = 'Scraping...';
  elements.progress.classList.remove('hidden');
  elements.progressFill.style.width = '5%';
  elements.progressText.textContent = 'Scrolling to load all results...';
  elements.btnStop.textContent = 'Stop';
  elements.btnStop.disabled = false;

  // Remember the Maps tab so the "tab hidden" warning's "Bring to
  // front" button knows which tab to focus.
  scrapeTabId = tab.id;
  scrapeWindowId = tab.windowId;
  startHiddenTabWatcher();

  // CRITICAL: send the message FIRST. Any later chrome.tabs.update
  // call (focus change) would close a regular popup before the message
  // ever gets sent. The deepScrape message kicks off the content
  // script — once it's delivered, the scrape proceeds regardless of
  // whether this popup closes a moment later.
  const testMode = !!(modeTest && modeTest.checked);
  chrome.tabs.sendMessage(tab.id, { action: 'deepScrape', aiConfig: runtimeAIConfig(), testMode }, (response) => {
    elements.btnScrape.disabled = false;
    elements.btnScrape.textContent = 'Scrape All Leads';
    elements.progress.classList.add('hidden');

    if (chrome.runtime.lastError) {
      elements.notMaps.classList.remove('hidden');
      elements.notMaps.querySelector('p').textContent =
        'Could not connect. Please refresh the Google Maps page and try again.';
      return;
    }
    if (response && response.leads) {
      updateUI(response.leads);
    }
  });

  // Auto-focus the Maps tab ONLY when running in a detached window —
  // the detached window survives focus loss, but a regular popup would
  // close the moment we focus another tab. (For the regular popup,
  // the user's "Tab hidden" banner + Bring-to-front button handle this
  // after they next reopen the popup.)
  if (inDetachedWindow) {
    try {
      await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId != null) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
    } catch (e) {
      console.warn('Could not focus Maps tab:', e);
    }
  }
});

// Force-clear scrape state — used when the content script can't or
// won't shut down (tab fully throttled, navigated away, etc.).
function forceStopState() {
  chrome.storage.local.get(STATE_KEY, (data) => {
    const prev = data[STATE_KEY] || {};
    chrome.storage.local.set({
      [STATE_KEY]: {
        ...prev,
        active: false,
        phase: 'stopped',
        stopping: false,
        finishedAt: Date.now(),
      },
    });
  });
}

// Stop button
elements.btnStop.addEventListener('click', async () => {
  // Instant UI feedback — flip to "Stopping..." in the popup AND
  // write the stopping flag to storage so applyState keeps it that way
  // through subsequent storage updates from the loop.
  elements.btnStop.textContent = 'Stopping...';
  elements.btnStop.disabled = true;
  chrome.storage.local.get(STATE_KEY, (data) => {
    const prev = data[STATE_KEY] || {};
    chrome.storage.local.set({ [STATE_KEY]: { ...prev, stopping: true } });
  });

  const tab = await getActiveTab();
  if (!tab) {
    // No Maps tab — can't deliver the message.
    forceStopState();
    return;
  }

  const inDetachedWindow = new URLSearchParams(location.search).get('win') === '1';

  // Send stop FIRST so the message is delivered even if focusing the
  // Maps tab closes the popup.
  chrome.tabs.sendMessage(tab.id, { action: 'stopScraping' }, () => {
    if (chrome.runtime.lastError) {
      // Content script gone (tab navigated away).
      forceStopState();
    }
  });

  // Only auto-focus the Maps tab in detached mode (regular popup would
  // close itself if we do this).
  if (inDetachedWindow) {
    try {
      await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
    } catch {}
  }

  // Safety net: if the loop hasn't actually ended after 6 seconds,
  // force-clear the state so the UI isn't stuck on "Stopping…". The
  // content script may still be processing leftover work in the
  // background, but the user gets their UI back.
  setTimeout(() => {
    chrome.storage.local.get(STATE_KEY, (data) => {
      const s = data[STATE_KEY];
      if (s && s.active) {
        console.warn('[Maps Scraper] Stop timeout — force-clearing state.');
        forceStopState();
      }
    });
  }, 6000);
});

// Progress updates from content script
chrome.runtime.onMessage.addListener((message) => {
  if (message.action === 'scrapeProgress') {
    if (message.phase === 'scrolling') {
      elements.progressText.textContent = `Loading results... ${message.loaded} found`;
      elements.progressFill.style.width = '10%';
    } else if (message.phase === 'scraping') {
      const pct = message.total > 0 ? Math.round((message.current / message.total) * 100) : 0;
      elements.progressFill.style.width = `${pct}%`;
      const nameInfo = message.currentName ? ` — ${message.currentName}` : '';
      elements.progressText.textContent =
        `Opening ${message.current} of ${message.total}${nameInfo}`;
    } else if (message.phase === 'extracting') {
      const pct = message.total > 0 ? Math.round((message.current / message.total) * 100) : 0;
      elements.progressFill.style.width = `${pct}%`;
      const nameInfo = message.currentName ? ` — ${message.currentName}` : '';
      elements.progressText.textContent =
        `🤖 Extracting ${message.current} of ${message.total}${nameInfo}`;
    }
  }
});

// Export
elements.btnExport.addEventListener('click', () => {
  if (allLeads.length === 0) return;
  const csv = leadsToCSV(allLeads);
  downloadCSV(csv);
});

// Clear
elements.btnClear.addEventListener('click', () => {
  allLeads = [];
  elements.stats.classList.add('hidden');
  elements.actions.classList.add('hidden');
  elements.preview.classList.add('hidden');
  elements.leadsBody.innerHTML = '';
  // Wipe persisted state + last-saved banner + logs so a cleared
  // session doesn't reappear next time the popup opens.
  chrome.storage.local.remove([STATE_KEY, 'lastAutoSave', 'scrapeLogs']);
  updateLogCount(0);
});

// ── Hidden Maps tab watcher ─────────────────────────────────────────
// Chrome heavily throttles setTimeout/fetch in hidden tabs, which
// freezes the scrape. Poll once a second; if the Maps tab is not the
// active tab in its window, show a banner with a Bring-to-front button.
function startHiddenTabWatcher() {
  if (hiddenTabPoll) clearInterval(hiddenTabPoll);
  hiddenTabPoll = setInterval(checkHiddenTab, 1000);
  checkHiddenTab();
}
function stopHiddenTabWatcher() {
  if (hiddenTabPoll) { clearInterval(hiddenTabPoll); hiddenTabPoll = null; }
  hideHiddenTabBanner();
}
async function checkHiddenTab() {
  if (!scrapeTabId) return;
  try {
    const tab = await chrome.tabs.get(scrapeTabId);
    if (!tab) return;
    // A tab is "hidden" (from the engine's point of view) when it's not
    // the active tab in its window, OR its window is minimized.
    const win = await chrome.windows.get(tab.windowId);
    const isHidden = !tab.active || win.state === 'minimized';
    if (isHidden) showHiddenTabBanner();
    else hideHiddenTabBanner();
  } catch {
    // Tab may have been closed — silently stop watching.
    stopHiddenTabWatcher();
  }
}
function showHiddenTabBanner() {
  let el = document.getElementById('hidden-tab-banner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'hidden-tab-banner';
    el.style.cssText = 'background:#fff3cd;border:1px solid #ffc107;color:#856404;padding:9px 10px;border-radius:6px;margin:8px 0;font-size:12px;line-height:1.4;display:flex;gap:8px;align-items:center;justify-content:space-between';
    el.innerHTML = `
      <div>⚠ <strong>Maps tab is hidden</strong> — Chrome throttles hidden tabs and the scrape may freeze.</div>
      <button id="btn-refocus-tab" class="btn btn-small" style="font-size:11px;padding:4px 10px;background:#856404;color:#fff;border:none;border-radius:4px;cursor:pointer;flex-shrink:0">Bring to front</button>
    `;
    elements.controls.parentNode.insertBefore(el, elements.controls);
    document.getElementById('btn-refocus-tab').addEventListener('click', async () => {
      if (scrapeTabId == null) return;
      try {
        await chrome.tabs.update(scrapeTabId, { active: true });
        if (scrapeWindowId != null) await chrome.windows.update(scrapeWindowId, { focused: true });
      } catch {}
    });
  }
}
function hideHiddenTabBanner() {
  const el = document.getElementById('hidden-tab-banner');
  if (el) el.remove();
}

// ── Diagnostic logs ─────────────────────────────────────────────────
function updateLogCount(n) {
  const el = document.getElementById('log-count');
  if (el) el.textContent = n ? `${n} log entr${n === 1 ? 'y' : 'ies'}` : 'No logs yet';
}

function formatLogs(logs) {
  if (!logs || !logs.length) return '(no log entries)';
  return logs.map((e) => {
    // `msg` is a human-readable, step-by-step description of what the
    // scraper was doing; surface it prominently and keep the remaining
    // structured fields as trailing JSON for deep debugging.
    const { ts, level, event, msg, ...meta } = e;
    const msgStr = msg ? `  — ${msg}` : '';
    const metaStr = Object.keys(meta).length ? '  ' + JSON.stringify(meta) : '';
    return `[${ts}] ${String(level).padEnd(5)} ${String(event).padEnd(22)}${msgStr}${metaStr}`;
  }).join('\n');
}

const btnSaveLogs = document.getElementById('btn-save-logs');
if (btnSaveLogs) {
  btnSaveLogs.addEventListener('click', () => {
    chrome.storage.local.get('scrapeLogs', (data) => {
      const logs = data.scrapeLogs || [];
      const text = formatLogs(logs);
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const ts = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
      chrome.downloads.download({
        url,
        filename: `maps-scraper-logs-${ts}.txt`,
        saveAs: true,
      }, () => {
        // Revoke after download dialog opens
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      });
    });
  });
}

// Live log count.
chrome.storage.local.get('scrapeLogs', (data) => updateLogCount((data.scrapeLogs || []).length));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.scrapeLogs) {
    updateLogCount((changes.scrapeLogs.newValue || []).length);
  }
});

// Init
getActiveTab();
