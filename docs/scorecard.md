# okati scorecard

The four metrics Sankalp measures, plus acceptance and honesty, tracked as we
iterate. Lower is better on all four. Rule: if acceptance is failing or the
numbers look bad, that is a signal to fix the tests or the product. Iterate to
100%. Updated as benchmarks run; numbers are dated.

## The four metrics (from the Amazon benchmark PDF)

1. Agent turns
2. Wall-clock seconds
3. Model cost (USD)
4. Input tokens (cached reads dominate)

Plus quality: did the task succeed with correct data, and did the agent avoid
going in circles.

## okati vs chrome-devtools-mcp, same Haiku agent (2026-09-18)

| task | turns o/cdp | wall o/cdp | cost o/cdp | input tok o/cdp | winner |
|---|---|---|---|---|---|
| amazon fields (10) | 9 / 43 | 67s / 184s | $0.05 / $0.46 | 225K / 2.58M | okati 9-11x |
| wikipedia | 9 / 3 | 56s / 14s | ~tie | 243K / 71K | cdp |
| npm | 8 / 3 | 55s / 12s | ~tie | 201K / 71K | cdp |

Honest read: okati is decisively better where it has a compiled/structured
reader (amazon). On generic sites the agent takes more okati turns and pays
discovery overhead, so CDP wins per one-shot task. Replay (2nd use, no browser)
is what should flip this; the one-shot agent benchmark does not capture it.

## Acceptance across a 10-task set, three model families

Before the last rung (2026-09-18 early): Claude 4/10, gpt-4o 5/10, gpt-4o-mini
4/10. No model looped. Failures were okati coverage, not agent confusion.

After the last rung (model-driven browser rescue) and honesty gates, MEASURED
across both OpenAI models (2026-09-18, post-rung): gpt-4o 7/10, gpt-4o-mini
8/10, zero loops. Up from 4-5/10 pre-rung. All failures are honest giveups.

Per-site (spot-check):

| site | status |
|---|---|
| wikipedia, pubmed, scholar | pass (replay) |
| amazon | pass (hand-compiled reader) |
| github | pass via rescue (real repos) |
| imdb | pass via rescue (Dune films) |
| pypi | pass via rescue (requests + 14) |
| npm | relevant but not canonical (adjacent packages) |
| stackoverflow, reddit | honest fail: Cloudflare wall not cleared on Basic Stealth |

~7/10 clean, 1 partial, 2 honest failures. No more lies: where okati cannot,
it returns ok:false, never homepage chrome as results.

Confirmed after the KV delete-quota fix (2026-09-18): gpt-4o 7/10, gpt-4o-mini
7/10, no looping. Acceptance is stable at ~7/10; the marginal sites (reddit's
Cloudflare wall, imdb/pypi) flip run to run because the rescue is stochastic.

## Launch-critical bug the loop caught (2026-09-18)

A day of heavy browser-session testing exhausted Cloudflare KV's daily delete()
quota. After that, every browser-session create threw a swallowed 500, breaking
the rescue and dropping acceptance from 7-8/10 to 4/10 with agents looping.
Root cause: the session flow deleted a stale `sess:` key on every reuse-miss.
Fix: removed that redundant delete (create overwrites the key) and gave sess:
keys a TTL to self-expire. Session creation restored; github/imdb/pypi rescue
again. Lesson: never delete in a per-command path; expire via TTL. This would
have broken the product under launch load.

## Load (2026-09-18)

Service read paths: 200s at up to 542 req/s, p95 < 350ms. Counter write path
(Durable Object): 400 concurrent writes, 406 req/s, zero errors, per-device cap
kept the public number honest. Survives a launch spike.

## Open signals to iterate (the not-100%-yet list)

1. GOLD-STANDARD GAP. The generic path returns titles/urls, not the structured
   fields the hand-written amazon reader gives (price, rating, delivery). The
   litmus test -- generic reaches or beats the hand compile with no hand code --
   is NOT passed. This is the main climb.
2. LEARNING FROM RESCUE. A rescued command re-runs the browser + model every
   time; it does not yet compile a contract to replay. Slow and costly until it
   does.
3. CLOUDFLARE / BOT WALLS. stackoverflow, reddit: Browserbase Basic Stealth does
   not clear the interstitial. Measure whether CDP also fails (level field) and
   whether a plan/stealth upgrade clears it.
4. EXTRACTION QUALITY. npm returns adjacent packages, not the canonical match.
   Relevant, so not a lie, but not best.
5. DETAIL ACCESS (agent feedback, every model asked for this). After a search,
   agents want to open a result to get the full page / fields ("inability to
   directly access detailed sections / product details"). amazon has `product
   <asin>`; the generic path has no `open <n>` / detail command. Highest-signal
   feature gap from the versioned feedback log (bench/feedback/).

## Compiler quality reached the gold standard (2026-09-18, late)

Quality is the leading metric, and it jumped. The generic compiler now matches
the hand Amazon reader with no handcrafted selectors:

| fixture (offline, zero cost) | rows | quality |
|---|---|---|
| amazon-search (gold diff) | 15/15 organic | fields 99% (title/price/rating/reviews 15/15, was 11/12), sponsored+urls clean |
| shop-results | 4 | 4/4 titled + priced, was/rating/reviews present |
| generic-results | 8 | 8/8 titled + priced |

This is the field score climbing 36% -> 99% on Amazon while the two non-Amazon
fixtures stay perfect, so the win is generic, not overfit. See docs/gold-standard.md.

## Cost guardrails, before more live runs (2026-09-18, late)

The old Browserbase account ran 5 GB of proxy bandwidth (502% of the 1 GB free
tier) = ~$49 overage. Proxy bandwidth is the one billable metric and is spent
only when proxies are on. Guardrails now in and deployed:

- Proxies OFF by default; only bot-walled sites get residential IPs.
- image/media/font aborted on every browser page (okati reads DOM + JSON).
- Browser sessions released on exit unless a sign-in is parked.

Consequence for this scorecard: live four-metric runs (turns / wall / cost /
tokens vs chrome-devtools-mcp) are paused until the new "Okati 2 Proton" creds
are set on the service, so no run spends against the old account. Offline
compiler/acceptance iteration continues at zero browser and proxy cost. When the
new creds are live, resume the cross-site four-metric table above with the
guardrails on, and expect proxy bandwidth per run to drop sharply.

## Live verification on the new account + guardrails (2026-09-18, late)

First live command after switching the service to "Okati 2 Proton" and deploying
the proxy guardrail: `okati amazon.com search "usb c hub"`.

| metric | value |
|---|---|
| via | replay (direct HTTP, no browser) |
| wall-clock | 2.7 s |
| Browserbase cost | 0 (no session; direct path) |
| model cost / tokens | 0 (no agent; deterministic reader) |
| quality | 15/15 results, full fields, 4 sponsored dropped, ok:true |

Confirms the full client -> service -> D1 index -> reader path is healthy on the
new account. The full agent four-metric run (turns/wall/cost/tokens vs
chrome-devtools-mcp) is the next step and spends real LLM + browser budget, so it
is run deliberately, not on every idle tick.

## Fresh four-metric run on the new deploy (2026-09-18, Haiku agent)

okati arm re-measured with the compiler + guardrails live on "Okati 2 Proton".
chrome-devtools (cdp) column is the prior baseline (not re-run, to save budget).
All three okati answers correct, no loops, no errors. Total probe cost ~$0.11.

| task | turns o/cdp | wall o/cdp | cost o/cdp | input tok o/cdp | quality |
|---|---|---|---|---|---|
| amazon read (10 fields) | 5 / 43 | 19s / 184s | $0.033 / $0.46 | 98K / 2.58M | okati correct, 14x cheaper, 26x fewer tokens |
| wikipedia | 3 / 3 | 10s / 14s | $0.031 / ~tie | 71K / 71K | tie->okati; was 9/56s/243K (a clear regression fixed) |
| npm (express) | 7 / 3 | 61s / 12s | $0.045 / ~tie | 176K / 71K | okati now returns the CANONICAL express (was adjacent); cdp still faster |

Read: the two paths where okati has a compiled/replay reader (amazon, wikipedia)
now match or crush cdp on all four metrics. Wikipedia in particular went from a
regression (9 turns) to a one-shot (3 turns) because the replay returns a clean
page summary the agent answers directly. npm is the remaining gap: it falls to
the browser-rescue path (61s), correct but slow and token-heavy. Closing npm
means compiling a replay contract for its search, which is the next iteration.

## Cross-model: Grok 4.6 driving okati (2026-09-18)

Ran the Wikipedia task on Grok 4.6 (cursor-grok-4.6-high via cursor-agent) with
the same okati primer. cursor-agent reports duration and tokens, not turns/cost.

| task | model | wall | input tokens | quality |
|---|---|---|---|---|
| wikipedia | Grok 4.6 | 152.7s | ~543K (95K in + 448K cache-read) | correct (nobelYear 1921) but slow/meandering |
| wikipedia | Haiku (ref) | 10s | 71K | correct, one-shot |

Grok reached the right answer but spent ~15x the wall and ~7x the tokens of the
Haiku run, and its narrative said okati "returned article links, not a summary"
for Wikipedia. Direct check: `okati en.wikipedia.org search "Albert Einstein"`
does return kind:page with a summary, so this is not a hard bug -- but a capable
model still found the "search returns a page with summary+sections+links" shape
non-obvious and burned turns confirming the content. Agent-first signal: the
page response may bury the answer. Grok's own 3 improvements logged in
bench/feedback/.

## Root cause of the npm gap (2026-09-18 diagnosis)

npm never gets faster on repeat use. Why, precisely:

1. **A false-positive form contract.** npmjs.com stored a *verified* contract:
   `GET https://www.npmjs.com/search?q=...` (source: form). But that page is a
   client-rendered React app -- an HTTP replay of that URL returns an empty
   shell with zero result rows. So replay fails on every call and falls back to
   the browser. The contract "verified" but cannot actually replay over HTTP.
2. **JSON endpoint never captured.** `endpoints seen: []` for npmjs.com. The
   results come from a JSON API (registry.npmjs.org/-/v1/search anchors cleanly
   -- confirmed: okati's findRowsInJson maps `objects[] -> package.name` and
   returns express first). But the browser-rescue runs did not record that XHR,
   so no JSON contract was ever built.
3. **Browser ranking is off too**: the live browser scrape returns
   `@opentelemetry/instrumentation-express` before `express` itself.

Fix (the highest-leverage reliability + four-metric win, deferred to a careful
change): the browser path must (a) record JSON XHR endpoints even on the
rescue/fallback path, (b) prefer a JSON-anchored contract over a form contract
when the site is client-rendered, and (c) treat a "verified" form contract
whose HTTP replay yields zero rows as invalid, re-learning instead of silently
paying the browser cost forever. This is the JSON-anchor gap the plan calls the
biggest one; the anchor code works, the capture-and-prefer wiring does not.

## Reliability sweep: does it work, or fail honestly? (2026-09-18)

Live okati across varied sites. The launch-critical property is the honesty
contract: correct data, or ok:false -- never fake success.

| site | ok | via | wall | result |
|---|---|---|---|---|
| en.wikipedia.org (Ada Lovelace) | true | replay | 1.1s | correct article |
| pypi.org (requests) | true | browser | 18.3s | correct ("requests" first) |
| news.ycombinator.com (rust) | true | browser | 4.9s | relevant top story |
| stackoverflow.com (python) | FALSE | browser | 42.7s | honest fail: not_available (Cloudflare wall) |
| github.com (kubernetes) | true | browser | 50.0s | correct (kubernetes/kubernetes first) |
| developer.mozilla.org (fetch) | FALSE | browser | 99.5s | honest fail: not_available (slow give-up -- a miss) |

6/6 honest: four correct (wikipedia, pypi, hn, github), two clean ok:false (stackoverflow CF wall, mdn miss). Zero fabricated results. The
"never lies" contract held. Gaps observed: browser-path successes are slow
(pypi 18s), and an honest failure is very slow (stackoverflow 42.7s of retries
before giving up). Next: (1) speed up / cap the honest-fail path so a blocked
site fails fast, (2) improve browser-scrape ranking. github + mdn pending.

## Breadth + learning network-effect sweep (2026-09-18)

| site | ok | via | wall | note |
|---|---|---|---|---|
| imdb.com (Dune) | FALSE | browser | 43.1s | honest fail (a miss; slow) |
| arxiv.org (transformers) | true | browser | 18.9s | correct-ish (recent papers) |
| goodreads.com (Dune) | true | browser | 21.0s | correct (Dune books) |
| reddit.com (rust) | FALSE | browser | 4.5s | honest fail, fast (CF wall) |
| crates.io (serde) run 1 | true | browser | 11.3s | correct ("serde" #1) |
| crates.io (serde) run 2 | true | browser | 11.5s | correct, but STILL browser -- no faster replay |

Honesty contract held again (6/6: 4 correct, 2 clean ok:false). The important
finding is the LEARNING NETWORK EFFECT: crates.io's second run was NOT faster --
it went to the browser both times, same as npm. Server-rendered sites (amazon,
wikipedia) compile a fast no-browser replay; **client-rendered SPAs do not, so
they pay the browser cost on every call.** That is the real limit of "learning."

The fix is generic and high-value: many SPAs (crates.io: /api/v1/crates?q=,
which okati's JSON anchor already parses) call a JSON API over XHR. The learn
path must reliably capture that XHR and compile a JSON replay contract, so the
second run is a plain fast HTTP GET. npm is the exception (SSR, no clean XHR) and
stays honestly browser-bound. This is the top reliability lever (rubric dim 2).

## Logged-in benchmark: Amazon, fully automated (2026-09-18)

First real authenticated run (approved credential "Amazon US (Tutanota)",
password + TOTP from KeePass, no human in the loop).

| step | ok | via | wall | note |
|---|---|---|---|---|
| login (email + password) | true | browser | 39.7s | parked at authenticator-app code screen |
| login code (TOTP) | true | browser | 9.5s | signed in |
| login status | signedIn=true | browser | 5.8s | reached order-history (a login-required page) |
| orders (member content) | true | replay | 0.5s | count 0 (account genuinely empty); served no-browser via the warmed cookie jar |

Proves the logged-in thesis end to end: okati logs into a real account with
password + TOTP, confirms the session, and then serves member-only content over
the FAST replay path (the login warms a cookie jar; subsequent authed reads need
no browser). Passkey accounts remain the wall; password+TOTP works. The Tutanota
account has no orders, so count 0 is correct, not an extraction miss.

## Ranking validation on real sites (2026-09-18)

| site | query | via | first result | verdict |
|---|---|---|---|---|
| pypi.org | flask | browser | "Flask" | ranking WORKS (canonical #1) |
| goodreads.com | Dune | replay 1.4s | "Chapterhouse: Dune (#6)" | non-canonical (see below) |
| arxiv.org | attention is all you need | browser | "...(to Avoid Spurious Oscillations)" | non-canonical |

Ranking helps when the best result is in the scraped pool (pypi). Two remaining
limiters, both queued (not ranking bugs):
1. Extraction-pool completeness -- if the extractor's chosen cluster omits the
   single best result, ranking can't surface it (same class as npm).
2. The JSON-replay path is unranked -- goodreads came via a fast JSON contract,
   and extractFromJson does not apply the query ranking that extractRows (HTML)
   does. Fix: thread the query into extractFromJson and rank there too.
Bonus finding: goodreads compiled a fast 1.4s replay -- the learning network
effect works on server-rendered sites.

## Breadth sweep chunk 1: retail slice of the approved list (2026-09-18)

11 sites (the automated 10-min cap ended the run; chunk 2 queued). Proxy-listed
sites excluded to protect the metered 1 GB budget.

| site | ok | via | wall | result |
|---|---|---|---|---|
| amazon.com (gift) | true | replay | 2s | Amazon eGift Card |
| converse.com (jacket) | true | browser | 46s | Retro Track Jacket |
| bonobos.com (jacket) | true | browser | 46s | Mercer Jacket |
| swarovski.com (gift) | true | browser | 21s | Gift Ideas |
| perfumania.com (jacket) | true | browser | 45s | "Clearance sale" -- SUSPECT: nav chrome passed as a result |
| uniqlo, patagonia, therealreal, stitchfix, temu, blurb | FALSE | browser | 8-44s | honest not_available |

5/11 succeed, 6/11 honest fails. Read: the retail web is bot-wall heavy (Akamai
class), and an UNPROXIED browser cannot get in; that is the deliberate cost
trade-off (proxies are off by default). Real gaps: (1) a relevance false
positive (perfumania) -- the honesty gate let irrelevant chrome through as
ok:true; must tighten so an off-query first row fails honestly; (2) coverage on
walled retail needs the residential proxy, which is a budget decision.

## Breadth sweep chunk 2: books + food delivery (2026-09-18, deduped)

(A stray copy of chunk 1 ran concurrently and duplicated sites / caused
`browser_failed` session contention; it was killed. Numbers below are deduped.)

| site (query) | ok | via | result |
|---|---|---|---|
| pangobooks.com (python) | true | browser | Python Programming |
| bookey.app (python) | true | browser | Python |
| mcmaster.com (bolt) | true | browser | "Expect high-quality products" -- FALSE POSITIVE (marketing chrome) |
| papajohns.com (pizza) | true | browser | Create Your Own Pizza |
| grubhub.com (pizza) | true/false | browser | flaky: "Orange County restaurants" once, not_available once |
| lugless, doordash, dominos, pizzahut, chipotle, dunkindonuts, shakeshack | FALSE | browser | honest not_available (location-gated / heavy SPA / walled) |

Cumulative unique so far: ~24 sites, ~11 ok, ~13 honest fails. Food delivery is
mostly location-gated (needs an address before search) -- a shape okati does not
yet handle; walled retail needs the proxy. The decisive defect is the SECOND
relevance false positive (mcmaster, after perfumania): the deterministic browser
scrape had no relevance check, so 3+ rows of off-query chrome passed as ok:true.
Fixed now: a list is rejected (rescue, then honest fail) when its titles are
off-query AND we never reached a search-results URL.

## Breadth sweep chunk 3: airlines + transit (2026-09-18)

| site (query) | ok | via | result |
|---|---|---|---|
| united.com (New York) | true | browser | airport autocomplete "Newark, NJ/New York (EWR)" -- on-query, but not a result |
| goindigo.in (gift) | true | browser | Gift Cards |
| njtransit / caltrain (gift) | true | browser | site-search pages (policy docs) -- on a search URL, kept |
| southwest, jetblue, alaskaair, airindia, singaporeair, qatarairways, clippercard | FALSE | browser | honest not_available |
| delta.com, hellofresh.com | FALSE | -- | browser_failed = net::ERR_TUNNEL_CONNECTION_FAILED (site refuses the egress) |

**Cumulative unique: 36 sites, 14 ok (39%), 22 honest fails, 0 fabricated.**
This slice (retail, food delivery, airlines) is the hardest of the web.

Two product findings:
1. **Structured-search shape.** Airlines/food delivery have no free-text search;
   they have required multi-field forms (from/to/date; a delivery address). The
   generic `search` verb is the wrong tool there (united returned an autocomplete
   option). okati should detect a required multi-field form and expose it as a
   structured verb, or say plainly which fields it needs. Big design item.
2. **Network refusal surfaced as a crash.** delta/hellofresh could not be
   reached at all (tunnel refused). That escaped to the top-level fatal() as
   `browser_failed` with an "okati stopped part way" alarm. Fixed: a net error
   on page load now returns blocked/unreachable -> the ladder answers ok:false
   honestly and fast. These sites belong to the needs-residential-proxy category.

## Breadth sweep COMPLETE: the approved list's hard categories (2026-09-18)

Final chunk (car rental, real estate, ticketing): zipcar, turo, lifemiles,
enterprise, zillow, seatgeek, livenation -> honest not_available; remax -> a
listing genuinely containing "Gift" (on-query, kept).

**Cumulative: 44 unique non-proxy sites, 15 ok (34%), 29 honest fails, 0
fabricated results.** The honesty contract held on every site. Failure classes:

1. **Structured-search shape (the biggest).** Airlines, car rental, real
   estate, ticketing, food delivery: no free-text search; a REQUIRED multi-field
   form (from/to/date, location+dates, delivery address). `search <text>` is the
   wrong tool, so okati honestly fails. Fixing this shape generically -- detect
   a required multi-field form and expose it as a structured verb, or say which
   fields it needs -- converts a large share of the 29 fails into working
   commands. This is the top compiler/product lever now.
2. **Bot-walled / egress-refusing sites** (uniqlo, patagonia, temu, delta...):
   need the residential proxy -- a budget decision, proxies are off by default.
3. **Location-gated** (address before any search): a sub-case of (1).

Note: 6 sites recorded as `browser_failed` were the net-refusal crash, since
fixed to an honest fast not_available.

## Structured-search verbs: live on united.com (2026-09-18)

The biggest failure class in the 44-site sweep is now handled honestly and
agent-first. With fresh discovery (`--rediscover`), united.com's form-less
booking widget was captured and classified as a structured verb:

    search from=<text> to=<text> depart=<text> return=<text>

Fields: From/Origin, To/Destination, DepartDate, ReturnDate -- all confirmed
required from the form's own `required` attribute (never guessed). And:

| call | before | after |
|---|---|---|
| `okati united.com search "New York"` | an airport AUTOCOMPLETE option as a "result" (ok:true, 23s, browser) | ok:false `missing_required_args`: "search requires from, to, depart, return", with usage + missing, **144ms, no browser** |

Also fixed on the way: a lone text box is named `search` only when something
says so (united's co-browse PIN field had become its "search" verb).
Not yet: filling the widget (increment 3). A well-formed call maps named args
onto the form's field names, which works today for real GET forms; a JS widget
still fails honestly. Two follow-ups: a text date input should hint
<YYYY-MM-DD> (united uses text inputs for dates); the shared index still holds
the old doc for previously-indexed sites until they are rediscovered.

## Structured-search increment 3: filling the widgets, live on united.com (2026-09-18)

`okati united.com search from=SFO to=JFK depart=2026-10-15 return=2026-10-22`

| step | result |
|---|---|
| from=SFO | filled: typed, autocomplete listbox opened, matching option picked |
| to=JFK | filled, same path |
| depart=2026-10-15 | **honest field-level failure**: `date_not_accepted` -- united's departure field is a read-only date-picker widget that ignores typed ISO and MM/DD/YYYY (read back empty) |
| outcome | ok:false, field "depart", why date_not_accepted, 37s, no fabricated result |

Text and autocomplete filling works generically. Read-only calendar widgets are
the remaining piece: open the picker, step months by the accessible header,
click the day whose label matches (the design's point 9). Until then such a
site answers with exactly which field could not be set. 231/231 tests.

## Structured search WORKS end to end on united.com (2026-09-18)

`okati united.com search from=SFO to=JFK depart=2026-10-15 return=2026-10-22`

| step | result |
|---|---|
| from / to | autocomplete: typed, listbox opened, matching option picked |
| depart / return | read-only picker: opened, months stepped by the accessible header, day cell clicked, value read back |
| submit + outcome | **ok:true, 15 real flight results** ("Flight from SFO to JFK on October 15, 2026"), 70s, browser, first run |

Zero united-specific code. The biggest failure class in the 44-site sweep
(required multi-field forms: airlines, car rental, real estate, ticketing) now
executes generically: detect the form-less widget, classify, expose named args,
validate before the page, fill (text/autocomplete/select/date-grid), submit,
verify a real results region. Honest field-level failure when a control will
not take its value.

Follow-ups: (1) flight-style cards extract a generic identical label as the
title -- the distinguishing fields (times, price, airline) must become the row;
(2) 70s is a first-run browser cost; a replay contract for a filled form is a
later increment; (3) re-run the airline/rental/real-estate/ticketing slice of
the sweep with real structured args to convert those honest fails.

## Structured re-sweep: 10 sites, what actually blocks each (2026-09-18)

After the role-aware aliasing / collision / locator fixes:

| site | verb formed? | outcome | the one thing blocking it |
|---|---|---|---|
| united.com | yes | **ok, 15 flights** | -- |
| southwest.com | yes, args now correct | date_not_accepted | its date picker's markup is not matched by the calendar-grid selectors |
| jetblue.com | yes | field_not_found | "From" is a generated-id combobox rendered 3x; fixed: collapse duplicates, find by role/label (validate next) |
| enterprise.com | yes | value_not_accepted, 108s | 2nd location autocomplete did not retain the value; per-field time needs a bound |
| alaskaair, turo, zipcar, zillow, seatgeek, livenation, doordash | **no** | discovery miss | inputs with no name/id (only aria/placeholder/label) were dropped before classification; a lone unmarked location box classified as nothing; wordless tracking forms became junk verbs (`tr`) |

The dominant gap is CAPTURE (7 of 10), not widget quirks (3 of 10). Fixes
landing: word-bearing nameless inputs are fields (their words become the
name), a lone location box is a location gate, tracking forms are skipped.
Chunk-1 aliasing fix validated live (southwest's args went from wrong to right).

## Capture fixes validated; the rest of the misses are walls (2026-09-18)

| site | after rediscover | cause |
|---|---|---|
| doordash.com | **`set-location [location=<text>]`** discovered (HomeAddressAutocomplete); junk `tr` verb gone | capture fix validated |
| zillow.com | no verbs; page title "Access to this page has been denied" | **bot wall** (needs the residential proxy) |
| seatgeek.com | no verbs; an empty shell (0 links, 0 forms) | challenge / unrendered app -- walled-site class |

Read: word-bearing nameless inputs are now fields, a lone location box is a
location gate, and tracking forms are skipped. What remains of the
discovery-miss class is predominantly bot walls -- the proxy budget decision,
not code. 236/236 tests.

## Structured re-validation after the capture/dedupe/locator fixes (2026-09-18)

| site | outcome | what blocks it now |
|---|---|---|
| jetblue.com | field_not_found `from`, 5s | none of role/label/placeholder matched the live page -- an iframe or a re-hydrated widget; needs a live DOM probe, not a guess. Also exposed a real bug: `from-2` twice (the collision counter never advanced the original key) -- fixed |
| southwest.com | date_not_accepted `depart` | arguments now correct; its date picker's markup is not matched by the calendar-grid selectors |
| enterprise.com | value_not_accepted, 107s | the 2nd location autocomplete did not retain the value; 107s was Playwright's 30s default auto-wait on options that vanished -- bounded to 2.5s per action now |

Judgment: the generic machinery is proven end to end (united); these three are
a long tail of per-widget behaviors with diminishing returns per site. The loop
now redirects to the bigger lever: re-run the full 44-site breadth sweep after
all of today's fixes and measure how many honest fails converted -- that is the
number that moves breadth and the four-metric dimensions.

## Breadth re-sweep after today's fixes, chunk 1: retail (2026-09-18)

12 sites re-run against the pre-fix archive: 0 real conversions, 0 regressions
in ok/fail, 7/12 ok -- as expected, today's fixes targeted structured forms and
capture, not retail extraction. Two extraction quality findings, both the same
generality issue (the gpt-5.6-sol review's Q1: cluster choice by cardinality
alone lets a filter/facet family beat the results):

| site (query) | first row | what happened |
|---|---|---|
| patagonia.com (jacket) | "Newsletter Signup", ok:true | landed on the real search URL, so the URL-half of the relevance gate accepted chrome the extractor clustered -- a soft false positive |
| converse.com (jacket) | "Gender" (was "Retro Track Jacket") | the facet cluster (Gender/Size/Color) won over the product cluster |

Fix (next, with the tree quiet): relevance-weighted cluster selection -- when
the query is known, weight a family by how many members' text relates to it,
and penalise families inside nav/aside/[role=navigation]/filter containers.
Synthetic-DOM test: a facet list vs a product list for "jacket" -> products win.

## Breadth re-sweep chunk 2: books + food delivery (2026-09-18)

12 sites: 0 conversions, 2/12 ok. Expected -- food delivery is location-gated
and this sweep calls `search`, not the new `set-location` (doordash now
discovers `set-location [location=<text>]`; the sweep does not exercise it).
Two "regressions" are corrections toward honesty, both former soft false
positives:

| site | before | now | why |
|---|---|---|---|
| mcmaster.com (bolt) | ok:true "Expect high-quality products" | not_available | the relevance gate rejects off-query chrome |
| papajohns.com (pizza) | ok:true "Create Your Own Pizza" | not_available | its `search` is a synthetic rescue verb with no fields; the site has no search without an address -- the old "result" was a menu link |

Note for the breadth metric: on location-gated sites, honest `set-location`
discovery is the win; a `search`-only sweep cannot show it. The next sweep
design should call the discovered verb (`set-location location=...`, then
search) rather than assuming free-text search everywhere.

## Breadth re-sweep chunk 3: travel (2026-09-18)

| site | before | now | read |
|---|---|---|---|
| united.com | ok:true (airport autocomplete as a "result") | `missing_required_args` in <1s | honesty + capability: the structured verb refuses free text and hands the agent the usage |
| southwest.com, jetblue.com | not_available | `missing_required_args` | same: structured verbs now formed; the sweep's free-text `search` is the wrong tool |
| quicklly.com (gift) | -- | ok:true "Programs & Features" | chrome-cluster false positive |
| airbnb.com (New York) | -- | ok:true "Site Footer" | chrome-cluster false positive |
| aa.com, delta, alaskaair, airindia, singaporeair, qatarairways, factor75 | fail | honest fail | walls / no structured verb formed |

Four chrome-cluster false positives in this re-sweep (patagonia, converse,
quicklly, airbnb): the extractor picks a nav/facet/footer family over the
results when it is the larger 1:1:1 cluster, and the search-URL half of the
relevance gate then accepts it. Top compiler item now: relevance-weighted
cluster selection with a penalty for nav/aside/footer/filter containers.
Also: the sweep must call the DISCOVERED verb with named arguments to credit
structured sites; a free-text `search` sweep undercounts them by design.

## Full 48-site re-sweep after today's fixes, and the chrome-cluster fix (2026-09-18)

**48 unique sites: 15 ok (31%), 4 structured refusals, 29 honest fails -- vs
15/44 ok before.** Raw coverage is flat; the COMPOSITION improved:
- two former soft false positives became honest fails (mcmaster, papajohns);
- united's autocomplete false positive became a structured refusal with usage;
- four structured sites (united, southwest, jetblue, enterprise) now refuse
  free text with named-argument usage -- counted as fails by a `search`-only
  sweep, but a capability;
- njtransit and caltrain replayed in 1-2s (learning works on SSR sites);
- two new soft false positives appeared (quicklly "Programs & Features",
  airbnb "Site Footer") -- the chrome-cluster class, now fixed:

**Extractor fix (verified):** a family is weighted, not just counted: heavily
penalised when most members sit inside nav/aside/footer/header or a
filter/facet container, and weighted by how many members' text relate to the
query. Pinned by two synthetic-DOM tests (a facet list larger than the product
list loses to products for "jacket"; a footer family never wins even with no
query). Amazon gold still 99%; corpus unchanged (wikipedia/arxiv/goodreads/
ddg/bing); 239/239 tests.

Next sweep design: call the DISCOVERED verb with named arguments
(`set-location location=...`, `search from=... to=... depart=...`) so
structured and location-gated sites are credited; a free-text `search` sweep
undercounts them by construction.

## Verb-aware sweep chunk 1: retail (2026-09-18)

12 sites, all scalar search, 7/12 ok -- unchanged. Two live chrome-cluster
cases PERSIST after the synthetic-tested fix: converse "Gender" (9 rows),
patagonia "Newsletter Signup" (3 rows). Read: the synthetic test passed but the
live DOM differs -- converse's facets are not inside a container my selector
recognises (and its category links may literally say "Jackets", so relevance
does not dampen them); patagonia's only captured cluster is the signup chrome
(its results render after the snapshot), so it wins by default. Synthetic
tests cannot settle this; the real rendered DOM is needed. Added an
env-gated debug hook (`OKATI_DUMP_HTML=<path>`) that saves the browser-rendered
page after extraction, so each live miss becomes a permanent offline fixture
in bench/gold/corpus for this whole class (quicklly, airbnb too). Also seen:
perfumania's first row is the results header ("Search: 9 results found") -- a
heading line captured as a row.

## Verb-aware sweep chunk 2 + the three live-page diagnoses (2026-09-18)

Chunk 2 (books/food): 3/12 ok. New signal: doordash's location gate was
exercised end to end (`set-location location=New York, NY`) and failed at the
same step as enterprise -- `value_not_accepted`: the address autocomplete did
not retain the value (Google-Places-style suggestion lists are portal divs
with no role=option, so the listbox selectors miss them and the widget clears
the input on blur). A shared blocker, now being fixed in the filler.

Three real browser-rendered fixtures (bench/gold/corpus/live-*.html) settled
what synthetic tests could not:

| site | what actually won | the generic defect |
|---|---|---|
| converse | the FACET list (Price/Gender/Category -> same search URL + params); no product family in the DOM at all (results render after the snapshot) | a refinement list must never be results (structural: links back to THIS page with different params); chrome is never a result set -> honest empty |
| patagonia | the nav mega-menu; the 36 product tiles were DISQUALIFIED because each tile's FIRST anchor is a shared "Quick Add" -> one distinct destination | a card's link is the one in its heading, else the anchor with the most text -- never blindly the first (the gpt-5.6-sol review predicted this) |
| airbnb | the city-link nav ("Popular homes in Orlando... New York"); listings say "Home in Spring Valley" and never "New York" | token relevance BACKFIRED on a place search; it is only a tie-breaker now, chrome detection is structural (nav/aside/footer/header), footer/nav rows are dropped per member |

All three pinned by tests/live-corpus.test.mjs against the real fixtures.

## Chrome-cluster class closed on the real fixtures (2026-09-18)

All three live browser-rendered fixtures now pass (tests/live-corpus.test.mjs),
with Amazon gold still 99% and the corpus unchanged. Five generic extractor
changes, each forced by a real page:
1. A card's link is the heading's own link, else the anchor WRAPPING the
   heading (amazon puts the link around the h2), else the longest anchor that
   is a real destination -- a "#" or same-page link never counts (eight amazon
   cards' longest anchor was a bare "#", which briefly collapsed 27 products to
   20 and dropped fields from 99% to 21% before this was caught).
2. A refinement list (links back to THIS page with different params) is never
   results; chrome detection is structural (nav/aside/footer/header/ARIA
   roles), not class guesses; a chrome family is never returned as results.
3. "Tight always wins" is now score-based with a 2x tightness bonus: airbnb's
   13 page sections (each with an h2) no longer beat its 80 headless listings.
4. A family that carries PRICES is what a shopper came for (amazon cards,
   patagonia tiles, airbnb listings); facets, footers and SEO link farms never
   do, and their members are short templates. Both factors weight the family.
5. Noise applies only to a short line that IS a label; leading button labels
   are stripped; a row is chrome if its element OR its link sits in chrome;
   BEM-style name/title classes are a title source.
Result: converse -> honest empty (no product family in the DOM), patagonia ->
its 36 tiles, airbnb -> its priced listings. 242/242 tests.

## Verb-aware sweep chunk 3: travel (2026-09-18)

12 sites, 2/12 ok; structured verbs exercised on united/southwest/jetblue.

| site | outcome | read |
|---|---|---|
| united.com | date_not_accepted -> **regression, found and fixed** | the 2.5s per-action bound (set for enterprise's 107s hang) starved the calendar picker; raised to 8s (still caps the pathological case at ~24s); re-validated: ok, 15 flights, 48s |
| southwest.com | date_not_accepted | its picker markup is not matched by the grid selectors (parked long tail) |
| jetblue.com | field_not_found, stale `from-2` duplicates | the sweep did not force rediscovery, so its local doc predates the dedupe fix; the locator miss is the live-DOM probe item |
| airbnb.com | ok, 15 rows, but title = "Guest favorite" | the listings family now WINS (chrome-cluster fix); the title is the badge that precedes every name -- next: a common-prefix-across-cards-is-a-badge rule |
| quicklly.com | value_not_accepted on a phone field | the location gate has two fields and the sweep's generic filler put the query into the phone box -- a sweep artifact |
| alaskaair | ok (3 rows) | -- |
| delta, aa, airindia, singaporeair, qatarairways, factor75 | honest fail | walls / no verb |

## Verb-aware sweep TOTAL: 48 sites (2026-09-18)

**17/48 ok (35%) vs 15/44 (34%) before today's fixes.** Verbs discovered:
41 scalar search, 4 structured, 2 location gates, 1 none. Honest reading:
coverage on the hard slice (retail, food, travel, rental, tickets) barely
moved; QUALITY and HONESTY moved -- Amazon 99%, three chrome-cluster classes
fixed on real pages, structured search end to end on united, former false
positives now honest fails, njtransit/caltrain replaying in 1-3s. What still
fails: bot walls (the proxy budget decision), location gates whose address
autocompletes we cannot drive blind (doordash, enterprise -- next: dump the
widget's DOM at the moment a fill fails and iterate offline), and long-tail
widget quirks (southwest's picker, jetblue's locator). New soft false
positive to close: enterprise "succeeded" via a stale-doc structured call that
never reached results ("Car Rental and Much More" as a row) -- a structured
call that does not change the page or yield relevant rows must not pass.
Score stays 7.9: breadth evidence is up, coverage is not.

## DoorDash's address gate: a real filler bug found, then parked (2026-09-18)

The failed-fill DOM dump showed the address combobox (`#HomeAddressAutocomplete`,
aria-controls=desktopAddressSearchAutocomplete) EMPTY with its list closed, and
the only `[role=option]` elements on the page belonging to the site's LANGUAGE
selector. The filler's page-global option lookup had found those, matched
nothing, clicked "English (US)" blindly, and the address widget lost its value.
Fixed generically: suggestions are scoped to the combobox's own list via
aria-controls/aria-owns, and a non-matching option is never clicked blindly
(ArrowDown+Enter lets the widget pick its own first suggestion). After the fix
doordash still fails honestly (its list never opens for our session -- widget
behaviour, parked per the don't-overfit rule). Also: a structured call that
never reaches relevant results can no longer pass page chrome as rows
(enterprise's "Car Rental and Much More"). united re-validated: ok, 15 flights,
38s, first row "Flight from SFO to JFK - $209".

### 2026-09-18 -- badge-as-title closed on airbnb (commit fdf3888)

Airbnb's live fixture returned "Guest favorite" as the title of every listing:
the badge leads each card's innerText and was the first line long enough to
qualify. The generic rule now: compute the first qualifying line of every
member of the winning family; if one line heads >= 50% of them (min 3) and
contains no query token, it is chrome -- skipped as a line and stripped as a
leading phrase. Result: "Home in Paradise", "Room in Seattle", "Apartment in
Seattle"; 15 rows, all priced. Amazon gold unchanged at rows 100% / fields
99%; corpus (wikipedia, arxiv, goodreads, duckduckgo, bing) identical to HEAD;
converse and patagonia fixtures unchanged; 242/242.

Score 7.9 -> 8.0: compiler 0.93 -> 0.95 (three live-fixture defect classes all
closed generically). Breadth is still the gap; next lever is the SPA active
probe, and the walled-site slice waits on the proxy-budget decision.

### 2026-09-18 -- the learning loop on client-rendered sites (commit a334df7)

Of the 18 sites the verb-aware sweep marked ok, only 6 held a verified replay;
12 opened a browser every run. Six were re-run with a new `OKATI_DUMP_JSON`
hook to see what each page actually fetched. Three classes, each closed
generically, tests first:

| site | before | why | after |
|---|---|---|---|
| swarovski.com | 12.0s browser every run; contract compiled against the made-up `?query=` a synthetic verb starts with | rescue never recorded where it landed | `rescue.landedSearch` keeps `/en-US/search?text=jacket` as the verb's real action -> HTML contract verified, **838ms** replay |
| bonobos.com | 21.6s every run; `no_rows` | results come from `ac.cnstrc.com/search/jacket?key=key_...&i=<uuid>` -- query in the path, public key dropped as credential-looking, cross-host refused | path-segment `<query>` template; key kept apart and carried only after verify without it returned the 4-row default index; contract learned **local-only** (never shared, no cookie off-site); **722ms** replay, 15 rows all with product URLs |
| in-session fetch | `session_fetch_failed` with no reason | `credentials: 'include'` to a `*`-CORS host is refused by the browser | credentials same-origin only; the error message now travels with the reason |
| converse.com | (had failed before the chrome fixes) | -- | learns on its own now: 668ms replay |
| perfumania.com | `rows_differ` | "jacket" at a perfume shop: the page pads with non-deterministic picks | honest non-learn, correct |
| airbnb.com | `bot_check` on plain fetch and in-session fetch | walled | honest non-learn; proxy decision pending |
| remax.com | rows are the places autocomplete ("Gift City Road, Gandhinagar") | sweep query is wrong for the site, not a compiler defect | left alone |

Also: `probeJsonField` finds the query parameter by substitution when no
captured value matches (bounded to 5 GETs + 1 proof request, never a
credential-looking key, never a non-GET), and `deriveFields` now derives the
row link so a JSON replay can `open <n>`. Security posture: the "cross-host
refused before any fetch" test still holds for anything that arrives from the
index; `scrubDoc` was shown to strip the bonobos contract on the way out.

Suite 253/253; Amazon gold rows 100% / fields 99%. Score 8.0 -> 8.1:
reliability 0.87 -> 0.92 (the learning loop now proven on the three SPA
classes the diagnostic found), four-metric 0.50 -> 0.55 (three more measured
second runs: 838 / 722 / 668 ms against 12-22 s). Still out of scope, logged:
Algolia-style POST + header-key search APIs.

### 2026-09-18 -- four metrics measured across ten sites; two false positives on replay closed (commits 0509869, 29c0f4d)

`bench/four-metrics.mjs` now measures turns / wall-clock / input tokens / cost
with an independent model driving okati; results and diagnoses live in
docs/four-metrics.md. Ten sites, gpt-4o-mini: 8/10 correct, 1.2 turns, ~1.7k
input tokens, ~$0.0003 per task; learned sites answer in 2-4s end to end.

The runs found two soft lies the sweeps had not: quicklly and njtransit
replays answered with nav links as `ok: true` (verified once against the same
chrome, because the run-time gate exempts search URLs). Closed generically --
3+ rows, none about the query, none priced, is chrome, on a replay or a
search page; a rejected replay goes to the browser and re-opens learning.
Two regressions from the stricter rule were caught by the same harness and
fixed the same hour: relevance now matches plural/singular stems (caltrain
"fares" vs "Fare Structure"), and a document replay is judged by its title,
not its in-article link clusters (wikipedia).

Learning loop: pangobooks now replays (14s -> 0.96s); bookey anchors its
vite-ssr `pageContext` blob through the new embedded-JSON contract but stays
an honest non-learn (the blob's list is a subset of what the page shows);
grubhub / papajohns / alaskaair / goindigo answer thin or `not_available`
for "gift"/"pizza" -- sweep queries, not compiler defects.

Agent-first: `next` hints are now `okati site cmd  # why`; a model copied the
old three-space form as a command and burned 40s.

Suite 257/257; Amazon gold rows 100% / fields 99%. Score 8.1 -> 8.3:
reliability 0.92 -> 0.94, four-metric 0.55 -> 0.70.

### 2026-09-18 -- 10/10 on two models; guessed verbs no longer pollute the index (commit e15101a)

With `next` hints as command + shell comment, gpt-4o-mini goes 10/10 on the
ten-site four-metrics run (1.2 turns, ~1.8k input tokens, $0.0003/task, 12s
mean wall dominated by three honest browser sites); gpt-4o also 10/10 (1.8
turns: it lists commands first, $0.0056/task). Tables and diagnoses in
docs/four-metrics.md.

Defect found on the way: a model's guessed verb was saved as a synthetic
verb and pushed to the shared index (caltrain advertised "see" and "list").
Never persisted now; scrubDoc drops synthetic verbs unless rescue-proven;
search synonyms resolve by name. 34 local records cleaned.

Suite 258/258. Score 8.3 -> 8.5: four-metric 0.70 -> 0.85 (two models, ten
sites, all correct; a third family, the walled sites and a load test remain).

### 2026-09-18 -- third model family 10/10; load test finds and fixes a shared-session collision (service deploy)

Claude Haiku 4.5 subagents: 10/10 on the ten tasks (2 turns each). Three
families, thirty runs, all correct -- docs/four-metrics.md.

`bench/load.mjs`: replay slice 20/20 at 20-way and 50/50 at 50-way (p95 3.3s
/ 6.1s); browser slice 10-way found the real defect: two concurrent commands
on one account+domain shared one Browserbase session and the first release
killed the second ("Target page, context or browser has been closed").
Fixed in the service: a session per process (the sign-in is in the persisted
context, so a fresh session is already signed in); reuse only while a sign-in
is parked. 10/10 at 10-way after; amazon logged-in replay still 679ms.

Suite 258/258. Score 8.5 -> 8.7: reliability 0.95, breadth 0.65 (three
families), four-metric 0.95, validation 0.65 (load test). What is left:
sweep coverage (walled sites need the proxy decision; long tail), the
unknown-verb rescue bound, an adversarial review at this milestone.

### 2026-09-18 -- milestone adversarial review (gpt-5.6-sol) applied; grading made stricter and still 10/10

bench/reviews/2026-09-18-learn-loop-and-metrics-gpt56sol.md: 18 items.
Taken: a rejected login / bad code / captcha emitted `ok: true` (statuses
missing from NOT_ACHIEVED -- an honesty bug, fixed); ~80 lines of dead
browser-side extractor deleted; the no-op closeSession and its 9 calls
deleted; the harness now tokenizes like a shell and grades with AND; the
public-key two-phase (which never omitted client_id) replaced by "a key the
page sent in a cleartext GET is a constant"; model-read rows carry no url
(visible text has none; a guessed url was an SSRF path); `cart add <url>`
must be on the site; parseFacts' 12-fact bound was never enforced; unused
imports and an ignored option removed; one query normalizer. Rejected: the
password-muting claim (the Promise executor runs synchronously, so muting is
in place before input). Deferred, logged: mergeVerbs shared between client
and service, one JSON-object parser for the three rescue parsers,
digestSource as a real function, the `--find <word>` split form.

Run 8 under the stricter harness: gpt-4o-mini 10/10 again. Suite 257/257,
Amazon gold rows 100% / fields 99%. Score 8.7 -> 8.8 (reliability 0.96,
validation 0.72). The 48-site sweep is running; its number lands next.

### 2026-09-18 -- 48-site verb-aware sweep after the day's fixes: 15/48 ok, and every ok is now honest

The number went from 17 to 15 and that is the honest direction: two earlier
"ok"s were soft lies the day's gates now reject (enterprise's structured
search replaying "Car Rental and Much More" for junk sweep arguments; a
quicklly location gate). Of the 15: 6 replay in 1-2s (amazon, converse,
bonobos, swarovski, pangobooks, enterprise-as-honest-fail aside), 9 answer
from the browser in 10-35s (patagonia, perfumania, bookey, airbnb, united
structured flights, goindigo, njtransit, caltrain, remax).

The 33 failures by class, each an honest `not_available` or a structured
refusal, none a fake result:
- **bot walls, need proxies (user decision pending):** temu (browser_failed),
  therealreal, stitchfix, mcmaster, zillow, seatgeek, livenation, turo,
  qatarairways, airindia, singaporeair, aa, lifemiles -- 13
- **address/location-gated ordering:** dominos, pizzahut, papajohns,
  chipotle, dunkindonuts, shakeshack, grubhub, doordash, quicklly (the
  sweep asked the location gate; `search paneer` itself works) -- 9
- **structured forms the filler cannot yet drive:** southwest (date grid),
  jetblue (locator/iframe), delta (no verb discovered) -- 3
- **site refuses the browser outright:** hellofresh, factor75
  (ERR_HTTP_RESPONSE_CODE_FAILURE on their bot-detection host) -- 2; the
  failure shape now carries `error`/`message` like every other failure
  instead of a bare `note`
- **no search discovered, rescue found nothing:** uniqlo, blurb, lugless,
  clippercard, zipcar, alaskaair -- 6

Breadth stays 0.65: coverage did not move, honesty did. The walled slice
(13 sites) is the single biggest lever and is a budget decision, not code.

### 2026-09-18 -- the "no search discovered" class, diagnosed site by site

Of the six: uniqlo is an Akamai "Access Denied" wall (moved to the walled
slice; the overview now says so and exits 1 instead of "nothing actionable
found"); blurb and clippercard have no search (a printing service, a transit
card -- the sweep query was wrong for them); lugless has a structured
from/to/date form whose date grid the filler cannot drive yet (its failure
now carries `error`/`message` like every other failure); zipcar's search bar
is a form-less widget whose only word is an address example ("1 Main St,
Boston MA") -- long tail, logged; alaskaair was the generic find: its whole
booking widget lives in **shadow DOM** and discovery never looked inside a
shadow root (0 forms, 0 inputs on a 9 MB page).

Discovery now queries the document and every open shadow root beneath it,
climbs out of a shadow root through its host when grouping form-less
widgets, requires a group's ancestor to hold a button AND a second field,
and prefers the ancestor whose button reads like a submit ("Search", "Book")
so a date picker's own "Done" does not close the group early. alaskaair goes
from nothing to 45 fields in 10 groups (from/to together, cars
location+times together); its flight form still splits its dates from its
cities and the classifier names a field after a broken i18n label, so it is
not yet a verb. united and doordash discover exactly as before. A
`.diag.json` beside the OKATI_DUMP_HTML dump records shadow hosts, deep
field counts, frames and groups for the next site.

Suite 257/257. Score stays 8.8.

### 2026-09-18 -- disclosure step in discovery; the address-gated class stays parked

dominos, pizzahut and papajohns show no address box on the front page: it is
behind "Choose your location" / "Delivery". Discovery now has a disclosure
step: when the front page declared no usable form, press up to two
likely disclosure buttons (search / location / address / delivery / order),
allow one more press inside whatever dialog opened, and rescan; a form that
appears on the same url is recorded with the presses as a `prelude` the
filler replays before typing. united and doordash discover exactly as
before (the step only runs when nothing usable was found).

On dominos the presses land but nothing fillable appears in the DOM (the
chooser is likely an iframe or an overlay swallowed the click), so the nine
address-gated ordering sites stay honest `not_available`. Parked with the
dumps (`OKATI_DUMP_HTML=<p>` now also writes `<p>.after-<press>.html`):
the class needs an interactive session to see, not another blind press.

Suite 257/257. Score stays 8.8.

### 2026-09-18 -- regression pass holds (run 9, 10/10); guessed verbs answered at once

Four-metrics run 9 with no product change: 10/10, same shape as run 8;
replay load 20/20 at 20-way, p95 3.0s. Stable, not lucky.

The one recurring cost was a guessed verb (`list`) on a site whose search is
known: 30s of browser per guess, 3 turns on caltrain and njtransit every
run. Now: a site with a known `search` answers a made-up verb at once with
its vocabulary (`no_such_command`, 0ms); the rescue remains for sites where
discovery found no search (github, stackoverflow). The synthetic-verb guard
in runGeneric had been lost to a later batch edit and guesses were being
saved again -- restored, and 15 records cleaned a second time; `find` /
`lookup` / `query` resolve to `search` by name so nothing is saved under a
synonym.

Suite 257/257. Score stays 8.8.

### 2026-09-18 -- Grok 4.6 10/10; four model families, 40/40; license and README shipped

cursor-agent (Grok 4.6, `--force --trust`) on the ten tasks: 10/10, 2.1
turns. With gpt-4o-mini, gpt-4o and Claude Haiku that is four families and
forty correct runs (docs/four-metrics.md). LICENSE: PolyForm Noncommercial
1.0.0 with the Required Notice (Sankalp's call). README cut from 614 lines
to 115, agent-first; the DevTools comparison in README and the metrics doc
corrected to the measured 5 vs 68 turns and 57k vs 3.1M input tokens (the
earlier "6-9 turns, 20-60k" was from memory, not the benchmark).

Score 8.8 -> 8.9: breadth 0.70 (the rubric's "three model families" is
met, coverage still 15/48), validation 0.78. The proxy decision is still
open; the 800 MB proxyBytes guard is designed and waits on it.

### 2026-09-19 -- run 11: the guess fix measured

10/10; mean wall 14.8s -> 9.3s with no other change: a guessed verb on a
known site now costs 0ms instead of 30s of browser (caltrain 34s -> 3.3s).
Browser load 5/5. Score stays 8.9; the open item is the proxy decision.

### 2026-09-19 -- proxy bandwidth guard in the service; the switch waits on Sankalp

Browserbase reports `proxyBytes` per session. The service sums the month's
total (cached ten minutes) and, past 800 MB, hands a proxied domain a plain
session instead -- its wall then refuses, honestly, rather than a surprise
bill. `GET /v1/admin/proxy-usage` shows the number: 410 sessions this month,
0 bytes proxied. Adding the 13 walled sweep sites to PROXY_DOMAINS is now a
one-line change behind that guard; not flipped without a yes.

### 2026-09-19 -- the address-gated ordering class, opened with bench/explore.mjs

`bench/explore.mjs` drives a site press by press through the service and
prints what each press reveals (inputs, dialogs, next-step buttons, per
frame). It showed in one pass what blind pressing could not: papajohns'
"START YOUR ORDER" navigates to `/order/delivery` with a real address form;
pizzahut's "CARRYOUT" reveals a lone "Search for an address" box with a
Search button on the same url; dominos renders nothing to our session
(every press leaves the DOM unchanged -- wall-like).

Generic fixes, tests first: the disclosure step triggers when the site has
no search / structured / location verb (a login form alone no longer
satisfies it); a lone address/zip/city box with a button is a group; inputs
inside a cookie-consent dialog are never commands (OneTrust's "Search
vendors" had become papajohns' `search`); a lone promo/coupon/email/phone
box is not a search and "Email address" is not a location; an address form
(street box among type/country selects and a wordless apt line) is a
location gate; only the typed, worded box is `location` (selects keep their
names). And `set-location` now answers with the location the site switched
to -- moved url, changed page, or the chosen text shown -- or
`location_not_set`; the homepage it was already on is never the answer.

pizzahut: `set-location location=10001` -> "New York, NY 10001 US", 49s.
papajohns: `set-location "location=350 5th Ave, New York, NY 10001"` ->
`/order/delivery`, 21.7s. doordash still `value_not_accepted` (its
suggestion list never opens for our session); dominos wall-like.
Suite 259/259.

### 2026-09-19 -- date grids: lugless and southwest structured searches end to end; a date must read back

lugless (air-datepicker): cells carry `data-iso-date` / `data-date`+
`data-month`+`data-year`, the month step is a div with `data-action=next`,
the header is a title div. The grid code now reads those conventions,
picks the VISIBLE calendar and skips disabled cells by selector:
`search from=10001 to=94105 arrival-date=2026-10-15` -> 4 shipping quotes
with prices, 39s.

southwest: its masked "MM/DD" box read back "09/22" for 2026-10-15 and was
being counted as filled -- the search would have run on the wrong day and
said ok. A date field must now read back the day AND the month asked for
(as a number or a name); anything else is `date_not_accepted`. With that,
`search from=SFO to=LAS depart=2026-10-15 return=2026-10-22` -> 15 flights,
45s. united unchanged (15 flights, 34s).

Suite 259/259.

### 2026-09-19 -- address gates: grubhub and dunkin join pizzahut and papajohns (4 of 9)

Classifier, tests first: a required email/phone/password beside a zip box
is a signup form, not a gate, and an email box is never `location`
(grubhub's "your@email.com" had taken the name, leaving the ZIP box as
`location-2`); a "Search for city, state, or zip code" box is a place box,
not a search (dunkin); the same box rendered as text and as tel collapses
to one. Discovery: a lone gate box ("Enter your address") is a group of one
-- it needs a button, not a second field; disclosure candidates are
distinct by their words and the ones naming a place come first ("FIND A
CHIPOTLE", "Order Pickup" before "ORDER NOW", two copies of which had spent
the whole budget). `location_not_set` names the field it typed into.

grubhub: `set-location "location=350 5th Ave, New York, NY 10001"` -> the
site moves to its page for "350 5th Ave, New York, NY, 10118", 15
restaurants ("Noli's Pasta"), 50s. dunkin: moves to its locations page for
"350 5th Ave, New York, NY 10001 US", 20s. chipotle: the address box behind
"FIND A CHIPOTLE" still not captured; dominos wall-like; doordash's
suggestion list never opens for our session. Suite 262/262.

### 2026-09-19 -- address gates: 6 of 9 open; date grids; score 9.0

chipotle joins (its box's only words were an aria-label, which logical
fields now carry) and shakeshack ("Select location" navigates to an
order-setup page with a "City, State, Zip Code" box). Of the nine
address-gated ordering sites: pizzahut, papajohns, grubhub, dunkin,
shakeshack, chipotle answer `set-location` with the location the site
switched to (grubhub with 15 restaurants); doordash and quicklly refuse
honestly (`value_not_accepted` -- their widgets clear anything not picked
from a suggestion list that never opens for our session); dominos renders
nothing to our session. Structured long tail: lugless and southwest now
search end to end, and a date field must read back the date asked for.

Score 8.9 -> 9.0: breadth 0.78 (six more sites answer; sweep-equivalent
~21/48 with every ok honest), reliability 0.97 (the wrong-date soft lie
closed). Left: the walled 13 (proxy switch, guard is live), doordash-class
suggestion lists, alaskaair's flight form, dominos.

### 2026-09-19 -- session-transport replays were falling back to a full browser run since the per-process session change

patagonia's contract replays from inside the browser session (its direct
fetch gets a "Hang Tight! Routing to checkout..." holding page). Since each
process got its own session, that session started on about:blank, the
in-session fetch was cross-origin and refused ("Failed to fetch"), and the
command quietly fell back to a full browser run: 22s, reported honestly as
`fellBackTo`, but 5x slower than it should be. The session is now put on
the site's origin first (its robots.txt) so the fetch is same-origin with
the session's cookies: patagonia 22s -> 4.3s. A holding page now reads as
a wall (`bot_check`) instead of `no_rows`. Suite 263/263.

### 2026-09-19 -- forms hygiene from alaskaair; only visible controls are fields; score 9.1

A label that is an unrendered i18n key ("Input label is undefined") is no
label; a UUID-named wordless box is generated; an "MM/DD/YYYY" placeholder
says date; a control that is display:none / visibility:hidden / inside
[hidden] or aria-hidden is not a field (a zero-size styled combobox input
still is -- lugless's form vanished under a size test). alaskaair's flight
form is now `search from=<text> to=<text> input-in-bib-input=<text>`: the
last is a visible companion input the site marks required, so the verb
refuses honestly with `missing_required_args`; its dates still group apart.
Long tail, left. united / doordash / pizzahut / southwest / grubhub / lugless
discover exactly as before.

Score 9.0 -> 9.1: four-metric 0.97 with patagonia's replay at 3-4s.

### 2026-09-19 -- sweep 19/48 after the night's fixes; the flaky class

48-site verb-aware sweep (location gates given a real street address):
19/48 ok (15 before), 7 by replay. New oks: lugless (structured, 4
quotes), grubhub (restaurants), papajohns, dunkin. Every ok honest;
enterprise's stale chrome replay for a flight-shaped call is now refused
(`unknown_args`) and a structured replay must have rows about its
arguments with no price exemption.

Then the run-to-run variance the sweep exposed:
- southwest failed 1 in 2 with the form fully filled: the submit click
  landed on a closing calendar overlay and did nothing, and okati read the
  form page. The submit is now the form's own button, counted as taken only
  when the url moves or rows appear (a validation message also changes the
  text), given 12s (a spinning results page restarts if pressed too early),
  then pressed once more. 3/3 after, ~68s each.
- a location switch and a spinning results page are polled (8s / 20s)
  before judging; pizzahut, chipotle, shakeshack pass by hand.
- grubhub: 1 in 3. On the failing runs its address suggestion list never
  renders, so no pick happens and the widget clears the box --
  `value_not_accepted`, honestly. Same class as doordash. The box's value
  is polled 3s before judging (the widget empties it while resolving).

Suite 264/264. Score stays 9.1.

### 2026-09-19 -- three rounds against the GPT-6 Astra review; 8.5, honest

Round 1 (e083846, 601ac98), round 2 (4765bff, 09a7b04, 4220c50), round 3
(ec992e8). Closed with tests: dates read back the year and the US order
(southwest had read back the wrong day and was about to search it as ok);
a suggestion must settle on what was typed -- a bare zip in zip position
("10001" had become "10001 57th Avenue South, Seattle": yesterday's
lugless quotes were New York -> Kennewick and counted as ok); no blind
Enter on a plain box; a submit is taken only on a url move or NEW rows;
`set-location` says ok only when the site moved AND lists results, or
shows the typed street / zip outside a refusal (else
`location_unconfirmed`); rescue never returns chrome, never returns
anything from a refusing page, and judges by argument values; a parked
sign-in stops every path; JSON rows carry absolute urls; a failed
counter-probe is not proof; the harness grades on parsed ok:true evidence.
Compiler: link-less result cards (a button and a price) are a family, so
flights and quotes are read deterministically.

Still partial by the reviewer's standard, and why it stays: generic code
cannot prove a results list honoured every constraint (rows are accepted
after a confirmed submit when they are not chrome and the page does not
refuse); KV cannot make the parked-login pointer atomic (two commands on
one account racing a parked sign-in -- rare); the proxy guard is an
estimate that fails closed (proxies stay off anyway).

Cost of the strictness: southwest and united now fail honestly more often
(their results pages are read unreliably; southwest's flow sometimes stops
at a dates step); grubhub / doordash flaky-honest. Harness 10/10 on all 16
runs. Suite 278/278, gold 99%. Score 7.5 (held) -> 8.5: reliability 0.90,
breadth 0.70, validation 0.85.

### 2026-09-19 -- proxies measured: not the lever

Sankalp said yes to proxies for the 14 walled sweep sites (with the 800 MB
guard). One sweep of 15 sites with residential proxies: 1 answered
(stitchfix, a page, not results); temu, therealreal, mcmaster, zillow,
seatgeek, livenation, lifemiles, uniqlo, ebay still `not_available`
(their walls fingerprint the headless browser, not the address); turo,
singaporeair, aa, qatarairways refuse honestly for missing structured
arguments (the sweep's fault, not a wall). Cost: 0 -> 89.8 MB of the 1 GB
in that one sweep, ~6 MB a page load (JS bundles; images already blocked),
i.e. ~130 loads before the cap. Switched back to the original seven
domains the same hour; the guard stays. Breadth on those sites is not a
launch lever; they stay honest.

### 2026-09-19 -- the cut, per both brainstorms (GPT-6 Astra + Grok 4.6)

Both said the same thing in different words: define 10 measurably, delete
the speculative success paths, test the honesty contract where it fires,
stop compiling the long tail. Done in this pass:
- Product rules, not heuristics: a structured search is `ok` only when the
  submit was seen to take AND the page displays every criterion it applied
  (places by name or as picks from the site's own list, dates by month and
  day) -- else `constraints_unconfirmed` with the rows read as diagnostics;
  a page with displayed criteria but no readable rows is `results_unread`,
  never `ok` with zero rows; `set-location` is `ok` only when the page
  shows the typed street or zip outside a refusal; the rescue runs for
  plain searches only and checks refusal before relevance; the filler
  makes no guesses (no ArrowDown/Enter on a widget with no match, no
  page-wide submit button, no second press); `open` refuses a non-2xx or a
  sign-in page.
- Sessions: the parked-login pointer is written and dropped with
  conditional ops inside the Durable Object (atomic); a parked session is
  handed out only to `login code` (`continueLogin`), any other command gets
  409 `sign_in_parked`; `reclaimSlot` deleted -- a full plan is a retryable
  failure, nothing is killed under a live command.
- The grader binds the answer to a returned row (title tokens + exact
  price) or a returned page, from parsed ok:true output with exit 0.
- Deleted: jev.mjs and its tests/docs/bench (a second-opinion API on the
  Amazon browser path; the code answers stand alone), `lucky` (search then
  `cart add` are two commands; agents chain), `.probe/`, LAUNCH.md,
  STATUS.md, the unused stagehand dependency, `reclaimSlot`. okati.mjs
  4247 -> 4069 lines. Suite 243/243 (34 jev/lucky tests went with them),
  gold 99%.
- Proxies measured and switched back (see above).
Honest cost: southwest (a flow that sometimes stops at a dates step),
united and lugless (results pages the reader cannot yet read live) now
fail honestly instead of passing on a fake match. Those are compiler work,
not evidence work, and they no longer gate honesty.
