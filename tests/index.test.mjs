// The shared index document: what enters it, how two copies combine, and how
// an agent sees its subcommands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrubDoc, mergeIndex, rankVerbs, pageOf, findIn, PAGE_SIZE } from '../index.mjs';

const doc = (over = {}) => ({
  domain: 'shop.example',
  title: 'Shop',
  discoveredAt: '2026-09-18T00:00:00.000Z',
  verbs: {
    search: { method: 'GET', action: 'https://shop.example/s?ref=nav', args: ['q'], source: 'form', lastResults: [{ n: 1 }], lastUrl: 'https://shop.example/s?q=secret' },
    cart: { method: 'GET', action: 'https://shop.example/cart', args: [], source: 'route' },
  },
  routes: [{ path: '/orders/123-4567', href: 'https://shop.example/orders/123-4567?utm_source=x' }, { path: '/deals' }],
  endpoints: [{ method: 'GET', url: 'https://shop.example/api/suggest?sid=abc', params: ['q'] }],
  session: { cookies: 'never' },
  lastResults: [{ n: 1, title: 'private' }],
  ...over,
});

test('scrubDoc drops everything about one person\'s run', () => {
  const s = scrubDoc(doc());
  assert.equal(s.lastResults, undefined);
  assert.equal(s.session, undefined);
  assert.equal(s.verbs.search.lastResults, undefined);
  assert.equal(s.verbs.search.lastUrl, undefined);
  assert.equal(JSON.stringify(s).includes('secret'), false);
});

test('scrubDoc templates routes and strips tracking from actions and endpoints', () => {
  const s = scrubDoc(doc());
  assert.deepEqual(s.routes, [{ path: '/orders/{}' }, { path: '/deals' }]);
  assert.equal(s.verbs.search.action, 'https://shop.example/s');
  assert.equal(s.endpoints[0].url, 'https://shop.example/api/suggest');
});

test('scrubDoc refuses a document with no domain, and a verb with a strange name', () => {
  assert.equal(scrubDoc({ title: 'x' }), null);
  const s = scrubDoc(doc({ verbs: { 'rm -rf /': { method: 'GET', action: 'https://shop.example/x' }, ok: { method: 'GET', action: 'https://shop.example/ok' } } }));
  assert.deepEqual(Object.keys(s.verbs), ['ok']);
});

test('mergeIndex from nothing is the scrubbed document at version 1', () => {
  const { doc: m, firstVerified } = mergeIndex(null, doc(), Date.parse('2026-09-18T01:00:00Z'));
  assert.equal(m.version, 1);
  assert.equal(firstVerified, false);
  assert.equal(m.indexedAt, null);
  assert.deepEqual(Object.keys(m.verbs), ['search', 'cart']);
});

test('mergeIndex only adds names; existing verbs keep their definition', () => {
  const first = mergeIndex(null, doc()).doc;
  const incoming = doc({ verbs: { search: { method: 'POST', action: 'https://shop.example/other' }, orders: { method: 'GET', action: 'https://shop.example/orders' } } });
  const { doc: m } = mergeIndex(first, incoming);
  assert.equal(m.verbs.search.method, 'GET');
  assert.deepEqual(Object.keys(m.verbs).sort(), ['cart', 'orders', 'search']);
  assert.equal(m.version, 2);
});

test('mergeIndex takes a newer verified contract and marks the site indexed once', () => {
  const first = mergeIndex(null, doc()).doc;
  const verifiedAt = '2026-09-18T02:00:00.000Z';
  const withContract = doc({ verbs: { search: { ...doc().verbs.search, contract: { format: 3, verified: true, verifiedAt, request: { method: 'GET', url: 'https://shop.example/s', input: { q: '<query>' } } } } } });
  const second = mergeIndex(first, withContract, Date.parse('2026-09-18T02:00:01Z'));
  assert.equal(second.firstVerified, true);
  assert.equal(second.doc.indexedAt, '2026-09-18T02:00:01.000Z');
  assert.equal(second.doc.verbs.search.contract.verifiedAt, verifiedAt);
  // an older verified contract does not replace a newer one
  const older = doc({ verbs: { search: { ...doc().verbs.search, contract: { format: 3, verified: true, verifiedAt: '2026-09-17T00:00:00.000Z' } } } });
  const third = mergeIndex(second.doc, older);
  assert.equal(third.firstVerified, false);
  assert.equal(third.doc.verbs.search.contract.verifiedAt, verifiedAt);
  assert.equal(third.doc.indexedAt, second.doc.indexedAt);
});

test('an unverified contract never enters the index', () => {
  const first = mergeIndex(null, doc()).doc;
  const candidate = doc({ verbs: { search: { ...doc().verbs.search, contract: { format: 3, verified: false } } } });
  const { doc: m, firstVerified } = mergeIndex(first, candidate);
  assert.equal(m.verbs.search.contract, undefined);
  assert.equal(firstVerified, false);
});

test('rankVerbs orders by use, then by the order the page presented them', () => {
  const d = { verbs: { login: {}, search: {}, cart: {}, deals: {} } };
  assert.deepEqual(rankVerbs(d, {}), ['login', 'search', 'cart', 'deals']);
  assert.deepEqual(rankVerbs(d, { search: 40, cart: 12, login: 3 }), ['search', 'cart', 'login', 'deals']);
});

test('pageOf never cuts the list, it pages it', () => {
  const list = Array.from({ length: 45 }, (_, i) => `v${i}`);
  const p1 = pageOf(list);
  assert.equal(p1.items.length, PAGE_SIZE);
  assert.equal(p1.pages, 3);
  assert.equal(p1.total, 45);
  assert.deepEqual(pageOf(list, 3).items, list.slice(40));
  assert.deepEqual(pageOf(list, 99).items, []);
  assert.equal(pageOf([]).pages, 1);
});

test('findIn matches names, descriptions and aliases', () => {
  const d = { verbs: { search: { describe: 'find things' }, wishlist: { describe: 'your saved items', aliases: ['favourites'] }, cart: {} } };
  assert.deepEqual(findIn(d, 'saved'), ['wishlist']);
  assert.deepEqual(findIn(d, 'fav'), ['wishlist']);
  assert.deepEqual(findIn(d, 'find'), ['search']);
  assert.deepEqual(findIn(d, ''), ['search', 'wishlist', 'cart']);
});

test('mergeIndex: a structured verb supersedes a non-structured verb of the same name', async () => {
  const { mergeIndex } = await import('../index.mjs');
  const existing = { domain: 'air.example', verbs: {
    search: { method: 'GET', action: 'https://air.example/', args: ['cobrowse.pin'], fields: [{ name: 'cobrowse.pin', type: 'text' }], source: 'form', useCount: 7,
      contract: { format: 3, verified: true, verifiedAt: '2026-09-01T00:00:00.000Z', request: { url: 'https://air.example/', input: {} } } },
  }, routes: [], endpoints: [] };
  const incoming = { domain: 'air.example', verbs: {
    search: { method: 'GET', action: 'https://air.example/', args: ['from', 'to', 'depart'], source: 'form', structured: true,
      usage: 'search from=<text> to=<text> depart=<text>',
      fields: [{ arg: 'from', name: 'origin', type: 'text', required: true }, { arg: 'to', name: 'dest', type: 'text', required: true }, { arg: 'depart', name: 'd', type: 'text', required: true }] },
  }, routes: [], endpoints: [] };
  const { doc } = mergeIndex(existing, incoming, 1000);
  const s = doc.verbs.search;
  assert.equal(s.structured, true);
  assert.equal(s.usage, 'search from=<text> to=<text> depart=<text>');
  assert.deepEqual(s.args, ['from', 'to', 'depart']);
  assert.equal(s.contract, undefined);   // the old form's contract is meaningless for the new form
  assert.equal(s.useCount, 7);           // use counts carry over
  // and the reverse never clobbers: a stale non-structured incoming leaves a structured existing alone
  const back = mergeIndex({ domain: 'air.example', verbs: { search: incoming.verbs.search }, routes: [], endpoints: [] }, existing, 2000).doc.verbs.search;
  assert.equal(back.structured, true);
});

test('scrubDoc drops synthetic verbs: a guessed command never becomes the site vocabulary', async () => {
  const { scrubDoc } = await import('../index.mjs');
  const doc = { domain: 'x.test', title: 'X', verbs: {
    search: { method: 'GET', action: 'https://x.test/search', args: ['q'] },
    see: { synthetic: true, method: 'GET', action: 'https://x.test', args: ['query'], source: 'rescue', lastUrl: 'https://x.test/?query=what' },
    lookup: { synthetic: true, rescuable: true, describe: 'find things' },
  } };
  const out = scrubDoc(doc);
  assert.deepEqual(Object.keys(out.verbs), ['search', 'lookup'], 'a rescue-proven verb is a lesson and stays');
});

const proven = (over = {}) => ({ format: 3, verified: true, verifiedAt: '2026-09-19T00:00:00.000Z', overlap: 0.8, verifiedRows: 12, request: { method: 'GET', url: 'https://x.test/s', input: { q: '<query>' }, fixed: {} }, extractor: 'rows', ...over });

test('CURRENT_CONTRACT_FORMAT is the format the client replays', async () => {
  const { CURRENT_CONTRACT_FORMAT } = await import('../index.mjs');
  const learn = await import('../learn.mjs');
  assert.equal(CURRENT_CONTRACT_FORMAT, learn.CONTRACT_FORMAT);
});

test('merge clears a stored guess flag once the verb has a full verification record', async () => {
  const { mergeIndex } = await import('../index.mjs');
  const existing = { domain: 'x.test', verbs: { search: { synthetic: true, rescuable: true, method: 'GET', action: 'https://x.test/s', args: ['q'], contract: proven() } }, routes: [], endpoints: [] };
  const incoming = { domain: 'x.test', verbs: { search: { rescuable: true, method: 'GET', action: 'https://x.test/s', args: ['q'], contract: proven() } }, routes: [], endpoints: [] };
  const out = mergeIndex(existing, incoming, 5).doc.verbs.search;
  assert.equal(out.synthetic, undefined);
  assert.equal(out.contract.verified, true);
});

test('merge keeps the guess flag when the contract has no verification record', async () => {
  const { mergeIndex } = await import('../index.mjs');
  const bare = { format: 3, verified: true, verifiedAt: '2026-09-19T00:00:00.000Z', request: { method: 'GET', url: 'https://x.test/s', input: {}, fixed: {} }, extractor: 'rows' };
  const existing = { domain: 'x.test', verbs: { search: { synthetic: true, rescuable: true, method: 'GET', action: 'https://x.test/s', args: ['q'], contract: bare } }, routes: [], endpoints: [] };
  const incoming = { domain: 'x.test', verbs: { search: { rescuable: true, method: 'GET', action: 'https://x.test/s', args: ['q'], contract: bare } }, routes: [], endpoints: [] };
  assert.equal(mergeIndex(existing, incoming, 5).doc.verbs.search.synthetic, true);
});

test('repairDoc clears only a flag backed by a current-format verification record, and only reports old contracts', async () => {
  const { repairDoc } = await import('../index.mjs');
  const old = proven({ format: 2 });
  const doc = { domain: 'x.test', title: 'X', verbs: {
    good: { synthetic: true, rescuable: true, contract: proven() },
    bare: { synthetic: true, contract: proven({ overlap: undefined, verifiedRows: undefined }) },
    oldfmt: { synthetic: true, contract: old },
    oldonly: { contract: old },
    unverified: { synthetic: true, contract: { format: 3, verified: false } },
  } };
  const before = JSON.stringify(doc);
  const r = repairDoc(doc);
  assert.equal(JSON.stringify(doc), before, 'the input is not mutated');
  assert.deepEqual(r.cleared, ['good']);
  assert.equal(r.doc.verbs.good.synthetic, undefined);
  assert.equal(r.doc.verbs.good.contract.verifiedAt, '2026-09-19T00:00:00.000Z');
  assert.equal(r.doc.verbs.bare.synthetic, true);
  assert.equal(r.doc.verbs.oldfmt.synthetic, true);
  assert.deepEqual(r.kept.map((k) => k.verb).sort(), ['bare', 'oldfmt']);
  assert.deepEqual(r.stale.map((k) => k.verb).sort(), ['oldfmt', 'oldonly']);
  assert.deepEqual(r.doc.verbs.oldonly.contract, old, 'an old contract is never rewritten');
});

test('a one-document verification (overlap 1, zero rows) is a full record', async () => {
  const { hasVerificationRecord, repairDoc } = await import('../index.mjs');
  const doc1 = proven({ overlap: 1, verifiedRows: 0 });
  assert.equal(hasVerificationRecord(doc1), true);
  assert.deepEqual(repairDoc({ domain: 'x.test', verbs: { page: { synthetic: true, contract: doc1 } } }).cleared, ['page']);
  assert.equal(hasVerificationRecord(proven({ overlap: 0.9, verifiedRows: 0 })), false, 'a list needs 3 rows');
});

test('malformed verification fields are not a record and never throw', async () => {
  const { hasVerificationRecord, mergeIndex } = await import('../index.mjs');
  for (const bad of [{ verified: 'yes' }, { overlap: '0.9' }, { overlap: 1.5 }, { overlap: NaN }, { verifiedRows: 2.5 }, { verifiedRows: -1 }, { verifiedAt: 'not a date' }, { verifiedAt: 5 }, { overlap: { valueOf() { throw new Error('boom'); } } }]) {
    assert.equal(hasVerificationRecord(proven(bad)), false);
  }
  const incoming = { domain: 'x.test', verbs: { s: { method: 'GET', action: 'https://x.test/s', contract: proven({ overlap: { valueOf() { throw new Error('boom'); } } }) } }, routes: [], endpoints: [] };
  assert.doesNotThrow(() => mergeIndex(null, incoming, 1));
});

test('merge clears the flag on a new verb, on two flagged copies, and on a verb the incoming copy omits', async () => {
  const { mergeIndex } = await import('../index.mjs');
  const v = (extra = {}) => ({ rescuable: true, method: 'GET', action: 'https://x.test/s', args: ['q'], contract: proven(), ...extra });
  const fresh = mergeIndex(null, { domain: 'x.test', verbs: { a: v({ synthetic: true }) }, routes: [], endpoints: [] }, 1).doc;
  assert.equal(fresh.verbs.a.synthetic, undefined);
  const both = mergeIndex({ domain: 'x.test', verbs: { a: v({ synthetic: true }) }, routes: [], endpoints: [] }, { domain: 'x.test', verbs: { a: v({ synthetic: true }) }, routes: [], endpoints: [] }, 2).doc;
  assert.equal(both.verbs.a.synthetic, undefined);
  const omitted = mergeIndex({ domain: 'x.test', verbs: { a: v({ synthetic: true }) }, routes: [], endpoints: [] }, { domain: 'x.test', verbs: { b: { method: 'GET', action: 'https://x.test/b', args: [] } }, routes: [], endpoints: [] }, 3).doc;
  assert.equal(omitted.verbs.a.synthetic, undefined);
  assert.ok(omitted.verbs.b);
});

test('repairDoc reports a contract with no format as stale (the index stores it as format 2)', async () => {
  const { repairDoc } = await import('../index.mjs');
  const r = repairDoc({ domain: 'x.test', verbs: { s: { contract: { verified: true } } } });
  assert.deepEqual(r.stale, [{ verb: 's', format: null }]);
});
