# okati vs chrome-devtools-mcp

Measured 2026-09-16, evening PT, on one MacBook Air M4 (macOS 26.6), against the
live amazon.com and one real Amazon account. Every number below came out of a
command run that night. Nothing here is projected.

**Revised the same evening.** The first version of this document reported that
okati lost the read task by 32% on time, and named the cause in "Where okati
loses": only four of nine operations had the direct HTTP path. Sankalp read
that and asked the obvious question - *"Wait a second why are we hitting
browserbase? Didn't we index the apis? Why do we need browser?"* (Slack
`1789610997.010539`). He was right, and it was not an inherent cost. All nine
operations had a measured schema and a verified HTTP contract; four of them
used it. `product`, `offers`, `reviews` and `orders` were fixed in `6773a28`
and re-measured. **The time result reverses.** Both sets of numbers are kept
below, because a benchmark that quietly restates itself is worth less than one
that shows what changed and why.

The question this answers is Sankalp's, asked in Slack thread
`1789583354.043279` on behalf of a colleague: *is okati just Chrome DevTools,
and is there a point to it existing?* His follow-up set the scorecard: "it all
boils down to haemetrics, really. Ease of use time money tokens."

## What was compared

| | |
|---|---|
| okati | client `78f230999711`, service `okati-api.sgunturi.workers.dev`, installed cold on a machine that had never seen it |
| chrome-devtools-mcp | `1.9.0`, Apache-2.0, `github.com/ChromeDevTools/chrome-devtools-mcp`, npm maintainers include `google-wombot` - verified against npm metadata and the GitHub API before installing |
| Chrome | 152.0.7977.83 |
| install command | `claude mcp add --transport stdio chrome-devtools -- npx -y chrome-devtools-mcp@latest`, exactly as supplied |

Identical tasks on both sides: cold setup, search `anker usb c cable`, identify
the first organic result, product details, offers, authenticated cart read,
order-history read, and a reversible add/remove of one test ASIN
(`B09LCJPZ1P`).

Two timing layers are kept apart on purpose:

- **Protocol-layer time** - how long the tool itself took. This is what the
  tables below report for chrome-devtools-mcp, measured by a harness
  (`bench/harness.mjs`) speaking JSON-RPC to the server over stdio.
- **End-to-end agent time** - protocol time plus one model turn per call. Every
  MCP call is its own turn; okati's CLI calls are also one turn each, but there
  are far fewer of them. The turn counts are given so the reader can apply
  whatever per-turn latency their harness actually has.

## Ease

| | okati | chrome-devtools-mcp |
|---|---|---|
| install | `curl … | sh`, **2.34 s**, 13 MB, 131 files | `npx -y chrome-devtools-mcp@latest`, 223 MB of Chrome profile cache after first use |
| local browser | none. The browser runs on the service's side | a real local Chrome: **11 processes, 2,298 MB summed RSS** for one Amazon session |
| local process | node, **peak RSS 159 MB**, exits between commands | server process persists; Chrome persists |
| concurrency | per-account browser context on the service | **one browser per user-data-dir.** A second server instance against the default profile fails: `The browser is already running for …/chrome-profile` |
| surface to learn | 9 Amazon commands, self-describing (`okati amazon.com` lists them) | **29 tools, 25,988 characters of JSON schema** loaded into context before any call |
| onboarding cost, observed | first command worked | three failed calls before the first success: `pageId` is required, and is a number, not a string |
| auth | `okati amazon.com login <email>` then `login code`, both `--password-stdin`/`--code-stdin`. Unattended login incl. TOTP: **49.5 s** (38.69 + 10.81) | no auth concept. You drive the sign-in form yourself, or sign in by hand in the Chrome it launched |
| session scope | service-owned context keyed to the okati **account**; every enrolled device shares it; `logout` moves an auth epoch that reaches the other machines | a **local** Chrome profile on one machine. `--isolated` throws it away at exit |
| default telemetry | none | `--usageStatistics` defaults **true**; `--performanceCrux` defaults **true** and sends trace URLs to Google's CrUX API |

## Time

Protocol-layer wall time. okati numbers are the whole CLI invocation including
process start.

The okati column is given twice: **before** is the build benchmarked first,
where only four operations had the direct path; **after** is `6773a28`, where
every read has one. There is no cold/warm split in the after column because
there is nothing left to warm - no session is opened, so the first call and the
fiftieth cost the same.

| task | okati before (warm) | okati **after** | okati path after | CDP cold | CDP warm | CDP calls |
|---|---|---|---|---|---|---|
| browser/session open | - | - | - | 2.51–2.72 s | - | 1 |
| search | 1.30–1.59 s | **1.46–1.75 s** | direct HTTP | 1.79 s | 1.79 s | 2 |
| product | 4.95 s | **2.26–2.57 s** | direct HTTP | - | 2.95 s | 2 |
| offers | 5.10 s | **0.80–0.98 s** | direct HTTP | - | 2.96 s | 2 |
| reviews | 2.69 s | **0.71–0.91 s** | direct HTTP | - | not measured | - |
| cart read | 1.12 s | **1.05–1.50 s** | direct HTTP | - | 1.38 s | 2 |
| orders | 13.82 s | **0.73–0.94 s** | direct HTTP | - | 0.96 s | 2 |
| cart add | 6.49 s | 6.49 s | direct HTTP | - | 7.49 s | 5 |
| cart remove | 2.88 s | 2.76 s | direct HTTP | - | 3.95 s | 5 |
| `lucky` (search + add + verify) | - | **8.26 s**, 1 call | direct HTTP | - | ~11 s, 10 calls | 10 |
| search, forced browser (`--generic`) | 7.51 s | unchanged | browser | - | - | - |

Read task (search + product + offers): okati was **3 calls / 11.35 s** and is
now **3 calls / 4.82 s**. chrome-devtools-mcp is **6 calls / 7.70 s**. The 32%
loss becomes a **37% win**, and the reason is not tuning - it is that three of
those reads stopped opening a browser they never needed.

`orders` is the clearest single case: 13.82 s through a remote browser, 0.78 s
as one authenticated GET, for identical JSON.

Field-for-field parity was checked rather than assumed. Each of the four
converted reads was run twice back to back, once direct and once with
`OKATI_DIRECT=0` forcing the browser, and the JSON diffed: **zero differing
fields, zero missing, zero extra** on all four. That is by construction - both
extractors now feed one shaper per operation - but it is the kind of claim that
has to be measured rather than reasoned about.

Mutation round trip (add then remove one ASIN), warm: okati **2 calls /
9.37 s**, chrome-devtools-mcp **10 calls / 11.44 s**.

Determinism: three consecutive okati searches returned **byte-identical**
output (3,105 bytes each, same first ASIN, same key set). Three
chrome-devtools-mcp snapshots of the same search page returned 221,055,
211,793 and 206,702 bytes - a ±3.5% drift - and every `uid` is
snapshot-scoped, so no selector learned in one snapshot survives into the next.

## Agent-first: the same task, given to a model

Sankalp set this rule while the first benchmark was running: *"I would use the
same coding agent to test both, like Claude code on Haiku, on both the agents to
benchmark. The benchmark is always agent first"* (`1789610134.648719`), and the
reason: *"Because this product is for coding agents"* (`1789610143.736179`).

The tables above measure the protocol layer and report turn counts so a reader
can apply their own per-turn latency. This section stops estimating and puts a
real model in the loop.

**Harness.** Claude Code 2.1.261, `--model haiku`, `--print --output-format
json`. `--strict-mcp-config` so each arm sees only its own tools: the okati arm
loads **no MCP server at all** and gets `Bash`; the chrome-devtools arm gets
chrome-devtools-mcp and nothing else. One prompt, byte-identical across arms
(`bench/agent/task-read.txt`): ten fields about one ASIN, spanning product,
offers and reviews, answered as a single JSON object.

**Grading.** `bench/agent/ground-truth.json`, verified independently in Chrome
DevTools by hand - title, price, `4.7 out of 5 stars`, `(33,672)`, and
`New (2) from $9.99` read straight off the rendered page - rather than taken
from okati's own output, which would have graded okati against itself.

| | okati | chrome-devtools-mcp | ratio |
|---|---|---|---|
| **fields correct** | **10 / 10** | **7 / 10** | - |
| time | **15.0 s** | 301.1 s | **20×** |
| model turns | **5** | 68 | 14× |
| cost, one task | **$0.033** | $0.601 | 18× |
| input tokens read | 57,116 | 3,115,905 | 55× |
| output tokens | 1,058 | 23,189 | 22× |

The correctness gate is the part that matters, and it failed on the axis the
whole product is about. The chrome-devtools arm got title, price, seller,
ships-from, rating and rating count right, then returned `null` for the offer
count and for both review fields, explaining in prose that *"the individual
customer reviews section does not appear to be loaded on the product page."*
That is true of the product page and beside the point: the reviews are one GET
away at `/product-reviews/{asin}`, and after 68 turns and five minutes the
agent had not gone there. It also broke the output contract - the prompt asked
for only a JSON object and it prefaced one with an apology.

Nothing in that is a defect in chrome-devtools-mcp. It is what a general
browser toolbox costs an agent on a site nobody has modelled: every fact is a
navigation plus a 200 KB snapshot to read it out of, the context fills, and the
model starts trading away sub-questions to finish. okati answered the same ten
questions in three commands because somebody already worked out which three
URLs hold them.

### `lucky`, the mutation case

Sankalp's headline test (`1789610838.764819`: *"We also have lucky! Doing that
with devtools will take a fortune"*): search, take the first organic result, add
exactly one to the cart, report what changed, then undo it.

okati does it in **one command, 8.26 s, 478 bytes**, and the response carries
its own proof - `countBefore` 2, `countAfter` 3, `subtotalBefore` 33.98,
`subtotalAfter` 43.97, and the exact undo command. The undo took 2.76 s and the
cart came back to precisely its starting state: 2 rows, $33.98, `B07ZRYKNGS`
qty 1 $14.99 and `B07MVZQXRZ` qty 1 $18.99, checked against a snapshot taken
before any of tonight's runs.

Given to Haiku as a free-form task, the okati arm took **7 turns, 29.9 s,
$0.040**, got every field right and restored the cart.

The chrome-devtools side of `lucky` is **carried over from the protocol-layer
run above - 10 calls, 11.44 s, 470,182 bytes to the model** - and is not a
fresh agent result. The mutation arm needs a signed-in Chrome; the earlier run
used a scratch profile signed in with Sankalp's credentials and destroyed
afterwards, and re-running it would mean a second sign-in on his account for a
number already measured. Said plainly here rather than blended into the table.

## Tokens

Bytes returned to the model. This is the axis where the two tools are not in
the same category.

| task | okati | chrome-devtools-mcp | ratio |
|---|---|---|---|
| search | 3,034 | 206,702 | 68× |
| product | 1,457 | 240,372 | 165× |
| offers | 662 | 3,349 (incomplete - see below) | 5× |
| cart read | 698 | 72,708 | 104× |
| orders | 337 | 35,214 | 104× |
| cart add | 546 | 319,101 | 584× |
| cart remove | 809 | 151,081 | 187× |
| **read task total** | **5,153** | **450,423** | **87×** |
| one `take_screenshot` | - | 1,140,108 (base64) | - |

The offers row is the one place the small number is the worse number.
`/gp/offer-listing/<asin>` redirects to a modal, and the snapshot caught it
before the seller rows rendered: 3,349 bytes with no per-seller data. okati's
662 bytes carried two complete offers with seller, rating, count, positive
percentage, ships-from and delivery date. Getting the same from
chrome-devtools-mcp needs a `wait_for` and a second snapshot - more calls, more
bytes, and the agent has to notice the page was incomplete in the first place.

### The fair counter-test: `evaluate_script`

An expert agent would not snapshot. It would write a selector and extract. That
is chrome-devtools-mcp's strongest play, so it was measured too.

| | bytes | time | quality |
|---|---|---|---|
| search via `evaluate_script` | **866** | 0.49 s | asin + price correct; **title came back as `"Anker"`** for all 15 rows |
| product via `evaluate_script` | 2,019 | 0.30 s | `rating` null, `shipsFrom` null, `availability` and `delivery` contaminated with inline `<script>` text |
| okati search | 3,105 | 1.44 s | same `"Anker"` title defect |
| okati product | 1,457 | 4.95 s | every field clean and typed |

Two honest readings of that table.

First, `evaluate_script` beats okati on raw bytes for search. The high-byte
comparison above is real but it is the *documented* path, not the ceiling - the
tool's own description says "Prefer taking a snapshot over taking a screenshot,"
so a snapshot is what a model reaches for by default. An agent that writes its
own Amazon selectors can be cheaper than okati on a single field set.

Second, it is cheaper because it is worse. The ad-hoc product extractor
returned two nulls and two fields full of JavaScript. okati's product schema was
built and tested against real pages, so `soldBy`, `shipsFrom`, `returns`,
`buyable`, `primeDelivery` and `delivery` come back as clean values. That
difference is the actual product: someone already did the DOM archaeology and
wrote the test.

And the `"Anker"` title defect appears on **both** sides, which is the useful
calibration: it is Amazon's search markup, not an okati parsing bug. okati
should fix it; it is a real defect in the shipped tool.

### Estimated model cost

Characters are measured; the conversion to tokens is an estimate at ~4
characters per token for a11y-tree text, and the price is Anthropic's published
list price for Claude Opus 5 input, $5.00 per million tokens.

| | chars | est. tokens | est. input cost |
|---|---|---|---|
| okati read task | 5,153 | ~1,300 | ~$0.006 |
| CDP read task, snapshot path | 450,423 | ~113,000 | ~$0.56 |
| one `take_screenshot` | 1,140,108 | ~285,000 | ~$1.43 |

Not measured, and therefore not claimed: okati's own vendor cost. Its browser
leg runs on Browserbase per session, and the account's plan and per-session
price were not read, so there is no net-savings figure here.

## Verification and error semantics

okati's mutation responses carry their own proof:

```
cart add B09LCJPZ1P →  status ok, countBefore 2, countAfter 3,
                       subtotalBefore 33.98, subtotalAfter 43.97,
                       undo: "okati amazon.com cart remove B09LCJPZ1P"
```

`ok` means the cart was re-read and agreed, not that the HTTP call returned
200 - which matters, because Amazon's cart endpoint returns a valid-looking 200
for requests it silently ignores. Exit code agrees with `ok`.

chrome-devtools-mcp's `click` returns 35 bytes and no claim about outcome. The
verification is a second navigate and a second 72 KB snapshot, and the agent
has to do the comparison itself.

One concrete hazard found in the cart snapshot: at 72,708 bytes it contains
Amazon's recommendation carousel, including buttons literally labelled
`Add to cart, Fender FCT-2 Professional Multi-Instrument Clip-On Tuner` for
products that are **not** in the cart. There are also two `Delete <title>`
buttons per row. An agent choosing a control out of that text can add or delete
the wrong item and the snapshot gives it no signal that it did. okati's cart
read returns exactly the rows in the cart.

Both mutation paths were run against the real cart with a full snapshot taken
first, and both restored it exactly: 2 rows, $33.98, `B07ZRYKNGS` qty 1 $14.99
and `B07MVZQXRZ` qty 1 $18.99.

## Where okati loses

1. **Breadth.** chrome-devtools-mcp works on every site. okati works on
   amazon.com, with 9 commands. Anything off that list is `--generic` or
   nothing.
2. **Novel-page debugging.** Network waterfalls, console, performance traces,
   Lighthouse, heap snapshots, CPU/network emulation. okati has no equivalent
   and should not grow one.
3. **Protocol-layer speed when it does open a browser.** Login, challenge
   handling, rediscovery and every fallback pay a remote round trip, and a
   forced-browser `--generic` search is 7.51 s against a local Chrome's 1.79 s.
   This is now confined to the paths that genuinely need a browser; it used to
   be the common case, which is what the first version of this document
   measured.
4. **A real extraction defect.** Search titles come back as the brand alone  - 
   `"Anker"` for all 15 rows. Chrome DevTools' own selector returns `"Anker"`
   too, so it is Amazon's markup rather than okati's parsing, but it ships
   broken and is filed.
5. **One index.** Nine operations, one site. Everything off that list is
   `--generic` or nothing, and each new site is real work: this evening's fix
   was four operations on a site already measured, and it still took a session.

## Where okati wins

1. **Context.** 87× less text for the same read task, and the gap widens on
   mutations. This is not a tuning difference; it is a different unit of work.
   Agent-first the same effect appears as **55× fewer input tokens read** over
   one task, and it is what decides the correctness result: the expensive arm
   ran out of room before it ran out of questions.
2. **Calls and turns.** 3 vs 6 on reads at the protocol layer, 2 vs 10 on a
   mutation round trip, and **5 vs 68 model turns** on the agent-first task.
3. **Verified mutations.** `ok` is re-read evidence, not an HTTP status.
4. **Determinism.** Byte-identical repeats and a fixed schema, against
   snapshot-scoped uids that are different every time.
5. **Session as a managed object.** One login, shared by every enrolled device,
   revocable everywhere from any of them. chrome-devtools-mcp's session is a
   local profile on one machine, and `--isolated` discards it.
6. **No local browser.** 159 MB of node against 2,298 MB of Chrome across 11
   processes.

## The claims, graded

| claim | verdict |
|---|---|
| "you wouldn't need an actual browser to run" | **Now true for all 9 operations**, after `6773a28`. `search`, `product`, `offers`, `reviews`, `orders`, `cart`, `cart add`, `cart remove` and `lucky` all execute over plain HTTP with no browser anywhere. What still needs one: login and MFA, explicit rediscovery, and any fallback after a direct request fails. The honest sentence is "no browser for any normal operation, and never one on your machine." Graded **Overstated** in the first version of this document, and the fix rather than the wording is what changed it. |
| "super agent friendly" | **Supported.** 87× less context, one call per operation, typed JSON, self-verifying mutations. |
| "fast" | **Supported.** Every read is 0.7–2.6 s, the read task is 4.82 s against chrome-devtools-mcp's 7.70 s, and agent-first the same task is 15 s against 301 s. The slowest thing left is login. |
| "less expensive" | **Supported on model cost, measured not estimated, and unmeasured on vendor cost.** Agent-first, one real task billed by Anthropic: **$0.033 against $0.601**. okati's Browserbase cost was not measured, and after this change a normal read does not open a Browserbase session at all, so the vendor cost of the common path is now close to zero - but "close to zero" is a claim about sessions not opened, not a bill anyone read. |

## Verdict

They are not the same product and okati has a defensible reason to exist, but
it is narrower than "a better Chrome DevTools."

chrome-devtools-mcp is a general low-level browser observability and control
toolbox. It should win breadth, novel pages, and anything that needs the
network panel or a performance trace. It is the right tool for a site nobody has
modelled yet.

okati is a protocol index that agents act through. amazon.com is the first
entry in it, not the scope - the schema database, the direct/browser boundary,
the fallback grammar and the session model are all keyed by site and none of
them know anything about Amazon. Sankalp's correction, `1789611081.692609`:
*"Okati is NOT amazon specific tool. It is for now, but the vision is we index
literally the entire internet and okati becomes the gateway for llms to interact
and do things on the browser."* The first version of this document called it an
Amazon-specific operation layer, which described tonight's index and not the
product.

What the index buys, measured rather than argued: an agent asking ten ordinary
questions about one product got all ten right in 15 seconds and 5 turns, and
the same model on a general browser toolbox got seven of ten in 5 minutes and
68 turns, because on an unindexed site every fact costs a navigation and a
200 KB snapshot. That is the whole thesis in one table, and it holds for
exactly as many sites as have been indexed.

The wedge is real and today it is one site wide. The first version of this
document said it "stays real only if the direct path covers more than four
operations and the extraction defects get fixed." Half of that is now done:
all nine operations have the direct path. The search-title defect is not.

## Reproducing

Artifacts live in `bench/` in this repo: the JSON-RPC harness, the step plans,
the per-call metrics, and the raw okati responses. `bench/agent/` holds the
agent-first half - both prompts byte-for-byte, the two MCP configs that isolate
the arms, the independently verified ground truth, and Claude Code's own JSON
result for each run including its token and cost accounting.

The captured a11y snapshots are not committed, and neither are okati's
responses for the authenticated cart and order reads: they contain a real
account's contents. Everything that could be committed without that, was.
