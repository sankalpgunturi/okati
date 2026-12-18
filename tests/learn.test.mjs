// Learning a subcommand from a form and proving it replays. No network: the
// fetcher is stubbed with the HTML a site would have returned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHTML } from 'linkedom';
import { contractFor, requestFor, replay, verify, MIN_OVERLAP, CONTRACT_FORMAT } from '../learn.mjs';
import { extractRows, extractSource, rowsOverlap, looksBlocked } from '../extract.mjs';

const RESULTS = readFileSync(new URL('./fixtures/generic-results.html', import.meta.url), 'utf8');
const stub = (body, status = 200, url = 'https://shop.example/s?q=guitar') => async () => ({ ok: true, status, url, body, ms: 1 });

const searchVerb = { method: 'GET', action: 'https://shop.example/s?ref=nav', args: ['q'], fields: [{ name: 'q', type: 'search' }], source: 'form' };

test('contractFor writes the request from the form and keeps the query as a placeholder', () => {
  const c = contractFor(searchVerb, 'q', 'https://shop.example/s?q=guitar&sort=price&ref=nav', { now: 0 });
  assert.equal(c.format, CONTRACT_FORMAT);
  assert.equal(c.request.method, 'GET');
  assert.equal(c.request.url, 'https://shop.example/s');
  assert.deepEqual(c.request.input, { q: '<query>' });
  assert.deepEqual(c.request.fixed, { sort: 'price' });
  assert.equal(c.verified, false);
  assert.equal(JSON.stringify(c).includes('guitar'), false);
});

test('requestFor fills the placeholder, carries constants and flags, and never mutates the contract', () => {
  const c = contractFor(searchVerb, 'q', 'https://shop.example/s?q=x&sort=price');
  const r = requestFor(c, ['fender', 'strat'], { page: '2' });
  const u = new URL(r.url);
  assert.equal(u.searchParams.get('q'), 'fender strat');
  assert.equal(u.searchParams.get('sort'), 'price');
  assert.equal(u.searchParams.get('page'), '2');
  assert.deepEqual(c.request.input, { q: '<query>' });
});

test('requestFor on a POST form sends a form body', () => {
  const c = contractFor({ ...searchVerb, method: 'POST', action: 'https://shop.example/search' }, 'q', 'https://shop.example/search');
  const r = requestFor(c, ['hat']);
  assert.equal(r.method, 'POST');
  assert.equal(r.body, 'q=hat');
  assert.equal(r.headers['content-type'], 'application/x-www-form-urlencoded');
});

test('the same extractor reads the same rows in linkedom as it would in a page', () => {
  const { document } = parseHTML(RESULTS);
  const rows = extractRows(document, 'https://shop.example/s?q=guitar');
  assert.ok(rows.length >= 5, `got ${rows.length} rows`);
  assert.equal(rows[0].title, 'Fender Player Stratocaster Electric Guitar');
  assert.equal(rows[0].price, 799.99); // structured: price is a number now
  assert.equal(rows[0].url, 'https://shop.example/p/fender-player-strat/1001?ref=srp_1'); // query preserved (fixes youtube-style dedup); tracking stripped downstream when stored
  assert.equal(rows[0].id, '1001');
  // the nav, the footer and the "Sponsored" chrome are not results
  assert.ok(!rows.some((r) => /sponsored|sign in|help/i.test(r.title)));
  // the tracking wrapper is unwrapped
  assert.ok(rows.every((r) => !r.url.includes('redirect')));
});

test('extractSource is one expression over the page\'s own document and URL, with no imports', () => {
  const src = extractSource(7);
  assert.ok(src.startsWith('({ rows: (') && src.endsWith('(document, location.href) })'));
  assert.ok(src.includes('(document, location.href, 7, "")'));
  assert.ok(!src.includes('import'));
});

test('replay returns rows from a 200 page, and a reason for everything else', async () => {
  const c = contractFor(searchVerb, 'q', 'https://shop.example/s?q=x');
  const ok = await replay(c, ['guitar'], {}, { fetcher: stub(RESULTS) });
  assert.equal(ok.ok, true);
  assert.ok(ok.rows.length >= 5);
  assert.equal((await replay(c, ['guitar'], {}, { fetcher: stub(RESULTS, 503) })).why, 'status_503');
  assert.equal((await replay(c, ['guitar'], {}, { fetcher: async () => ({ ok: false, transport: 'timeout' }) })).why, 'timeout');
  assert.equal((await replay(c, ['guitar'], {}, { fetcher: stub('<html><body>Please verify you are human</body></html>') })).why, 'bot_check');
  assert.equal((await replay(c, ['guitar'], {}, { fetcher: stub('<html><body><p>nothing here</p></body></html>') })).why, 'no_rows');
});

test('verify passes only when the replay reproduces what the browser showed', async () => {
  const c = contractFor(searchVerb, 'q', 'https://shop.example/s?q=x');
  const { document } = parseHTML(RESULTS);
  const browserRows = extractRows(document, 'https://shop.example/s?q=guitar');
  const good = await verify(c, ['guitar'], {}, browserRows, { fetcher: stub(RESULTS) });
  assert.equal(good.verified, true);
  assert.equal(good.contract.verified, true);
  assert.ok(good.contract.verifiedAt);
  assert.ok(good.overlap >= MIN_OVERLAP);
  const other = browserRows.map((r, i) => ({ ...r, title: `Completely different ${i}` }));
  const bad = await verify(c, ['guitar'], {}, other, { fetcher: stub(RESULTS) });
  assert.equal(bad.verified, false);
  assert.equal(bad.why, 'rows_differ');
  const blocked = await verify(c, ['guitar'], {}, browserRows, { fetcher: stub('<html><body>captcha</body></html>') });
  assert.equal(blocked.verified, false);
  assert.equal(blocked.why, 'bot_check');
});

test('rowsOverlap is loose on order and punctuation, strict on content', () => {
  const a = [{ title: 'Fender Player Stratocaster' }, { title: 'Gibson Les Paul Studio' }, { title: 'Ibanez RG' }];
  const b = [{ title: 'ibanez rg' }, { title: 'Fender  Player Stratocaster!' }, { title: 'Something else' }];
  assert.equal(rowsOverlap(a, b), 2 / 3);
  assert.equal(rowsOverlap([], b), 0);
});

test('looksBlocked recognises a wall and not a shop', () => {
  assert.equal(looksBlocked('Enter the characters you see below'), true);
  assert.equal(looksBlocked('Access Denied You don\'t have permission'), true);
  assert.equal(looksBlocked('Results for guitar: 24 items'), false);
  assert.equal(looksBlocked('Hang Tight! Routing to checkout... please wait'), true, 'a holding page is a wall');
});

test('a replay that drops the prices the browser showed does not verify, and a priced contract that returns none is a miss', async () => {
  const { verify } = await import('../learn.mjs');
  const browserRows = [{ title: 'Alpha Jacket', price: 100 }, { title: 'Beta Jacket', price: 120 }, { title: 'Gamma Jacket', price: 90 }];
  const html = '<html><body><ul>' + browserRows.map((r, i) => `<li><h3><a href="/p/${i}">${r.title}</a></h3><p>A warm ${r.title.toLowerCase()} for the hills, breathable and light.</p></li>`).join('') + '</ul></body></html>';
  const fetcher = async (url) => ({ ok: true, status: 200, url, body: html });
  const contract = { format: 3, request: { method: 'GET', url: 'https://shop.example/s', input: { q: '<query>' }, fixed: {} }, extractor: 'rows', verified: false };
  const v = await verify(contract, ['jacket'], {}, browserRows, { domain: 'shop.example', fetcher });
  assert.equal(v.verified, false);
  assert.equal(v.why, 'fields_differ');
});
