// The last-rung rescue: pure parts tested without a browser or network. The
// model caller is injected, so we drive it with canned answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionPrompt, parseAction, extractPrompt, parseRows, rescue, factsPrompt, parseFacts } from '../rescue.mjs';

const digest = [
  { i: 0, tag: 'a', type: '', role: '', label: 'Sign in', name: '' },
  { i: 1, tag: 'input', type: 'text', role: 'combobox', label: 'Search GitHub', name: 'q' },
  { i: 2, tag: 'button', type: '', role: '', label: 'Sign up', name: '' },
];

test('actionPrompt lists the controls with their indices and the intent', () => {
  const msgs = actionPrompt('github.com', 'search for kubernetes', digest);
  assert.equal(msgs.length, 2);
  assert.match(msgs[1].content, /Intent: search for kubernetes/);
  assert.match(msgs[1].content, /1: <input type=text role=combobox> "search github"/);
});

test('parseAction reads a fill/click/none, and rejects a made-up shape', () => {
  assert.deepEqual(parseAction('{"action":"fill","index":1,"value":"kubernetes"}'), { action: 'fill', index: 1, value: 'kubernetes' });
  assert.deepEqual(parseAction('sure! {"action":"click","index":2}'), { action: 'click', index: 2, value: undefined });
  assert.deepEqual(parseAction('{"action":"none"}'), { action: 'none' });
  assert.deepEqual(parseAction('{"action":"fill"}'), { action: 'none' }); // no index
  assert.deepEqual(parseAction('not json'), { action: 'none' });
});

test('parseRows keeps real rows, drops junk, caps at 15', () => {
  const good = JSON.stringify({ rows: [{ title: 'kubernetes/kubernetes', url: 'https://github.com/kubernetes/kubernetes' }, { title: '', url: 'x' }, { notitle: 1 }] });
  const rows = parseRows(good);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'kubernetes/kubernetes');
  assert.equal(rows[0].price, null);
  assert.deepEqual(parseRows('garbage'), []);
  assert.equal(parseRows(JSON.stringify({ rows: Array.from({ length: 30 }, (_, i) => ({ title: `r${i}` })) })).length, 15);
});

test('extractPrompt caps the page text it sends', () => {
  const big = 'x'.repeat(10000);
  const msgs = extractPrompt('shop.example', 'shoes', big);
  assert.ok(msgs[1].content.length < 6500);
});

test('rescue fills the search box, then returns rows the reader finds', async () => {
  const acted = [];
  const page = {
    url: async () => 'https://github.com/search?q=kubernetes',
    evaluate: async (src) => (typeof src === 'string' && src.includes('data-okati-r') ? digest : ''),
    locator: (s) => ({ first: () => ({ count: async () => 1, fill: async (v) => acted.push(['fill', s, v]), press: async () => acted.push(['press', s]), click: async () => acted.push(['click', s]) }) }),
    waitForLoadState: async () => {},
  };
  const ask = async () => ({ content: '{"action":"fill","index":1,"value":"kubernetes"}' });
  const extractRows = async () => [{ title: 'kubernetes/kubernetes' }, { title: 'kubectl' }, { title: 'minikube' }];
  const r = await rescue({ page, domain: 'github.com', intent: 'search kubernetes', query: 'kubernetes', ask, extractRows });
  assert.equal(r.via, 'action');
  assert.equal(r.rows.length, 3);
  assert.ok(acted.some(([a]) => a === 'fill'));
});

test('rescue falls to model row-extraction when the reader still finds nothing', async () => {
  let url = 'https://x.com/';
  const page = {
    url: async () => url,
    evaluate: async (src) => (typeof src === 'string' && src.includes('data-okati-r') ? digest : 'Widget One\nWidget Two\nWidget Three'),
    locator: () => ({ first: () => ({ count: async () => 1, fill: async () => { url = 'https://x.com/search?q=widget'; }, press: async () => {}, click: async () => {} }) }),
    waitForLoadState: async () => {},
  };
  let call = 0;
  const ask = async () => { call += 1; return { content: call === 1 ? '{"action":"fill","index":1,"value":"widget"}' : '{"rows":[{"title":"Widget One"},{"title":"Widget Two"}]}' }; };
  const r = await rescue({ page, domain: 'x.com', intent: 'search widget', query: 'widget', ask, extractRows: async () => [] });
  assert.equal(r.via, 'extract');
  assert.equal(r.rows.length, 2);
});

test('rescue REFUSES rows that are not about the query (no lying)', async () => {
  const page = {
    url: async () => 'https://x.com/',   // never navigated
    evaluate: async (src) => (typeof src === 'string' && src.includes('data-okati-r') ? digest : 'Automate your path to production'),
    locator: () => ({ first: () => ({ count: async () => 1, fill: async () => {}, press: async () => {}, click: async () => {} }) }),
    waitForLoadState: async () => {},
  };
  let call = 0;
  const ask = async () => { call += 1; return { content: call === 1 ? '{"action":"fill","index":1,"value":"kubernetes"}' : '{"rows":[{"title":"Automate your path to production"},{"title":"Code instantly"}]}' }; };
  const r = await rescue({ page, domain: 'github.com', intent: 'search kubernetes', query: 'kubernetes', ask,
    extractRows: async () => [{ title: 'Automate your path to production' }, { title: 'Code instantly' }, { title: 'Share ideas' }] });
  assert.equal(r.rows.length, 0, 'homepage hero is not a result for kubernetes');
  assert.equal(r.via, 'none');
});

test('rescue returns empty (never throws) when the model declines', async () => {
  const page = { evaluate: async () => digest, locator: () => ({ first: () => ({ count: async () => 0 }) }), waitForLoadState: async () => {} };
  const r = await rescue({ page, domain: 'x.com', intent: 'search', query: 'q', ask: async () => ({ content: '{"action":"none"}' }), extractRows: async () => [] });
  assert.equal(r.rows.length, 0);
  assert.equal(r.via, 'none');
});

test('parseFacts keeps concise key/values, drops junk, caps at 12', () => {
  const good = JSON.stringify({ facts: { Price: '$129.99', Rating: 4.6, brand: 'Nike', '': 'x', junk: { a: 1 } } });
  const f = parseFacts(good);
  assert.equal(f.price, '$129.99');
  assert.equal(f.rating, '4.6');
  assert.equal(f.brand, 'Nike');
  assert.equal('' in f, false);
  assert.equal(parseFacts('not json').price, undefined);
  assert.deepEqual(parseFacts(JSON.stringify({ facts: {} })), {});
});

test('factsPrompt caps the page text', () => {
  const msgs = factsPrompt('shop.example', 'Widget', 'x'.repeat(9000));
  assert.ok(msgs[1].content.length < 5500);
});

test('landedSearch keeps the real search URL a rescue navigated to, and nothing else', async () => {
  const { landedSearch } = await import('../rescue.mjs');
  assert.deepEqual(landedSearch('https://swarovski.com/', 'https://www.swarovski.com/en-US/search/?q=jacket&sort=relevance', 'jacket'),
    { action: 'https://www.swarovski.com/en-US/search/', field: 'q', lastUrl: 'https://www.swarovski.com/en-US/search/?q=jacket&sort=relevance' });
  assert.equal(landedSearch('https://x.example/', 'https://x.example/', 'jacket'), null, 'no navigation, nothing learned');
  assert.equal(landedSearch('https://x.example/', 'https://x.example/results', 'jacket'), null, 'no parameter carries the query');
  assert.equal(landedSearch('https://x.example/', 'https://x.example/s?term=Rain%20Jacket', 'rain jacket')?.field, 'term', 'normalized match');
});

test('looksChrome: off-query unpriced rows are chrome; priced or on-query rows are results', async () => {
  const { looksChrome } = await import('../rescue.mjs');
  const chrome = ['Programs & Features', 'Shop by Category', 'Shop by Stores', 'Share cart and earn'].map((title) => ({ title }));
  assert.equal(looksChrome(chrome, 'paneer'), true);
  const sneakers = ['Chuck 70', 'Run Star Hike', 'One Star Pro'].map((title, i) => ({ title, price: 70 + i }));
  assert.equal(looksChrome(sneakers, 'sneakers'), false, 'priced rows may not echo the query');
  const fares = ['Caltrain / Landing Page', 'Proposed Fares', 'Fare Structure', 'Clipper'].map((title) => ({ title }));
  assert.equal(looksChrome(fares, 'fares'), false, 'on-query site-search rows are results');
  assert.equal(looksChrome(chrome.slice(0, 2), 'paneer'), false, 'thin lists are judged elsewhere');
  assert.equal(looksChrome(chrome, ''), false);
});

test('looksChrome: one priced row does not excuse an unrelated list; half must be priced', async () => {
  const { looksChrome } = await import('../rescue.mjs');
  const rows = [{ title: 'From our blog' }, { title: 'Careers' }, { title: 'Sponsored: Widget', price: 9 }, { title: 'Help center' }];
  assert.equal(looksChrome(rows, 'paneer'), true);
});

test('rescue never returns rows the chrome gate rejects, even after a search-shaped navigation', async () => {
  const { rescue } = await import('../rescue.mjs');
  const chrome = [{ title: 'Shop by Category' }, { title: 'Programs & Features' }, { title: 'Share cart and earn' }];
  let url = 'https://x.test/';
  const page = {
    url: () => url,
    evaluate: async (src) => (String(src).includes('digest') ? [{ i: 0, kind: 'input', text: 'Search' }] : ''),
    locator: () => ({ first: () => ({ count: async () => 1, fill: async () => { url = 'https://x.test/search?q=paneer'; }, press: async () => {}, click: async () => {} }) }),
    waitForLoadState: async () => {},
  };
  const ask = async () => ({ content: JSON.stringify({ action: 'fill', index: 0, value: 'paneer' }) });
  const res = await rescue({ page, domain: 'x.test', intent: 'search paneer', query: 'paneer', ask, extractRows: async () => chrome, maxActions: 1 });
  assert.equal(res.rows.length, 0, 'chrome after navigation is not a result');
});

test('a confirmed submit does not make a refusal page with one priced row a result', async () => {
  const { rescue } = await import('../rescue.mjs');
  const rows = [{ title: 'Travel pillow', price: '$29' }, { title: 'Neck rest', price: '$19' }, { title: 'Eye mask', price: '$9' }];
  const page = {
    url: () => 'https://x.test/error',
    evaluate: async (src) => (String(src).includes('digest') ? [] : 'No flights available for these dates. Travel pillow $29 Neck rest $19 Eye mask $9'),
    locator: () => ({ first: () => ({ count: async () => 0 }) }),
    waitForLoadState: async () => {},
  };
  const ask = async () => ({ content: JSON.stringify({ rows }) });
  const res = await rescue({ page, domain: 'x.test', intent: 'search', query: 'SFO JFK 2026-10-15', ask, extractRows: async () => [], maxActions: 0, submitted: true });
  assert.equal(res.rows.length, 0, 'the page refused; nothing on it is the answer');
});
