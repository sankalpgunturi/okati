// D1 is the source of truth; this checks the document<->rows decomposition
// round-trips, so the KV cache built from D1 equals what went in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docToRows, rowsToDoc } from '../service/index-store.mjs';

const doc = {
  domain: 'shop.example', title: 'Shop', loginWall: true,
  discoveredAt: '2026-09-18T00:00:00.000Z', indexedAt: '2026-09-18T01:00:00.000Z',
  verbs: {
    search: { method: 'GET', action: 'https://shop.example/s', args: ['q'], source: 'form', describe: 'find things', useCount: 40,
      contract: { format: 3, verified: true, version: 3, verifiedAt: '2026-09-18T02:00:00.000Z', request: { url: 'https://shop.example/s', input: { q: '<query>' } } },
      aliases: ['find', 'look for'], filters: [{ flag: '--sort=price', label: 'Price' }] },
    cart: { method: 'GET', action: 'https://shop.example/cart', args: [], source: 'route' },
  },
  routes: [{ path: '/orders' }], endpoints: [{ method: 'GET', url: 'https://shop.example/api/x' }],
};

test('docToRows decomposes into sites, subcommands, contracts, aliases', () => {
  const r = docToRows(doc, 1000);
  assert.equal(r.site.domain, 'shop.example');
  assert.equal(r.site.login_wall, 1);
  assert.equal(r.subcommands.length, 2);
  assert.equal(r.contracts.length, 1);
  assert.equal(r.contracts[0].version, 3);
  assert.equal(r.aliases.length, 2);
  const search = r.subcommands.find((s) => s.name === 'search');
  assert.equal(search.status, 'compiled');
  assert.equal(search.use_count, 40);
});

test('rowsToDoc rebuilds an equivalent document', () => {
  const rows = docToRows(doc, 1000);
  const back = rowsToDoc(rows);
  assert.equal(back.domain, 'shop.example');
  assert.equal(back.title, 'Shop');
  assert.equal(back.loginWall, true);
  assert.deepEqual(Object.keys(back.verbs).sort(), ['cart', 'search']);
  assert.equal(back.verbs.search.contract.version, 3);
  assert.equal(back.verbs.search.contract.verified, true);
  assert.deepEqual(back.verbs.search.args, ['q']);
  assert.deepEqual(back.verbs.search.aliases.sort(), ['find', 'look for']);
  assert.deepEqual(back.verbs.search.filters, [{ flag: '--sort=price', label: 'Price' }]);
  assert.equal(back.verbs.search.method, 'GET');
  assert.equal(back.indexedAt, '2026-09-18T01:00:00.000Z');
  assert.equal(back.verbs.cart.contract, undefined);
});

test('subcommand order is preserved by page_order', () => {
  const back = rowsToDoc(docToRows(doc, 1000));
  assert.deepEqual(Object.keys(back.verbs), ['search', 'cart']);
});

test('an unverified contract is not written and does not come back', () => {
  const d2 = { domain: 'x.com', verbs: { search: { method: 'GET', action: 'https://x.com/s', contract: { format: 3, verified: false } } }, routes: [], endpoints: [] };
  const rows = docToRows(d2, 1);
  assert.equal(rows.contracts.length, 0);
  assert.equal(rowsToDoc(rows).verbs.search.contract, undefined);
});
