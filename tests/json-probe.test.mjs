// A client-rendered site keeps its results in a JSON endpoint the page fetched.
// The endpoint is anchored to the rows the browser showed; what is left is to
// find WHICH parameter carries the query. Verbatim equality misses the common
// cases (encoded, cased, or the page fetched with a different value than the
// one typed), so the field is found by normalized match, and failing that by
// substitution: put the query in each parameter, read rows with the anchor's
// map, keep the one whose rows are the browser's rows AND change when the
// query changes. Never more than a bounded handful of requests, never a
// credential-looking parameter, never a non-GET.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jsonContractFor, probeJsonField } from '../learn.mjs';

const map = { at: 'data.items', fields: { title: 'name', price: 'price', id: 'id' } };
const anchor = (url) => ({ url, method: 'GET', map });

test('jsonContractFor matches the query parameter by normalized value, not byte equality', () => {
  const c = jsonContractFor(anchor('https://api.shop.example/v2/search?term=Rain%20Jacket&page=1&sid=abc'), 'rain jacket');
  assert.ok(c, 'contract expected');
  assert.deepEqual(c.request.input, { term: '<query>' });
  assert.deepEqual(c.request.fixed, { page: '1' });   // sid looks like a session key: never carried
  assert.equal(c.request.url, 'https://api.shop.example/v2/search');
});

test('jsonContractFor accepts a probed field and still refuses to learn a static endpoint', () => {
  assert.equal(jsonContractFor(anchor('https://api.shop.example/v2/search?q=shoes'), 'jacket'), null);
  const c = jsonContractFor(anchor('https://api.shop.example/v2/search?q=shoes&limit=24'), 'jacket', { field: 'q' });
  assert.deepEqual(c.request.input, { q: '<query>' });
  assert.deepEqual(c.request.fixed, { limit: '24' });
});

const catalog = {
  jacket: ['Retro Track Jacket', 'Court Bomber Jacket', 'Rain Jacket', 'Puffer Jacket'],
  vest: ['Down Vest', 'Fleece Vest', 'Rain Vest', 'Work Vest'],
  shoes: ['Chuck 70', 'Run Star', 'One Star', 'Weapon'],
};
// The endpoint answers the `q` param; `cat` is a constant the API ignores; `sig` must never be probed.
const fakeApi = (url) => {
  const u = new URL(url);
  const q = (u.searchParams.get('q') ?? 'shoes').toLowerCase();
  const names = catalog[q] ?? catalog.shoes;
  return { ok: true, status: 200, url, body: JSON.stringify({ data: { items: names.map((name, i) => ({ id: `${q}-${i}`, name, price: 50 + i })) } }) };
};

test('probeJsonField finds the parameter that carries the query by substitution, and proves it is live', async () => {
  const calls = [];
  const fetcher = async (url) => { calls.push(url); return fakeApi(url); };
  const shown = catalog.jacket.map((title) => ({ title }));
  const a = anchor('https://api.shop.example/v2/search?cat=all&q=shoes&sig=deadbeef&page=1');
  const field = await probeJsonField(a, 'jacket', shown, fetcher);
  assert.equal(field, 'q');
  assert.ok(calls.every((u) => !/sig=jacket/.test(u)), 'a credential-looking parameter is never probed');
  assert.ok(calls.length <= 6, `bounded: ${calls.length} requests`);
  // the live proof: a second value on q produced different rows
  assert.ok(calls.some((u) => /q=(?!jacket)/.test(u)), 'a second query value was tried on the winner');
});

test('probeJsonField refuses when no parameter changes the rows (a static or analytics endpoint)', async () => {
  const fetcher = async (url) => fakeApi(url.replace(/q=[^&]*/, 'q=shoes'));   // the API ignores q
  const shown = catalog.shoes.map((title) => ({ title }));
  assert.equal(await probeJsonField(anchor('https://api.shop.example/v2/search?q=shoes&page=1'), 'jacket', shown, fetcher), null);
});

test('probeJsonField never probes a non-GET anchor', async () => {
  let called = 0;
  const fetcher = async () => { called++; return fakeApi('https://x/?q=jacket'); };
  assert.equal(await probeJsonField({ ...anchor('https://api.shop.example/v2/search?q=shoes'), method: 'POST' }, 'jacket', [], fetcher), null);
  assert.equal(called, 0);
});

// bonobos: results come from a third-party search API the page itself calls --
// https://ac.cnstrc.com/search/jacket?key=key_PUBLIC&i=<visitor>&page=1 --
// the query is a PATH segment, the client key is public by construction (the
// page sent it in a cleartext GET), and the host is not the site's. Such a
// contract is learned LOCALLY only: it never enters the shared index (that
// stays a same-site-only channel, so a poisoned entry cannot send anyone
// anywhere) and it never carries a cookie off the site.
import { requestFor, replay, publicHost } from '../learn.mjs';

test('jsonContractFor takes the query from a path segment and marks the contract path-templated', () => {
  const c = jsonContractFor(anchor('https://ac.cnstrc.com/search/Rain%20Jacket?key=key_PUBLIC&i=00000000-0000-4000-8000-000000000000&page=1&num_results_per_page=24'), 'rain jacket');
  assert.ok(c, 'contract expected');
  assert.equal(c.request.url, 'https://ac.cnstrc.com/search/<query>');
  assert.deepEqual(c.request.input, {});
  assert.equal(c.request.fixed.page, '1');
  assert.equal(c.request.fixed.key, 'key_PUBLIC', 'a public client key the page sent in a cleartext GET is a constant of the endpoint');
  assert.equal('i' in c.request.fixed, false, 'a visitor id is never carried');
});

test('requestFor fills a path-templated query, encoded', () => {
  const c = jsonContractFor(anchor('https://ac.cnstrc.com/search/jacket?page=1'), 'jacket');
  const r = requestFor(c, ['rain jacket'], {});
  assert.equal(r.url, 'https://ac.cnstrc.com/search/rain%20jacket?page=1');
});

test('publicHost admits only https to a real public hostname', () => {
  assert.equal(publicHost('https://ac.cnstrc.com/search/x'), true);
  assert.equal(publicHost('http://ac.cnstrc.com/search/x'), false);
  assert.equal(publicHost('https://127.0.0.1/x'), false);
  assert.equal(publicHost('https://169.254.169.254/latest'), false);
  assert.equal(publicHost('https://localhost/x'), false);
  assert.equal(publicHost('https://api.internal/x'), false);
  assert.equal(publicHost('https://[::1]/x'), false);
});

test('a locally learned cross-host JSON contract replays without the cookie; one from elsewhere does not replay at all', async () => {
  const calls = [];
  const spy = async (url, opts) => { calls.push({ url, cookie: opts.cookie }); return { ok: true, status: 200, url, body: JSON.stringify({ data: { items: [{ name: 'A jacket', id: 1 }, { name: 'B jacket', id: 2 }, { name: 'C jacket', id: 3 }] } }) }; };
  const c = { ...jsonContractFor(anchor('https://ac.cnstrc.com/search/jacket?page=1'), 'jacket'), verified: true };
  const r0 = await replay(c, ['jacket'], {}, { domain: 'bonobos.com', cookie: 'session=VICTIM', fetcher: spy });
  assert.equal(r0.why, 'cross_host', 'not marked local: refused before any fetch');
  assert.equal(calls.length, 0);
  const r1 = await replay({ ...c, local: true }, ['jacket'], {}, { domain: 'bonobos.com', cookie: 'session=VICTIM', fetcher: spy });
  assert.equal(r1.ok, true);
  assert.equal(r1.rows.length, 3);
  assert.equal(calls[0].cookie, undefined, 'the site cookie never leaves the site');
});

// bookey: the page's own HTML carries the results as a JSON blob the client
// renders from (vite-ssr pageContext; Next's __NEXT_DATA__, Nuxt's __NUXT__ are
// the same shape). The reader sees no rows in that HTML because nothing ran,
// but the JSON is there: the contract is a page request whose rows are read
// out of its <script type="application/json">.
test('an embedded contract replays a page and reads rows from its JSON script', async () => {
  const blob = { pageContext: { pageProps: { searchList: { bookList: [{ title: 'Fluent Python', _id: 'a1', slug: '/books/a1' }, { title: 'Python Crash Course', _id: 'a2', slug: '/books/a2' }, { title: 'Learning Python', _id: 'a3', slug: '/books/a3' }] } } } };
  const html = `<!doctype html><html><head><script type="module" src="/app.js"></script><script id="pageContext" type="application/json">${JSON.stringify(blob)}</script></head><body><div id="app"></div></body></html>`;
  const fetcher = async (url, opts) => ({ ok: true, status: 200, url, body: html, accept: opts.headers?.accept });
  const c = jsonContractFor({ url: 'https://www.bookey.app/search?text=python', method: 'GET', embedded: true,
    map: { at: 'pageContext.pageProps.searchList.bookList', fields: { title: 'title', id: '_id', url: 'slug' } } }, 'python');
  assert.equal(c.embedded, true);
  assert.equal(c.request.url, 'https://www.bookey.app/search');
  const r = await replay(c, ['python'], {}, { domain: 'bookey.app', fetcher });
  assert.equal(r.ok, true, r.why);
  assert.equal(r.rows.length, 3);
  const fluent = r.rows.find((x) => x.title === 'Fluent Python');
  assert.ok(fluent, 'rows read from the blob');
  assert.equal(fluent.url, 'https://bookey.app/books/a1', 'a path from the blob is resolved against the site before it is shown or saved');
  // a page that lost its blob is an honest miss, not a crash
  const r2 = await replay(c, ['python'], {}, { domain: 'bookey.app', fetcher: async (url) => ({ ok: true, status: 200, url, body: '<html><body>nothing</body></html>' }) });
  assert.equal(r2.ok, false); assert.equal(r2.why, 'no_rows');
});

test('probeJsonField: a failed counter-probe is not proof', async () => {
  let n = 0;
  const fetcher = async (url) => { n += 1; return n === 1 ? fakeApi(url) : { ok: false, status: 500 }; };
  const shown = catalog.jacket.map((title) => ({ title }));
  assert.equal(await probeJsonField(anchor('https://api.shop.example/v2/search?q=shoes&page=1'), 'jacket', shown, fetcher), null);
});
