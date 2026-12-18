// Learning results that live in a JSON XHR, not in the HTML. The anchor is the
// rows the browser already showed; the map is derived, never hand-written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findRowsInJson, extractFromJson, deriveFields, anchorJson, getPath } from '../extract.mjs';

// A target.com-shaped response: rows nested three deep, fields nested inside.
const redsky = {
  data: { search: { search_response: { products: [
    { tcin: '89345512', item: { product_description: { title: "Nike Men's Air Max 90 Shoes" } }, price: { current_retail: 129.99 } },
    { tcin: '87120033', item: { product_description: { title: "Adidas Women's Duramo SL" } }, price: { current_retail: 54.99 } },
    { tcin: '55510022', item: { product_description: { title: 'New Balance 574 Core' } }, price: { current_retail: 89.99 } },
    { tcin: '33320011', item: { product_description: { title: 'Brooks Ghost 15 Running Shoe' } }, price: { current_retail: 139.99 } },
  ] } } },
  metadata: { pageview: 'abc', session: 'xyz' },
};
const shown = ["Nike Men's Air Max 90 Shoes $129.99", 'Adidas Women\'s Duramo SL $54.99', 'New Balance 574 Core', 'Brooks Ghost 15 Running Shoe'].map((t) => ({ title: t }));

test('findRowsInJson locates the product array nested three deep', () => {
  const f = findRowsInJson(redsky, shown.map((r) => r.title));
  assert.equal(f.at, 'data.search.search_response.products');
  assert.equal(f.rowCount, 4);
  assert.equal(f.fields.title, 'item.product_description.title');
  assert.equal(f.fields.price, 'price.current_retail');
  assert.equal(f.fields.id, 'tcin');
});

test('extractFromJson reads rows off the array with the derived map', () => {
  const f = findRowsInJson(redsky, shown.map((r) => r.title));
  const rows = extractFromJson(redsky, f);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], { id: '89345512', title: "Nike Men's Air Max 90 Shoes", price: 129.99 });
});

test('a flat array with plain keys works too', () => {
  const json = { results: [
    { id: 'p1', name: 'Fender Player Stratocaster', priceText: '$799.99' },
    { id: 'p2', name: 'Gibson Les Paul Studio', priceText: '$1,499.00' },
    { id: 'p3', name: 'Ibanez RG450DX', priceText: '$349.99' },
    { id: 'p4', name: 'Yamaha FG800', priceText: '$219.99' },
  ] };
  const titles = ['Fender Player Stratocaster', 'Gibson Les Paul Studio', 'Ibanez RG450DX', 'Yamaha FG800'];
  const f = findRowsInJson(json, titles);
  assert.equal(f.at, 'results');
  assert.equal(f.fields.title, 'name');
  assert.equal(f.fields.price, 'priceText');
  assert.equal(f.fields.id, 'id');
  assert.equal(extractFromJson(json, f)[0].price, '$799.99');
});

test('titles truncated on screen still anchor to full titles in the JSON', () => {
  const truncated = ['Nike Men\'s Air Max 90', 'Adidas Women\'s Duramo', 'New Balance 574', 'Brooks Ghost 15'];
  const f = findRowsInJson(redsky, truncated);
  assert.ok(f);
  assert.equal(f.fields.title, 'item.product_description.title');
});

test('an analytics blob with no rows returns null, not a wrong guess', () => {
  assert.equal(findRowsInJson({ events: [{ type: 'view', ts: 1 }, { type: 'click', ts: 2 }, { type: 'scroll', ts: 3 }] }, shown.map((r) => r.title)), null);
  assert.equal(findRowsInJson({ ok: true }, ['anything']), null);
});

test('anchorJson picks the product response out of a pile of XHRs', () => {
  const samples = [
    { url: 'https://collector.px-cloud.net/api/v2/collector', method: 'POST', body: JSON.stringify({ events: [1, 2, 3, 4] }) },
    { url: 'https://redsky.target.com/redsky_aggregations/v1/web/plp_search_v2?keyword=shoes', method: 'GET', body: JSON.stringify(redsky) },
    { url: 'https://api.target.com/telemetry', method: 'POST', body: '{"traces":[]}' },
    { url: 'https://bad.example/notjson', method: 'GET', body: '<html>no</html>' },
  ];
  const a = anchorJson(samples, shown.map((r) => r.title));
  assert.match(a.url, /redsky/);
  assert.equal(a.method, 'GET');
  assert.equal(a.map.fields.title, 'item.product_description.title');
});

test('getPath is a safe dotted read', () => {
  assert.equal(getPath({ a: { b: { c: 5 } } }, 'a.b.c'), 5);
  assert.equal(getPath({ a: 1 }, 'a.b.c'), undefined);
});

// The generic extractor pulls structured fields (price/was/rating/reviews)
// by generic pattern, matching the shape the hand-written amazon reader gives.
import { readFileSync as _rf } from 'node:fs';
import { parseHTML as _p } from 'linkedom';
import { extractRows as _er } from '../extract.mjs';
test('generic extractor returns structured shopping fields, no site selectors', () => {
  const { document } = _p(_rf(new URL('./fixtures/shop-results.html', import.meta.url), 'utf8'));
  const rows = _er(document, 'https://megashop.example/s?k=usb+c+hub');
  assert.ok(rows.length >= 4);
  assert.deepEqual(rows[0], { id: 'B0DXJQT19B', title: 'Anker USB C Hub, 7-in-1 Multi-Port 4K HDMI Adapter', url: 'https://megashop.example/dp/B0DXJQT19B?qid=17', price: 21.99, was: 25.99, rating: 4.5, reviews: 5200 });
  assert.equal(rows[1].price, 19.99);
  assert.equal(rows[1].reviews, 18800);
  assert.equal(rows[2].was, undefined); // no strikethrough -> no was
  assert.ok(!rows.some((r) => /sponsored/i.test(r.title)));
});

test('deriveFields finds the row link: a URL or path on most rows, never an image', () => {
  const rows = ['Mogul Fleece Jacket', 'Mercer Jacket', 'Court Bomber Jacket'].map((v, i) => ({
    value: v, is_slotted: false,
    data: { id: 9700 + i, url: `https://bonobos.com/products/p-${i}`, image_url: `https://cdn.example/files/p-${i}.jpg`, hover_image_url: `https://cdn.example/files/h-${i}.jpg`, current_price: 89 + i },
  }));
  const f = deriveFields(rows, rows.map((r) => r.value));
  assert.equal(f.title, 'value');
  assert.equal(f.url, 'data.url');
  const got = extractFromJson({ response: { results: rows } }, { at: 'response.results', fields: f }, 15);
  assert.equal(got[0].url, 'https://bonobos.com/products/p-0');
  // a path is a link too; an image never is
  const rows2 = rows.map((r) => ({ name: r.value, link: `/products/p-${r.data.id}`, img: r.data.image_url }));
  assert.equal(deriveFields(rows2, rows.map((r) => r.value)).url, 'link');
  const rows3 = rows.map((r) => ({ name: r.value, img: r.data.image_url }));
  assert.equal(deriveFields(rows3, rows.map((r) => r.value)).url ?? null, null);
});
