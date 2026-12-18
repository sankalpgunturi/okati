// The four reads that used to open a browser for no reason.
//
// product, offers, reviews and orders each had a measured schema and a verified
// HTTP contract on 2026-09-16 and used none of it: okati.mjs routed all four
// through Browserbase unconditionally, so "we indexed the APIs" described the
// repo and not the runtime. These tests exist so that cannot come back quietly.
//
// Fixtures are hand-built, following the rule in direct.test.mjs: structure
// copied faithfully from live markup, contents invented. A real orders page is
// Sankalp's purchase history and a real product page carries a live session id
// in a hidden input, so neither belongs in git.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  productFromHtml, offersFromHtml, reviewsFromHtml, ordersFromHtml,
  visible, allWithAttr, allWithClass, byId, elementAt, clean, fallbackReason, loadSchema,
} from '../direct.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// --- fixtures ----------------------------------------------------------------
const PRODUCT = `<html><head><title>x</title></head><body>
<script>var junk = "</div></body></html>";</script>
<div id="availability" class="a-section"><span class="a-size-medium a-color-success">In Stock</span></div>
<span id="add-to-cart-button"></span>
<div id="deliveryBlockMessage"><span>FREE delivery <b>Tuesday, March 4</b> on orders over $35</span></div>
<div id="offer-display-features">
  <div class="offer-display-feature-label"><span>Ships from</span></div>
  <div class="offer-display-feature-text"><span>Acme Logistics</span>
    <a class="a-link-normal aok-hidden"><span>Acme Logistics</span></a>
    <div class="a-popover-preload"><span>Ships from</span><div>Acme Logistics</div></div>
  </div>
  <div class="offer-display-feature-label"><span>Sold by</span></div>
  <div class="offer-display-feature-text"><span>Widgetworks</span>
    <div class="a-popover-preload"><span>Sold by</span><div>Widgetworks</div></div>
  </div>
  <div class="offer-display-feature-label"><span>Returns</span></div>
  <div class="offer-display-feature-text"><span>FREE 30-day refund/replacement</span></div>
</div>
<a id="aod-ingress-link" href="/gp/offer-listing/B000000001">New &amp; Used (3) from</a>
<h1><span id="productTitle"> Widget Hub, 5-in-1 </span></h1>
<a id="bylineInfo">Visit the Widgetworks Store</a>
<span id="acrPopover" title="4.4 out of 5 stars"><span class="a-icon-alt">4.4 out of 5 stars</span></span>
<span id="acrCustomerReviewText">(18,834)</span>
<div id="corePriceDisplay_desktop_feature_div">
  <span class="a-price a-text-price" data-a-strike="true"><span class="a-offscreen">$24.99</span></span>
  <span class="basisPrice"><span class="a-offscreen">$24.99</span></span>
  <span class="savingsPercentage">-20%</span>
  <span class="a-price"><span class="a-offscreen"> </span><span aria-hidden="true"><span class="a-price-symbol">$</span><span class="a-price-whole">19<span class="a-price-decimal">.</span></span><span class="a-price-fraction">99</span></span></span>
</div>
<div id="feature-bullets"><ul>
  <li class="a-spacing-mini"><span class="a-list-item"> Five ports </span></li>
  <li class="a-spacing-mini"><span class="a-list-item"> Pass-through charging </span></li>
</ul></div>
<div id="variation_color_name"><ul>
  <li data-defaultasin="B000000002" title="Click to select Black" class="swatchSelect swatchAvailable"><span>Black</span></li>
  <li data-dp-url="/dp/B000000003/ref=x" title="Click to select Silver" class="swatchAvailable"><span>Silver</span></li>
</ul></div>
<table id="productDetails_techSpec_section_1"><tr><th> Brand </th><td> Widgetworks </td></tr><tr><th> Ports </th><td> 5 </td></tr></table>
</body></html>`;

const offerCard = (id, price, condition, seller) => `
<div id="${id}" class="aod-information-block">
  <div id="aod-offer-heading"><span>${condition}</span></div>
  <div class="a-price"><span class="a-offscreen">${price}</span></div>
  <div id="aod-offer-soldBy"><span>Sold by</span> <a><span>${seller}</span></a></div>
  <div id="aod-offer-shipsFrom"><span>Ships from</span> <span>Amazon.com</span></div>
  <div class="aod-delivery-promise"><span>FREE delivery <b>Tuesday, March 4</b></span></div>
</div>`;

const OFFERS = `<div id="aod-container">
  <div id="aod-filter-offer-count-string">Sellers on Amazon</div>
  <div id="aod-pinned-offer" class="aod-pinned-offer">${offerCard('aod-offer-inner-pinned', '$19.99', 'New', 'Widgetworks')}</div>
  <div id="aod-offer-list">
    ${offerCard('aod-offer', '$13.98', 'Used - Like New', 'Widgetworks')}
    ${offerCard('aod-offer', '$16.52', 'Resale - Very Good', 'Resale Co')}
  </div>
</div>`;

const reviewCard = (id, stars, title, body, verified) => `
<li id="${id}" data-hook="review" class="review">
  <h5><a data-hook="review-title"><i data-hook="review-star-rating"><span class="a-icon-alt">${stars} out of 5 stars</span></i><span> ${title}</span></a></h5>
  <span data-hook="review-date">Reviewed in the United States on March 1, 2026</span>
  ${verified ? '<span data-hook="avp-badge">Verified Purchase</span>' : ''}
  <div data-hook="review-body"><span>${body}<span class="aok-hidden">Read more</span></span></div>
  <span data-hook="helpful-vote-statement">8 people found this helpful</span>
</li>`;

const REVIEWS = `<div id="cm_cr-review_list">
  <span data-hook="rating-out-of-text">4.4 out of 5</span>
  <div data-hook="total-review-count">18,834 global ratings</div>
  <ul>
    ${reviewCard('R1', '5.0', 'Works great', 'Small and reliable.', true)}
    ${reviewCard('R2', '2.0', 'Ran hot', 'Got warm under load.', false)}
  </ul>
</div>`;

const orderCard = (id, total, status) => `
<div class="order-card js-order-card">
  <div class="a-box"><span>ORDER PLACED</span> <span>March 1, 2026</span>
    <span>TOTAL</span> <span>${total}</span>
    <span>SHIP TO</span> <span>Test Buyer</span>
    <span>ORDER # ${id}</span>
    <span>${status}</span>
    <a href="/dp/B000000004/ref=x"><span class="yohtmlc-product-title">A Widget That Was Bought</span></a>
    <span class="aok-hidden">this row is duplicated for screen readers and must not be counted twice</span>
  </div>
</div>`;

const ordersPage = (cards, placed) => `<html><body>
<a id="nav-orders" href="/gp/css/order-history">your-orders</a>
<div class="your-orders-content-container">
<select id="time-filter" name="timeFilter">
  <option value="last30">last 30 days</option>
  <option value="months-3">past 3 months</option>
  <option value="year-2026">2026</option>
</select>
<span>${placed} orders placed in</span>
<style> .page-banner--hidden-by-default { display: none; } </style>
<div id="problem-displaying-orders-page-banner" class="a-box a-alert page-banner--hidden-by-default"><h4>There's a problem displaying your orders right now.</h4></div>
${cards}
</div></body></html>`;

// --- the reader --------------------------------------------------------------
test('inline javascript cannot fool the tag walker', () => {
  // The fixture's <script> contains a literal "</div></body></html>". A walker
  // that counts those returns a fragment that looks plausible and is not.
  const raw = productFromHtml(PRODUCT, 'https://www.amazon.com/dp/B000000001');
  assert.equal(raw.title, 'Widget Hub, 5-in-1');
  assert.equal(raw.buyable, true);
});

test('an attribute match is exact, so #aod-offer-heading is not an offer', () => {
  const html = clean(OFFERS);
  assert.equal(allWithAttr(html, 'id', 'aod-offer').length, 2);
  assert.equal(allWithAttr(html, 'id', 'aod-offer-heading').length, 3);
});

test('a class token match does not treat a-price-whole as an a-price', () => {
  const frag = '<span class="a-price-whole">19</span><span class="a-price">x</span>';
  assert.equal(allWithClass(frag, 'a-price').length, 1);
});

test('visible() drops the hidden duplicates innerText would never have shown', () => {
  // This is not cosmetic. offerFacts slices each value from its own label to the
  // next one, so a duplicated "Ships from Acme Logistics" lands INSIDE soldBy.
  const block = byId(clean(PRODUCT), 'offer-display-features');
  const seen = visible(block.inner).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  assert.equal(seen, 'Ships from Acme Logistics Sold by Widgetworks Returns FREE 30-day refund/replacement');
});

// --- the four extractors -----------------------------------------------------
test('product: every field the DOM scraper produces', () => {
  const raw = productFromHtml(PRODUCT, 'https://www.amazon.com/dp/B000000001');
  assert.equal(raw.asin, 'B000000001');
  assert.equal(raw.title, 'Widget Hub, 5-in-1');
  assert.equal(raw.brand, 'Visit the Widgetworks Store');
  assert.equal(raw.price, '$19.99', 'the struck-through list price is not the price');
  assert.equal(raw.was, '$24.99');
  assert.equal(raw.savings, '-20%');
  assert.equal(raw.rating, '4.4 out of 5 stars');
  assert.equal(raw.reviews, '(18,834)');
  assert.equal(raw.availability, 'In Stock');
  assert.equal(raw.buyable, true);
  assert.equal(raw.hasOtherOffers, true);
  assert.equal(raw.notFound, false);
  assert.deepEqual(raw.features, ['Five ports', 'Pass-through charging']);
  assert.deepEqual(raw.specs, { Brand: 'Widgetworks', Ports: '5' });
  assert.deepEqual(raw.variants, [
    { asin: 'B000000002', label: 'Black', selected: true },
    { asin: 'B000000003', label: 'Silver', selected: false },
  ]);
});

test('offers: the pinned offer and every aod-offer, with no child mistaken for one', () => {
  const raw = offersFromHtml(OFFERS, 'https://www.amazon.com/gp/product/ajax/aodAjaxMain');
  assert.equal(raw.heading, 'Sellers on Amazon');
  assert.equal(raw.onlySeller, false);
  assert.equal(raw.pinned.price, '$19.99');
  assert.equal(raw.pinned.condition, 'New');
  assert.equal(raw.offers.length, 2);
  assert.deepEqual(raw.offers.map((o) => o.price), ['$13.98', '$16.52']);
  assert.match(raw.offers[1].soldBy, /Resale Co/);
});

test('reviews: each card, with the star rating stripped off its own title', () => {
  const raw = reviewsFromHtml(REVIEWS);
  assert.equal(raw.summary, '4.4 out of 5');
  assert.equal(raw.total, '18,834 global ratings');
  assert.equal(raw.reviews.length, 2);
  assert.equal(raw.reviews[0].title, 'Works great');
  assert.equal(raw.reviews[0].rating, '5.0 out of 5 stars');
  assert.equal(raw.reviews[0].verified, true);
  assert.equal(raw.reviews[1].verified, false);
  assert.equal(raw.reviews[0].body, 'Small and reliable.', 'a hidden "Read more" is not part of the review');
});

test('orders: the period list comes off the page, not out of a table that goes stale', () => {
  const raw = ordersFromHtml(ordersPage(orderCard('123-4567890-1234567', '$33.98', 'Delivered March 3'), 1), 'https://www.amazon.com/your-orders/orders?timeFilter=year-2026');
  assert.deepEqual(raw.periods.map((p) => p.value), ['last30', 'months-3', 'year-2026']);
  assert.equal(raw.placed, '1');
  assert.equal(raw.signedOut, false);
  assert.equal(raw.orders.length, 1);
  assert.equal(raw.orders[0].id, '123-4567890-1234567');
  assert.equal(raw.orders[0].total, '$33.98');
  assert.equal(raw.orders[0].shipTo, 'Test Buyer');
  assert.deepEqual(raw.orders[0].items, ['B000000004']);
});

test('the orders outage banner ships on every page, so its words alone prove nothing', () => {
  const healthy = ordersFromHtml(ordersPage('', 0), 'https://www.amazon.com/your-orders/orders');
  assert.equal(healthy.degraded, false, 'a hidden-by-default banner is not an outage');
  assert.equal(healthy.empty, false);
  const real = ordersFromHtml(
    ordersPage('', 0).replace('a-alert page-banner--hidden-by-default', 'a-alert'),
    'https://www.amazon.com/your-orders/orders',
  );
  assert.equal(real.degraded, true);
});

test('a signed-out orders page is never read as an account with no orders', () => {
  const raw = ordersFromHtml('<html><body><input type="password" name="p"/></body></html>', 'https://www.amazon.com/ap/signin');
  assert.equal(raw.signedOut, true);
});

// --- every fallback reason ---------------------------------------------------
const res = (over) => ({ status: 200, url: 'https://www.amazon.com/dp/B000000001', body: '<div id="productTitle">x</div>', ...over });

test('every fallback reason a direct read can emit, one at a time', () => {
  const product = loadSchema('product');
  const reviews = loadSchema('reviews');
  const orders = loadSchema('orders');

  assert.equal(fallbackReason(product, res()), null, 'a good response does not fall back');
  assert.equal(fallbackReason(product, res({ status: 404 })), 'http_404');
  assert.equal(fallbackReason(product, res({ status: 503 })), 'http_503');
  assert.equal(fallbackReason(product, res({ body: 'Enter the characters you see below' })), 'robot_check');
  assert.equal(fallbackReason(product, res({ url: 'https://www.amazon.com/ap/signin?x=1' })), 'session_expired');
  // Measured 2026-09-16: /product-reviews with no cookie answers 200 and lands
  // on /ax/claim with zero reviews. Naming it is the difference between an
  // access decision and an apparent parser bug.
  assert.equal(fallbackReason(reviews, res({ url: 'https://www.amazon.com/ax/claim?arb=1', body: '' })), 'interstitial');
  assert.match(fallbackReason(product, res({ body: '<html>nothing here</html>' })), /^predicate_failed/);
  assert.equal(
    fallbackReason(orders, res({ url: 'https://www.amazon.com/your-orders/orders', body: 'your-orders Sign in to your account' })),
    'session_expired',
    'a 200 that still offers to sign you in has not answered the question',
  );
});

// --- the regression this file exists for -------------------------------------
const okatiSource = readFileSync(join(ROOT, 'okati.mjs'), 'utf8');
const bodyOf = (name) => {
  const at = okatiSource.indexOf(`const ${name} = async (`);
  assert.ok(at > 0, `${name} not found`);
  const end = okatiSource.indexOf('\n};', at);
  return okatiSource.slice(at, end);
};

test('each of the four handlers tries the direct path BEFORE opening a browser', () => {
  for (const [handler, executor] of [
    ['amazonProduct', 'directProduct'],
    ['amazonOffers', 'directOffers'],
    ['amazonReviews', 'directReviews'],
    ['amazonOrders', 'directOrders'],
  ]) {
    const body = bodyOf(handler);
    const fast = body.indexOf(`await ${executor}(`);
    const browser = body.indexOf('await openSession(');
    assert.ok(fast > 0, `${handler} never calls ${executor}`);
    assert.ok(browser > 0, `${handler} must keep the browser as its fallback`);
    assert.ok(fast < browser, `${handler} opens a browser before trying ${executor}`);
  }
});

// A stubbed transport, so the assertion can be about what was NOT requested.
const withStub = async (routes, fn, { jar = true } = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'okati-test-'));
  mkdirSync(join(home, 'session'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'credentials.json'),
    JSON.stringify({ apiBase: 'https://okati-test.invalid', token: 'test-token', account: 'test' }), { mode: 0o600 });
  if (jar) {
    writeFileSync(join(home, 'session', 'amazon.com.cookies'),
      JSON.stringify({ savedAt: Date.now(), epoch: 1, cookies: [{ name: 'session-id', value: '000-0000000-0000000' }] }), { mode: 0o600 });
  }
  const prevHome = process.env.OKATI_HOME;
  const prevFetch = globalThis.fetch;
  process.env.OKATI_HOME = home;
  const asked = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    // Host, not substring: the service's own call carries ?domain=amazon.com.
    let host = '';
    try { host = new URL(u).hostname; } catch { /* keep '' */ }
    asked.push({ url: u, host, cookie: opts.headers?.cookie ?? null });
    for (const [match, reply] of routes) {
      if (u.includes(match)) return reply(u);
    }
    throw new Error(`no stub for ${u}`);
  };
  try {
    // A fresh module graph each time: okati.mjs reads its credentials and
    // memoizes the auth epoch at import.
    const okati = await import(`../okati.mjs?stub=${Math.random()}`);
    return await fn(okati, asked);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevHome === undefined) delete process.env.OKATI_HOME; else process.env.OKATI_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
};

const ok = (body) => (u) => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } , });
const jsonOk = (obj) => () => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
const EPOCH = ['/v1/auth/state', jsonOk({ ok: true, epoch: 1 })];
// Any request for a browser fails the test where it happens, by name.
const NO_BROWSER = ['/v1/browser', () => { throw new Error('a successful direct read asked the service for a browser'); }];

test('a successful direct read never asks the okati service for a browser', async () => {
  await withStub([
    EPOCH, NO_BROWSER,
    ['/dp/', ok(PRODUCT)],
    ['aodAjaxMain', ok(OFFERS)],
    ['/product-reviews/', ok(REVIEWS)],
    ['/your-orders/', ok(ordersPage(orderCard('123-4567890-1234567', '$33.98', 'Delivered'), 1))],
  ], async (okati, asked) => {
    assert.ok(await okati.directProduct('B000000001'), 'product fell back');
    assert.ok(await okati.directOffers('B000000001'), 'offers fell back');
    assert.ok(await okati.directReviews('B000000001', okati.reviewsUrl('B000000001', {})), 'reviews fell back');
    assert.ok(await okati.directOrders('months-3'), 'orders fell back');
    assert.equal(asked.filter((a) => a.url.includes('/v1/browser')).length, 0);
    assert.equal(asked.filter((a) => a.host.endsWith('amazon.com')).length, 4, 'one HTTP request per read, no more');
  });
});

test('a public read works with no cookie jar at all, and still opens no browser', async () => {
  // The expensive half of the 2026-09-16 bug: a machine that has never signed
  // in was creating a remote browser session to fetch a public document.
  await withStub([
    EPOCH, NO_BROWSER,
    ['/dp/', ok(PRODUCT)],
    ['aodAjaxMain', ok(OFFERS)],
    ['/product-reviews/', ok(REVIEWS)],
  ], async (okati, asked) => {
    assert.ok(await okati.directProduct('B000000001'));
    assert.ok(await okati.directOffers('B000000001'));
    assert.ok(await okati.directReviews('B000000001', okati.reviewsUrl('B000000001', {})));
    const amazon = asked.filter((a) => a.host.endsWith('amazon.com'));
    assert.equal(amazon.length, 3);
    for (const a of amazon) assert.ok(!a.cookie, 'an anonymous read must send no cookie header');
  }, { jar: false });
});

test('orders has no anonymous form, so with no jar it falls back without requesting anything', async () => {
  await withStub([EPOCH, NO_BROWSER], async (okati, asked) => {
    assert.equal(await okati.directOrders('months-3'), null);
    assert.equal(asked.filter((a) => a.host.endsWith('amazon.com')).length, 0,
      'an authenticated read with no session must not be attempted at all');
  }, { jar: false });
});

test('each failure mode falls back and names itself, without reaching for a browser', async () => {
  const cases = [
    ['robot_check', ok('Enter the characters you see below')],
    ['http_503', () => new Response('nope', { status: 503 })],
    ['extracted_nothing', ok('<div id="productTitle"> </div>')],
  ];
  for (const [expected, reply] of cases) {
    await withStub([EPOCH, NO_BROWSER, ['/dp/', reply]], async (okati, asked) => {
      assert.equal(await okati.directProduct('B000000001'), null, expected);
      assert.ok(okati.fellBack.some((f) => f === `product: ${expected}`),
        `expected "product: ${expected}", got ${JSON.stringify(okati.fellBack)}`);
      assert.equal(asked.filter((a) => a.url.includes('/v1/browser')).length, 0);
    });
  }
});

test('a transport failure is a fallback reason, never a crash', async () => {
  await withStub([EPOCH, NO_BROWSER, ['/dp/', () => { throw new Error('socket hang up'); }]], async (okati) => {
    assert.equal(await okati.directProduct('B000000001'), null);
    assert.ok(okati.fellBack.some((f) => f.startsWith('product: unreachable')));
  });
});

// --- the output contract is decided in one place -----------------------------
test('both extractors are held to one field list, read off the DOM scraper itself', () => {
  // The two paths agree only as long as they produce the same raw shape. This
  // reads scrapeProduct's own returned keys out of okati.mjs rather than
  // restating them here, so adding a field to one side and not the other fails.
  const at = okatiSource.indexOf('const scrapeProduct = () => {');
  const body = okatiSource.slice(at, okatiSource.indexOf('\n};', at));
  const ret = body.slice(body.indexOf('return {'));
  const domFields = [...ret.matchAll(/^    ([a-zA-Z]+):/gm)].map((m) => m[1]);
  assert.ok(domFields.length > 15, `read ${domFields.length} fields off scrapeProduct`);
  const raw = productFromHtml(PRODUCT, 'https://www.amazon.com/dp/B000000001');
  assert.deepEqual(Object.keys(raw).sort(), [...domFields].sort());
});
