# Plan vs built - honest deviation audit (2026-09-18)

Where the implementation differs from docs/schema.md, queries.md, vision.md.
Kept in the repo so drift is visible and versioned.

## Silent deviations (dropped without flagging - the real problem)

1. **Storage: KV, not D1.** ~~Built: KV only.~~ FIXED 2026-09-18: D1 is now the
   source of truth (service/index-store.mjs, service/migrations/0001_index.sql,
   bound as env.okati_index); KV is the cache built from it, exactly as the plan
   says. All 108 existing domains migrated (108 sites, 157 subcommands, 18
   verified contracts in D1). GET serves KV and back-fills from D1 on a miss;
   PUT merges, writes D1, refreshes the KV cache.

2. **No private overlay.** Plan: subcommands carry `seen_accounts`/`visibility`;
   anything first seen behind a login stays private to that account until a
   second account produces the same signature. Built: value/label scrubbing is
   there, but the two-account visibility gate is NOT. Scrubbed content goes
   public immediately. STATUS: to build.

3. **identity.mjs half-wired.** `controlSignature`, `fingerprint`, `samePage`,
   `hashId` are written and tested but unused by the pipeline (there is no page
   model to use them). `urlTemplate`/`stripTracking`/`sameSite` ARE used.

## Architectural simplification (drifted from the graph design)

4. **No page/node graph.** Plan: index is a graph of pages (nodes) + subcommands
   (edges) with page ids and fingerprints. Built: a flat per-domain command
   document. Works for one-level search; not the menu-tree the vision described.

5. **No contract dependencies (`contract_deps`).** Contracts are standalone; the
   multi-step "needs a token from the prior page" chain is not built.

6. **No compile locks, dirty-domain debounce, or scheduled fold/sweep.**
   `use_count` is read live from the Durable Object at request time rather than
   folded into the index on a timer. Counters tables built: usage, totals,
   sites, recent, enrolments. Not built: compile_locks, dirty_domains.

## Matches the plan

The three live counters; rank-by-use with page-order tiebreak; value and label
scrubbing; the direct -> replay -> browser -> model-rescue fallback ladder;
`sameSite` cross-host protection; the seeded hand-written amazon.com reader as
the gold standard.

## Disposition

- D1: DONE.
- Private overlay: build next (privacy-relevant).
- Page graph, contract_deps, compile locks, scheduled fold: these are the
  compiler/relational phase. Decide per item whether to build or explicitly
  defer; do not let them sit as silent gaps.
