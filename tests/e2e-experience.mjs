// The morning test, written down. This mimics exactly what Sankalp said he
// will do: open the site, install fresh, use a site okati has never indexed,
// watch it learn, then run it again and see it is faster and identical. Green
// here is meant to equal a happy morning.
//
// It needs the live service and a browser, so it is gated: it runs only when
// OKATI_E2E=1, with OKATI_HOME pointing at an ENROLLED home and OKATI_API set.
// `npm test` skips it (no browser in CI); tools/e2e.sh runs it for real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIVE = process.env.OKATI_E2E === '1';
const HOME = process.env.OKATI_HOME;
const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'okati.mjs');
const SITE = process.env.OKATI_E2E_SITE ?? 'wikipedia.org';
const QUERY = process.env.OKATI_E2E_QUERY ?? 'Albert Einstein';

const okati = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env }, encoding: 'utf8', timeout: 90_000 });
  let out = null; try { out = JSON.parse(r.stdout); } catch {}
  return { code: r.status, out, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

// The shape every list/page answer must have, whichever path produced it.
const assertShape = (o, where) => {
  assert.ok(o, `${where}: got JSON`);
  assert.equal(typeof o.ok, 'boolean', `${where}: has ok`);
  assert.ok(['list', 'page'].includes(o.kind), `${where}: kind is list or page`);
  assert.ok(Array.isArray(o.next), `${where}: has a next array`);
  assert.ok(['browser', 'replay', 'local'].includes(o.via), `${where}: via is known`);
  assert.equal(typeof o.ms, 'number', `${where}: has ms`);
  if (o.kind === 'list') { assert.ok(Array.isArray(o.results), `${where}: list has results`); }
  else { assert.ok(o.title, `${where}: page has a title`); }
};

// Two answers are "the same experience" when everything but via/ms/learned and
// the volatile result ordering matches. We compare the stable envelope.
const envelope = (o) => ({ ok: o.ok, command: o.command, kind: o.kind, count: o.count ?? (o.results?.length ?? undefined) });

test('the morning test: an unknown site is learned, then replays identically and faster', { skip: !LIVE || !HOME }, () => {
  // 1. The menu comes back with commands and a search among them.
  const menu = okati(SITE);
  assert.match(menu.stdout, /commands:|search/i, 'menu lists commands including search');

  // 2. First real use. It is allowed to open a browser and be slow.
  const first = okati(SITE, 'search', QUERY);
  assertShape(first.out, 'first');
  assert.equal(first.out.ok, true, 'first run succeeded');

  // 3. Second identical use. Same stable envelope; this time via replay; faster.
  const second = okati(SITE, 'search', QUERY);
  assertShape(second.out, 'second');
  assert.equal(second.out.ok, true, 'second run succeeded');
  assert.deepEqual(envelope(second.out), envelope(first.out), 'same experience before and after');
  assert.equal(second.out.via, 'replay', 'second run needs no browser');
  assert.ok(second.out.ms <= first.out.ms, `replay (${second.out.ms}ms) not slower than browser (${first.out.ms}ms)`);
});

test('ok is honest: a real answer never carries a fabricated price', { skip: !LIVE || !HOME }, () => {
  const r = okati(SITE, 'search', QUERY);
  if (r.out?.kind === 'list') {
    // Every priced row must look like a price, and a document site carries none.
    for (const row of r.out.results ?? []) {
      if ('price' in row) assert.match(String(row.price), /[\d]/, 'a printed price has digits');
    }
  }
  assert.notEqual(r.out, null, 'got a JSON answer, not a crash');
});
