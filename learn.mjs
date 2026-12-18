// Learning: turn one browser run of a subcommand into a route that replays
// without a browser, and prove it before anyone relies on it.
//
// This is the general case of what schemas/amazon.com/v1/ did by hand. For a
// subcommand the page declares as a form, the request is already known: the
// form's method, its action and the field the query goes in. What has to be
// learned is whether the site will serve that request to a plain process and
// whether the same extractor reads the same rows off it. So a contract is
// written from the form, replayed from here, and verified against the rows
// the browser just showed. It is stored only if that verification passes,
// and it is re-verified on every later replay by the rows it returns.
//
// Rules, from docs/vision.md:
//   1. THE BROWSER IS THE TRUTH. A replay that returns a non-200, a robot
//      wall, or rows that do not overlap what the browser showed is a
//      fallback reason, never a result.
//   2. NOTHING PERSONAL IN A CONTRACT. Cookie names may be listed; values
//      never. A query argument is a placeholder until run time.
//   3. VERIFIED MEANS REPRODUCED. `verified: true` is set by verify() and by
//      nothing else, and it carries the overlap it measured.
import { parseHTML } from 'linkedom';
import * as direct from './direct.mjs';
import { readDocument, looksBlocked, rowsOverlap, extractFromJson } from './extract.mjs';
import { stripTracking, sameSite, TRACKING_KEYS } from './identity.mjs';

// 3 (2026-09-19): contracts must carry the browser's fields (`priced`), a
// structured verb never replays, and rescue rows are gated. Every older
// contract in the shared index is ignored and re-learned once under these
// rules; a first run per site is the price of never replaying a lie.
export const CONTRACT_FORMAT = 3;
export const MIN_ROWS = 3;
export const MIN_OVERLAP = 0.5;

const PAGE_HEADERS = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none', 'upgrade-insecure-requests': '1',
};

// The contract for a form-declared subcommand. `field` is the input the
// argument fills; every other parameter present in the URL the browser
// actually used is carried as a constant.
const CREDISH = /(key|token|secret|sig|sign|auth|session|sid|password|pwd|apikey|access)/i;
// A client key a page sent in a cleartext GET to its search API is public by
// construction (constructor.io `key=`, algolia's search-only key); a JSON
// contract carries it as a constant. An HTML form contract never does.
const PUBLIC_KEY = /^(api[_-]?key|key|x-[a-z]+-api-key|client[_-]?id|app[_-]?id)$/i;
const safeFixed = (params, field, base, { publicKeys = false } = {}) => {
  const fixed = {};
  for (const [k, v] of params) {
    if (k === field || base.searchParams.has(k)) continue;
    // Never carry a value that looks like a credential or a tracking/session
    // key into a contract; contracts live in the shared index.
    if (TRACKING_KEYS.has(k.toLowerCase()) || (CREDISH.test(k) && !(publicKeys && PUBLIC_KEY.test(k)))) continue;
    // Nor a value that is plainly one visitor's identifier: a UUID, or a long
    // random token. The replay is proven to work without it or not learned.
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) || /^[A-Za-z0-9_-]{24,}$/.test(v)) continue;
    // Nor a cache-buster: a millisecond timestamp is one request's, not the site's.
    if (/^1[5-9]\d{11}$/.test(v)) continue;
    fixed[k] = v;
  }
  return fixed;
};

export const contractFor = (verb, field, urlUsed, { now = Date.now() } = {}) => {
  const base = new URL(verb.action);
  const used = new URL(urlUsed ?? verb.action);
  const fixed = safeFixed(used.searchParams, field, base);
  return {
    format: CONTRACT_FORMAT,
    request: {
      method: String(verb.method ?? 'GET').toUpperCase(),
      url: stripTracking(base.href) ?? base.href,
      input: field ? { [field]: '<query>' } : {},
      fixed,
    },
    extractor: 'rows',
    capturedAt: new Date(now).toISOString(),
    verified: false,
  };
};

// A contract for results that live in a JSON endpoint. The input param is the
// one in the endpoint URL whose value was the query the browser searched for;
// everything else present is carried as a constant. The map says how to read
// the rows out of the response.
// Compare a parameter value to the query the way a site would: decoded,
// case-folded, '+' and runs of whitespace collapsed.
export const normQ = (v) => { try { v = decodeURIComponent(String(v)); } catch { /* keep as is */ } return v.toLowerCase().replace(/[+\s]+/g, ' ').trim(); };

export const jsonContractFor = (anchor, query, { now = Date.now(), field: given = null } = {}) => {
  const u = new URL(anchor.url);
  let field = given;
  const want = query ? normQ(query) : '';
  if (!field && want) {
    for (const [k, v] of u.searchParams) { if (normQ(v) === want) { field = k; break; } }
  }
  // The query may be a path segment instead (constructor.io: /search/<query>).
  let path = null;
  if (!field && want) {
    const segs = u.pathname.split('/');
    const i = segs.findIndex((seg) => seg && normQ(seg) === want);
    if (i > 0) { segs[i] = '<query>'; path = segs.join('/'); }
  }
  // No parameter or segment whose value IS the query means the endpoint would
  // replay a static response for every future query. Refuse to learn it --
  // unless probeJsonField found the parameter by substitution and named it.
  if (!field && !path) return null;
  const fixed = safeFixed(u.searchParams, field, new URL(u.origin), { publicKeys: true });
  u.search = '';
  const url = path ? `${u.origin}${path}` : u.href;
  return {
    format: CONTRACT_FORMAT,
    request: { method: anchor.method ?? 'GET', url, input: field ? { [field]: '<query>' } : {}, fixed },
    extractor: 'json',
    ...(anchor.embedded ? { embedded: true } : {}),
    map: anchor.map,
    capturedAt: new Date(now).toISOString(),
    verified: false,
  };
};

// When no parameter carries the query verbatim, find the one that does by
// asking the endpoint. The page may have fetched with a different value than
// the one typed (a default, an earlier keystroke, a category), so the field
// is proved rather than matched: put the query in each parameter (one GET
// each, bounded, never a credential-looking key), read rows with the anchor's
// map, keep the parameter whose rows are the browser's rows -- then put a
// SECOND value in it and require the rows to change, which rejects a
// parameter the endpoint ignores. The fetcher is the caller's transport; from
// the learn run that is fetch() inside the warm browser session, so cookies
// and origin match what the page did. (design: bench/reviews/2026-09-18-spa-json-contract-gpt56sol.md)
export const probeJsonField = async (anchor, query, browserRows, fetcher, { limit = 15, max = 5 } = {}) => {
  if ((anchor.method ?? 'GET') !== 'GET' || !query) return null;
  const u = new URL(anchor.url);
  const keys = [...new Set(u.searchParams.keys())].filter((k) => !TRACKING_KEYS.has(k.toLowerCase()) && !CREDISH.test(k)).slice(0, max);
  const rowsAt = async (k, v) => {
    const p = new URL(u.href); p.searchParams.set(k, v);
    try {
      const res = await fetcher(p.href, { headers: { accept: 'application/json, text/plain, */*' } });
      if (!res?.ok || res.status !== 200) return null;
      return extractFromJson(JSON.parse(res.body), anchor.map, limit, v);
    } catch { return null; }   // a throwing probe (a timeout) is no evidence either way
  };
  // The second value: a word from the browser's own rows that is not the
  // query, so it is something this site plainly has results for.
  const alt = browserRows.flatMap((r) => String(r.title ?? '').toLowerCase().match(/[a-z]{4,}/g) ?? [])
    .find((w) => !normQ(query).includes(w)) ?? 'other';
  for (const k of keys) {
    const rows = await rowsAt(k, query);
    if (!rows || rows.length < MIN_ROWS || rowsOverlap(browserRows, rows) < MIN_OVERLAP) continue;
    const other = await rowsAt(k, alt);
    // Proof needs a second answer that differs; no answer (a timeout, a 500,
    // not JSON) proves nothing about the parameter.
    if (!other || other.length < 1 || rowsOverlap(rows, other) >= 0.9) continue;
    return k;
  }
  return null;
};

export const requestFor = (contract, args = [], flags = {}) => {
  const { method, url, input, fixed } = contract.request;
  const query = args.join(' ');
  // A path-templated query is substituted before URL parsing, encoded.
  const u = new URL(url.includes('<query>') ? url.replace('<query>', encodeURIComponent(query)) : url);
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(fixed ?? {})) params.set(k, v);
  for (const k of Object.keys(input ?? {})) params.set(k, query);
  for (const [k, v] of Object.entries(flags ?? {})) params.set(k, v);
  if (method === 'GET') {
    for (const [k, v] of params) u.searchParams.set(k, v);
    return { method, url: u.href, body: undefined, headers: PAGE_HEADERS };
  }
  return { method, url: u.href, body: params.toString(), headers: { ...PAGE_HEADERS, 'content-type': 'application/x-www-form-urlencoded' } };
};

// Some sites answer a plain process with 403 no matter what it sends, because
// the session is bound to the browser's TLS fingerprint and address. Those
// still replay: the request is made by fetch() from inside the warm browser
// session, with its cookies and its network, and no page is loaded or
// rendered. It costs the CDP connect and one request, not a navigation.
// The contract records which transport verified, so the next run uses it.
export const sessionFetcher = (page) => async (url, { method = 'GET', body, headers = {} } = {}) => {
  const t0 = Date.now();
  try {
    const r = await page.evaluate(async ({ url, method, body, headers }) => {
      // Cookies go with a same-origin request only: a third-party API answers
      // with `Access-Control-Allow-Origin: *`, and the browser refuses that
      // pairing with credentials ("Failed to fetch").
      const credentials = new URL(url).origin === location.origin ? 'include' : 'omit';
      const res = await fetch(url, { method, body, headers, credentials, redirect: 'follow' });
      return { status: res.status, url: res.url, body: await res.text() };
    }, { url, method, body, headers: Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(sec-|upgrade)/i.test(k))) });
    return { ok: true, status: r.status, url: r.url, body: r.body, ms: Date.now() - t0 };
  } catch (err) {
    // The reason travels with the failure: a CSP block, a closed page and a
    // navigated-away page all look the same without it.
    return { ok: false, transport: 'session_fetch_failed', detail: String(err?.message ?? err).split('\n')[0].slice(0, 80), ms: Date.now() - t0 };
  }
};

// Run the contract and read rows off the answer. A JSON contract reads its
// array; anything else parses HTML. Never throws: every way this can fail is
// a reason to use the browser instead.
// A host a contract may reach off the site: https, a real public name, never
// an address literal or a private/loopback name.
export const publicHost = (url) => {
  let u; try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  const h = u.hostname;
  if (!h.includes('.') || /^[\d.]+$/.test(h) || h.startsWith('[') || /\.(local|internal|localhost|home|lan)$/i.test(h) || /^localhost/i.test(h)) return false;
  return true;
};

// The JSON blobs a server-rendered page ships for its client to render from.
export const embeddedJson = (document) => [...document.querySelectorAll('script')].filter((el) => /json/i.test(el.getAttribute('type') ?? ''));

// A path learned from JSON ("/books/a1") resolves against the site once,
// before it is shown or saved -- `open` must never fetch a path.
const absolute = (rows, host) => {
  for (const r of rows) if (r.url && !/^https?:\/\//i.test(r.url)) { try { r.url = new URL(r.url, `https://${host}`).href; } catch { delete r.url; } }
  return rows;
};

export const replay = async (contract, args, flags, { cookie, limit = 15, fetcher = direct.request, domain } = {}) => {
  const t0 = Date.now();
  const fail = (why) => ({ ok: false, why, ms: Date.now() - t0 });
  const req = requestFor(contract, args, flags);
  // The request URL comes from the shared index and is untrusted. Never send a
  // request (least of all a cookie jar) to a host outside the domain -- with
  // one exception: a JSON contract this machine learned itself (`local`),
  // from a browser run that watched the site call that host. The shared
  // index strips those on the way in and out, and no cookie goes with it.
  if (domain && !sameSite(req.url, domain)) {
    if (!(contract.local && contract.extractor === 'json' && publicHost(req.url))) return fail('cross_host');
    cookie = undefined;
  }
  // An embedded contract asks for the PAGE and reads its JSON script.
  const jsonWanted = contract.extractor === 'json' && !contract.embedded;
  const headers = jsonWanted ? { accept: 'application/json, text/plain, */*' } : req.headers;
  const res = await fetcher(req.url, { method: req.method, body: req.body, headers, cookie });
  if (!res.ok) return fail(res.detail ? `${res.transport}: ${res.detail}` : (res.transport ?? 'unreachable'));
  if (res.status !== 200) return fail(`status_${res.status}`);

  if (contract.embedded) {
    let document;
    try { ({ document } = parseHTML(res.body)); } catch { return fail('unparseable'); }
    if (looksBlocked((document.body?.textContent ?? '').slice(0, 1500))) return fail('bot_check');
    for (const el of embeddedJson(document)) {
      let json; try { json = JSON.parse(el.textContent); } catch { continue; }
      const rows = extractFromJson(json, contract.map, limit, (args ?? []).join(' '));
      if (rows.length) return { ok: true, rows: absolute(rows, domain ?? new URL(req.url).hostname), page: null, title: '', url: res.url ?? req.url, ms: Date.now() - t0 };
    }
    return fail('no_rows');
  }

  if (jsonWanted) {
    let json; try { json = JSON.parse(res.body); } catch { return fail('not_json'); }
    const rows = extractFromJson(json, contract.map, limit, (args ?? []).join(' '));
    if (rows.length < 1) return fail('no_rows');
    return { ok: true, rows: absolute(rows, domain ?? new URL(req.url).hostname), page: null, title: '', url: res.url ?? req.url, ms: Date.now() - t0 };
  }

  let document;
  try { ({ document } = parseHTML(res.body)); } catch { return fail('unparseable'); }
  const text = (document.body?.textContent ?? '').slice(0, 1500);
  if (looksBlocked(text)) return fail('bot_check');
  let rows = [];
  let page = null;
  try { ({ rows, page } = readDocument(document, res.url ?? req.url, limit, (args ?? []).join(' '))); } catch { rows = []; }
  if (rows.length < 1 && !page?.isDocument) return fail('no_rows');
  const title = (document.querySelector('title')?.textContent ?? '').trim();
  return { ok: true, rows, page, title, url: res.url ?? req.url, ms: Date.now() - t0 };
};

// Replay now, against what the browser just showed. Verified only if the
// replay produced enough rows and enough of them are the browser's rows.
export const verify = async (contract, args, flags, browserRows, opts = {}) => {
  const r = await replay(contract, args, flags, opts);  // opts.domain enforces same-site
  if (!r.ok) return { verified: false, why: r.why, ms: r.ms };
  const transport = opts.transport ?? 'direct';
  contract = { ...contract, transport };
  // A landing that is one document is verified by being the same document.
  if (opts.browserPage?.isDocument && r.page?.isDocument) {
    const same = r.page.title && r.page.title === opts.browserPage.title;
    if (!same) return { verified: false, why: 'page_differs', ms: r.ms };
    return {
      verified: true, overlap: 1, rows: r.rows.length, ms: r.ms,
      contract: { ...contract, verified: true, verifiedAt: new Date().toISOString(), overlap: 1, verifiedRows: r.rows.length },
    };
  }
  const overlap = rowsOverlap(browserRows, r.rows);
  if (r.rows.length < MIN_ROWS) return { verified: false, why: 'too_few_rows', rows: r.rows.length, overlap, ms: r.ms };
  if (overlap < MIN_OVERLAP) return { verified: false, why: 'rows_differ', rows: r.rows.length, overlap, ms: r.ms };
  // The same experience, not merely the same titles: when the browser's rows
  // carried prices (client-rendered on many shops), a replay whose rows do
  // not is a worse answer, and is not learned.
  const pricedShare = (rows) => rows.filter((x) => x.price != null && x.price !== '').length / Math.max(1, rows.length);
  const priced = pricedShare(browserRows) >= 0.5;
  if (priced && pricedShare(r.rows) < 0.5) return { verified: false, why: 'fields_differ', rows: r.rows.length, overlap, ms: r.ms };
  return {
    verified: true, overlap, rows: r.rows.length, ms: r.ms,
    contract: { ...contract, verified: true, verifiedAt: new Date().toISOString(), overlap: Number(overlap.toFixed(2)), verifiedRows: r.rows.length, ...(priced ? { priced: true } : {}) },
  };
};
