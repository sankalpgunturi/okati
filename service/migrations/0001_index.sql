-- okati index, the D1 source of truth. KV holds a cache built from these rows.
-- Derived from docs/schema.md. Every index cites the query it serves there.
CREATE TABLE IF NOT EXISTS sites (
  domain       TEXT PRIMARY KEY,
  title        TEXT,
  root_page_id TEXT,
  routes       TEXT,              -- JSON: the site's own nav order (declared moves)
  endpoints    TEXT,              -- JSON: JSON endpoints the homepage fired
  login_wall   INTEGER NOT NULL DEFAULT 0,
  first_seen   INTEGER NOT NULL,
  indexed_at   INTEGER
);

CREATE TABLE IF NOT EXISTS subcommands (
  domain           TEXT NOT NULL,
  subcommand_id    TEXT NOT NULL,
  name             TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  args             TEXT NOT NULL DEFAULT '[]',
  scope            TEXT NOT NULL DEFAULT 'page' CHECK (scope IN ('page','row')),
  control          TEXT NOT NULL DEFAULT '{}',
  lands_on_page_id TEXT,
  requires_login   INTEGER NOT NULL DEFAULT 0,
  use_count        INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'declared' CHECK (status IN ('declared','compiled','stale')),
  page_order       INTEGER NOT NULL DEFAULT 0,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (domain, subcommand_id)
);
CREATE INDEX IF NOT EXISTS subcommands_by_name   ON subcommands (domain, name);
CREATE INDEX IF NOT EXISTS subcommands_by_status ON subcommands (domain, status, use_count DESC);

CREATE TABLE IF NOT EXISTS contracts (
  domain             TEXT NOT NULL,
  subcommand_id      TEXT NOT NULL,
  version            INTEGER NOT NULL,
  format             INTEGER NOT NULL DEFAULT 2,
  status             TEXT NOT NULL DEFAULT 'verified' CHECK (status IN ('candidate','verified','stale')),
  record             TEXT NOT NULL,
  verified_inputs    INTEGER,
  verified_signed_in INTEGER,
  verified_at        INTEGER,
  created_at         INTEGER NOT NULL,
  PRIMARY KEY (domain, subcommand_id, version)
);
CREATE INDEX IF NOT EXISTS contracts_lookup ON contracts (domain, subcommand_id, status, version DESC);

CREATE TABLE IF NOT EXISTS aliases (
  domain        TEXT NOT NULL,
  subcommand_id TEXT NOT NULL,
  alias         TEXT NOT NULL,
  PRIMARY KEY (domain, subcommand_id, alias)
);
CREATE INDEX IF NOT EXISTS aliases_by_alias ON aliases (domain, alias);

CREATE TABLE IF NOT EXISTS blocked_domains (
  domain TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  added_at INTEGER NOT NULL
);
