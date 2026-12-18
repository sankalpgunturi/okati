// The parsers, tested without a browser.
//
// Everything okati reads off amazon.com arrives as a raw string from
// page.evaluate and is interpreted here, so these cases are the real contract.
// Every fixture string in this file was copied from a live amazon.com page
// through .probe/, not invented, because a parser tested against strings its
// author imagined is a parser tested against its author's imagination.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  money, stars, count, deliveryOf, offerFacts, sellerOf, shipperOf,
  offersFrom, untwice, searchUrl, rowsFromSearch, tidy, okOf, INTERRUPTED,
} from '../okati.mjs';

test('money reads a price and refuses a non-price', () => {
  assert.equal(money('$19.99'), 19.99);
  assert.equal(money('$1,299.00'), 1299);
  assert.equal(money(' $13.98 '), 13.98);
  assert.equal(money('Currently unavailable'), null);
  assert.equal(money(''), null);
  assert.equal(money(null), null);
});

test('stars reads a rating from all three places Amazon writes it', () => {
  assert.equal(stars('4.4 out of 5 stars'), 4.4);
  assert.equal(stars('4.0 out of 5 stars, rating details'), 4);
  assert.equal(stars('Seller rating is 5 out of 5 stars (1169467 ratings)'), 5);
  assert.equal(stars('no rating here'), null);
});

test('count expands Amazon shorthand', () => {
  assert.equal(count('(18,834)'), 18834);
  assert.equal(count('5.2K'), 5200);
  assert.equal(count('10K+'), 10000);
  assert.equal(count('1.2M'), 1200000);
  assert.equal(count('8 people found this helpful'), 8);
  assert.equal(count(''), null);
});

test('deliveryOf keeps the Prime promise and the real one apart', () => {
  // This account has no Prime, so the "Join Prime" clause is an advert and the
  // "Non-members" clause is what actually arrives. Collapsing the two into one
  // date is how a tool promises next-day delivery that is not on offer.
  const both = deliveryOf('Join Prime to get FREE delivery Tomorrow 4 AM - 8 AM on eligible '
    + 'orders Or Non-members get FREE delivery Mon, Sep 21 on $35 of items');
  assert.equal(both.primeDelivery, 'Tomorrow 4 AM - 8 AM');
  assert.equal(both.delivery, 'Mon, Sep 21');

  // "Tomorrow" is not a month. The first version of this regex had no /i flag,
  // so the generic branch read it as one and returned "Tomorrow 4".
  assert.equal(deliveryOf('FREE delivery Tomorrow 4 AM - 8 AM').delivery, 'Tomorrow 4 AM - 8 AM');
  assert.equal(deliveryOf('FREE delivery Monday, September 21 on orders over $35').delivery,
    'Monday, September 21');
  assert.equal(deliveryOf('FREE delivery Sep 22 - 25').delivery, 'Sep 22 - 25');
  assert.deepEqual(deliveryOf(''), {});
  assert.deepEqual(deliveryOf('FREE delivery'), {});
});

test('offerFacts splits the buybox text run on its own labels', () => {
  const f = offerFacts('Ships from Amazon Sold by AnkerDirect Returns FREE 30-day '
    + 'refund/replacement Gift options Available at checkout See more');
  assert.equal(f['Ships from'], 'Amazon');
  assert.equal(f['Sold by'], 'AnkerDirect');
  assert.equal(f['Returns'], 'FREE 30-day refund/replacement');
  assert.equal(f['Gift options'], 'Available at checkout');
  assert.deepEqual(offerFacts(''), {});
});

test('sellerOf separates the seller from its rating', () => {
  const s = sellerOf('Sold by AnkerDirect Seller rating is 5 out of 5 stars '
    + '(1169467 ratings) 98% positive over last 12 months');
  assert.equal(s.soldBy, 'AnkerDirect');
  assert.equal(s.sellerRating, 5);
  assert.equal(s.sellerRatings, 1169467);
  assert.equal(s.sellerPositive, 98);

  // A seller with no rating yet must not inherit the label as its name.
  assert.equal(sellerOf('Sold by Amazon Resale').soldBy, 'Amazon Resale');
  assert.equal(sellerOf('Sold by Amazon Resale').sellerRating, undefined);
  assert.deepEqual(sellerOf(''), {});
});

test('shipperOf drops the label', () => {
  assert.equal(shipperOf(' Ships from Amazon.com '), 'Amazon.com');
  assert.equal(shipperOf(''), null);
});

test('searchUrl builds Amazon flags and rejects a sort it does not have', () => {
  assert.equal(new URL(searchUrl('usb c hub')).searchParams.get('k'), 'usb c hub');
  assert.equal(new URL(searchUrl('x', { sort: 'price-asc' })).searchParams.get('s'), 'price-asc-rank');
  assert.equal(new URL(searchUrl('x', { prime: '' })).searchParams.get('rh'), 'p_85:2470955011');
  // Dollars in, cents out, because that is the unit Amazon's filter speaks.
  assert.equal(new URL(searchUrl('x', { min: 10, max: 50 })).searchParams.get('rh'), 'p_36:1000-5000');
  assert.equal(new URL(searchUrl('x', { min: 10 })).searchParams.get('rh'), 'p_36:1000-');
  assert.equal(new URL(searchUrl('x', { page: 3 })).searchParams.get('page'), '3');
});

test('rowsFromSearch drops ads, dedupes an ASIN, and counts what it dropped', () => {
  // B0GFN6W8CG really does appear twice on the live page, once as an ad and once
  // organically. The old generic extractor also returned a row whose id was the
  // literal string "clk", from https://sponsored-ads.amazon.com/clk.
  const raw = { cards: [
    { asin: 'B07WPTG7NX', title: 'Hiearcool 7-in-1', sponsored: true, price: '$25.99' },
    { asin: 'B0BQLLB61B', title: 'Anker 5-in-1', price: '$19.99', was: '$24.99',
      rating: '4.4 out of 5 stars', reviews: '18.8K', bought: '10K+', badge: 'Overall Pick',
      delivery: 'Join Prime to get FREE delivery Tomorrow 4 AM - 8 AM Or Non-members get FREE delivery Mon, Sep 21' },
    { asin: 'B0GFN6W8CG', title: 'Acer 5-in-1', sponsored: true, price: '$15.97' },
    { asin: 'B0GFN6W8CG', title: 'Acer 5-in-1', price: '$15.97' },
    { asin: null, title: 'not a product', price: '$1.00' },
    { asin: 'B0CCDZWH5H', title: 'Anker 4-in-1', price: '$12.99' },
  ] };
  const { rows, ads } = rowsFromSearch(raw, 15);
  assert.equal(ads, 2);
  assert.deepEqual(rows.map((r) => r.asin), ['B0BQLLB61B', 'B0GFN6W8CG', 'B0CCDZWH5H']);
  assert.deepEqual(rows.map((r) => r.n), [1, 2, 3]);
  assert.equal(rows[0].price, 19.99);
  assert.equal(rows[0].reviews, 18800);
  assert.equal(rows[0].delivery, 'Mon, Sep 21');
  assert.equal(rows[0].primeDelivery, 'Tomorrow 4 AM - 8 AM');
});

test('rowsFromSearch honours the limit', () => {
  const raw = { cards: Array.from({ length: 30 }, (_, i) => ({
    asin: `B${String(i).padStart(9, '0')}`.slice(0, 10), title: `item ${i}`, price: '$1.00',
  })) };
  assert.equal(rowsFromSearch(raw, 5).rows.length, 5);
});

test('offersFrom sorts by price and dedupes an offer repeated as pinned', () => {
  const pinned = { price: '$19.99', condition: 'New', soldBy: 'Sold by AnkerDirect',
    shipsFrom: 'Ships from Amazon.com', delivery: 'FREE delivery Monday, September 21' };
  const offers = offersFrom({ pinned, offers: [
    pinned,                                    // Amazon pins a copy of one offer
    { price: '$13.98', condition: 'Used - Like New', soldBy: 'Sold by Warehouse',
      shipsFrom: 'Ships from Amazon.com' },
    { price: 'Currently unavailable', condition: 'New', soldBy: 'Sold by Nobody' },
  ] });
  assert.deepEqual(offers.map((o) => o.price), [13.98, 19.99]);
  assert.equal(offers[0].condition, 'Used - Like New');
  assert.equal(offers[1].soldBy, 'AnkerDirect');
});

test('tidy removes empty keys but keeps a real zero and a real false', () => {
  assert.deepEqual(tidy({ a: 1, b: null, c: '', d: undefined, e: [], f: 0, g: false }),
    { a: 1, f: 0, g: false });
});

test('untwice cuts Amazon\'s doubled cart title', () => {
  // The cart row renders the title twice, truncated and full, and innerText
  // concatenates them into one 380-character string.
  const doubled = 'Anker USB C Hub, USB Extender, 4-in-1 USB Splitter, Computer Accessories | '
    + 'Multiport adapter with 5Gbps Data Transfer '
    + 'Anker USB C Hub, USB Extender, 4-in-1 USB Splitter, Computer Accessories | Multiport…';
  assert.equal(untwice(doubled),
    'Anker USB C Hub, USB Extender, 4-in-1 USB Splitter, Computer Accessories | Multiport adapter with 5Gbps Data Transfer');
  assert.equal(untwice('Short title'), 'Short title');
  assert.equal(untwice(''), '');
  // A title that merely repeats a common word must not be cut at that word.
  const once = 'Anker 332 USB-C Hub 5-in-1 with 4K HDMI and 100W Power Delivery for MacBook Pro';
  assert.equal(untwice(once), once);
});

// --- the exit contract -------------------------------------------------------
// `ok` is what an agent branches on and what `&&` in a shell reads, so it is as
// much a contract as any parser. These cases are the ones that bite: a command
// that ran fine but achieved nothing must not look like success.
test('okOf calls an unachieved outcome a failure, not a crash', () => {
  assert.equal(okOf({ status: 'ok' }), true);
  assert.equal(okOf({ command: 'cart', items: [] }), true);
  assert.equal(okOf({ status: 'unconfirmed' }), false, 'an unverified add must exit non-zero');
  assert.equal(okOf({ status: 'not_in_cart' }), false);
  assert.equal(okOf({ status: 'no_results' }), false);
  assert.equal(okOf({ blocked: true }), false);
  assert.equal(okOf({ needsLogin: true }), false);
  assert.equal(okOf({ needsCode: true }), false);
  assert.equal(okOf({ error: 'browser_failed' }), false);
  assert.equal(okOf({ ok: false }), false);
});

test('okOf does not mistake a real zero or a signed-out reading for a failure', () => {
  // `login status` on a signed-out account is a correct answer, not an error.
  assert.equal(okOf({ command: 'login status', signedIn: false }), true);
  assert.equal(okOf({ command: 'cart', count: 0, subtotal: 0 }), true);
});

test('the interrupted-navigation race is matched by its message, not its class', () => {
  assert.equal(INTERRUPTED.test('page.goto: Navigation to "x" is interrupted by another navigation to "y"'), true);
  assert.equal(INTERRUPTED.test('page.goto: Timeout 60000ms exceeded'), false, 'a timeout must not be retried as a race');
});
