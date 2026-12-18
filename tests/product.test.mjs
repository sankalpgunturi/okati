// The product boundary, tested where it can actually break.
//
// Everything here exists because of one correction on 2026-09-16: okati is the
// product, and an end user must never need a Browserbase account, key, project
// id, or a copy of anyone's local state. That is easy to state and easy to undo
// by accident, so each half of it is pinned by something mechanical.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CountersObject } from '../service/worker.mjs';
import { nodeSql } from '../service/counters.mjs';
import { DatabaseSync } from 'node:sqlite';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (f) => readFileSync(join(ROOT, f), 'utf8');

const CLIENT_FILES = ['okati.mjs', 'broker.mjs', 'direct.mjs'];

test('no client file reads a vendor credential from the environment', () => {
  // This is the whole product boundary in one assertion. Before 2026-09-16 the
  // client read BROWSERBASE_API_KEY and pasted it into a websocket url.
  for (const f of CLIENT_FILES) {
    const code = read(f)
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('//'))
      .join('\n');
    assert.ok(!/process\.env\.BROWSERBASE/.test(code), `${f} reads a vendor credential`);
    assert.ok(!/api\.browserbase\.com/.test(code), `${f} talks to the vendor directly`);
    assert.ok(!/connect\.[\w.]*browserbase\.com/.test(code), `${f} builds its own vendor connect url`);
  }
});

test('the client never asks for a vendor variable in its own error text', () => {
  const code = read('okati.mjs');
  assert.ok(!/set BROWSERBASE_API_KEY/.test(code));
  assert.ok(/okati login/.test(code), 'the unauthenticated path must point at okati login');
});

test('the installer does not require a vendor account or a repo token', () => {
  const sh = read('install.sh');
  assert.ok(!/BROWSERBASE/.test(sh), 'the installer mentions a vendor variable');
  assert.ok(!/\bgh\b api|GITHUB_TOKEN|gh auth/.test(sh), 'the installer needs GitHub auth');
  assert.ok(sh.includes('__API__'), 'the installer lost the placeholder the service substitutes');
  // An install that writes a shim before proving the code loads produces a CLI
  // that dies on its first import, which reads as "okati is broken", not
  // "okati is absent". Verified before the shim, always.
  assert.ok(sh.indexOf('loadSchema') < sh.indexOf('$BIN_DIR/okati'), 'the shim is written before the load check');
});

test('credentials are written private, and hold only an okati token', async () => {
  const broker = await import('../broker.mjs');
  const home = mkdtempSync(join(tmpdir(), 'okati-test-'));
  try {
    const path = broker.saveCredentials(home, { apiBase: 'https://example.invalid', token: 'okati_deadbeef', account: 'a' });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const rec = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(Object.keys(rec).sort(), ['account', 'apiBase', 'token']);
    assert.ok(rec.token.startsWith('okati_'));
    const loaded = broker.loadCredentials(home);
    assert.equal(loaded.token, 'okati_deadbeef');
    assert.ok(broker.clearCredentials(home));
    assert.equal(broker.loadCredentials(home), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the bundled client carries no secret', async () => {
  const { FILES, INSTALL_SH } = await import('../service/client-bundle.mjs');
  const all = Object.values(FILES).join('\n') + INSTALL_SH;
  for (const re of [/bb_live_[A-Za-z0-9_-]{10,}/, /okati_[0-9a-f]{64}/, /okinv_[0-9a-f]{64}/, /sk-[A-Za-z0-9]{20,}/]) {
    assert.ok(!re.test(all), `the bundle served to every installer matches ${re}`);
  }
  // The seed is a description of a public website, not a record of a person.
  const seed = FILES['seeds/amazon.com.json'];
  assert.ok(seed, 'the amazon.com seed is not being shipped');
  for (const field of ['session', 'contextId', 'liveSession', 'lastResults', 'pendingLogin']) {
    assert.ok(!JSON.parse(seed)[field], `the shipped seed carries ${field}`);
  }
});

// --- the service ----------------------------------------------------------
const kv = () => {
  const store = new Map();
  return {
    store,
    get: async (k, type) => {
      const v = store.get(k);
      if (v === undefined) return null;
      return type === 'json' ? JSON.parse(v) : v;
    },
    put: async (k, v) => { store.set(k, v); },
    delete: async (k) => { store.delete(k); },
  };
};

const withFetch = async (impl, fn) => {
  const real = globalThis.fetch;
  globalThis.fetch = impl;
  try { return await fn(); } finally { globalThis.fetch = real; }
};

const fakeCounters = () => {
  const obj = new CountersObject(null, null, nodeSql(new DatabaseSync(':memory:')));
  const stub = { fetch: (url, init) => obj.fetch(new Request(url, init)) };
  return { idFromName: () => 'counters', get: () => stub };
};
const dokvPut = (env, key, val) => env.COUNTERS.get('counters').fetch(new Request('https://c/kvput', { method: 'POST', body: JSON.stringify({ key, val }) }));
const ENV = (over = {}) => ({
  BROWSERBASE_API_KEY: 'test-key', BROWSERBASE_PROJECT_ID: 'test-project',
  OKATI_ADMIN_KEY: 'admin-secret', OKATI: kv(), COUNTERS: fakeCounters(), ...over,
});

test('every browser route refuses an unauthenticated caller', async () => {
  const worker = (await import('../service/worker.mjs')).default;
  const env = ENV();
  const paths = [
    ['POST', '/v1/browser/sessions'],
    ['GET', '/v1/browser/current?domain=amazon.com'],
    ['GET', '/v1/browser/sessions/abc'],
    ['POST', '/v1/browser/sessions/abc/release'],
    ['POST', '/v1/browser/sessions/abc/state'],
    ['GET', '/v1/browser/sessions/abc/recording'],
    ['GET', '/v1/me'],
  ];
  await withFetch(async () => { throw new Error('the vendor must not be called for an unauthenticated request'); }, async () => {
    for (const [method, path] of paths) {
      const res = await worker.fetch(new Request(`https://x.test${path}`, { method }), env);
      assert.equal(res.status, 401, `${method} ${path} did not refuse`);
    }
  });
});

test('minting an invite needs the admin key', async () => {
  const worker = (await import('../service/worker.mjs')).default;
  const env = ENV();
  const bad = await worker.fetch(new Request('https://x.test/v1/admin/invites', {
    method: 'POST', headers: { 'x-okati-admin-key': 'wrong' }, body: '{}',
  }), env);
  assert.equal(bad.status, 401);
  const good = await worker.fetch(new Request('https://x.test/v1/admin/invites', {
    method: 'POST', headers: { 'x-okati-admin-key': 'admin-secret' }, body: JSON.stringify({ account: 'sankalp' }),
  }), env);
  assert.equal(good.status, 200);
  const { invite } = await good.json();
  assert.ok(invite.startsWith('okinv_'));
});

test('an invite is single use, and the token it mints is never stored in the clear', async () => {
  const worker = (await import('../service/worker.mjs')).default;
  const env = ENV();
  const minted = await (await worker.fetch(new Request('https://x.test/v1/admin/invites', {
    method: 'POST', headers: { 'x-okati-admin-key': 'admin-secret' }, body: JSON.stringify({ account: 'sankalp' }),
  }), env)).json();

  const first = await worker.fetch(new Request('https://x.test/v1/devices', {
    method: 'POST', body: JSON.stringify({ invite: minted.invite, label: 'laptop' }),
  }), env);
  assert.equal(first.status, 200);
  const { token, account } = await first.json();
  assert.equal(account, 'sankalp');

  const again = await worker.fetch(new Request('https://x.test/v1/devices', {
    method: 'POST', body: JSON.stringify({ invite: minted.invite }),
  }), env);
  assert.equal(again.status, 401, 'an invite was spendable twice');

  const stored = [...env.OKATI.store.keys()].join(' ') + [...env.OKATI.store.values()].join(' ');
  assert.ok(!stored.includes(token), 'the device token is recoverable from the store');
  assert.ok(!stored.includes(minted.invite), 'the invite is recoverable from the store');
});

test('a device cannot touch another account\'s session', async () => {
  const worker = (await import('../service/worker.mjs')).default;
  const env = ENV();
  const mint = async (acct) => {
    const inv = await (await worker.fetch(new Request('https://x.test/v1/admin/invites', {
      method: 'POST', headers: { 'x-okati-admin-key': 'admin-secret' }, body: JSON.stringify({ account: acct }),
    }), env)).json();
    return (await (await worker.fetch(new Request('https://x.test/v1/devices', {
      method: 'POST', body: JSON.stringify({ invite: inv.invite }),
    }), env)).json()).token;
  };
  const mine = await mint('sankalp');
  const theirs = await mint('someone-else');
  await env.OKATI.put('sown:sess-1', JSON.stringify({ id: 'sess-1', account: 'sankalp', domain: 'amazon.com' }));

  await withFetch(async () => { throw new Error('the vendor must not be called for a session the caller does not own'); }, async () => {
    const res = await worker.fetch(new Request('https://x.test/v1/browser/sessions/sess-1/release', {
      method: 'POST', headers: { authorization: `Bearer ${theirs}` },
    }), env);
    assert.equal(res.status, 404, 'one account could act on another account\'s browser');
  });
  assert.ok(mine !== theirs);
});

test('the recording receipt never reads a deprecation as an absence', async () => {
  // The exact bug this was written for. GET /sessions/:id/recording now 404s on
  // every session with "the rrweb-based Session Replay API is being deprecated",
  // and /replays 404s with "Replay not found" until the session ENDS. Reporting
  // "not recorded" from either 404 is a confident, wrong answer about a session
  // that is being recorded the whole time.
  const worker = (await import('../service/worker.mjs')).default;
  const env = ENV();
  const inv = await (await worker.fetch(new Request('https://x.test/v1/admin/invites', {
    method: 'POST', headers: { 'x-okati-admin-key': 'admin-secret' }, body: JSON.stringify({ account: 'sankalp' }),
  }), env)).json();
  const { token } = await (await worker.fetch(new Request('https://x.test/v1/devices', {
    method: 'POST', body: JSON.stringify({ invite: inv.invite }),
  }), env)).json();
  await dokvPut(env, 'sown:s1', JSON.stringify({ id: 's1', account: 'sankalp', domain: 'amazon.com' }));

  const ask = () => worker.fetch(new Request('https://x.test/v1/browser/sessions/s1/recording', {
    headers: { authorization: `Bearer ${token}` },
  }), env);

  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  // Still running: pending, not "none".
  let out = await withFetch(async (url) => (String(url).endsWith('/replays')
    ? reply(404, { message: 'Replay not found' })
    : reply(200, { id: 's1', status: 'RUNNING' })), async () => (await ask()).json());
  assert.equal(out.replay, 'pending');

  // Finished, with a replay: available, with the real page count.
  out = await withFetch(async (url) => (String(url).endsWith('/replays')
    ? reply(200, { pageCount: 1, pages: [{ pageId: '0', startTimeMs: 0, endTimeMs: 244000 }] })
    : reply(200, { id: 's1', status: 'COMPLETED' })), async () => (await ask()).json());
  assert.equal(out.replay, 'available');
  assert.equal(out.pages, 1);
  assert.equal(out.seconds, 244);

  // Finished with nothing: only now is "none" the honest answer.
  out = await withFetch(async (url) => (String(url).endsWith('/replays')
    ? reply(404, { message: 'Replay not found' })
    : reply(200, { id: 's1', status: 'COMPLETED' })), async () => (await ask()).json());
  assert.equal(out.replay, 'none');
});

test('a client file pinned to a version the service no longer holds is refused', async () => {
  // An installer fetches a manifest and then a dozen files in separate
  // requests, and nothing makes them hit the same build: mid-deploy, different
  // colos answer differently for a few seconds. On 2026-09-16 a clean install
  // reported the version it asked for and had written the previous build's
  // client. Silent is the failure mode; loud is the fix.
  const worker = (await import('../service/worker.mjs')).default;
  const { VERSION } = await import('../service/client-bundle.mjs');
  const env = ENV();
  const stale = await worker.fetch(new Request('https://x.test/v1/client/file/okati.mjs?v=notthisone'), env);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, 'version_moved');

  const good = await worker.fetch(new Request(`https://x.test/v1/client/file/okati.mjs?v=${VERSION}`), env);
  assert.equal(good.status, 200);
  assert.equal(good.headers.get('x-okati-version'), VERSION);
});

test('the installer pins every file it downloads', () => {
  const sh = read('install.sh');
  assert.ok(/client\/file\/\$f\?v=\$VERSION/.test(sh), 'the installer fetches files unpinned');
});

test('the service never lets a vendor error escape as a stack trace', async () => {
  const worker = (await import('../service/worker.mjs')).default;
  const res = await worker.fetch(new Request('https://x.test/v1/health'), ENV({ OKATI: null }));
  const body = await res.json();
  assert.ok(!JSON.stringify(body).includes('at Object'), 'a stack trace escaped');
});
