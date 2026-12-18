# Cold multi-site trial, 2026-09-18

`node bench/sites.mjs` run cold against twelve sites nobody hand-coded. Honest
state of the generic path the night before launch. Only wikipedia.org and
npmjs.com learned a subcommand and replayed it without a browser.

| site | menu verbs | search | replayed? | why not |
|---|---|---|---|---|
| wikipedia.org | 1 | yes | YES | server-rendered, clean |
| npmjs.com | 5 | yes | YES | server-rendered, clean |
| target.com | 4 | yes (browser) | no | rows come from a JSON XHR (redsky), not the HTML |
| stackoverflow.com | 6 | yes (browser) | no | 0 rows extracted; list markup not a link cluster |
| walmart.com | 7 | browser FAIL | no | search landed on a page the extractor read as 0 rows |
| etsy.com | 4 | yes (browser) | no | plain replay 403; session-fetch tier added after this run |
| united.com | 1 | yes (browser) | no | 2 rows only; app-rendered |
| ebay.com | 0 | no | no | homepage served an error/bot page at discovery |
| alibaba.com | 0 | no | no | homepage bot wall |
| apple.com | 1 | no | no | search is a button/overlay, not a <form> discovery sees |
| bestbuy.com | 2 | no | no | interstitial / search not discovered |
| github.com | 4 | no | no | search is a role=combobox opened by a button |

Three gaps, all generic, none amazon-specific:

1. JSON-rendered results. The rows are in an XHR the page fires, not in the
   HTML document. Replaying the document URL finds nothing. This is the anchor
   problem in docs/vision.md and it is the biggest lever: most modern retail is
   here.
2. Search not discovered. A search opened by a button, a role=search combobox,
   or a lone input outside a <form> is missed. Discovery only reads <form>s and
   nav links.
3. Bot walls at the front door. ebay and alibaba served an error page to the
   discovery browser itself.

## Wider crawl, 2026-09-18 (55 public sites, sequential)

`bench/crawl.mjs` over 55 public sites on one enrolled account. Honest tally:

- 7 learn and replay without a browser: wikipedia.org, npmjs.com,
  pubmed.ncbi.nlm.nih.gov, scholar.google.com, letterboxd.com, samsung.com,
  zappos.com.
- ~33 answer in the browser (real results) but do not yet replay, because the
  replay verify sees rows_differ (live ranker drift between two calls),
  no_rows (a consent/bot page answers a plain request), or bot_check
  (target, walmart, etsy, homedepot, nytimes are here).
- The rest either extract 0 rows in the browser (the generic link-cluster
  reader misses their result markup: imdb, arxiv, goodreads, bing, ebay) or
  have no discoverable search because it is a button/combobox, not a <form>
  (github, apple, bestbuy).

Note on the raw run: about 22 sites "fast-failed" in <1s during the parallel
run. That was NOT the sites; it was okati serving one browser at a time
(Browserbase project concurrency = 1) so concurrent session creates collided.
Run solo, those same sites discover fine. Raising the project concurrency to
the plan's 25 removes this entirely (see browserbase-developer-plan note).

Three generic levers, in impact order, none amazon-specific:
1. Replay verify is too strict for live-ranked pages: accept a JSON-anchored
   contract even when a few rows drift, and prefer the JSON endpoint over
   re-reading HTML wherever the page fired one.
2. The generic row reader misses some result markup (n=0 on content sites).
3. Formless search (button/combobox) needs Stagehand observe to find the box.
