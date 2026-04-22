(() => {
  let scraping = false;
  let shouldStop = false;

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function waitForElement(testFn, timeout = 8000) {
    return new Promise((resolve) => {
      const result = testFn();
      if (result) return resolve(result);
      const observer = new MutationObserver(() => {
        const result = testFn();
        if (result) { observer.disconnect(); resolve(result); }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      setTimeout(() => { observer.disconnect(); resolve(null); }, timeout);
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

  // Scrape full details from the business detail panel
  function scrapeDetailPanel() {
    const main = document.querySelector('[role="main"]');
    if (!main) return null;

    const nameEl = main.querySelector('h1.DUwDvf') || main.querySelector('h1');
    if (!nameEl) return null;
    const name = nameEl.textContent.trim();
    if (!name) return null;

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
    if (!feed) return 0;

    let lastCount = 0;
    let stableRounds = 0;

    for (let i = 0; i < 200; i++) {
      if (shouldStop) return getResultItems().length;

      feed.scrollTop = feed.scrollHeight;
      await wait(1500);

      const count = getResultItems().length;
      sendProgress({ phase: 'scrolling', loaded: count });

      if (feed.querySelector('.HlvSq') ||
        feed.textContent.includes("You've reached the end")) {
        break;
      }

      if (count === lastCount) {
        stableRounds++;
        if (stableRounds >= 5) break;
      } else {
        stableRounds = 0;
      }
      lastCount = count;
    }

    feed.scrollTop = 0;
    await wait(800);
    return getResultItems().length;
  }

  async function goBackToResults() {
    const backBtn =
      document.querySelector('button[aria-label="Back"]') ||
      document.querySelector('button[jsaction*="back"]');

    if (backBtn) backBtn.click();
    else window.history.back();

    await waitForElement(() => document.querySelector('div[role="feed"]'), 8000);
    await wait(1000);
  }

  async function waitForNewDetail(previousName) {
    await wait(1500);
    await waitForElement(() => {
      const h1 = document.querySelector('h1.DUwDvf') ||
        document.querySelector('[role="main"] h1');
      if (!h1) return false;
      const text = h1.textContent.trim();
      if (!text) return false;
      if (previousName && text === previousName) return false;
      return true;
    }, 10000);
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

  async function deepScrapeAll(sendProgress) {
    shouldStop = false;
    scraping = true;

    sendProgress({ phase: 'scrolling', loaded: 0, total: 0, current: 0 });

    await scrollToLoadAll(sendProgress);
    if (shouldStop) { scraping = false; return []; }

    const items = getResultItems();
    const allNames = items.map((item) => item.name);
    const totalCount = allNames.length;

    sendProgress({ phase: 'scraping', loaded: totalCount, total: totalCount, current: 0 });

    const leads = [];
    const scrapedNames = new Set();
    let lastScrapedName = '';

    for (let i = 0; i < totalCount; i++) {
      if (shouldStop) break;

      const targetName = allNames[i];
      if (scrapedNames.has(targetName)) continue;

      sendProgress({
        phase: 'scraping',
        total: totalCount,
        current: i + 1,
        currentName: targetName,
      });

      const found = await findResultByName(targetName);
      if (!found) continue;

      found.element.scrollIntoView({ block: 'center', behavior: 'instant' });
      await wait(300);
      found.element.click();

      await waitForNewDetail(lastScrapedName);
      await scrollDetailPanel();

      const lead = scrapeDetailPanel();
      if (lead && lead.name) {
        leads.push(lead);
        scrapedNames.add(targetName);
        lastScrapedName = lead.name;
      }

      await goBackToResults();
    }

    scraping = false;
    return leads;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'deepScrape') {
      if (scraping) {
        sendResponse({ error: 'Already scraping' });
        return true;
      }
      deepScrapeAll((progress) => {
        chrome.runtime.sendMessage({ action: 'scrapeProgress', ...progress }).catch(() => {});
      }).then((leads) => {
        sendResponse({ leads, count: leads.length });
      });
      return true;
    }

    if (message.action === 'scrapeCurrentDetail') {
      sendResponse({ lead: scrapeDetailPanel() });
      return true;
    }

    if (message.action === 'stopScraping') {
      shouldStop = true;
      sendResponse({ stopped: true });
      return true;
    }

    if (message.action === 'ping') {
      sendResponse({ ok: true });
      return true;
    }
  });
})();
