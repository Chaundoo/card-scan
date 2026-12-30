// ==UserScript==
// @name         Chaundoo Card Scan Helper
// @namespace    https://chaundoo.github.io/card-scan/
// @version      1.26.0
// @updateURL    https://chaundoo.github.io/card-scan/chaundoo-scan-helper.user.js
// @downloadURL  https://chaundoo.github.io/card-scan/chaundoo-scan-helper.user.js
// @description  Reads TCGplayer / eBay sales and listings for the card you picked in Chaundoo Card Scan and shows them there. Nothing leaves your browser.
// @match        https://chaundoo.github.io/card-scan/*
// @match        https://www.tcgplayer.com/product/*
// @match        https://www.tcgplayer.com/search/*
// @match        https://www.ebay.com/sch/*
// @match        https://www.ebay.com/itm/*
// @match        https://app.komptcg.com/*
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM.xmlHttpRequest
// @grant        GM_xmlhttpRequest
// @grant        GM.openInTab
// @grant        GM.closeTab
// @connect      mpapi.tcgplayer.com
// @connect      mp-search-api.tcgplayer.com
// @connect      www.ebay.com
// @connect      ebay.com
// @run-at       document-idle
// @noframes
// ==/UserScript==
(function () {
  'use strict';
  const VER = '1.26.0';
  // sold dates come in many shapes ("Sold Dec 12, 2026", "Sold 12 Dec 2026", "Sold December 12, 2026", "Sold Dec 12", "Sold 12/12/26",
  // "This listing sold on Sat, Dec 12 at 3:04 PM"); all become "Dec 12, 2026"
  const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  function fixYear(mi, d, y) {
    if (!y) { const now = new Date(); y = now.getFullYear(); if (new Date(y, mi, d) - now > 2 * 864e5) y--; }
    else if (y < 100) y += 2000;
    return MON[mi] + ' ' + d + ', ' + y;
  }
  const monIdx = w => MON.findIndex(m => String(w || '').slice(0, 3).toLowerCase() === m.toLowerCase());
  function soldDateOf(text) {
    const t = String(text || '').replace(/\u00a0/g, ' ');
    for (const mm of t.matchAll(/\bsold\b/gi)) { const r = oneDate(t.slice(mm.index, mm.index + 80)); if (r) return r; }
    return null;
  }
  function oneDate(s) {
    let m = s.match(/sold\s+(?:on\s+)?(?:[A-Z][a-z]{2},?\s+)?([A-Z][a-z]{2,8})\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?/i);
    if (m && monIdx(m[1]) >= 0) return fixYear(monIdx(m[1]), +m[2], m[3] ? +m[3] : 0);
    m = s.match(/sold\s+(?:on\s+)?(?:[A-Z][a-z]{2},?\s+)?(\d{1,2})\s+([A-Z][a-z]{2,8})\.?(?:,?\s+(\d{4}))?/i);
    if (m && monIdx(m[2]) >= 0) return fixYear(monIdx(m[2]), +m[1], m[3] ? +m[3] : 0);
    m = s.match(/sold\s+(?:on\s+)?(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/i);
    if (m) return fixYear(+m[1] - 1, +m[2], +m[3]);
    return null;
  }
  const hasGM4 = typeof GM !== 'undefined' && GM && GM.getValue;
  const get = (k, d) => hasGM4 ? GM.getValue(k, d) : Promise.resolve(GM_getValue(k, d));
  const set = (k, v) => hasGM4 ? GM.setValue(k, v) : Promise.resolve(GM_setValue(k, v));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const num = s => { const m = String(s || '').replace(/,/g, '').match(/\d+(\.\d+)?/); return m ? +m[0] : null; };
  const txt = el => (el && (el.innerText || el.textContent) || '').trim();
  const PENDING_MAX = 15 * 60e3, KEEP = 3 * 3600e3;
  const gmx = (typeof GM !== 'undefined' && GM && GM.xmlHttpRequest) ? GM.xmlHttpRequest.bind(GM) : (typeof GM_xmlhttpRequest !== 'undefined' ? GM_xmlhttpRequest : null);

  // open a tab behind the current one, and close that same tab again (Userscripts closes by id, Tampermonkey through the tab itself)
  const canTab = typeof GM !== 'undefined' && GM && typeof GM.openInTab === 'function';
  const shut = async t => { try { if (t && typeof t.close === 'function') t.close(); else if (t && t.id != null && typeof GM.closeTab === 'function') await GM.closeTab(t.id); } catch (e) { /* already closed */ } };

  /* ---------- fast TCGplayer read (v1.7) ----------
     TCGplayer's own page loads its sales history and listings from two small data feeds. Asking those feeds directly
     gets every condition (NM, LP, MP, HP, DMG) at the same moment in about a second, instead of reloading the page
     five times. If the feeds ever refuse, the old page-by-page read still runs. */
  const API_CONDS = [[1, 'Near Mint'], [2, 'Lightly Played'], [3, 'Moderately Played'], [4, 'Heavily Played'], [5, 'Damaged']];
  const REVERSE_ID = 77; // TCGplayer's number for the Reverse Holofoil printing
  // http(method, url, body) -> parsed JSON. On tcgplayer.com the page's own fetch works (same site, your sign-in comes along);
  // from Card Scan it goes through the userscript manager so no TCGplayer tab is needed at all.
  const pageHttp = async (method, url, body) => {
    const r = await fetch(url, { method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) throw new Error('http' + r.status); return r.json();
  };
  const gmHttp = (method, url, body) => new Promise((res, rej) => gmx({
    method, url, timeout: 15000, data: body ? JSON.stringify(body) : undefined,
    headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
    onload: r => { if (r.status < 200 || r.status >= 300) return rej(new Error('http' + r.status)); try { res(JSON.parse(r.responseText)); } catch (e) { rej(new Error('not data')); } },
    onerror: () => rej(new Error('network')), ontimeout: () => rej(new Error('timeout'))
  }));
  const shortDate = iso => { const d = new Date(iso); return isNaN(d) ? String(iso || '') : (d.getMonth() + 1) + '/' + d.getDate() + '/' + String(d.getFullYear()).slice(2); };
  async function apiSales(http, pid, condId, variant) {
    const out = [];
    // up to 4 pages of 25 per condition (TCGplayer may stop earlier when you're signed out)
    for (let offset = 0, page = 0; page < 4; page++) {
      const j = await http('POST', 'https://mpapi.tcgplayer.com/v2/product/' + pid + '/latestsales',
        { conditions: condId ? [condId] : [], languages: [], variants: variant ? [variant] : [], listingType: 'All', offset, limit: 25, time: Date.now() });
      const rows = (j && j.data) || []; out.push(...rows);
      if (!rows.length || !j.nextPage) break; offset += rows.length;
    }
    return out;
  }
  async function apiListings(http, pid, condName, size, info, printing) {
    const term = { sellerStatus: 'Live', channelId: 0 }; if (condName) term.condition = [condName]; if (printing) term.printing = [printing];
    const j = await http('POST', 'https://mp-search-api.tcgplayer.com/v1/product/' + pid + '/listings', {
      filters: { term, range: { quantity: { gte: 1 } }, exclude: { channelExclusion: 0 } },
      from: 0, size: size || 12, sort: { field: 'price+shipping', order: 'asc' }, context: { shippingCountry: 'US', cart: {} }, aggregations: ['listingType']
    });
    const r0 = j && j.results && j.results[0];
    if (info && r0) info.total = +r0.totalResults || 0;
    return ((r0 && r0.results) || []);
  }
  // Same shape the page reader sends, so Card Scan needs no new parsing: cond = "Lightly Played Holofoil", note = listing title.
  // Sealed products (booster boxes, ETBs, packs…) have one condition, "Unopened": one sales history and one listings list.
  async function fastSealed(http, pid) {
    const t0 = Date.now(), linfo = {};
    const settle = p => p.then(v => ({ ok: true, v }), e => ({ ok: false, e }));
    const [sr, lr, pp, det] = await Promise.all([
      settle(apiSales(http, pid, 0)),
      settle(apiListings(http, pid, 'Unopened', 50, linfo).then(v => v.length ? v : apiListings(http, pid, null, 50, linfo))),
      settle(http('GET', 'https://mpapi.tcgplayer.com/v2/product/' + pid + '/pricepoints')),
      settle(http('GET', 'https://mp-search-api.tcgplayer.com/v2/product/' + pid + '/details'))
    ]);
    if (!sr.ok && !lr.ok) throw (sr.e || new Error('no data'));
    const sales = (sr.ok ? sr.v : []).map(s => ({ date: shortDate(s.orderDate), cond: (s.condition || 'Unopened').trim(), note: s.listingType && !/^(all|normal)$/i.test(s.listingType) ? String(s.listingType).replace(/([a-z])([A-Z])/g, '$1 $2') : '', qty: s.quantity || 1, price: +s.purchasePrice || null, t: Date.parse(s.orderDate) || 0 }))
      .filter(s => s.price).sort((a, b) => b.t - a.t);
    sales.forEach(s => delete s.t);
    const listings = (lr.ok ? lr.v : []).map(l => ({ price: +l.price || null, ship: +(l.shippingPrice != null ? l.shippingPrice : l.sellerShippingPrice) || 0, cond: (l.condition || 'Unopened').trim(), seller: l.sellerName || '', qty: +l.quantity || 1, title: l.customData && l.customData.title || '', direct: !!l.directProduct || !!l.directSeller })).filter(l => l.price);
    const market = pp.ok && Array.isArray(pp.v) && pp.v.length && pp.v[0].marketPrice != null ? +pp.v[0].marketPrice : null;
    const dv = det.ok && det.v ? (det.v.results ? det.v.results[0] : det.v) || {} : {};
    return { productId: String(pid), title: [dv.productName, dv.setName].filter(Boolean).join(' - '), setName: dv.setName || '', sealed: true, market, recent: sales.length ? sales[0].price : null, sales, listings, listingTotal: linfo.total || listings.length, conds: [], missed: !sr.ok || !lr.ok, fast: true, ms: Date.now() - t0 };
  }
  async function fastTcg(http, pid, ptype, sealed) {
    if (sealed) return fastSealed(http, pid);
    const t0 = Date.now();
    // Signed out, TCGplayer sends only the 5 newest sales per condition, all printings mixed. A reverse holo sells far less often than
    // the regular copy, so its sales got pushed out. Ask for them on their own too (rows still say their printing, so nothing is assumed).
    const rev = ptype === 'reverse';
    const settle = p => p.then(v => ({ ok: true, v }), e => ({ ok: false, e }));
    const [all, ...rest] = await Promise.all([
      settle(apiSales(http, pid, 0)),
      ...API_CONDS.map(c => settle(apiSales(http, pid, c[0]))),
      ...API_CONDS.map(c => settle(apiListings(http, pid, c[1], 0, null, rev ? 'Reverse Holofoil' : ''))),
      settle(http('GET', 'https://mpapi.tcgplayer.com/v2/product/' + pid + '/pricepoints')),
      settle(http('GET', 'https://mp-search-api.tcgplayer.com/v2/product/' + pid + '/details')),
      ...(rev ? API_CONDS.map(c => settle(apiSales(http, pid, c[0], REVERSE_ID))) : [])
    ]);
    const salesRes = [all, ...rest.slice(0, 5), ...rest.slice(12)], listRes = rest.slice(5, 10), pp = rest[10], det = rest[11];
    if (!salesRes.some(r => r.ok) && !listRes.some(r => r.ok)) throw (all.e || new Error('no data'));
    const seen = new Set(), sales = [];
    for (const r of salesRes) if (r.ok) for (const s of r.v) {
      const k = [s.orderDate, s.condition, s.variant, s.purchasePrice, s.quantity, s.title].join('|'); if (seen.has(k)) continue; seen.add(k);
      const note = [s.listingType && !/^(all|normal)$/i.test(s.listingType) ? String(s.listingType).replace(/([a-z])([A-Z])/g, '$1 $2') : '', s.title || ''].filter(Boolean).join(' – ');
      sales.push({ date: shortDate(s.orderDate), cond: ((s.condition || '') + ' ' + (s.variant || '')).trim(), note, qty: s.quantity || 1, price: +s.purchasePrice || null, t: Date.parse(s.orderDate) || 0 });
    }
    sales.sort((a, b) => b.t - a.t); sales.forEach(s => delete s.t);
    const listings = [];
    for (const r of listRes) if (r.ok) for (const l of r.v) listings.push({ price: +l.price || null, ship: +(l.shippingPrice != null ? l.shippingPrice : l.sellerShippingPrice) || 0, cond: ((l.condition || '') + ' ' + (l.printing || '')).trim(), seller: l.sellerName || '' });
    let market = null;
    if (pp.ok && Array.isArray(pp.v) && pp.v.length) {
      const want = ptype === 'normal' ? /normal/i : ptype ? /foil|holo/i : null;
      const hit = (want && pp.v.find(x => want.test(x.printingType || ''))) || (pp.v.length === 1 ? pp.v[0] : null);
      if (hit) market = hit.marketPrice != null ? +hit.marketPrice : null;
    }
    const conds = API_CONDS.map((c, i) => salesRes[i + 1].ok ? ['NM', 'LP', 'MP', 'HP', 'DMG'][i] : null).filter(Boolean);
    // which product this was, so Card Scan can show the exact page and warn when it isn't your card
    const dv = det.ok && det.v ? (det.v.results ? det.v.results[0] : det.v) || {} : {};
    const ca = dv.customAttributes || {};
    const info = { productId: String(pid), title: [dv.productName, dv.setName].filter(Boolean).join(' - '), setName: dv.setName || '', number: String(ca.number || dv.number || '').replace(/\s/g, '') };
    return { ...info, market, recent: sales.length ? sales[0].price : null, sales, listings: listings.filter(l => l.price), conds, missed: conds.length < API_CONDS.length || listRes.some(r => !r.ok), fast: true, ms: Date.now() - t0 };
  }

  /* ---------- eBay results page -> rows. Used on the page itself and on a page fetched in the background ---------- */
  // A fetched page isn't drawn, so it has no line breaks: join its pieces with spaces instead, or words run together.
  function flat(el) {
    if (!el) return ''; const out = []; const w = (el.ownerDocument || document).createTreeWalker(el, 4);
    for (let n = w.nextNode(); n; n = w.nextNode()) { const p = n.parentNode && n.parentNode.nodeName; if (p !== 'STYLE' && p !== 'SCRIPT' && n.nodeValue.trim()) out.push(n.nodeValue.trim()); }
    return out.join(' ').replace(/\s+/g, ' ').trim();
  }
  function ebayImg(img, live) {
    if (!img) return ''; const shown = live && (img.currentSrc || img.src) || ''; if (/i\.ebayimg\.com/.test(shown)) return shown;
    const c = [img.getAttribute('data-defer-load'), img.getAttribute('data-src'), img.getAttribute('src'), (img.getAttribute('srcset') || '').split(/\s/)[0]].filter(Boolean);
    const u = c.find(x => /ebayimg\.com/.test(x)) || shown; return u.startsWith('//') ? 'https:' + u : u;
  }
  function ebayItems(doc, live) {
    const T = live ? txt : flat, items = [];
    for (const li of doc.querySelectorAll('li.s-card, li.s-item, ul.srp-results > li')) {
      const t = live ? (li.innerText || '') : flat(li);
      // eBay pads thin results with "Results matching fewer words": those aren't your card, so stop there
      if (/results matching fewer words|fewer words/i.test(t) && !li.querySelector('a[href*="/itm/"]')) break;
      let title = T(li.querySelector('.s-card__title, .s-item__title, [role="heading"]'));
      title = title.replace(/^New Listing\s*/i, '').replace(/Opens in a new window or tab/i, '').trim();
      if (!title || /^Shop on eBay/i.test(title)) continue;
      const pEl = li.querySelector('.s-card__price, .s-item__price');
      const price = num(T(pEl) || (t.match(/\$\s?[\d,]+\.\d{2}/) || [''])[0]);
      if (!price) continue;
      const cap = li.querySelector('.s-card__caption, .s-item__caption, .s-item__title--tagblock, .s-item__ended-date, .s-card__header');
      const date = soldDateOf(cap && T(cap)) || soldDateOf(t);
      const sm = t.match(/\+\s*\$\s?([\d,]+\.\d{2})\s*(shipping|delivery|postage)/i);
      const a = li.querySelector('a[href*="/itm/"]');
      items.push({ title, price, ship: /free (shipping|delivery)/i.test(t) ? 0 : (sm ? num(sm[1]) : 0), date, img: ebayImg(li.querySelector('img'), live), url: a ? a.href.split('?')[0] : '', bo: /best offer accepted/i.test(t), auction: /\d+\s+bids?\b/i.test(t) });
      if (items.length >= 60) break;
    }
    return items;
  }
  /* ---------- one eBay listing page: its photos and sold date ---------- */
  const big = u => String(u || '').replace(/s-l\d+(\.\w+)(\?.*)?$/, 's-l1600$1');
  function photosOf(d) {
    const seen = new Set(), out = [];
    const add = u => { const m = String(u || '').match(/i\.ebayimg\.com\/images\/g\/([A-Za-z0-9_~-]{6,})\//); if (!m || seen.has(m[1])) return; seen.add(m[1]); out.push(big(u.startsWith('//') ? 'https:' + u : u)); };
    // the listing's own gallery only (not "similar items" further down)
    d.querySelectorAll('.ux-image-carousel-item img, .ux-image-carousel img, [data-testid="ux-image-carousel"] img').forEach(i => add(i.getAttribute('data-zoom-src') || i.getAttribute('data-src') || i.getAttribute('src')));
    if (!out.length) { const og = d.querySelector('meta[property="og:image"]'); if (og) add(og.content); }
    return out.slice(0, 12);
  }
  function itmDate(d) {
    const t = (d.body && d.body.textContent || '').replace(/\s+/g, ' ');
    return soldDateOf((t.match(/(?:this listing |item )?sold on[^.]{0,60}/i) || [''])[0]) || soldDateOf((t.match(/\bended:?\s[^|]{0,40}/i) || [''])[0].replace(/ended:?/i, 'sold'));
  }
  // A real human check, not just any page that has the word "captcha" somewhere in its code (most eBay pages do)
  const isCheck = (d, url, status) => status === 403 || status === 429 || /splashui|\/captcha|\/challenge|signin\.ebay/i.test(url || '') ||
    (!isListing(d) && /pardon our interruption|security measure|checking your browser|verify (yourself|you)|robot/i.test(d.title || ''));
  // eBay turned the background request away (its "Sorry, something went wrong" page or a plain refusal): there is no check to do
  const isChallenge = (d, url) => /splashui|\/captcha|\/challenge|signin\.ebay/i.test(url || '') || (!isListing(d) && /pardon our interruption|security measure|checking your browser|verify (yourself|you)|robot/i.test(d.title || ''));
  const isError = d => /error page/i.test(d.title || '');
  // "This item is no longer available" page: the sold listing is one tap further, behind "See original listing"
  function originalLink(d, id) {
    const a = [...d.querySelectorAll('a[href*="/itm/"]')].find(x => /see original listing|view original (item|listing)/i.test(x.textContent || ''));
    return a && a.getAttribute('href').includes(id) ? new URL(a.getAttribute('href'), 'https://www.ebay.com').toString() : '';
  }
  const isListing = d => !!d.querySelector('.ux-image-carousel, .ux-image-carousel-item, [data-testid="ux-image-carousel"]');
  async function savePhotos(url, imgs, date) {
    const c = await get('photos2', {}); c[url] = { imgs, at: Date.now(), date: date || null };
    const ks = Object.keys(c); if (ks.length > 300) ks.sort((a, b) => c[a].at - c[b].at).slice(0, ks.length - 300).forEach(k => delete c[k]);
    await set('photos2', c);
  }

  // the same search with numbers and extra codes dropped, once
  function widerUrl(href) {
    const u = new URL(href); if (u.searchParams.get('ccsRetry')) return '';
    const q = u.searchParams.get('_nkw') || '';
    const looser = q.split(/\s+/).filter(t => t.startsWith('-') || !/[\d()\/]/.test(t)).join(' ');
    if (!looser || looser === q) return '';
    u.searchParams.set('_nkw', looser); u.searchParams.set('ccsRetry', '1'); return u.toString();
  }

  /* ---------- on the Card Scan site ---------- */
  if (location.host === 'chaundoo.github.io') {
    document.documentElement.dataset.ccsHelper = VER;
    const delivered = {};
    // two background reads can finish together: save them one after the other so neither wipes the other
    let saving = Promise.resolve();
    const keep = (key, src, payload) => (saving = saving.catch(() => {}).then(async () => {
      const all = await get('results', {});
      for (const k of Object.keys(all)) if (Date.now() - (all[k].at || 0) > KEEP) delete all[k];
      all[key + '|' + src] = payload; await set('results', all); await set('rev', Date.now()); delivered[key + src] = payload.at;
    }));
    let startRest = null;
    async function deliver(key) {
      if (!key) return;
      const all = await get('results', {});
      for (const src of ['tcg', 'ebaySold', 'ebayList', 'komp']) {
        const r = all[key + '|' + src];
        if (r && delivered[key + src] !== r.at) {
          window.postMessage({ ccs: 'result', key, source: src, payload: r }, location.origin);
          delivered[key + src] = r.at;
          if (src === 'komp' && r.more && r.more.length && startRest) startRest(key, r);
        }
      }
      const rest = all[key + '|kompRest']; if (rest && delivered[key + 'kompRest'] !== rest.at) { delivered[key + 'kompRest'] = rest.at; window.postMessage({ ccs: 'kompRest', key, payload: rest }, location.origin); }
    }
    if (gmx) document.documentElement.dataset.ccsFast = '1';
    window.addEventListener('message', async e => {
      if (e.origin !== location.origin) return;
      const d = e.data || {};
      if (d.ccs === 'fastTcg' && gmx && /^\d+$/.test(String(d.productId || ''))) {
        // background read: no TCGplayer tab opens
        try {
          const out = await fastTcg(gmHttp, d.productId, d.ptype || '', !!d.sealed);
          if (!out.sales.length && !out.listings.length) throw new Error('empty');
          const payload = { ...out, at: Date.now(), via: 'helper', url: /\/product\/\d+/.test(d.url || '') ? d.url : ('https://www.tcgplayer.com/product/' + d.productId) };
          await keep(d.key, 'tcg', payload);
          window.postMessage({ ccs: 'result', key: d.key, source: 'tcg', payload }, location.origin);
        } catch (err) {
          window.postMessage({ ccs: 'fastFail', key: d.key, error: String(err && err.message || err) }, location.origin);
        }
        return;
      }
      if (d.ccs === 'pending') {
        await set('pending_' + d.source, { key: d.key, url: d.url, label: d.label, productId: d.productId, cond: d.cond, num: d.num || '', printing: d.printing || '', ptype: d.ptype || '', grade: d.grade || '', copy: String(d.copy || '').slice(0, 80), alt: String(d.alt || '').slice(0, 80), search: !!d.search, auto: !!d.auto, all: d.all === 'front' ? 'front' : !!d.all, want: d.want && typeof d.want === 'object' ? d.want : null, first: !!d.first, sealed: !!d.sealed, back: !!d.back, chk: d.chk && typeof d.chk === 'object' ? d.chk : null, at: Date.now() });
      } else if (d.ccs === 'poll') {
        Object.keys(delivered).forEach(k => delete delivered[k]);
        lastRev = null; deliver(d.key);
      }
    });
    // Speed: this used to read every saved result (all recent TCGplayer/eBay reads) every 1.5 s for as long as Card Scan was open.
    // Now it checks a tiny "something new was saved" stamp and only reads the results when that stamp or the open card changes.
    let lastRev = null, lastKey = '';
    setInterval(async () => {
      const k = document.documentElement.dataset.ccsKey || ''; if (!k || document.hidden) return;
      const rev = await get('rev', 0); if (rev === lastRev && k === lastKey) return;
      lastRev = rev; lastKey = k; deliver(k);
    }, 1500);

    /* eBay read in a background tab (v1.13): opens the one results page you asked for as a real Safari tab behind this one. The part of the
       helper that runs on eBay reads it and saves the sales; then that tab is closed. If eBay refuses or wants a human check it stops there. */
    if (canTab) {
      document.documentElement.dataset.ccsEbay = 'tab';
      const tabs = {}; let line = Promise.resolve();
      const fail = (d, error) => window.postMessage({ ccs: 'ebayFail', key: d.key, source: d.source, error }, location.origin);
      const drop = async id => { const t = tabs[id]; delete tabs[id]; await shut(t); };
      async function readInTab(d) {
        const id = d.key + '|' + d.source, at = Date.now(); await drop(id);
        await set('ebTab_' + d.source, null);
        await set('pending_' + d.source, { key: d.key, url: d.url, label: d.label || '', source: d.source, bg: true, at });
        try { tabs[id] = await GM.openInTab(d.url, true) || {}; } catch (e) { fail(d, 'notab'); return; }
        await watch(d, id, at, tabs[id], false);
      }
      async function watch(d, id, at, mine, late) {
        while (tabs[id] === mine) {
          await sleep(late ? 1500 : 500);
          if (late && Date.now() - at > PENDING_MAX) { delete tabs[id]; return; }
          if (document.hidden) continue; // you're looking at another tab, maybe that one: leave it be until you're back
          if (tabs[id] !== mine) return; // you opened it in front instead
          const got = (await get('results', {}))[id];
          if (got && got.at >= at) { delivered[id.replace('|' + d.source, '') + d.source] = got.at; window.postMessage({ ccs: 'result', key: d.key, source: d.source, payload: got }, location.origin); await drop(id); return; }
          const st = await get('ebTab_' + d.source, null), age = Date.now() - at, s = st && st.at >= at ? st.state : '';
          if (s === 'check' || s === 'error' || s === 'empty') { if (!late) fail(d, s); await drop(id); return; }
          // no answer: Safari may be holding the tab until you look at it, or eBay sent it to a check. Leave it open; a late answer still arrives
          if (!late && age > (s ? 30e3 : 12e3)) { fail(d, 'slow'); watch(d, id, at, mine, true); return; }
        }
      }
      window.addEventListener('message', e => {
        if (e.origin !== location.origin) return; const d = e.data || {};
        if (!/^ebay(Sold|List)$/.test(d.source || '')) return;
        if (d.ccs === 'pending') { drop(d.key + '|' + d.source); return; } // opening it in front: the one behind isn't needed
        if (d.ccs !== 'fastEbay' || !/^https:\/\/www\.ebay\.com\/sch\//.test(d.url || '')) return;
        line = line.catch(() => {}).then(() => readInTab(d)); // one eBay tab at a time
      });
    }

    /* the other companies and grades of a slab you just read on Komp (v1.26): the same card page once more, in a tab behind this one, so you
       can look at your own grade meanwhile. One tab per read you asked for, and it's closed when it's done or doesn't answer. */
    if (canTab) {
      let mine = null;
      startRest = async (key, r) => {
        if (Date.now() - r.at > 5 * 60e3 || !/^https:\/\/app\.komptcg\.com\/card-results/.test(r.url || '')) return;
        const did = await get('kompRestFor', null); if (did && did.key === key && did.at === r.at) return; await set('kompRestFor', { key, at: r.at });
        const at = Date.now(), tell = state => window.postMessage({ ccs: 'kompRest', key, state }, location.origin);
        if (mine) { const t = mine; mine = null; await shut(t); }
        await set('pending_kompRest', { key, num: r.num || '', list: r.more, at, taken: false }); let t; tell('reading');
        try { t = mine = await GM.openInTab(r.url, true) || {}; } catch (e) { tell('failed'); return; }
        let seenAt = 0, heard = at;
        while (mine === t) { await sleep(700); const got = (await get('results', {}))[key + '|kompRest'];
          if (got && got.at >= at && got.at !== seenAt) { seenAt = heard = got.at; delivered[key + 'kompRest'] = got.at; window.postMessage({ ccs: 'kompRest', key, payload: got }, location.origin); if (got.done) break; }
          if (Date.now() - heard > 45e3) { tell('failed'); break; } } // Safari may be holding the tab
        if (mine === t) { mine = null; await set('pending_kompRest', null); await shut(t); }
      };
    }

    /* photos for the sold slideshow: Card Scan asks for one listing at a time (the one on screen and the next).
       One page at a time with a pause between, newest ask first, kept for 7 days, stops if eBay asks for a human check. */
    if (gmx) {
      document.documentElement.dataset.ccsPhotos = '1';
      const queue = []; let busy = false, pauseUntil = 0, misses = 0, okSeen = 0, why = 'refused';
      // a refusal is remembered even if Card Scan is reloaded, so it really does wait
      const ready = get('photoPause', null).then(p => { if (p && p.until > Date.now()) { pauseUntil = p.until; misses = p.misses; why = p.why || why; okSeen = p.at || 0; } });
      const reply = (url, imgs, error, date) => window.postMessage({ ccs: 'photosResult', url, imgs: imgs || [], error: error || '', date: date || null }, location.origin);
      const page = url => new Promise((res, rej) => gmx({ method: 'GET', url, timeout: 20000, headers: { Accept: 'text/html' }, onload: r => res(r), onerror: () => rej(new Error('network')), ontimeout: () => rej(new Error('timeout')) }));
      async function pump() {
        if (busy) return; busy = true;
        try {
          while (queue.length) {
            const url = queue.shift();
            const cache = await get('photos2', {}); const hit = cache[url];
            if (hit && 'date' in hit && Date.now() - hit.at < 7 * 864e5) { reply(url, hit.imgs, '', hit.date); continue; }
            if (Date.now() < pauseUntil) { reply(url, null, misses > 1 ? 'blocked' : why); continue; }
            // ?nordt=true stops eBay from redirecting a sold listing to a similar one that's still for sale
            let r; try { r = await page(url + '?nordt=true&orig_cvip=true'); } catch (e) { reply(url, null, 'network'); await sleep(1500); continue; }
            const id = url.match(/\/itm\/(\d+)/)[1], parse = x => new DOMParser().parseFromString(x.responseText || '', 'text/html');
            let pd = parse(r);
            const stop = () => { why = isChallenge(pd, r.finalUrl) ? 'check' : 'refused'; // after you've passed a check and it still refuses, asking again soon won't help: wait longer
              misses++; pauseUntil = Date.now() + (misses > 1 ? 60 : 15) * 60e3; set('photoPause', { until: pauseUntil, misses, why, at: Date.now() }); reply(url, null, misses > 1 ? 'blocked' : why); queue.length = 0; };
            if (isCheck(pd, r.finalUrl, r.status)) { stop(); break; }
            if (r.status >= 400 || isError(pd)) { reply(url, null, 'http' + r.status); await sleep(1500); continue; }
            const orig = !isListing(pd) && originalLink(pd, id);
            if (orig) {
              await sleep(700); try { r = await page(orig); } catch (e) { reply(url, null, 'network'); continue; }
              pd = parse(r); if (isCheck(pd, r.finalUrl, r.status)) { stop(); break; }
            }
            // make sure the page is this listing and not another one eBay swapped in
            const canon = (pd.querySelector('link[rel="canonical"]') || {}).href || '';
            const ogu = (pd.querySelector('meta[property="og:url"]') || {}).content || '';
            const same = isListing(pd) && [r.finalUrl || '', canon, ogu].some(x => x.includes(id)) && !(/\/itm\//.test(canon) && !canon.includes(id));
            if (!same) { reply(url, null, 'moved'); await sleep(600); continue; }
            const imgs = photosOf(pd), date = itmDate(pd);
            if (misses) set('photoPause', null); misses = 0; await savePhotos(url, imgs, date); reply(url, imgs, '', date);
            await sleep(500 + Math.random() * 400); // still one page at a time, gentle on eBay
          }
        } finally { busy = false; }
      }
      window.addEventListener('message', e => {
        if (e.origin !== location.origin) return; const d = e.data || {};
        // you tapped Open on eBay: remember which sale, so the helper knows to read that page
        if (d.ccs === 'openItm' && /^https:\/\/www\.ebay\.com\/itm\/\d+$/.test(d.url || '')) {
          const at = Date.now(); set('pendingItm', { url: d.url, next: [], at });
          // the sales after it that still need photos, so the eBay page can offer "Next sale"
          (async () => { const c = await get('photos2', {}); const next = (Array.isArray(d.next) ? d.next : []).filter(u => /^https:\/\/www\.ebay\.com\/itm\/\d+$/.test(u) && u !== d.url && !c[u]).slice(0, 40);
            const p = await get('pendingItm', null); if (p && p.at === at) await set('pendingItm', { ...p, next }); })();
          return;
        }
        if (d.ccs !== 'photos' || !/^https:\/\/www\.ebay\.com\/itm\/\d+$/.test(d.url || '')) return;
        (async () => {
          // photos fetched before answer at once, no eBay page visit
          const hit = (await get('photos2', {}))[d.url];
          if (hit && 'date' in hit && Date.now() - hit.at < 7 * 864e5) { reply(d.url, hit.imgs, '', hit.date); return; }
          if (d.cacheOnly) return; // only asking whether these photos are already here
          // an eBay page opened fine in its own tab since the last refusal: worth trying the background again, once
          await ready; const ok = await get('ebayOk', 0); if (ok > okSeen) { okSeen = ok; if (misses < 2) pauseUntil = 0; }
          const i = queue.indexOf(d.url); if (i >= 0) queue.splice(i, 1);
          // the sale on screen goes first, then the ones right after it; ones you swiped past are dropped
          if ((d.ahead || 0) <= 0) queue.unshift(d.url); else queue.push(d.url);
          if (queue.length > 4) queue.length = 4;
          pump();
        })();
      });
    }
    return;
  }

  /* ---------- a sale you opened from the slideshow: read its photos and sold date, send them back ---------- */
  if (location.host === 'www.ebay.com' && location.pathname.startsWith('/itm/')) {
    (async () => {
      const p = await get('pendingItm', null); if (!p || Date.now() - p.at > PENDING_MAX) return; // your own eBay browsing is left alone
      const id = p.url.match(/\/itm\/(\d+)/)[1];
      const el = document.createElement('div');
      el.style.cssText = 'position:fixed;left:12px;right:12px;bottom:calc(env(safe-area-inset-bottom,0px) + 84px);z-index:2147483647;background:#1b2540;color:#fff;font:600 14px/1.35 system-ui,-apple-system,sans-serif;border-radius:12px;padding:11px 14px;box-shadow:0 8px 24px rgba(0,0,0,.35);max-width:420px;margin:auto';
      const say = t => { el.textContent = t; if (!el.isConnected) document.body.appendChild(el); }; el.onclick = () => el.remove();
      // finished with this sale: a button for the next one, so you can collect several without going back in between. One page per tap.
      const end = async t => {
        say(t); const q = await get('pendingItm', null); const next = (q && q.next) || []; if (!next.length) return;
        const b = document.createElement('button'); b.textContent = 'Next sale \u203a  (' + next.length + ' left)';
        b.style.cssText = 'display:block;width:100%;margin-top:9px;border:0;border-radius:9px;padding:11px;background:#e3a800;color:#1b1400;font:700 15px system-ui,-apple-system,sans-serif';
        b.onclick = async e => { e.stopPropagation(); if (b.disabled) return; b.disabled = true; b.textContent = 'Opening\u2026'; await set('pendingItm', { url: next[0], next: next.slice(1), at: Date.now() }); location.href = next[0] + '?nordt=true&orig_cvip=true&ul_noapp=1#ul_noapp'; };
        b.disabled = true; b.style.opacity = '.5'; setTimeout(() => { b.disabled = false; b.style.opacity = '1'; }, 4000); // a breather between pages
        el.appendChild(b);
      };
      const once = k => { try { const x = 'ccs.' + k + id; if (sessionStorage.getItem(x)) return false; sessionStorage.setItem(x, '1'); return true; } catch (e) { return false; } };
      if (isError(document)) { say('eBay is refusing pages right now. Give it a while before you try again. Photos you already collected are saved.'); return; }
      if (isCheck(document, location.href, 200)) { say('Finish eBay\'s check. I\'ll read the photos right after.'); return; }
      await set('ebayOk', Date.now());
      const wait = async ms => { const t = Date.now(); while (Date.now() - t < ms) { if (isListing(document)) return true; if (originalLink(document, id)) return false; await sleep(250); } return isListing(document); };
      if (!(await wait(8000))) {
        const o = originalLink(document, id);
        if (o && once('o')) { say('Opening the original listing…'); location.href = o; return; }
        await end('This page has no photos of that sale. Go back to CCS: other sales can load again.'); return;
      }
      const canon = (document.querySelector('link[rel="canonical"]') || {}).href || '';
      if (!location.pathname.includes(id) || (/\/itm\//.test(canon) && !canon.includes(id))) { await end('eBay opened a different listing, so I didn\'t use its photos.'); return; }
      await sleep(400); const imgs = photosOf(document);
      if (!imgs.length) { await end('Couldn\'t find photos on this page.'); return; }
      await savePhotos(p.url, imgs, itmDate(document)); await set('ebayOk', Date.now());
      await end(imgs.length + ' photo' + (imgs.length === 1 ? '' : 's') + ' sent to CCS \u2713');
    })();
    return;
  }

  /* ---------- Komp: one slab page per tap in Card Scan. It reads that page once (by itself when you asked Card Scan to read, or with the button) and
     never loads other cards. Card Scan does the sorting out, this just hands over the page's text. ---------- */
  if (location.host === 'app.komptcg.com') {
    (async () => {
      // opened behind Card Scan to read the other grades of the slab you just read. A Komp tab you're looking at is never taken for it
      const rest = document.hidden ? await get('pending_kompRest', null) : null, behind = !!(rest && !rest.taken && Date.now() - rest.at < 90e3 && location.pathname.startsWith('/card-results'));
      if (behind) await set('pending_kompRest', { ...rest, taken: true });
      const p = behind ? { ...rest, grade: '', copy: '', label: '' } : await get('pending_komp', null); if (!p || Date.now() - p.at > PENDING_MAX) return; // your own Komp browsing is left alone
      const el = document.createElement('div');
      el.style.cssText = 'position:fixed;right:12px;bottom:calc(env(safe-area-inset-bottom,0px) + 96px);z-index:2147483647;background:#1b2540;color:#fff;font:600 14px/1.35 system-ui,-apple-system,sans-serif;border-radius:12px;padding:10px 12px;box-shadow:0 8px 24px rgba(0,0,0,.45);max-width:250px;border:1px solid #3a4a78';
      el.innerHTML = '<div data-s></div><div style="display:flex;gap:6px;margin-top:8px"><button data-go style="flex:1;border:0;border-radius:8px;padding:9px 10px;background:#e3a800;color:#1b1400;font:700 14px system-ui">Read this page</button><button data-x aria-label="Close" style="border:0;border-radius:8px;padding:9px 11px;background:#2c3a63;color:#fff;font:700 14px system-ui">\u00d7</button></div>';
      const say = t => { el.querySelector('[data-s]').textContent = t; }, go = el.querySelector('[data-go]');
      document.body.appendChild(el); el.querySelector('[data-x]').onclick = () => el.remove();
      // on a slab's page the button reads it; anywhere else on Komp it copies the cert again for Komp's search
      const onCard = () => location.pathname.startsWith('/card-results'); let was = null;
      // types your card into Komp's own search box, once per tap in Card Scan. You pick the result; nothing is read here
      const seen = e => { const r = e.getBoundingClientRect(); return r.width > 20 && r.height > 8 && getComputedStyle(e).visibility !== 'hidden' && !el.contains(e); };
      const findBox = () => [...document.querySelectorAll('input, textarea')].find(i => seen(i) && !i.disabled && !/email|password|tel|number|checkbox|radio|file/i.test(i.type) &&
        (i.type === 'search' || /^(searchbox|combobox)$/.test(i.getAttribute('role') || '') || /search|cert|card/i.test([i.placeholder, i.getAttribute('aria-label'), i.name, i.id].join(' '))));
      const findOpener = () => [...document.querySelectorAll('button, a, [role="button"], [role="tab"], [role="link"]')].find(b => seen(b) && /^search\b/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()) && (b.innerText || '').length < 30);
      let busy = false, last = '';
      // Komp's search box starts on "Cert #"; the switch beside it has to say Card before words work
      const texts = re => [...document.querySelectorAll('body *')].filter(e => !el.contains(e) && !/^(SCRIPT|STYLE|OPTION)$/.test(e.tagName) && re.test((e.textContent || '').trim()) && ![...e.children].some(c => re.test((c.textContent || '').trim())) && e.getBoundingClientRect().width > 0);
      const CERT = /^cert\s*(#|no\.?|number)?$/i, CARD = /^(by )?cards?( ?(name|search|#))?$/i;
      async function cardMode() {
        const sel = [...document.querySelectorAll('select')].find(x => seen(x) && [...x.options].some(o => CERT.test(o.text.trim())));
        if (sel) { const o = [...sel.options].find(x => CARD.test(x.text.trim())); if (!o) return false; if (sel.value !== o.value) { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, o.value); sel.dispatchEvent(new Event('change', { bubbles: true })); await sleep(300); } return true; }
        const box = findBox(); if (!box) return false; const near = e => { const a = e.getBoundingClientRect(), b = box.getBoundingClientRect(); return Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2) < 30; };
        const sw = texts(CERT).find(near); if (!sw) return true; // not on Cert: nothing to switch
        const before = new Set(texts(CARD)); sw.click();
        for (let i = 0; i < 12; i++) { await sleep(150);
          if (!texts(CERT).some(near)) return true; // it simply flipped over
          const opt = texts(CARD).find(e => !before.has(e)); if (opt) { opt.click(); await sleep(400); return !texts(CERT).some(near); } }
        return false;
      }
      const idle = t => { say(t); const canAlt = p.alt && last === p.copy && p.alt !== p.copy; go.dataset.do = canAlt ? 'alt' : last ? 'again' : 'copy'; go.textContent = canAlt ? 'Try without the grade' : last ? 'Search again' : 'Copy again'; };
      async function search(words) {
        if (busy) return; busy = true; say('Searching Komp for ' + words + '\u2026');
        try {
          let box = null, opened = false;
          for (let i = 0; i < 50 && !box; i++) { box = findBox(); if (!box && !opened && i > 8) { const o = findOpener(); if (o) { opened = true; o.click(); } } if (!box) await sleep(160); }
          if (!box) { idle('Paste ' + p.copy + ' into Komp\'s search, then open your card.'); return; }
          if (!(await cardMode())) { idle('Switch Cert # to Card beside Komp\'s search, then tap Search again.'); last = p.copy; go.dataset.do = 'again'; go.textContent = 'Search again'; return; }
          box = findBox() || box; box.focus(); const proto = box.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(box, words);
          box.dispatchEvent(new Event('input', { bubbles: true })); box.dispatchEvent(new Event('change', { bubbles: true })); await sleep(200);
          if (box.form && box.form.requestSubmit) box.form.requestSubmit();
          else for (const type of ['keydown', 'keypress', 'keyup']) box.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          last = words; if (onCard()) return;
          say('Looking for your card in the results\u2026');
          for (let i = 0; i < 40; i++) { await sleep(160); if (onCard()) return; if (tiles().length) break;
            // Komp found nothing with the grade in it: try once with just the card
            if (words === p.copy && p.alt && p.alt !== p.copy && texts(/^(no (cards?|results?|matches|matching cards?)\b.{0,60}|nothing found.{0,60}|0 results)$/i).length) { busy = false; return search(p.alt); } }
          await sleep(300); await pick();
        } finally { busy = false; }
      }
      /* ---------- which result is your card? Compares what each result says (name, number, year and set, language) with the card you had open ---------- */
      const LINE = /#\s*[A-Z0-9][A-Z0-9\/-]*\s*[\u00b7\u2022]\s*[\d.,]+\s*k?\s*sales?/gi;
      function tiles() {
        const out = []; for (const e of document.querySelectorAll('body *')) { if (e.childElementCount > 3 || el.contains(e)) continue; const t = e.textContent || ''; if (t.length > 50 || t.trim().search(LINE) !== 0) continue;
          if ([...e.children].some(c => (c.textContent || '').trim().search(LINE) === 0)) continue;
          let r = e; while (r.parentElement && r.parentElement !== document.body && ((r.parentElement.textContent || '').match(LINE) || []).length === 1 && !r.parentElement.querySelector('input') && r.parentElement.getBoundingClientRect().height < 700) r = r.parentElement;
          out.push({ e, r }); }
        return out; }
      const JUNK = /\b(HOLO(GRAPHIC|FOIL)?|REV(ERSE)?|FOIL|1ST|EDITION|FULL|ART|FA|SPECIAL|ILLUSTRATION|RARE|SECRET|UNLIMITED|SHADOWLESS|POKEMON|GOLD|STAR)\b/g;
      const words = v => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[\u2018\u2019']S\b/g, 'S').replace(/[^A-Z0-9]+/g, ' ').replace(JUNK, ' ').split(' ').filter(Boolean);
      const KIND = new Set(['EX', 'GX', 'V', 'VMAX', 'VSTAR', 'BREAK', 'PRIME', 'LEGEND', 'MEGA', 'M', 'DARK', 'LIGHT', 'SHINING', 'RADIANT', 'LV', 'X', 'SP', 'G', 'GL', 'C']);
      // versions that are a different card to a buyer: a result naming one you don't have is never picked for you
      const VARIANT = /\b(STAFF|PRE-?RELEASE|STAMP(ED)?|COSMOS|CRACKED ICE|ERROR|MISCUT|JUMBO|LEAGUE|CHAMPIONSHIPS?|WORLDS?|BUILD-A-BEAR|WINNER|MASTER ?BALL|POKE ?BALL|TOYS ?R ?US|E-?LEAGUE)\b/g;
      const TONGUE = [['ja', /\b(JAPANESE|JPN)\b/], ['de', /\b(GERMAN|DEUTSCH)\b/], ['fr', /\b(FRENCH|FRANCAIS)\b/], ['it', /\bITALIAN\b/], ['es', /\bSPANISH\b/], ['pt', /\bPORTUGUESE\b/], ['ko', /\bKOREAN\b/], ['zh', /\b(CHINESE|S-?CHN|T-?CHN)\b/], ['nl', /\bDUTCH\b/], ['pl', /\bPOLISH\b/], ['ru', /\bRUSSIAN\b/], ['th', /\bTHAI\b/], ['id', /\bINDONESIAN\b/]];
      // the little language badge on a result's picture
      const FLAG = { EN: 'en', JP: 'ja', JPN: 'ja', DE: 'de', FR: 'fr', IT: 'it', ES: 'es', PT: 'pt', KR: 'ko', KO: 'ko', CN: 'zh', ZH: 'zh', TW: 'zh', NL: 'nl', PL: 'pl', RU: 'ru', TH: 'th', ID: 'id' };
      const salesOf = t => { const m = (t.e.textContent || '').match(/([\d.,]+)\s*(k?)\s*sales?/i); return m ? parseFloat(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1) : 0; };
      function judge(t, w) {
        const all = (t.r.innerText || t.r.textContent || '').toUpperCase(), lines = all.split('\n').map(x => x.trim()).filter(Boolean);
        const no = ((t.e.textContent || '').match(/#\s*([A-Z0-9][A-Z0-9\/-]*)/i) || [])[1] || ''; if (plain(no) !== plain(w.num)) return null;
        // the badge on the picture. A PSA copy always counts: its page's Grade menu leads to the other companies and grades. Any other company's is out
        const gb = lines.map(x => x.match(/^(PSA|BGS|CGC|TAG|SGC|ACE)\s*(\d+(?:\.5)?)\b/)).find(Boolean), gw = String(p.grade || '').toUpperCase().match(/^([A-Z]+)\s*(\d+(?:\.5)?)/);
        if (gb && gw && gb[1] !== gw[1] && gb[1] !== 'PSA') return null; const co = gb ? gb[1] : '', offGrade = !!(gb && gw && gb[1] === gw[1] && gb[2] !== gw[2]);
        const info = lines.filter(x => !/^(PSA|BGS|CGC|TAG|SGC|ACE)\s*[\d.]+/.test(x) && !FLAG[x] && !/^(K\. ?VALUE.*|\$.*|#.*)$/.test(x));
        const set = info.find(x => /^(19|20)\d\d\b/.test(x)) || '', name = info.find(x => x !== set) || '';
        const mine = words(w.name), his = words(name), miss = mine.filter(x => !his.includes(x)), setWords = new Set([...words(set), ...words(w.set), 'DELTA', 'SPECIES', 'R'].filter(x => !KIND.has(x))),
          more = his.filter(x => !mine.includes(x) && !setWords.has(x)); // Komp often repeats the set in the name
        let sc = 0, clash = false; if (miss.length) { if (miss.length === mine.length) return null; clash = true; sc -= 3; } else sc += 3;
        if (more.length) { sc -= 1; if (more.some(x => KIND.has(x)) || more.length > 1 || /&/.test(name) !== /&/.test(w.name)) { clash = true; sc -= 2; } }
        const about = name + ' ' + set, tongue = FLAG[lines.find(x => FLAG[x])] || (TONGUE.find(x => x[1].test(about)) || ['en'])[0]; if (tongue !== (w.lang || 'en')) { clash = true; sc -= 5; }
        const tag = String(w.tag || '').toUpperCase(), odd = (about.match(VARIANT) || []).filter(x => !tag.includes(x) && !words(w.set).includes(x)); if (odd.length) { clash = true; sc -= 3; }
        if (w.special && !words(tag).some(x => x.length > 3 && about.includes(x))) { clash = true; sc -= 2; } // you have a stamped one, this doesn't say it is
        const yr = +(set.match(/^\d{4}/) || [0])[0]; let backed = false, setHit = false;
        if (yr && w.lo) { if (yr >= w.lo && yr <= w.hi) { sc += 2; backed = true; } else { sc -= 3; clash = true; } }
        const sw = words(w.set).filter(x => x.length > 2 && !/^(THE|AND|PROMOS?|BLACK|BASE|SET)$/.test(x)); if (sw.length && sw.every(x => set.includes(x))) { sc += 3; backed = setHit = true; }
        const rev = /\bREV/.test(name + ' ' + set), first = /1ST ED/.test(all); if (rev !== !!w.rev) sc -= 6; if (first !== !!w.first) sc -= 6;
        // Komp lists the same card more than once: the real entry has the sales, the copies have one or two
        const sales = salesOf(t); sc += sales >= 25 ? 2 : sales >= 5 ? 1 : sales <= 2 ? -1 : 0; if (offGrade) sc -= 1; if (co && co !== 'PSA') sc -= 1; // the PSA copy first
        return { t, sc, sales, setHit, co, ver: [rev, first, tongue, odd.join()].join('|'), sure: !clash && backed && rev === !!w.rev && first === !!w.first, id: [name, set, plain(no), gb ? gb[0] : ''].join('|'), label: name + ' #' + no };
      }
      let picked = '', chosen = '', landed = 0;
      const mark = (c, on) => { c.t.r.style.outline = on ? '3px solid #e3a800' : ''; c.t.r.style.outlineOffset = on ? '-3px' : ''; };
      // fades the copies and the cards that can't be yours. They still work if you tap them
      let faded = [];
      const unfade = () => { faded.forEach(e => { e.style.opacity = ''; }); faded = []; };
      function fade() {
        unfade(); const w = p.want; if (!w || !w.num || !last || onCard()) return; const b = findBox(); if (b && b.value.trim() !== last) return; // you searched something else
        const J = tiles().map(t => ({ t, j: judge(t, w) })), good = J.filter(x => x.j && x.j.sc >= 4); if (!good.length) return;
        for (const { t, j } of J) if (!j || j.sc < 0 || (j.sales <= 2 && good.some(g => g.j !== j && g.j.ver === j.ver && g.j.sales >= 10 * Math.max(1, j.sales)))) { t.r.style.opacity = '.3'; faded.push(t.r); }
      }
      // clear winner: well ahead, or the same card listed twice and this is the entry with nearly all the sales
      const clear = best => best.length && best[0].sure && best.slice(1).every(x => best[0].sc - x.sc >= 2 || (x.co !== best[0].co && x.ver === best[0].ver) || (best[0].setHit && x.setHit && x.sure && best[0].sales >= 5 * Math.max(1, x.sales)));
      async function pick() {
        const w = p.want; if (!w || !w.num || picked === last) return idle('Searched for ' + last + '. Tap your card, then Read.');
        picked = last; // once per search: if you come back to the list, it won't jump in again
        let box = null, found = new Map(), near = null; // near: the closest so far, in case the exact one never shows up
        for (let step = 0; step < 9; step++) {
          if (onCard()) return; const T = tiles(); if (!T.length) break; found = new Map();
          for (const t of T) { const j = judge(t, w); if (j && (!found.has(j.id) || found.get(j.id).sc < j.sc)) found.set(j.id, j); }
          const best = [...found.values()].sort((a, b) => b.sc - a.sc || b.sales - a.sales);
          if (clear(best)) { const b = best[0]; chosen = b.label; mark(b, true); b.t.r.scrollIntoView({ block: 'center' }); say('Found ' + b.label + '. Opening it\u2026'); await sleep(150); b.t.e.click();
            for (let i = 0; i < 15 && !onCard(); i++) await sleep(200); if (!onCard()) { busy = false; idle('Found it: ' + b.label + ' (outlined). Tap it, then Read.'); } return; }
          if (best.length && best[0].sc >= 2 && (!near || best[0].sc > near.sc)) near = { sc: best[0].sc, y: box ? box.scrollTop : 0, step };
          if (near && step - near.step >= 3) break;
          // not on screen yet: scroll the list down a bit, like you would
          if (!box) { box = T[0].r.parentElement; while (box && !(box.scrollHeight > box.clientHeight + 60 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement; box = box || document.scrollingElement; }
          say('Looking for #' + w.num + ' further down\u2026'); const y = box.scrollTop; box.scrollTop = y + Math.max(300, box.clientHeight * .85); await sleep(800); if (box.scrollTop <= y + 5) { await sleep(700); box.scrollTop = y + box.clientHeight; await sleep(400); if (box.scrollTop <= y + 5) break; }
        }
        if (onCard()) return;
        if (near) { if (box) { box.scrollTop = near.y; await sleep(700); }
          const best = tiles().map(t => judge(t, w)).filter(Boolean).sort((a, b) => b.sc - a.sc || b.sales - a.sales), good = best.filter(x => x.sc >= 2 && x.sc >= best[0].sc - 1);
          if (good.length) { good.forEach(x => mark(x, true)); good[0].t.r.scrollIntoView({ block: 'center' }); busy = false; idle((good.length === 1 ? 'This looks closest (outlined)' : good.length + ' could be yours (outlined)') + '. Tap the right one, then Read.'); return; } }
        if (box) box.scrollTop = 0; busy = false; idle('Couldn\'t spot #' + w.num + ' in these results. Tap your card if you see it.');
      }
      // sit low on pages without Komp's bottom menu, above the menu where there is one
      const place = () => { const m = [...document.querySelectorAll('a, button, div, span')].some(e => !e.childElementCount && e.textContent === 'Analytics' && e.getBoundingClientRect().top > innerHeight * .75); el.style.bottom = 'calc(env(safe-area-inset-bottom,0px) + ' + (m ? 96 : 12) + 'px)'; };
      let ticks = 0, reading = false, more4 = false; // more4: still going through the other grades
      /* ---------- the Grade menu on a card's page. You asked for one grade: the page has to show that grade, with its own sales, before anything is read ---------- */
      const squash = v => String(v || '').replace(/\s+/g, ' ').trim(), body = () => document.body.innerText || '';
      const GR = '(?:PSA|BGS|CGC|TAG|SGC|ACE)\\s*\\d+(?:\\.5)?', ISG = new RegExp('^' + GR + '\\b.{0,20}$', 'i');
      // the box that shows the page's grade: the first grade written beside the word "Grade". Read off the page itself, since its plain text can run together or repeat further down
      let gbox = null;
      function gradeBox() { if (!(gbox && gbox.isConnected && ISG.test(squash(gbox.textContent)) && seen(gbox))) gbox = findGradeBox(); return gbox; }
      function findGradeBox() {
        const has = new RegExp(GR, 'i'), fits = e => ISG.test(squash(e.textContent));
        for (const lab of texts(/^grade:?$/i).filter(e => e.getBoundingClientRect().height > 0)) { let b = lab; for (let i = 0; i < 5 && b.parentElement && b.parentElement !== document.body && !has.test(b.textContent); i++) b = b.parentElement;
          const v = [...b.querySelectorAll('*')].find(e => fits(e) && ![...e.children].some(fits)); if (v) return v; }
        return texts(new RegExp('^grade:?\\s*' + GR + '\\b.{0,20}$', 'i')).find(seen) || null; }
      // "CGC 10 Pristine" or "BGS 10 Black Label" isn't a plain 10
      function gradeOn() { const b = gradeBox(), full = body(), end = full.lastIndexOf('Previous Sales'), t = b ? squash(b.textContent) : full.slice(Math.max(0, full.lastIndexOf('Card Name', end < 0 ? undefined : end)), end < 0 ? undefined : end);
        const m = t.match(new RegExp((b ? '' : 'Grade\\s*') + '(PSA|BGS|CGC|TAG|SGC|ACE)\\s*(\\d+(?:\\.5)?)([^\\n]*)', 'i')); return m ? m[1].toUpperCase() + ' ' + m[2] + (/pristine|black|perfect/i.test(m[3]) ? ' ' + squash(m[3]) : '') : ''; }
      function salesOn() { const t = body(), k = t.lastIndexOf('Previous Sales'), u = k < 0 ? '' : t.slice(k), n = (u.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || []).length;
        return { n, sig: n ? (u.match(/\$\s?[\d,.]+|\d{1,2}\/\d{1,2}\/\d{4}/g) || []).slice(0, 12).join(' ') : /No Recent Sales/i.test(t) ? 'none' : '' }; }
      // the first sales seen under each grade: the menu can change before the sales do, and the old grade's sales must never pass for the new one's
      const seenSales = {}, note = () => { if (switching) return; const g = gradeOn(), s = salesOn(); if (g && s.sig && !(g in seenSales)) seenSales[g] = s.sig; };
      const stale = want => { const s = salesOn().sig; return s !== 'none' && Object.keys(seenSales).some(g => g !== want && seenSales[g] === s); };
      // waits until the page has a grade and its sales have stopped changing. want: only that grade will do
      async function settle(want, tries) {
        let was = ''; for (let i = 0; i < tries && el.isConnected; i++) { await sleep(150); const g = gradeOn(), s = salesOn();
          if (!g || !s.sig || (want && (g !== want || stale(want)))) { was = ''; continue; }
          if (want && s.sig === 'none' && i < 20) continue; // it can say so for a moment while the sales load
          if (was === g + s.sig) { seenSales[g] = s.sig; return s; } was = g + s.sig; }
        return null; }
      const tap = e => { const r = e.getBoundingClientRect(), o = { bubbles: true, cancelable: true, composed: true, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
        for (const [t, b] of [['pointerdown', 1], ['mousedown', 1], ['pointerup', 0], ['mouseup', 0]]) e.dispatchEvent(new (t[0] === 'p' && window.PointerEvent ? PointerEvent : MouseEvent)(t, { ...o, buttons: b, ...(t[0] === 'p' ? { pointerId: 1, isPrimary: true, pointerType: 'mouse' } : {}) }));
        e.click(); };
      const ALLG = /^all graders\b.{0,20}$/i, COUNT = '((\\s*[\u00b7\u2022]\\s*|\\s+)[\\d.,]+k?\\s*sales?|\\s*\\([\\d.,]+k?(\\s*sales?)?\\))?\\s*[\u203a>]?$'; // the number of sales has to stand apart, or "PSA 10" would pass for PSA 1
      const menuOpen = () => texts(ALLG).some(seen);
      let switching = false, byHand = false;
      // opens Komp's Grade menu, finds your company and grade (behind "All graders & grades" when it isn't in the first list) and taps it
      async function pickGrade(want) {
        const [co, no] = want.split(' '), N = no.replace('.', '\\.'), WORD = '(\\s*(gem\\s*(mint|mt)|mint\\+?|gm))?';
        const FULL = new RegExp('^' + co + '\\s*' + N + WORD + COUNT, 'i'), BARE = new RegExp('^(grade\\s*)?' + N + WORD + COUNT, 'i'), COMP = new RegExp('^' + co + '(\\s*(grades?|slabs?))?' + COUNT, 'i');
        if (menuOpen()) { const b = gradeBox(); if (b) tap(b); await sleep(400); } // you had it open: start from a closed menu, to tell its rows from the page
        const onPage = e => { const q = e.getBoundingClientRect(); return q.width > 0 && q.height > 0 && (!e.checkVisibility || e.checkVisibility({ opacityProperty: true, visibilityProperty: true })); }, page = new Set([...document.querySelectorAll('body *')].filter(onPage)),
          // a row may be "CGC 10" and "4 sales" in two boxes, or loose words beside a box
          says = (e, re) => (e.textContent || '').length < 60 && [e.textContent, e.innerText, [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.data).join('')].some(t => t && re.test(squash(t))),
          rows = re => [...document.querySelectorAll('body *')].filter(e => !page.has(e) && !el.contains(e) && !/^(SCRIPT|STYLE)$/.test(e.tagName) && says(e, re) && ![...e.children].some(c => says(c, re)) && (seen(e) || (e.getBoundingClientRect().width > 0 && seen(e.parentElement)))); // a bare "10" is narrow
        const box = gradeBox(); if (!box) return false; tap(box);
        const wait = async (fs, n) => { for (let i = 0; i < n && el.isConnected; i++) { await sleep(200); for (const f of fs) { const e = f(); if (e) return e; } } return null; };
        // a long list may only draw the rows on screen, so go down it once
        const scan = async fs => { let e = await wait(fs, 8); if (e) return e;
          let s = rows(/^[A-Z]{0,4}\s*\d{1,2}(\.5)?\b.{0,20}$/i)[0]; while (s && !(s.scrollHeight > s.clientHeight + 20 && /auto|scroll/.test(getComputedStyle(s).overflowY))) s = s.parentElement;
          if (!s || s === document.body || s === document.documentElement) return null;
          for (let i = 0; i < 15; i++) { const y = s.scrollTop; s.scrollTop = y + s.clientHeight * .8; e = await wait(fs, 2); if (e) return e; if (s.scrollTop <= y + 2) break; } return null; };
        let under = null; const full = () => rows(FULL)[0], bare = () => rows(BARE).find(e => !under || !under.isConnected || (under.compareDocumentPosition(e) & 4)), comp = () => rows(COMP)[0], all = () => texts(ALLG).find(seen);
        if (!(await wait([full, all, () => rows(/^[A-Z]{2,4}\s*\d/)[0]], 12))) return false;
        let hit = full() || (co === 'PSA' || !all() ? await scan([full]) : null);
        if (!hit && all()) { tap(all()); hit = await scan([full, comp]);
          if (hit && !says(hit, FULL)) { under = hit; tap(hit); hit = await scan([full, bare]); } }
        if (!hit) hit = texts(FULL).find(e => e !== gradeBox() && seen(e)); // the menu's rows were there all along, just tucked away
        if (!hit) return false;
        hit.scrollIntoView({ block: 'nearest' }); tap(hit); await sleep(300); if (gradeOn() !== want) await sleep(400);
        if (gradeOn() !== want) { const ok = rows(/^(apply|done|save|show( [\d,]+)?( sales| results)?)$/i)[0]; if (ok) tap(ok); }
        return true;
      }
      async function shutMenu() { if (!menuOpen()) return; document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })); await sleep(200); if (menuOpen()) { const b = gradeBox(); if (b) tap(b); await sleep(300); } }
      // puts the page on one grade. '' when it's there with its own sales, otherwise what went wrong
      async function toGrade(want) {
        note(); switching = true; byHand = false;
        try {
          if (!(await pickGrade(want))) return 'Couldn\'t find ' + want + ' in Komp\'s Grade menu. If you see it there, tap it and CCS will read it.';
          const s = await settle(want, 80); await shutMenu();
          if (!s) return gradeOn() === want ? 'The ' + want + ' sales are slow to load. When they show, tap Read.' : 'Komp didn\'t switch to ' + want + '. Pick it under Grade and CCS will read it.';
          return s.sig === 'none' ? 'Komp has no recent ' + want + ' sales for this card.' : '';
        } finally { switching = false; }
      }
      // the fast way to change grade, for going through all of them: open the menu, tap the row, and go on the moment that grade's own sales are up.
      // The menu says how many sales to expect, so a half-loaded table isn't taken for the whole one
      async function quick(want, count) {
        const until = async (f, ms) => { const end = Date.now() + ms; for (;;) { const v = f(); if (v) return v; if (Date.now() > end || !el.isConnected) return null; await sleep(40); } };
        const [co, no] = want.split(' '), ROW = new RegExp('^' + co + '\\s*' + no.replace('.', '\\.') + '(\\s*gem\\s*(mint|mt))?$', 'i');
        note(); switching = true;
        try {
          if (!menuOpen()) { const b = gradeBox(); if (!b) return false; tap(b); }
          const top = await until(() => texts(ALLG).find(seen), 1500), row = top && await until(() => texts(ROW).find(e => (top.compareDocumentPosition(e) & 4) && e.getBoundingClientRect().height > 0), 500);
          if (!row) { await shutMenu(); return false; }
          tap(row); let was = '', since = 0;
          const s = await until(() => { if (gradeOn() !== want) { was = ''; return null; } const x = salesOn(); if (!x.n || stale(want)) { was = ''; return null; }
            if (x.sig + x.n !== was) { was = x.sig + x.n; since = Date.now(); return null; } return x.n >= Math.min(count || 10, 10) || Date.now() - since > 900 ? x : null; }, 7000);
          if (!s) { await shutMenu(); return false; }
          seenSales[want] = s.sig; return true;
        } finally { switching = false; }
      }
      // every company and grade in the Grade menu that has sales, with how many. The menu itself says so, nothing is loaded for this
      async function listGrades() {
        const out = new Map(), LAB = new RegExp('^' + GR + '(?:\\s*gem\\s*(?:mint|mt))?$', 'i');
        switching = true;
        try {
          if (!menuOpen()) { const b = gradeBox(); if (!b) return out; tap(b); for (let i = 0; i < 40 && !menuOpen(); i++) await sleep(50); } if (!menuOpen()) return out;
          await sleep(60); let box = null;
          for (let step = 0; step < 25; step++) { const had = out.size;
            for (const e of texts(LAB)) { const g = squash(e.textContent).toUpperCase().replace(/\s*GEM.*$/, '').replace(/^([A-Z]+)\s*/, '$1 ');
              let row = e, n = 0; for (let i = 0; i < 3 && row.parentElement && !n; i++) { row = row.parentElement; const rest = squash(row.textContent).slice(squash(e.textContent).length), m = rest.match(/^\s*[\u00b7\u2022(]?\s*([\d,.]+)(k?)\s*sales?\)?$/i); if (m) n = parseFloat(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1); else if (rest) break; }
              if (n) { out.set(g, n); if (!box) { box = row; while (box && !(box.scrollHeight > box.clientHeight + 20 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement; if (box === document.body || box === document.documentElement) box = null; } } }
            if (!box || (step === 1 && out.size === had)) break; const y = box.scrollTop; // nothing new after scrolling: the whole list was there from the start
            box.scrollTop = y + box.clientHeight * .8; await sleep(60); if (box.scrollTop <= y + 2) break; }
          if (box) box.scrollTop = 0;
        } finally { switching = false; }
        return out;
      }
      // you asked Card Scan to read this card: once its page is ready, get it on your grade and read it once. Anything off (other number, grade not there, no sales) and it waits for you
      let autoDone = false;
      async function autoRead() {
        if (!p.auto || autoDone) return; autoDone = true; const tried = p.hop; await set('pending_komp', { ...p, search: false, auto: false });
        const s = await settle('', 100); if (!onCard() || !el.isConnected) return;
        if (!s) { say(salesOn().sig ? 'CCS can\'t see which grade this page is on. Tap Read to try again, or send a picture of this page.' : 'This page is slow to load. When the sales show, tap Read.'); return; }
        const off = p.grade && gradeOn() !== p.grade; if (!off && !p.all && s.sig === 'none') return;
        if (off && tried) { say('This page is ' + gradeOn() + ', not ' + p.grade + '. Tap Read to switch it.'); return; }
        await readPage(true);
      }
      const mode = () => { place(); const c = onCard(); 
        if (c && last && landed && Date.now() - landed > 2500) { landed = 0; if (!switching && (!p.grade || gradeOn() === p.grade) && /No Recent Sales/i.test(document.body.innerText || '')) say('No sales on this one. Go back and tap another copy of your card.'); }
        if (!c && last && !busy && ++ticks % 7 === 0) fade(); // Komp redraws its list as you scroll
        if (c) { note(); if (byHand && !switching && !reading && gradeOn() === p.grade) { byHand = false; settle(p.grade, 80).then(s => { if (s && s.n) readPage(p.auto); }); } }
        if (switching) return; // the Grade menu may pass through another page
        if (c === was) return; was = c; unfade(); landed = c ? Date.now() : 0;
        const willRead = c && p.auto && !autoDone; if (c) autoRead();
        if (c) { say(willRead ? (chosen ? 'CCS picked ' + chosen + '. ' : '') + 'Reading it now\u2026' : chosen ? 'CCS picked ' + chosen + '. Right card? Tap Read.' : 'CCS: is this ' + (p.label || 'your slab') + '? Tap Read.'); chosen = ''; go.textContent = 'Read this page'; } else idle(last ? 'Searched for ' + last + '. Tap your card, then Read.' : 'Search Komp for ' + (p.copy || p.label) + '.'); };
      if (behind) { say('CCS is reading the other grades here. This tab closes by itself.'); go.style.display = 'none'; setTimeout(readRest, 0); return; }
      mode(); const watch = setInterval(() => { if (!el.isConnected) clearInterval(watch); else mode(); }, 300);
      if (p.search && !onCard()) { await set('pending_komp', { ...p, search: false }); search(p.copy); } // once, not again on a reload
      function plain(v) { return String(v || '').toUpperCase().split('/')[0].replace(/[^A-Z0-9]/g, '').replace(/^([A-Z]*)0+(\d)/, '$1$2'); }
      let sure = '';
      go.onclick = async () => {
        if (reading && more4) { more4 = false; say('Stopping after this one\u2026'); return; }
        if (!onCard()) {
          if (go.dataset.do === 'alt') return search(p.alt); if (go.dataset.do === 'again') return search(p.copy);
          try { await navigator.clipboard.writeText(p.copy); go.textContent = 'Copied \u2713'; } catch (e) { say('Type ' + p.copy + ' into Komp\'s search.'); } return;
        }
        return readPage();
      };
      // the sale rows on the page: the smallest box around each date that also holds a price
      function saleRows() {
        const D = /^\d{1,2}\/\d{1,2}\/\d{4}$/, out = [];
        for (const e of document.querySelectorAll('body *')) { if (e.childElementCount || el.contains(e) || !D.test((e.textContent || '').trim()) || !e.getBoundingClientRect().width) continue;
          let r = e; while (r.parentElement && !/\$\s?\d/.test(r.textContent)) r = r.parentElement;
          while (r.parentElement && (r.parentElement.textContent.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || []).length === 1 && r.parentElement.textContent.length < 160) r = r.parentElement;
          if ((r.textContent.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || []).length === 1) out.push(r); }
        return out.slice(0, 120); }
      // each sale's own link and where it sold. Komp's phone page opens a sale from its table's own list, so a small script on the page reads that list
      // and pairs it with the rows showing (same price, same day). Plain links are read as they are
      async function saleLinks() {
        const rows = saleRows(), url = r => { const a = [r.closest('a[href^="http"]'), ...r.querySelectorAll('a[href^="http"]')].find(a => a && !/(^|\.)komptcg\.com$/.test(a.hostname)); return a ? a.href : ''; };
        let src = rows.map(() => ''), got = rows.map(url);
        if (rows.length) {
          rows.forEach((r, i) => r.setAttribute('data-ccs-row', i));
          try { const sc = document.createElement('script'); sc.textContent = '(' + (function () {
            const isSales = v => Array.isArray(v) && v[0] && typeof v[0] === 'object' && 'sell_price' in v[0] && 'sell_date' in v[0];
            const rows = [...document.querySelectorAll('[data-ccs-row]')]; let list = null;
            for (const e of [...rows[0].querySelectorAll('*'), rows[0]]) { const k = Object.keys(e).find(k => k.startsWith('__reactFiber$')); let f = k && e[k];
              for (let n = 0; f && n < 80 && !list; n++, f = f.return) { const p = f.memoizedProps; if (p && typeof p === 'object') { if (isSales(p.sales)) list = p.sales; else for (const q of Object.keys(p)) if (q !== 'children' && isSales(p[q])) { list = p[q]; break; } } }
              if (k) break; }
            if (!list) return;
            const day = s => { const m = String(s).match(/(\d{4})-(\d\d)-(\d\d)/); return m ? Date.UTC(+m[1], m[2] - 1, +m[3]) / 864e5 : NaN; }, used = new Set(), done = new Set();
            const R = rows.map(r => { const t = r.textContent, m = t.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/), p = t.match(/\$\s?([\d,]+(?:\.\d{1,2})?)/); return m && p ? { r, d: Date.UTC(+m[3], m[1] - 1, +m[2]) / 864e5, p: parseFloat(p[1].replace(/,/g, '')) } : null; });
            for (const gap of [0, 1]) for (const x of R) { if (!x || done.has(x)) continue; // auction houses can show a day earlier than the time Komp stores
              const s = list.find(s => s && !used.has(s) && Math.abs(Number(s.sell_price) - x.p) < .006 && Math.abs(day(s.sell_date) - x.d) <= gap); if (!s) continue;
              used.add(s); done.add(x); if (/^https:\/\//.test(s.url || '')) x.r.setAttribute('data-ccs-link', s.url); if (s.source) x.r.setAttribute('data-ccs-src', String(s.source)); }
          }).toString() + ')()';
            document.documentElement.appendChild(sc); sc.remove(); } catch (e) { /* the page doesn't allow it: no links, the sales still come through */ }
          got = rows.map((r, i) => got[i] || r.getAttribute('data-ccs-link') || ''); src = rows.map(r => r.getAttribute('data-ccs-src') || '');
          rows.forEach(r => ['row', 'link', 'src'].forEach(k => r.removeAttribute('data-ccs-' + k)));
        }
        // the same address on several rows isn't a sale's own link
        const many = {}; got.forEach(u => { if (u) many[u] = (many[u] || 0) + 1; });
        return rows.map((r, i) => [r.innerText || r.textContent, many[got[i]] < 3 ? got[i] : '', src[i]]).filter(([, u, s]) => u || s); }
      // back to Card Scan: closing this tab returns you to the one that opened it
      async function goBack() { if (typeof GM === 'undefined' || typeof GM.closeTab !== 'function') return; await sleep(400); try { await GM.closeTab(); } catch (e) { /* stay here, the box already says it's done */ } }
      function grab() { let t = document.body.innerText || ''; const end = t.lastIndexOf('Previous Sales'), from = end < 0 ? -1 : t.lastIndexOf('Card Name', end); if (from < 0) return '';
        t = t.slice(from); const stop = t.indexOf('Japanese Listings'); return t.slice(0, stop > 0 ? Math.min(stop, 20000) : 20000); }
      // behind Card Scan: every other grade on the list, the last 10 sales of each, saved as they come in
      async function readRest() {
        const key = p.key + '|kompRest', out = { grades: [], at: 0, done: false }, save = async done => { const all = await get('results', {}); out.at = Date.now(); out.done = done; all[key] = out; await set('results', all); await set('rev', Date.now()); };
        const ready = await settle('', 200), no = (grab().match(/Card No\.?\s+#?\s*([A-Za-z0-9\/-]+)/) || [])[1] || '';
        if (!ready || (p.num && plain(no) !== plain(p.num))) return save(true);
        reading = true; let fails = 0; const t0 = Date.now();
        for (const [i, [g, n]] of p.list.entries()) { if (!onCard() || !el.isConnected || fails > 1 || Date.now() - t0 > 240e3) break;
          const ok = gradeOn() === g || await quick(g, n) || !(await toGrade(g)); if (!ok || gradeOn() !== g) { fails++; continue; } fails = 0;
          out.grades.push({ grade: g, count: n, text: grab().slice(0, 8000), links: await saleLinks(), url: location.href }); if (i % 3 === 1) await save(false); }
        await save(true);
      }
      async function readPage(auto) {
        const count = t => (t.slice(t.lastIndexOf('Previous Sales')).match(/\d{1,2}\/\d{1,2}\/\d{4}/g) || []).length;
        let t = grab(); if (!t) { say('Open the slab\'s sales page first (the one with Previous Sales), then tap Read.'); return; }
        if (reading || switching) return;
        const no = (t.match(/Card No\.?\s+#?\s*([A-Za-z0-9\/-]+)/) || [])[1] || '', off = p.num && no && plain(p.num) !== plain(no) ? 'card #' + no + ', not #' + p.num : '';
        if (off && sure !== location.href + off) { sure = location.href + off; say('This page is ' + off + '. If it\'s still the right one, tap Read again.'); return; }
        reading = true;
        try {
          // which grades have sales on this card (not again if Komp reloaded the page for a grade: then it's just yours)
          const began = Date.now(), list = p.all && p.grade && !p.hop ? await listGrades() : new Map(), rest = [...list.keys()].filter(g => g !== p.grade), others = p.all === 'front' ? rest : []; // the rest are read behind Card Scan, unless you asked for them here
          if (!onCard() || !el.isConnected) return;
          // another grade's sales are never read as yours: put the page on your grade first
          let bad = '', none = list.size > 0 && p.grade && !list.has(p.grade) && gradeOn() !== p.grade;
          if (none) bad = 'Komp has no ' + p.grade + ' sales for this card.';
          else if (p.grade && gradeOn() !== p.grade) {
            if (!gradeOn()) { say('CCS can\'t see which grade this page is on, so nothing was read. Please send a picture of this page.'); return; }
            if (p.auto && !p.hop) await set('pending_komp', { ...p, search: false, hop: 1 }); // if Komp loads a new page for that grade, this carries on there once
            say('Switching Komp to ' + p.grade + '\u2026'); bad = list.has(p.grade) && await quick(p.grade, list.get(p.grade)) ? '' : await toGrade(p.grade); none = / has no recent /.test(bad);
          } else if (p.grade && stale(p.grade)) bad = 'Komp is still showing the other grade\'s sales. When they change, tap Read.';
          await set('pending_komp', { ...p, search: false, auto: false }); // read once: not again on a reload
          if (!onCard() || !el.isConnected) return;
          if (bad && !none) { byHand = /tap it and|Pick it under/.test(bad); say(bad); return; }
          if (!others.length) await shutMenu();
          if (none && !rest.length) { say(bad); return; }
          const main = { text: '', links: [], at: 0, via: 'helper', url: location.href, grade: p.grade || gradeOn(), count: list.get(p.grade) || 0, num: p.num, ...(others.length ? { grades: [] } : rest.length ? { more: rest.map(g => [g, list.get(g)]) } : {}) };
          const save = async () => { const all = await get('results', {}); for (const k of Object.keys(all)) if (Date.now() - (all[k].at || 0) > KEEP) delete all[k];
            main.at = Date.now(); all[p.key + '|komp'] = main; await set('results', all); await set('rev', Date.now()); };
          let n = 0, more = null;
          if (!none) {
            // the page starts with 10 sales: tap its own "Show 10 more" until there are 60 or no more (all on this one page)
            t = grab() || t; n = count(t); const MORE = /^show\s+(\d+\s+)?more$/i;
            for (let i = 0; i < 6 && n < 60 && !others.length; i++) { // going through every grade: the last 10 of each is enough, and much faster
              more = texts(MORE)[0]; if (!more) break; say('Opening more ' + (p.grade || '') + ' sales\u2026 ' + n + ' so far'); more.click(); const was = n;
              for (let k = 0; k < 60 && n <= was; k++) { await sleep(50); n = count(grab()); } if (n <= was) break; }
            if (!onCard()) return; if (!others.length) await sleep(200); if (p.grade && gradeOn() !== p.grade) { say('The grade changed while reading. Tap Read to try again.'); return; }
            t = grab() || t; n = count(t); more = texts(MORE)[0]; main.text = t; main.links = await saleLinks(); main.rows = saleRows().map(e => e.innerText || e.textContent);
          } else main.none = true;
          await save();
          // then the other companies and grades, one after the other on this same page: the last 10 sales of each. Yours is already safe
          let got = 0, fails = 0; const t0 = Date.now(), missed = [];
          if (others.length) { more4 = true; go.textContent = 'Stop, that\'s enough';
            for (const [i, g] of others.entries()) {
              if (!more4 || !el.isConnected || !onCard() || fails > 1 || Date.now() - t0 > 150e3) { missed.push(...others.slice(i)); break; }
              say((none ? 'No ' + p.grade + ' sales. ' : '') + 'Reading ' + g + '\u2026 (' + (i + 1) + ' of ' + others.length + ')');
              const ok = await quick(g, list.get(g)) || !(await toGrade(g)); if (!ok || gradeOn() !== g) { missed.push(g); fails++; continue; } fails = 0;
              main.grades.push({ grade: g, count: list.get(g), text: grab().slice(0, 8000), links: await saleLinks(), url: location.href }); got++;
              if (got % 8 === 0) await save(); }
            more4 = false; await shutMenu(); main.missed = missed; main.ms = Date.now() - began; await save(); }
          say((none ? 'No ' + p.grade + ' sales on Komp. ' : n + ' ' + (p.grade ? p.grade + ' ' : '') + 'sale' + (n === 1 ? '' : 's') + (got ? '' : ' sent to CCS \u2713 ')) + (got ? (none ? got : ' and ' + got) + ' other grade' + (got === 1 ? '' : 's') + ' sent to CCS in ' + Math.round(main.ms / 1000) + 's \u2713 ' : '') + (p.auto && (n || got || rest.length) ? 'Taking you back\u2026 If it stays here, switch to the CCS tab.' : 'Go back to that tab.' + (more ? ' (The newest ones: Komp has more.)' : ''))); go.textContent = 'Read again';
          if (p.auto && (n || got || rest.length) && el.isConnected) await goBack();
        } finally { reading = false; more4 = false; if (go.textContent.startsWith('Stop')) go.textContent = 'Read again'; }
      };
    })();
    return;
  }

  if (/[?&]ccsView=1/.test(location.search)) return; // an eBay search opened only to look at one sale

  /* ---------- floating panel on TCGplayer / eBay ---------- */
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;background:#1b2540;color:#fff;font:600 14px/1.35 system-ui,-apple-system,sans-serif;border-radius:12px;padding:10px 12px;box-shadow:0 8px 24px rgba(0,0,0,.35);max-width:290px';
  box.innerHTML = '<div style="display:flex;align-items:center;gap:8px"><span style="width:12px;height:12px;border-radius:50%;background:#e3a800;flex:none"></span><span data-s>Chaundoo Scan</span></div><div style="display:flex;gap:6px;margin-top:8px"><button data-go style="flex:1;border:0;border-radius:8px;padding:7px 10px;background:#e3a800;color:#1b1400;font:700 13px system-ui">Read this page</button><button data-x style="border:0;border-radius:8px;padding:7px 9px;background:#2c3a63;color:#fff;font:700 13px system-ui">×</button></div>';
  document.body.appendChild(box);
  const status = t => { box.querySelector('[data-s]').textContent = t; };
  box.querySelector('[data-x]').onclick = () => box.remove();

  const isTcg = location.host === 'www.tcgplayer.com';
  const onSearch = () => isTcg && location.pathname.startsWith('/search/');
  const source = isTcg ? 'tcg' : (/[?&]LH_Sold=1/.test(location.search) ? 'ebaySold' : 'ebayList');

  async function save(payload) {
    const p = await get('pending_' + source, null);
    if (!p || Date.now() - p.at > PENDING_MAX) { status('Not linked to a card. Start from Card Scan → Open & read.'); return false; }
    const all = await get('results', {});
    for (const k of Object.keys(all)) if (Date.now() - (all[k].at || 0) > KEEP) delete all[k];
    all[p.key + '|' + source] = { ...payload, at: Date.now(), via: 'helper', url: location.href };
    await set('results', all); await set('rev', Date.now());
    status('Sent to Card Scan ✓ — switch back to that tab' + (p.label ? ' (' + p.label + ')' : ''));
    return true;
  }

  /* ---------- back to Card Scan after a TCGplayer read (v1.23) ----------
     Closing this tab returns you to the one that opened it. Only when you came here from Read, the page is surely your card and the whole
     read worked. Anything off and it stays here and says why. seen: the number, title and set from the page and from TCGplayer's data. */
  const normNo = n => String(n || '').toUpperCase().replace(/\s/g, '').split('/')[0].replace(/^([A-Z-]*)0*(\d)/, '$1$2');
  const noMarks = v => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const squash = v => noMarks(v).replace(/\bdelta species\b|\bstar\b/g, ' ').replace(/[^a-z0-9]/g, '');
  const setWords = v => noMarks(v).split(/[^a-z0-9]+/).filter(w => w.length > 1 && !/^(ex|pokemon|the|and|promos?|black|star|set|series|cards?)$/.test(w));
  // '' when this is the card you picked, otherwise what doesn't fit
  function notMine(p, seen, pid) {
    const c = p.chk || {}, nos = seen.numbers.filter(Boolean), about = [seen.title, ...seen.sets].join(' '), own = [c.name, c.set, c.ver].join(' ');
    if (p.productId && String(p.productId) !== pid) return 'this is a different product than CCS picked';
    if (p.sealed) return p.productId ? '' : 'I couldn\'t confirm the product';
    if (/jumbo|oversize|box topper/i.test(about)) return 'this looks like a jumbo card';
    const off = p.num && nos.find(n => normNo(n) !== normNo(p.num)); if (off) return 'this is card #' + off + ', not #' + p.num;
    if (p.productId) return ''; // CCS opened this exact page itself
    if (!p.num || !nos.length) return 'there\'s no card number to check';
    const name = squash(String(c.name || '').replace(/[(\[][^)\]]*[)\]]/g, ' ')); if (name && !squash(seen.title).includes(name)) return 'the name here doesn\'t match ' + c.name;
    // same name and number in another product: reprints and decks that keep the old number
    const odd = about.match(/celebrations|world championships?|prize pack|deck exclusive|league|trick or trade/i); if (odd && !own.toLowerCase().includes(odd[0].toLowerCase())) return 'this is the ' + odd[0] + ' version';
    const ofs = nos.map(n => String(n).split('/')[1]).filter(Boolean), tot = (c.totals || []).map(Number).filter(Boolean), ofN = ofs.find(x => /^\d+$/.test(x));
    if (ofN && tot.length) return tot.includes(+ofN) ? '' : 'this is from a set of ' + (+ofN) + ' cards';
    if (!ofs.length && /^[A-Z]{2,}\d/.test(normNo(p.num))) return ''; // BW47, SWSH050: the number names its own set
    const his = new Set(seen.sets.flatMap(setWords)); if (setWords(c.set).some(w => his.has(w))) return '';
    if (!ofs.length && /promo/i.test(c.set || '') && /promo/i.test(about)) return '';
    return 'I couldn\'t confirm the set';
  }
  // '' when the whole read worked
  function readTrouble(p, out) {
    if (!out.sales.length && !out.listings.length) return 'no sales or listings came through';
    if (out.missed || (!out.sealed && !p.sealed && (out.conds || []).length < CONDS.length)) return 'part of the read didn\'t load';
    if (p.ptype === 'reverse' && out.sales.length && !out.sales.some(s => /reverse/i.test(s.cond))) return 'no reverse holo sales came through';
    return '';
  }
  async function goBack(out, seen, pid) {
    const p = await get('pending_tcg', null); if (!p || !p.back || Date.now() - p.at > PENDING_MAX) return;
    const other = notMine(p, seen, pid), why = other || readTrouble(p, out);
    if (why) { status('Sent to CCS \u2713 Staying here because ' + why + '. ' + (other ? 'If it\'s right, go back to the CCS tab.' : 'Tap Read this page to try again, or go back to the CCS tab.')); return; }
    await set('pending_tcg', { ...p, back: false }); // once per tap on Read: opening this card again yourself never closes your tab
    const n = out.sales.length, done = 'Read ' + n + ' sale' + (n === 1 ? '' : 's') + ' \u2713 ';
    const stay = () => status(done + 'Sent to CCS. Switch back to that tab.');
    if (typeof GM === 'undefined' || !GM || typeof GM.closeTab !== 'function') { stay(); return; }
    status(done + 'Taking you back to CCS\u2026 Tap \u00d7 to stay.');
    await sleep(1200);
    if (!box.isConnected) return; if (pidHere() !== pid) { stay(); return; }
    try { await GM.closeTab(); } catch (e) { /* stay here, the box says what to do */ }
    await sleep(1500); stay();
  }

  /* ---------- TCGplayer reader ---------- */
  async function waitFor(sel, ms) { const t = Date.now(); while (Date.now() - t < ms) { const el = document.querySelector(sel); if (el) return el; await sleep(250); } return null; }
  async function readTcgPage() {
    await waitFor('.price-guide__points', 15000);
    await waitFor('.listing-item', 8000);
    await waitFor('.price-guide__latest-sales .modal__activator', 6000);
    await sleep(600);
    const rowVal = (root, label) => { for (const tr of (root || document).querySelectorAll('tr')) { const td = tr.querySelectorAll('td'); if (td.length >= 2 && txt(td[0]).startsWith(label)) return num(txt(td[1])); } return null; };
    const pts = document.querySelector('.price-guide__points-container') || document;
    const bodyT = document.body.innerText || '';
    const nm = bodyT.match(/Card Number[^:]*:\s*([A-Za-z-]*\d+(?:\s*\/\s*[A-Za-z-]*\d+)?)/i);
    const h1 = txt(document.querySelector('h1'));
    const hn = h1.match(/(?:^|\s-\s)([A-Za-z]{0,4}\d{1,3}\/[A-Za-z]{0,4}\d{1,3})(?:\s|$)/); // Japanese pages: number only in the title
    const extra = { number: nm ? nm[1].replace(/\s/g, '') : (hn ? hn[1] : ''), title: h1, setName: h1.includes(' - ') ? h1.split(' - ').slice(1).join(' - ').replace(/\s*\([^)]*\)\s*$/, '') : '' };
    const out = { market: rowVal(pts, 'Market Price'), recent: rowVal(pts, 'Most Recent Sale'), condLabel: txt(document.querySelector('.price-guide__points-condition')), sales: [], listings: [], ...extra };
    // open the sales history snapshot (same as tapping "View More Data")
    let rowsEl = document.querySelector('.latest-sales-table__tbody tr');
    if (!rowsEl) {
      const btn = document.querySelector('.price-guide__latest-sales .modal__activator') || [...document.querySelectorAll('button, .modal__activator, a')].find(b => /View More Data/i.test(b.textContent || ''));
      if (btn) { btn.click(); rowsEl = await waitFor('.latest-sales-table__tbody tr', 8000); }
    }
    // signed in, the sales window can show more: press "Load more" a few times
    for (let i = 0; i < 6; i++) {
      const n0 = document.querySelectorAll('.latest-sales-table__tbody tr').length;
      const more = [...document.querySelectorAll('button, a')].find(b => /load more/i.test(b.textContent || '') && b.offsetParent);
      if (!more) break; more.click();
      const t0 = Date.now(); while (Date.now() - t0 < 4000 && document.querySelectorAll('.latest-sales-table__tbody tr').length === n0) await sleep(250);
      if (document.querySelectorAll('.latest-sales-table__tbody tr').length === n0) break;
    }
    for (const tr of document.querySelectorAll('.latest-sales-table__tbody tr')) {
      const c = tr.querySelector('.latest-sales-table__tbody__condition');
      const condLine = txt(c && c.querySelector('div')) || txt(c);
      const note = txt(c).replace(condLine, '').trim();
      out.sales.push({ date: txt(tr.querySelector('.latest-sales-table__tbody__date')), cond: condLine, note, qty: num(txt(tr.querySelector('[class*="quantity"]'))) || 1, price: num(txt(tr.querySelector('.latest-sales-table__tbody__price'))) });
    }
    const close = document.querySelector('.modal__close'); if (close && out.sales.length) close.click();
    for (const li of [...document.querySelectorAll('.listing-item')].slice(0, 30)) {
      const shipT = txt(li.querySelector('.listing-item__listing-data__info__shipping-message'));
      out.listings.push({
        price: num(txt(li.querySelector('.listing-item__listing-data__info__price'))),
        ship: /included|free/i.test(shipT) ? 0 : (num(shipT) || 0),
        cond: txt(li.querySelector('.listing-item__condition')),
        seller: txt(li.querySelector('.seller-info__name, [class*="seller-info__name"]'))
      });
    }
    out.listings = out.listings.filter(l => l.price);
    return out;
  }

  // TCGplayer only shows a short list of the latest sales for all conditions together. Filtering the page to one condition
  // (Condition=Lightly+Played in the address) shows that condition's own, longer history. So a full read visits each condition in turn.
  const CONDS = [['NM', 'Near Mint'], ['LP', 'Lightly Played'], ['MP', 'Moderately Played'], ['HP', 'Heavily Played'], ['DMG', 'Damaged']];
  const condOf = v => (CONDS.find(c => c[1].toLowerCase() === String(v || '').toLowerCase()) || [null])[0];
  const pidHere = () => (location.pathname.match(/\/product\/(\d+)/) || [])[1] || '';
  function condUrl(name) { const u = new URL(location.href); if (name) u.searchParams.set('Condition', name); else u.searchParams.delete('Condition'); return u.toString(); }
  // The printing you picked in Card Scan (Normal / Holofoil / Reverse Holofoil / 1st Edition…). TCGplayer's sales history and
  // listings follow the page's Printing filter, so set it before reading; it then stays on while each condition is visited.
  // Names are checked against the printings this product actually lists (the Printing filter), so a name that differs still works.
  function printingOptions() {
    const re = /^(normal|holofoil|reverse holofoil|1st edition|1st edition holofoil|1st edition normal|unlimited|unlimited holofoil|unlimited normal)$/i;
    return [...new Set([...document.querySelectorAll('.product-details__listings-filters input[type=checkbox], .product-details__listings-filters input[type=radio]')]
      .map(i => txt(i.closest('label') || i.parentElement).replace(/\s*\d+$/, '').trim()).filter(t => re.test(t)))];
  }
  function bestPrinting(opts, p) {
    const lo = o => o.toLowerCase(); const ed = o => /1st/.test(lo(o)) === !!p.first;
    let f = p.ptype === 'reverse' ? opts.filter(o => /reverse/.test(lo(o))) : p.ptype === 'holo' ? opts.filter(o => /holo/.test(lo(o)) && !/reverse/.test(lo(o))) : opts.filter(o => !/holo/.test(lo(o)));
    // catalog says Normal but TCGplayer calls it Holofoil (or the other way round): reverse vs not is what matters
    if (!f.length && p.ptype !== 'reverse') f = opts.filter(o => !/reverse/.test(lo(o)));
    return f.find(ed) || (f.length === 1 ? f[0] : f.find(o => !/1st/.test(lo(o)))) || '';
  }
  async function ensurePrinting(pid) {
    const p = await get('pending_tcg', null);
    if (!p || !p.ptype || Date.now() - p.at > PENDING_MAX || p.pfor === pid) return false;
    p.pfor = pid; await set('pending_tcg', p); // only once per card, so you can still change it by hand on TCGplayer
    await waitFor('.product-details__listings-filters input', 6000);
    const u = new URL(location.href); const cur = u.searchParams.get('Printing') || '';
    const want = bestPrinting(printingOptions(), p) || cur || p.printing;
    if (!want || want.toLowerCase() === cur.toLowerCase()) return false;
    u.searchParams.set('Printing', want); u.searchParams.delete('Condition');
    status('Switching to ' + want + ' (the printing picked in Card Scan)…'); location.replace(u.toString()); return true;
  }
  async function readTcg() {
    const pid = pidHere(); const here = new URL(location.href).searchParams.get('Condition');
    let sw = await get('sweep', null);
    if (sw && (sw.pid !== pid || Date.now() - sw.at > 6 * 60 * 1000)) { sw = null; await set('sweep', null); }
    // part of a full read: add this condition, then go to the next one
    if (sw && here && condOf(here) === CONDS[sw.i][0]) {
      status('Reading all conditions: ' + CONDS[sw.i][0] + ' (' + (sw.i + 1) + '/' + CONDS.length + ')…');
      const out = await readTcgPage();
      sw.sales.push(...out.sales); sw.listings.push(...out.listings); sw.done.push(CONDS[sw.i][0]); sw.i++; sw.at = Date.now();
      if (sw.i < CONDS.length) { await set('sweep', sw); location.replace(condUrl(CONDS[sw.i][1])); return; }
      await set('sweep', null);
      const ok = await save({ ...sw.base, sales: sw.sales, listings: sw.listings, conds: sw.done });
      if (ok) { const pr = new URL(location.href).searchParams.get('Printing'); status('Read all 5 conditions' + (pr ? ' of ' + pr : '') + ' (' + sw.sales.length + ' sales) ✓ Sent to Card Scan');
        await goBack({ sales: sw.sales, listings: sw.listings, conds: sw.done }, { numbers: [sw.base.number, out.number], title: sw.base.title || out.title, sets: [sw.base.setName, out.setName] }, pid); }
      return;
    }
    // you filtered the page to one condition yourself: send just that condition (Card Scan keeps the others)
    if (here && condOf(here)) {
      status('Reading ' + here + ' only…');
      const out = await readTcgPage();
      if (!out.sales.length && !out.listings.length && out.market == null) { status('Couldn\'t find prices yet. Wait for the page to load, then tap Read this page.'); return; }
      await save({ ...out, conds: [condOf(here)] });
      return;
    }
    // sealed product: one read (no conditions to step through), from the data feeds or else the page itself
    const pend = await get('pending_tcg', null);
    if (pid && pend && pend.sealed && Date.now() - pend.at < PENDING_MAX) {
      status('Reading sealed product…');
      let out = null;
      try { out = await fastSealed(pageHttp, pid); } catch (e) { out = null; }
      if (!out || (!out.sales.length && !out.listings.length)) { out = { ...(await readTcgPage()), sealed: true, conds: [] }; }
      out.title = txt(document.querySelector('h1')) || out.title;
      if (!out.sales.length && !out.listings.length && out.market == null) { status('Couldn\'t find prices yet. Wait for the page to load, then tap Read this page.'); return; }
      if (await save(out)) { status('Read ' + out.sales.length + ' sales and ' + out.listings.length + ' listings ✓ Sent to Card Scan'); await goBack(out, { numbers: [], title: out.title, sets: [] }, pid); }
      return;
    }
    // fast way: every condition at once from TCGplayer's own data feeds, no page reloads (Card Scan sorts out the printing)
    if (pid && !sw) {
      status('Reading all conditions at once…');
      try {
        const p = await get('pending_tcg', null);
        const out = await fastTcg(pageHttp, pid, (p && p.ptype) || '');
        // reverse holo picked but none came back: read page by page instead, where the page's own Printing filter does it
        const noRev = p && p.ptype === 'reverse' && !out.sales.some(s => /reverse/i.test(s.cond));
        if (!noRev && (out.sales.length || out.listings.length)) {
          const seen = { numbers: [out.number], title: out.title, sets: [out.setName] };
          await waitFor('h1', 4000);
          const h1 = txt(document.querySelector('h1'));
          const nm = (document.body.innerText || '').match(/Card Number[^:]*:\s*([A-Za-z-]*\d+(?:\s*\/\s*[A-Za-z-]*\d+)?)/i);
          const hn = h1.match(/(?:^|\s-\s)([A-Za-z]{0,4}\d{1,3}\/[A-Za-z]{0,4}\d{1,3})(?:\s|$)/);
          out.number = nm ? nm[1].replace(/\s/g, '') : (hn ? hn[1] : out.number);
          out.title = h1 || out.title; out.setName = !h1.includes(' - ') ? out.setName : h1.split(' - ').slice(1).join(' - ').replace(/\s*\([^)]*\)\s*$/, '');
          if (await save(out)) { status('Read all 5 conditions in ' + (out.ms / 1000).toFixed(1) + 's (' + out.sales.length + ' sales) ✓ Sent to Card Scan');
            await goBack(out, { numbers: [...seen.numbers, out.number], title: seen.title || out.title, sets: [...seen.sets, out.setName] }, pid); }
          return;
        }
      } catch (e) { /* fall through to the page-by-page read */ }
      status('Quick read didn\'t work here, reading page by page…');
    }
    // the normal page: make sure it shows the printing you picked, read it, then visit each condition
    if (await ensurePrinting(pid)) return;
    const pr = new URL(location.href).searchParams.get('Printing');
    status('Reading TCGplayer' + (pr ? ' (' + pr + ')' : '') + '…');
    const base = await readTcgPage();
    if (!base.sales.length && !base.listings.length && base.market == null) { status('Couldn\'t find prices yet. Wait for the page to load, then tap Read this page.'); return; }
    const { sales, listings, ...info } = base;
    await set('sweep', { pid, i: 0, at: Date.now(), base: info, sales: [], listings: [], done: [] });
    status('Now reading each condition (NM, LP, MP, HP, DMG)' + (pr ? ' of ' + pr : '') + '…');
    location.replace(condUrl(CONDS[0][1]));
  }

  /* ---------- eBay reader ---------- */
  async function readEbay() {
    status('Reading eBay…');
    const tell = state => set('ebTab_' + source, { state, at: Date.now() }); // Card Scan is waiting for this when the tab is behind it
    if (isError(document)) { await tell('error'); status('eBay is refusing pages right now. Give it a while before you try again.'); return; }
    if (isCheck(document, location.href, 200)) { await tell('check'); status('eBay wants a human check. Do it, then tap Read this page.'); return; }
    await tell('loaded');
    await waitFor('li.s-card, li.s-item, ul.srp-results > li', 10000);
    const items = ebayItems(document, true);
    if (!items.length) {
      // nothing matched every word: retry once with the numbers/extra codes dropped (name words and exclusions kept)
      const wider = widerUrl(location.href);
      if (wider) { status('No exact matches. Trying a broader search…'); location.replace(wider); return; }
      await tell('empty'); status('No results found on this page.'); return;
    }
    await set('ebayOk', Date.now());
    const p = await get('pending_' + source, null);
    await save({ items, broad: /[?&]ccsRetry=1/.test(location.search), ...(p && p.bg ? { bg: true } : {}) });
  }

  const run = () => (onSearch() ? Promise.resolve(status('Tap your card in the results. I\'ll read it on its page.')) : isTcg ? readTcg() : readEbay()).catch(e => status('Error: ' + e.message));
  box.querySelector('[data-go]').onclick = run;

  // TCGplayer search page: open the result whose number matches the card (or the only result)
  async function pickResult(num) {
    await waitFor('.search-result, .blank-slate, .search-results__no-results', 12000); await sleep(1200);
    const res = [...document.querySelectorAll('.search-result')].map(el => ({ el, t: txt(el), a: el.querySelector('a[href*="/product/"]') })).filter(x => x.a);
    if (!res.length) return null;
    const norm = n => String(n || '').toUpperCase().replace(/^([A-Z-]*)0*(\d)/, '$1$2');
    if (num) { const want = norm(num); const hit = res.filter(x => (x.t.match(/#\s*([A-Za-z-]*\d+)/g) || []).some(h => norm(h.replace(/#\s*/, '')) === want));
      if (hit.length === 1) return hit[0].a.href; }
    return res.length === 1 ? res[0].a.href : null;
  }

  // Auto-read when this tab was opened from Card Scan in the last 15 minutes
  let readFor = '';
  async function autoRead() {
    const here = location.pathname;
    const p = await get('pending_' + source, null);
    const go = box.querySelector('[data-go]');
    if (go) go.style.display = '';
    if (!p || Date.now() - p.at > PENDING_MAX) { status('Chaundoo Scan: tap to read'); return; }
    if (onSearch()) {
      status('Looking for your card in these results…'); if (go) go.style.display = 'none';
      const pick = await pickResult(p.num);
      if (pick) { status('Found it, opening ' + (p.label || 'your card') + '…'); location.href = pick; return; }
      status('Tap your card in these results. I\'ll read it on its page' + (p.label ? ' (' + p.label + ')' : '') + '.'); return;
    }
    if (isTcg && p.productId && !here.includes('/product/' + p.productId)) { status('Different product than Card Scan picked. Tap to read anyway.'); return; }
    if (isTcg) { const sw = await get('sweep', null); if (sw && sw.pid === pidHere()) { if (go) go.style.display = 'none'; await sleep(1500); run(); return; } }
    if (readFor === here) return; readFor = here;
    status('Linked to ' + (p.label || 'card') + '…');
    await sleep(isTcg ? 300 : 800);
    if (location.pathname !== here) return; // moved on while waiting
    run();
  }
  autoRead();
  // TCGplayer changes pages without reloading (tapping a search result), so watch the address
  if (isTcg) {
    let last = location.href;
    setInterval(() => { if (location.href !== last) { last = location.href; if (location.pathname.includes('/product/') || onSearch()) autoRead(); } }, 600);
  }
})();
