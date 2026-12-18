// The two logins, and the boundary between them.
//
// What these cover is the failure that caused them. On 2026-09-16 a brand new
// okati install was already signed in to Amazon, because `okati login` enrolled
// a DEVICE onto an account whose site login already existed, and nothing in the
// CLI said those were different things. The fix is a rename, a real sign-out,
// and an epoch that carries a sign-out to devices nobody is holding. Each of
// those is graded here, and the worker is exercised as a worker -- routes, KV
// and all -- rather than through a hand-copy of its logic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { routeArgv } from '../okati.mjs';
import { saveJar, loadJar, dropJar, jarMatchesEpoch } from '../direct.mjs';
import worker, { CountersObject } from '../service/worker.mjs';
import { nodeSql } from '../service/counters.mjs';
import { DatabaseSync } from 'node:sqlite';

// --- routing -----------------------------------------------------------------
// The question this answers is "which login did they mean", which is the one
// the CLI got wrong. It is a pure function precisely so it can be asked here.
test('okati auth ... is the device, okati <domain> ... is the site', () => {
  assert.deepEqual(routeArgv(['auth', 'login', 'okinv_x']), { kind: 'device-login', invite: 'okinv_x' });
  assert.deepEqual(routeArgv(['auth', 'logout']), { kind: 'device-logout' });
  assert.deepEqual(routeArgv(['auth', 'status']), { kind: 'device-status' });

  assert.equal(routeArgv(['amazon.com', 'login', 'a@b.com']).kind, 'site-login');
  assert.equal(routeArgv(['amazon.com', 'logout']).kind, 'site-logout');
  assert.equal(routeArgv(['amazon.com', 'login', 'status']).kind, 'site-login-status');
  assert.equal(routeArgv(['amazon.com', 'login', 'code', '123456']).kind, 'site-login-code');
});

test('the original spellings still work, because they are in his shell history', () => {
  assert.deepEqual(routeArgv(['login', 'okinv_x']), { kind: 'device-login', invite: 'okinv_x' });
  assert.deepEqual(routeArgv(['logout']), { kind: 'device-logout' });
  assert.deepEqual(routeArgv(['whoami']), { kind: 'device-status' });
});

test('a bare logout never reaches a site, and a domain logout never reaches the device', () => {
  // The whole bug in one assertion: these two must not be the same command.
  assert.notEqual(routeArgv(['logout']).kind, routeArgv(['amazon.com', 'logout']).kind);
  assert.equal(routeArgv(['logout']).domain, undefined);
  assert.equal(routeArgv(['amazon.com', 'logout']).domain, 'amazon.com');
});

test('flags never change which command was meant', () => {
  assert.equal(routeArgv(['amazon.com', 'login', 'a@b.com', '--password-stdin']).kind, 'site-login');
  assert.deepEqual(routeArgv(['amazon.com', 'login', 'a@b.com', '--password-stdin']).args, ['a@b.com']);
  assert.equal(routeArgv(['amazon.com', 'login', 'code', '--code-stdin']).kind, 'site-login-code');
  assert.deepEqual(routeArgv(['amazon.com', 'login', 'code', '--code-stdin']).args, []);
});

test('the site verbs are untouched by any of this', () => {
  assert.deepEqual(routeArgv(['amazon.com', 'cart', 'add', 'B07S97FB4N']),
    { kind: 'site-verb', domain: 'amazon.com', verb: 'cart', args: ['add', 'B07S97FB4N'] });
  assert.equal(routeArgv(['amazon.com']).kind, 'site-overview');
  assert.equal(routeArgv(['nonsense']).kind, 'not-a-domain');
  assert.equal(routeArgv(['auth', 'wat']).kind, 'usage');
});

// --- the jar, and what invalidates it ----------------------------------------
const withHome = (fn) => {
  const home = mkdtempSync(join(tmpdir(), 'okati-test-'));
  const was = process.env.OKATI_HOME;
  process.env.OKATI_HOME = home;
  try { return fn(home); } finally {
    if (was === undefined) delete process.env.OKATI_HOME; else process.env.OKATI_HOME = was;
    rmSync(home, { recursive: true, force: true });
  }
};

test('a jar carries the epoch it was warmed under', () => withHome(() => {
  saveJar('amazon.com', [{ name: 'at-main', value: 'x' }], 7);
  const jar = loadJar('amazon.com');
  assert.equal(jar.epoch, 7);
  assert.ok(jarMatchesEpoch(jar, 7));
}));

test('a jar from a login that has been signed out does not match', () => withHome(() => {
  saveJar('amazon.com', [{ name: 'at-main', value: 'x' }], 7);
  const jar = loadJar('amazon.com');
  // This is the second device, one sign-out later. It has no idea anything
  // happened; the number is the only thing that tells it.
  assert.equal(jarMatchesEpoch(jar, 8), false);
}));

test('an unstamped jar is never usable, so the mechanism cannot be skipped by omission', () => withHome(() => {
  saveJar('amazon.com', [{ name: 'at-main', value: 'x' }]);
  const jar = loadJar('amazon.com');
  assert.equal(jar.epoch, null);
  assert.equal(jarMatchesEpoch(jar, 0), false);
  assert.equal(jarMatchesEpoch(jar, null), false);
}));

test('dropJar deletes the file and says whether there was one', () => withHome((home) => {
  assert.equal(dropJar('amazon.com'), false);
  saveJar('amazon.com', [{ name: 'at-main', value: 'x' }], 1);
  assert.ok(existsSync(join(home, 'session', 'amazon.com.cookies')));
  assert.equal(dropJar('amazon.com'), true);
  assert.equal(existsSync(join(home, 'session', 'amazon.com.cookies')), false);
}));

test('a jar another user can read is refused rather than repaired', () => withHome((home) => {
  mkdirSync(join(home, 'session'), { recursive: true });
  const p = join(home, 'session', 'amazon.com.cookies');
  writeFileSync(p, JSON.stringify({ savedAt: Date.now(), epoch: 1, cookies: [] }));
  chmodSync(p, 0o644);
  assert.throws(() => loadJar('amazon.com'), /group\/other readable/);
}));

// --- the service ------------------------------------------------------------
// A KV stub and a stubbed vendor, so the routes are exercised as routes. What
// is being graded is which context an account gets, which is not a thing any
// amount of reading the client can prove.
const fakeCounters = () => {
  const obj = new CountersObject(null, null, nodeSql(new DatabaseSync(':memory:')));
  const stub = { fetch: (url, init) => obj.fetch(new Request(url, init)) };
  return { idFromName: () => 'counters', get: () => stub };
};

// Read a session/context key from the Durable Object kv the worker now uses.
const dokv = async (svc, key) => {
  const res = await svc.env.COUNTERS.get('counters').fetch(new Request('https://c/kvget', { method: 'POST', body: JSON.stringify({ key }) }));
  const j = await res.json();
  return j.value ?? null;
};

const fakeKV = () => {
  const store = new Map();
  return {
    store,
    get: async (k, type) => {
      const v = store.get(k);
      if (v === undefined) return null;
      return type === 'json' ? JSON.parse(v) : v;
    },
    put: async (k, v) => { store.set(k, String(v)); },
    delete: async (k) => { store.delete(k); },
  };
};

// Enough of Browserbase to answer the calls these routes make, and a record of
// what was asked, so "the context was deleted" is a fact rather than a hope.
const fakeVendor = () => {
  const contexts = new Set();
  const calls = [];
  let n = 0;
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    calls.push(`${method} ${u.pathname}`);
    // 204 has no body, and Response refuses to be given one, which is how a
    // stubbed delete turned into a network error the first time this ran.
    const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });

    if (u.pathname === '/v1/contexts' && method === 'POST') {
      n += 1;
      const id = `ctx-${n}`;
      contexts.add(id);
      return reply(201, { id });
    }
    const ctxMatch = u.pathname.match(/^\/v1\/contexts\/(.+)$/);
    if (ctxMatch) {
      const id = ctxMatch[1];
      if (method === 'DELETE') {
        // The vendor refuses a DELETE that declares a content-type with no
        // body. okati learned that the hard way; the stub keeps it true so the
        // header rule cannot silently regress.
        if (init.headers?.['content-type']) return reply(400, { error: 'FST_ERR_CTP_EMPTY_JSON_BODY' });
        contexts.delete(id);
        return reply(204);
      }
      return contexts.has(id) ? reply(200, { id }) : reply(404, { error: 'Not Found' });
    }
    if (u.pathname === '/v1/sessions' && method === 'POST') {
      n += 1;
      return reply(201, { id: `sess-${n}`, connectUrl: 'wss://example.invalid/?signingKey=stub' });
    }
    if (u.pathname.startsWith('/v1/sessions/') && method === 'POST') return reply(200, { ok: true });
    if (u.pathname.startsWith('/v1/sessions/')) return reply(200, { id: u.pathname.split('/').pop(), status: 'RUNNING', connectUrl: 'wss://example.invalid/?signingKey=stub' });
    if (u.pathname === '/v1/sessions') return reply(200, []);
    return reply(404, { error: 'Not Found' });
  };
  return { contexts, calls, fetch };
};

const serviceWith = async (vendor) => {
  const env = { OKATI: fakeKV(), COUNTERS: fakeCounters(), BROWSERBASE_API_KEY: 'stub', BROWSERBASE_PROJECT_ID: 'stub', OKATI_ADMIN_KEY: 'admin-stub' };
  const real = globalThis.fetch;
  globalThis.fetch = vendor.fetch;
  const hit = async (method, path, { body, token, admin } = {}) => {
    const res = await worker.fetch(new Request(`https://okati.test${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(admin ? { 'x-okati-admin-key': admin } : {}),
      },
    }), env);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const enroll = async (account) => {
    const inv = await hit('POST', '/v1/admin/invites', { body: { account }, admin: 'admin-stub' });
    const dev = await hit('POST', '/v1/devices', { body: { invite: inv.body.invite, label: `${account}-device` } });
    return dev.body.token;
  };
  return { env, hit, enroll, restore: () => { globalThis.fetch = real; } };
};

test('a new okati account starts signed out and gets its own context', async () => {
  const vendor = fakeVendor();
  const svc = await serviceWith(vendor);
  try {
    const alice = await svc.enroll('alice');
    const bob = await svc.enroll('bob');

    // Before anything opens a browser, both accounts report no login at all.
    for (const t of [alice, bob]) {
      const st = await svc.hit('GET', '/v1/auth/state?domain=amazon.com', { token: t });
      assert.equal(st.body.hasContext, false);
      assert.equal(st.body.epoch, 0);
    }

    const a = await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com' }, token: alice });
    const b = await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com' }, token: bob });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);

    const ctxA = await dokv(svc, 'ctx:alice:amazon.com');
    const ctxB = await dokv(svc, 'ctx:bob:amazon.com');
    assert.ok(ctxA && ctxB);
    // The whole of "never inherit another account's session".
    assert.notEqual(ctxA, ctxB);
  } finally { svc.restore(); }
});

test('two devices on one account share one login, on purpose and documented', async () => {
  const vendor = fakeVendor();
  const svc = await serviceWith(vendor);
  try {
    const laptop = await svc.enroll('sankalp');
    await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com' }, token: laptop });
    const ctx = await dokv(svc, 'ctx:sankalp:amazon.com');

    // A second invite on the same account: a different device token, the same
    // context. This is the behaviour that made the demo look pre-baked, so it
    // is pinned here rather than left to be rediscovered as a surprise.
    const phone = await svc.enroll('sankalp');
    assert.notEqual(laptop, phone);
    await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com' }, token: phone });
    assert.equal(await dokv(svc, 'ctx:sankalp:amazon.com'), ctx);
  } finally { svc.restore(); }
});

test('logout destroys the context, moves the epoch, and the next browser is blank', async () => {
  const vendor = fakeVendor();
  const svc = await serviceWith(vendor);
  try {
    const token = await svc.enroll('sankalp');
    await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com' }, token });
    const ctx = await dokv(svc, 'ctx:sankalp:amazon.com');
    assert.ok(vendor.contexts.has(ctx));

    const out = await svc.hit('POST', '/v1/auth/reset', { body: { domain: 'amazon.com' }, token });
    assert.equal(out.status, 200);
    assert.equal(out.body.contextDestroyed, true, 'the vendor must confirm the context is gone');
    assert.equal(out.body.contextOrphaned, false);
    assert.equal(vendor.contexts.has(ctx), false);
    assert.equal(svc.env.OKATI.store.has('ctx:sankalp:amazon.com'), false);
    assert.equal(out.body.epoch, 1);

    // The next browser must not be the old one wearing a new name.
    await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com' }, token });
    assert.notEqual(await dokv(svc, 'ctx:sankalp:amazon.com'), ctx);
  } finally { svc.restore(); }
});

test('the sign-out reaches a second device that was never touched', async () => {
  const vendor = fakeVendor();
  const svc = await serviceWith(vendor);
  try {
    const laptop = await svc.enroll('sankalp');
    const desktop = await svc.enroll('sankalp');
    await svc.hit('POST', '/v1/auth/mark', { body: { domain: 'amazon.com' }, token: laptop });

    // The desktop warmed its jar under the epoch it saw at sign-in time.
    const seen = (await svc.hit('GET', '/v1/auth/state?domain=amazon.com', { token: desktop })).body.epoch;
    const desktopJar = { epoch: seen, cookies: [] };
    assert.ok(jarMatchesEpoch(desktopJar, seen));

    await svc.hit('POST', '/v1/auth/reset', { body: { domain: 'amazon.com' }, token: laptop });

    // Nothing reached the desktop. It asks, and its jar stops matching.
    const now = (await svc.hit('GET', '/v1/auth/state?domain=amazon.com', { token: desktop })).body;
    assert.equal(now.state, 'signed_out');
    assert.equal(jarMatchesEpoch(desktopJar, now.epoch), false);
  } finally { svc.restore(); }
});

test('signing in also moves the epoch, so a jar from a different account is dropped', async () => {
  const vendor = fakeVendor();
  const svc = await serviceWith(vendor);
  try {
    const token = await svc.enroll('sankalp');
    const first = await svc.hit('POST', '/v1/auth/mark', { body: { domain: 'amazon.com' }, token });
    const second = await svc.hit('POST', '/v1/auth/mark', { body: { domain: 'amazon.com' }, token });
    assert.equal(second.body.epoch, first.body.epoch + 1);
  } finally { svc.restore(); }
});

test('one account cannot reset, read or inherit another account', async () => {
  const vendor = fakeVendor();
  const svc = await serviceWith(vendor);
  try {
    const alice = await svc.enroll('alice');
    const bob = await svc.enroll('bob');
    await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com' }, token: alice });
    const ctxA = await dokv(svc, 'ctx:alice:amazon.com');

    await svc.hit('POST', '/v1/auth/reset', { body: { domain: 'amazon.com' }, token: bob });
    assert.equal(await dokv(svc, 'ctx:alice:amazon.com'), ctxA, "bob's logout must not touch alice");
    assert.ok(vendor.contexts.has(ctxA));

    const asBob = await svc.hit('GET', '/v1/auth/state?domain=amazon.com', { token: bob });
    assert.equal(asBob.body.account, 'bob');
    assert.equal(asBob.body.hasContext, false);
  } finally { svc.restore(); }
});

test('an unauthenticated caller can do none of it', async () => {
  const vendor = fakeVendor();
  const svc = await serviceWith(vendor);
  try {
    for (const [m, p, body] of [
      ['GET', '/v1/auth/state?domain=amazon.com', undefined],
      ['POST', '/v1/auth/reset', { domain: 'amazon.com' }],
      ['POST', '/v1/auth/mark', { domain: 'amazon.com' }],
    ]) {
      const r = await svc.hit(m, p, { body });
      assert.equal(r.status, 401, `${m} ${p} must refuse an anonymous caller`);
    }
  } finally { svc.restore(); }
});

test('a logout that destroys nothing reports that, rather than a cheerful ok', async () => {
  const vendor = fakeVendor();
  // A vendor that accepts the delete and keeps the context anyway: the exact
  // shape of a backend that says 204 and means nothing.
  const lying = {
    ...vendor,
    fetch: async (url, init = {}) => {
      const u = new URL(url);
      if (/^\/v1\/contexts\/.+/.test(u.pathname) && (init.method ?? 'GET') === 'DELETE') return new Response(null, { status: 204 });
      return vendor.fetch(url, init);
    },
  };
  const svc = await serviceWith(lying);
  try {
    const token = await svc.enroll('sankalp');
    await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com' }, token });
    const out = await svc.hit('POST', '/v1/auth/reset', { body: { domain: 'amazon.com' }, token });
    assert.equal(out.body.contextDestroyed, false);
    assert.equal(out.body.contextOrphaned, true, 'a context that survived must be named, not glossed over');
    // Even so, nothing can reach it again: unmapping is what stops inheritance.
    assert.equal(svc.env.OKATI.store.has('ctx:sankalp:amazon.com'), false);
    assert.equal(out.body.epoch, 1);
  } finally { svc.restore(); }
});

// --- redaction ---------------------------------------------------------------
test('no okati source file names a password or a code on a command line', async () => {
  const { readFileSync } = await import('node:fs');
  for (const f of ['okati.mjs', 'README.md', 'install.sh']) {
    const text = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    // A usage line is a command okati is telling someone to run, so it is the
    // one place a credential in argv must never appear.
    assert.equal(/login <email> <password>|login <username> <password>|login code <code> --/.test(text), false,
      `${f} must not teach a credential on the command line`);
  }
});

// --- per-process sessions and the one parked sign-in --------------------------
// Every command gets its own session; the domain pointer exists only so a
// sign-in parked mid-flow (waiting for a code) can be found again. Nothing an
// ordinary command does may overwrite or drop that pointer, and nothing but
// `login code` may be handed the parked tab.
test('a parked sign-in survives other commands creating and releasing sessions, and only login continuation gets it', async () => {
  const vendor = fakeVendor();
  const svc = await serviceWith(vendor);
  try {
    const alice = await svc.enroll('alice');
    const a = await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com' }, token: alice });
    const b = await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com' }, token: alice });
    assert.equal(a.status, 200); assert.equal(b.status, 200);
    assert.notEqual(a.body.sessionId, b.body.sessionId, 'two commands, two sessions');
    // B parks a sign-in
    const parked = await svc.hit('POST', `/v1/browser/sessions/${b.body.sessionId}/state`, { body: { pendingLogin: true }, token: alice });
    assert.equal(parked.status, 200);
    // an ordinary command creating a session must not overwrite the pointer
    const c = await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com' }, token: alice });
    assert.equal(c.status, 409, 'an ordinary command is told a sign-in is parked, not handed the tab');
    assert.equal(c.body.error, 'sign_in_parked');
    const ptr1 = JSON.parse(await dokv(svc, 'sess:alice:amazon.com'));
    assert.equal(ptr1.id, b.body.sessionId, 'the pointer still names the parked session');
    // releasing A must not drop B's pointer
    const rel = await svc.hit('POST', `/v1/browser/sessions/${a.body.sessionId}/release`, { token: alice });
    assert.equal(rel.status, 200);
    const ptr2 = JSON.parse(await dokv(svc, 'sess:alice:amazon.com'));
    assert.equal(ptr2.id, b.body.sessionId, 'release of another session left the parked pointer alone');
    // login continuation gets the parked tab, and nothing else does
    const cont = await svc.hit('POST', '/v1/browser/sessions', { body: { domain: 'amazon.com', continueLogin: true }, token: alice });
    assert.equal(cont.status, 200);
    assert.equal(cont.body.sessionId, b.body.sessionId);
    assert.equal(cont.body.reused, true);
  } finally { svc.restore(); }
});

test('the Durable Object conditional writes: put-unless keeps a parked pointer, delete-if drops only its own', async () => {
  const svc = await serviceWith(fakeVendor());
  try {
    const call = async (op, body) => (await svc.env.COUNTERS.get('counters').fetch(new Request(`https://c/${op}`, { method: 'POST', body: JSON.stringify(body) }))).json();
    await call('kvput', { key: 'sess:x:d', val: JSON.stringify({ id: 'B', pendingLogin: true }) });
    assert.deepEqual(await call('kvputunless', { key: 'sess:x:d', val: JSON.stringify({ id: 'C' }), unlessField: 'pendingLogin' }), { ok: false, kept: true });
    assert.deepEqual(await call('kvdelif', { key: 'sess:x:d', ifId: 'A' }), { ok: false, kept: true });
    assert.equal(JSON.parse((await call('kvget', { key: 'sess:x:d' })).value).id, 'B');
    assert.deepEqual(await call('kvdelif', { key: 'sess:x:d', ifId: 'B' }), { ok: true });
    assert.equal((await call('kvget', { key: 'sess:x:d' })).value, null);
  } finally { svc.restore(); }
});
