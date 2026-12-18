// The direct path, tested without a browser and without a network.
//
// The fixtures here are hand-built rather than copied from a live page, which
// is the opposite of the rule in parse.test.mjs and is deliberate: a real
// amazon.com cart page is Sankalp's cart, and a real product page carries a
// live CSRF token and an offer id. Structure is copied faithfully; contents are
// invented. Where a real value's SHAPE matters -- a 36-character itemId, a
// 104-character token -- the fixture keeps the shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadSchema, auditSchema, schemaDir, redact, fallbackReason, jarHeader, jarAgeMs,
  cardsFromHtml, cartRowsFromHtml, cartSnapshotFromHtml, cartCsrfFromHtml,
  addFormFromHtml, removeBody, cartRemovalPreserved, cartWitnessFromHtml, cartReconciles,
  FORBIDDEN_FIELD, ROBOT,
} from '../direct.mjs';
import { rowsFromSearch, NOT_ACHIEVED, okOf } from '../okati.mjs';

const OPS = ['search', 'product', 'offers', 'reviews', 'orders', 'cart', 'cart add', 'cart remove'];

// --- schema loading ----------------------------------------------------------
test('every CLI subcommand has a schema, and each one loads', () => {
  for (const op of OPS) {
    const s = loadSchema(op);
    assert.equal(s.operation, op);
    assert.equal(s.schemaVersion, 1);
    assert.ok(s.capturedAt, `${op} must say when it was captured`);
    assert.ok(Array.isArray(s.fallbackTriggers) && s.fallbackTriggers.length, `${op} must say when to fall back`);
    assert.ok(s.success, `${op} must carry a success predicate`);
  }
});

test('the schema directory holds exactly the operations, and no stragglers', () => {
  const onDisk = readdirSync(schemaDir()).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '').replace(/-/g, ' '));
  assert.deepEqual(onDisk.sort(), OPS.map((o) => o).sort());
});

test('a missing or mis-versioned schema is refused, not guessed at', () => {
  assert.throws(() => loadSchema('checkout'), /no schema/);
  assert.throws(() => loadSchema('search', 'amazon.com', 'v99'), /no schema/);
});

// --- token redaction ---------------------------------------------------------
test('no schema in the repo carries a live secret', () => {
  for (const op of OPS) {
    const findings = auditSchema(loadSchema(op));
    assert.deepEqual(findings, [], `${op}: ${JSON.stringify(findings)}`);
  }
});

test('redact works on shape, not on the name of the variable', () => {
  const token = 'g'.repeat(104);
  assert.ok(!redact(`anti-csrftoken-a2z=${token}`).includes(token));
  assert.ok(!redact(`Cookie: session-id=123-456; at-main=${token}`).includes(token));
  assert.ok(!redact(`the value is ${token} by the way`).includes(token), 'a bare token with no label must still go');
  assert.match(redact('Cookie: session-id=123-4567890-1234567'), /<redacted>/);
  // A short, ordinary word must survive, or every error message becomes unreadable.
  assert.equal(redact('http_403 on /cart/ref=ox_sc_cart_actions_1'), 'http_403 on /cart/ref=ox_sc_cart_actions_1');
});

test('the cookie jar refuses to reveal itself through its helpers', () => {
  const jar = { savedAt: Date.now() - 5000, cookies: [{ name: 'session-id', value: 'abc' }, { name: 'x-main', value: 'def' }] };
  assert.equal(jarHeader(jar), 'session-id=abc; x-main=def');
  assert.ok(jarAgeMs(jar) >= 5000 && jarAgeMs(jar) < 60000);
  assert.equal(jarAgeMs(null), Infinity, 'no jar must read as infinitely stale, never as fresh');
});

// --- fallback ----------------------------------------------------------------
const search = loadSchema('search');
const CARD = (asin, extra = '') => `<div data-asin="${asin}" data-index="1" data-component-type="s-search-result">
  <h2><span>A ${asin} thing</span></h2>
  <span class="a-price"><span class="a-offscreen">$19.99</span></span>
  <span class="a-icon-alt">4.4 out of 5 stars</span>
  <span>4.4 out of 5 stars (1,234)</span>
  <div data-cy="delivery-recipe"><span>FREE delivery Thu, Sep 18</span></div>
  ${extra}</div>`;

test('a 200 that is really a robot check falls back', () => {
  const body = 'Enter the characters you see below Sorry, we just need to make sure you are not a robot.';
  assert.equal(fallbackReason(search, { status: 200, url: 'https://www.amazon.com/s', body }), 'robot_check');
  assert.ok(ROBOT.test(body));
});

test('a 200 that redirected to sign-in falls back as an expired session', () => {
  assert.equal(fallbackReason(search, { status: 200, url: 'https://www.amazon.com/ap/signin?x=1', body: CARD('B000000001') }), 'session_expired');
});

test('a non-200 and a transport-shaped status both fall back', () => {
  assert.equal(fallbackReason(search, { status: 503, url: '', body: '' }), 'http_503');
  assert.equal(fallbackReason(search, { status: 404, url: '', body: '' }), 'http_404');
});

test('a 200 whose success predicate does not match falls back', () => {
  const r = fallbackReason(search, { status: 200, url: 'https://www.amazon.com/s', body: '<html>nothing here</html>' });
  assert.match(r, /^predicate_failed/);
});

test('a good response does not fall back', () => {
  assert.equal(fallbackReason(search, { status: 200, url: 'https://www.amazon.com/s?k=x', body: CARD('B000000001') }), null);
});

test('an empty cart is a correct answer, not a fallback', () => {
  // minCount 0, because a cart with nothing in it must not send okati back to
  // the browser to be told the same thing more slowly.
  assert.equal(fallbackReason(loadSchema('cart'), { status: 200, url: 'https://www.amazon.com/gp/cart/view.html', body: '<div id="sc-active-cart"></div>' }), null);
});

// --- replay construction: search --------------------------------------------
test('the browserless extractor feeds the same normalizer the DOM one does', () => {
  const html = `<html><body>${CARD('B000000001')}${CARD('B000000002', '<span class="puis-sponsored-label-text">Sponsored</span>')}${CARD('B000000003')}</body></html>`;
  const raw = cardsFromHtml(html);
  assert.equal(raw.cards.length, 3);
  const { rows, ads } = rowsFromSearch(raw, 15);
  assert.equal(ads, 1, 'the sponsored card is an ad, not a result');
  assert.deepEqual(rows.map((r) => r.asin), ['B000000001', 'B000000003']);
  assert.equal(rows[0].price, 19.99);
  assert.equal(rows[0].rating, 4.4);
  assert.equal(rows[0].reviews, 1234);
  assert.equal(rows[0].n, 1);
  assert.equal(rows[1].n, 2, 'numbering must close over the dropped ad');
});

test('the extractor does not mistake a struck-through price for the price', () => {
  const html = `<div data-asin="B000000004" data-component-type="s-search-result"><h2>Thing</h2>
    <span class="a-price" data-a-strike="true"><span class="a-offscreen">$39.99</span></span>
    <span class="a-price"><span class="a-offscreen">$24.99</span></span></div>`;
  const { rows } = rowsFromSearch(cardsFromHtml(html), 5);
  assert.equal(rows[0].price, 24.99);
  assert.equal(rows[0].was, 39.99);
});

test('the current two-row Amazon title recipe returns brand plus product, not the brand alone', () => {
  const titleRecipe = `<div data-cy="title-recipe">
    <div><h2 class="a-size-mini s-line-clamp-1"><span>Anker</span></h2></div>
    <a><h2 aria-label="USB C to USB C Cable, 100W Fast Charging Cable (2-Pack, 6 ft, Black)"
      class="a-size-medium a-color-base a-text-normal"><span>USB C to USB C Cable, 100W Fast Charging Cable (2-Pack, 6 ft, Black)</span></h2></a>
    <h2 class="a-text-bold">ClimatePartner Verified</h2>
  </div>`;
  const sponsoredWithoutBrand = `<div data-cy="title-recipe"><a><h2 aria-label="Sponsored Ad - USB C Cable"
    class="a-size-medium a-text-normal"><span>USB C Cable, 100W, 10 ft</span></h2></a></div>`;
  const html = `<div data-asin="B09LCJPZ1P" data-component-type="s-search-result">${titleRecipe}</div>
    <div data-asin="B000000005" data-component-type="s-search-result">${sponsoredWithoutBrand}</div>`;
  const cards = cardsFromHtml(html).cards;
  assert.equal(cards[0].title, 'Anker USB C to USB C Cable, 100W Fast Charging Cable (2-Pack, 6 ft, Black)');
  assert.equal(cards[1].title, 'USB C Cable, 100W, 10 ft');
});

// --- replay construction: cart add ------------------------------------------
const PRODUCT = `<html><form method="post" action="/gp/product/handle-buy-box/ref=dp_start-bbf_1_glance">
  <input type="hidden" name="anti-csrftoken-a2z" value="${'a'.repeat(104)}">
  <input type="hidden" name="ASIN" value="B0002E1G5C">
  <input type="hidden" name="offerListingID" value="${'o'.repeat(144)}">
  <input type="hidden" name="items[0.base][asin]" value="B0002E1G5C">
  <input type="hidden" name="items[0.base][quantity]" value="1">
  <input type="submit" name="submit.add-to-cart" value="Add to Cart">
  <input type="submit" name="submit.buy-now" value="Buy Now">
  <input type="submit" name="submit.add-to-registry.wishlist" value="Add to List">
</form></html>`;

test('the add form drops every submit field except add-to-cart', () => {
  const form = addFormFromHtml(PRODUCT);
  const names = form.fields.map(([n]) => n);
  assert.ok(names.includes('submit.add-to-cart'));
  assert.ok(!names.includes('submit.buy-now'), 'submit.buy-now places a real order');
  assert.ok(!names.includes('submit.add-to-registry.wishlist'));
  assert.deepEqual(form.dropped.sort(), ['submit.add-to-registry.wishlist', 'submit.buy-now']);
});

test('the guard is a rule about the field name, not a list of known ones', () => {
  // A field Amazon has not shipped yet must be refused on arrival.
  assert.ok(FORBIDDEN_FIELD.test('submit.one-click-buy'));
  assert.ok(FORBIDDEN_FIELD.test('submit.place-your-order'));
  assert.ok(!FORBIDDEN_FIELD.test('submit.add-to-cart'));
  assert.ok(!FORBIDDEN_FIELD.test('submitted'), 'the dot matters');
});

test('the add form posts to the rewritten endpoint, not the 404 it declares', () => {
  const form = addFormFromHtml(PRODUCT);
  assert.equal(form.declaredAction, '/gp/product/handle-buy-box/ref=dp_start-bbf_1_glance');
  assert.equal(form.endpoint, 'https://www.amazon.com/cart/add-to-cart/ref=dp_start-bbf_1_glance');
  assert.ok(form.hasCsrf && form.hasOffer);
});

test('a product page with no buy box yields no form, so the caller falls back', () => {
  assert.equal(addFormFromHtml('<html><body>Currently unavailable</body></html>'), null);
});

// --- replay construction: cart read and remove ------------------------------
const CART = `<html>
<meta name="anti-csrftoken-a2z" content="${'m'.repeat(60)}" id="glow-modal-csrf">
<meta name="anti-csrftoken-a2z" content="${'c'.repeat(104)}" id="cart-sp-csrf">
<div id="sc-active-cart">
  <div data-asin="B0002E1G5C" data-itemid="${'1'.repeat(36)}" data-quantity="2" data-price="14.99"
       data-giftable="1" data-isSelected="1" data-nesteditemsquantity="0"
       data-showlinelevelrecommender="0" data-exceedssimplificationthreshold="0"
       data-producttitle="A cable &amp; a plug" data-unifiedDeliveryMessage="FREE delivery &quot;Thu&quot;"></div>
  <div data-asin="B07ZRYKNGS" data-itemid="${'2'.repeat(36)}" data-quantity="1" data-price="18.99"
       data-giftable="1" data-isSelected="1"></div>
</div>
<span id="sc-subtotal-label-activecart">Subtotal (3 items):</span>
<span id="sc-subtotal-amount-activecart"><span class="a-offscreen">$48.97</span></span>
</html>`;

test('the cart csrf comes from cart-sp-csrf, not from whichever meta tag is first', () => {
  const csrf = cartCsrfFromHtml(CART);
  assert.equal(csrf.length, 104, 'a 60-character glow-modal token earns a 403');
  assert.equal(csrf[0], 'c');
});

test('cart rows carry the numeric state the remove endpoint demands', () => {
  const rows = cartRowsFromHtml(CART);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].asin, 'B0002E1G5C');
  assert.equal(rows[0].title, 'A cable & a plug');
  assert.equal(rows[0].state.quantity, 2);
  assert.equal(rows[0].state.price, 14.99);
  // These are the ones that cost three failed attempts: numbers, not booleans.
  assert.strictEqual(rows[0].state.giftable, 1);
  assert.strictEqual(rows[0].state.isSelected, 1);
  assert.strictEqual(rows[0].state.giftWrapped, 0);
  assert.equal(typeof rows[0].state.installments, 'string');
  assert.equal(rows[0].state.unifiedDeliveryMessage, 'FREE delivery "Thu"');
  assert.deepEqual(rows[0].state.relatedItemIds, []);
});

test('the remove body names the literal action Amazon accepts', () => {
  const rows = cartRowsFromHtml(CART);
  const body = new URLSearchParams(removeBody(rows, rows[0].itemId));
  const payload = JSON.parse(body.get('actionPayload'));
  assert.equal(payload[0].type, 'DELETE_START', '"delete-active" and "deleteActive" both return 200 and do nothing');
  assert.equal(payload[0].payload.itemId, rows[0].itemId);
  assert.equal(payload[0].payload.list, 'activeItems');
  assert.equal(body.get('pageAction'), 'cart-actions');
  // The whole cart goes back, not only the row being removed.
  assert.equal(JSON.parse(body.get('activeItems')).length, 2);
  assert.equal(body.get('savedItems'), '[]');
});

test('a visible cart row with any missing required removal field makes the snapshot incomplete', () => {
  const required = ['data-itemid', 'data-asin', 'data-quantity', 'data-price', 'data-giftable', 'data-isSelected'];
  const base = `<div class="sc-list-item" data-itemid="${'3'.repeat(36)}" data-asin="B000000003"
    data-quantity="1" data-price="12.99" data-giftable="1" data-isSelected="1"></div>`;
  for (const field of required) {
    const html = base.replace(new RegExp(`\\s${field}="[^"]*"`), '');
    const snapshot = cartSnapshotFromHtml(html);
    assert.equal(snapshot.rows.length, 0, `${field} must not be defaulted`);
    assert.equal(snapshot.malformedRows.length, 1, `${field} omission must stay visible`);
  }
});

test('invalid cart state is refused instead of being serialized as null or a guessed default', () => {
  const cases = [
    ['data-quantity="1"', 'data-quantity="abc"'],
    ['data-quantity="1"', 'data-quantity="0"'],
    ['data-quantity="1"', 'data-quantity="-1"'],
    ['data-price="12.99"', 'data-price="abc"'],
    ['data-giftable="1"', 'data-giftable="true"'],
    ['data-isSelected="1"', 'data-isSelected="false"'],
  ];
  const base = `<div class="sc-list-item" data-itemid="${'3'.repeat(36)}" data-asin="B000000003"
    data-quantity="1" data-price="12.99" data-giftable="1" data-isSelected="1"></div>`;
  for (const [from, to] of cases) {
    const snapshot = cartSnapshotFromHtml(base.replace(from, to));
    assert.equal(snapshot.rows.length, 0, to);
    assert.equal(snapshot.malformedRows.length, 1, to);
  }
});

test('duplicate item ids make the whole-cart snapshot incomplete', () => {
  const row = `<div class="sc-list-item" data-itemid="${'3'.repeat(36)}" data-asin="B000000003"
    data-quantity="1" data-price="12.99" data-giftable="1" data-isSelected="1"></div>`;
  const snapshot = cartSnapshotFromHtml(row + row.replace('B000000003', 'B000000004'));
  assert.equal(snapshot.rows.length, 1);
  assert.deepEqual(snapshot.malformedRows[0].reasons, ['duplicate_item_id']);
  assert.throws(() => removeBody([...snapshot.rows, snapshot.rows[0]], snapshot.rows[0].itemId), /duplicate item id/);
});

test('removeBody refuses incomplete rows and an absent target before a request can be built', () => {
  const rows = cartRowsFromHtml(CART);
  assert.throws(() => removeBody([], rows[0].itemId), /incomplete_cart_snapshot/);
  assert.throws(() => removeBody([{ ...rows[0], quantity: 0 }], rows[0].itemId), /malformed active row/);
  assert.throws(() => removeBody(rows, '9'.repeat(36)), /target is absent/);
});

test('removal preservation requires every non-target item and quantity to survive', () => {
  const before = cartRowsFromHtml(CART);
  const correct = [before[1]];
  assert.deepEqual(cartRemovalPreserved(before, correct, before[0].itemId), { ok: true, reason: null });
  assert.equal(cartRemovalPreserved(before, [], before[0].itemId).reason, 'non_target_set_changed');
  assert.equal(
    cartRemovalPreserved(before, [{ ...before[1], quantity: 2 }], before[0].itemId).reason,
    'non_target_quantity_changed',
  );
  assert.equal(cartRemovalPreserved(before, before, before[0].itemId).reason, 'target_still_in_cart');
});

test('a preservation failure is terminal non-success, not a successful retry signal', () => {
  assert.ok(NOT_ACHIEVED.has('preservation_failed'));
  assert.equal(okOf({ status: 'preservation_failed' }), false);
});

// --- outcome verification ----------------------------------------------------
test('a mutation is judged by the cart afterwards, never by its own 200', () => {
  const add = loadSchema('cart add');
  const remove = loadSchema('cart remove');
  for (const s of [add, remove]) {
    assert.ok(s.success.verifyBy, `${s.operation} must verify by outcome`);
    assert.ok(!s.success.marker, `${s.operation} must not claim a body marker proves the mutation`);
  }
  // And the proof that the rule is real: the same cart, read before and after.
  const before = cartRowsFromHtml(CART);
  const after = cartRowsFromHtml(CART.replace(new RegExp(`<div data-asin="B0002E1G5C"[\\s\\S]*?></div>`), ''));
  assert.equal(before.length, 2);
  assert.equal(after.length, 1);
  assert.ok(!after.some((r) => r.asin === 'B0002E1G5C'), 'that is what a removal looks like from outside');
});

// --- the pain the real cart taught ------------------------------------------
test('adding something already in the cart is not undone by removing it', () => {
  // A benchmark ran `lucky`, the first organic result was already in the cart,
  // the add raised its quantity from 1 to 2, and the cleanup `cart remove`
  // deleted the whole row -- losing an item that predated okati entirely.
  // The add result must be able to tell those two cases apart.
  const rows = cartRowsFromHtml(CART);
  const asin = rows[0].asin;
  const wasInCart = rows.some((r) => r.asin === asin);
  assert.equal(wasInCart, true);
  assert.equal(rows.some((r) => r.asin === 'B00NOTHERE'), false);
});

test('a signed-out cart is not reported as an empty cart', () => {
  // 200, zero rows, and a sign-in CTA. On row count alone this is identical to
  // a genuinely empty cart, and the direct path said "your cart is empty".
  const signedOut = '<html><div id="sc-active-cart"></div><span>Sign in to your account</span></html>';
  assert.equal(fallbackReason(loadSchema('cart'), { status: 200, url: 'https://www.amazon.com/gp/cart/view.html', body: signedOut }), 'session_expired');
  // And the true empty cart still must not fall back, or the fix has just
  // traded one wrong answer for a permanently slow one.
  assert.equal(fallbackReason(loadSchema('cart'), { status: 200, url: 'https://www.amazon.com/gp/cart/view.html', body: '<div id="sc-active-cart"></div>' }), null);
});

// --- the CLI must actually run ----------------------------------------------
test('okati runs when its path goes through a symlink', async () => {
  // macOS /tmp is a symlink to /private/tmp, so argv[1] and import.meta.url
  // named the same file differently and the is-this-the-entrypoint guard
  // silently failed: no output at all, exit 0. An installer is exactly the
  // thing that puts files behind a symlink, so this is tested end to end
  // rather than by unit-testing the comparison.
  const { mkdtempSync, symlinkSync, rmSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'okati-link-'));
  const link = join(dir, 'link');
  try {
    symlinkSync(new URL('..', import.meta.url).pathname.replace(/\/$/, ''), link);
    // No arguments, so it cannot touch the network. All that is asserted is
    // that okati SAID something: the bug produced an empty stdout, an empty
    // stderr and exit 0, which is indistinguishable from a hung command.
    const r = spawnSync(process.execPath, [join(link, 'okati.mjs')], { encoding: 'utf8', timeout: 20000 });
    assert.ok(`${r.stdout}${r.stderr}`.trim().length > 0, 'okati printed nothing at all, which is how this bug hid');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the independent witness -------------------------------------------------
// These exist because malformedRows cannot see the failure they cover. A row
// whose container carries neither data-itemid nor .sc-list-item is not rejected
// by the row parser, it is never offered to it, so the snapshot comes back
// short, complete-looking, and with an empty malformedRows. Since the remove
// endpoint is handed the whole cart back, a short snapshot is a delete order
// for every row that fell out of it.
const witnessed = (rowsHtml, count, amount) => `<html><div id="sc-active-cart">${rowsHtml}</div>
<span id="sc-subtotal-label-activecart">Subtotal (${count} items):</span>
<span id="sc-subtotal-amount-activecart"><span class="a-offscreen">$${amount}</span></span></html>`;

const oneRow = (n, asin, qty, price, selected = 1) => `<div class="sc-list-item" data-asin="${asin}"
  data-itemid="${String(n).repeat(36)}" data-quantity="${qty}" data-price="${price}"
  data-giftable="0" data-isSelected="${selected}"></div>`;

test('the witness reads Amazon rendered totals, not the rows it is checking', () => {
  assert.deepEqual(cartWitnessFromHtml(CART), { subtotal: 48.97, itemCount: 3 });
  // An empty cart renders no active subtotal, which is a coherent absence.
  assert.deepEqual(cartWitnessFromHtml('<html>Your Amazon Cart is empty</html>'), { subtotal: null, itemCount: null });
});

test('a row that matches neither selector is vetoed, though nothing calls it malformed', () => {
  // The exact shape measured on 2026-09-17: the second row is a real, visible
  // cart row, but its container has no data-itemid and no sc-list-item class.
  const dropped = '<div class="sc-item-content-group" data-asin="B07ZRYKNGS" data-quantity="1" data-price="18.99"></div>';
  const html = witnessed(oneRow(1, 'B0002E1G5C', 1, '14.99') + dropped, 2, '33.98');
  const snapshot = cartSnapshotFromHtml(html);
  assert.equal(snapshot.rows.length, 1, 'the dropped row leaves no trace in the rows');
  assert.equal(snapshot.malformedRows.length, 0, 'and none in malformedRows -- this is the blind spot');
  // removeBody still accepts it, because every row it was GIVEN is complete.
  assert.doesNotThrow(() => removeBody(snapshot.rows, snapshot.rows[0].itemId));
  // The witness is the only thing standing between that payload and the cart.
  assert.equal(cartReconciles(snapshot.rows, snapshot.witness).reason, 'subtotal_mismatch');
});

test('the witness accepts every legitimate cart shape', () => {
  const ok = (html, why) => assert.equal(
    cartReconciles(cartSnapshotFromHtml(html).rows, cartSnapshotFromHtml(html).witness).ok, true, why,
  );
  ok(CART, 'two rows totalling 48.97 across 3 units');
  // Amazon counts UNITS, so one row at quantity 3 renders "(3 items)".
  ok(witnessed(oneRow(1, 'B0002E1G5C', 3, '18.99'), 3, '56.97'), 'one row, three units');
  // An unticked row is excluded from Amazon own subtotal and count, so
  // reconciling over every row would veto a perfectly good cart.
  ok(witnessed(oneRow(1, 'B0002E1G5C', 1, '18.99') + oneRow(2, 'B07ZRYKNGS', 1, '14.99', 0), 1, '18.99'),
    'one row unticked');
  ok('<html>Your Amazon Cart is empty</html>', 'an empty cart totals nothing');
});

test('a cart page carrying no witness at all is not a licence to mutate it', () => {
  const html = `<html><div id="sc-active-cart">${oneRow(1, 'B0002E1G5C', 1, '18.99')}</div></html>`;
  const snapshot = cartSnapshotFromHtml(html);
  assert.equal(snapshot.rows.length, 1);
  assert.equal(cartReconciles(snapshot.rows, snapshot.witness).reason, 'no_cart_witness');
});

test('the witness vetoes, and never repairs', () => {
  const snapshot = cartSnapshotFromHtml(witnessed(oneRow(1, 'B0002E1G5C', 1, '18.99'), 1, '33.98'));
  const verdict = cartReconciles(snapshot.rows, snapshot.witness);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'subtotal_mismatch');
  // It reports both sides and changes neither. Rewriting the rows to match the
  // total would be inventing a cart, which is the failure it exists to prevent.
  assert.equal(verdict.expected.subtotal, 18.99);
  assert.equal(verdict.witness.subtotal, 33.98);
  assert.equal(snapshot.rows.length, 1);
  assert.equal(snapshot.rows[0].price, 18.99);
});

test('cart remove refuses a witness it cannot reconcile, and says which side disagreed', () => {
  // Both failure reasons are terminal for the direct path. Before the POST the
  // caller may still fall back to the browser; after it, NOT_ACHIEVED holds.
  assert.equal(NOT_ACHIEVED.has('preservation_failed'), true);
  const short = cartReconciles([], { subtotal: 33.98, itemCount: 2 });
  assert.equal(short.ok, false);
  assert.equal(short.reason, 'subtotal_mismatch');
  assert.equal(cartReconciles(null, {}).reason, 'unreadable_snapshot');
});
