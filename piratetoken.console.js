/* ============================================================
   PIRATE TOKEN — Auto-Claim (DEVTOOLS CONSOLE edition)
   ------------------------------------------------------------
   HOW TO USE
   1. Open https://www.fortnite.com/item-shop and sign in (account
      with Pirate Shop Access must be the signed-in account).
   2. Open DevTools console (F12 -> Console).
   3. Chrome may warn "Don't paste code..." — type  allow pasting
      and press Enter once, then paste this whole file and Enter.
   4. Claiming starts automatically. Dashboard shows progress.
      Stop anytime with the Stop button or:  PirateToken.stop()

   OPTIONAL (run BEFORE pasting to tweak behaviour):
      PIRATE_NO_AUTOSTART = true     // paste = open dashboard only
      PIRATE_CFG = { concurrency: 8, maxConcurrency: 10 }

   API after pasting:
      PirateToken.start()  PirateToken.stop()  PirateToken.status()
      PirateToken.claim('Skin Name')  PirateToken.help()

   SAFETY: only offers the shop itself prices at 0 V-Bucks are queued,
   and every purchase is sent with expectedTotalPrice=0, so the server
   refuses anything that isn't actually free. Balance is checked
   before/after as a second guard.
   ============================================================ */
(() => {
'use strict';
if (!/(^|\.)fortnite\.com$/i.test(location.hostname)) {
  console.error('[PirateToken] Go to https://www.fortnite.com/item-shop first, then paste this again.');
  return;
}
if (globalThis.__pirateToken) {           // re-paste: don't inject twice
  const api = globalThis.__pirateToken;
  api._open();
  if (!globalThis.PIRATE_NO_AUTOSTART && !api._active()) api.start();
  console.log('[PirateToken] Already loaded — dashboard reopened. PirateToken.help() for commands.');
  return;
}

// ================= CONFIG =================
const CFG = Object.assign({
  concurrency: 6,        // claim lanes at start (auto-tunes 1..maxConcurrency)
  maxConcurrency: 8,
  requestTimeout: 12000, // ms per request before retry
  purchaseTimeout: 20000, // purchases can take longer server-side (bundles)
  claimRetries: 6,       // transient attempts per item (429 / 409 / 5xx / timeout)
  csrfRenewals: 3,       // CSRF renewals per item (don't burn retries)
  backoffBase: 300,      // ms, exponential with jitter, capped below
  backoffMax: 5000,
  throttleBase: 700,     // ms global pause after 429/409/5xx, exponential, capped below
  throttleMax: 6000,
  safetyNet: true,       // also catch FREE cards only present in the DOM
  viewAll: true,         // also scan "View All" category pages on the first read (bundles often live there)
  sound: true,           // finish chime only
}, globalThis.PIRATE_CFG || {});

// ================= HELPERS =================
const $sleep = ms => new Promise(r => setTimeout(r, ms));
const realSleep = $sleep;
async function sleep(ms) { // stop-aware: returns early when stopped
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (S.phase === 'stopped') return;
    await realSleep(Math.min(200, end - Date.now()));
  }
}
const norm = u => {
  try { return new URL(u, location.origin).pathname.toLowerCase().replace(/^\/[a-z]{2}(-[a-z]{2})?(?=\/)/, '').replace(/\/+$/, ''); }
  catch { return ''; }
};
const isItemUrl = u => /^\/item-shop\/[^/]+\/[^/]+/.test(norm(u));
const isShopHome = () => norm(location.href) === '/item-shop';
const errText = e => (typeof e === 'string' ? e : e && typeof e.message === 'string' ? e.message : JSON.stringify(e) || '').replace(/^\w*Error:\s*/, '');
const nameKey = n => String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const fmtEta = ms => { if (!isFinite(ms) || ms <= 0) return '–'; const s = Math.round(ms / 1000); return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`; };

// ================= STATE (in-memory, no GM storage churn) =================
let S;
function fresh() {
  return {
    phase: 'idle', stage: '', notice: '', mode: 'fast',
    items: {}, order: [], remaining: new Set(),
    total: 0, processed: 0, doneTimes: [], claimStart: 0, bundlesClaimed: 0,
    balance: { start: null, end: null }, startedAt: 0, finishedAt: 0, log: [],
  };
}
S = fresh();
const halted = () => S.phase === 'stopped';
const active = () => S.phase === 'scanning' || S.phase === 'claiming';
function log(m) {
  S.log.push(m); if (S.log.length > 40) S.log.splice(0, S.log.length - 40);
  console.log('[PirateToken]', m);
  scheduleRender();
}
function markDone() { S.processed++; S.doneTimes.push(Date.now()); if (S.doneTimes.length > 24) S.doneTimes.shift(); }

// ================= SHOP DATA API =================
// fortnite.com (React Router single-fetch): every page has a "<path>.data" twin
// returning loader data as a flat turbo-stream table; Purchase posts to /item-shop/purchase.data
const API = {
  shop: '/item-shop.data?_routes=routes%2Fitem-shop._index',
  shopAll: '/item-shop.data',
  csrf: '/item-shop/resources/csrf-token.data?_routes=routes%2Fitem-shop.resources.csrf-token',
  profile: '/item-shop/resources/get-profile.data?_routes=routes%2Fitem-shop.resources.get-profile',
  purchase: '/item-shop/purchase.data',
};

// FIXED decoder. The userscript referenced an undefined TS_CONST, so any negative
// index in the payload (undefined/hole/NaN fields) threw and fast mode silently
// fell back to slow click automation. Negative constants follow devalue:
// -1 undefined, -2 hole, -3 NaN, -4 +Inf, -5 -Inf, -6 -0.
const negConst = i => i === -3 ? NaN : i === -4 ? Infinity : i === -5 ? -Infinity : i === -6 ? -0 : undefined;
function decodeStream(text) {
  const lines = text.split('\n').filter(l => l.trim());
  const table = JSON.parse(lines[0]);
  if (!Array.isArray(table)) return table;
  const deferred = new Map();
  for (let li = 1; li < lines.length; li++) {
    const m = /^([PE])(\d+):([\s\S]*)$/.exec(lines[li]);
    if (!m || m[1] === 'E') continue;
    let part; try { part = JSON.parse(m[3]); } catch { continue; }
    if (typeof part === 'number') { deferred.set(+m[2], part); continue; }
    if (!Array.isArray(part) || !part.length) continue;
    deferred.set(+m[2], table.length);
    for (const v of part) table.push(v);
  }
  const memo = new Array(table.length), seen = new Uint8Array(table.length), keyCache = new Array(table.length);
  const ref = i => {
    if (typeof i !== 'number') return i;
    if (i < 0) return negConst(i);                    // never throws
    if (i >= table.length) return undefined;
    if (seen[i]) return memo[i];
    seen[i] = 1;
    const raw = table[i];
    if (raw === null || typeof raw !== 'object') { memo[i] = raw; return raw; }
    if (Array.isArray(raw)) {
      if (typeof raw[0] === 'string') {               // typed value
        const [tag, a] = raw;
        const v = tag === 'P' ? (deferred.has(a) ? ref(deferred.get(a)) : null)
          : tag === 'D' ? new Date(a).toISOString()
          : tag === 'U' || tag === 'B' ? String(a)
          : tag === 'S' ? new Set(raw.slice(1).map(ref))
          : tag === 'M' ? new Map(Array.from({ length: (raw.length - 1) >> 1 }, (_, k) => [ref(raw[1 + k * 2]), ref(raw[2 + k * 2])]))
          : null;
        memo[i] = v; return v;
      }
      const arr = []; memo[i] = arr;
      for (let k = 0; k < raw.length; k++) arr.push(ref(raw[k]));
      return arr;
    }
    const obj = {}; memo[i] = obj;
    for (const k in raw) {
      let key = k;
      if (k.charCodeAt(0) === 95) {                   // "_<keyIndex>"
        const ki = +k.slice(1);
        key = keyCache[ki] !== undefined ? keyCache[ki] : (keyCache[ki] = table[ki]);
      }
      obj[key] = ref(raw[k]);
    }
    return obj;
  };
  return ref(0);
}

function parseRetryAfter(v) {
  if (!v) return 0;
  const n = +v;
  if (isFinite(n) && n >= 0) return n;
  const d = Date.parse(v); // HTTP-date form
  return isFinite(d) ? Math.max(0, (d - Date.now()) / 1000) : 0;
}
async function getData(url, init, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || CFG.requestTimeout);
  let r, text;
  try {
    r = await fetch(url, { credentials: 'include', signal: ctl.signal, ...init });
    text = await r.text();
  } catch (e) {
    throw ctl.signal.aborted ? Object.assign(new Error('request timed out'), { status: 0 }) : e;
  } finally { clearTimeout(timer); }
  let data = null;
  try { data = decodeStream(text); } catch { /* not a data response */ }
  const retryAfter = r.headers && typeof r.headers.get === 'function' ? parseRetryAfter(r.headers.get('retry-after')) : 0;
  if (!r.ok && !data) throw Object.assign(new Error(`fortnite.com answered HTTP ${r.status}`), { status: r.status, retryAfter });
  return { status: r.status, data, retryAfter };
}

function walk(root, visit) {
  const seen = new Set();
  const go = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 18 || seen.has(o)) return;
    seen.add(o);
    if (visit(o) === false) return;
    for (const k in o) go(o[k], depth + 1);
  };
  go(root, 0);
}

// ---- offer annotation: computed ONCE per offer and cached (userscript re-walked the whole offer subtree on every check)
const metaCache = new WeakMap();
const isOffer = o => typeof o.offerId === 'string' && !!o.pricing && typeof o.pricing === 'object';
function findNameDeep(roots, maxDepth = 5, preferReal = false) {
  let found = '', alt = '';
  const go = (o, d) => {
    if (!o || typeof o !== 'object' || d > maxDepth || found) return;
    for (const k of ['title', 'displayName', 'name']) {
      const v = o[k];
      if (typeof v === 'string' && v.trim()) {
        const t = v.trim();
        if (preferReal && /tbd|placeholder/i.test(t)) { if (!alt) alt = t; continue; } // keep looking for a real name (bundles!)
        found = t; return;
      }
    }
    for (const k in o) go(o[k], d + 1);
  };
  for (const r of roots) { go(r, 0); if (found) break; }
  return found || alt;
}
function findImgDeep(roots, maxDepth = 6) {
  let best = '';
  const go = (o, d) => {
    if (!o || typeof o !== 'object' || d > maxDepth || best) return;
    for (const k of ['md', 'sm', 'lg', 'url', 'xs']) if (typeof o[k] === 'string' && /^https?:/.test(o[k])) { best = o[k]; return; }
    for (const k in o) go(o[k], d + 1);
  };
  for (const r of roots) go(r, 0);
  return best;
}
function annotate(o) {
  let m = metaCache.get(o);
  if (m) return m;
  const p = o.pricing || {};
  let name = '';
  for (const k of ['title', 'displayName', 'name']) if (typeof o[k] === 'string' && o[k].trim()) { name = o[k].trim(); break; }
  if (!name) name = findNameDeep([o.item, o.items && o.items[0], o.meta, o.display, o.thumbnail, o.icon].filter(Boolean), 5);
  if (!name || /^(tbd|placeholder)$/i.test(name)) {
    // last resort over the whole offer — but prefer a real name over a TBD component (bundles contain many items)
    const better = findNameDeep([o], 8, true);
    if (better && !/^(tbd|placeholder)$/i.test(better)) name = better;
    else if (!name) name = better;
  }
  // Placeholder offers ("[VIRTUAL] 1 x TBD (SID_Placeholder_…)") can't be bought — but judge by the offer's OWN
  // identity fields only. The previous deep scan flagged real bundles whose contents mention a placeholder bonus.
  const placeholder = /^(tbd|placeholder)$/i.test(name)
    || /SID_Placeholder|\b1 x TBD\b/i.test(name)
    || /SID_Placeholder|placeholder/i.test(String(o.offerId || ''))
    || ['sku', 'virtualItemId', 'itemId'].some(k => typeof o[k] === 'string' && /SID_Placeholder/i.test(o[k]))
    || (typeof (o.item && o.item.itemId) === 'string' && /SID_Placeholder/i.test(o.item.itemId));
  let img = '';
  for (const k of ['image', 'images', 'thumbnail', 'icon', 'img']) {
    if (typeof o[k] === 'string' && /^https?:/.test(o[k])) { img = o[k]; break; }
  }
  if (!img) img = findImgDeep([o.image, o.images, o.displayAssets, o.thumbnail, o.icon, o.asset, o.art].filter(Boolean), 6);
  m = {
    name, placeholder,
    // 0 with no currency recorded is still server-verified free (expectedTotalPrice=0 guard)
    free: (p.finalPrice === 0 && (p.currencyType === 'MtxCurrency' || p.currencyType == null)) || (p.finalPrice == null && p.price === 0),
    owned: o.owned === true || o.isOwned === true || o.hasOwned === true ||
      ['ownershipStatus', 'purchaseStatus', 'status'].some(k => typeof o[k] === 'string' && (/(^|[^A-Za-z_])owned([^A-Za-z_]|$)/i.test(o[k]) || /^own$/i.test(o[k].trim()))),
    bundle: o.isBundle === true || o.bundle === true || (Array.isArray(o.items) && o.items.length > 1) ||
      /bundle|jam\s*pack/i.test([name, o.assetType, o.offerMainType, o.offerType, o.type, o.itemType, o.category,
        o.item && o.item.type, o.item && o.item.assetType, o.meta && o.meta.type].filter(v => typeof v === 'string').join(' ')),
    img,
    price: p.basePrice || p.regularPrice || 0,
  };
  m.card = !!name && !placeholder;
  metaCache.set(o, m);
  return m;
}
const offerFree = o => annotate(o).free;
const offerOwned = o => annotate(o).owned;
const offerBundle = o => annotate(o).bundle;
const offerName = o => annotate(o).name;
const isCard = o => annotate(o).card;

function collect(root, into) {
  walk(root, o => {
    if (!isOffer(o)) return true;
    const ex = into.get(o.offerId);
    if (!ex || (!annotate(ex).name && annotate(o).name)) into.set(o.offerId, o);
    return false;
  });
}

function tokenActive(offers) {
  let vb = 0, free = 0;
  for (const o of offers) if (o.pricing && o.pricing.currencyType === 'MtxCurrency') { vb++; if (offerFree(o)) free++; }
  return vb > 0 && free * 2 >= vb;
}

// safety: false | 'await' | 'background' (background resolves to the enlarged offer list, claimed later — faster time-to-first-claim)
// layout: fetch the big shopAll payload too (skip it for light re-checks)
async function readShop({ safety = false, layout = true, categories = false } = {}) {
  // main + layout fetched IN PARALLEL (userscript fetched them sequentially)
  const [main, all] = await Promise.all([
    getData(API.shop),
    layout ? getData(API.shopAll).catch(() => null) : Promise.resolve(null),
  ]);
  const page = main.data && main.data['routes/item-shop._index'] && main.data['routes/item-shop._index'].data;
  if (!page) throw new Error("Couldn't read the Item Shop data");
  let loggedIn = true;
  walk(page, o => { if (o.isLoggedIn === false) { loggedIn = false; return false; } return true; });
  const offers = new Map();
  collect(page, offers);
  if (all && all.data) collect(all.data, offers);
  let safetyPromise = null;
  if (safety && CFG.safetyNet && isShopHome()) {
    if (safety === 'background') safetyPromise = addMissingCards(offers).then(() => [...offers.values()]);
    else await addMissingCards(offers);
  }
  if (categories) {
    const paths = new Set();
    walk(page, o => {
      for (const k in o) {
        const v = o[k];
        if (typeof v === 'string' && /^(https:\/\/www\.fortnite\.com)?(\/[a-z]{2}(-[a-z]{2})?)?\/item-shop\/[a-z0-9-]+\/?$/i.test(v)) {
          const p = norm(v);
          if (p !== '/item-shop' && !/\/(purchase|login|resources)$/.test(p)) paths.add(p);
        }
      }
      return true;
    });
    if (isShopHome()) { // DOM "View All" links may name categories the data walk missed
      for (const a of document.querySelectorAll('a')) {
        if (!a.href || !/^view all\b/i.test((a.innerText || '').trim())) continue;
        const p = norm(a.href);
        if (/^\/item-shop\/[^/]+$/.test(p)) paths.add(p);
      }
    }
    const extra = new Map();
    const pathList = [...paths].sort((a, b) => (/jam/i.test(b) ? 1 : 0) - (/jam/i.test(a) ? 1 : 0)); // Jam categories first
    await Promise.all(pathList.slice(0, 30).map(p => getData(p + '.data').then(r => collect(r.data, extra)).catch(() => {})));
    for (const [id, o] of extra) if (!offers.has(id) && offerName(o)) offers.set(id, o);
  }
  return { loggedIn, offers: [...offers.values()], safetyPromise };
}

// ---- DOM safety net / fallback: FREE cards that exist on the page but not in the shop data
function pickName(text) {
  const lines = text.split('\n').map(x => x.trim()).filter(Boolean);
  const junk = l => /^(OWNED|FREE|JAM TRACK|NEW|LEAVING SOON)$/i.test(l) || /v-?bucks|price/i.test(l) || /^[\d.,\s%-]+$/.test(l);
  const si = lines.findIndex(l => /^(OWNED|FREE)$/i.test(l));
  for (let j = (si >= 0 ? si : lines.length) - 1; j >= 0; j--) if (!junk(lines[j])) return lines[j];
  return '';
}
function domFreeCards() {
  const out = [], seen = new Set();
  for (const a of document.querySelectorAll('a[href*="/item-shop/"]')) {
    if (a.closest('#pt-ov')) continue;
    const url = (a.href || '').split('#')[0];
    if (!isItemUrl(url) || seen.has(url)) continue;
    let node = a, text = (a.innerText || '').trim(), climbs = 0;
    while (!/\b(FREE|OWNED)\b/i.test(text) && climbs < 3 && node.parentElement) {
      const p = node.parentElement;
      let n = 0;
      for (const x of p.querySelectorAll('a[href*="/item-shop/"]')) { if (isItemUrl(x.href) && ++n > 1) break; }
      if (n > 1) break;
      node = p; text = (node.innerText || '').trim(); climbs++;
    }
    if (!/\bFREE\b/i.test(text) || /\bOWNED\b/i.test(text)) continue;
    seen.add(url);
    const img = node.querySelector && node.querySelector('img');
    const name = pickName(text) || (img && img.alt) || a.getAttribute('aria-label') || 'Item';
    out.push({ url, name, bundle: /\bBUNDLE\b/i.test(text) || /bundle/i.test(norm(url)) });
  }
  return out;
}
async function fetchCardOffers(cards) {
  const found = new Map();
  await dynPool(cards.slice(0, 40), async c => {
    try {
      const path = new URL(c.url, location.origin).pathname.replace(/\/+$/, '');
      const mine = new Map();
      collect((await getData(path + '.data')).data, mine);
      const list = [...mine.values()].filter(isCard);
      const own = list.find(o => nameKey(offerName(o)) === nameKey(c.name))
        || (c.bundle && list.find(offerBundle))
        || (list.length === 1 ? list[0] : null);
      if (own && !found.has(own.offerId)) found.set(own.offerId, own);
    } catch { /* page unavailable */ }
    return {};
  });
  return found;
}
async function addMissingCards(offers) {
  const known = new Set([...offers.values()].map(o => nameKey(offerName(o))).filter(Boolean));
  const seen = new Set();
  const missing = domFreeCards().filter(c => {
    const k = nameKey(c.name);
    if (!k || known.has(k) || seen.has(k)) return false;
    seen.add(k); return true;
  });
  if (!missing.length) return;
  console.log('[PirateToken] FREE cards not in shop data, reading their pages:', missing.map(c => c.name));
  for (const [id, o] of await fetchCardOffers(missing)) if (!offers.has(id)) offers.set(id, o);
}
async function offersFromDom() {
  const cards = domFreeCards();
  if (!cards.length) return [];
  log(`Fast data unavailable — reading ${cards.length} FREE card(s) from the page…`);
  return [...(await fetchCardOffers(cards)).values()];
}

// ---- CSRF (single-flight cache + renewal) ----
let csrfToken = '', csrfPending = null;
async function getCsrf(force) {
  if (csrfPending) return csrfPending;
  if (csrfToken && !force) return csrfToken;
  csrfPending = getData(API.csrf).then(({ data }) => {
    const t = data && data['routes/item-shop.resources.csrf-token'] && data['routes/item-shop.resources.csrf-token'].data;
    if (!t || !t.csrfToken) throw new Error("Couldn't get a CSRF token");
    csrfToken = t.csrfToken;
    return csrfToken;
  }).finally(() => { csrfPending = null; });
  return csrfPending;
}
async function renewCsrf(used) {
  if (csrfToken && csrfToken !== used) return;
  if (csrfPending) { await csrfPending.catch(() => {}); return; }
  csrfToken = '';
  await getCsrf(true).catch(() => {});
}

async function getBalance() {
  try {
    const { data } = await getData(API.profile);
    let bal = null;
    walk(data, o => {
      if (o.vbucksWallet && typeof o.vbucksWallet.balance === 'number') { bal = o.vbucksWallet.balance; return false; }
      return true;
    });
    return bal;
  } catch { return null; }
}

function grantedCount(resData) {
  let n = 0;
  walk(resData, o => { if (o.lootResult && Array.isArray(o.lootResult.items)) n += o.lootResult.items.length; return true; });
  return n;
}

// Global throttle gate: when the server pushes back (429/409/5xx), ALL lanes pause together
// instead of retrying in sync and re-tripping the limit (thundering herd = most "some failed" cases).
let throttleUntil = 0;
function tripCooldown(ms) { const until = Date.now() + ms; if (until > throttleUntil) throttleUntil = until; }
async function waitCooldown() {
  while (Date.now() < throttleUntil && !halted()) await realSleep(Math.min(150, throttleUntil - Date.now()));
}
function unwrapAction(d) {
  if (!d || typeof d !== 'object') return d;
  if ('success' in d) return d;
  if (d.data && typeof d.data === 'object' && 'success' in d.data) return d.data;
  if (d.result && typeof d.result === 'object' && 'success' in d.result) return d.result;
  return d.data && typeof d.data === 'object' ? d.data : d;
}
const OWNED_RE = /already\s*(own|owned|claimed|purchased|granted)|already in your library|duplicate\s*purchase|(^|[^A-Za-z_])owned([^A-Za-z_]|$)/i;

// Same request as the shop's Confirm button, always expectedTotalPrice=0: the server refuses non-free offers.
async function purchase(offerId) {
  let why = '', renewals = 0, throttled = false;
  for (let attempt = 1; attempt <= CFG.claimRetries; attempt++) {
    if (halted()) return { result: 'failed', why: 'stopped', throttled };
    await waitCooldown();
    if (halted()) return { result: 'failed', why: 'stopped', throttled };
    let status = 0, res = null, retryAfter = 0;
    const used = csrfToken || await getCsrf(true).catch(() => '');
    try {
      const r = await getData(API.purchase, { method: 'POST', body: new URLSearchParams({ csrfToken: used, offerId, expectedTotalPrice: '0' }) }, CFG.purchaseTimeout);
      status = r.status; retryAfter = r.retryAfter || 0;
      res = unwrapAction(r.data);
    } catch (e) { why = errText(e); status = e.status || 0; retryAfter = e.retryAfter || 0; }
    if ((res && res.success) || status === 204) return { result: 'claimed', granted: grantedCount(res && res.data), throttled };
    if (res) why = errText(res.error || res.message || res.errorMessage || `HTTP ${status}`);
    // "already owned" arrives in many shapes: message text, nested error object, or an error code
    const eblob = (res ? why + ' ' + String(res.errorCode || res.code || res.error_code || '') : why).replace(/[_-]+/g, ' '); // snake_case codes -> words
    if (res && !/not owned|unowned/i.test(eblob) && OWNED_RE.test(eblob)) return { result: 'owned', throttled };
    if ((/csrf|forbidden|invalid token|expired/i.test(why) || status === 403) && renewals++ < CFG.csrfRenewals) {
      await renewCsrf(used); continue;   // renewal doesn't burn a retry; if renewals run out, 403 falls through to transient below
    }
    const transient = status === 429 || status === 409 || status === 403 || status >= 500 || !status ||
      /throttl|too many|rate.?limit|timed? ?out|temporar|try again|network|fetch failed|conflict/i.test(why);
    if (transient) {
      throttled = true;
      if (status === 429 || status === 409 || status >= 500) {
        tripCooldown(retryAfter ? Math.min(retryAfter * 1000, 8000) : Math.min(CFG.throttleBase * 2 ** (attempt - 1), CFG.throttleMax));
      }
      if (attempt < CFG.claimRetries) {
        const base = retryAfter ? Math.min(retryAfter * 1000, 8000) : Math.min(CFG.backoffBase * 2 ** (attempt - 1), CFG.backoffMax);
        await sleep(base + Math.random() * 300);
      }
      continue;
    }
    break;
  }
  return { result: 'failed', why: (why || 'Unknown error').slice(0, 160), throttled };
}

// ---- adaptive pool (AIMD): grows limit on success streaks, halves it when throttled ----
const dyn = { limit: CFG.concurrency, max: CFG.maxConcurrency, streak: 0 };
function dynOnResult(r) {
  if (r && r.throttled && r.result === 'failed') { dyn.limit = Math.max(1, dyn.limit >> 1); dyn.streak = 0; }
  else if (r && r.throttled) { dyn.streak = 0; } // recovered after a throttle: don't grow, but don't punish either
  else if (++dyn.streak >= 6) { dyn.streak = 0; dyn.limit = Math.min(dyn.max, dyn.limit + 1); if (dyn.limit > (dyn.peak || 0)) dyn.peak = dyn.limit; }
}
function dynPool(list, job) {
  if (!list.length) return Promise.resolve();
  return new Promise(resolve => {
    let idx = 0, flying = 0, settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    const pump = () => {
      while (!halted() && idx < list.length && flying < dyn.limit) {
        const item = list[idx++]; flying++;
        Promise.resolve().then(() => job(item))
          .then(r => dynOnResult(r), () => dynOnResult({ throttled: true, result: 'failed' }))
          .finally(() => {
            flying--;
            if (halted()) { if (!flying) done(); return; }
            pump();
            if (idx >= list.length && !flying) done();
          });
      }
      if (!flying && (halted() || idx >= list.length)) done();
    };
    pump();
  });
}

// ================= DASHBOARD =================
const CSS = `
#pt-launch{position:fixed;right:22px;bottom:22px;z-index:2147483645;padding:12px 18px;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:linear-gradient(135deg,#6d3cff,#2a1470);color:#fff;font:800 14px system-ui,sans-serif;letter-spacing:.3px;cursor:pointer;box-shadow:0 10px 30px rgba(60,20,160,.55)}
#pt-launch:hover{filter:brightness(1.2)}
#pt-ov{position:fixed;inset:0;z-index:2147483646;display:none;align-items:center;justify-content:center;background:rgba(10,4,30,.42);backdrop-filter:blur(16px) saturate(1.3);-webkit-backdrop-filter:blur(16px) saturate(1.3);font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
#pt-card{position:relative;width:min(920px,92vw);height:min(680px,88vh);border-radius:30px;overflow:hidden;color:#fff;display:flex;flex-direction:column;background:linear-gradient(160deg,rgba(58,30,140,.94),rgba(20,10,52,.96) 60%);border:1px solid rgba(255,255,255,.13);box-shadow:0 40px 100px rgba(0,0,0,.6)}
.pt-glow{position:absolute;width:520px;height:520px;border-radius:50%;top:-260px;right:-160px;background:radial-gradient(circle,rgba(140,90,255,.45),transparent 65%);pointer-events:none}
.pt-head{display:flex;align-items:center;justify-content:space-between;padding:22px 26px 8px;position:relative}
.pt-brand{display:flex;gap:14px;align-items:center}
.pt-logo{width:46px;height:46px;border-radius:14px;display:grid;place-items:center;font-size:24px;background:linear-gradient(135deg,#ffe14d,#ff9d2e);color:#2a1470;box-shadow:0 6px 20px rgba(255,200,60,.4)}
.pt-title{font-weight:900;font-size:19px;letter-spacing:.6px;font-style:italic}
.pt-phase{display:flex;align-items:center;gap:8px;font-size:13px;opacity:.8;margin-top:3px}
.pt-dot{width:8px;height:8px;border-radius:50%;background:#8a86a8}
.pt-dot.run{background:#59ff9c;box-shadow:0 0 10px #59ff9c;animation:ptBlink 1.1s infinite}
.pt-dot.done{background:#ffe14d;box-shadow:0 0 10px #ffe14d}
.pt-actions{display:flex;gap:10px;align-items:center}
.pt-btn{border:0;border-radius:12px;padding:10px 18px;font:800 13px system-ui;letter-spacing:.4px;cursor:pointer;color:#fff;background:rgba(255,255,255,.1)}
.pt-btn:hover{background:rgba(255,255,255,.18)}
.pt-btn.pri{background:linear-gradient(135deg,#ffe14d,#ffb92e);color:#2a1470}
.pt-icon{width:38px;height:38px;border-radius:12px;border:0;background:rgba(255,255,255,.08);color:#fff;font-size:15px;cursor:pointer}
.pt-icon:hover{background:rgba(255,255,255,.18)}
.pt-hero{display:flex;gap:28px;align-items:center;padding:12px 26px 18px;position:relative}
.pt-count{min-width:230px}
.pt-numrow{display:flex;align-items:baseline;gap:10px}
#pt-num{font-size:68px;font-weight:900;font-style:italic;line-height:1;background:linear-gradient(180deg,#fff,#c9b8ff);-webkit-background-clip:text;background-clip:text;color:transparent;display:inline-block}
.pt-of{font-size:26px;font-weight:800;opacity:.55;font-style:italic}
.pt-lbl{font-size:12px;font-weight:800;letter-spacing:2.5px;opacity:.6;margin-top:4px}
.pt-right{flex:1}
.pt-bar{height:14px;border-radius:99px;background:rgba(255,255,255,.08);overflow:hidden;position:relative}
.pt-bar i{position:absolute;inset:0 auto 0 0;width:0;border-radius:99px;background:linear-gradient(90deg,#59ff9c,#3fd6ff,#a67bff);background-size:200% 100%;transition:width .5s ease;animation:ptShimmer 2.2s linear infinite;box-shadow:0 0 18px rgba(89,255,156,.45)}
.pt-chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.pt-chip{padding:7px 12px;border-radius:11px;background:rgba(255,255,255,.07);font-size:12px;font-weight:700;display:flex;gap:6px;align-items:center}
.pt-chip b{font-size:13px}
.pt-chip .c{width:7px;height:7px;border-radius:50%}
.pt-tabs{display:flex;gap:6px;padding:0 26px 10px}
.pt-tabs button{border:0;background:transparent;color:#fff;opacity:.55;font:800 12px system-ui;letter-spacing:1px;padding:7px 12px;border-radius:9px;cursor:pointer}
.pt-tabs button.on{opacity:1;background:rgba(255,255,255,.1)}
#pt-grid{flex:1;min-height:0;overflow:auto;grid-auto-rows:max-content;padding:4px 26px 18px;display:grid;grid-template-columns:repeat(auto-fill,minmax(84px,1fr));gap:10px;align-content:start}
#pt-grid::-webkit-scrollbar{width:8px}#pt-grid::-webkit-scrollbar-thumb{background:rgba(255,255,255,.15);border-radius:9px}
#pt-grid.f-claim .s-owned,#pt-grid.f-claim .s-other{display:none}
.pt-empty{grid-column:1/-1;text-align:center;padding:60px 0;opacity:.55;font-weight:700}
.pt-tile{position:relative;border-radius:16px;overflow:hidden;background:rgba(255,255,255,.07)}
.pt-tile::before{content:'';display:block;padding-top:100%}
.pt-tile img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.pt-tile .ph{position:absolute;inset:0;display:grid;place-items:center;font-weight:900;font-size:22px;opacity:.5}
.pt-tile .nm{position:absolute;left:0;right:0;bottom:0;padding:16px 7px 6px;font-size:10px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;background:linear-gradient(transparent,rgba(0,0,0,.85))}
.pt-tile.s-free img{filter:brightness(.8) saturate(.85)}
.pt-tile.s-owned img,.pt-tile.s-other img{filter:grayscale(1) brightness(.4)}
.pt-tile.s-claiming{animation:ptPulse 1s ease-in-out infinite;z-index:1}
.pt-tile .bd{position:absolute;top:6px;left:6px;padding:2px 6px;border-radius:6px;background:#ff9d2e;color:#2a1470;font:900 8px system-ui;letter-spacing:.8px;display:none}
.pt-tile.is-bundle .bd{display:block}
.pt-tile.s-claimed::after,.pt-tile.s-bundled::after,.pt-tile.s-failed::after,.pt-tile.s-unverified::after{position:absolute;top:6px;right:6px;width:24px;height:24px;border-radius:50%;display:grid;place-items:center;font:900 13px system-ui;color:#0c2a18}
.pt-tile.s-claimed::after{content:'\\2713';background:#59ff9c;box-shadow:0 0 14px #59ff9c}
.pt-tile.s-bundled::after{content:'\\2713';background:#ff9d2e;box-shadow:0 0 14px #ff9d2e}
.pt-tile.s-failed::after,.pt-tile.s-unverified::after{content:'!';background:#ff5a7a;color:#fff}
.pt-tile.s-unverified::after{background:#ffb92e}
.pt-tile.s-owned .nm::before{content:'OWNED \\00B7 ';color:#59ff9c}
.pt-foot{padding:12px 26px;border-top:1px solid rgba(255,255,255,.07);font-size:12px;display:flex;gap:10px;align-items:center;min-height:20px}
#pt-log{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:.75}
@keyframes ptPulse{0%,100%{box-shadow:0 0 0 2px #ffe14d,0 0 14px rgba(255,225,77,.5)}50%{box-shadow:0 0 0 3px #ffe14d,0 0 30px rgba(255,225,77,.9)}}
@keyframes ptShimmer{from{background-position:0 0}to{background-position:-200% 0}}
@keyframes ptBlink{50%{opacity:.35}}
`;
let ui = null;
const tiles = new Map();
let renderQueued = false, dashOpen = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}
const setText = (el, v) => { if (el && el.textContent !== String(v)) el.textContent = v; };

let actx = null;
function playDone() {
  if (!CFG.sound) return;
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    actx.resume();
    const t = actx.currentTime + 0.05;
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = 'triangle'; o.frequency.value = f;
      g.gain.setValueAtTime(0, t + i * 0.11);
      g.gain.linearRampToValueAtTime(0.2, t + i * 0.11 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.11 + 0.45);
      o.connect(g).connect(actx.destination);
      o.start(t + i * 0.11); o.stop(t + i * 0.11 + 0.5);
    });
  } catch { /* audio not available / blocked — fine */ }
}

function buildUI() {
  if (document.getElementById('pt-ov')) { ui = null; return; }
  const st = document.createElement('style');
  st.id = 'pt-style';
  st.textContent = CSS;
  document.head.appendChild(st);
  const launch = document.createElement('button');
  launch.id = 'pt-launch';
  launch.textContent = '☠ Auto-Claim';
  launch.onclick = openDash;
  document.body.appendChild(launch);
  const ov = document.createElement('div');
  ov.id = 'pt-ov';
  ov.innerHTML = `
    <div id="pt-card">
      <div class="pt-glow"></div>
      <div class="pt-head">
        <div class="pt-brand"><div class="pt-logo">☠</div>
          <div><div class="pt-title">PIRATE SHOP AUTO-CLAIM</div>
            <div class="pt-phase"><span class="pt-dot"></span><span id="pt-phase">Ready</span></div></div>
        </div>
        <div class="pt-actions">
          <button class="pt-btn pri" id="pt-start">Start</button>
          <button class="pt-btn" id="pt-stop">Stop</button>
          <button class="pt-icon" id="pt-x" title="Minimize">✕</button>
        </div>
      </div>
      <div class="pt-hero">
        <div class="pt-count">
          <div class="pt-numrow"><span id="pt-num">0</span><span class="pt-of">/ <span id="pt-total">0</span></span></div>
          <div class="pt-lbl">ITEMS CLAIMED</div>
        </div>
        <div class="pt-right">
          <div class="pt-bar"><i id="pt-fill"></i></div>
          <div class="pt-chips">
            <div class="pt-chip"><span class="c" style="background:#c9b8ff"></span>Found <b id="pc-found">0</b></div>
            <div class="pt-chip"><span class="c" style="background:#ffe14d"></span>Remaining <b id="pc-left">0</b></div>
            <div class="pt-chip"><span class="c" style="background:#59ff9c"></span>Already owned <b id="pc-owned">0</b></div>
            <div class="pt-chip"><span class="c" style="background:#ff9d2e"></span>Via bundles <b id="pc-bundled">0</b></div>
            <div class="pt-chip"><span class="c" style="background:#ff5a7a"></span>Failed <b id="pc-fail">0</b></div>
            <div class="pt-chip"><span class="c" style="background:#3fd6ff"></span>ETA <b id="pc-eta">–</b></div>
            <div class="pt-chip" title="Checked before and after the run"><span class="c" style="background:#fff"></span>V-Bucks <b id="pc-vb">–</b></div>
          </div>
        </div>
      </div>
      <div class="pt-tabs"><button data-f="claim" class="on">TO CLAIM</button><button data-f="all">ALL ITEMS</button></div>
      <div id="pt-grid" class="f-claim"><div class="pt-empty">Scanning…</div></div>
      <div class="pt-foot"><span id="pt-log">Waiting…</span></div>
    </div>`;
  document.body.appendChild(ov);
  const $ = id => ov.querySelector('#' + id);
  ui = {
    ov, launch, grid: $('pt-grid'), num: $('pt-num'), total: $('pt-total'), fill: $('pt-fill'),
    phase: $('pt-phase'), dot: ov.querySelector('.pt-dot'), logEl: $('pt-log'),
    start: $('pt-start'), stop: $('pt-stop'), found: $('pc-found'), left: $('pc-left'),
    owned: $('pc-owned'), fail: $('pc-fail'), eta: $('pc-eta'), bundled: $('pc-bundled'), vb: $('pc-vb'),
    empty: ov.querySelector('.pt-empty'),
  };
  ui.start.onclick = () => { openDash(); start(); };
  ui.stop.onclick = stop;
  $('pt-x').onclick = closeDash;
  ov.addEventListener('click', e => { if (e.target === ov) closeDash(); });
  ov.querySelectorAll('.pt-tabs button').forEach(b => b.onclick = () => {
    ov.querySelectorAll('.pt-tabs button').forEach(x => x.classList.toggle('on', x === b));
    ui.grid.className = b.dataset.f === 'claim' ? 'f-claim' : '';
    scheduleRender();
  });
}
function openDash() {
  if (!ui) return;
  dashOpen = true;
  ui.ov.style.display = 'flex';
  ui.launch.style.display = 'none';
  render();
}
function closeDash() {
  if (!ui) return;
  dashOpen = false;
  ui.ov.style.display = 'none';
  ui.launch.style.display = '';
  scheduleRender();
}
const PHASE_TEXT = {
  idle: 'Ready', scanning: 'Reading the Item Shop', claiming: 'Claiming items',
  done: 'All done!', stopped: 'Stopped',
};
function phaseText() {
  if (S.phase === 'claiming' && S.stage === 'bundles') return 'Claiming bundles first';
  if (S.phase === 'claiming' && S.stage === 'checking') return 'Checking what the bundles gave you';
  if (S.phase === 'claiming' && S.stage === 'retrying') return 'Retrying failed items';
  return PHASE_TEXT[S.phase] || S.phase;
}
function render() {
  if (!ui) return;
  // single pass: tiles + all counters (userscript filtered the item list 6+ times per render)
  let claimed = 0, owned = 0, bundled = 0, failed = 0, free = 0;
  for (const k of S.order) {
    const it = S.items[k];
    const st = it.status;
    if (st === 'claimed') claimed++;
    else if (st === 'bundled') { claimed++; bundled++; }
    else if (st === 'owned') owned++;
    else if (st === 'failed' || st === 'unverified') failed++;
    else if (st === 'free' || st === 'claiming') free++;
    if (!dashOpen) continue;
    let t = tiles.get(k);
    if (!t) {
      t = document.createElement('div');
      t.title = it.name;
      t.innerHTML = `<div class="ph">${(it.name || '?').slice(0, 1)}</div><img loading="lazy" referrerpolicy="no-referrer" alt=""><div class="bd">BUNDLE</div><div class="nm"></div>`;
      t.querySelector('.nm').textContent = it.name;
      ui.grid.appendChild(t);
      tiles.set(k, t);
    }
    if (it.img && t._img !== it.img) {
      t._img = it.img;
      const img = t.querySelector('img');
      img.onload = () => { const ph = t.querySelector('.ph'); if (ph) ph.remove(); };
      img.src = it.img;
    }
    const cls = 'pt-tile s-' + st + (it.bundle ? ' is-bundle' : '');
    if (t.className !== cls) t.className = cls;
    if (it.why && t.title !== `${it.name}: ${it.why}`) t.title = `${it.name}: ${it.why}`;
  }
  const b = S.balance;
  const vbText = b.start == null ? '–' : b.end == null ? b.start.toLocaleString()
    : b.end < b.start ? `${b.start.toLocaleString()} → ${b.end.toLocaleString()} ⚠` : `${b.end.toLocaleString()} ✓ untouched`;
  setText(ui.launch, S.phase === 'done' ? `☠ Claimed ${claimed}/${S.total}` : active() ? `☠ ${claimed} / ${S.total}` : '☠ Auto-Claim');
  if (!dashOpen) return;   // cheap path: only the launcher label while minimized
  setText(ui.num, claimed);
  setText(ui.total, S.total);
  const pct = S.total ? (claimed / S.total) * 100 : 0;
  if (ui.fill.style.width !== pct + '%') ui.fill.style.width = pct + '%';
  setText(ui.found, S.order.length);
  setText(ui.owned, owned);
  setText(ui.bundled, bundled);
  setText(ui.fail, failed);
  setText(ui.vb, vbText);
  const left = S.phase === 'claiming' ? S.remaining.size : free;
  setText(ui.left, left);
  let eta = '–';
  if (S.phase === 'claiming' && S.processed > 0 && left > 0) {
    const t = S.doneTimes;
    eta = fmtEta(t.length >= 4 ? ((t[t.length - 1] - t[0]) / (t.length - 1)) * left : ((Date.now() - S.claimStart) / S.processed) * left);
  }
  setText(ui.eta, eta);
  setText(ui.phase, phaseText());
  ui.dot.className = 'pt-dot' + (active() ? ' run' : S.phase === 'done' ? ' done' : '');
  ui.start.style.display = active() ? 'none' : '';
  setText(ui.start, S.phase === 'idle' ? 'Start' : 'Run again');
  ui.stop.style.display = active() ? '' : 'none';
  if (ui.empty) {
    ui.empty.style.display = tiles.size ? 'none' : '';
    if (!tiles.size) setText(ui.empty, active() ? 'Looking for items…' : S.notice || (S.phase === 'done' ? 'Nothing left to claim 🎉' : 'Press Start to scan the Item Shop.'));
  }
  setText(ui.logEl, S.log[S.log.length - 1] || 'Waiting…');
}

// ================= CLAIM FLOW =================
let runPromise = null, lastOffers = new Map();
const byId = () => lastOffers;

function toItem(o, status) {
  const m = annotate(o);
  return { key: o.offerId, offerId: o.offerId, name: m.name || 'Item', img: m.img, status, bundle: m.bundle, why: '' };
}
function safetyStop(from, to) {
  S.balance.end = to; S.phase = 'stopped';
  S.notice = `Safety stop: V-Bucks went from ${from} to ${to}. Nothing more was bought.`;
  log(S.notice);
  scheduleRender();
  return 'safety';
}
async function finishFast(msg, startBal) {
  const endBal = startBal != null ? await getBalance() : null;
  if (startBal != null && endBal != null && endBal < startBal) return safetyStop(startBal, endBal);
  S.balance.end = endBal; S.phase = 'done'; S.stage = ''; S.finishedAt = Date.now();
  log(msg + (S.startedAt ? ` (took ${((Date.now() - S.startedAt) / 1000).toFixed(1)}s)` : ''));
  scheduleRender();
  return 'done';
}

async function start() {
  if (active()) { openDash(); return runPromise; }
  runPromise = run().catch(e => {
    if (S.phase === 'scanning' || S.phase === 'claiming') { S.phase = 'stopped'; log('Error: ' + errText(e)); }
    scheduleRender();
  }).finally(() => { runPromise = null; });
  return runPromise;
}
function stop() {
  if (!active()) return;
  S.phase = 'stopped';
  log('Stopped. Re-run anytime with PirateToken.start()');
  scheduleRender();
}

async function run() {
  const keepTiles = tiles;
  S = fresh();
  S.mode = 'fast'; S.phase = 'scanning'; S.startedAt = Date.now(); S.claimStart = Date.now();
  dyn.limit = CFG.concurrency; dyn.streak = 0; dyn.peak = CFG.concurrency; throttleUntil = 0;
  if (keepTiles.size) for (const t of keepTiles.values()) t.remove();
  tiles.clear();
  log('Reading the Item Shop…');
  scheduleRender();

  let offers, loggedIn = true, fromDom = false, csrfErr = null, startBal = null, safetyPromise = null;
  try {
    const [shopRes, csrfRes, balRes] = await Promise.all([
      readShop({ safety: 'background', categories: CFG.viewAll }),   // DOM safety scan runs in parallel with claiming, merged before the retry pass
      getCsrf().then(() => null, e => e),
      getBalance(),
    ]);
    if (halted()) return 'stopped';
    offers = shopRes.offers; loggedIn = shopRes.loggedIn; safetyPromise = shopRes.safetyPromise;
    if (csrfRes instanceof Error) csrfErr = csrfRes;
    startBal = balRes;
    if (!offers.length) throw new Error('No offers found in the shop data');
  } catch (e) {
    if (halted()) return 'stopped';
    log(`Fast mode unavailable (${errText(e)}). Falling back to page cards…`);
    offers = await offersFromDom();
    fromDom = true;
    if (halted()) return 'stopped';
    if (!offers.length) {
      S.phase = 'stopped';
      S.notice = 'Could not read the shop. Open https://www.fortnite.com/item-shop and paste the script again.';
      log('Error: ' + S.notice);
      scheduleRender();
      return 'error';
    }
  }
  lastOffers = new Map(offers.map(o => [o.offerId, o]));
  if (halted()) return 'stopped';

  if (!loggedIn) {
    S.phase = 'stopped';
    S.notice = 'Not signed in on fortnite.com. Sign in, then run PirateToken.start() again.';
    log(S.notice); scheduleRender();
    return 'signin';
  }
  const tokenOn = !fromDom && tokenActive(offers);
  if (!fromDom && !tokenOn) {
    log('Pirate token does not look active — still claiming only items the shop prices at 0 V-Bucks (server-verified).');
  }
  // With the token active, queue EVERY unowned card (bundles included), even if the listing's
  // finalPrice isn't 0 in the data — bundle prices there lag the token. Every purchase still sends
  // expectedTotalPrice=0, so the server refuses anything not actually free, and the balance guard watches spend.
  const queueAll = fromDom || tokenOn;
  if (csrfErr) {
    // CSRF can be fetched lazily by purchase(); only fail hard if that also fails there.
    log('CSRF prefetch failed (' + errText(csrfErr) + ') — will retry on first claim.');
  }

  const cards = offers.filter(isCard);
  const nameless = offers.length - cards.length;
  const unowned = cards.filter(o => !offerOwned(o));
  const candidates = queueAll ? unowned : unowned.filter(offerFree);
  const candSet = new Set(candidates.map(o => o.offerId));
  const bundles = candidates.filter(offerBundle).sort((a, b) => annotate(b).price - annotate(a).price);
  let singles = candidates.filter(o => !offerBundle(o));
  const skipped = unowned.length - candidates.length;

  for (const o of candidates) {
    if (S.items[o.offerId]) continue;
    S.items[o.offerId] = toItem(o, 'free');
    S.order.push(o.offerId);
  }
  for (const o of [...cards.filter(offerOwned), ...unowned.filter(x => !candSet.has(x.offerId))]) {
    if (S.items[o.offerId]) continue;
    S.items[o.offerId] = toItem(o, offerOwned(o) ? 'owned' : 'other');
    S.order.push(o.offerId);
  }
  S.balance.start = startBal;
  S.remaining = new Set(candidates.map(o => o.offerId));
  S.total = S.remaining.size;
  S.phase = 'claiming';
  S.stage = bundles.length ? 'bundles' : 'items';
  scheduleRender();
  log(`Found ${cards.length} offers: ${S.total} to claim (${bundles.length} bundle(s) first)` +
    (skipped ? `, ${skipped} not covered by the token` : '') + (nameless ? `, ${nameless} placeholder/unnamed ignored.` : '.'));

  if (!S.total) return finishFast('Nothing to claim — you own everything free!', startBal);

  const claimOne = async o => {
    if (halted()) return {};
    const it = S.items[o.offerId];
    if (it) { it.status = 'claiming'; scheduleRender(); }
    const r = await purchase(o.offerId);
    if (it) {
      it.status = r.result === 'owned' ? 'owned' : r.result;
      if (r.why) it.why = r.why;
      if (it.bundle && r.result === 'claimed') S.bundlesClaimed++;
    }
    S.remaining.delete(o.offerId);
    if (!halted()) markDone();
    log(r.result === 'claimed' ? `Claimed${it && it.bundle ? ' bundle' : ''}: ${it ? it.name : o.offerId}${r.granted > 1 ? ` (+${r.granted} items)` : ''}`
      : r.result === 'owned' ? `Already owned: ${it ? it.name : o.offerId}` : `Failed: ${it ? it.name : o.offerId} (${r.why})`);
    return r;
  };

  // 1) bundles first — claiming them makes their singles OWNED
  if (bundles.length) {
    await dynPool(bundles, claimOne);
    if (halted()) return 'stopped';

    // 2) cheap re-check: one light shop read (no DOM safety net) marks bundle-granted singles
    if (singles.length && S.bundlesClaimed > 0) {
      S.stage = 'checking';
      log('Checking what the bundles gave you…');
      let freshOffers = null, midBal = null;
      try { [freshOffers, midBal] = await Promise.all([readShop({ layout: false }), getBalance()]); } catch { /* keep going without it */ }
      if (startBal != null && midBal != null && midBal < startBal) return safetyStop(startBal, midBal);
      if (freshOffers) {
        const now = new Map(freshOffers.offers.map(o => [o.offerId, o]));
        const left = [];
        for (const o of singles) {
          const f = now.get(o.offerId), it = S.items[o.offerId];
          if (!f) { left.push(o); continue; }   // unknown after re-check: server will answer 'owned' cheaply, just try it
          if (offerOwned(f)) { it.status = 'bundled'; S.remaining.delete(o.offerId); markDone(); }
          else if (!queueAll && !offerFree(f)) { it.status = 'failed'; it.why = 'no longer free'; S.remaining.delete(o.offerId); markDone(); }
          else left.push(o);
        }
        log(`${singles.length - left.length} item(s) came with the bundles, ${left.length} left to claim.`);
        singles = left;
      }
      if (halted()) return 'stopped';
    }
  }

  // 3) singles
  S.stage = 'items';
  await dynPool(singles, claimOne);
  if (halted()) return 'stopped';

  // 4) safety-net extras found in the background (FREE page cards missing from the shop data)
  if (safetyPromise && !halted()) {
    const allOffers = await safetyPromise.catch(() => null);
    if (allOffers && !halted()) {
      const extras = [];
      for (const o of allOffers) {
        if (S.items[o.offerId] || !isCard(o) || (!offerFree(o) && !queueAll) || offerOwned(o)) continue;
        S.items[o.offerId] = toItem(o, 'free');
        S.order.push(o.offerId);
        S.remaining.add(o.offerId); S.total++;
        lastOffers.set(o.offerId, o);
        extras.push(o);
      }
      if (extras.length) {
        log(`Page scan found ${extras.length} more free item(s) not in the shop data — claiming…`);
        await dynPool(extras, claimOne);
        if (halted()) return 'stopped';
      }
    }
  }

  // 5) refresh, then one retry pass over failures with a fresh CSRF token.
  // The refresh stops us burning retries on items that meanwhile became owned / no-longer-free (e.g. 409s that actually succeeded).
  const retryOffers = () => S.order.filter(k => {
    const it = S.items[k];
    return it.status === 'failed' && it.why !== 'no longer free' && !/mismatch|not free/i.test(it.why || ''); // definitive non-free: don't retry
  }).map(k => byId().get(k)).filter(Boolean);
  if (retryOffers().length && !fromDom && !halted()) {
    try {
      const fresh = await readShop({ layout: false });
      const now = new Map(fresh.offers.map(o => [o.offerId, o]));
      for (const [id, o] of now) lastOffers.set(id, o);
      for (const o of retryOffers()) {
        const f = now.get(o.offerId), it = S.items[o.offerId];
        if (f && offerOwned(f)) { it.status = 'owned'; it.why = ''; }
        else if (!queueAll && f && !offerFree(f)) { it.status = 'failed'; it.why = 'no longer free'; }
      }
    } catch { /* retry with the data we have */ }
    if (halted()) return 'stopped';
  }
  let retry = retryOffers();
  if (retry.length) {
    S.stage = 'retrying';
    log(`Retrying ${retry.length} failed item(s)…`);
    await sleep(600);
    csrfToken = '';
    throttleUntil = 0;
    await getCsrf(true).catch(() => {});
    dyn.limit = Math.max(dyn.limit, 3); // un-decay lanes for the retry pass
    await dynPool(retry, claimOne);
    if (halted()) return 'stopped';
  }

  const failedItems = S.order.map(k => S.items[k]).filter(i => i.status === 'failed');
  if (failedItems.length) {
    const byWhy = {};
    failedItems.forEach(i => { byWhy[i.why || 'unknown'] = (byWhy[i.why || 'unknown'] || 0) + 1; });
    const top = Object.entries(byWhy).sort((a, b) => b[1] - a[1]).map(([w, n]) => `"${w}" ×${n}`).slice(0, 3).join(', ');
    if (typeof console.table === 'function') console.table(failedItems.map(i => ({ name: i.name, offerId: i.offerId, why: i.why })));
    log(`${failedItems.length} failed. Reasons: ${top}. Hover a red tile for its reason.`);
  }
  const done = await finishFast(`All done!${failedItems.length ? ` ${failedItems.length} failed — run again to retry.` : ''} Reload the Item Shop to see everything as owned.`, startBal);
  if (done === 'done') playDone();
  return done;
}

function status() {
  const c = { claimed: 0, bundled: 0, owned: 0, failed: 0, free: 0, claiming: 0, other: 0 };
  for (const k of S.order) {
    const st = S.items[k].status;
    if (st === 'claimed') c.claimed++;
    else if (st === 'bundled') { c.claimed++; c.bundled++; }
    else if (c[st] !== undefined) c[st]++;
  }
  return {
    phase: S.phase, stage: S.stage, notice: S.notice,
    total: S.total, processed: S.processed, remaining: S.remaining.size,
    claimed: c.claimed, bundled: c.bundled, owned: c.owned, failed: c.failed,
    free: c.free, claiming: c.claiming, found: S.order.length,
    balance: { ...S.balance }, concurrency: dyn.limit, peakConcurrency: dyn.peak || dyn.limit,
    durationSec: S.startedAt ? +(((S.finishedAt || Date.now()) - S.startedAt) / 1000).toFixed(1) : null,
    log: S.log.slice(-5),
  };
}
async function claimOneByName(q) {
  const needle = String(q || '').toLowerCase();
  if (!needle) { console.log('[PirateToken] Usage: PirateToken.claim("skin name" | offerId)'); return null; }
  if (!lastOffers.size) {
    const r = await readShop({ safety: 'await', categories: CFG.viewAll });
    lastOffers = new Map(r.offers.map(o => [o.offerId, o]));
  }
  const o = [...lastOffers.values()].find(x => x.offerId === needle)
    || [...lastOffers.values()].find(x => offerName(x).toLowerCase().includes(needle));
  if (!o) { console.log('[PirateToken] No offer matching:', q); return null; }
  if (!isCard(o)) { console.log('[PirateToken] Not a claimable card:', offerName(o) || o.offerId); return null; }
  if (!offerFree(o) && !tokenActive([...lastOffers.values()])) { console.log('[PirateToken] Not free (listing price != 0 and token inactive), refusing:', offerName(o)); return null; }
  await getCsrf().catch(() => {});
  const r = await purchase(o.offerId);
  const it = S.items[o.offerId];
  if (it) { it.status = r.result === 'owned' ? 'owned' : r.result; if (r.why) it.why = r.why; scheduleRender(); }
  console.log('[PirateToken]', r.result, offerName(o), r.why || '');
  return r;
}

// ================= BOOT / PUBLIC API =================
buildUI();
function report() {
  const st = status();
  const lines = [
    `Pirate Token report — phase: ${st.phase}${st.durationSec != null ? ` (took ${st.durationSec}s)` : ''}`,
    `claimed ${st.claimed}/${st.total} (via bundles: ${st.bundled}) · owned ${st.owned} · failed ${st.failed} · found ${st.found}`,
    `V-Bucks: ${st.balance.start ?? '?'} -> ${st.balance.end ?? '?'} · peak concurrency: ${st.peakConcurrency}`,
  ];
  const failed = listFailed();
  if (failed.length) {
    lines.push('Failed:');
    for (const f of failed) lines.push(`- ${f.name} [${f.offerId}] — ${f.why || 'unknown'}`);
  }
  if (st.notice) lines.push('Notice: ' + st.notice);
  const text = lines.join('\n');
  console.log(text);
  try { if (globalThis.navigator && navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(() => {}); } catch { /* clipboard optional */ }
  return text;
}
function listFailed() {
  return S.order.map(k => S.items[k]).filter(i => i.status === 'failed')
    .map(i => ({ name: i.name, offerId: i.offerId, why: i.why }));
}
const api = {
  version: 'console-1.1',
  start, stop, status, claim: claimOneByName, failed: listFailed, report,
  help() {
    console.log([
      'PirateToken commands:',
      '  PirateToken.start()          claim everything free now',
      '  PirateToken.stop()           stop the current run',
      '  PirateToken.status()         progress snapshot',
      '  PirateToken.claim("name")    claim just one offer (free only)',
      '  PirateToken.failed()         list items that failed, with reasons',
      '  PirateToken.report()         copyable summary (claims, failures, runtime) — paste this back to report problems',
      '  Tip: set PIRATE_NO_AUTOSTART=true before pasting to open the dashboard without auto-claiming.',
    ].join('\n'));
  },
  _open: openDash,
  _active: active,
  _internals: { decodeStream, walk, tokenActive, annotate, collect, isOffer, readShop, purchase, getCsrf, getBalance },
};
globalThis.PirateToken = api;
globalThis.__pirateToken = api;
scheduleRender();
setInterval(() => { if (active() && dashOpen) scheduleRender(); }, 1000); // keep ETA fresh
console.log('[PirateToken] Loaded. ' + (globalThis.PIRATE_NO_AUTOSTART ? 'Dashboard ready — press Start or call PirateToken.start().' : 'Claiming free items… (PirateToken.stop() to stop, PirateToken.help() for commands)'));
openDash();
if (!globalThis.PIRATE_NO_AUTOSTART) setTimeout(() => { start().catch(() => {}); }, 30);
})();
