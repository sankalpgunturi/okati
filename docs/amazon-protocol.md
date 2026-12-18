# What amazon.com actually sends

Measured on 2026-09-16 by recording a live signed-in Browserbase session at the
CDP layer, reducing each okati operation to the smallest request Amazon still
accepts, replaying it from a Node process on a different machine and a different
IP, and then doing the whole thing again after a deliberate sign-out and a fresh
sign-in. Every number below came from that run. Nothing here is inferred from
documentation, because there is none.

The machine-readable result is `schemas/amazon.com/v1/`. This file is why.

## There is no JWT

The working theory going in was that signing in mints a token which later calls
carry in a header. It does not. Amazon authenticates with **cookies alone**.

A request carrying nothing but a `Cookie` header - no `Authorization`, no
bearer, not even a `User-Agent` - returned the signed-in cart. The same URL with
no cookie returned zero rows. Dropping `user-agent`, `accept` and
`accept-language` one at a time changed nothing, so the browser-shaped headers
okati sends are camouflage rather than a requirement Amazon enforced.

The jar was minted inside a Browserbase datacenter browser and replayed from a
residential connection. Amazon did not object.

## Signing out separates the credential from the device

Fingerprinting every cookie before and after a real sign-out and sign-in (SHA-256
prefixes, never values) split the jar cleanly in two:

| rotated on a new login | survived the logout |
| --- | --- |
| `at-main`, `sess-at-main`, `sst-main`, `x-main`, `sso-state-main`, `session-token`, `rxc`, `csm-hit`, plus new `id_pk` / `id_pkel` | `session-id`, `session-id-time`, `ubid-main`, `sid`, `skin`, `lc-main`, `i18n-prefs`, `rx`, `aws-waf-token` |

Ten rotated or new, nine unchanged. The useful surprise is that **`session-id`
is not the credential**: it survived a full sign-out, so it identifies the
device rather than the login. The `*-main` family is what actually authenticates.

That split is the whole reason a schema is worth writing down. The stable half
is a contract; the rotating half is per-login state that belongs in a 0600 file
outside the repo and nowhere else.

## There is barely any API

Every okati read is **one HTML document GET**. Not a JSON endpoint, not GraphQL.

Each page then fires 30 to 42 further first-party requests - Rufus, `acp`
carousel widgets, `prime-ajax` metrics, cross-border interstitials, `dram`
lazy-load blobs - and okati reads none of them. Cutting them out is most of the
speedup.

| operation | request | in-browser | direct |
| --- | --- | --- | --- |
| search | `GET /s?k=` | 150ms | ~1.2s |
| product | `GET /dp/{asin}` | 334ms | ~2.0s |
| offers | `GET /gp/product/ajax/aodAjaxMain` | - | ~0.9s |
| reviews | `GET /product-reviews/{asin}` | 505ms | ~0.3s |
| orders | `GET /your-orders/orders` | 314ms | ~0.4s |
| cart | `GET /gp/cart/view.html` | 143ms | ~1.2s |

The direct column is larger than the in-browser one for the big pages because it
includes transferring 2.5MB over a home connection, which Browserbase does on a
datacenter link. The saving is not the request; it is everything a browser does
around it.

## Three things only the traffic could tell us

**`offers` was fetching the wrong page.** `/gp/offer-listing/{asin}` 301-redirects
to `/dp/{asin}/ref=olp-opf-redir?aod=1`, a 2906KB document containing **zero**
offers. The offers arrive afterwards in an AJAX fragment,
`/gp/product/ajax/aodAjaxMain?asin=...&pc=dp`, which is 268KB and holds 290 of
them. okati only ever saw offers because the browser fired that second request
on its own.

**The add-to-cart form lies about where it posts.** Its `action` is
`/gp/product/handle-buy-box/{ref}`, and that URL returns 404. Amazon's own
JavaScript rewrites it to `/cart/add-to-cart/{ref}` before submitting. The real
endpoint appears nowhere in the markup.

**The same form ships a purchase button.** `submit.buy-now` sits immediately
after `submit.add-to-cart`. A serializer that takes every input places a real
order. `direct.FORBIDDEN_FIELD` refuses every `submit.*` field except
add-to-cart, as a rule rather than an allow-list, so a field Amazon has not
shipped yet is refused on arrival.

## A 200 is not an outcome

Both cart mutations return HTTP 200 for requests they silently ignore.
`cart remove` returns a complete, plausible JSON manipulation response while
doing nothing at all. Four different wrong bodies earned a 200:

- `type: "delete-active"` - 200, no removal
- `type: "deleteActive"` - 200, no removal
- boolean flags instead of numbers - 200, no removal
- `price` as the string the attribute holds - 200, no removal

The literal the endpoint accepts is `"DELETE_START"`, every flag in an
`activeItems` element is a **number** 1/0, and `price` is a **number**. The
request must also echo the client's entire view of the cart back, an array that
is published nowhere in the HTML and is assembled by page JavaScript from each
row's `data-*` attributes.

So no mutation in okati is judged by its own response. It is judged by reading
`/gp/cart/view.html` afterwards. That is the single most important line in
`direct.mjs`.

## A signed-out cart looks exactly like an empty one

`/gp/cart/view.html` while signed out returns 200 with zero rows. On row count
alone that is indistinguishable from a cart that is genuinely empty, and both
okati paths reported "your cart is empty" to a signed-out user until this was
measured. The only discriminator is the sign-in CTA the page carries, which is
now `success.signedOutMarker` in the cart and orders schemas.

`/your-orders/orders` is the honest cheap probe: signed out it redirects to
`/ap/signin`, which makes it the one read that proves a jar is still alive.

## What this does not do

Browserbase remains the only thing that can **create** a session, and since
2026-09-16 it is reached through okati's own service rather than from the
client: the client holds an okati token, and the vendor key never leaves the
service. Nothing in this document changes as a result. The jar, the schemas and
the direct path are about amazon.com's protocol, not about who opened the
browser. The direct
path replays one; it cannot sign in, cannot answer an MFA prompt and cannot
clear a robot check. Every one of those returns a fallback reason and the
browser answers instead.

`cart add` still costs four round trips - read cart, fetch product page for the
CSRF token and offer id, post, read cart again - because the token is minted per
page load and the outcome has to be verified. It is 6.1s rather than the 365ms
the POST alone takes, and still faster than the browser's 10.2s.
