// The shared index: one document per domain, what every install reads before
// it opens a browser and what every install writes after it learned something.
//
// The document is the same shape the CLI has always kept in ~/.okati/db, so a
// site record on a laptop and a site record in the service are one format.
// This module holds the pure rules about that document: what may enter it
// (scrub), how two copies combine (merge), and how its subcommands are ordered
// and paged for an agent (rank, page, find). No I/O.
import { urlTemplate, stripTracking, sameSite } from './identity.mjs';

export const INDEX_FORMAT = 1;

// Fields that are about one person's run, never about the site. They are
// dropped before a document leaves a machine and dropped again on arrival.
const PRIVATE_KEYS = new Set(['lastResults', 'session', 'pendingLogin', 'jar', 'cookies', 'selectors', 'lastUrl', 'lastOk']);

const scrubVerb = (verb, base, domain) => {
  const out = {};
  for (const [k, v] of Object.entries(verb ?? {})) {
    if (PRIVATE_KEYS.has(k)) continue;
    out[k] = v;
  }
  if (typeof out.action === 'string') out.action = stripTracking(out.action, base) ?? out.action;
  // A contract's replay URL is what a client will send a cookie jar to. Reject
  // one that points off the domain: the shared index is untrusted, and a
  // poisoned cross-host contract is a cookie-exfiltration primitive.
  if (out.contract?.request?.url && !sameSite(out.contract.request.url, domain)) delete out.contract;
  return out;
};

export const scrubDoc = (doc) => {
  if (!doc || typeof doc !== 'object' || !doc.domain) return null;
  const base = `https://${doc.domain}`;
  const verbs = {};
  for (const [name, verb] of Object.entries(doc.verbs ?? {})) {
    if (!/^[a-z][a-z0-9 -]{0,40}$/.test(name)) continue;
    // A synthetic verb is one machine's guess at a command, never the site's --
    // unless the browser rescue proved it works there (rescuable), a real lesson.
    if (verb?.synthetic && !verb?.rescuable) continue;
    verbs[name] = scrubVerb(verb, base, doc.domain);
  }
  const routeInput = Array.isArray(doc.routes) ? doc.routes : [];
  const endpointInput = Array.isArray(doc.endpoints) ? doc.endpoints : [];
  const routes = [];
  const seen = new Set();
  for (const r of routeInput) {
    const t = urlTemplate(r?.path ?? r?.href ?? '', base);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    routes.push({ path: t });
    if (routes.length >= 40) break;
  }
  const endpoints = endpointInput.filter((e) => e && typeof e === 'object').slice(0, 40).map((e) => ({
    method: e.method, url: stripTracking(e.url, base) ?? e.url, params: Array.isArray(e.params) ? e.params : [],
  }));
  return {
    format: INDEX_FORMAT,
    domain: doc.domain,
    title: typeof doc.title === 'string' ? doc.title.slice(0, 120) : '',
    discoveredAt: doc.discoveredAt ?? null,
    loginWall: Boolean(doc.loginWall),
    verbs, routes, endpoints,
  };
};

const formatOf = (c) => (Number.isFinite(c?.format) ? c.format : 2);
const verified = (v) => Boolean(v?.contract?.verified && v?.contract?.verifiedAt);

// The contract format a client replays (learn.mjs CONTRACT_FORMAT, pinned equal
// by tests/index.test.mjs). Older contracts are ignored by every client.
export const CURRENT_CONTRACT_FORMAT = 3;
const MIN_VERIFIED_ROWS = 3;
const MIN_VERIFIED_OVERLAP = 0.5;

// True only when the contract carries the record verify() writes: verified is
// exactly true, verifiedAt is a real date, overlap is a number in [0.5, 1] and
// verifiedRows a whole number. A one-document landing is verified by being the
// same document (overlap 1, rows may be 0); a list needs at least 3 rows. A
// bare "verified: true" with no record is not proof, and a malformed value
// is simply not a record (this must never throw inside a Worker PUT).
export const hasVerificationRecord = (c) => {
  if (!c || c.verified !== true) return false;
  if (typeof c.verifiedAt !== 'string' || Number.isNaN(Date.parse(c.verifiedAt))) return false;
  const { overlap, verifiedRows } = c;
  if (typeof overlap !== 'number' || !Number.isFinite(overlap) || overlap < MIN_VERIFIED_OVERLAP || overlap > 1) return false;
  if (!Number.isInteger(verifiedRows) || verifiedRows < 0) return false;
  return overlap === 1 || verifiedRows >= MIN_VERIFIED_ROWS;
};

// Existing wins on names; incoming wins on a newer verified contract and on
// filters, which are just the page's own controls re-read. Nothing is ever
// removed by a merge: a menu only grows, and removal is an operator action.
export const mergeIndex = (existing, incoming, now = Date.now()) => {
  const inc = scrubDoc(incoming);
  if (!inc) return null;
  const ex = existing ? scrubDoc(existing) : null;
  const verbs = { ...(ex?.verbs ?? {}) };
  for (const [name, v] of Object.entries(inc.verbs)) {
    if (!verbs[name]) { verbs[name] = v; }
    else if (v.structured && !verbs[name].structured) {
      // A structured classification (a required multi-field form, discovered
      // with the richer capture) supersedes a non-structured verb of the same
      // name: the old one was the wrong form entirely (united's "search" was a
      // co-browse PIN box), so its control and any contract for it are
      // dropped; use counts and aliases carry over. Without this the shared
      // index kept the stale verb forever and every other machine got it.
      const cur = verbs[name];
      verbs[name] = { ...v, contract: undefined, useCount: cur.useCount, aliases: cur.aliases ?? v.aliases };
    }
    else {
      const cur = verbs[name];
      const next = { ...cur };
      if (v.filters?.length) next.filters = v.filters;
      if (verified(v) && (!verified(cur) || v.contract.verifiedAt > cur.contract.verifiedAt)) next.contract = v.contract;
      verbs[name] = next;
    }
  }
  // A verb a client has since proved real no longer carries synthetic, but an
  // absent key never overwrote the stored one, so a stored guess flag stayed on a
  // verb with a verified contract and every client skipped the contract. Clear it
  // on every verb the merged document holds (new, merged, or omitted by the
  // incoming copy) whose contract is current and carries a full record.
  for (const [name, v] of Object.entries(verbs)) {
    if (v?.synthetic && v.contract?.format === CURRENT_CONTRACT_FORMAT && hasVerificationRecord(v.contract)) {
      const { synthetic, ...rest } = v;
      verbs[name] = rest;
    }
  }
  const hadVerified = Object.values(ex?.verbs ?? {}).some(verified);
  const hasVerified = Object.values(verbs).some(verified);
  const firstVerified = !hadVerified && hasVerified;
  const routes = [...(ex?.routes ?? [])];
  const seen = new Set(routes.map((r) => r.path));
  for (const r of inc.routes) if (!seen.has(r.path) && routes.length < 40) { seen.add(r.path); routes.push(r); }
  const endpoints = [...(ex?.endpoints ?? [])];
  const seenE = new Set(endpoints.map((e) => `${e.method} ${e.url}`));
  for (const e of inc.endpoints) if (!seenE.has(`${e.method} ${e.url}`) && endpoints.length < 40) { seenE.add(`${e.method} ${e.url}`); endpoints.push(e); }
  return {
    doc: {
      format: INDEX_FORMAT,
      domain: inc.domain,
      title: ex?.title || inc.title,
      discoveredAt: ex?.discoveredAt ?? inc.discoveredAt ?? new Date(now).toISOString(),
      loginWall: ex ? ex.loginWall || inc.loginWall : inc.loginWall,
      verbs, routes, endpoints,
      indexedAt: existing?.indexedAt ?? (hasVerified ? new Date(now).toISOString() : null),
      version: (existing?.version ?? 0) + 1,
      updatedAt: new Date(now).toISOString(),
    },
    firstVerified,
  };
};

// Rank by use, then by the order the page presented them, which is the order
// they were discovered in. okati holds no opinion of its own here.
export const rankVerbs = (doc, useCounts = {}) => Object.keys(doc?.verbs ?? {})
  .map((name, i) => ({ name, uses: Number(useCounts[name] ?? doc.verbs[name]?.useCount ?? 0), order: i }))
  .sort((a, b) => b.uses - a.uses || a.order - b.order)
  .map((x) => x.name);

export const PAGE_SIZE = 20;

export const pageOf = (list, page = 1, size = PAGE_SIZE) => {
  const p = Math.max(1, Number(page) || 1);
  const start = (p - 1) * size;
  return { items: list.slice(start, start + size), page: p, pages: Math.max(1, Math.ceil(list.length / size)), total: list.length };
};

export const findIn = (doc, word) => {
  const w = String(word ?? '').toLowerCase().trim();
  if (!w) return Object.keys(doc?.verbs ?? {});
  return Object.entries(doc?.verbs ?? {})
    .filter(([name, v]) => name.includes(w) || String(v?.describe ?? '').toLowerCase().includes(w)
      || (v?.aliases ?? []).some((a) => String(a).toLowerCase().includes(w)))
    .map(([name]) => name);
};

// Repair one stored document without running anything. Pure; changes only the
// guess flag, and only where the verification record is present. It never
// edits, upgrades or re-labels a contract: a contract in an older format is
// reported (stale) because only a fresh browser run can make it a current one.
export const repairDoc = (doc) => {
  const cleared = [];
  const kept = [];
  const stale = [];
  const verbs = {};
  for (const [name, v] of Object.entries(doc?.verbs ?? {})) {
    const c = v?.contract;
    if (c && formatOf(c) < CURRENT_CONTRACT_FORMAT) stale.push({ verb: name, format: c.format ?? null });
    if (v?.synthetic && c?.verified) {
      if (c.format === CURRENT_CONTRACT_FORMAT && hasVerificationRecord(c)) {
        const { synthetic, ...rest } = v;
        verbs[name] = rest;
        cleared.push(name);
        continue;
      }
      kept.push({ verb: name, why: c.format === CURRENT_CONTRACT_FORMAT ? 'no_verification_record' : 'old_format' });
    }
    verbs[name] = v;
  }
  return { doc: { ...doc, verbs }, cleared, kept, stale };
};
