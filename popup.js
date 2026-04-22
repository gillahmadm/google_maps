let allLeads = [];

const elements = {
  notMaps: document.getElementById('not-maps'),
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
};

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url || !tab.url.includes('google.com/maps')) {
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
      <td>${esc(lead.phone || '-')}</td>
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
    'Address', 'Latitude', 'Longitude',
    'Phone', 'Additional Phones', 'Email', 'Website',
    'Booking Link', 'Menu Link', 'Order Link',
    'Hours', 'Service Options', 'Services', 'Amenities', 'Price Level',
    'Photo Count',
    'Facebook', 'Instagram', 'Twitter', 'LinkedIn',
    'YouTube', 'TikTok', 'Pinterest', 'WhatsApp',
    'Plus Code', 'Google CID', 'Google Maps URL',
  ];

  const rows = leads.map((lead) =>
    [
      lead.name, lead.rating, lead.reviews, lead.category, lead.status, lead.description,
      lead.address, lead.latitude, lead.longitude,
      lead.phone, lead.additionalPhones, lead.email, lead.website,
      lead.bookingLink, lead.menuLink, lead.orderLink,
      lead.hours, lead.serviceOptions, lead.services, lead.amenities, lead.priceLevel,
      lead.photoCount,
      lead.facebook, lead.instagram, lead.twitter, lead.linkedin,
      lead.youtube, lead.tiktok, lead.pinterest, lead.whatsapp,
      lead.plusCode, lead.cid, lead.mapsUrl,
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

// Scrape button
elements.btnScrape.addEventListener('click', async () => {
  const tab = await getActiveTab();
  if (!tab) return;

  elements.btnScrape.disabled = true;
  elements.btnScrape.textContent = 'Scraping...';
  elements.progress.classList.remove('hidden');
  elements.progressFill.style.width = '5%';
  elements.progressText.textContent = 'Scrolling to load all results...';
  elements.btnStop.textContent = 'Stop';
  elements.btnStop.disabled = false;

  chrome.tabs.sendMessage(tab.id, { action: 'deepScrape' }, (response) => {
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
});

// Stop button
elements.btnStop.addEventListener('click', async () => {
  const tab = await getActiveTab();
  if (!tab) return;
  chrome.tabs.sendMessage(tab.id, { action: 'stopScraping' }, () => {
    if (chrome.runtime.lastError) { /* tab may have closed */ }
  });
  elements.btnStop.textContent = 'Stopping...';
  elements.btnStop.disabled = true;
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
        `Scraping ${message.current} of ${message.total}${nameInfo}`;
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
});

// === Send to Enricher ===
const enrichSetup = document.getElementById('enrich-setup');
const enricherUrl = document.getElementById('enricher-url');
const enricherKey = document.getElementById('enricher-key');
const btnEnrich = document.getElementById('btn-enrich');
const btnEnrichGo = document.getElementById('btn-enrich-go');
const btnEnrichCancel = document.getElementById('btn-enrich-cancel');
const enrichStatus = document.getElementById('enrich-status');

btnEnrich.addEventListener('click', () => {
  enrichSetup.classList.remove('hidden');
  enrichStatus.textContent = `${allLeads.length} leads ready to enrich`;
});

btnEnrichCancel.addEventListener('click', () => {
  enrichSetup.classList.add('hidden');
  enrichStatus.textContent = '';
});

btnEnrichGo.addEventListener('click', async () => {
  const url = enricherUrl.value.trim();
  const apiKey = enricherKey.value.trim();

  if (!url) { enrichStatus.textContent = 'Enter enricher URL'; return; }
  if (!apiKey) { enrichStatus.textContent = 'Enter OpenAI API key'; return; }
  if (allLeads.length === 0) { enrichStatus.textContent = 'No leads to send'; return; }

  btnEnrichGo.disabled = true;
  btnEnrichGo.textContent = 'Sending...';
  enrichStatus.textContent = `Sending ${allLeads.length} leads...`;

  try {
    const resp = await fetch(`${url}/api/enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leads: allLeads, apiKey }),
    });
    const data = await resp.json();

    if (!resp.ok) {
      enrichStatus.textContent = `Error: ${data.error}`;
      btnEnrichGo.disabled = false;
      btnEnrichGo.textContent = 'Start Enrichment';
      return;
    }

    enrichStatus.textContent = `Job started! ${data.total} leads queued.`;
    enrichSetup.classList.add('hidden');

    // Open enricher in new tab to monitor progress
    chrome.tabs.create({ url: `${url}?jobId=${data.jobId}` });
  } catch (err) {
    enrichStatus.textContent = `Connection failed: ${err.message}. Is the enricher running?`;
  }

  btnEnrichGo.disabled = false;
  btnEnrichGo.textContent = 'Start Enrichment';
});

// Init
getActiveTab();
