# The schema

Written 2026-09-17, derived from `queries.md`. Every table, column and index
here exists because a numbered query in that file needs it. When a query
changes, this file changes; not the other way round.

Two stores, two dialects of the same SQLite. D1 holds the index. One Durable
Object with SQLite storage holds the counters and the locks. KV holds one
cached document per domain, built from D1.

## D1: the index

```sql
CREATE TABLE sites (
  domain        TEXT PRIMARY KEY,
  title         TEXT,
  root_page_id  TEXT NOT NULL,
  first_seen    INTEGER NOT NULL,          -- unix ms, everywhere below too
  indexed_at    INTEGER                    -- set once, by the first verified contract (q12)
);

CREATE TABLE pages (
  domain            TEXT NOT NULL,
  page_id           TEXT NOT NULL,
  url_template      TEXT NOT NULL,
  fingerprint       TEXT NOT NULL,         -- JSON array of control signatures, sorted
  rows_map          TEXT,                  -- JSON, see shapes below; null until compiled
  rows_map_version  INTEGER NOT NULL DEFAULT 0,
  rows_map_status   TEXT NOT NULL DEFAULT 'none'
                    CHECK (rows_map_status IN ('none', 'verified', 'stale')),
  seen_count        INTEGER NOT NULL DEFAULT 1,
  last_seen_at      INTEGER NOT NULL,
  PRIMARY KEY (domain, page_id)
);
CREATE INDEX pages_by_template ON pages (domain, url_template);              -- q7

CREATE TABLE subcommands (
  domain            TEXT NOT NULL,
  subcommand_id     TEXT NOT NULL,
  name              TEXT NOT NULL,         -- 'search', 'cart add', 'add to registry'
  description       TEXT NOT NULL DEFAULT '',
  args              TEXT NOT NULL,         -- JSON array: ["<query>"], ["<n>"], []
  scope             TEXT NOT NULL CHECK (scope IN ('page', 'row')),
  control           TEXT NOT NULL,         -- JSON, see shapes below
  lands_on_page_id  TEXT,                  -- null until first run (q10)
  requires_login    INTEGER NOT NULL DEFAULT 0,
  use_count         INTEGER NOT NULL DEFAULT 0,   -- copied from the Durable Object (q19)
  status            TEXT NOT NULL DEFAULT 'declared'
                    CHECK (status IN ('declared', 'compiled', 'stale')),
  seen_accounts     INTEGER NOT NULL DEFAULT 1,   -- capped at 2; a count, never who
  visibility        TEXT NOT NULL DEFAULT 'private'
                    CHECK (visibility IN ('private', 'public')),
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (domain, subcommand_id)
);
CREATE INDEX subcommands_by_name   ON subcommands (domain, name);            -- q2, q3
CREATE INDEX subcommands_by_status ON subcommands (domain, status, use_count DESC);  -- q16

CREATE TABLE page_subcommands (
  domain         TEXT NOT NULL,
  page_id        TEXT NOT NULL,
  subcommand_id  TEXT NOT NULL,
  page_order     INTEGER NOT NULL,         -- the position the site gave it; tiebreak only
  last_seen_at   INTEGER NOT NULL,
  PRIMARY KEY (domain, page_id, subcommand_id),
  FOREIGN KEY (domain, page_id)       REFERENCES pages (domain, page_id),
  FOREIGN KEY (domain, subcommand_id) REFERENCES subcommands (domain, subcommand_id)
);
CREATE INDEX page_subcommands_by_subcommand ON page_subcommands (domain, subcommand_id);  -- q8, q19

CREATE TABLE aliases (
  domain         TEXT NOT NULL,
  subcommand_id  TEXT NOT NULL,
  alias          TEXT NOT NULL,            -- normalized the same way as name
  PRIMARY KEY (domain, subcommand_id, alias),
  FOREIGN KEY (domain, subcommand_id) REFERENCES subcommands (domain, subcommand_id)
);
CREATE INDEX aliases_by_alias ON aliases (domain, alias);                    -- q2, q3

CREATE TABLE contracts (
  domain              TEXT NOT NULL,
  subcommand_id       TEXT NOT NULL,
  version             INTEGER NOT NULL,
  format              INTEGER NOT NULL,    -- record format; a client names the formats it reads (q4)
  status              TEXT NOT NULL
                      CHECK (status IN ('candidate', 'verified', 'stale')),
  record              TEXT NOT NULL,       -- JSON, see shapes below
  verified_inputs     INTEGER,             -- distinct sampled inputs the replay reproduced
  verified_signed_in  INTEGER,             -- 0 or 1: the state verification ran in
  verified_at         INTEGER,
  failure_kind        TEXT,                -- 'request' | 'extraction' | 'auth' ; never 'robot'
  failure_count       INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  PRIMARY KEY (domain, subcommand_id, version),
  FOREIGN KEY (domain, subcommand_id) REFERENCES subcommands (domain, subcommand_id)
);
CREATE INDEX contracts_lookup ON contracts (domain, subcommand_id, status, version DESC);  -- q4
-- q12's invariant, enforced rather than trusted: one verified contract per
-- subcommand per signed-in state.
CREATE UNIQUE INDEX contracts_one_verified
  ON contracts (domain, subcommand_id, verified_signed_in) WHERE status = 'verified';

CREATE TABLE contract_deps (
  domain               TEXT NOT NULL,
  subcommand_id        TEXT NOT NULL,
  needs_subcommand_id  TEXT NOT NULL,
  PRIMARY KEY (domain, subcommand_id, needs_subcommand_id),
  CHECK (subcommand_id <> needs_subcommand_id)
);
CREATE INDEX contract_deps_reverse ON contract_deps (domain, needs_subcommand_id);  -- q15 cascade

CREATE TABLE blocked_domains (
  domain    TEXT PRIMARY KEY,
  reason    TEXT NOT NULL,
  added_at  INTEGER NOT NULL
);
```

Foreign keys are on in D1 by default, which is why q26 deletes in the order
it does. Cycles in `contract_deps` are rejected by the compiler before
insert; the `CHECK` only stops the one-hop case the database can see.

## The Durable Object: counters and locks

One object, named `counters`. Everything in it is exact and none of it
names a user or a query argument.

```sql
CREATE TABLE usage (
  day            TEXT NOT NULL,            -- 'YYYY-MM-DD', UTC
  domain         TEXT NOT NULL,
  subcommand_id  TEXT NOT NULL,
  via            TEXT NOT NULL CHECK (via IN ('replay', 'browser')),
  ok             INTEGER NOT NULL,         -- 0 or 1
  count          INTEGER NOT NULL DEFAULT 0,
  total_ms       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, domain, subcommand_id, via, ok)
);
CREATE INDEX usage_by_domain ON usage (domain, subcommand_id);              -- q19, q21
CREATE INDEX usage_by_day    ON usage (day, via);                           -- q22, q24

-- Running totals, so the website's three numbers (q20) are three point
-- reads and never a SUM over usage. Keys: 'installs', 'commands', 'sites_indexed'.
CREATE TABLE totals (
  key    TEXT PRIMARY KEY,
  count  INTEGER NOT NULL DEFAULT 0
);

-- Per-device cap for q17: one count per device per subcommand per ten
-- seconds. Rows expire; the device token is hashed and never stored raw.
CREATE TABLE recent (
  device_hash    TEXT NOT NULL,
  domain         TEXT NOT NULL,
  subcommand_id  TEXT NOT NULL,
  at             INTEGER NOT NULL,
  PRIMARY KEY (device_hash, domain, subcommand_id)
);

CREATE TABLE compile_locks (
  domain         TEXT NOT NULL,
  subcommand_id  TEXT NOT NULL,
  since          INTEGER NOT NULL,         -- a lock older than the TTL is free to take
  PRIMARY KEY (domain, subcommand_id)
);

-- Domains whose counts moved since the last fold (q19) or whose index
-- changed since the last rebuild (q13). The fold and the rebuild read this,
-- act, and clear it, which is the debounce.
CREATE TABLE dirty_domains (
  domain  TEXT PRIMARY KEY,
  since   INTEGER NOT NULL
);
```

`usage` grows by days times domains times subcommands. A nightly job rolls
rows older than ninety days into monthly rows, same columns with `day` set
to the first of the month, so the object stays far inside its 10 GB. If one
object's request rate ever becomes the limit, `usage` shards by domain
across objects and `totals` stays in one; nothing in the queries changes.

## Identity: how ids are derived from a page

These rules are the difference between Bob and Sarah landing on the same row
and the graph fragmenting. They are pure functions in code, versioned by
`format`, and tested on fixtures.

**`url_template`** from a URL: drop scheme, host and fragment. In the path,
replace any segment that contains a digit or is longer than 24 characters
with `{}`; and, learned per domain, any position where two observed URLs
differ in exactly that segment. `/c/mens-shoes` and `/c/womens-shoes`
become `/c/{}` on the second sighting, and the two pages merge (q29).
Keep query keys, sorted, with values dropped. Remove tracking
keys before that: `utm_*`, `ref`, `ref_`, `gclid`, `fbclid`, `qid`, `sr`,
`sprefix`, `crid`, `_encoding`, and any key the compiler later classifies
as constant noise for that domain. `/s?k=shoes&ref=nb_sb_noss` becomes
`/s?k`. `/dp/B0BQLLB61B/ref=sr_1_1` becomes `/dp/{}`.

**control signature** for one control:
- form: `form:` + method + `:` + templated action + `:` + sorted field names
- link: `link:` + templated href
- button: `button:` + page_id + `:` + normalized label

Links and forms are global to the domain because their target is their
identity: the "Cart" link in every header is one subcommand. Buttons carry
the page, because "Add to cart" on a results row and on a product page fire
different requests. Never a raw value. A form action that carries a session token is templated
by the same rule as a URL, or every visit is a new subcommand.

**`fingerprint`**: the sorted list of control signatures on the page.
Matching (q7) is by `url_template` first, then by overlap of fingerprints
against a threshold, then Jev on what is left. Exact equality is never
required.

**`page_id`**: the first 16 hex characters of sha256 of domain, url_template
and the fingerprint at first sight. Later sightings that match reuse it.

**`subcommand_id`**: the first 16 hex characters of sha256 of domain and
control signature.

**`name`**: from the control, after scrubbing. Numbers, emails, zip codes,
possessives and text after a greeting are stripped, so "Deliver to 94103"
is "deliver to" and "Sankalp's Lists" is "lists". A search-typed input is
`search`. A form takes
its submit button's label, else its single input's label or placeholder. A
link takes its text. A button takes its text. Normalized: lowercase,
punctuation stripped, whitespace collapsed to one space. Made unique per
page at declare time: on a collision the nearest heading's text is appended,
and failing that a number. `name` is what an agent types, so it is stored
with spaces, and the client matches the longest prefix of argv first.

**`args`**: from the control's shape. A form with one free text field takes
`["<query>"]`, a login form `["<email>"]`, a row-scoped control `["<n>"]`,
a bare link `[]`.

## JSON shapes

**`subcommands.control`**

```json
{"kind": "form", "selector": "form#nav-search-bar-form",
 "method": "GET", "action_template": "/s?k", "fields": ["k"], "label": "search"}
{"kind": "link", "selector": "a#nav-cart", "href_template": "/cart", "label": "cart"}
{"kind": "button", "selector": "input#add-to-cart-button", "label": "add to cart", "in_row": true}
```

**`pages.rows_map`**. How to read rows off the page this lands on. `source`
says whether the anchored response was JSON or HTML; `at` is a JSON path or
a CSS selector for the row container; `fields` map okati's contract names to
paths or selectors inside one row.

```json
{"source": "json", "at": "data.search.products",
 "fields": {"id": "tcin", "title": "item.product_description.title",
            "price": "price.current_retail", "url": "item.enrichment.buy_url"}}
```

**`contracts.record`**. This is `schemas/amazon.com/v1/*.json` generalized,
and format 1 is that file's shape. Format 2 adds `needs`, `lands_on_page_id`
and `signed_in`, and moves extraction to the page's `rows_map`.

```json
{"format": 2,
 "request": {"method": "GET", "origin": "https://www.target.com",
             "path_template": "/redsky_aggregations/v1/web/plp_search_v2",
             "query": [{"name": "keyword", "classification": "input", "from": "<query>"},
                       {"name": "visitor_id", "classification": "session", "from": "cookie:visitorId"},
                       {"name": "channel", "classification": "constant", "value": "WEB"}],
             "body": null,
             "headers": {"required": ["cookie"], "recommended": ["user-agent", "accept"]}},
 "session": {"kind": "cookie", "names": ["visitorId", "sapphire"]},
 "needs": [],
 "success": {"status": 200, "contains": "data.search.products", "not_contains": ["robot", "captcha"]},
 "fallback_on": ["status != 200", "success predicate false", "rows empty when browser had rows"],
 "lands_on_page_id": "4f1c9a2b7e3d5c60",
 "signed_in": false,
 "evidence": {"captured_at": "2026-09-17", "sampled_inputs": 3,
              "verified_from": "fresh context, separate process"}}
```

A row-scoped contract, such as cart add, carries inputs that read from the
selected row: `{"name": "tcin", "classification": "input", "from": "$row.id"}`.
A contract with `needs` names what it consumes and where the prerequisite
produces it:

```json
"needs": [{"subcommand_id": "9b2e...", "provides": "csrf",
           "from": "html:input[name=csrfToken]@value"}]
```

Cookie names only, never values. Session material lives in the account's
jar and the service's browser context, as it does today.

## KV: the cached document per domain

Key `index:<domain>`. Rebuilt by q13 and served with an ETag equal to
`version`. It holds what an agent needs to read a menu and resolve a
subcommand, and nothing that changes per run of a command.

```json
{"domain": "target.com", "version": 184, "format": 2,
 "title": "Target : Expect More. Pay Less.", "root_page_id": "a71e...",
 "pages": {
   "a71e...": {"url_template": "/", "rows": false,
     "subcommands": ["c0de...", "1f2a...", "77b0..."]},
   "4f1c...": {"url_template": "/s?searchTerm", "rows": true,
     "subcommands": ["0a9d...", "c0de..."]}},
 "subcommands": {
   "c0de...": {"name": "search", "args": ["<query>"], "description": "",
               "use_count": 4120, "requires_login": false, "status": "compiled",
               "lands_on_page_id": "4f1c..."}},
 "aliases": {"find": "c0de...", "look for": "c0de..."}}
```

Only public subcommands are in it. An account's private ones, seen by that
account alone so far, are merged in by the client from a second, per-account
document, `index:<domain>:<account>`, which the service serves only to that
account. Page subcommand lists are already in rank order, so the client
pages and searches them locally without sorting. The document holds ids and names,
not contracts; a domain with a thousand subcommands stays around a hundred
kilobytes.

Contracts come from one endpoint per run, and the answer is a bundle so a
command costs at most one fetch:

```
GET /index/<domain>/contract/<subcommand_id>?format=2&signed_in=1
-> {"contract": {version, record}, "needs": [{subcommand_id, version, record}],
    "rows_map": {page_id, version, map}}
```

The client caches each bundle under its versions. A missing contract is not
an error; it is the signal to use the browser.

## What was left simple on purpose

Signed-in is one bit, and real sessions have more dimensions: locale,
currency, a membership tier, an A/B bucket. A contract verified in one may
fail in another, and the failure threshold in q15 slows the resulting flap
without ending it. The simple answer is that a fallback to the browser is a
normal event with a normal rate, not a fault, and the rate is watched in
q24. If one domain flaps enough to matter, contracts gain a context hash
then, not now.

## State

Three small state machines, and nothing moves between them except through
the queries named.

```
subcommand:  declared --q12--> compiled --q15--> stale --q12--> compiled
contract:    candidate --q12--> verified --q15--> stale
             candidate --q12 (verification failed)--> deleted
rows_map:    none --q12--> verified --q15 (extraction failure)--> stale --q12--> verified
```

## Migrations

D1 migrations live in `service/migrations/` and run with
`wrangler d1 migrations apply`. `0001_index.sql` is the D1 block above. The
Durable Object runs its block on first construction and keeps a `schema`
key for later changes. `format` on contracts and on the KV document is how
an older client refuses newer records instead of misreading them, which is
what `schemaVersion` already does in `schemas/amazon.com/v1/`.

## What amazon.com becomes

The nine hand-written schemas are format 1 contracts, and the seed file is
a hand-written KV document. They are loaded into the index by a one-off
import rather than rewritten, so amazon.com is the first indexed site on
day one and its parsers keep running exactly as they do now. The hand-coded
readers in `okati.mjs` stay as the reference implementation the compiled
path is measured against.
