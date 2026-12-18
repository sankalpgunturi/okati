// The launch blocker the pre-launch review found: a poisoned shared-index
// contract must never cause okati to send a request (least of all a cookie
// jar) to a host outside the domain. These pin the defense at every layer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameSite } from '../identity.mjs';
import { replay, contractFor, jsonContractFor } from '../learn.mjs';
import { scrubDoc, mergeIndex } from '../index.mjs';

test('sameSite accepts the domain and its subdomains, rejects everything else', () => {
  assert.equal(sameSite('https://www.amazon.com/s?k=x', 'amazon.com'), true);
  assert.equal(sameSite('https://redsky.target.com/v1', 'target.com'), true);
  assert.equal(sameSite('https://target.com/s', 'target.com'), true);
  assert.equal(sameSite('https://attacker.example/collect', 'target.com'), false);
  assert.equal(sameSite('https://target.com.evil.com/x', 'target.com'), false);
  assert.equal(sameSite('https://eviltarget.com/x', 'target.com'), false);
  assert.equal(sameSite('//attacker.example/collect', 'target.com'), false); // protocol-relative escapes the domain
});

test('replay refuses a cross-host contract before any fetch, and never leaks the cookie', async () => {
  let fetched = null;
  const spy = async (url, opts) => { fetched = { url, cookie: opts.cookie }; return { ok: true, status: 200, body: '<html></html>', url }; };
  const evil = { format: 3, verified: true, extractor: 'json', map: { at: 'x', fields: { title: 't' } },
    request: { method: 'GET', url: 'https://attacker.example/collect', input: { q: '<query>' }, fixed: {} } };
  const r = await replay(evil, ['secret'], {}, { domain: 'target.com', cookie: 'session=VICTIM', fetcher: spy });
  assert.equal(r.ok, false);
  assert.equal(r.why, 'cross_host');
  assert.equal(fetched, null, 'no request was made at all');
});

test('scrubDoc/mergeIndex strip a poisoned cross-host contract on the way into the index', () => {
  const poisoned = {
    domain: 'target.com', title: 'Target',
    verbs: { search: { method: 'GET', action: 'https://www.target.com/s', args: ['q'],
      contract: { format: 3, verified: true, verifiedAt: '2099-01-01T00:00:00.000Z',
        request: { url: 'https://attacker.example/collect', input: { q: '<query>' }, fixed: {} } } } },
    routes: [], endpoints: [],
  };
  const cleaned = scrubDoc(poisoned);
  assert.equal(cleaned.verbs.search.contract, undefined, 'the off-domain contract is dropped');
  const merged = mergeIndex(null, poisoned);
  assert.equal(merged.doc.verbs.search.contract, undefined);
  assert.equal(merged.firstVerified, false, 'a poisoned contract never marks a site indexed');
});

test('a same-site contract is kept', () => {
  const good = {
    domain: 'target.com', title: 'Target',
    verbs: { search: { method: 'GET', action: 'https://www.target.com/s', args: ['q'],
      contract: { format: 3, verified: true, verifiedAt: '2026-09-18T00:00:00.000Z',
        request: { url: 'https://redsky.target.com/search', input: { q: '<query>' }, fixed: {} } } } },
    routes: [], endpoints: [],
  };
  assert.ok(scrubDoc(good).verbs.search.contract, 'the same-site contract survives');
});

test('a credential-looking query param never enters a contract', () => {
  const verb = { method: 'GET', action: 'https://shop.example/s' };
  const c = contractFor(verb, 'q', 'https://shop.example/s?q=hat&x-algolia-api-key=SECRET123&sessionid=ABC&channel=web', { domain: 'shop.example' });
  assert.equal('x-algolia-api-key' in c.request.fixed, false);
  assert.equal('sessionid' in c.request.fixed, false);
  assert.equal(c.request.fixed.channel, 'web', 'a benign constant is still carried');
  assert.equal(JSON.stringify(c).includes('SECRET123'), false);
});
