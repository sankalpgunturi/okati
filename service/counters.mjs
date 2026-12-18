// The three numbers on okati.sh, and the per-command counts behind every menu.
//
// This module is the whole of the counting logic, written against one tiny
// adapter -- `sql.exec(query, ...params)` returning an array of row objects --
// so the exact same code runs inside the Durable Object (over
// ctx.storage.sql) and inside node's tests (over node:sqlite). The Durable
// Object class in worker.mjs is a thin shell around this.
//
// Rules it never breaks (docs/queries.md, section D):
//   1. Never a user id, never a query argument. Domain, subcommand, which path
//      ran it, whether it succeeded, how long it took.
//   2. One count per device per subcommand per ten seconds. A device is known
//      only as a hash that expires; a for-loop cannot spin the public number.
//   3. The three totals are point reads, never sums over usage.

export const CAP_MS = 10_000;

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS usage (
     day TEXT NOT NULL, domain TEXT NOT NULL, subcommand TEXT NOT NULL,
     via TEXT NOT NULL CHECK (via IN ('replay', 'browser', 'local')),
     ok INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, domain, subcommand, via, ok))`,
  `CREATE INDEX IF NOT EXISTS usage_by_domain ON usage (domain, subcommand)`,
  `CREATE INDEX IF NOT EXISTS usage_by_day ON usage (day, via)`,
  `CREATE TABLE IF NOT EXISTS totals (key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0)`,
  `INSERT OR IGNORE INTO totals (key, count) VALUES ('installs', 0), ('commands', 0), ('sites_indexed', 0)`,
  `CREATE TABLE IF NOT EXISTS sites (domain TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS recent (
     device_hash TEXT NOT NULL, domain TEXT NOT NULL, subcommand TEXT NOT NULL, at INTEGER NOT NULL,
     PRIMARY KEY (device_hash, domain, subcommand))`,
  `CREATE TABLE IF NOT EXISTS enrolments (ip_hash TEXT NOT NULL, hour TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (ip_hash, hour))`,
  // A general key/value store for ephemeral per-command state (browser session
  // bookkeeping, context ids) that used to live in KV. KV has a daily
  // write/delete quota that busy days blew through; the Durable Object does
  // not, and this state is small, hot, and self-expiring.
  `CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER)`,
];

export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
export const hourOf = (ms) => new Date(ms).toISOString().slice(0, 13);

const VIA = new Set(['replay', 'browser', 'local']);

export class Counters {
  constructor(sql) { this.sql = sql; }

  init() { for (const s of SCHEMA) this.sql.exec(s); return this; }

  // One command ran. Returns whether it was counted, which a caller never
  // needs but a test does.
  count({ domain, subcommand, via, ok, ms, deviceHash, now = Date.now() }) {
    if (!domain || !subcommand || !VIA.has(via)) return { counted: false, why: 'invalid' };
    if (deviceHash) {
      const last = this.sql.exec(
        'SELECT at FROM recent WHERE device_hash = ? AND domain = ? AND subcommand = ?', deviceHash, domain, subcommand)[0];
      if (last && now - last.at < CAP_MS) return { counted: false, why: 'capped' };
      this.sql.exec(
        'INSERT INTO recent (device_hash, domain, subcommand, at) VALUES (?, ?, ?, ?) '
        + 'ON CONFLICT (device_hash, domain, subcommand) DO UPDATE SET at = excluded.at', deviceHash, domain, subcommand, now);
    }
    this.sql.exec(
      'INSERT INTO usage (day, domain, subcommand, via, ok, count, total_ms) VALUES (?, ?, ?, ?, ?, 1, ?) '
      + 'ON CONFLICT (day, domain, subcommand, via, ok) DO UPDATE SET count = count + 1, total_ms = total_ms + excluded.total_ms',
      dayOf(now), domain, subcommand, via, ok ? 1 : 0, Math.max(0, Math.round(Number(ms) || 0)));
    this.sql.exec("UPDATE totals SET count = count + 1 WHERE key = 'commands'");
    return { counted: true };
  }

  install() { this.sql.exec("UPDATE totals SET count = count + 1 WHERE key = 'installs'"); }

  // --- ephemeral key/value (session/context state, off KV) -----------------
  // Small, hot, self-expiring state that used to live in KV and burned its
  // daily write/delete quota. The Durable Object has no such quota.
  kvGet(key, now = Date.now()) {
    const r = this.sql.exec('SELECT v, exp FROM kv WHERE k = ?', key)[0];
    if (!r) return null;
    if (r.exp && r.exp < now) { this.sql.exec('DELETE FROM kv WHERE k = ?', key); return null; }
    return r.v;
  }

  kvPut(key, val, ttlSec = null, now = Date.now()) {
    const exp = ttlSec ? now + ttlSec * 1000 : null;
    this.sql.exec('INSERT INTO kv (k, v, exp) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, exp = excluded.exp', key, val, exp);
  }

  kvDelete(key) { this.sql.exec('DELETE FROM kv WHERE k = ?', key); }

  // A domain counts as indexed once, the first time a verified route lands.
  siteIndexed(domain, now = Date.now()) {
    const added = this.sql.exec('INSERT OR IGNORE INTO sites (domain, at) VALUES (?, ?) RETURNING domain', domain, now);
    if (added.length) this.sql.exec("UPDATE totals SET count = count + 1 WHERE key = 'sites_indexed'");
    return added.length > 0;
  }

  totals() {
    const out = { installs: 0, commands: 0, sites_indexed: 0 };
    for (const r of this.sql.exec('SELECT key, count FROM totals')) out[r.key] = r.count;
    return out;
  }

  // Per-subcommand counts for one domain. This is what ranks a menu (q1) and
  // it is the operator's per-site stat (q21). It is never on the website.
  useCounts(domain) {
    const out = {};
    for (const r of this.sql.exec(
      'SELECT subcommand, SUM(count) AS uses FROM usage WHERE domain = ? GROUP BY subcommand', domain)) out[r.subcommand] = r.uses;
    return out;
  }

  perDomain(domain) {
    return this.sql.exec(
      'SELECT subcommand, via, ok, SUM(count) AS uses, SUM(total_ms) AS total_ms FROM usage WHERE domain = ? '
      + 'GROUP BY subcommand, via, ok ORDER BY uses DESC', domain);
  }

  byDay() {
    return this.sql.exec('SELECT day, via, SUM(count) AS uses, SUM(total_ms) AS total_ms FROM usage GROUP BY day, via ORDER BY day');
  }

  fallbacksToday(now = Date.now()) {
    return this.sql.exec(
      "SELECT domain, subcommand, SUM(count) AS uses FROM usage WHERE via = 'browser' AND day = ? "
      + 'GROUP BY domain, subcommand ORDER BY uses DESC LIMIT 50', dayOf(now));
  }

  // Open enrolment is free, so one address gets a bounded number per hour.
  enrol(ipHash, limit = 20, now = Date.now()) {
    const hour = hourOf(now);
    const row = this.sql.exec(
      'INSERT INTO enrolments (ip_hash, hour, count) VALUES (?, ?, 1) '
      + 'ON CONFLICT (ip_hash, hour) DO UPDATE SET count = count + 1 RETURNING count', ipHash, hour)[0];
    return { allowed: (row?.count ?? 1) <= limit, count: row?.count ?? 1 };
  }

  // Housekeeping: the per-device cap rows and the enrolment buckets are only
  // meaningful for minutes and hours; they never need to outlive a day.
  sweep(now = Date.now()) {
    this.sql.exec('DELETE FROM recent WHERE at < ?', now - 86_400_000);
    this.sql.exec('DELETE FROM enrolments WHERE hour < ?', hourOf(now - 86_400_000));
  }
}

// node:sqlite adapter, used by the tests and by any local tooling.
export const nodeSql = (db) => ({ exec: (q, ...p) => db.prepare(q).all(...p) });

// Durable Object adapter: ctx.storage.sql.exec returns a cursor.
export const durableSql = (sql) => ({ exec: (q, ...p) => sql.exec(q, ...p).toArray() });
