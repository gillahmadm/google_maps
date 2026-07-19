(() => {
  // ─── TEST MODE ───────────────────────────────────────────────────
  // Caps the scrape at N leads. Set > 0 for limited testing runs.
  // 0 = full scrape (scroll to end, capture every result).
  const TEST_LIMIT_LEADS = 0;
  // ─────────────────────────────────────────────────────────────────

  // Storage key for the persistent scrape state. The popup observes
  // this so it can show progress / leads even if it was closed
  // mid-scrape and reopened later.
  const STATE_KEY = 'scrapeState';
  const LOGS_KEY = 'scrapeLogs';
  const MAX_LOG_ENTRIES = 2000;

  // ─── Structured event log ──────────────────────────────────────────
  // Batched + persisted log used for diagnosing scraping failures.
  // log('INFO'|'WARN'|'ERROR'|'DEBUG', 'event.name', { ...meta })
  let logBuffer = [];
  let flushScheduled = false;

  function log(level, event, meta = {}) {
    const ts = new Date().toISOString();
    const entry = { ts, level, event, ...meta };
    logBuffer.push(entry);

    // Console mirror (helps when DevTools is open on the Maps tab).
    const line = `[${ts.slice(11, 23)}] ${level.padEnd(5)} ${event} ${Object.keys(meta).length ? JSON.stringify(meta) : ''}`;
    if (level === 'ERROR') console.error('[MapsScraper]', line);
    else if (level === 'WARN') console.warn('[MapsScraper]', line);
    else if (level !== 'DEBUG') console.log('[MapsScraper]', line);

    scheduleFlush();
  }

  function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    setTimeout(flushLogs, 250);
  }

  async function flushLogs() {
    flushScheduled = false;
    if (!logBuffer.length) return;
    const batch = logBuffer;
    logBuffer = [];
    try {
      const data = await chrome.storage.local.get(LOGS_KEY);
      const logs = Array.isArray(data[LOGS_KEY]) ? data[LOGS_KEY] : [];
      logs.push(...batch);
      // Rolling cap so storage doesn't bloat.
      if (logs.length > MAX_LOG_ENTRIES) logs.splice(0, logs.length - MAX_LOG_ENTRIES);
      await chrome.storage.local.set({ [LOGS_KEY]: logs });
    } catch (e) {
      // best-effort
    }
  }

  async function resetLogs() {
    logBuffer = [];
    try { await chrome.storage.local.set({ [LOGS_KEY]: [] }); } catch {}
  }

  let scraping = false;
  let shouldStop = false;
  // True while an AI request is in flight in the background worker.
  // The actual fetch runs in the background service worker (see
  // background.js) — content scripts can't reach localhost from an
  // https page (Private Network Access / CORS), but the background
  // worker can via host_permissions. The stopScraping handler messages
  // the worker to abort the in-flight request immediately.
  let aiRequestInflight = false;

  // Patch the persisted state. Read-modify-write so partial updates
  // don't clobber other fields (e.g. progress update shouldn't erase
  // the leads array).
  async function setState(patch) {
    try {
      const data = await chrome.storage.local.get(STATE_KEY);
      const prev = data[STATE_KEY] || {};
      await chrome.storage.local.set({ [STATE_KEY]: { ...prev, ...patch } });
    } catch (e) {
      // Storage is best-effort; do not break the scrape if it fails.
    }
  }

  async function appendLead(lead) {
    try {
      const data = await chrome.storage.local.get(STATE_KEY);
      const prev = data[STATE_KEY] || {};
      const leads = Array.isArray(prev.leads) ? [...prev.leads, lead] : [lead];
      await chrome.storage.local.set({ [STATE_KEY]: { ...prev, leads } });
    } catch (e) {
      // best-effort
    }
  }

  // Pending wait() handles, so Stop can resolve all of them at once
  // and the loop can exit promptly instead of sleeping through.
  const pendingWaits = new Set();

  function wait(ms) {
    return new Promise((resolve) => {
      const handle = {};
      handle.timer = setTimeout(() => {
        pendingWaits.delete(handle);
        resolve();
      }, ms);
      handle.resolve = resolve;
      pendingWaits.add(handle);
    });
  }

  function cancelAllWaits() {
    for (const h of pendingWaits) {
      try { clearTimeout(h.timer); } catch {}
      try { h.resolve(); } catch {}
    }
    pendingWaits.clear();
  }

  // waitForElement is cancelable via the same pendingWaits registry as
  // wait() — so a Stop click resolves any in-flight DOM wait
  // immediately (with null, meaning "not found"), and the loop's
  // shouldStop check fires right after instead of after a full timeout.
  function waitForElement(testFn, timeout = 8000) {
    return new Promise((resolve) => {
      const result = testFn();
      if (result) return resolve(result);

      const handle = { resolve };
      let observer = null;
      const done = (value) => {
        if (observer) { try { observer.disconnect(); } catch {} observer = null; }
        if (handle.timer) { clearTimeout(handle.timer); handle.timer = null; }
        pendingWaits.delete(handle);
        resolve(value);
      };
      // Override handle.resolve so cancelAllWaits() resolves with null
      // (matching the timeout case).
      handle.resolve = () => done(null);

      observer = new MutationObserver(() => {
        const r = testFn();
        if (r) done(r);
      });
      observer.observe(document.body, { childList: true, subtree: true });
      handle.timer = setTimeout(() => done(null), timeout);
      pendingWaits.add(handle);
    });
  }

  // Scroll the detail panel fully to force-load all lazy sections
  async function scrollDetailPanel() {
    const scrollable =
      document.querySelector('[role="main"]')?.parentElement ||
      document.querySelector('.m6QErb.DxyBCb.kA9KIf.dS8AEf');
    if (!scrollable) return;

    const step = 300;
    for (let pos = 0; pos <= scrollable.scrollHeight; pos += step) {
      scrollable.scrollTop = pos;
      await wait(150);
    }
    scrollable.scrollTop = scrollable.scrollHeight;
    await wait(500);
    scrollable.scrollTop = 0;
    await wait(200);
  }

  function getText(parent, selector) {
    const el = parent.querySelector(selector);
    return el ? el.textContent.trim() : '';
  }

  // Extract lat/lng from the current Maps URL
  function extractLatLng() {
    const url = window.location.href;
    // Pattern: @lat,lng,zoom
    const match = url.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
    if (match) return { lat: match[1], lng: match[2] };
    // Pattern: !3d...!4d...
    const match2 = url.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
    if (match2) return { lat: match2[1], lng: match2[2] };
    return { lat: '', lng: '' };
  }

  // Extract Place ID and CID from URL
  function extractIds() {
    const url = window.location.href;
    let placeId = '';
    let cid = '';
    // Place ID: after /place/ ... !1s<placeId>
    const pidMatch = url.match(/!1s(0x[a-f0-9]+:0x[a-f0-9]+)/);
    if (pidMatch) cid = pidMatch[1];
    // Also check for ftid
    const ftidMatch = url.match(/ftid=(0x[a-f0-9]+:0x[a-f0-9]+)/);
    if (ftidMatch) cid = ftidMatch[1];
    return { placeId, cid };
  }

  // ─── CSV schema — keep this in sync with leadsToCSV() in popup.js ──
  const LEAD_FIELDS = [
    'name', 'rating', 'reviews', 'category', 'status', 'description',
    'address',
    // Phone fields: primary = the WhatsApp number when one exists, else
    // whichever phone is shown. landline/whatsapp captured separately
    // when distinguishable. phoneNumbers = pipe-separated list of any
    // remaining numbers.
    'primaryPhone', 'landlinePhone', 'whatsappPhone', 'phoneNumbers',
    'email', 'website',
    'bookingLink', 'menuLink', 'orderLink',
    'hours', 'services', 'priceLevel',
    'facebook', 'instagram', 'twitter', 'linkedin',
    'youtube', 'tiktok', 'pinterest', 'whatsapp',
  ];

  function emptyLead() {
    const o = {};
    for (const f of LEAD_FIELDS) o[f] = '';
    return o;
  }

  // Grab the raw text + visible links from the open detail panel.
  // Replaces 30+ brittle CSS selectors with a single text dump that
  // OpenAI can parse reliably.
  //
  // expectedNotName / mustBePlaceUrl let the caller assert that the
  // panel actually transitioned to a NEW business — guards against
  // scraping stale content when the click didn't take.
  function grabRawDetailContent({ expectedNotName = '', mustBePlaceUrl = true } = {}) {
    const nameEl = document.querySelector('h1.DUwDvf');
    if (!nameEl) return null; // detail panel hasn't opened yet
    const name = nameEl.textContent.trim();
    if (!name) return null;

    // Refuse to scrape if the URL hasn't moved to a /place/ page —
    // means the click never opened the detail panel.
    if (mustBePlaceUrl && !window.location.href.includes('/place/')) {
      log('WARN', 'grab.rejectNoPlaceUrl', { name, url: window.location.href.slice(0, 120) });
      return null;
    }

    // Refuse to scrape if the panel still shows the previously captured
    // business — means the click failed and we're about to grab a dupe.
    if (expectedNotName && name === expectedNotName) {
      log('WARN', 'grab.rejectSameName', { name });
      return null;
    }

    const panel = nameEl.closest('[role="main"]') || document.querySelector('[role="main"]');
    if (!panel) return null;

    // Use innerText to drop most markup noise (innerText respects
    // visibility — hidden content is skipped).
    const text = (panel.innerText || '').replace(/\n{3,}/g, '\n\n').trim();

    // Collect every visible link with its label — OpenAI uses these to
    // pull out website / booking / menu / order / socials reliably.
    const seen = new Set();
    const links = [];
    panel.querySelectorAll('a[href]').forEach((a) => {
      const href = a.href;
      if (!href || href.startsWith('javascript:')) return;
      // Skip internal Google Maps navigation links.
      if (href.includes('/maps/') && !href.includes('url=')) return;
      const label = (a.getAttribute('aria-label') || a.textContent || '').trim().slice(0, 120);
      const key = label + '|' + href;
      if (seen.has(key)) return;
      seen.add(key);
      links.push({ label, href });
    });

    // URL-derived fields (not in the rendered text — keep these as-is).
    const { lat, lng } = extractLatLng();
    const { cid } = extractIds();

    return {
      name, // best-effort, OpenAI will confirm
      rawText: text.slice(0, 12000), // cap so we stay under token budgets
      links: links.slice(0, 60),
      latLng: { lat, lng },
      cid,
      mapsUrl: window.location.href,
    };
  }

  // ─── AI provider config helpers ─────────────────────────────────────
  // The extension can talk to either OpenAI (cloud) or a local
  // OpenAI-compatible server (Qwen via Ollama). Both speak the same
  // /chat/completions shape, so we just swap the endpoint, model, and
  // auth header based on the aiConfig the popup hands us.
  function aiEndpoint(cfg) {
    if (cfg && cfg.provider === 'local') {
      const base = (cfg.baseUrl || 'http://localhost:11434/v1').replace(/\/+$/, '');
      return `${base}/chat/completions`;
    }
    return 'https://api.openai.com/v1/chat/completions';
  }

  function aiModel(cfg) {
    if (cfg && cfg.model) return cfg.model;
    return cfg && cfg.provider === 'local' ? 'qwen2.5' : 'gpt-4o-mini';
  }

  function aiLabel(cfg) {
    return cfg && cfg.provider === 'local' ? 'Local model' : 'OpenAI';
  }

  // ─── Chat-completions helper with timeout + retry ───────────────────
  // The HTTP request itself is performed by the background service
  // worker (see background.js). A content script running on
  // https://www.google.com cannot reach http://localhost (blocked by
  // Private Network Access + mixed-content/CORS), but the background
  // worker can via the extension's host_permissions. We keep the retry,
  // timeout, and error-classification policy here and just delegate the
  // raw fetch across the message boundary.
  // - Hard per-attempt cap (30 s cloud / 60 s local, since local models
  //   on CPU are slower) so a hung request can't freeze the scrape.
  // - Up to 3 attempts with exponential backoff on transient errors.
  // - Hard-fail on permanent ones (401 bad key, 402/quota) so the loop
  //   can stop the whole run.
  async function callChatCompletion({ aiConfig, body, attempt = 1, maxAttempts = 3, timeoutMs = null }) {
    // Bail BEFORE issuing the request if the user has already clicked
    // Stop — saves a wasted roundtrip and makes Stop feel snappy.
    if (shouldStop) {
      const e = new Error('Stopped by user');
      e.kind = 'STOPPED';
      throw e;
    }

    const isLocal = aiConfig.provider === 'local';
    const label = aiLabel(aiConfig);
    const effectiveTimeout = timeoutMs != null ? timeoutMs : (isLocal ? 60000 : 30000);

    const headers = { 'Content-Type': 'application/json' };
    // Local servers ignore auth; only attach a bearer token when set.
    if (aiConfig.apiKey) headers.Authorization = `Bearer ${aiConfig.apiKey}`;

    // Ask the background worker to perform the fetch. It responds with
    // { ok, status, text } on completion, or { error, aborted, timeout }
    // on failure.
    let resp;
    aiRequestInflight = true;
    try {
      resp = await chrome.runtime.sendMessage({
        action: 'aiFetch',
        endpoint: aiEndpoint(aiConfig),
        headers,
        body: JSON.stringify(body),
        timeoutMs: effectiveTimeout,
      });
    } catch (err) {
      // The message channel itself failed (e.g. worker was torn down).
      resp = { error: err?.message || 'messaging error', aborted: false };
    } finally {
      aiRequestInflight = false;
    }
    if (!resp) resp = { error: 'no response from background worker', aborted: false };

    // Network-level failure (couldn't reach the server, timed out, or
    // was aborted by the Stop button).
    if (resp.error) {
      // A user-initiated abort (not a timeout) means Stop was pressed.
      if (shouldStop || (resp.aborted && !resp.timeout)) {
        const e = new Error('Stopped by user');
        e.kind = 'STOPPED';
        throw e;
      }
      const isTimeout = !!resp.timeout;
      if (attempt < maxAttempts && !shouldStop) {
        const delay = isTimeout ? 1000 * attempt : 2000 * attempt;
        log('WARN', 'ai.retry', {
          reason: isTimeout ? 'timeout' : 'network',
          attempt,
          delay,
          msg: `AI request ${isTimeout ? 'timed out' : `failed to connect (${resp.error})`} — retrying (attempt ${attempt + 1}/${maxAttempts}) in ${delay}ms`,
        });
        await wait(delay);
        return callChatCompletion({ aiConfig, body, attempt: attempt + 1, maxAttempts, timeoutMs });
      }
      let msg = isTimeout ? `${label} timeout after retries` : `${label} network error: ${resp.error}`;
      // A network error against a local server almost always means the
      // server isn't running or the base URL/port is wrong.
      if (!isTimeout && isLocal) {
        msg += `. Is Ollama running and reachable at ${aiConfig.baseUrl || 'http://localhost:11434/v1'}? Start it with: OLLAMA_ORIGINS=* ollama serve`;
      }
      const e = new Error(msg);
      e.kind = isTimeout ? 'TIMEOUT' : 'NETWORK';
      throw e;
    }

    const status = resp.status;
    const errText = resp.text || '';

    // Permanent / hard-fail conditions — stop the whole run.
    if (status === 401) {
      const e = new Error(`Invalid ${label} API key (401). Update it in Settings.`);
      e.kind = 'AUTH';
      throw e;
    }
    if (status === 402 || /insufficient_quota|exceeded_quota/i.test(errText)) {
      const e = new Error('OpenAI quota exhausted or billing issue. Top up at platform.openai.com.');
      e.kind = 'QUOTA';
      throw e;
    }
    // Ollama returns 403 when the request's Origin isn't in its
    // allowlist. The background worker sends the extension's
    // chrome-extension:// origin, which Ollama blocks by default — so
    // the user must start it with OLLAMA_ORIGINS=*. Hard-fail with a
    // precise fix instead of grinding through every record.
    if (status === 403 && isLocal) {
      const e = new Error('Ollama refused the request (403) — it is blocking the extension\'s origin. Restart Ollama allowing all origins, e.g.:  OLLAMA_ORIGINS=* ollama serve');
      e.kind = 'AUTH';
      throw e;
    }
    // A local server returns 404 when the requested model isn't pulled.
    if (status === 404 && isLocal) {
      const e = new Error(`Model "${aiModel(aiConfig)}" not found on the local server. Set the exact tag in Settings (e.g. qwen2.5:7b) or pull it: ollama pull ${aiModel(aiConfig)}`);
      e.kind = 'AUTH'; // treat as hard-fail so the run stops immediately
      throw e;
    }

    // Transient — back off and retry.
    if (status === 429 || status >= 500) {
      if (attempt < maxAttempts && !shouldStop) {
        const delay = status === 429 ? 4000 * attempt : 2000 * attempt;
        log('WARN', 'ai.retry', {
          reason: `http${status}`,
          attempt,
          delay,
          msg: `AI server returned HTTP ${status} — retrying (attempt ${attempt + 1}/${maxAttempts}) in ${delay}ms`,
        });
        await wait(delay);
        return callChatCompletion({ aiConfig, body, attempt: attempt + 1, maxAttempts, timeoutMs });
      }
      const e = new Error(`${label} ${status} after ${maxAttempts} retries`);
      e.kind = status === 429 ? 'RATE_LIMIT' : 'PROVIDER_5XX';
      throw e;
    }

    if (!resp.ok) {
      throw new Error(`${label} ${status}: ${errText.slice(0, 200)}`);
    }

    try {
      return JSON.parse(resp.text);
    } catch {
      throw new Error(`${label}: could not parse response body as JSON`);
    }
  }

  // Parse a model's response into an object, tolerating the extra
  // wrapping local models sometimes add (```json fences, prose around
  // the JSON). Cloud JSON-mode output parses on the first try; this just
  // keeps local models from failing every row.
  function parseJsonLoose(text) {
    if (!text) return {};
    let t = String(text).trim();
    const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) t = fence[1].trim();
    try { return JSON.parse(t); } catch {}
    const first = t.indexOf('{');
    const last = t.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try { return JSON.parse(t.slice(first, last + 1)); } catch {}
    }
    return {};
  }

  // ─── AI extraction ──────────────────────────────────────────────────
  // Send the raw detail-panel text + link list to the configured model
  // (OpenAI gpt-4o-mini or a local Qwen) and have it fill in the
  // structured CSV fields. The model is asked for JSON so the output is
  // parseable; parseJsonLoose cleans up any wrapping.
  async function extractLead(raw, aiConfig) {
    const fieldList = LEAD_FIELDS.map((f) => `  "${f}": ""`).join(',\n');
    const sys = `You are a data extraction agent. Given the visible text and link list from a Google Maps business detail panel, extract these fields and return STRICT valid JSON with this exact shape:

{
${fieldList}
}

Rules:
- Use empty string "" for any field you cannot determine. Never invent.
- "rating": numeric string like "4.7", no extra text.
- "reviews": numeric string of the review count, digits only (no commas).
- PHONE FIELDS — follow these rules carefully:
  * "whatsappPhone": the phone number associated with WhatsApp. You'll typically find it from a link with href containing "wa.me/", "api.whatsapp.com/send?phone=", or a button/link labelled "WhatsApp"/"Chat on WhatsApp". Extract just the phone number (digits + leading +). Empty string if no WhatsApp number is shown.
  * "landlinePhone": any phone number that is a landline (NOT mobile). Heuristics: in UAE numbers starting "+971 4" / "04 " are Dubai landlines; "+971 2" Abu Dhabi landlines; mobile prefixes are 50/52/54/55/56/58. In other countries, area-code-only (no mobile prefix) numbers are landlines. Empty string if none / cannot tell.
  * "primaryPhone": the WhatsApp number if one exists; otherwise the first/most-prominent phone number on the panel. Always populated if ANY phone is shown.
  * "phoneNumbers": pipe-separated ("|") list of any OTHER phone numbers shown on the panel that are NOT already in primaryPhone, landlinePhone, or whatsappPhone. Empty string if there are none.
  * The same number CAN appear in multiple fields (e.g. primaryPhone + whatsappPhone if it's the only number and it has WhatsApp). Don't deduplicate across the three primary/landline/whatsapp slots — they're independent classifications.
- "website": the business website URL (NOT a Google Maps URL).
- "bookingLink", "menuLink", "orderLink": URLs if present.
- "hours": a single semicolon-separated string, e.g. "Mon: 9 AM–6 PM; Tue: 9 AM–6 PM".
- "services": comma-separated list of services offered.
- "priceLevel": "$", "$$", "$$$", "$$$$" or "".
- Social media fields: the full URL of the profile, or "".
- "status": e.g. "Open now", "Closed", "Temporarily closed", "Permanently closed", or "".
Return ONLY the JSON object.`;

    const user = `BUSINESS NAME (best-effort from DOM): ${raw.name}

VISIBLE TEXT:
"""
${raw.rawText}
"""

VISIBLE LINKS (label → href):
${raw.links.map((l) => `- ${l.label}  →  ${l.href}`).join('\n')}`;

    const data = await callChatCompletion({
      aiConfig,
      body: {
        model: aiModel(aiConfig),
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: user },
        ],
      },
    });
    const content = data.choices?.[0]?.message?.content || '{}';

    const parsed = parseJsonLoose(content);
    if (!parsed || Object.keys(parsed).length === 0) {
      console.warn('[Maps Scraper] model returned non-JSON:', content.slice(0, 200));
    }

    // Merge into the canonical lead shape, then layer in URL-derived
    // fields the model cannot see.
    const lead = emptyLead();
    for (const f of LEAD_FIELDS) {
      if (typeof parsed[f] === 'string') lead[f] = parsed[f].trim();
      else if (parsed[f] != null) lead[f] = String(parsed[f]).trim();
    }
    lead.cid = raw.cid;
    lead.mapsUrl = raw.mapsUrl;
    if (!lead.name) lead.name = raw.name;
    return lead;
  }

  /* ─── OLD CSS-selector scrape (kept commented for reference) ─────
  function scrapeDetailPanel_legacy() {
    const nameEl = document.querySelector('h1.DUwDvf');
    if (!nameEl) return null;
    const name = nameEl.textContent.trim();
    if (!name) return null;
    const main = nameEl.closest('[role="main"]') || document.querySelector('[role="main"]');
    if (!main) return null;

    // === RATING & REVIEWS ===
    let rating = '';
    let reviews = '';
    const ratingContainer = main.querySelector('.F7nice');
    if (ratingContainer) {
      const ratingSpan = ratingContainer.querySelector('span[aria-hidden="true"]');
      if (ratingSpan) rating = ratingSpan.textContent.trim();
      const reviewSpan = ratingContainer.querySelector('span[aria-label*="review"]');
      if (reviewSpan) {
        const match = reviewSpan.getAttribute('aria-label').match(/([\d,]+)/);
        if (match) reviews = match[1].replace(/,/g, '');
      }
    }
    if (!rating) {
      const imgSpan = main.querySelector('span[role="img"]');
      if (imgSpan) {
        const label = imgSpan.getAttribute('aria-label') || '';
        const rMatch = label.match(/([\d.]+)/);
        if (rMatch) rating = rMatch[1];
        const rvMatch = label.match(/([\d,]+)\s*review/i);
        if (rvMatch) reviews = rvMatch[1].replace(/,/g, '');
      }
    }

    // === CATEGORY ===
    let category = '';
    const catBtn = main.querySelector('button[jsaction*="category"]');
    if (catBtn) {
      category = catBtn.textContent.trim();
    } else {
      const catSpan = main.querySelector('.DkEaL');
      if (catSpan) category = catSpan.textContent.trim();
    }

    // === STATUS (Open/Closed/Temporarily closed/Permanently closed) ===
    let status = '';
    const statusEl = main.querySelector('.ZDu9vd, .o0Svhf');
    if (statusEl) {
      status = statusEl.textContent.trim();
    }
    // Check for "Temporarily closed" or "Permanently closed" banners
    if (!status) {
      const banners = main.querySelectorAll('[class*="closed"], [data-item-id*="closed"]');
      banners.forEach((b) => {
        const t = b.textContent.trim();
        if (t.toLowerCase().includes('closed')) status = t;
      });
    }
    if (!status) {
      const mainText = main.textContent || '';
      if (mainText.includes('Permanently closed')) status = 'Permanently closed';
      else if (mainText.includes('Temporarily closed')) status = 'Temporarily closed';
    }

    // === DESCRIPTION / ABOUT ===
    let description = '';
    // "About" section or editorial summary
    const aboutSection = main.querySelector('[aria-label*="About"]');
    if (aboutSection) {
      description = aboutSection.textContent.trim().substring(0, 500);
    }
    // Also try the editorial description
    if (!description) {
      const editorialEls = main.querySelectorAll('.PYvSYb, .WeS02d');
      editorialEls.forEach((el) => {
        const t = el.textContent.trim();
        if (t.length > 10 && !description) description = t.substring(0, 500);
      });
    }

    // === ADDRESS ===
    let address = '';
    const addrEl = main.querySelector('[data-item-id="address"]');
    if (addrEl) {
      address = getText(addrEl, '.Io6YTe') || getText(addrEl, '.fontBodyMedium') ||
        (addrEl.querySelector('button')?.getAttribute('aria-label') || '').replace('Address: ', '');
    }

    // === ALL PHONE NUMBERS ===
    const allPhones = [];
    main.querySelectorAll('[data-item-id^="phone"]').forEach((el) => {
      let num = getText(el, '.Io6YTe') || getText(el, '.fontBodyMedium');
      if (!num) {
        const btn = el.querySelector('button');
        if (btn) num = (btn.getAttribute('aria-label') || '').replace('Phone:', '').trim();
      }
      if (num) allPhones.push(num);
    });

    // === WEBSITE ===
    let website = '';
    const wsEl = main.querySelector('a[data-item-id="authority"]');
    if (wsEl) website = wsEl.getAttribute('href') || '';

    // === HOURS ===
    let hours = '';
    const ohEl = main.querySelector('[data-item-id="oh"]');
    if (ohEl) {
      const ariaEl = ohEl.querySelector('[aria-label]');
      hours = ariaEl ? (ariaEl.getAttribute('aria-label') || '') :
        (getText(ohEl, '.Io6YTe') || getText(ohEl, '.fontBodyMedium'));
    }

    // === PLUS CODE ===
    let plusCode = '';
    const pEl = main.querySelector('[data-item-id="oloc"]');
    if (pEl) plusCode = getText(pEl, '.Io6YTe') || getText(pEl, '.fontBodyMedium');

    // === EMAIL ===
    let email = '';
    main.querySelectorAll('a[href^="mailto:"]').forEach((el) => {
      if (!email) email = el.getAttribute('href').replace('mailto:', '').trim();
    });
    if (!email) {
      main.querySelectorAll('[data-item-id]').forEach((el) => {
        const text = el.textContent || '';
        const match = text.match(/[\w.+-]+@[\w.-]+\.\w{2,}/);
        if (match && !email) email = match[0];
      });
    }

    // === BOOKING / APPOINTMENT LINK ===
    let bookingLink = '';
    const bookBtns = main.querySelectorAll(
      'a[href*="book"], a[href*="appointment"], a[href*="reserve"], ' +
      'a[data-item-id*="book"], a[data-item-id*="reserve"], ' +
      '[data-item-id*="appointment"] a'
    );
    bookBtns.forEach((el) => {
      if (!bookingLink) bookingLink = el.getAttribute('href') || '';
    });
    // Also check buttons with booking text
    if (!bookingLink) {
      main.querySelectorAll('a[aria-label]').forEach((el) => {
        const label = (el.getAttribute('aria-label') || '').toLowerCase();
        if ((label.includes('book') || label.includes('appointment') || label.includes('schedule') || label.includes('reserve')) && !bookingLink) {
          bookingLink = el.getAttribute('href') || '';
        }
      });
    }

    // === MENU LINK ===
    let menuLink = '';
    const menuEl = main.querySelector('a[data-item-id*="menu"], a[aria-label*="Menu"], a[href*="menu"]');
    if (menuEl) menuLink = menuEl.getAttribute('href') || '';

    // === ORDER LINK ===
    let orderLink = '';
    const orderEl = main.querySelector('a[data-item-id*="order"], a[aria-label*="Order"]');
    if (orderEl) orderLink = orderEl.getAttribute('href') || '';

    // === SERVICE OPTIONS (Dine-in, Takeout, Delivery, etc.) ===
    let serviceOptions = '';
    const serviceOptEls = main.querySelectorAll('[data-item-id*="services"] li, .LTs0Rc');
    if (serviceOptEls.length) {
      const opts = [];
      serviceOptEls.forEach((el) => {
        const t = el.textContent.trim();
        if (t && t.length < 60) opts.push(t);
      });
      serviceOptions = opts.join(', ');
    }
    // Fallback: look for Dine-in/Takeout/Delivery chips
    if (!serviceOptions) {
      const chips = [];
      main.querySelectorAll('[data-tooltip], [aria-label]').forEach((el) => {
        const label = el.getAttribute('data-tooltip') || el.getAttribute('aria-label') || '';
        if (/^(dine.?in|takeout|take.?away|delivery|drive.?through|curbside|outdoor|no.contact)/i.test(label)) {
          chips.push(label);
        }
      });
      if (chips.length) serviceOptions = chips.join(', ');
    }

    // === SERVICES / OFFERINGS ===
    let services = '';
    const serviceEls = main.querySelectorAll('[data-item-id*="service"], .E0DTEd');
    if (serviceEls.length) {
      const svcs = [];
      serviceEls.forEach((el) => {
        const t = el.textContent.trim();
        if (t && t.length < 100) svcs.push(t);
      });
      services = svcs.join(', ');
    }
    if (!services) {
      const headings = main.querySelectorAll('h2, h3');
      for (const h of headings) {
        const hText = h.textContent.trim().toLowerCase();
        if (hText.includes('service') || hText.includes('offering') || hText.includes('amenities')) {
          const section = h.closest('div');
          if (section) {
            const items = section.querySelectorAll('li, span.fontBodyMedium');
            const svcs = [];
            items.forEach((li) => {
              const t = li.textContent.trim();
              if (t && t.length < 80 && !t.toLowerCase().includes('service')) svcs.push(t);
            });
            if (svcs.length) services = svcs.join(', ');
          }
          break;
        }
      }
    }

    // === AMENITIES / HIGHLIGHTS (Wheelchair accessible, Wi-Fi, etc.) ===
    let amenities = '';
    const amenityItems = [];
    main.querySelectorAll('[data-item-id*="amenities"] li, [data-item-id*="highlights"] li').forEach((el) => {
      const t = el.textContent.trim();
      if (t && t.length < 80) amenityItems.push(t);
    });
    // Also look for accessibility section
    main.querySelectorAll('[aria-label*="Accessibility"], [aria-label*="Amenities"], [aria-label*="Highlights"]').forEach((section) => {
      section.querySelectorAll('li, span').forEach((el) => {
        const t = el.textContent.trim();
        if (t && t.length > 2 && t.length < 80 && !amenityItems.includes(t)) amenityItems.push(t);
      });
    });
    amenities = amenityItems.join(', ');

    // === PRICE LEVEL ===
    let priceLevel = '';
    const priceEl = main.querySelector('[aria-label*="Price"], [aria-label*="price"]');
    if (priceEl) priceLevel = priceEl.getAttribute('aria-label') || priceEl.textContent.trim();
    // Also check for $$$ symbols near category
    if (!priceLevel) {
      const priceSym = main.textContent.match(/(\${1,4}|£{1,4}|€{1,4})\s*·/);
      if (priceSym) priceLevel = priceSym[1];
    }

    // === PHOTO COUNT ===
    let photoCount = '';
    const photoBtn = main.querySelector('[aria-label*="photo"], [aria-label*="Photo"]');
    if (photoBtn) {
      const label = photoBtn.getAttribute('aria-label') || '';
      const match = label.match(/([\d,]+)/);
      if (match) photoCount = match[1].replace(/,/g, '');
    }

    // === SOCIAL MEDIA ===
    const socialMedia = {};
    const socialPatterns = {
      facebook: /facebook\.com|fb\.com|fb\.me/i,
      instagram: /instagram\.com/i,
      twitter: /twitter\.com|x\.com/i,
      linkedin: /linkedin\.com/i,
      youtube: /youtube\.com|youtu\.be/i,
      tiktok: /tiktok\.com/i,
      pinterest: /pinterest\.com/i,
      snapchat: /snapchat\.com/i,
      whatsapp: /wa\.me|whatsapp\.com|api\.whatsapp/i,
    };

    // Method 1: data-item-id based social links
    main.querySelectorAll('[data-item-id]').forEach((el) => {
      const id = el.getAttribute('data-item-id') || '';
      const link = el.querySelector('a[href]');
      const href = link ? link.getAttribute('href') : '';
      for (const [platform, pattern] of Object.entries(socialPatterns)) {
        if ((pattern.test(id) || pattern.test(href)) && !socialMedia[platform]) {
          socialMedia[platform] = href || id;
        }
      }
    });

    // Method 2: all anchor hrefs
    main.querySelectorAll('a[href]').forEach((link) => {
      const href = link.getAttribute('href') || '';
      for (const [platform, pattern] of Object.entries(socialPatterns)) {
        if (pattern.test(href) && !socialMedia[platform]) {
          socialMedia[platform] = href;
        }
      }
    });

    // Method 3: aria-label keywords
    main.querySelectorAll('[aria-label]').forEach((el) => {
      const label = (el.getAttribute('aria-label') || '').toLowerCase();
      const link = el.closest('a') || el.querySelector('a');
      if (!link) return;
      const href = link.getAttribute('href') || '';
      for (const [platform] of Object.entries(socialPatterns)) {
        if (label.includes(platform) && !socialMedia[platform] && href) {
          socialMedia[platform] = href;
        }
      }
    });

    // === COORDINATES & IDs ===
    const { lat, lng } = extractLatLng();
    const { cid } = extractIds();

    return {
      name,
      rating,
      reviews,
      category,
      status,
      description,
      address,
      latitude: lat,
      longitude: lng,
      phone: allPhones[0] || '',
      additionalPhones: allPhones.slice(1).join(' | '),
      email,
      website,
      bookingLink,
      menuLink,
      orderLink,
      hours,
      serviceOptions,
      services,
      amenities,
      priceLevel,
      photoCount,
      facebook: socialMedia.facebook || '',
      instagram: socialMedia.instagram || '',
      twitter: socialMedia.twitter || '',
      linkedin: socialMedia.linkedin || '',
      youtube: socialMedia.youtube || '',
      tiktok: socialMedia.tiktok || '',
      pinterest: socialMedia.pinterest || '',
      whatsapp: socialMedia.whatsapp || '',
      plusCode,
      cid,
      mapsUrl: window.location.href,
    };
  }
  ───────────────────────────────────────────────────────────────── */

  // Get clickable result items from the sidebar feed, skipping sponsored ads
  function getResultItems() {
    const feed = document.querySelector('div[role="feed"]');
    if (!feed) return [];

    const items = [];
    const seenNames = new Set();

    for (const child of feed.children) {
      const text = child.textContent || '';
      if (text.includes('Sponsored')) continue;

      const link = child.querySelector('a.hfpxzc');
      if (link) {
        const ariaLabel = link.getAttribute('aria-label') || '';
        if (ariaLabel && !seenNames.has(ariaLabel)) {
          seenNames.add(ariaLabel);
          items.push({ element: link, name: ariaLabel });
        }
      }
    }
    return items;
  }

  // Scroll the feed to load all results
  async function scrollToLoadAll(sendProgress) {
    const feed = document.querySelector('div[role="feed"]');
    if (!feed) {
      log('ERROR', 'scroll.noFeed');
      return 0;
    }

    log('INFO', 'scroll.start', { msg: 'PHASE 1 — scrolling the results list to load every business before extracting' });
    let lastCount = 0;
    let stableRounds = 0;
    // More patient than before — Maps can pause for several seconds
    // before lazy-loading the next batch, especially over slower
    // networks or busy CPUs. 15 stable rounds = ~37 s of "no new items"
    // before we accept we've actually reached the end.
    const STABLE_BREAK = 15;
    const SCROLL_WAIT = 2500;             // was 1500
    let breakReason = 'maxIter';

    for (let i = 0; i < 400; i++) {        // was 250
      if (shouldStop) { breakReason = 'stopped'; break; }

      feed.scrollTop = feed.scrollHeight;
      await wait(SCROLL_WAIT);

      const count = getResultItems().length;
      sendProgress({ phase: 'scrolling', loaded: count });
      log('DEBUG', 'scroll.tick', { i, count, stableRounds });

      if (feed.querySelector('.HlvSq') ||
        feed.textContent.includes("You've reached the end")) {
        breakReason = 'endMarker';
        break;
      }

      if (count === lastCount) {
        stableRounds++;
        if (stableRounds >= STABLE_BREAK) { breakReason = 'stable'; break; }

        // On every 5th stable round, kick the feed harder: scroll up a
        // bit then back down. Sometimes Maps' virtualization stops
        // observing scrollHeight unless the scroll position changes
        // direction, so a plain "keep scrolling down" gets ignored.
        if (stableRounds % 5 === 0) {
          feed.scrollTop = Math.max(0, feed.scrollHeight - 800);
          await wait(500);
          feed.scrollTop = feed.scrollHeight;
          log('DEBUG', 'scroll.bounceNudge', { stableRounds });
        }
      } else {
        stableRounds = 0;
      }
      lastCount = count;
    }
    log('INFO', 'scroll.mainEnd', { lastCount, reason: breakReason });

    // First patience pass — long pause then check.
    await wait(8000);                      // was 4000
    let finalCount = getResultItems().length;
    if (finalCount > lastCount) {
      sendProgress({ phase: 'scrolling', loaded: finalCount });
      log('INFO', 'scroll.patienceGained', { pass: 1, from: lastCount, to: finalCount });
      lastCount = finalCount;
    }

    // Second patience pass — bounce-nudge + wait again. Catches the
    // case where Maps decided to coalesce one more batch after a long
    // idle.
    feed.scrollTop = Math.max(0, feed.scrollHeight - 800);
    await wait(600);
    feed.scrollTop = feed.scrollHeight;
    await wait(6000);
    finalCount = getResultItems().length;
    if (finalCount > lastCount) {
      sendProgress({ phase: 'scrolling', loaded: finalCount });
      log('INFO', 'scroll.patienceGained', { pass: 2, from: lastCount, to: finalCount });
    }

    feed.scrollTop = 0;
    await wait(800);
    const total = getResultItems().length;
    log('INFO', 'scroll.done', { total, msg: `PHASE 1 done — ${total} businesses loaded in the list` });
    return total;
  }

  async function goBackToResults() {
    const backBtn =
      document.querySelector('button[aria-label="Back"]') ||
      document.querySelector('button[jsaction*="back"]');

    log('DEBUG', 'goBack.click', { hasBackBtn: !!backBtn });
    if (backBtn) backBtn.click();
    else window.history.back();

    const found = await waitForElement(() => document.querySelector('div[role="feed"]'), 8000);
    log('DEBUG', 'goBack.feedWait', { found: !!found });
    await wait(1000);
  }

  // Hard-timeout wrapper around goBackToResults. Even if waitForElement
  // and the back-button navigation get stuck (Maps SPA quirks, tab
  // throttling, etc.), the loop never freezes longer than `cap` ms.
  async function goBackWithTimeout(tag, cap = 12000) {
    const t0 = Date.now();
    const result = await Promise.race([
      goBackToResults().then(() => 'ok').catch((e) => `err:${e.message}`),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), cap)),
    ]);
    log('DEBUG', 'goBack.done', { tag, ms: Date.now() - t0, result });
  }

  async function waitForNewDetail(previousName, previousUrl) {
    await wait(1500);
    // Wait until BOTH the heading and the URL reflect the new business.
    // Maps' SPA can render the detail panel and update window.location
    // out of sync, which causes Frankenstein rows (name from business A,
    // URL/CID from business B). We hold off until everything agrees.
    await waitForElement(() => {
      const h1 = document.querySelector('h1.DUwDvf');
      if (!h1) return false;
      const text = h1.textContent.trim();
      if (!text) return false;
      if (previousName && text === previousName) return false;
      // URL must be on a detail page (/place/) — not /maps/search/.
      const url = window.location.href;
      if (!url.includes('/place/')) return false;
      // And it must have changed from the previous business.
      if (previousUrl && url === previousUrl) return false;
      return true;
    }, 12000);
    await wait(1000);
  }

  async function findResultByName(targetName) {
    const feed = document.querySelector('div[role="feed"]');
    if (!feed) return null;

    let items = getResultItems();
    for (const item of items) {
      if (item.name === targetName) return item;
    }

    const scrollStep = 400;
    for (let pos = 0; pos < feed.scrollHeight; pos += scrollStep) {
      feed.scrollTop = pos;
      await wait(300);
      items = getResultItems();
      for (const item of items) {
        if (item.name === targetName) return item;
      }
    }
    return null;
  }

  async function deepScrapeAll(sendProgress, aiConfig, testModeFromUI = false) {
    shouldStop = false;
    scraping = true;

    // Effective test cap: UI radio takes precedence; otherwise fall
    // back to the hardcoded dev override at the top of this file.
    const effectiveTestLimit = testModeFromUI ? 1 : (TEST_LIMIT_LEADS || 0);

    // Fresh log buffer for this run.
    await resetLogs();
    log('INFO', 'scrape.start', {
      url: window.location.href,
      testLimit: effectiveTestLimit,
      testMode: testModeFromUI,
      userAgent: navigator.userAgent.slice(0, 80),
      initialVisibility: document.visibilityState,
      msg: `Starting scrape${testModeFromUI ? ' (TEST MODE — 1 record)' : ''}. Provider: ${aiConfig.provider === 'local' ? `local "${aiModel(aiConfig)}" via Ollama` : `OpenAI "${aiModel(aiConfig)}"`}`,
    });

    // Track tab visibility transitions during the run — invaluable for
    // explaining stalls caused by Chrome background-tab throttling.
    const onVisChange = () => log('INFO', 'tab.visibility', { state: document.visibilityState });
    document.addEventListener('visibilitychange', onVisChange);

    // Reset persisted state for a fresh run. The popup observes this.
    await setState({
      active: true,
      phase: 'scrolling',
      total: 0,
      current: 0,
      currentName: '',
      leads: [],
      skipped: 0,
      lastSkipReason: '',
      error: null,
      stopping: false,
      startedAt: Date.now(),
      finishedAt: null,
    });

    // Wrap progress so it both messages the popup (instant when open)
    // AND persists to storage (survives popup close).
    const baseProgress = sendProgress;
    sendProgress = (p) => {
      try { baseProgress(p); } catch {}
      setState({
        phase: p.phase || 'scraping',
        total: p.total ?? 0,
        current: p.current ?? 0,
        currentName: p.currentName ?? '',
      });
    };

    // Ask the background service worker to keep the system awake for
    // the duration of the scrape. Prevents the laptop from sleeping if
    // the user walks away mid-run. (Does NOT keep the lid alive.)
    chrome.runtime.sendMessage({ action: 'keepAwake.request' }).catch(() => {});

    sendProgress({ phase: 'scrolling', loaded: 0, total: 0, current: 0 });

    const leads = [];
    // Hoisted so the outer finally block (which logs scrape.end) can
    // read them without a ReferenceError that would abort the finally
    // and leave state.active stuck on `true`.
    let skipped = 0;
    let consecutiveFailures = 0;
    try {
    // TEST MODE: skip the scroll-to-end phase — first visible result is enough.
    if (!effectiveTestLimit) {
      await scrollToLoadAll(sendProgress);
    }
    if (shouldStop) return leads;

    const items = getResultItems();
    const allNames = items.map((item) => item.name);
    const totalCount = effectiveTestLimit
      ? Math.min(effectiveTestLimit, allNames.length)
      : allNames.length;

    sendProgress({ phase: 'scraping', loaded: totalCount, total: totalCount, current: 0 });
    log('INFO', 'loop.start', { totalCount, msg: `PHASE 2 — extracting details for ${totalCount} record(s), one at a time` });

    const scrapedNames = new Set();
    // Dedupe by what we ACTUALLY captured (CID is unique per business,
    // name is the fallback) — not by sidebar aria-label. This catches
    // cases where two sidebar entries lead to the same business or the
    // detail panel didn't change between clicks.
    const capturedKeys = new Set();
    let lastScrapedName = '';
    let lastScrapedUrl = '';
    const MAX_CONSECUTIVE_FAILURES = 5;

    for (let i = 0; i < totalCount; i++) {
      if (shouldStop) break;

      const targetName = allNames[i];
      // Human-readable "record N of M" label prefixed to every step log
      // for this business, so the saved log reads as a step-by-step
      // narrative you can follow record by record.
      const rec = `Record ${i + 1}/${totalCount}`;
      if (scrapedNames.has(targetName)) continue;

      sendProgress({
        phase: 'scraping',
        total: totalCount,
        current: i + 1,
        currentName: targetName,
      });

      // Wrap each iteration so an unexpected throw from ANY step
      // (Maps SPA misbehaving, parser error, race condition) cannot
      // break the whole loop — we just skip the business and move on.
      log('INFO', 'iter.start', {
        i: i + 1,
        target: targetName,
        msg: `${rec}: STEP 1 — opening "${targetName}" from the results list`,
      });
      const tIter = Date.now();
      try {

      let found = await findResultByName(targetName);
      if (!found) {
        log('WARN', 'iter.notFound', {
          target: targetName,
          msg: `${rec}: SKIPPED — "${targetName}" is no longer in the results list (Maps re-rendered it away)`,
        });
        skipped++;
        continue;
      }

      found.element.scrollIntoView({ block: 'center', behavior: 'instant' });
      await wait(300);

      // STALE-REFERENCE GUARD. Maps' sidebar uses DOM virtualization —
      // between findResultByName() and our click, the element we held
      // can be detached, re-bound to a different result, or have its
      // href silently swapped. The previous version checked once after
      // the first wait and re-found if stale, then waited again — but
      // Maps could virtualize during the SECOND wait too, putting us
      // back where we started. The fix: do a final DOM lookup right
      // before click (after ALL waits are done) using getResultItems()
      // and trust that result. No more awaits between this check and
      // the click — virtualization can't race us.
      const freshItem = getResultItems().find((it) => it.name === targetName);
      if (!freshItem) {
        // Element no longer in viewport. Try the scrolling fallback.
        log('WARN', 'iter.staleRef.refind', { target: targetName });
        const refound = await findResultByName(targetName);
        if (!refound) {
          log('WARN', 'iter.notFound', { target: targetName, afterStale: true });
          skipped++;
          continue;
        }
        refound.element.scrollIntoView({ block: 'center', behavior: 'instant' });
        // Tighter wait + final DOM lookup in case virtualization races
        // us during the scroll.
        await wait(150);
        const finalItem = getResultItems().find((it) => it.name === targetName);
        found = finalItem || refound;
      } else if (freshItem.element !== found.element) {
        log('WARN', 'iter.elementSwapped', { target: targetName });
        found = freshItem;
      } else {
        found = freshItem;
      }

      // Short-circuit if Maps is already on this result's page (e.g.
      // user opened the popup while viewing the first business). We'd
      // click the same link we're already on, the URL wouldn't change,
      // and the old forceNav would trigger a page reload that killed
      // the content script. Compare the place-id segments ("!1s0x...:0x...").
      const placeIdRe = /!1s(0x[a-f0-9]+:0x[a-f0-9]+)/;
      const currentPlace = (window.location.href.match(placeIdRe) || [])[1];
      const targetHref = found.element.getAttribute('href') || '';
      const targetPlace = (targetHref.match(placeIdRe) || [])[1];
      const alreadyHere = currentPlace && targetPlace && currentPlace === targetPlace;
      if (alreadyHere) {
        log('INFO', 'iter.alreadyOnPlace', { placeId: currentPlace });
      }

      const urlBefore = window.location.href;
      if (!alreadyHere) {
        const rect = found.element.getBoundingClientRect();
        const evtInit = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        };
        found.element.dispatchEvent(new MouseEvent('mousedown', evtInit));
        found.element.dispatchEvent(new MouseEvent('mouseup', evtInit));
        found.element.dispatchEvent(new MouseEvent('click', evtInit));
        log('DEBUG', 'iter.clicked', {
          target: targetName,
          visibility: document.visibilityState,
          msg: `${rec}: STEP 2 — clicked the result, waiting for its detail panel to load`,
        });

        // If the URL hasn't moved after 1.5s, try ONE more click. We do
        // NOT touch window.location.href any more — that triggered full
        // page reloads which killed the content script mid-await.
        await wait(1500);
        if (window.location.href === urlBefore) {
          log('WARN', 'iter.clickRetry');
          found.element.dispatchEvent(new MouseEvent('mousedown', evtInit));
          found.element.dispatchEvent(new MouseEvent('mouseup', evtInit));
          found.element.dispatchEvent(new MouseEvent('click', evtInit));
        }
      }

      const tWait = Date.now();
      await waitForNewDetail(lastScrapedName, lastScrapedUrl);
      const detailH1 = document.querySelector('h1.DUwDvf')?.textContent?.trim() || '';
      log('DEBUG', 'iter.detailReady', {
        ms: Date.now() - tWait,
        h1: detailH1,
        url: window.location.href.slice(0, 120),
        msg: `${rec}: STEP 3 — detail panel loaded for "${detailH1 || targetName}" (${Date.now() - tWait}ms); scrolling it to load all fields`,
      });
      await scrollDetailPanel();

      // Grab the raw content from the open panel — but only if the
      // panel actually transitioned away from the last business.
      const raw = grabRawDetailContent({
        expectedNotName: lastScrapedName,
        mustBePlaceUrl: true,
      });
      if (!raw) {
        log('WARN', 'iter.noPanel', {
          target: targetName,
          h1: document.querySelector('h1.DUwDvf')?.textContent?.trim() || '',
          url: window.location.href.slice(0, 120),
          msg: `${rec}: SKIPPED — the detail panel never opened / didn't change from the previous business`,
        });
        console.warn(`[Maps Scraper] Detail panel never opened for "${targetName}". Skipping.`);
        skipped++;
        consecutiveFailures++;
        await setState({ skipped, lastSkipReason: 'Detail panel did not open' });
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          await setState({ error: `${MAX_CONSECUTIVE_FAILURES} consecutive failures (Maps panels not opening). Stopping.` });
          break;
        }
        continue;
      }

      // Hand the raw content to the AI provider for structured extraction.
      sendProgress({
        phase: 'extracting',
        total: totalCount,
        current: i + 1,
        currentName: raw.name || targetName,
      });

      log('INFO', 'iter.raw', {
        domName: raw.name,
        textLen: raw.rawText.length,
        links: raw.links.length,
        url: raw.mapsUrl.slice(0, 120),
        cid: raw.cid || '',
        msg: `${rec}: STEP 4 — scraped raw page content: ${raw.rawText.length} chars of visible text + ${raw.links.length} links`,
      });

      let lead = null;
      let extractionError = null;
      const tExtract = Date.now();
      const providerDesc = aiConfig.provider === 'local'
        ? `local model "${aiModel(aiConfig)}" via Ollama`
        : `OpenAI "${aiModel(aiConfig)}"`;
      log('INFO', 'ai.request', {
        provider: aiConfig.provider,
        model: aiModel(aiConfig),
        msg: `${rec}: STEP 5 — sending the page content to ${providerDesc} to extract the structured CSV fields`,
      });
      try {
        lead = await extractLead(raw, aiConfig);
        // Summarize which key details the model actually pulled out, so
        // the log shows the *result* of the extraction at a glance.
        const filled = LEAD_FIELDS.filter((f) => lead && String(lead[f] || '').trim()).length;
        const keyBits = [
          lead?.primaryPhone ? `phone ${lead.primaryPhone}` : null,
          lead?.email ? `email ${lead.email}` : null,
          lead?.website ? `website ${lead.website}` : null,
        ].filter(Boolean).join(', ') || 'no phone/email/website found';
        log('INFO', 'ai.ok', {
          ms: Date.now() - tExtract,
          leadName: lead?.name || '',
          fieldsFilled: filled,
          msg: `${rec}: STEP 6 — model extracted "${lead?.name || '(no name)'}" in ${Date.now() - tExtract}ms — ${filled} fields filled (${keyBits})`,
        });
      } catch (err) {
        extractionError = err;
        log('ERROR', 'ai.fail', {
          kind: err.kind || 'OTHER',
          message: err.message,
          ms: Date.now() - tExtract,
          msg: `${rec}: FAILED at STEP 5/6 — could not extract details: ${err.message}`,
        });

        // Hard-fail conditions stop the entire run.
        if (err.kind === 'AUTH' || err.kind === 'QUOTA') {
          log('ERROR', 'scrape.hardFail', { kind: err.kind });
          await setState({ error: err.message });
          break;
        }
      }

      if (lead && lead.name) {
        // Drop permanently-closed businesses — they're dead leads.
        if (/permanently\s*closed/i.test(lead.status || '')) {
          log('INFO', 'iter.permanentlyClosed', {
            name: lead.name,
            status: lead.status,
            msg: `${rec}: DROPPED — "${lead.name}" is permanently closed (dead lead)`,
          });
          skipped++;
          // Counts as a successful extraction (not a failure) — reset
          // the consecutive-failures counter.
          consecutiveFailures = 0;
          await setState({ skipped, lastSkipReason: `Permanently closed: ${lead.name}` });
          continue;
        }

        // Dedupe — prefer CID (unique per Maps business), fall back to
        // normalized name. If we already captured this business, skip.
        const dedupeKey = (lead.cid && lead.cid.trim())
          ? `cid:${lead.cid.trim()}`
          : `name:${lead.name.toLowerCase().trim()}`;
        if (capturedKeys.has(dedupeKey)) {
          log('WARN', 'iter.duplicate', {
            name: lead.name,
            dedupeKey,
            msg: `${rec}: DROPPED — "${lead.name}" is a duplicate of a business already captured`,
          });
          skipped++;
          // The click + extract worked — this is a duplicate, not a
          // failure. Reset the consecutive-failures counter so a streak
          // of legitimate dupes doesn't trip the hard-stop threshold.
          consecutiveFailures = 0;
          await setState({ skipped, lastSkipReason: `Duplicate: ${lead.name}` });
          continue;
        }
        capturedKeys.add(dedupeKey);

        leads.push(lead);
        scrapedNames.add(targetName);
        lastScrapedName = lead.name;
        // Use the lead's mapsUrl (captured at scrape time) so the next
        // iteration can detect the URL actually changed.
        lastScrapedUrl = lead.mapsUrl || window.location.href;
        consecutiveFailures = 0;
        log('INFO', 'iter.captured', {
          name: lead.name,
          leadsTotal: leads.length,
          ms: Date.now() - tIter,
          isLast: i === totalCount - 1,
          msg: `${rec}: ✓ SAVED "${lead.name}" — ${leads.length} lead(s) captured so far (this record took ${Date.now() - tIter}ms end-to-end)`,
        });
        // Persist every successful lead immediately so partial results
        // survive popup close / refresh / browser restart.
        await appendLead(lead);
      } else {
        log('WARN', 'iter.emptyLead', {
          target: targetName,
          msg: `${rec}: ✗ NO LEAD SAVED — ${extractionError ? `extraction error: ${extractionError.message}` : 'the model returned an empty result (no business name)'}`,
        });
        skipped++;
        consecutiveFailures++;
        await setState({
          skipped,
          lastSkipReason: extractionError ? `Extraction: ${extractionError.message}` : 'Empty extraction',
        });
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          await setState({ error: `${MAX_CONSECUTIVE_FAILURES} consecutive extraction failures. Stopping — check your API key / quota / network.` });
          break;
        }
      }

      // No goBackToResults between iterations.
      // Maps' sidebar feed stays visible alongside the detail panel, so
      // we can navigate from /place/A/ to /place/B/ just by clicking
      // B's sidebar link — no history.back() required. Calling
      // goBackToResults was actually CAUSING bugs:
      //   1. The 1-second wait window after the goBack let Maps
      //      re-render the sidebar, which produced stale element
      //      references on the next iteration's click (e.g. "click
      //      Nagem, get New Smiles" — observed in real logs).
      //   2. window.history.back() through many /place/ URLs leaves
      //      Maps' SPA in unpredictable states that occasionally
      //      hard-navigate, killing the content script mid-await.
      if (i === totalCount - 1) {
        log('INFO', 'iter.lastDone');
      }

      } catch (iterErr) {
        // Catch-all so an unexpected throw can never freeze the loop.
        log('ERROR', 'iter.error', {
          target: targetName,
          message: iterErr.message,
          stack: (iterErr.stack || '').split('\n').slice(0, 3).join(' | '),
          msg: `${rec}: ✗ UNEXPECTED ERROR — ${iterErr.message} (skipping this record and moving on)`,
        });
        skipped++;
        consecutiveFailures++;
        await setState({ skipped, lastSkipReason: `Iteration error: ${iterErr.message}` });
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          log('ERROR', 'scrape.consecutiveFailures', { count: consecutiveFailures });
          await setState({ error: `${MAX_CONSECUTIVE_FAILURES} consecutive iteration errors. Stopping.` });
          break;
        }
      }
    }
    log('INFO', 'loop.exit', {
      leadsTotal: leads.length,
      shouldStop,
      msg: `PHASE 2 done — ${leads.length} lead(s) captured${shouldStop ? ' (stopped early by user)' : ''}`,
    });
    } catch (err) {
      log('ERROR', 'scrape.runError', { message: err.message });
      await setState({ error: err.message || String(err) });
    } finally {
      // Each step wrapped in try/catch so a logging hiccup or storage
      // glitch can never abort the finally before `active: false` is
      // written — the popup MUST get out of "Scraping…" state.
      try { document.removeEventListener('visibilitychange', onVisChange); } catch {}
      try {
        log('INFO', 'scrape.end', {
          leadsTotal: leads.length,
          skipped,
          stoppedByUser: shouldStop,
          finalVisibility: document.visibilityState,
          msg: `FINISHED — ${leads.length} lead(s) saved, ${skipped} record(s) skipped${shouldStop ? ' (stopped by user)' : ''}`,
        });
        log('DEBUG', 'finally.flushStart');
      } catch (e) { console.warn('[Maps Scraper] log() failed in finally:', e); }
      try { await flushLogs(); } catch {}
      try { log('DEBUG', 'finally.flushDone'); } catch {}
      // Always release the keep-awake lock, whether we finished, were
      // stopped, or threw an error.
      try { chrome.runtime.sendMessage({ action: 'keepAwake.release' }).catch(() => {}); } catch {}
      scraping = false;
      try {
        await setState({
          active: false,
          phase: shouldStop ? 'stopped' : 'done',
          stopping: false,
          finishedAt: Date.now(),
        });
      } catch (e) { console.warn('[Maps Scraper] final setState failed:', e); }
    }
    return leads;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'deepScrape') {
      if (scraping) {
        sendResponse({ error: 'Already scraping' });
        return true;
      }
      const aiConfig = message.aiConfig;
      if (!aiConfig || (aiConfig.provider !== 'local' && !aiConfig.apiKey)) {
        sendResponse({ error: 'AI provider not configured — open Settings.' });
        return true;
      }
      deepScrapeAll((progress) => {
        chrome.runtime.sendMessage({ action: 'scrapeProgress', ...progress }).catch(() => {});
      }, aiConfig, !!message.testMode).then((leads) => {
        sendResponse({ leads, count: leads.length });
      });
      return true;
    }

    if (message.action === 'scrapeCurrentDetail') {
      const raw = grabRawDetailContent();
      sendResponse({ raw });
      return true;
    }

    if (message.action === 'stopScraping') {
      log('INFO', 'stop.requested', {
        inflight: aiRequestInflight,
        pendingWaits: pendingWaits.size,
        visibility: document.visibilityState,
      });
      shouldStop = true;
      // Cancel the in-flight AI request immediately (it runs in the
      // background worker). Without this, a single fetch can keep the
      // loop stuck for up to 90 seconds.
      if (aiRequestInflight) {
        chrome.runtime.sendMessage({ action: 'aiAbort' }).catch(() => {});
        aiRequestInflight = false;
      }
      // Resolve every pending wait() so the loop unblocks at the very
      // next `if (shouldStop) break;` instead of sleeping to the end of
      // whatever timer was running (could be ~10s).
      cancelAllWaits();
      // Persist 'stopping' so the popup shows a clear state right away,
      // even before the loop's finally block fires.
      setState({ stopping: true });
      sendResponse({ stopped: true });
      return true;
    }

    if (message.action === 'ping') {
      sendResponse({ ok: true });
      return true;
    }
  });
})();
