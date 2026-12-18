# The compiler gold-standard scoreboard

The litmus test from docs/vision.md, made runnable: `node bench/gold/diff.mjs`
runs the GENERIC compiler and the hand-written amazon reader on the SAME
captured search page (bench/gold/amazon-search.html, 24 real cards) and scores
how close the generic output is to the hand reader, field by field. Offline and
deterministic, so every compiler iteration is measured the same way. Goal: get
the generic path to match (then beat) the hand reader with no hand-written code.

## Baseline (2026-09-18, first run)

```
rows matched by asin:  15/15   (100% -- the generic path finds every product)
price:                 15/15   (perfect)
was:                   11/12   (near-perfect)
title:                  0/15   (BROKEN: on raw HTML it grabs the price text, not the name)
rating:                 0/15   (MISSING: not extracted from raw HTML)
reviews:                0/15   (MISSING)
sponsored ads leaked:   14     (the hand reader drops 5 and counts them; generic keeps them)
URLs bloated (>120ch):  30/30  (generic keeps 300-token tracking URLs; hand reader omits URL)

FIELD SCORE: 36%
```

## Why raw HTML differs from the live browser run

The replay path reads RAW HTML (direct.request), not a rendered DOM. On the raw
page amazon's rating lives in an `a-icon-alt`/aria-label span and the card's
first text run is the price block, so the generic reader's "first heading/line"
title heuristic grabs the price and the "X out of 5" text is not where it looks.
A rendered browser DOM populates these differently, which is why the live run
looked better. The compiler must be good on RAW HTML, because that is what a
replay contract runs against.

## The climb (each closes a measured gap)

1. Title: pick the product link's own text / longest non-price, non-rating line.
2. Rating + reviews: read "X out of 5" and the count from the card's full text
   and aria-labels, generically.
3. Sponsored: detect and drop sponsored rows (a "Sponsored" label, or the ad
   markers in the result URL), and count them, like the hand reader.
4. URL: strip tracking params from result URLs in the caller (identity.
   stripTracking), which the hand reader effectively does by emitting none.

Re-run bench/gold/diff.mjs after each; the field score is the number to move.

## Result: reached (2026-09-18)

The climb is done. `node bench/gold/diff.mjs` now reports:

    rows 100%  fields 99%  sponsored-clean yes  urls-clean yes
    title 15/15  price 15/15  rating 15/15  reviews 15/15  was 11/12

Field score went 36% -> 99% with NO handcrafted amazon selectors. What moved it:

1. **Card detection was the whole game.** The old "biggest cluster of links"
   rule picked amazon's "Leave ad feedback" rows, not product cards, so no
   downstream field could be right. The fix: pick the tightest repeated family
   -- the sibling cluster where count ~= distinct links ~= headings (each
   member has exactly one result link and one heading). That 1:1:1 shape is
   what a result card is. Sites with no headings fall back to the old rule.
   The bucketing text cap was also raised (1200 -> 8000) so amazon's ~2500-char
   card was not filtered out before clustering even saw it.
2. **Title/rating/reviews** then read cleanly off the correct card: longest
   non-price line for the title, "X out of 5" plus the count from text and
   aria-labels.
3. **Sponsored** dropped by the standalone "Sponsored" label/aria convention.
4. **was** read from any strikethrough signal (<s>/<del>/<strike>, a
   line-through style, or a strike/list-price attribute), nested value included
   -- amazon marks it `data-a-strike="true"`.
5. **URL hygiene** is the caller's job: shapeResults cleans each result URL with
   identity.stripTracking before the agent sees it; the diff measures that same
   clean URL.

The one remaining `was` miss is a card with no strike markup at all (a bare
"List:" figure); it is not recoverable generically without label parsing, and
is left rather than special-cased.
