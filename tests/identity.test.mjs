// The functions that decide whether two people are looking at the same thing,
// and what may enter a shared index. Pure, fixture-driven.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  urlTemplate, stripTracking, scrubLabel, controlSignature, fingerprint, overlap, samePage, tokenOverlap, hashId,
} from '../identity.mjs';

test('urlTemplate: values go, keys stay sorted, tracking keys go', () => {
  assert.equal(urlTemplate('https://www.amazon.com/s?k=shoes&ref=nb_sb_noss&qid=17&crid=ABC'), '/s?k');
  assert.equal(urlTemplate('https://www.amazon.com/dp/B0BQLLB61B/ref=sr_1_1?th=1&psc=1'), '/dp/{}');
  assert.equal(urlTemplate('https://www.target.com/s?searchTerm=shoes&category=0'), '/s?category&searchterm');
});

test('urlTemplate: a segment with a digit or a long slug is a parameter', () => {
  assert.equal(urlTemplate('/p/nike-mens-air-max-90-shoes-white-black/-/A-89345512'), '/p/{}/-/{}');
  assert.equal(urlTemplate('/itm/377490623786'), '/itm/{}');
  assert.equal(urlTemplate('/c/mens-shoes'), '/c/mens-shoes');
  assert.equal(urlTemplate('/wiki/Hypertext'), '/wiki/hypertext');
});

test('urlTemplate: bob and sarah on different queries land on the same template', () => {
  assert.equal(urlTemplate('https://www.ebay.com/sch/i.html?_nkw=fender&_sacat=0'), urlTemplate('https://www.ebay.com/sch/i.html?_nkw=gibson&_sacat=0'));
});

test('urlTemplate: garbage is null, not a throw', () => {
  assert.equal(urlTemplate('http://'), null);
  assert.equal(urlTemplate(''), '/');
});

test('stripTracking keeps the URL usable and drops the noise', () => {
  assert.equal(stripTracking('https://www.amazon.com/dp/B0BQLLB61B/ref=sr_1_1?th=1&keywords=hub&utm_source=x#top'),
    'https://www.amazon.com/dp/B0BQLLB61B?keywords=hub');
});

test('scrubLabel strips what identifies a person and keeps what names a control', () => {
  assert.equal(scrubLabel('Deliver to 94103'), 'deliver to');
  assert.equal(scrubLabel("Sankalp's Lists"), 'lists');
  assert.equal(scrubLabel('Hello, Sankalp'), '');
  assert.equal(scrubLabel('Hi Sankalp, your orders'), '');
  assert.equal(scrubLabel('Email me at someone@example.com'), 'email me at');
  assert.equal(scrubLabel('Add to Cart'), 'add to cart');
  assert.equal(scrubLabel('  Search   Amazon.com  '), 'search amazon com');
  assert.equal(scrubLabel(''), '');
  assert.equal(scrubLabel(null), '');
});

test('controlSignature: a form is its method, templated action and sorted fields', () => {
  const sig = controlSignature({ kind: 'form', method: 'get', action: 'https://www.amazon.com/s?ref=nav', fields: [{ name: 'k' }, { name: 'i' }] });
  assert.equal(sig, 'form:GET:/s:i,k');
});

test('controlSignature: a link is global to the domain, a button carries its page', () => {
  assert.equal(controlSignature({ kind: 'link', href: 'https://www.target.com/cart?ref=nav' }), 'link:/cart');
  const onResults = controlSignature({ kind: 'button', label: 'Add to cart' }, 'results');
  const onProduct = controlSignature({ kind: 'button', label: 'Add to cart' }, 'product');
  assert.notEqual(onResults, onProduct);
  assert.equal(onResults, 'button:results:add to cart');
});

test('controlSignature: a session token in a form action does not make a new subcommand', () => {
  const a = controlSignature({ kind: 'form', method: 'POST', action: 'https://shop.example/search?sid=abc123def456', fields: ['q'] });
  const b = controlSignature({ kind: 'form', method: 'POST', action: 'https://shop.example/search?sid=zzz999yyy888', fields: ['q'] });
  assert.equal(a, b);
});

test('fingerprint is a sorted set, and pages match on overlap not equality', () => {
  const fp1 = fingerprint(['link:/cart', 'form:GET:/s:k', 'link:/orders', 'link:/deals']);
  const fp2 = fingerprint(['link:/deals', 'form:GET:/s:k', 'link:/cart', 'link:/orders', 'button:home:new banner']);
  assert.deepEqual(fp1, ['form:GET:/s:k', 'link:/cart', 'link:/deals', 'link:/orders']);
  assert.equal(overlap(fp1, fp2), 1);
  assert.equal(samePage(fp1, fp2), true);
  assert.equal(samePage(fp1, ['link:/x', 'link:/y', 'link:/z', 'link:/w']), false);
  assert.equal(overlap([], fp1), 0);
});

test('tokenOverlap finds the response that carries what the page showed', () => {
  const shown = 'Nike Air Max 90 $129.99 Adidas Duramo SL $54.99';
  const data = '{"products":[{"title":"Nike Men\'s Air Max 90","price":129.99},{"title":"Adidas Women\'s Duramo SL","price":54.99}]}';
  const analytics = '{"event":"pageview","session":"abc","ts":1726600000}';
  assert.ok(tokenOverlap(shown, data) > 0.6);
  assert.ok(tokenOverlap(shown, analytics) < 0.2);
  assert.equal(tokenOverlap('', data), 0);
});

test('hashId is stable and short', async () => {
  const a = await hashId('target.com', '/s?searchterm');
  const b = await hashId('target.com', '/s?searchterm');
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.notEqual(a, await hashId('target.com', '/cart'));
});
