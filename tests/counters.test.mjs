// The counters behind okati.sh, run over node:sqlite so no Worker is needed.
// The exact same class runs inside the Durable Object.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Counters, nodeSql, CAP_MS, dayOf } from '../service/counters.mjs';

const fresh = () => new Counters(nodeSql(new DatabaseSync(':memory:'))).init();
const T0 = Date.parse('2026-09-18T10:00:00Z');

test('a fresh store has three zeros', () => {
  assert.deepEqual(fresh().totals(), { installs: 0, commands: 0, sites_indexed: 0 });
});

test('init is idempotent', () => {
  const c = fresh(); c.init(); c.init();
  assert.deepEqual(c.totals(), { installs: 0, commands: 0, sites_indexed: 0 });
});

test('one command counts once, in usage and in the total', () => {
  const c = fresh();
  assert.deepEqual(c.count({ domain: 'amazon.com', subcommand: 'search', via: 'replay', ok: true, ms: 1900, deviceHash: 'd1', now: T0 }), { counted: true });
  assert.equal(c.totals().commands, 1);
  assert.deepEqual(c.useCounts('amazon.com'), { search: 1 });
  const rows = c.perDomain('amazon.com');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total_ms, 1900);
});

test('the same device cannot count the same subcommand twice inside the cap', () => {
  const c = fresh();
  c.count({ domain: 'a.com', subcommand: 'search', via: 'browser', ok: true, ms: 1, deviceHash: 'd1', now: T0 });
  assert.deepEqual(c.count({ domain: 'a.com', subcommand: 'search', via: 'browser', ok: true, ms: 1, deviceHash: 'd1', now: T0 + CAP_MS - 1 }), { counted: false, why: 'capped' });
  assert.equal(c.totals().commands, 1);
  assert.deepEqual(c.count({ domain: 'a.com', subcommand: 'search', via: 'browser', ok: true, ms: 1, deviceHash: 'd1', now: T0 + CAP_MS }), { counted: true });
  assert.equal(c.totals().commands, 2);
});

test('the cap is per device and per subcommand, not global', () => {
  const c = fresh();
  c.count({ domain: 'a.com', subcommand: 'search', via: 'browser', ok: true, ms: 1, deviceHash: 'd1', now: T0 });
  assert.equal(c.count({ domain: 'a.com', subcommand: 'search', via: 'browser', ok: true, ms: 1, deviceHash: 'd2', now: T0 }).counted, true);
  assert.equal(c.count({ domain: 'a.com', subcommand: 'cart', via: 'browser', ok: true, ms: 1, deviceHash: 'd1', now: T0 }).counted, true);
  assert.equal(c.totals().commands, 3);
});

test('an invalid via or a missing domain is refused, not stored', () => {
  const c = fresh();
  assert.equal(c.count({ domain: 'a.com', subcommand: 'search', via: 'magic', ok: true, ms: 1, now: T0 }).counted, false);
  assert.equal(c.count({ domain: '', subcommand: 'search', via: 'replay', ok: true, ms: 1, now: T0 }).counted, false);
  assert.equal(c.totals().commands, 0);
});

test('ok and failed runs of one subcommand are separate rows, one total', () => {
  const c = fresh();
  c.count({ domain: 'a.com', subcommand: 'cart add', via: 'replay', ok: true, ms: 10, now: T0 });
  c.count({ domain: 'a.com', subcommand: 'cart add', via: 'replay', ok: false, ms: 20, now: T0 });
  c.count({ domain: 'a.com', subcommand: 'cart add', via: 'browser', ok: true, ms: 30, now: T0 });
  assert.equal(c.perDomain('a.com').length, 3);
  assert.deepEqual(c.useCounts('a.com'), { 'cart add': 3 });
});

test('a site is indexed once, no matter how many routes land', () => {
  const c = fresh();
  assert.equal(c.siteIndexed('target.com', T0), true);
  assert.equal(c.siteIndexed('target.com', T0), false);
  assert.equal(c.siteIndexed('ebay.com', T0), true);
  assert.equal(c.totals().sites_indexed, 2);
});

test('installs are a plain increment', () => {
  const c = fresh(); c.install(); c.install();
  assert.equal(c.totals().installs, 2);
});

test('usage is bucketed by UTC day', () => {
  const c = fresh();
  c.count({ domain: 'a.com', subcommand: 'search', via: 'replay', ok: true, ms: 5, now: T0 });
  c.count({ domain: 'a.com', subcommand: 'search', via: 'replay', ok: true, ms: 5, now: T0 + 86_400_000 });
  const days = c.byDay();
  assert.deepEqual(days.map((d) => d.day), [dayOf(T0), dayOf(T0 + 86_400_000)]);
});

test("today's browser fallbacks are listed by count, never by who", () => {
  const c = fresh();
  for (let i = 0; i < 3; i += 1) c.count({ domain: 'b.com', subcommand: 'search', via: 'browser', ok: true, ms: 1, now: T0 + i });
  c.count({ domain: 'c.com', subcommand: 'cart', via: 'browser', ok: false, ms: 1, now: T0 });
  c.count({ domain: 'a.com', subcommand: 'search', via: 'replay', ok: true, ms: 1, now: T0 });
  const rows = c.fallbacksToday(T0);
  assert.deepEqual(rows.map((r) => [r.domain, r.uses]), [['b.com', 3], ['c.com', 1]]);
  assert.ok(!Object.keys(rows[0]).some((k) => /device|account|ip/.test(k)));
});

test('enrolment from one address is bounded per hour', () => {
  const c = fresh();
  for (let i = 0; i < 20; i += 1) assert.equal(c.enrol('ip1', 20, T0).allowed, true);
  assert.equal(c.enrol('ip1', 20, T0).allowed, false);
  assert.equal(c.enrol('ip2', 20, T0).allowed, true);
  assert.equal(c.enrol('ip1', 20, T0 + 3_600_000).allowed, true);
});

test('sweep forgets device hashes and enrolment buckets older than a day, and nothing else', () => {
  const c = fresh();
  c.count({ domain: 'a.com', subcommand: 'search', via: 'replay', ok: true, ms: 1, deviceHash: 'old', now: T0 - 2 * 86_400_000 });
  c.enrol('ip1', 20, T0 - 2 * 86_400_000);
  c.sweep(T0);
  assert.equal(c.count({ domain: 'a.com', subcommand: 'search', via: 'replay', ok: true, ms: 1, deviceHash: 'old', now: T0 }).counted, true);
  assert.equal(c.totals().commands, 2);
});
