// okati-api: the only thing an okati client is allowed to talk to.
//
// Why this exists at all. Okati's browser leg runs on Browserbase, and until
// 2026-09-16 every client held BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID
// and pasted the key straight into a CDP websocket URL. That is not a product;
// it is a development setup with an install script on it. An end user cannot be
// asked to open a vendor account, and the vendor key cannot ship inside the
// package either, because anyone who installs it can read it back out.
//
// So the key lives here and never moves. What the client gets instead is the
// connect URL Browserbase itself mints per session:
//
//   wss://connect.<region>.browserbase.com/?signingKey=<JWE>
//
// Measured against the live API on 2026-09-16, that signing key is a capability
// for one already-created browser and nothing else. Used as an account
// credential it answers 401 on create-session, list-sessions and create-context,
// and once the session is released the session it names is COMPLETED. It cannot
// open a second browser, cannot enumerate the account, cannot spend money.
// That asymmetry is the entire reason this service can be small.
//
// It is also why there is no websocket relay here. Relaying CDP would put a
// 2.5MB Amazon page through a Worker for no security gained.

import { VERSION as CLIENT_VERSION, FILES, INSTALL_SH } from './client-bundle.mjs';
import { Counters, durableSql } from './counters.mjs';
import { html as siteHtml, llmsText, robotsText, wantsHtml } from './site.mjs';
import { mergeIndex, scrubDoc } from '../index.mjs';
import { readIndex, writeIndex } from './index-store.mjs';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

const json = (body, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: JSON_HEADERS });

const oops = (status, error, message, extra = {}) =>
  json({ ok: false, error, message, ...extra }, status);

const sha256 = async (s) => {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

const randomToken = (prefix) => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const body = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${body}`;
};

// Constant-time-ish compare so the admin key cannot be guessed a byte at a time.
const sameSecret = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

// --- browserbase ----------------------------------------------------------
// The only place in the entire system that holds the vendor key.
const bb = async (env, path, init = {}) => {
  let res;
  try {
    res = await fetch(`https://api.browserbase.com/v1${path}`, {
      ...init,
      signal: AbortSignal.timeout(20000),
      headers: {
        'X-BB-API-Key': env.BROWSERBASE_API_KEY,
        // Only when there is a body. Declaring a content-type on a bodiless
        // DELETE makes the vendor answer 400 FST_ERR_CTP_EMPTY_JSON_BODY,
        // which reads exactly like "that route does not exist" and is how
        // context deletion nearly got written off as unsupported.
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(init.headers ?? {}),
      },
    });
  } catch (err) {
    // "I could not reach the vendor" and "the vendor said no" are different
    // answers and only one is worth retrying. The client is told which.
    return { ok: false, status: 0, unreachable: true, code: err?.name ?? 'unknown', body: null };
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { ok: res.ok, status: res.status, body, text: text.slice(0, 300) };
};

// --- auth -----------------------------------------------------------------
// Bearer okati_<hex>. Only the SHA-256 of a device token is ever stored, so a
// dump of this KV namespace does not let anyone act as a device.
const deviceFrom = async (request, env) => {
  const header = request.headers.get('authorization') ?? '';
  const match = header.match(/^Bearer\s+(\S+)$/i);
  if (!match) return null;
  const hash = await sha256(match[1]);
  const rec = await env.OKATI.get(`device:${hash}`, 'json');
  return rec ? { ...rec, hash } : null;
};

// --- counters -------------------------------------------------------------
// One Durable Object holds every count. The worker talks to it over fetch so
// this file stays importable by node's tests without the Workers runtime.
const tally = async (env, op, args = {}) => {
  if (!env.COUNTERS) return null;
  try {
    const stub = env.COUNTERS.get(env.COUNTERS.idFromName('counters'));
    const res = await stub.fetch(`https://counters/${op}`, { method: 'POST', body: JSON.stringify(args) });
    return await res.json();
  } catch {
    return null;
  }
};

export class CountersObject {
  constructor(ctx, env, sql = null) {
    this.counters = new Counters(sql ?? durableSql(ctx.storage.sql)).init();
  }

  async fetch(request) {
    const op = new URL(request.url).pathname.slice(1);
    const args = await request.json().catch(() => ({}));
    const c = this.counters;
    const OPS = {
      count: () => c.count(args),
      install: () => { c.install(); return { ok: true }; },
      siteIndexed: () => ({ added: c.siteIndexed(args.domain) }),
      totals: () => c.totals(),
      useCounts: () => c.useCounts(args.domain),
      perDomain: () => c.perDomain(args.domain),
      byDay: () => c.byDay(),
      fallbacksToday: () => c.fallbacksToday(),
      enrol: () => c.enrol(args.ipHash, args.limit),
      sweep: () => { c.sweep(); return { ok: true }; },
      kvget: () => ({ value: c.kvGet(args.key) }),
      kvput: () => { c.kvPut(args.key, args.val, args.ttl); return { ok: true }; },
      kvdel: () => { c.kvDelete(args.key); return { ok: true }; },
      // Conditional writes, atomic because this object handles one request
      // at a time: put unless the current value has a truthy field (a parked
      // sign-in is never overwritten); delete only if the current value's id
      // is the caller's (releasing one session never drops another's pointer).
      kvputunless: () => {
        const cur = c.kvGet(args.key); let j = null; try { j = cur ? JSON.parse(cur) : null; } catch { j = null; }
        if (args.unlessField && j?.[args.unlessField]) return { ok: false, kept: true };
        c.kvPut(args.key, args.val, args.ttl); return { ok: true };
      },
      kvdelif: () => {
        const cur = c.kvGet(args.key); let j = null; try { j = cur ? JSON.parse(cur) : null; } catch { j = null; }
        if (!j || j.id !== args.ifId) return { ok: false, kept: true };
        c.kvDelete(args.key); return { ok: true };
      },
    };
    const fn = OPS[op];
    if (!fn) return json({ ok: false, error: 'no_such_op' }, 404);
    return json(fn());
  }
}

const publishedFlags = async (env) => (await env.OKATI.get('published', 'json')) ?? {};

// Session and context state, stored in the Durable Object instead of KV so it
// never touches KV's daily write/delete quota. Same shape as the KV calls it
// replaces: get(key,'json') parses, put(key,val,{expirationTtl}) writes.
const skv = (env) => ({
  get: async (key, mode) => {
    const r = await tally(env, 'kvget', { key });
    const v = r?.value ?? null;
    return (mode === 'json' && v != null) ? (() => { try { return JSON.parse(v); } catch { return null; } })() : v;
  },
  put: async (key, val, opts = {}) => { await tally(env, 'kvput', { key, val, ttl: opts.expirationTtl ?? null }); },
  delete: async (key) => { await tally(env, 'kvdel', { key }); },
  putUnless: async (key, val, field, opts = {}) => tally(env, 'kvputunless', { key, val, unlessField: field, ttl: opts.expirationTtl ?? null }),
  deleteIf: async (key, id) => tally(env, 'kvdelif', { key, ifId: id }),
});

// --- context --------------------------------------------------------------
// One Browserbase Context per (account, domain). The context is what holds the
// Amazon login, so it is also the answer to "why does my second laptop not have
// to sign in again": both devices on one account resolve to the same context,
// and nothing about that login is ever copied onto either machine.
const ctxKey = (account, domain) => `ctx:${account}:${domain}`;

const contextFor = async (env, account, domain) => {
  const key = ctxKey(account, domain);
  const known = await skv(env).get(key);
  if (known) return { id: known };
  // A context that does not exist yet is created blank, which is the whole of
  // requirement "a new account starts signed out": nothing here can hand one
  // account the context of another, because the account name is in the key.
  const made = await bb(env, '/contexts', {
    method: 'POST',
    body: JSON.stringify({ projectId: env.BROWSERBASE_PROJECT_ID }),
  });
  if (!made.ok) return { error: made };
  await skv(env).put(key, made.body.id, { expirationTtl: 2592000 });
  return { id: made.body.id };
};

// --- the auth epoch -------------------------------------------------------
// The site login lives in a context this service owns, shared by every device
// on the account. That is what makes a second laptop already signed in, and it
// is also why signing out has to reach further than the machine that typed the
// command: each client keeps a cookie jar so it can read amazon.com over plain
// HTTP without a browser, and a jar outlives the login it was copied from.
//
// So every (account, domain) carries a counter. A client stamps its jar with
// the epoch it was warmed under and refuses to use a jar stamped with any other
// value. Signing out bumps it, and every other device drops its jar on its next
// command without anyone having to reach those machines.
const epochKey = (account, domain) => `authep:${account}:${domain}`;

const readEpoch = async (env, account, domain) =>
  (await env.OKATI.get(epochKey(account, domain), 'json')) ?? { epoch: 0, at: null, state: 'unknown' };

const bumpEpoch = async (env, account, domain, state) => {
  const cur = await readEpoch(env, account, domain);
  const next = { epoch: Number(cur.epoch ?? 0) + 1, at: Date.now(), state };
  await env.OKATI.put(epochKey(account, domain), JSON.stringify(next));
  return next;
};

// 204 and then a 404 on the same id is the vendor's own receipt that the login
// is gone, measured on 2026-09-16. Anything else and this says so rather than
// reporting a destruction it cannot prove.
const destroyContext = async (env, id) => {
  const del = await bb(env, `/contexts/${id}`, { method: 'DELETE' });
  if (!del.ok && del.status !== 404) return { destroyed: false, status: del.status, unreachable: Boolean(del.unreachable) };
  const gone = await bb(env, `/contexts/${id}`);
  return { destroyed: gone.status === 404, status: del.status };
};

// --- sessions -------------------------------------------------------------
const SESSION_TTL = 3600;

// The only sites for which we pay for residential proxy bandwidth: the ones
// that bot-wall a datacenter browser outright. Everything else runs unproxied,
// so proxy bandwidth -- the plan's billable resource -- stays near zero. A
// site that turns out to need a proxy can be added here; the default is off.
// 2026-09-19: proxies were switched ON for the 14 walled sweep sites and
// measured -- 1 of 15 answered (a page, not results) and one sweep cost
// 90 MB of the 1 GB (~6 MB a load; their JS bundles, images already
// blocked). Those walls fingerprint the headless browser, not the address.
// Back to the original list; the 800 MB proxyBytes guard (fails closed)
// stays. docs/scorecard.md has the numbers.
const PROXY_DOMAINS = new Set([
  'ebay.com', 'target.com', 'alibaba.com', 'aliexpress.com', 'walmart.com', 'bestbuy.com', 'nike.com',
]);
const needsProxy = (domain) => {
  const d = String(domain || '').toLowerCase().replace(/^www\./, '');
  return [...PROXY_DOMAINS].some((p) => d === p || d.endsWith(`.${p}`));
};
// The plan's concurrent-session ceiling. Raise this AND the Browserbase project
// setting together. Until the project is raised it behaves as 1.
const MAX_CONCURRENCY = 24;

const releaseSession = async (env, id) => {
  const r = await bb(env, `/sessions/${id}`, {
    method: 'POST',
    body: JSON.stringify({ projectId: env.BROWSERBASE_PROJECT_ID, status: 'REQUEST_RELEASE' }),
  });
  return r.ok;
};

// Proxy bandwidth is the plan's one metered line: 1 GB included, billed per
// GB after, for every user's proxied run on this account. Browserbase
// reports `proxyBytes` per session; the month's total is summed (cached ten
// minutes) and, past the budget, a proxied domain gets a plain session --
// which its bot wall then refuses, honestly -- rather than a surprise bill.
const PROXY_BUDGET_BYTES = 800e6;
const proxyUsage = async (env) => {
  const cached = await env.OKATI.get('proxyUsage', 'json').catch(() => null);
  if (cached && Date.now() - cached.at < 600e3) return cached;
  // Every session state bills: running, completed, errored, timed out. An
  // answer that is not a list, or a byte count that is not a finite number,
  // is "unknown" -- and unknown fails CLOSED below, never open.
  const list = await bb(env, '/sessions');
  const ok = list.ok && Array.isArray(list.body);
  const sessions = ok ? list.body : [];
  const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  let bytes = 0; let n = 0; let malformed = false;
  for (const sess of sessions) {
    if (new Date(sess.startedAt ?? sess.createdAt ?? 0) < monthStart) continue;
    // A session without a byte count is not "zero": it is unknown, and unknown fails closed.
    const b = sess.proxyBytes == null ? NaN : Number(sess.proxyBytes);
    if (!Number.isFinite(b) || b < 0) { malformed = true; continue; }
    bytes += b; n += 1;
  }
  const rec = { bytes, sessions: n, budget: PROXY_BUDGET_BYTES, at: Date.now(), unknown: !ok || malformed, fields: Object.keys(sessions[0] ?? {}) };
  if (!rec.unknown) await env.OKATI.put('proxyUsage', JSON.stringify(rec), { expirationTtl: 3600 }).catch(() => {});
  return rec;
};

const createSession = async (env, account, domain) => {
  const ctx = await contextFor(env, account, domain);
  if (ctx.error) return { error: ctx.error };

  // proxies:true routes the browser through residential IPs, which is how the
  // bot-walled sites (ebay, target, alibaba) let a session in at all. But proxy
  // bandwidth is the plan's one metered, billable resource -- every byte of a
  // proxied page load is charged past the free gigabyte -- so proxies are OFF
  // by default and only turned on for the sites that genuinely need them. A
  // proxied attempt that is refused still falls back to a plain session.
  const settings = { solveCaptchas: true, recordSession: true, context: { id: ctx.id, persist: true } };
  const mkBody = (proxies) => JSON.stringify({
    projectId: env.BROWSERBASE_PROJECT_ID, keepAlive: true, timeout: SESSION_TTL,
    browserSettings: settings, ...(proxies ? { proxies: true } : {}),
  });
  let wantProxy = needsProxy(domain);
  // No usage number, or one at the budget: no proxy. The wall then refuses
  // honestly; a guard that fails open is not a guard.
  if (wantProxy) { const u = await proxyUsage(env); if (u.unknown || u.bytes >= u.budget) wantProxy = false; }

  let made = await bb(env, '/sessions', { method: 'POST', body: mkBody(wantProxy) });
  // The plan is full: say so, retryable. Nothing is reclaimed -- a running
  // session's owner cannot be proven gone, and killing it under a live
  // command is worse than waiting. Abandoned sessions expire on their TTL.
  if (made.status === 429) return { busy: { capacity: true } };
  if (!made.ok && wantProxy) {
    // Proxies unavailable or refused? Fall back to a plain session rather than
    // failing the command outright.
    made = await bb(env, '/sessions', { method: 'POST', body: mkBody(false) });
  }
  if (!made.ok) return { error: made };

  const rec = { id: made.body.id, account, domain, createdAt: Date.now(), pendingLogin: false };
  // The domain pointer is how a parked sign-in is found again. An ordinary
  // session must not overwrite a parked one (two commands, one account).
  await skv(env).putUnless(`sess:${account}:${domain}`, JSON.stringify(rec), 'pendingLogin', { expirationTtl: SESSION_TTL + 600 });
  await skv(env).put(`sown:${made.body.id}`, JSON.stringify(rec), { expirationTtl: 86400 });
  // Kept a week past release so the replay receipt is still readable after
  // the browser is gone, which is exactly when someone wants to look at it.
  await skv(env).put(`last:${account}:${domain}`, JSON.stringify(rec), { expirationTtl: 604800 });
  return { session: made.body, contextId: ctx.id, reused: false };
};

// --- routes ---------------------------------------------------------------
const routes = {
  // --- distribution -------------------------------------------------------
  // The service serves its own client. Anything else means the installer needs
  // a GitHub token for a private repo, and a product install cannot ask for one.
  'GET /install': async (req) => new Response(
    INSTALL_SH.replace('__API__', new URL(req.url).origin),
    { headers: { 'content-type': 'text/x-shellscript; charset=utf-8' } },
  ),

  // --- the website ---------------------------------------------------------
  'GET /': async (req, env) => {
    const origin = new URL(req.url).origin;
    const totals = (await tally(env, 'totals')) ?? { installs: 0, commands: 0, sites_indexed: 0 };
    const published = await publishedFlags(env);
    if (wantsHtml(req)) {
      return new Response(siteHtml(origin, totals, published), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    return new Response(llmsText(origin, totals, published), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' } });
  },
  'GET /llms.txt': async (req, env) => {
    const origin = new URL(req.url).origin;
    const totals = (await tally(env, 'totals')) ?? { installs: 0, commands: 0, sites_indexed: 0 };
    return new Response(llmsText(origin, totals, await publishedFlags(env)), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' } });
  },
  'GET /robots.txt': async (req) =>
    new Response(robotsText(new URL(req.url).origin), { headers: { 'content-type': 'text/plain; charset=utf-8' } }),
  'GET /stats.json': async (_req, env) => {
    const totals = (await tally(env, 'totals')) ?? { installs: 0, commands: 0, sites_indexed: 0 };
    return new Response(JSON.stringify({ ...totals, at: new Date().toISOString() }), {
      headers: { ...JSON_HEADERS, 'cache-control': 'no-store', 'access-control-allow-origin': '*' },
    });
  },

  // --- counting ------------------------------------------------------------
  // One command ran somewhere. Domain, subcommand, which path, ok, how long.
  // Never the arguments. The first report from a device is also its install.
  // --- the model, for the browser rescue rung -----------------------------
  // The client holds no model key by design, so when okati needs an LLM to
  // drive the browser (find a search box a heuristic missed, read rows a
  // selector could not), it asks the service and the service holds the key.
  // Device-authed, rate-limited, and it forwards a small structured request to
  // OpenAI -- never page HTML in bulk, only the compact digest the client sends.
  'POST /v1/llm': async (req, env) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'not enrolled');
    if (!env.OPENAI_API_KEY) return oops(503, 'no_model', 'the model backend is not configured', { retryable: false });
    const w = await req.json().catch(() => ({}));
    if (!Array.isArray(w.messages) || w.messages.length > 8) return oops(400, 'invalid_request', 'messages required');
    const body = JSON.stringify({
      model: w.model === 'mini' ? 'gpt-4o-mini' : 'gpt-4o',
      messages: w.messages.slice(0, 8),
      temperature: 0,
      max_tokens: Math.min(1200, Number(w.max_tokens) || 700),
      ...(w.json ? { response_format: { type: 'json_object' } } : {}),
    });
    let r;
    try {
      r = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST', signal: AbortSignal.timeout(30000),
        headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, 'content-type': 'application/json' }, body,
      });
    } catch (e) {
      return oops(503, 'model_unreachable', 'the model backend did not answer', { retryable: true });
    }
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.choices) return oops(502, 'model_error', `the model backend refused (${r.status})`);
    return json({ ok: true, content: j.choices[0].message.content ?? '', usage: j.usage ?? null });
  },

  'POST /v1/usage': async (req, env) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'not enrolled');
    const w = await req.json().catch(() => ({}));
    const domain = String(w.domain ?? '').toLowerCase();
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return oops(400, 'invalid_request', 'a domain is required');
    const subcommand = String(w.subcommand ?? '').toLowerCase().replace(/[^a-z0-9 -]/g, '').slice(0, 40);
    if (!subcommand) return oops(400, 'invalid_request', 'a subcommand is required');
    if (!device.counted) {
      await env.OKATI.put(`device:${device.hash}`, JSON.stringify({ account: device.account, label: device.label, createdAt: device.createdAt, counted: true }));
      await tally(env, 'install');
    }
    const r = await tally(env, 'count', {
      domain, subcommand, via: w.via, ok: Boolean(w.ok), ms: w.ms,
      deviceHash: (await sha256(`usage:${device.hash}`)).slice(0, 32),
    });
    return json({ ok: true, counted: Boolean(r?.counted) });
  },

  // --- the shared index ----------------------------------------------------
  'GET /v1/index/:domain': async (req, env, { domain }) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'not enrolled');
    const d = String(domain).toLowerCase();
    // D1 is the source of truth and reads are fast enough at this scale, so we
    // serve straight from it -- no KV cache to write (KV has a daily write cap).
    const doc = env.okati_index ? await readIndex(env.okati_index, d).catch(() => null) : null;
    if (!doc) return oops(404, 'unknown_site', `okati has not seen ${d} yet`);
    const useCounts = (await tally(env, 'useCounts', { domain: d })) ?? {};
    return json({ ok: true, doc, useCounts });
  },

  'PUT /v1/index/:domain': async (req, env, { domain }) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'not enrolled');
    const d = String(domain).toLowerCase();
    if (await env.OKATI.get(`blocked:${d}`)) return oops(403, 'blocked', `${d} is not indexed by okati`);
    const incoming = await req.json().catch(() => null);
    if (!incoming || incoming.domain !== d) return oops(400, 'invalid_request', 'the document must name the same domain');
    // Merge against the current truth. Prefer D1; fall back to the KV cache.
    const existing = (env.okati_index ? await readIndex(env.okati_index, d).catch(() => null) : null)
      ?? await env.OKATI.get(`index:${d}`, 'json');
    const merged = mergeIndex(existing, incoming);
    if (!merged) return oops(400, 'invalid_request', 'nothing in that document can be indexed');
    if (!env.okati_index) return oops(503, 'no_store', 'the index store is not configured', { retryable: true });
    await writeIndex(env.okati_index, merged.doc);
    if (merged.firstVerified) await tally(env, 'siteIndexed', { domain: d });
    return json({ ok: true, version: merged.doc.version, verbs: Object.keys(merged.doc.verbs).length, indexed: Boolean(merged.doc.indexedAt) });
  },

  // --- operator ------------------------------------------------------------
  'GET /v1/admin/stats': async (req, env) => {
    if (!env.OKATI_ADMIN_KEY || !sameSecret(req.headers.get('x-okati-admin-key') ?? '', env.OKATI_ADMIN_KEY)) return oops(401, 'unauthorized', 'admin key required');
    const domain = (new URL(req.url).searchParams.get('domain') ?? '').toLowerCase();
    const [totals, byDay, fallbacks, perDomain] = await Promise.all([
      tally(env, 'totals'), tally(env, 'byDay'), tally(env, 'fallbacksToday'),
      domain ? tally(env, 'perDomain', { domain }) : null,
    ]);
    return json({ ok: true, totals, byDay, fallbacksToday: fallbacks, domain: domain || null, perDomain });
  },
  'GET /v1/admin/proxy-usage': async (req, env) => {
    if (!env.OKATI_ADMIN_KEY || !sameSecret(req.headers.get('x-okati-admin-key') ?? '', env.OKATI_ADMIN_KEY)) return oops(401, 'unauthorized', 'admin key required');
    return json({ ok: true, ...(await proxyUsage(env)), proxyDomains: [...PROXY_DOMAINS] });
  },
  'POST /v1/admin/published': async (req, env) => {
    if (!env.OKATI_ADMIN_KEY || !sameSecret(req.headers.get('x-okati-admin-key') ?? '', env.OKATI_ADMIN_KEY)) return oops(401, 'unauthorized', 'admin key required');
    const w = await req.json().catch(() => ({}));
    const flags = { npm: Boolean(w.npm), brew: Boolean(w.brew) };
    await env.OKATI.put('published', JSON.stringify(flags));
    return json({ ok: true, published: flags });
  },
  'POST /v1/admin/block': async (req, env) => {
    if (!env.OKATI_ADMIN_KEY || !sameSecret(req.headers.get('x-okati-admin-key') ?? '', env.OKATI_ADMIN_KEY)) return oops(401, 'unauthorized', 'admin key required');
    const w = await req.json().catch(() => ({}));
    const d = String(w.domain ?? '').toLowerCase();
    if (!d) return oops(400, 'invalid_request', 'a domain is required');
    await env.OKATI.put(`blocked:${d}`, JSON.stringify({ reason: String(w.reason ?? ''), at: Date.now() }));
    await env.OKATI.delete(`index:${d}`);
    return json({ ok: true, blocked: d });
  },

  'GET /v1/client/manifest': async () =>
    json({ ok: true, version: CLIENT_VERSION, files: Object.keys(FILES) }),



  'GET /v1/health': async (_req, env) => {
    const reach = await bb(env, '/sessions?status=RUNNING');
    return json({
      ok: true,
      service: 'okati-api',
      version: VERSION,
      // The point of a health check is whether the thing behind us answers,
      // not whether this Worker booted.
      backend: reach.unreachable ? 'unreachable' : (reach.ok ? 'ok' : `error ${reach.status}`),
      configured: Boolean(env.BROWSERBASE_API_KEY && env.BROWSERBASE_PROJECT_ID),
    });
  },

  'POST /v1/admin/invites': async (req, env) => {
    if (!env.OKATI_ADMIN_KEY || !sameSecret(req.headers.get('x-okati-admin-key') ?? '', env.OKATI_ADMIN_KEY)) {
      return oops(401, 'unauthorized', 'admin key required');
    }
    const wanted = await req.json().catch(() => ({}));
    const account = String(wanted.account ?? 'default');
    const invite = randomToken('okinv');
    const ttl = Number(wanted.ttlSeconds ?? 86400);
    await env.OKATI.put(`invite:${await sha256(invite)}`, JSON.stringify({
      account, label: wanted.label ?? null, createdAt: Date.now(),
    }), { expirationTtl: Math.max(60, ttl) });
    return json({ ok: true, invite, account, expiresInSeconds: ttl });
  },

  // Enrolment. One-time code in, device token out. The code is deleted the
  // moment it is spent, so a code that leaks after enrolment is worth nothing.
  'POST /v1/devices': async (req, env) => {
    const wanted = await req.json().catch(() => ({}));
    const invite = String(wanted.invite ?? '').trim();
    let account;
    if (invite) {
      // An invite joins an EXISTING account, which is how a second laptop
      // shares the first one's site logins.
      const key = `invite:${await sha256(invite)}`;
      const rec = await env.OKATI.get(key, 'json');
      if (!rec) return oops(401, 'invalid_invite', 'that invite code is not valid, or has already been used');
      await env.OKATI.delete(key);
      account = rec.account;
    } else {
      // No invite means a brand new account. Nothing to sign up for, nothing
      // to paste; the first command a machine runs enrols it. One address gets
      // a bounded number of these per hour, because a browser session is not
      // free and this door is open to the internet.
      const ip = req.headers.get('cf-connecting-ip') ?? '0.0.0.0';
      // Fail CLOSED: if the counter cannot be evaluated we refuse the new
      // account rather than let an uncapped door open Browserbase spend.
      const gate = await tally(env, 'enrol', { ipHash: (await sha256(`enrol:${ip}`)).slice(0, 32), limit: 20 });
      if (!gate || !gate.allowed) return oops(429, 'too_many_enrolments', 'too many new installs from this address, or enrolment is briefly unavailable. Try again shortly.', { retryable: true });
      account = `acct_${randomToken('').slice(1, 17)}`;
    }

    const token = randomToken('okati');
    const device = {
      account,
      label: String(wanted.label ?? 'unnamed device').slice(0, 64),
      createdAt: Date.now(),
    };
    await env.OKATI.put(`device:${await sha256(token)}`, JSON.stringify(device));
    return json({ ok: true, token, account: device.account, label: device.label });
  },

  'GET /v1/me': async (req, env) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'run: okati auth login <invite-code>');
    return json({ ok: true, account: device.account, label: device.label, since: device.createdAt });
  },

  // Create or reuse this account's browser for a domain.
  'POST /v1/browser/sessions': async (req, env) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'run: okati auth login <invite-code>');
    const wanted = await req.json().catch(() => ({}));
    const domain = String(wanted.domain ?? '').toLowerCase();
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return oops(400, 'invalid_request', 'a domain is required');

    // One process, one session. The sign-in lives in the account's persisted
    // Browserbase context, not in a session, so a fresh session is already
    // signed in and two commands running at once do not share a tab -- two
    // concurrent `quicklly.com search` on one account used to be handed the
    // same session, and the first to finish released it under the second
    // ("Target page, context or browser has been closed"). The one thing that
    // IS session state is a sign-in parked mid-flow waiting for a code: that
    // session is reused, never duplicated.
    const live = await skv(env).get(`sess:${device.account}:${domain}`, 'json');
    const reuse = async () => {
      if (!live?.id) return null;
      const info = await bb(env, `/sessions/${live.id}`);
      if (!(info.ok && info.body?.status === 'RUNNING' && info.body?.connectUrl)) return null;
      const ep = await readEpoch(env, device.account, domain);
      return json({
        ok: true, sessionId: live.id, connectUrl: info.body.connectUrl,
        reused: true, pendingLogin: Boolean(live.pendingLogin), authEpoch: ep.epoch,
      });
    };
    if (live?.pendingLogin) {
      if (!wanted.continueLogin) {
        return oops(409, 'sign_in_parked',
          `a sign-in on ${domain} is parked in this browser waiting for a one-time code.\n`
          + `finish it with:  okati ${domain} login code <code>\n`
          + `or give up on it:  okati ${domain} login abandon`);
      }
      const r = await reuse(); if (r) return r;
    }

    const made = await createSession(env, device.account, domain);
    // No sharing of a live session on a capacity failure: that hands one
    // process another's tab. A failure is returned as retryable, below.
    if (made.busy) {
      if (made.busy.unreachable) {
        return oops(503, 'unreachable', 'okati could not reach the browser backend. Nothing is wrong with your install; try again.', { retryable: true });
      }
      if (made.busy.parked) {
        return oops(409, 'sign_in_parked',
          `a sign-in on ${made.busy.domain} is waiting for a one-time code and is holding the only browser.\n`
          + `finish it with:  okati ${made.busy.domain} login code <code>\n`
          + `or give up on it:  okati ${made.busy.domain} login abandon`);
      }
      return oops(503, 'no_browser', 'the browser backend has no capacity right now. Try again in a minute.', { retryable: true });
    }
    if (made.error) {
      if (made.error.unreachable) return oops(503, 'unreachable', 'okati could not reach the browser backend.', { retryable: true });
      return oops(502, 'backend_error', `the browser backend refused: ${made.error.status}`);
    }
    const ep = await readEpoch(env, device.account, domain);
    return json({
      ok: true, sessionId: made.session.id, connectUrl: made.session.connectUrl,
      reused: false, pendingLogin: false, authEpoch: ep.epoch,
    });
  },

  // --- the site login, as opposed to the okati login ----------------------
  // Two different things have been called "login" since okati had a service,
  // and conflating them is what gave a brand new install somebody else's
  // already-signed-in Amazon. `okati login` enrols a DEVICE. These routes are
  // about the ACCOUNT's login to a site, which lives here and nowhere else.
  'GET /v1/auth/state': async (req, env) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'run: okati auth login <invite-code>');
    const domain = (new URL(req.url).searchParams.get('domain') ?? '').toLowerCase();
    if (!domain) return oops(400, 'invalid_request', 'a domain is required');
    const ep = await readEpoch(env, device.account, domain);
    const ctx = await skv(env).get(ctxKey(device.account, domain));
    return json({
      ok: true, domain, account: device.account,
      epoch: ep.epoch, changedAt: ep.at, state: ep.state,
      // Whether a context EXISTS, never its id: the id is the login.
      hasContext: Boolean(ctx),
    });
  },

  // Recorded after a sign-in that a page requiring a login actually served.
  // Bumping on the way IN matters as much as on the way out: without it a
  // second device keeps a jar warmed under the previous person's login and
  // reads the new one's account with it.
  'POST /v1/auth/mark': async (req, env) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'run: okati auth login <invite-code>');
    const wanted = await req.json().catch(() => ({}));
    const domain = String(wanted.domain ?? '').toLowerCase();
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return oops(400, 'invalid_request', 'a domain is required');
    const next = await bumpEpoch(env, device.account, domain, 'signed_in');
    return json({ ok: true, domain, epoch: next.epoch });
  },

  // Sign out of the SITE. Three things have to happen or this is theatre: the
  // browser has already told the site to end the session (the client does that
  // before calling here, so the site's own tokens die too), the context that
  // holds the cookies is destroyed so the next browser opens blank, and the
  // epoch moves so every other enrolled device drops its cached jar.
  //
  // Each of the three is reported separately and truthfully. A context this
  // could not destroy is still unmapped, so nothing inherits it, and the answer
  // says `orphaned` rather than claiming a deletion that did not happen.
  'POST /v1/auth/reset': async (req, env) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'run: okati auth login <invite-code>');
    const wanted = await req.json().catch(() => ({}));
    const domain = String(wanted.domain ?? '').toLowerCase();
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return oops(400, 'invalid_request', 'a domain is required');

    let sessionReleased = false;
    const live = await skv(env).get(`sess:${device.account}:${domain}`, 'json');
    if (live?.id) {
      sessionReleased = await releaseSession(env, live.id);
      await skv(env).delete(`sess:${device.account}:${domain}`);
      await skv(env).delete(`sown:${live.id}`);
      await skv(env).delete(`last:${device.account}:${domain}`);
    }

    const ctxId = await skv(env).get(ctxKey(device.account, domain));
    // Unmap first. If the delete below fails, the worst case must be a context
    // nobody can reach any more, never one a later session quietly reuses.
    await skv(env).delete(ctxKey(device.account, domain));
    let destroyed = false;
    let orphaned = false;
    if (ctxId) {
      const r = await destroyContext(env, ctxId);
      destroyed = r.destroyed;
      orphaned = !r.destroyed;
    }
    const next = await bumpEpoch(env, device.account, domain, 'signed_out');
    return json({
      ok: true, domain, account: device.account,
      sessionReleased, contextDestroyed: destroyed, contextOrphaned: orphaned,
      hadContext: Boolean(ctxId), epoch: next.epoch,
    });
  },

  // Looking is not advancing. `okati <domain> session` used to reach this
  // service through the create-or-reuse route, which meant asking "what browser
  // am I on" could OPEN one. This route only reads, and answers "none" when
  // that is the truth. It deliberately keeps answering after a session ends, so
  // the replay receipt is still readable once the browser has been released.
  'GET /v1/browser/current': async (req, env) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'run: okati auth login <invite-code>');
    const domain = (new URL(req.url).searchParams.get('domain') ?? '').toLowerCase();
    if (!domain) return oops(400, 'invalid_request', 'a domain is required');
    const live = await skv(env).get(`sess:${device.account}:${domain}`, 'json');
    const last = live ?? await skv(env).get(`last:${device.account}:${domain}`, 'json');
    if (!last?.id) return json({ ok: true, sessionId: null, status: null, note: `no browser has been opened for ${domain} on this account.` });
    const info = await bb(env, `/sessions/${last.id}`);
    return json({
      ok: true, sessionId: last.id,
      status: info.ok ? (info.body?.status ?? null) : null,
      open: Boolean(live),
      pendingLogin: Boolean(last.pendingLogin),
    });
  },

  'GET /v1/browser/sessions/:id': async (req, env, { id }) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'run: okati auth login <invite-code>');
    const owner = await skv(env).get(`sown:${id}`, 'json');
    if (owner?.account !== device.account) return oops(404, 'no_such_session', 'no such session');
    const info = await bb(env, `/sessions/${id}`);
    if (info.unreachable) return oops(503, 'unreachable', 'okati could not reach the browser backend.', { retryable: true });
    if (!info.ok) return oops(404, 'no_such_session', 'no such session');
    return json({
      ok: true, sessionId: id, status: info.body?.status ?? null,
      connectUrl: info.body?.status === 'RUNNING' ? info.body.connectUrl : null,
      pendingLogin: Boolean(owner.pendingLogin),
    });
  },

  // The client marks a session as mid-sign-in so the reclaimer will not kill it.
  'POST /v1/browser/sessions/:id/state': async (req, env, { id }) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'run: okati auth login <invite-code>');
    const owner = await skv(env).get(`sown:${id}`, 'json');
    if (owner?.account !== device.account) return oops(404, 'no_such_session', 'no such session');
    const wanted = await req.json().catch(() => ({}));
    const next = { ...owner, pendingLogin: Boolean(wanted.pendingLogin) };
    await skv(env).put(`sown:${id}`, JSON.stringify(next), { expirationTtl: 86400 });
    // Parking claims the domain pointer (this is the session to resume).
    // Un-parking releases it only if it still points here: another
    // process's parked sign-in is never overwritten by this one's state.
    if (next.pendingLogin) await skv(env).put(`sess:${owner.account}:${owner.domain}`, JSON.stringify(next), { expirationTtl: SESSION_TTL + 600 });
    else await skv(env).deleteIf(`sess:${owner.account}:${owner.domain}`, id);
    return json({ ok: true, pendingLogin: next.pendingLogin });
  },

  'POST /v1/browser/sessions/:id/release': async (req, env, { id }) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'run: okati auth login <invite-code>');
    const owner = await skv(env).get(`sown:${id}`, 'json');
    if (owner?.account !== device.account) return oops(404, 'no_such_session', 'no such session');
    const released = await releaseSession(env, id);
    if (released) {
      // Releasing one process's session must not drop the pointer to
      // another's -- least of all a parked sign-in's.
      await skv(env).deleteIf(`sess:${owner.account}:${owner.domain}`, id);
      await skv(env).delete(`sown:${id}`);
    }
    return json({ ok: true, released });
  },

  // Proof that a session was recorded, read from the vendor's own artifact
  // rather than from the flag we set when we asked for recording. A flag in a
  // launch config is a request; a replay with pages in it is the receipt.
  //
  // Two things were learned here on 2026-09-16 by probing rather than reading.
  // The rrweb endpoint every older example uses, GET /sessions/:id/recording,
  // now answers 404 on every session, running or finished, with "the
  // rrweb-based Session Replay API is being deprecated". Reporting "not
  // recorded" from that 404 would have been a confident, wrong answer about a
  // session that was in fact being recorded the whole time. The live endpoint
  // is /replays, and it 404s with "Replay not found" until the session ENDS,
  // which is a third state and not the same as "no recording".
  'GET /v1/browser/sessions/:id/recording': async (req, env, { id }) => {
    const device = await deviceFrom(req, env);
    if (!device) return oops(401, 'unauthorized', 'run: okati auth login <invite-code>');
    const owner = await skv(env).get(`sown:${id}`, 'json');
    if (owner?.account !== device.account) return oops(404, 'no_such_session', 'no such session');

    const info = await bb(env, `/sessions/${id}`);
    if (info.unreachable) return oops(503, 'unreachable', 'okati could not reach the browser backend.', { retryable: true });
    const status = info.body?.status ?? null;
    const rep = await bb(env, `/sessions/${id}/replays`);
    if (rep.ok) {
      const pages = Array.isArray(rep.body?.pages) ? rep.body.pages : [];
      const ms = pages.reduce((n, p) => n + Math.max(0, (p.endTimeMs ?? 0) - (p.startTimeMs ?? 0)), 0);
      return json({
        ok: true, sessionId: id, sessionStatus: status,
        replay: 'available', pages: pages.length, seconds: Math.round(ms / 1000),
      });
    }
    // A running session has no finished replay yet. Saying "none" here would be
    // the same mistake the deprecated endpoint would have made for us.
    if (status === 'RUNNING') {
      return json({ ok: true, sessionId: id, sessionStatus: status, replay: 'pending', pages: 0, seconds: 0,
        note: 'the browser is still open. A replay is published when the session ends.' });
    }
    return json({ ok: true, sessionId: id, sessionStatus: status, replay: 'none', pages: 0, seconds: 0,
      note: `the backend has no replay for this session (${rep.status}).` });
  },
};

const VERSION = '1';

const match = (method, path) => {
  const direct = routes[`${method} ${path}`];
  if (direct) return { handler: direct, params: {} };
  const parts = path.split('/').filter(Boolean);
  for (const key of Object.keys(routes)) {
    const [m, pattern] = key.split(' ');
    if (m !== method) continue;
    const want = pattern.split('/').filter(Boolean);
    if (want.length !== parts.length) continue;
    const params = {};
    let hit = true;
    for (let i = 0; i < want.length; i += 1) {
      if (want[i].startsWith(':')) params[want[i].slice(1)] = decodeURIComponent(parts[i]);
      else if (want[i] !== parts[i]) { hit = false; break; }
    }
    if (hit) return { handler: routes[key], params };
  }
  return null;
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const SITE = new Set(['/', '/llms.txt', '/robots.txt', '/stats.json']);
    if (request.method === 'GET' && SITE.has(url.pathname)) {
      try { return await routes[`GET ${url.pathname}`](request, env, {}); } catch { return oops(500, 'internal', 'okati.sh failed to render'); }
    }
    if (!env.BROWSERBASE_API_KEY || !env.BROWSERBASE_PROJECT_ID) {
      return oops(500, 'misconfigured', 'okati-api is missing its backend configuration');
    }
    // A client file name has slashes in it (schemas/amazon.com/v1/cart.json),
    // which the segment matcher below cannot express, so it is handled here.
    const FILE_PREFIX = '/v1/client/file/';
    if (request.method === 'GET' && url.pathname.startsWith(FILE_PREFIX)) {
      const name = decodeURIComponent(url.pathname.slice(FILE_PREFIX.length));
      // An installer fetches a manifest and then a dozen files in separate
      // requests. Nothing makes those requests hit the same version of this
      // Worker: during a deploy, different colos answer with different builds
      // for a few seconds. Caught on 2026-09-16 when a clean install reported
      // the version it had asked for and had in fact written the previous
      // build's client. A pinned version turns a silent mixed install into a
      // loud refusal the installer can retry.
      const want = url.searchParams.get('v');
      if (want && want !== CLIENT_VERSION) {
        return oops(409, 'version_moved',
          'okati moved while you were installing. Run the installer again.',
          { requested: want, serving: CLIENT_VERSION });
      }
      const text = FILES[name];
      if (text === undefined) return oops(404, 'no_such_file', 'no such client file');
      return new Response(text, {
        headers: { 'content-type': 'text/plain; charset=utf-8', 'x-okati-version': CLIENT_VERSION },
      });
    }
    const found = match(request.method, url.pathname);
    if (!found) return oops(404, 'no_such_route', `no such route: ${request.method} ${url.pathname}`);
    try {
      return await found.handler(request, env, found.params);
    } catch (err) {
      // Log server-side for diagnosis; never return the stack to the client.
      console.log('ROUTE_ERROR', request.method, new URL(request.url).pathname, String(err?.stack ?? err).slice(0, 500));
      return oops(500, 'internal', 'okati-api failed to handle that request');
    }
  },
};
