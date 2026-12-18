# The queries

Written 2026-09-17. `vision.md` says what okati is; this file lists every
question the store has to answer, as SQL, so `schema.md` can be derived from
them rather than guessed. The list was written once, then inspected query by
query for what would break, and the fixes are folded in below rather than
listed separately.

Every query except the public totals is scoped to one domain. That is
deliberate: it is what lets the index shard by domain later without
rewriting a query.

## Tables the queries assume

```
sites            (domain, title, root_page_id, first_seen, indexed_at)
pages            (domain, page_id, url_template, fingerprint, rows_map, rows_map_version,
                  rows_map_status, seen_count, last_seen_at)
subcommands      (domain, subcommand_id, name, description, args, scope, control,
                  lands_on_page_id, requires_login, use_count, status, seen_accounts,
                  visibility, updated_at)
page_subcommands (domain, page_id, subcommand_id, page_order, last_seen_at)
aliases          (domain, subcommand_id, alias)
contracts        (domain, subcommand_id, version, format, status, record, verified_inputs,
                  verified_signed_in, verified_at, failure_kind, failure_count, created_at)
contract_deps    (domain, subcommand_id, needs_subcommand_id)
blocked_domains  (domain, reason, added_at)
```

In the Durable Object, not D1:

```
usage            (day, domain, subcommand_id, via, ok, count, total_ms)
installs         (count)
sites_indexed    (count)
compile_locks    (domain, subcommand_id, since)
```

Notes on the shapes:

- A subcommand is per domain, not per page. A nav link such as "Cart"
  appears on every page of a site; it is one subcommand with one contract,
  and `page_subcommands` records which pages show it and in what order.
- `page_order` is the position the site itself gave the control. It is the
  tiebreak, never the rank.
- `status` on subcommands is `declared`, `compiled` or `stale`. On contracts
  it is `candidate`, `verified` or `stale`.
- `fingerprint` and `control` are computed from templated URLs and field
  names, never raw values, or a session token in a form action makes every
  visit a new subcommand.
- Links and forms are identified by their templated target, so the "Cart"
  link in every header is one subcommand. Buttons are identified by page
  and label, because "Add to cart" on a results row and on a product page
  fire different requests.
- `visibility` is `private` until `seen_accounts` reaches 2, then `public`.
  `seen_accounts` is a count capped at 2, never a list of who. Only public
  subcommands enter the shared document or the website. Query 1 run for one
  account also includes that account's private ones.
- `url_template` has tracking parameters stripped, or amazon's `ref=`
  variants make a page each.

## A. Run by the CLI on every command

These are answered from the cached per-domain document, not by hitting D1,
but they are these queries. The document holds pages, subcommands, aliases
and ranks. It does not hold contracts; those are fetched one at a time by
query 4 when a subcommand is actually run, and cached locally by version.
Otherwise a domain with a thousand subcommands is a megabyte that every
client re-downloads each time a count changes.

**1. List the subcommands on a page, ranked, paginated.** For
`okati <domain>` and for `next` after every command. Page size is a client
default such as 20; the response says how many more exist and how to see
them. There is no fixed cap.

```sql
SELECT s.name, s.args, s.description, s.use_count, s.requires_login
FROM page_subcommands ps
JOIN subcommands s ON s.domain = ps.domain AND s.subcommand_id = ps.subcommand_id
WHERE ps.domain = ? AND ps.page_id = ?
ORDER BY s.use_count DESC, ps.page_order ASC
LIMIT ? OFFSET ?;
```

**2. Search subcommands on a domain by name, alias or description.** For
`okati <domain> --find <word>`.

```sql
SELECT DISTINCT s.name, s.args, s.description, s.use_count
FROM subcommands s
LEFT JOIN aliases a ON a.domain = s.domain AND a.subcommand_id = s.subcommand_id
WHERE s.domain = ? AND (s.name LIKE ? OR a.alias LIKE ? OR s.description LIKE ?)
ORDER BY s.use_count DESC
LIMIT ? OFFSET ?;
```

**3. Resolve what the agent typed to one subcommand on the page it is on.**
The client tries the longest prefix of argv as the name first, so
`cart add 2` resolves `cart add` before `cart`. Names are made unique per
page at declare time; if two still match, the higher `use_count` wins.

```sql
SELECT s.subcommand_id, s.args, s.scope, s.control, s.lands_on_page_id, s.status, s.requires_login
FROM page_subcommands ps
JOIN subcommands s ON s.domain = ps.domain AND s.subcommand_id = ps.subcommand_id
LEFT JOIN aliases a ON a.domain = s.domain AND a.subcommand_id = s.subcommand_id
WHERE ps.domain = ? AND ps.page_id = ? AND (s.name = ? OR a.alias = ?)
ORDER BY s.use_count DESC
LIMIT 1;
```

**4. Fetch the verified contract for a subcommand.** An empty result means
run it in the browser. The client sends the formats it can read, and the
signed-in state it is in, because a contract verified signed out can be
wrong signed in.

```sql
SELECT version, record
FROM contracts
WHERE domain = ? AND subcommand_id = ? AND status = 'verified'
  AND format IN (?) AND verified_signed_in = ?
ORDER BY version DESC
LIMIT 1;
```

**5. Fetch the contracts this one depends on.** For example the cart page
that produces a CSRF token the cart-add request carries. The compiler
rejects cycles at write time, so this does not recurse unboundedly.

```sql
SELECT c.subcommand_id, c.version, c.record
FROM contract_deps d
JOIN contracts c ON c.domain = d.domain AND c.subcommand_id = d.needs_subcommand_id
WHERE d.domain = ? AND d.subcommand_id = ? AND c.status = 'verified';
```

**6. Fetch how to read the page a subcommand lands on.**

```sql
SELECT rows_map, rows_map_version
FROM pages
WHERE domain = ? AND page_id = ? AND rows_map_status = 'verified';
```

## B. Run by the learner after the agent already has its answer

**7. Is this page already known.** Candidates are matched on the URL
template only. Code compares fingerprints by overlap against a threshold,
and Jev judges the residue, because an exact fingerprint match fragments
the graph the first time an A/B test adds a button.

```sql
SELECT page_id, fingerprint
FROM pages
WHERE domain = ? AND url_template = ?;
```

**8. Is this control already a subcommand on this domain, and is it already
on this page.**

```sql
SELECT s.subcommand_id, s.status, ps.page_id IS NOT NULL AS on_this_page
FROM subcommands s
LEFT JOIN page_subcommands ps ON ps.domain = s.domain AND ps.subcommand_id = s.subcommand_id AND ps.page_id = ?
WHERE s.domain = ? AND s.subcommand_id = ?;
```

**9. Record a page and every control on it, in the order the site presented
them.** Names and paths are scrubbed before this runs: numbers, emails, zip
codes, possessives and greeting text are stripped from labels, and a path
segment is a parameter as soon as two observations differ only there.
Seeing a page again bumps its counts; seeing a control again bumps
`last_seen_at`. A control seen by a second account becomes public. A
control unseen across the last several observations of its page is retired
from that page by the fold in query 19.

```sql
INSERT INTO pages (domain, page_id, url_template, fingerprint, seen_count, last_seen_at)
VALUES (?, ?, ?, ?, 1, ?)
ON CONFLICT (domain, page_id) DO UPDATE SET seen_count = seen_count + 1, last_seen_at = excluded.last_seen_at;

INSERT INTO subcommands (domain, subcommand_id, name, description, args, scope, control, status, use_count,
                         seen_accounts, visibility, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, 'declared', 0, 1, 'private', ?)
ON CONFLICT (domain, subcommand_id) DO UPDATE
  SET seen_accounts = MIN(2, seen_accounts + ?),     -- 1 if this account had not seen it, else 0
      visibility = CASE WHEN MIN(2, seen_accounts + ?) >= 2 THEN 'public' ELSE visibility END;

INSERT INTO page_subcommands (domain, page_id, subcommand_id, page_order, last_seen_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT (domain, page_id, subcommand_id) DO UPDATE SET page_order = excluded.page_order, last_seen_at = excluded.last_seen_at;
```

**10. Record where a subcommand lands and whether it needed a login.** A
browser run is ground truth, so it always overwrites.

```sql
UPDATE subcommands SET lands_on_page_id = ?, requires_login = ?, updated_at = ?
WHERE domain = ? AND subcommand_id = ?;
```

**11. Take the compile lock, then store a compiled contract as a candidate.**
The lock lives in the Durable Object with a TTL, so two agents diverging on
the same new subcommand in the same minute do not launch two compiles.

```sql
-- Durable Object
INSERT INTO compile_locks (domain, subcommand_id, since) VALUES (?, ?, ?)
ON CONFLICT DO NOTHING;   -- zero rows changed means someone else holds it

-- D1
INSERT INTO contracts (domain, subcommand_id, version, format, status, record, created_at)
VALUES (?, ?, (SELECT COALESCE(MAX(version), 0) + 1 FROM contracts WHERE domain = ? AND subcommand_id = ?),
        ?, 'candidate', ?, ?);
INSERT INTO contract_deps (domain, subcommand_id, needs_subcommand_id) VALUES (?, ?, ?);
```

**12. After replay verification passes, promote the candidate and retire the
previous verified contract. One transaction.** If verification fails, the
candidate is deleted instead and the browser keeps covering. A compile can
also re-version the landing page's `rows_map`, because a row-scoped
subcommand compiled later often needs a row field, such as an offer id,
that the first rows map never captured.

```sql
UPDATE contracts SET status = 'stale'
WHERE domain = ? AND subcommand_id = ? AND status = 'verified';
UPDATE contracts SET status = 'verified', verified_inputs = ?, verified_signed_in = ?, verified_at = ?
WHERE domain = ? AND subcommand_id = ? AND version = ?;
UPDATE subcommands SET status = 'compiled', updated_at = ?
WHERE domain = ? AND subcommand_id = ?;
UPDATE pages SET rows_map = ?, rows_map_version = rows_map_version + 1, rows_map_status = 'verified'
WHERE domain = ? AND page_id = ?;
UPDATE sites SET indexed_at = COALESCE(indexed_at, ?) WHERE domain = ?;
-- and, in the Durable Object, if indexed_at was null before this:
UPDATE sites_indexed SET count = count + 1;
DELETE FROM compile_locks WHERE domain = ? AND subcommand_id = ?;
```

**13. Rebuild the domain's cached document.** Not SQL; a job that runs
queries 1, 2 and 6 across the whole domain and writes one JSON to KV with a
new version. Debounced per domain, because a popular site on launch day
changes every few seconds.

**14. Record an alias.** When an agent's words matched no subcommand and
Stagehand performed them, the phrase becomes an alias of whatever got
compiled, so the next agent that says it the same way resolves without a
browser.

```sql
INSERT INTO aliases (domain, subcommand_id, alias) VALUES (?, ?, ?)
ON CONFLICT DO NOTHING;
```

## C. Run when a replay failed and the browser took over

**15. Count the failure, and only then decide whether it is stale.** One
robot check or one rate limit must not stale a good contract and push every
user into the browser. A robot check is never a contract failure. A
contract goes stale when the browser run that followed succeeded and the
recompiled record differs, or when failures inside a window pass a
threshold. Staleness cascades to anything that depends on it.

```sql
UPDATE contracts SET failure_kind = ?, failure_count = failure_count + 1
WHERE domain = ? AND subcommand_id = ? AND status = 'verified';

-- when the rule above says stale:
UPDATE contracts SET status = 'stale'
WHERE domain = ? AND status = 'verified'
  AND (subcommand_id = ? OR subcommand_id IN
       (SELECT subcommand_id FROM contract_deps WHERE domain = ? AND needs_subcommand_id = ?));
UPDATE subcommands SET status = 'stale', updated_at = ?
WHERE domain = ? AND status = 'compiled'
  AND subcommand_id NOT IN (SELECT subcommand_id FROM contracts WHERE domain = ? AND status = 'verified');
-- when the failure was extraction rather than the request:
UPDATE pages SET rows_map_status = 'stale' WHERE domain = ? AND page_id = ?;
```

**16. What to recompile first on a domain.**

```sql
SELECT subcommand_id, use_count
FROM subcommands
WHERE domain = ? AND status = 'stale'
ORDER BY use_count DESC;
```

## D. Counting, in the Durable Object, on every command

Never a user id, never a query argument. Domain, subcommand, which path ran
it, whether it succeeded, how long it took.

**17. Count a command run.** Counted at most once per device per subcommand
per ten seconds, so one for-loop cannot spin the public number. The cap is
enforced in the Durable Object from the device token, which is never
stored.

```sql
INSERT INTO usage (day, domain, subcommand_id, via, ok, count, total_ms)
VALUES (?, ?, ?, ?, ?, 1, ?)
ON CONFLICT (day, domain, subcommand_id, via, ok)
DO UPDATE SET count = count + 1, total_ms = total_ms + excluded.total_ms;
```

**18. Count an install.** Fired once, on the first successful command from a
new device. An npm download is not an install.

```sql
UPDATE installs SET count = count + 1;
```

**19. Fold counts into the index on a timer.** Every minute, for domains
whose counts moved: copy totals into `use_count`, retire page controls
unseen for too long, then run query 13 for those domains.

```sql
-- Durable Object
SELECT domain, subcommand_id, SUM(count) AS uses FROM usage WHERE domain IN (?) GROUP BY domain, subcommand_id;
-- D1
UPDATE subcommands SET use_count = ? WHERE domain = ? AND subcommand_id = ?;
DELETE FROM page_subcommands WHERE domain = ? AND last_seen_at < ?
  AND page_id IN (SELECT page_id FROM pages WHERE domain = ? AND last_seen_at > ?);
```

## E. Run by the website, no login

Cached for a few seconds at the edge. On launch day these are read
thousands of times an hour.

**20. The three numbers.**

```sql
SELECT count FROM installs;
SELECT SUM(count) FROM usage;
SELECT count FROM sites_indexed;
```

**21. Every subcommand on a site with its live count and latency by path.**
Collected from day one, published nowhere. This is the stat that says which
sites are doing well, and it is read by the operator (section F), not by the
website. The website shows the three totals in query 20 only.

```sql
SELECT subcommand_id, via, SUM(count) AS uses, SUM(total_ms) / SUM(count) AS avg_ms
FROM usage
WHERE domain = ?
GROUP BY subcommand_id, via
ORDER BY uses DESC;
```

**22. Growth by day.** Commands from the Durable Object; sites and
subcommands from D1.

```sql
SELECT day, SUM(count) FROM usage GROUP BY day;
SELECT date(indexed_at / 1000, 'unixepoch') AS day, COUNT(*) FROM sites WHERE indexed_at IS NOT NULL GROUP BY day;
SELECT date(verified_at / 1000, 'unixepoch') AS day, COUNT(*) FROM contracts WHERE status = 'verified' GROUP BY day;
```

## F. Run by whoever operates it

**23. Everything known about a domain, with statuses**, to see why a command
went to the browser.

```sql
SELECT p.page_id, p.url_template, p.rows_map_status, s.name, s.status AS subcommand_status,
       c.version, c.status AS contract_status, c.failure_kind, c.failure_count
FROM pages p
JOIN page_subcommands ps ON ps.domain = p.domain AND ps.page_id = p.page_id
JOIN subcommands s ON s.domain = ps.domain AND s.subcommand_id = ps.subcommand_id
LEFT JOIN contracts c ON c.domain = s.domain AND c.subcommand_id = s.subcommand_id AND c.status = 'verified'
WHERE p.domain = ?
ORDER BY p.page_id, ps.page_order;
```

**24. Subcommands falling back to the browser most, today.**

```sql
SELECT domain, subcommand_id, SUM(count) AS fallbacks
FROM usage
WHERE via = 'browser' AND day = ?
GROUP BY domain, subcommand_id
ORDER BY fallbacks DESC;
```

**25. Every version of one subcommand's contract.**

```sql
SELECT version, format, status, verified_inputs, verified_signed_in, verified_at, failure_kind, failure_count, created_at
FROM contracts
WHERE domain = ? AND subcommand_id = ?
ORDER BY version;
```

**26. Block a domain, and remove everything about it.** A site owner asks to
be removed, or a class of domain should never be learned. Checked before
any learning starts. This is a launch-week need.

```sql
INSERT INTO blocked_domains (domain, reason, added_at) VALUES (?, ?, ?);
SELECT 1 FROM blocked_domains WHERE domain = ?;
DELETE FROM contract_deps WHERE domain = ?;
DELETE FROM contracts WHERE domain = ?;
DELETE FROM aliases WHERE domain = ?;
DELETE FROM page_subcommands WHERE domain = ?;
DELETE FROM subcommands WHERE domain = ?;
DELETE FROM pages WHERE domain = ?;
DELETE FROM sites WHERE domain = ?;
```

**29. Merge two pages, or rename a subcommand.** A URL template learned
later can show that two pages are one, and a redesign can relabel a control
so it hashes to a new subcommand while its contract still matches the new
capture. Both need a merge that keeps the counts, aliases and contracts of
the survivor.

```sql
UPDATE page_subcommands SET page_id = ? WHERE domain = ? AND page_id = ?;
UPDATE subcommands SET lands_on_page_id = ? WHERE domain = ? AND lands_on_page_id = ?;
DELETE FROM pages WHERE domain = ? AND page_id = ?;

UPDATE subcommands SET name = ?, control = ?, updated_at = ? WHERE domain = ? AND subcommand_id = ?;
INSERT INTO aliases (domain, subcommand_id, alias) VALUES (?, ?, ?) ON CONFLICT DO NOTHING;  -- the old name
```

## G. Later, not now

**27. A private overlay for one account**: its own pages and subcommands on
a domain, layered over the public graph. The tables above gain an
`account_id` column that is null for the public graph; every query in
section A adds `AND (account_id IS NULL OR account_id = ?)`.

**28. Export everything verified for a domain as one document.** Query 23
without the failure columns, plus the records.

## What the list decides

Three workloads, three stores, nothing shared:

- Section A is a document read. One small JSON per domain in KV, fetched
  with an ETag, plus contracts one at a time. A domain the client already
  has costs zero calls.
- Sections B, C and F are relational, transactional and scoped to one
  domain. D1.
- Sections D and E are counters at the highest write rate in the system.
  One Durable Object with SQLite storage, read by the website directly.

Per-domain counts are harvested from day one and not published. Decided
2026-09-18.
