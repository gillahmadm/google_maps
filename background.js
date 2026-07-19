// Background service worker.
//
// Responsibilities:
//   1. Keep the laptop awake while a scrape is running (chrome.power).
//   2. Auto-save the CSV the moment a run ends — done, stopped, or
//      errored — so partial results land on disk even if the user
//      never reopens the popup.

// ─── Keep-awake (idle-sleep prevention) ─────────────────────────────
let keepAwakeOn = false;

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'keepAwake.request' && !keepAwakeOn) {
    try {
      chrome.power.requestKeepAwake('system');
      keepAwakeOn = true;
      console.log('[Maps Scraper] keep-awake ON');
    } catch (e) {
      console.warn('[Maps Scraper] keep-awake request failed:', e);
    }
  }
  if (msg.action === 'keepAwake.release' && keepAwakeOn) {
    try {
      chrome.power.releaseKeepAwake();
      keepAwakeOn = false;
      console.log('[Maps Scraper] keep-awake OFF');
    } catch (e) {
      console.warn('[Maps Scraper] keep-awake release failed:', e);
    }
  }
});

chrome.runtime.onSuspend.addListener(() => {
  if (keepAwakeOn) {
    try { chrome.power.releaseKeepAwake(); } catch {}
    keepAwakeOn = false;
  }
});

// ─── AI proxy fetch ─────────────────────────────────────────────────
// The content script can't call the AI endpoint directly: it runs on
// https://www.google.com, and a page in a public address space cannot
// reach http://localhost (Ollama) — Chrome blocks it via Private
// Network Access, and CORS blocks cross-origin API calls too. The
// background worker has no such restriction: with host_permissions it
// can fetch OpenAI *and* localhost freely. So the content script hands
// us the request and we perform it here.
//
// Only one AI request is ever in flight at a time (the scrape loop is
// sequential), so a single AbortController suffices for Stop/timeout.
let aiController = null;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'aiFetch') {
    const controller = new AbortController();
    aiController = controller;
    const timer = setTimeout(() => {
      try { controller.abort('timeout'); } catch {}
    }, msg.timeoutMs || 30000);

    fetch(msg.endpoint, {
      method: 'POST',
      headers: msg.headers,
      body: msg.body, // already a JSON string
      signal: controller.signal,
    })
      .then(async (res) => {
        const text = await res.text();
        sendResponse({ ok: res.ok, status: res.status, text });
      })
      .catch((err) => {
        if (err && err.name === 'AbortError') {
          const timedOut = controller.signal.reason === 'timeout';
          sendResponse({ error: timedOut ? 'timeout' : 'aborted', aborted: true, timeout: timedOut });
        } else {
          sendResponse({ error: (err && err.message) || 'network error', aborted: false, timeout: false });
        }
      })
      .finally(() => {
        clearTimeout(timer);
        if (aiController === controller) aiController = null;
      });

    return true; // keep the message channel open for the async response
  }

  if (msg.action === 'aiAbort') {
    if (aiController) {
      try { aiController.abort('stopped'); } catch {}
      aiController = null;
    }
    sendResponse({ ok: true });
    return true;
  }

  // List the models installed on a local OpenAI-compatible server
  // (Ollama's /v1/models). Runs in the worker for the same reason as
  // aiFetch: the content script / popup can't reach localhost directly.
  if (msg.action === 'aiModels') {
    const base = String(msg.baseUrl || 'http://localhost:11434/v1').replace(/\/+$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort('timeout'); } catch {} }, msg.timeoutMs || 8000);
    fetch(`${base}/models`, { headers: msg.headers || {}, signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) { sendResponse({ error: `HTTP ${res.status}` }); return; }
        const data = await res.json().catch(() => null);
        const models = Array.isArray(data && data.data)
          ? data.data.map((m) => m && m.id).filter(Boolean)
          : [];
        sendResponse({ ok: true, models });
      })
      .catch((err) => {
        const aborted = err && err.name === 'AbortError';
        sendResponse({ error: aborted ? 'timeout' : ((err && err.message) || 'network error') });
      })
      .finally(() => clearTimeout(timer));
    return true;
  }
});

// ─── Auto-save CSV on run end ───────────────────────────────────────
// The content script writes a `scrapeState` object to chrome.storage
// throughout the scrape and flips `active: false` when the run ends
// (success, stop, or error). We watch for that transition and dump
// whatever leads were captured to a CSV file in the Downloads folder.

const STATE_KEY = 'scrapeState';

// Track the last finishedAt we saved so we don't redownload the same
// run if storage fires multiple change events for it.
let lastSavedFinishedAt = 0;

const CSV_HEADERS = [
  'Name', 'Rating', 'Reviews', 'Category', 'Status', 'Description',
  'Address',
  'Primary Phone', 'Landline Phone', 'WhatsApp Phone', 'Phone Numbers', 'Email', 'Website',
  'Booking Link', 'Menu Link', 'Order Link',
  'Hours', 'Services', 'Price Level',
  'Facebook', 'Instagram', 'Twitter', 'LinkedIn',
  'YouTube', 'TikTok', 'Pinterest', 'WhatsApp',
  'Google CID', 'Google Maps URL',
];

function csvEscape(v) {
  return `"${String(v || '').replace(/"/g, '""')}"`;
}

function leadsToCSV(leads) {
  const rows = leads.map((l) => [
    l.name, l.rating, l.reviews, l.category, l.status, l.description,
    l.address,
    l.primaryPhone, l.landlinePhone, l.whatsappPhone, l.phoneNumbers, l.email, l.website,
    l.bookingLink, l.menuLink, l.orderLink,
    l.hours, l.services, l.priceLevel,
    l.facebook, l.instagram, l.twitter, l.linkedin,
    l.youtube, l.tiktok, l.pinterest, l.whatsapp,
    l.cid, l.mapsUrl,
  ].map(csvEscape));
  return '﻿' + [CSV_HEADERS.join(','), ...rows.map((r) => r.join(','))].join('\r\n');
}

function timestamp() {
  return new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
}

async function autoSaveCSV(state, reason) {
  if (!state || !Array.isArray(state.leads) || state.leads.length === 0) return;

  const csv = leadsToCSV(state.leads);
  const dataUrl = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
  const filename = `google-maps-leads-${timestamp()}-${reason}.csv`;

  try {
    await chrome.downloads.download({
      url: dataUrl,
      filename,
      saveAs: false,    // silent — goes to default Downloads folder
      conflictAction: 'uniquify',
    });
    console.log(`[Maps Scraper] Auto-saved CSV: ${filename} (${state.leads.length} leads)`);

    // Remember where we saved it so the popup can show "Last saved: ..."
    await chrome.storage.local.set({
      lastAutoSave: {
        filename,
        leadCount: state.leads.length,
        skipped: state.skipped || 0,
        savedAt: Date.now(),
        reason,
      },
    });
  } catch (err) {
    console.warn('[Maps Scraper] Auto-save failed:', err);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[STATE_KEY]) return;

  const oldState = changes[STATE_KEY].oldValue;
  const newState = changes[STATE_KEY].newValue;
  if (!newState) return;

  // Trigger only on the active: true → false transition (a run ending),
  // and only once per finishedAt to avoid duplicate saves.
  const justEnded = oldState && oldState.active && !newState.active;
  if (!justEnded) return;
  if (!newState.finishedAt || newState.finishedAt === lastSavedFinishedAt) return;
  lastSavedFinishedAt = newState.finishedAt;

  const reason = newState.phase || 'done';
  autoSaveCSV(newState, reason);
});
