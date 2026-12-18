# The four metrics, across sites

The numbers an agent pays when it uses okati instead of a browser: **agent
turns**, **wall-clock**, **model cost**, **input tokens** -- and whether the
answer was right. Measured by `bench/four-metrics.mjs`: an independent model
(gpt-4o-mini here; any OpenAI model by name) is given a task on a site and can
act ONLY by running okati commands. It sees okati's JSON and nothing else. Each
okati command is one agent turn; wall-clock is end to end with the model's
thinking; tokens and cost come from the API's own usage and the public price.

    OPENAI_API_KEY=... node bench/four-metrics.mjs gpt-4o-mini [tasks.json]

An acceptance failure here is a signal, never a number to explain away: it is
either a task that is wrong for the site, or a product defect. Each run below
says which, and what changed because of it.

## What the early runs found (runs 1-4, 2026-09-18)

Kept as one list; the tables are in git history (commits 0509869, 29c0f4d).

- **quicklly / njtransit replays answered with nav links as `ok: true`.** A
  false positive. Fixed generically: 3+ rows with no relation to the query
  and no prices are chrome (`rescue.looksChrome`), on a replay and on a
  search page; a rejected replay goes to the browser and re-opens learning.
- **The stricter rule broke two correct sites**, caught by the next run:
  "fares" did not match "Fare Structure" (relevance now matches
  plural/singular stems) and a wikipedia *document* replay was judged by its
  in-article link clusters (a document is judged by its title).
- **The model copied a `next` hint verbatim** -- `okati caltrain.com   see
  what this site can do` -- and okati spent 40s in the browser looking for a
  verb called "see". Hints are now `okati site cmd  # why`, a command and a
  shell comment.
- **caltrain's answer was the site's own bad page title** for `/fares`; the
  task now asks for the URL. Not a product defect.

## 2026-09-18, run 5 (commit e34e58d, hint fix in): gpt-4o-mini 10/10

| site | ok | turns | wall | okati time | input tokens | cost | via |
|---|---|---|---|---|---|---|---|
| amazon.com | yes | 1 | 5.1s | 2.1s | 2060 | $0.0003 | replay |
| patagonia.com | yes | 1 | 23.8s | 22.0s | 1910 | $0.0003 | session replay |
| converse.com | yes | 1 | 4.3s | 2.4s | 1755 | $0.0003 | replay |
| bonobos.com | yes | 1 | 2.2s | 0.9s | 1602 | $0.0003 | replay |
| swarovski.com | yes | 1 | 3.2s | 1.4s | 1833 | $0.0003 | replay |
| pangobooks.com | yes | 1 | 3.3s | 1.7s | 2413 | $0.0004 | replay |
| quicklly.com | yes | 1 | 23.2s | 21.5s | 1927 | $0.0003 | browser |
| njtransit.com | yes | 1 | 21.9s | 20.4s | 1427 | $0.0002 | browser |
| caltrain.com | yes | 3 | 32.1s | 29.5s | 2232 | $0.0004 | browser, replay |
| en.wikipedia.org | yes | 1 | 3.0s | 1.3s | 1275 | $0.0002 | replay |

mean turns 1.2 · mean wall 12.2s · mean input tokens 1843 · total cost $0.0029

## 2026-09-18, run 6 (commit e15101a): gpt-4o 10/10

| site | ok | turns | wall | okati time | input tokens | cost | via |
|---|---|---|---|---|---|---|---|
| amazon.com | yes | 1 | 3.1s | 1.6s | 2063 | $0.0056 | replay |
| patagonia.com | yes | 2 | 23.8s | 21.9s | 2330 | $0.0061 | session replay |
| converse.com | yes | 2 | 2.9s | 1.3s | 2150 | $0.0056 | replay |
| bonobos.com | yes | 2 | 2.9s | 1.1s | 2012 | $0.0053 | replay |
| swarovski.com | yes | 2 | 3.0s | 1.3s | 2360 | $0.0062 | replay |
| pangobooks.com | yes | 2 | 4.2s | 2.4s | 2826 | $0.0073 | replay |
| quicklly.com | yes | 2 | 24.5s | 22.2s | 2506 | $0.0066 | browser |
| njtransit.com | yes | 2 | 21.7s | 19.9s | 1839 | $0.0049 | browser |
| caltrain.com | yes | 2 | 3.2s | 1.4s | 1621 | $0.0043 | replay |
| en.wikipedia.org | yes | 1 | 2.8s | 1.2s | 1274 | $0.0038 | replay |

mean turns 1.8 · mean wall 9.2s · mean input tokens 2098 · total cost $0.0557

gpt-4o looks before it leaps: it runs `okati <site>` first, then the command
(2 turns); gpt-4o-mini guesses a command straight away (1 turn when it guesses
right, 3 on caltrain when it did not). Either way the site answers in one
command once the model asks for one.

Run 5 surfaced one more index defect behind caltrain's 3 turns: a guessed
verb ("list", "see") was being SAVED as a synthetic verb and pushed to the
shared index as the site's vocabulary. Fixed: a synthetic verb is never
remembered, scrubDoc drops synthetic verbs in both directions unless the
rescue proved them, and `find`/`lookup`/`query` resolve to `search` by name.

## 2026-09-18, run 7: Claude Haiku 4.5, 10/10

Two Claude Haiku 4.5 subagents (five tasks each), same rules: okati only,
`next` hints are commands. Tokens here are the subagent's whole budget
(its own reasoning and tool scaffolding included), so they are an upper bound
and not comparable to the OpenAI columns; turns and wall are.

| site | ok | turns | wall | answer |
|---|---|---|---|---|
| amazon.com | yes | 2 | 8s | Anker USB C Hub, 4-in-1 at $12.99 |
| patagonia.com | yes | 2 | 26s | M's Houdini® Jacket at $119 |
| converse.com | yes | 2 | 5s | Retro Track Jacket |
| bonobos.com | yes | 2 | 5s | Mercer Jacket at $199 |
| swarovski.com | yes | 2 | 6s | A BATHING APE® Shark Hooded Varsity Jacket |
| pangobooks.com | yes | 2 | 11s | Python Programming |
| quicklly.com | yes | 2 | 27s | Haldirams Paneer Makhani - Minute Khana |
| njtransit.com | yes | 2 | 27s | Train Schedules \| New Jersey Public Transportation Corporation |
| caltrain.com | yes | 2 | 6s | https://www.caltrain.com/fares |
| en.wikipedia.org | yes | 2 | 6s | developing the theory of relativity |

10/10 · 2.0 turns (it always lists commands first, then runs one) · ~36k
subagent tokens per five tasks. Three model families, thirty task runs, all
correct.

## 2026-09-18, run 8: gpt-4o-mini 10/10 under stricter grading

After the adversarial review (bench/reviews/2026-09-18-learn-loop-and-metrics-gpt56sol.md)
the harness grades with AND (a product **and** its price) and parses the
model's line like a shell (quotes group, `#` starts a comment), so a copied
hint runs the real command. Same ten sites: 10/10, 1.4 turns, ~2.0k input
tokens, $0.0003/task, 16.3s mean wall (njtransit and caltrain each spent a
guessed verb first; bonobos took one browser run to re-verify its contract
after the contract shape changed, then replayed at 580ms).

## 2026-09-18, run 9: regression pass, gpt-4o-mini 10/10

No product change between runs 8 and 9. 10/10, 1.4 turns, ~2.0k input
tokens, $0.0003/task, 14.8s mean wall; replay load slice 20/20 at 20-way,
p95 3.0s. Same shape as run 8, so the numbers are stable, not lucky. The
one recurring cost -- a guessed verb on njtransit/caltrain, 30s of browser
each -- is now answered instantly with the site's vocabulary when the site's
search is already known (the rescue remains for sites where discovery found
no search).

## 2026-09-18, run 10: Grok 4.6 (cursor-agent), 10/10

Same ten tasks, same rules, Grok 4.6 through `cursor-agent -p --force`.
10/10, 2.1 turns (lists commands first, like gpt-4o and Haiku; one `open <n>`
on njtransit to confirm the page), 5-48s wall; tokens are not exposed by the
harness. Four model families now: gpt-4o-mini, gpt-4o, Claude Haiku 4.5,
Grok 4.6 -- 40 task runs, 40 correct.

| site | ok | turns | wall | answer |
|---|---|---|---|---|
| amazon.com | yes | 2 | 10s | Anker USB C Hub, 4-in-1 -- $12.99 |
| patagonia.com | yes | 2 | 27s | M's Houdini Jacket -- $119 |
| converse.com | yes | 2 | 5s | Retro Track Jacket |
| bonobos.com | yes | 2 | 5s | Mercer Jacket -- $199 |
| swarovski.com | yes | 2 | 6s | A BATHING APE Shark Hooded Varsity Jacket |
| pangobooks.com | yes | 2 | 5s | Python Programming |
| quicklly.com | yes | 2 | 26s | Haldirams Paneer Makhani ($5.69) |
| njtransit.com | yes | 3 | 48s | Train Schedules (https://www.njtransit.com/train-to) |
| caltrain.com | yes | 2 | 7s | https://www.caltrain.com/fares |
| en.wikipedia.org | yes | 2 | 5s | the theory of relativity; photoelectric effect, 1921 Nobel |

## 2026-09-18, run 11: gpt-4o-mini 10/10, guessed verbs answered locally

After a made-up verb on a site with a known search is answered at once:
10/10, 1.2 turns, mean wall **9.3s** (run 9: 14.8s). caltrain 34.3s -> 3.3s,
njtransit 45.2s -> 23.3s -- the guess still costs a turn, but 0ms instead of
30s of browser. Browser load slice 5/5 at 5-way with per-process sessions.

## 2026-09-19, run 12: gpt-4o-mini 10/10 after the session-transport fix

10/10, 1.3 turns, 9.4s mean wall, ~2.0k input tokens. patagonia's
session-transport replay had been silently falling back to a full browser
run since sessions became per-process (a fresh session starts on
about:blank, so the in-session fetch was cross-origin); the session is now
put on the site's origin first. Manually patagonia replays in 3.2-4.3s
(was 22s); this run still caught one 22s browser fallback on it before the
fix landed. npmjs, the other session-transport site, replays in 2.8s.

## 2026-09-19, run 13: gpt-4o-mini 10/10 after the submit and polling changes

10/10, 1.3 turns, 9.9s mean wall, ~2.0k input tokens; browser load slice
5/5 at 5-way (patagonia now replays inside the slice). Every task is traced
from this run on, so a second turn (patagonia: a replayed search, then a
browser `open` for the price) is visible without a failure.

## What the tables say

- **Turns:** 1-2. One command, one answer; a cautious model spends one more
  turn listing the site's commands first.
- **Wall-clock:** a learned site answers in 2-4s end to end; an honest
  browser run is 20-25s.
- **Tokens / cost:** ~1.7-2.1k input tokens per task; $0.0003 on
  gpt-4o-mini, $0.0056 on gpt-4o. The measured chrome-devtools-mcp baseline
  (`benchmark-chrome-devtools-mcp.md`, one Amazon task): 68 model turns and
  3.1M input tokens against okati's 5 and 57k on the same task.

## Load (`bench/load.mjs`), 2026-09-18

| slice | concurrency | ok | via | p50 | p95 | note |
|---|---|---|---|---|---|---|
| replay (6 learned sites) | 20 | 20/20 | replay | 2.4s | 3.3s | |
| replay | 50 | 50/50 | replay | 5.2s | 6.1s | bound by spawning 50 node processes locally, not the service |
| browser (5 sites) | 5 | 4/5 | browser | 17s | 22s | while two agents also held sessions; njtransit `browser_failed`, not reproduced alone |
| browser | 5 | 5/5 | browser | 20s | 22s | |
| browser | 10 | 8/10 | browser | 11s | 22s | **both quicklly runs died at 3.5s: "Target page, context or browser has been closed"** |
| browser, after fix | 10 | 10/10 | browser | 20s | 22s | |

The 8/10 was a real defect, not load: the service handed two concurrent
commands on one account and domain the SAME browser session, and the first
to finish released it under the second. The sign-in lives in the account's
persisted Browserbase context, not in the session, so the service now gives
every process its own session (already signed in) and reuses one only while
a sign-in is parked waiting for a code. Plan concurrency is 25; the
Developer-plan budget is unchanged because sessions were already released at
the end of every command.

## Next

- Bound the unknown-verb rescue (still ~30s when a model guesses).
- Bound the unknown-verb rescue (still ~30s when a model guesses).
- Add the walled sites once the proxy budget decision is made.
