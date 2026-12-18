// The index in D1, per docs/schema.md: D1 is the source of truth, KV is a cache
// built from it. The rest of the code still works with one per-domain document
// (index.mjs mergeIndex), so this module is the seam between that document and
// the relational rows: docToRows decomposes it, rowsToDoc reassembles it, and
// writeIndex/readIndex are the thin D1 I/O around those two pure functions.
//
// A subcommand's id is its name within a domain (that is how verbs are keyed
// today); when the compiler starts producing control-signature ids, this is the
// one place that mapping changes.

// ---- pure: document <-> rows ------------------------------------------------
export const docToRows = (doc, now = Date.now()) => {
  const domain = doc.domain;
  const verbs = doc.verbs ?? {};
  const names = Object.keys(verbs);
  const site = {
    domain,
    title: doc.title ?? '',
    root_page_id: doc.root_page_id ?? null,
    routes: JSON.stringify(doc.routes ?? []),
    endpoints: JSON.stringify(doc.endpoints ?? []),
    login_wall: doc.loginWall ? 1 : 0,
    first_seen: doc.first_seen ?? (doc.discoveredAt ? Date.parse(doc.discoveredAt) : now),
    indexed_at: doc.indexedAt ? Date.parse(doc.indexedAt) : null,
  };
  const subcommands = [];
  const contracts = [];
  const aliases = [];
  names.forEach((name, i) => {
    const v = verbs[name] ?? {};
    const { contract, aliases: al, describe, description, filters, ...control } = v;
    subcommands.push({
      domain, subcommand_id: name, name,
      description: description ?? describe ?? '',
      args: JSON.stringify(v.args ?? []),
      scope: v.scope === 'row' ? 'row' : 'page',
      control: JSON.stringify({ ...control, filters: filters ?? undefined }),
      lands_on_page_id: v.lands_on_page_id ?? null,
      requires_login: v.requires_login ? 1 : 0,
      use_count: Number(v.useCount ?? 0),
      status: v.contract?.verified ? 'compiled' : (v.status && ['declared', 'compiled', 'stale'].includes(v.status) ? v.status : 'declared'),
      page_order: i,
      updated_at: now,
    });
    if (contract && contract.verified) {
      contracts.push({
        domain, subcommand_id: name, version: Number(contract.version ?? 1),
        format: Number(contract.format ?? 2), status: 'verified',
        record: JSON.stringify(contract),
        verified_inputs: contract.verifiedInputs ?? contract.verified_inputs ?? null,
        verified_signed_in: contract.signed_in ? 1 : 0,
        verified_at: contract.verifiedAt ? Date.parse(contract.verifiedAt) : now,
        created_at: now,
      });
    }
    for (const a of al ?? []) aliases.push({ domain, subcommand_id: name, alias: String(a) });
  });
  return { site, subcommands, contracts, aliases };
};

export const rowsToDoc = ({ site, subcommands = [], contracts = [], aliases = [] }) => {
  if (!site) return null;
  const byId = new Map();
  const verbs = {};
  const ordered = [...subcommands].sort((a, b) => (a.page_order ?? 0) - (b.page_order ?? 0));
  for (const s of ordered) {
    const control = safeJSON(s.control, {});
    const { filters, ...rest } = control;
    const v = {
      ...rest,
      args: safeJSON(s.args, []),
      describe: s.description || undefined,
      scope: s.scope,
      requires_login: s.requires_login ? true : undefined,
      useCount: s.use_count || undefined,
      status: s.status,
    };
    if (filters) v.filters = filters;
    verbs[s.name] = v;
    byId.set(s.subcommand_id, s.name);
  }
  // Newest verified contract per subcommand.
  const best = new Map();
  for (const c of contracts) {
    if (c.status !== 'verified') continue;
    const cur = best.get(c.subcommand_id);
    if (!cur || Number(c.version) > Number(cur.version)) best.set(c.subcommand_id, c);
  }
  for (const [sid, c] of best) {
    const name = byId.get(sid);
    if (name && verbs[name]) verbs[name].contract = safeJSON(c.record, undefined);
  }
  for (const a of aliases) {
    const name = byId.get(a.subcommand_id);
    if (name && verbs[name]) (verbs[name].aliases ??= []).push(a.alias);
  }
  return {
    domain: site.domain,
    title: site.title ?? '',
    verbs,
    routes: safeJSON(site.routes, []),
    endpoints: safeJSON(site.endpoints, []),
    loginWall: Boolean(site.login_wall),
    indexedAt: site.indexed_at ? new Date(site.indexed_at).toISOString() : null,
    first_seen: site.first_seen,
  };
};

const safeJSON = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };

// ---- D1 I/O -----------------------------------------------------------------
// db is env.okati_index (a D1 binding). writeIndex replaces a domain's rows in
// one batch; readIndex reassembles the document.
export const writeIndex = async (db, doc, now = Date.now()) => {
  const { site, subcommands, contracts, aliases } = docToRows(doc, now);
  const stmts = [
    db.prepare('DELETE FROM subcommands WHERE domain = ?').bind(site.domain),
    db.prepare('DELETE FROM contracts WHERE domain = ?').bind(site.domain),
    db.prepare('DELETE FROM aliases WHERE domain = ?').bind(site.domain),
    db.prepare(`INSERT INTO sites (domain,title,root_page_id,routes,endpoints,login_wall,first_seen,indexed_at)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(domain) DO UPDATE SET title=excluded.title, routes=excluded.routes, endpoints=excluded.endpoints,
        login_wall=excluded.login_wall, indexed_at=COALESCE(sites.indexed_at, excluded.indexed_at)`)
      .bind(site.domain, site.title, site.root_page_id, site.routes, site.endpoints, site.login_wall, site.first_seen, site.indexed_at),
  ];
  for (const s of subcommands) {
    stmts.push(db.prepare(`INSERT INTO subcommands
      (domain,subcommand_id,name,description,args,scope,control,lands_on_page_id,requires_login,use_count,status,page_order,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(s.domain, s.subcommand_id, s.name, s.description, s.args, s.scope, s.control, s.lands_on_page_id, s.requires_login, s.use_count, s.status, s.page_order, s.updated_at));
  }
  for (const c of contracts) {
    stmts.push(db.prepare(`INSERT INTO contracts
      (domain,subcommand_id,version,format,status,record,verified_inputs,verified_signed_in,verified_at,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .bind(c.domain, c.subcommand_id, c.version, c.format, c.status, c.record, c.verified_inputs, c.verified_signed_in, c.verified_at, c.created_at));
  }
  for (const a of aliases) {
    stmts.push(db.prepare('INSERT OR IGNORE INTO aliases (domain,subcommand_id,alias) VALUES (?,?,?)').bind(a.domain, a.subcommand_id, a.alias));
  }
  await db.batch(stmts);
};

export const readIndex = async (db, domain) => {
  const site = await db.prepare('SELECT * FROM sites WHERE domain = ?').bind(domain).first();
  if (!site) return null;
  const [subs, cons, als] = await Promise.all([
    db.prepare('SELECT * FROM subcommands WHERE domain = ?').bind(domain).all(),
    db.prepare('SELECT * FROM contracts WHERE domain = ? AND status = ?').bind(domain, 'verified').all(),
    db.prepare('SELECT * FROM aliases WHERE domain = ?').bind(domain).all(),
  ]);
  return rowsToDoc({ site, subcommands: subs.results ?? [], contracts: cons.results ?? [], aliases: als.results ?? [] });
};
