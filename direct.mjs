// okati's direct path: the same amazon.com operations, spoken over plain HTTP
// from this process, with no browser in the loop.
//
// It exists because the traffic said it could. A capture of a real signed-in
// Browserbase session showed that every okati read is ONE HTML document GET,
// that Amazon authenticates it with cookies alone -- no JWT, no bearer, not
// even a user-agent -- and that the 30-to-42 other requests each page fires are
// Rufus, ad carousels and Prime metrics that okati never reads. See
// schemas/amazon.com/v1/ for the contract each operation was reduced to, and
// docs/amazon-protocol.md for how it was measured.
//
// Three rules hold this together:
//
//   1. BROWSERBASE IS STILL THE TRUTH. This path is a shortcut that must earn
//      each use. Anything unexpected -- a non-200, a robot check, a redirect to
//      sign-in, a success predicate that does not match -- returns a fallback
//      reason instead of a result, and the caller goes back to the browser.
//   2. THE REPLY IS NOT THE OUTCOME. Both cart mutations answer 200 to requests
//      they silently ignore. Four different wrong remove bodies got 200 and a
//      complete-looking JSON response. Only a subsequent cart read is evidence.
//   3. SESSION MATERIAL NEVER LEAVES THE PROCESS. Cookies are read from the
//      Browserbase context, held in memory or in a 0600 file under ~/.okati,
//      and never printed, logged, committed or returned to a caller.
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SCHEMA_VERSION = 'v1';
export const schemaDir = (site = 'amazon.com', version = SCHEMA_VERSION) => join(HERE, 'schemas', site, version);

// --- the schema database -----------------------------------------------------
const cache = new Map();
export const loadSchema = (operation, site = 'amazon.com', version = SCHEMA_VERSION) => {
  const key = `${site}/${version}/${operation}`;
  if (cache.has(key)) return cache.get(key);
  const file = join(schemaDir(site, version), `${operation.replace(/ /g, '-')}.json`);
  if (!existsSync(file)) throw new Error(`no schema for "${operation}" at ${site}/${version}`);
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (parsed.schemaVersion !== 1) throw new Error(`schema ${key} is version ${parsed.schemaVersion}, this build reads 1`);
  if (parsed.operation !== operation) throw new Error(`schema ${key} names itself "${parsed.operation}"`);
  cache.set(key, parsed);
  return parsed;
};

// A schema that carried a live value would be a credential committed to git, so
// this is checked rather than trusted. `loadSchema` is not where it runs -- the
// test suite is -- because the point is to fail review, not runtime.
// The slash is deliberately NOT in this charset. With it, every URL path in
// the database matched and the audit cried wolf on its own schemas, which is
// how a check stops being read. Amazon's own tokens are base64url, so they use
// `-` and `_` rather than `/` and are still caught.
const SECRET_SHAPED = [
  [/\b[A-Za-z0-9+=_-]{40,}\b/, 'a 40+ character token-shaped string'],
  [/session-id\s*=\s*['"][\d-]{10,}/, 'a literal session-id value'],
  [/\bat-main=|\bubid-main=|\bx-main=/, 'a literal cookie assignment'],
];
export const auditSchema = (schema) => {
  const findings = [];
  const walk = (node, path) => {
    if (typeof node === 'string') {
      for (const [re, why] of SECRET_SHAPED) if (re.test(node)) findings.push({ path, why });
      return;
    }
    if (Array.isArray(node)) { node.forEach((v, i) => walk(v, `${path}[${i}]`)); return; }
    if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, `${path}.${k}`);
  };
  walk(schema, schema.operation ?? 'schema');
  return findings;
};

// --- redaction ---------------------------------------------------------------
// Anything on its way to stdout, a log or an error message goes through here.
// It works on shape, not on variable names, because a cookie header does not
// announce itself and the one okati leaked would not have contained "token".
export const redact = (s) => String(s ?? '')
  .replace(/(cookie|set-cookie)\s*:\s*[^\n]*/gi, '$1: <redacted>')
  .replace(/(anti-csrftoken-a2z|session-token|at-main|sess-at-main|x-main|sst-main|ubid-main|session-id)=[^;&\s"']+/gi, '$1=<redacted>')
  .replace(/\b[A-Za-z0-9+/=_-]{60,}\b/g, '<redacted>');

// --- the cookie jar ----------------------------------------------------------
// Kept outside the repo, at 0600, and never read into any value this module
// returns. It is a cache of what Browserbase already holds: the browser remains
// the only thing that can CREATE a session, and this only replays one.
const HOME = () => process.env.OKATI_HOME ?? join(process.env.HOME ?? '.', '.okati');
const jarPath = (domain) => join(HOME(), 'session', `${domain}.cookies`);

// The epoch is the service's counter for "which login is this". A jar without
// one, or with a stale one, is a jar copied from a login that has since been
// signed out, and the caller must refuse it -- otherwise `okati amazon.com
// logout` on one machine leaves every other machine reading the account.
export const saveJar = (domain, cookies, epoch = null) => {
  const dir = dirname(jarPath(domain));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(jarPath(domain), JSON.stringify({ savedAt: Date.now(), epoch, cookies }), { mode: 0o600 });
};

// Signing out deletes the jar on the machine that asked. Every other machine
// finds out through the epoch, which is why both exist.
export const dropJar = (domain) => {
  const p = jarPath(domain);
  if (!existsSync(p)) return false;
  unlinkSync(p);
  return true;
};

// Same login, or a different one. `null` on either side is not a match: an
// unstamped jar predates this mechanism and is exactly the case it is for.
export const jarMatchesEpoch = (jar, epoch) =>
  typeof epoch === 'number' && Number.isFinite(epoch) && jar?.epoch === epoch;
export const loadJar = (domain) => {
  const p = jarPath(domain);
  if (!existsSync(p)) return null;
  // A jar that another user can read is not a jar. Refuse rather than repair,
  // because silently fixing permissions hides how they got loosened.
  const mode = statSync(p).mode & 0o077;
  if (mode) throw new Error(`${p} is group/other readable; refusing to use it`);
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
};
export const jarHeader = (jar) => (jar?.cookies ?? []).map((c) => `${c.name}=${c.value}`).join('; ');
export const jarAgeMs = (jar) => (jar?.savedAt ? Date.now() - jar.savedAt : Infinity);

// --- fallback detection ------------------------------------------------------
export const ROBOT = /Enter the characters you see below|api-services-support@amazon\.com|To discuss automated access/i;
export const SIGNIN_REDIRECT = /\/ap\/signin/;
// Not every wall is /ap/signin. Measured 2026-09-16: /product-reviews/{asin}
// requested with NO cookie answers 200 and lands on /ax/claim, a 230 KB
// interstitial carrying zero reviews. The success predicate already refuses it,
// but "predicate_failed(data-hook=\"review\" x0)" reads like a parser bug and
// this is an access decision Amazon made.
export const INTERSTITIAL = /\/ax\/claim|\/errors\/validateCaptcha/;

// Returns null when the response is usable, or a reason string naming why the
// caller must fall back. Every branch here is one of the fallbackTriggers the
// schema lists, so the two cannot drift apart unnoticed.
export const fallbackReason = (schema, { status, url, body }) => {
  if (status !== 200) return `http_${status}`;
  if (ROBOT.test(body.slice(0, 20000))) return 'robot_check';
  if (SIGNIN_REDIRECT.test(url ?? '')) return 'session_expired';
  if (INTERSTITIAL.test(url ?? '')) return 'interstitial';
  const s = schema.success ?? {};
  // An empty cart and a signed-out cart are both 200 with zero rows, and until
  // 2026-09-16 the direct path reported the second as "your cart is empty".
  // That is the worst kind of wrong answer: confident, fast, and plausible.
  // A page that still offers to sign you in has not answered the question.
  if (s.signedOutMarker && body.includes(s.signedOutMarker)) return 'session_expired';
  if (s.marker) {
    const hits = body.split(s.marker).length - 1;
    if (hits < (s.minCount ?? 1)) return `predicate_failed(${s.marker} x${hits})`;
  }
  return null;
};

// --- transport ---------------------------------------------------------------
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';
export const DEFAULT_TIMEOUT = Number(process.env.OKATI_DIRECT_TIMEOUT ?? 20000);

export const request = async (url, { cookie, method = 'GET', body, headers = {}, timeout = DEFAULT_TIMEOUT } = {}) => {
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(url, {
      method, body, redirect: 'follow', signal: AbortSignal.timeout(timeout),
      headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9', cookie, ...headers },
    });
  } catch (err) {
    // A transport failure is a fallback reason, never a crash: the browser is
    // still there and the command should still answer.
    return { ok: false, transport: err?.name === 'TimeoutError' ? 'timeout' : 'unreachable', ms: Date.now() - t0 };
  }
  return { ok: true, status: res.status, url: res.url, body: await res.text(), ms: Date.now() - t0 };
};

// --- extraction from raw bytes ----------------------------------------------
// The browser path scrapes with querySelector inside page.evaluate. This path
// has no DOM, so it produces the SAME raw shape from the same markup and hands
// it to the same pure normalizer. One normalizer, two extractors: a second
// normalizer would be a second place for every parsing bug to come back.
const unentity = (s) => String(s ?? '')
  .replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&#39;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const strip = (s) => unentity(String(s ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
export const attrOf = (tag, name) => new RegExp(`\\b${name}="([^"]*)"`, 'i').exec(tag)?.[1] ?? null;

// Cards are siblings in the grid, so one card runs from its own opening tag to
// the next one's. That is not a parser, and it does not have to be: every field
// below is read from inside the slice, and a slice that overshoots by a closing
// </div> changes none of them.
export const sliceCards = (html) => {
  const marker = 'data-component-type="s-search-result"';
  const starts = [];
  for (const m of html.matchAll(new RegExp(marker, 'g'))) {
    const open = html.lastIndexOf('<div', m.index);
    if (open >= 0 && !starts.includes(open)) starts.push(open);
  }
  return starts.map((s, i) => html.slice(s, starts[i + 1] ?? Math.min(s + 40000, html.length)));
};

// Amazon's current search card has TWO title rows inside title-recipe: a
// one-line brand h2 ("Anker"), followed by the actual product-title h2. The
// old q('h2') shape therefore returned the brand for every result. Keep the
// brand because Amazon omits it from the second row, but never let later h2s
// such as "ClimatePartner Verified" become the product title.
const searchTitleFromCard = (card) => {
  const marker = /data-cy="title-recipe"/i.exec(card);
  const recipe = marker ? elementAt(card, card.lastIndexOf('<', marker.index)) : null;
  const scope = recipe?.inner ?? card;
  const headings = [...scope.matchAll(/<h2\b([^>]*)>([\s\S]*?)<\/h2>/gi)]
    .map((m) => ({ attrs: m[1], text: strip(m[2]) })).filter((h) => h.text);
  if (!headings.length) return null;
  const product = headings.find((h) => /\baria-label=|\ba-text-normal\b/i.test(h.attrs))
    ?? (recipe ? headings.find((h) => !/\bs-line-clamp-1\b/i.test(h.attrs)) : headings[0])
    ?? headings[0];
  const brand = recipe
    ? headings.find((h) => h !== product && /\bs-line-clamp-1\b/i.test(h.attrs))
    : null;
  if (!brand || product.text.toLowerCase().startsWith(brand.text.toLowerCase())) return product.text;
  return `${brand.text} ${product.text}`;
};

export const cardsFromHtml = (html) => ({
  bar: strip(/<div[^>]*data-component-type="s-result-info-bar"[\s\S]{0,4000}?<\/div>/.exec(html)?.[0] ?? ''),
  cards: sliceCards(html).map((c) => {
    const open = /<div[^>]*>/.exec(c)?.[0] ?? '';
    const whole = strip(c);
    // .a-offscreen is visually hidden, exactly as in the DOM scraper, so the
    // price is in the element's text rather than anywhere visible.
    const prices = [...c.matchAll(/<span[^>]*class="[^"]*a-offscreen[^"]*"[^>]*>([^<]*)<\/span>/g)].map((m) => strip(m[1]));
    const struck = /data-a-strike="true"[\s\S]{0,400}?a-offscreen[^>]*>([^<]*)</.exec(c)?.[1];
    return {
      asin: attrOf(open, 'data-asin'),
      index: Number(attrOf(open, 'data-index') ?? -1),
      title: searchTitleFromCard(c),
      price: prices.find((p) => p.includes('$') && p !== strip(struck)) ?? null,
      was: struck ? strip(struck) : null,
      rating: strip(/class="[^"]*a-icon-alt[^"]*"[^>]*>([^<]*)</.exec(c)?.[1] ?? '')
        || /aria-label="([^"]*out of 5 stars[^"]*)"/.exec(c)?.[1] || null,
      reviews: (whole.match(/out of 5 stars \(([\d.,KM]+)\)/) || [])[1] || null,
      bought: (whole.match(/([\d.,KM+]+)\s+bought in past month/) || [])[1] || null,
      delivery: strip(/data-cy="delivery-recipe"[\s\S]{0,1200}?<\/div>/.exec(c)?.[0] ?? '') || null,
      prime: /i class="[^"]*a-icon-prime|aria-label="Amazon Prime"/.test(c),
      badge: strip(/class="[^"]*a-badge-text[^"]*"[^>]*>([^<]*)</.exec(c)?.[1] ?? '') || null,
      sponsored: /s-sponsored-label-info-icon|puis-sponsored-label-text|data-component-type="sp-sponsored-result"/.test(c),
      unavailable: /currently unavailable|out of stock/i.test(whole),
    };
  }),
});

// --- cart extraction ---------------------------------------------------------
// Every field here was read off the browser's own remove request, not guessed.
// The flags are NUMBERS: sending booleans earns a 200 and no removal.
const requiredCartNumber = (tag, name, predicate) => {
  const raw = attrOf(tag, name);
  if (raw === null || raw.trim() === '') return { ok: false, value: null };
  const value = Number(raw);
  return { ok: Number.isFinite(value) && predicate(value), value };
};

export const cartSnapshotFromHtml = (html) => {
  const rows = [];
  const malformedRows = [];
  for (const m of String(html ?? '').matchAll(/<div\b[^>]*>/gi)) {
    const t = m[0];
    const classes = attrOf(t, 'class') ?? '';
    if (attrOf(t, 'data-itemid') === null && !/(?:^|\s)sc-list-item(?:\s|$)/i.test(classes)) continue;
    const itemId = attrOf(t, 'data-itemid');
    const asin = attrOf(t, 'data-asin');
    const quantity = requiredCartNumber(t, 'data-quantity', (n) => Number.isInteger(n) && n > 0);
    const price = requiredCartNumber(t, 'data-price', (n) => n >= 0);
    const giftable = requiredCartNumber(t, 'data-giftable', (n) => n === 0 || n === 1);
    const isSelected = requiredCartNumber(t, 'data-isSelected', (n) => n === 0 || n === 1);
    const reasons = [];
    if (!itemId) reasons.push('missing_item_id');
    else if (itemId.length !== 36) reasons.push('invalid_item_id');
    if (!asin) reasons.push('missing_asin');
    else if (!/^[A-Z0-9]{10}$/i.test(asin)) reasons.push('invalid_asin');
    if (!quantity.ok) reasons.push('invalid_quantity');
    if (!price.ok) reasons.push('invalid_price');
    if (!giftable.ok) reasons.push('invalid_giftable');
    if (!isSelected.ok) reasons.push('invalid_is_selected');
    if (itemId && rows.some((r) => r.itemId === itemId)) reasons.push('duplicate_item_id');
    if (reasons.length) {
      malformedRows.push({ index: malformedRows.length + rows.length, reasons });
      continue;
    }
    rows.push({
      itemId,
      asin,
      title: unentity(attrOf(t, 'data-producttitle') ?? ''),
      quantity: quantity.value,
      price: price.value,
      state: {
        itemId,
        giftable: giftable.value,
        giftWrapped: 0,
        quantity: quantity.value,
        price: price.value,
        incentivizedCartMessage: '',
        nestedItemsQuantity: Number(attrOf(t, 'data-nesteditemsquantity') ?? 0),
        installments: '',
        isSelected: isSelected.value,
        unifiedDeliveryMessage: unentity(attrOf(t, 'data-unifiedDeliveryMessage') ?? ''),
        showLineLevelRecommender: Number(attrOf(t, 'data-showlinelevelrecommender') ?? 0),
        exceedsSimplificationThreshold: Number(attrOf(t, 'data-exceedssimplificationthreshold') ?? 0),
        relatedItemIds: [],
      },
    });
  }
  return { rows, malformedRows, witness: cartWitnessFromHtml(html) };
};

export const cartRowsFromHtml = (html) => cartSnapshotFromHtml(html).rows;

// --- the independent witness -------------------------------------------------
// malformedRows only sees a row it RECOGNISED and rejected. A container that
// carries neither data-itemid nor .sc-list-item is not a malformed row, it is
// no row at all: it leaves the snapshot silently, `removeBody` accepts the
// short payload, and Amazon reconciles the cart down to what it was sent.
// Measured 2026-09-17 on a two-row fixture -- one row omitted this way parsed
// as one row, zero malformedRows, and a one-element activeItems for a cart
// Amazon was still rendering as "Subtotal (2 items): $33.98".
//
// So the total comes from somewhere the row parser cannot reach: Amazon's own
// rendered subtotal. The two amount ids are the ones okati's browser scraper
// already reads on the live cart (scrapeCart in okati.mjs); the label id is the
// one the 2026-09-16 live Browserbase probes read. None of the three is a guess.
// A witness may VETO a payload. It must never repair one: a disagreement means
// the snapshot is not understood, and the cure for that is the browser, not a
// second guess about which side is right.
const idElement = (html, id) => {
  const at = new RegExp(`\\bid="${id}"`).exec(html);
  if (!at) return null;
  const open = html.lastIndexOf('<', at.index);
  return open < 0 ? null : elementAt(html, open);
};

const moneyIn = (t) => {
  const m = /[$£€₹]\s?(\d[\d,]*(?:\.\d{2})?)/.exec(String(t ?? ''));
  return m ? Number(m[1].replace(/,/g, '')) : null;
};

export const cartWitnessFromHtml = (html) => {
  const s = String(html ?? '');
  const amount = idElement(s, 'sc-subtotal-amount-activecart') ?? idElement(s, 'sc-subtotal-amount-buybox');
  const label = idElement(s, 'sc-subtotal-label-activecart');
  // "Subtotal (2 items):" -- Amazon counts UNITS here, not rows, so a single
  // row at quantity 3 reads "(3 items)". Both readings are accepted below
  // because that semantic was read off transcripts rather than re-measured.
  const counted = /\((\d+)\s+item/i.exec(strip(label?.inner ?? ''));
  return {
    subtotal: moneyIn(strip(amount?.inner ?? '')),
    itemCount: counted ? Number(counted[1]) : null,
  };
};

const round2 = (n) => Number(n.toFixed(2));

export const cartReconciles = (rows, witness) => {
  if (!Array.isArray(rows)) return { ok: false, reason: 'unreadable_snapshot' };
  const w = witness ?? {};
  // Amazon's subtotal and item count cover the SELECTED items only, because the
  // cart has per-row checkboxes. Reconciling against every row would veto a
  // perfectly good cart that merely has one row unticked.
  const selected = rows.filter((r) => r?.state?.isSelected === 1);
  const expected = {
    subtotal: round2(selected.reduce((t, r) => t + r.price * r.quantity, 0)),
    units: selected.reduce((t, r) => t + r.quantity, 0),
    rows: selected.length,
  };
  const seen = w.subtotal ?? null;
  const count = w.itemCount ?? null;
  // An empty cart renders no active subtotal at all, so absence agrees with
  // nothing to total. Anything else with no witness is a page this build does
  // not recognise, and an unrecognised page is not a licence to mutate it.
  if (seen === null && count === null) {
    return selected.length === 0
      ? { ok: true, reason: null, expected, witness: w }
      : { ok: false, reason: 'no_cart_witness', expected, witness: w };
  }
  if (seen !== null && Math.abs(seen - expected.subtotal) > 0.005) {
    return { ok: false, reason: 'subtotal_mismatch', expected, witness: w };
  }
  if (count !== null && count !== expected.units && count !== expected.rows) {
    return { ok: false, reason: 'item_count_mismatch', expected, witness: w };
  }
  return { ok: true, reason: null, expected, witness: w };
};


// The cart page carries 23 anti-csrftoken-a2z occurrences and most belong to
// other widgets. Taking the first finds a 60-character glow-modal token and
// earns a 403; this one is the cart's.
export const cartCsrfFromHtml = (html) =>
  /<meta\s+name="anti-csrftoken-a2z"\s+content="([^"]+)"\s+id="cart-sp-csrf"/.exec(html)?.[1] ?? null;

// --- the add-to-cart form ----------------------------------------------------
// NEVER send a submit field other than add-to-cart. The product form ships
// `submit.buy-now` immediately after `submit.add-to-cart`, so a serializer that
// takes every input places a real order. This is the guard, not a habit.
export const FORBIDDEN_FIELD = /^submit\.(?!add-to-cart$)/;

export const addFormFromHtml = (html) => {
  const at = html.indexOf('name="submit.add-to-cart"');
  if (at < 0) return null;
  const start = html.lastIndexOf('<form', at);
  const end = html.indexOf('</form>', at);
  if (start < 0 || end < 0) return null;
  const chunk = html.slice(start, end);
  const fields = [];
  const dropped = [];
  for (const m of chunk.matchAll(/<input\b[^>]*>/g)) {
    const name = attrOf(m[0], 'name');
    if (!name) continue;
    const type = (attrOf(m[0], 'type') ?? 'text').toLowerCase();
    if (type === 'radio' || type === 'checkbox') continue;
    if (FORBIDDEN_FIELD.test(name)) { dropped.push(name); continue; }
    fields.push([name, unentity(attrOf(m[0], 'value') ?? '')]);
  }
  // The declared action 404s: Amazon's JavaScript rewrites it to
  // /cart/add-to-cart before submitting, keeping the ref= suffix. The real
  // endpoint is nowhere in the markup, only in the traffic.
  const declared = attrOf(chunk.slice(0, chunk.indexOf('>') + 1), 'action') ?? '';
  const ref = /ref=[^/"'\s]+/.exec(declared)?.[0] ?? 'ref=dp_start-bbf_1_glance';
  return {
    fields, dropped,
    endpoint: `https://www.amazon.com/cart/add-to-cart/${ref}`,
    declaredAction: declared,
    hasCsrf: fields.some(([n]) => n === 'anti-csrftoken-a2z'),
    hasOffer: fields.some(([n]) => n === 'offerListingID' || n === 'items[0.base][offerListingId]'),
  };
};

// The payload the remove endpoint accepts. "DELETE_START" is the literal type;
// "delete-active" and "deleteActive" both return 200 and do nothing.
const cartRowIsComplete = (row) => Boolean(
  row && typeof row.itemId === 'string' && row.itemId.length === 36
  && typeof row.asin === 'string' && /^[A-Z0-9]{10}$/i.test(row.asin)
  && Number.isInteger(row.quantity) && row.quantity > 0
  && Number.isFinite(row.price) && row.price >= 0
  && row.state && row.state.itemId === row.itemId
  && Number.isInteger(row.state.quantity) && row.state.quantity === row.quantity
  && Number.isFinite(row.state.price) && row.state.price === row.price
  && (row.state.giftable === 0 || row.state.giftable === 1)
  && (row.state.isSelected === 0 || row.state.isSelected === 1)
);

export const removeBody = (rows, itemId) => {
  if (!Array.isArray(rows) || !rows.length) throw new Error('incomplete_cart_snapshot: no active rows');
  if (rows.some((row) => !cartRowIsComplete(row))) throw new Error('incomplete_cart_snapshot: malformed active row');
  if (new Set(rows.map((row) => row.itemId)).size !== rows.length) throw new Error('incomplete_cart_snapshot: duplicate item id');
  if (!rows.some((row) => row.itemId === itemId)) throw new Error('incomplete_cart_snapshot: target is absent');
  return new URLSearchParams({
    'submit.cart-actions': '1',
    pageAction: 'cart-actions',
    actionPayload: JSON.stringify([{ type: 'DELETE_START', payload: { itemId, list: 'activeItems', relatedItemIds: [], isPrimeAsin: false } }]),
    hasMoreItems: 'false',
    addressId: '',
    addressZip: '',
    displayedSavedItemNum: '0',
    activeItems: JSON.stringify(rows.map((r) => r.state)),
    savedItems: '[]',
  }).toString();
};

export const cartRemovalPreserved = (before, after, targetItemId) => {
  if (!Array.isArray(before) || !Array.isArray(after)) return { ok: false, reason: 'unreadable_snapshot' };
  const target = before.find((row) => row.itemId === targetItemId);
  if (!target) return { ok: false, reason: 'target_missing_before' };
  if (after.some((row) => row.itemId === targetItemId)) return { ok: false, reason: 'target_still_in_cart' };
  const expected = before.filter((row) => row.itemId !== targetItemId);
  if (after.length !== expected.length) return { ok: false, reason: 'non_target_set_changed' };
  const afterById = new Map(after.map((row) => [row.itemId, row]));
  if (afterById.size !== after.length) return { ok: false, reason: 'duplicate_item_id_after' };
  for (const row of expected) {
    const found = afterById.get(row.itemId);
    if (!found) return { ok: false, reason: 'non_target_missing' };
    const beforeQuantity = Number(row.quantity ?? row.qty);
    const afterQuantity = Number(found.quantity ?? found.qty);
    if (found.asin !== row.asin) return { ok: false, reason: 'non_target_asin_changed' };
    if (afterQuantity !== beforeQuantity) return { ok: false, reason: 'non_target_quantity_changed' };
  }
  return { ok: true, reason: null };
};

// --- a DOM-shaped reader over raw bytes --------------------------------------
// Four reads -- product, offers, reviews, orders -- opened a browser until
// 2026-09-16 for no reason other than that nobody had written their extractor.
// The schemas had been measured and verified; only the runtime still navigated.
// These functions close that gap, and they follow the same rule the search and
// cart extractors follow: produce the SAME raw shape the page.evaluate scraper
// produces, so the one normalizer downstream stays the only place the output
// contract is decided.
//
// Scripts, styles and comments come out first. Amazon ships roughly 1.2 MB of
// inline JavaScript on a product page, and that JavaScript contains literal
// "</div>" strings. A tag walker that counts those walks off the end of the
// document and returns a fragment that looks plausible and is not.
export const clean = (html) => String(html ?? '')
  .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
  .replace(/<!--[\s\S]*?-->/g, ' ');

export const text = strip;

// innerText, not textContent. The browser scraper reads several of these fields
// with .innerText, which SKIPS hidden subtrees, and Amazon's product page ships
// every buybox fact at least twice: once visibly, once inside an aok-hidden
// truncation anchor, and once more inside an a-popover-preload. Reading the raw
// bytes instead returns "Ships from Amazon Amazon Ships from Amazon", which is
// not a cosmetic difference: offerFacts slices values between labels, so the
// duplicates land inside soldBy and returns as real content. This is the same
// failure `untwice` fixes on a cart row, generalized.
const HIDDEN = /(?:^|\s)(?:aok-hidden|a-popover-preload|aok-offscreen|a-hidden)(?:\s|$)/;
export const visible = (html) => {
  const src = String(html ?? '').replace(/<([a-zA-Z][\w-]*)\b([^>]*\bstyle="[^"]*display\s*:\s*none[^"]*"[^>]*)>/g, '<$1 class="aok-hidden"$2>');
  const cuts = [];
  for (const m of src.matchAll(/class="([^"]*)"/g)) {
    if (!HIDDEN.test(m[1])) continue;
    const open = src.lastIndexOf('<', m.index);
    if (open < 0 || cuts.some(([a, b]) => open >= a && open < b)) continue;
    const el = elementAt(src, open);
    if (el && el.open.includes(m[0])) cuts.push([open, el.end]);
  }
  if (!cuts.length) return src;
  cuts.sort((a, b) => a[0] - b[0]);
  let out = '';
  let at = 0;
  for (const [a, b] of cuts) {
    if (a < at) continue;
    out += `${src.slice(at, a)} `;
    at = b;
  }
  return out + src.slice(at);
};

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

// Where the opening tag that starts at `start` ends. Quote-aware, because an
// attribute value is allowed to contain '>' and Amazon's data-a-popover does.
const tagEnd = (html, start) => {
  let quote = null;
  for (let i = start + 1; i < html.length; i++) {
    const c = html[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '>') return i;
  }
  return -1;
};

// The element whose opening tag begins at `start`, as { tag, open, inner,
// outer, end }. Returns null rather than throwing on anything malformed: every
// caller is on the direct path, where an unreadable page is a fallback reason
// and a crash is a broken command.
export const elementAt = (html, start) => {
  if (html[start] !== '<') return null;
  const name = /^<([a-zA-Z][\w:-]*)/.exec(html.slice(start, start + 40))?.[1];
  if (!name) return null;
  const close = tagEnd(html, start);
  if (close < 0) return null;
  const open = html.slice(start, close + 1);
  const tag = name.toLowerCase();
  if (VOID.has(tag) || open.endsWith('/>')) return { tag, open, inner: '', outer: open, end: close + 1 };
  const re = new RegExp(`<${tag}\\b|</${tag}\\s*>`, 'gi');
  re.lastIndex = close + 1;
  let depth = 1;
  let hit;
  while ((hit = re.exec(html))) {
    if (hit[0][1] === '/') {
      if (--depth === 0) return { tag, open, inner: html.slice(close + 1, hit.index), outer: html.slice(start, re.lastIndex), end: re.lastIndex };
      continue;
    }
    const e = tagEnd(html, hit.index);
    if (e < 0) break;
    if (html[e - 1] !== '/') depth++;
    re.lastIndex = e + 1;
  }
  return null;
};

// Every element carrying attr="value" EXACTLY, in document order. The closing
// quote is part of the needle on purpose: matching the prefix "id=\"aod-offer"
// picks up #aod-offer-heading and #aod-offer-soldBy as if each were an offer,
// which is the same bug the browser scraper's comment warns about.
export const allWithAttr = (html, attr, value) => {
  const needle = `${attr}="${value}"`;
  const out = [];
  const seen = new Set();
  let at = html.indexOf(needle);
  while (at >= 0) {
    const open = html.lastIndexOf('<', at);
    if (open >= 0 && !seen.has(open)) {
      const el = elementAt(html, open);
      if (el && el.open.includes(needle)) { seen.add(open); out.push({ ...el, start: open }); }
    }
    at = html.indexOf(needle, at + 1);
  }
  return out;
};

// querySelector semantics: the first one in document order, or null.
export const byId = (html, id) => allWithAttr(html, 'id', id)[0] ?? null;

// A class ATTRIBUTE holds a space-separated token list, so "a-price" must not
// match "a-price-whole". Matching the substring collapses the buybox's real
// price into its own decimal point.
export const allWithClass = (html, cls) => {
  const token = new RegExp(`(?:^|\\s)${cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
  const out = [];
  const seen = new Set();
  for (const m of html.matchAll(/class="([^"]*)"/g)) {
    if (!token.test(m[1])) continue;
    const open = html.lastIndexOf('<', m.index);
    if (open < 0 || seen.has(open)) continue;
    const el = elementAt(html, open);
    if (el && el.open.includes(m[0])) { seen.add(open); out.push({ ...el, start: open }); }
  }
  return out;
};

export const firstWithClass = (html, cls) => allWithClass(html, cls)[0] ?? null;

// --- product -----------------------------------------------------------------
// Amazon leaves .a-offscreen empty on the reinvented buybox and splits the
// number across .a-price-whole and .a-price-fraction, so both are read. A strike
// price is the LIST price and is never the answer.
const priceIn = (frag) => {
  if (!frag) return null;
  for (const el of allWithClass(frag, 'a-price')) {
    if (/data-a-strike="true"/.test(el.open)) continue;
    const off = /class="[^"]*\ba-offscreen\b[^"]*"[^>]*>([^<]*)</.exec(el.inner)?.[1];
    if (off && off.includes('$')) return strip(off);
    const whole = /class="[^"]*\ba-price-whole\b[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(el.inner)?.[1]?.replace(/\D/g, '');
    const frac = /class="[^"]*\ba-price-fraction\b[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(el.inner)?.[1]?.replace(/\D/g, '');
    if (whole) return `$${whole}.${frac || '00'}`;
  }
  return null;
};

// A selector LIST picks the first match in document order across all of its
// arms, not the first arm that matches anything. Getting that backwards makes
// the two paths disagree on pages that carry both ids.
const firstIdOf = (html, ...ids) => ids
  .map((id) => allWithAttr(html, 'id', id)[0])
  .filter(Boolean)
  .sort((a, b) => a.start - b.start)[0] ?? null;

export const productFromHtml = (raw, finalUrl = '') => {
  const html = clean(raw);
  const core = firstIdOf(html, 'corePriceDisplay_desktop_feature_div', 'corePrice_feature_div', 'price');
  const delivery = firstIdOf(html, 'deliveryBlockMessage', 'mir-layout-DELIVERY_BLOCK');
  const offerBlock = firstIdOf(html, 'offer-display-features', 'tabular-buybox');
  const specs = {};
  const specSection = byId(html, 'productDetails_techSpec_section_1');
  if (specSection) {
    for (const row of [...specSection.inner.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)]) {
      const k = strip(/<th\b[^>]*>([\s\S]*?)<\/th>/i.exec(row[0])?.[1] ?? '');
      const v = strip(/<td\b[^>]*>([\s\S]*?)<\/td>/i.exec(row[0])?.[1] ?? '').replace(/[‎‏]+/g, ' ').trim();
      if (k && v) specs[k] = v.slice(0, 80);
    }
  }
  const bullets = byId(html, 'feature-bullets');
  // document.body.innerText, near enough. The <head> is excluded deliberately:
  // including it puts the <title> element's text at character 0, which is where
  // the not-found predicate looks.
  const bodyAt = html.search(/<body\b/i);
  const bodyEl = bodyAt >= 0 ? elementAt(html, bodyAt) : null;
  const body = strip(visible((bodyEl?.inner ?? html).slice(0, 200000))).slice(0, 4000);
  return {
    asin: (String(finalUrl).match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/) || [])[1] ?? null,
    title: strip(byId(html, 'productTitle')?.inner ?? '') || null,
    brand: strip(byId(html, 'bylineInfo')?.inner ?? '') || null,
    price: priceIn(core?.inner),
    was: strip(/class="[^"]*\bbasisPrice\b[^"]*"[\s\S]{0,400}?\ba-offscreen\b[^>]*>([^<]*)</.exec(html)?.[1] ?? '') || null,
    savings: strip(firstWithClass(html, 'savingsPercentage')?.inner ?? '') || null,
    rating: attrOf(byId(html, 'acrPopover')?.open ?? '', 'title') || strip(byId(html, 'acrPopover')?.inner ?? '') || null,
    reviews: strip(byId(html, 'acrCustomerReviewText')?.inner ?? '') || null,
    availability: strip(/<span\b[^>]*>([\s\S]*?)<\/span>/i.exec(byId(html, 'availability')?.inner ?? '')?.[1] ?? '') || null,
    merchant: strip(byId(html, 'merchant-info')?.inner ?? '') || null,
    delivery: strip(delivery?.inner ?? '') || null,
    offerBlock: strip(visible(offerBlock?.inner ?? '')),
    coupon: strip(firstWithClass(html, 'couponLabelText')?.inner ?? '')
      || strip(/id="promoPriceBlockMessage"[\s\S]{0,2000}?class="[^"]*\ba-color-success\b[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(html)?.[1] ?? '') || null,
    features: bullets
      ? [...bullets.inner.matchAll(/<li\b[^>]*>[\s\S]*?class="[^"]*\ba-list-item\b[^"]*"[^>]*>([\s\S]*?)<\/span>/gi)]
        .map((m) => strip(m[1]).slice(0, 180)).filter(Boolean).slice(0, 6)
      : [],
    specs,
    variants: variantsFromHtml(html).slice(0, 12),
    buyable: Boolean(byId(html, 'add-to-cart-button')),
    hasOtherOffers: Boolean(byId(html, 'aod-ingress-link') || byId(html, 'buybox-see-all-buying-choices') || /href="[^"]*\/gp\/offer-listing\//.test(html)),
    notFound: /page you requested could not be found|we couldn't find that page/i.test(body.slice(0, 400)),
  };
};

// Variant swatches are <li> carrying either data-defaultasin or a data-dp-url
// the asin can be read out of, exactly as the DOM scraper reads them.
const variantsFromHtml = (html) => {
  const out = [];
  for (const m of html.matchAll(/<li\b[^>]*\bdata-(?:defaultasin|dp-url)="[^"]*"[^>]*>/gi)) {
    const open = m[0];
    const asin = attrOf(open, 'data-defaultasin') || (attrOf(open, 'data-dp-url') ?? '').match(/\/dp\/([A-Z0-9]{10})/)?.[1] || null;
    if (!asin) continue;
    const el = elementAt(html, m.index);
    const label = unentity(attrOf(open, 'title') ?? '') || strip(visible(el?.inner ?? ''));
    out.push({
      asin,
      label: label.replace(/^Click to select\s*/i, '').replace(/\s+/g, ' ').trim().slice(0, 40),
      selected: (attrOf(open, 'class') ?? '').includes('swatchSelect'),
    });
  }
  return out;
};

// --- offers ------------------------------------------------------------------
// The endpoint is the aodAjaxMain FRAGMENT, not /gp/offer-listing/{asin}. That
// URL 301s to a 2.9 MB product document containing zero offers; the browser only
// ever showed offers because it then fired this request by itself. See the
// "supersedes" block in schemas/amazon.com/v1/offers.json.
const offerDump = (el) => {
  const inner = visible(el.inner);
  const txt = (id) => {
    const found = byId(inner, id);
    return found ? strip(found.inner) || null : null;
  };
  return {
    price: priceIn(inner),
    condition: txt('aod-offer-heading'),
    soldBy: txt('aod-offer-soldBy'),
    shipsFrom: txt('aod-offer-shipsFrom'),
    delivery: strip(firstWithClass(inner, 'aod-delivery-promise')?.inner ?? '') || null,
  };
};

export const offersFromHtml = (raw, finalUrl = '') => {
  const html = clean(raw);
  const headingEl = firstIdOf(html, 'aod-filter-offer-count-string', 'aod-offer-list-heading');
  const pinned = byId(html, 'aod-pinned-offer');
  return {
    heading: strip(headingEl?.inner ?? ''),
    // Only the browser path can observe this: it is the redirect Amazon serves
    // when one seller is the only seller. The fragment endpoint never redirects,
    // so direct answers the same question by counting.
    onlySeller: /\/dp\/|olp-opf-redir/.test(String(finalUrl)),
    pinned: pinned ? offerDump(pinned) : null,
    offers: allWithAttr(html, 'id', 'aod-offer').map(offerDump),
  };
};

// --- reviews -----------------------------------------------------------------
export const reviewsFromHtml = (raw) => {
  const html = clean(raw);
  const hook = (scope, name) => allWithAttr(scope, 'data-hook', name)[0] ?? null;
  const histogram = byId(html, 'histogramTable');
  return {
    summary: strip(hook(html, 'rating-out-of-text')?.inner ?? ''),
    total: strip(hook(html, 'total-review-count')?.inner ?? ''),
    breakdown: [
      ...(histogram ? [...histogram.inner.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].map((m) => strip(visible(m[0]))) : []),
      ...allWithAttr(html, 'data-hook', 'cr-filter-info-review-rating-count').map((e) => strip(e.inner)),
    ].filter(Boolean).slice(0, 6),
    reviews: allWithAttr(html, 'data-hook', 'review').slice(0, 10).map((card) => {
      const r = card.inner;
      const starEl = hook(r, 'review-star-rating') ?? hook(r, 'cmps-review-star-rating');
      return {
        rating: strip(/class="[^"]*\ba-icon-alt\b[^"]*"[^>]*>([^<]*)</.exec(starEl?.inner ?? '')?.[1] ?? '') || null,
        title: strip(visible(hook(r, 'review-title')?.inner ?? '')).replace(/^[\d.]+ out of 5 stars\s*/i, '').trim() || null,
        date: strip(hook(r, 'review-date')?.inner ?? '') || null,
        verified: Boolean(hook(r, 'avp-badge')),
        helpful: strip(hook(r, 'helpful-vote-statement')?.inner ?? '') || null,
        body: strip(visible(hook(r, 'review-body')?.inner ?? '')).slice(0, 300) || null,
      };
    }),
  };
};

// --- orders ------------------------------------------------------------------
// The only read that is genuinely login-walled, so it is also the cheapest live
// proof that a replayed jar is still authenticated.
export const ordersFromHtml = (raw, finalUrl = '') => {
  const html = clean(raw);
  const body = strip(html);
  // "There's a problem displaying your orders right now" ships on EVERY orders
  // page inside a div that carries page-banner--hidden-by-default. Reading the
  // sentence alone reports an outage on a healthy account.
  const problemEl = byId(html, 'problem-displaying-orders-page-banner');
  const timeFilter = firstIdOf(html, 'time-filter') ?? allWithAttr(html, 'name', 'timeFilter')[0] ?? null;
  const cards = [...allWithClass(html, 'order-card'), ...allWithClass(html, 'js-order-card')]
    .filter((c, i, all) => all.findIndex((o) => o.outer === c.outer) === i)
    .filter((c) => strip(visible(c.inner)).length > 80);
  return {
    periods: [...(timeFilter?.inner ?? '').matchAll(/<option\b[^>]*value="([^"]*)"[^>]*>([\s\S]*?)<\/option>/gi)]
      .map((m) => ({ value: m[1], label: strip(m[2]) })).filter((p) => p.value),
    placed: (body.match(/(\d+)\s+orders? placed in/) || [])[1] ?? null,
    empty: /looks like you haven'?t placed an order/i.test(body),
    signedOut: SIGNIN_REDIRECT.test(String(finalUrl)) || /<input\b[^>]*type="password"/i.test(html),
    degraded: Boolean(problemEl) && !(attrOf(problemEl.open, 'class') ?? '').includes('page-banner--hidden-by-default'),
    orders: cards.map((c) => {
      const t = strip(visible(c.inner));
      return {
        id: (t.match(/\d{3}-\d{7}-\d{7}/) || [])[0] ?? null,
        placed: (t.match(/ORDER PLACED\s+([A-Za-z]+ \d{1,2}, \d{4})/i) || [])[1] ?? null,
        total: (t.match(/TOTAL\s+(\$[\d,.]+)/i) || [])[1] ?? null,
        shipTo: (t.match(/SHIP TO\s+([A-Za-z .]+?)(?:\s+ORDER|\s+#|$)/i) || [])[1] ?? null,
        status: (t.match(/(Delivered[^.]{0,24}|Arriving[^.]{0,24}|Shipped|Cancelled|Refunded|Not Yet Shipped)/i) || [])[1] ?? null,
        items: [...new Set([...c.inner.matchAll(/href="([^"]*\/(?:dp|product)\/[A-Z0-9]{10}[^"]*)"/g)]
          .map((m) => (m[1].match(/\/(?:dp|product)\/([A-Z0-9]{10})/) || [])[1]).filter(Boolean))].slice(0, 6),
        titles: [...allWithClass(c.inner, 'yohtmlc-product-title'), ...[...c.inner.matchAll(/class="[^"]*product-title[^"]*"/g)].map((m) => elementAt(c.inner, c.inner.lastIndexOf('<', m.index))).filter(Boolean)]
          .map((e) => strip(e.inner)).filter(Boolean).slice(0, 6),
      };
    }),
  };
};
