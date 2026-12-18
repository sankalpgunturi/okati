# What okati is, and the technology behind it

Written 2026-09-17, the day the product was cut back to amazon.com over a CLI
and the plan for everything after was decided. This is the document to read
before any other in this folder. `queries.md` and `schema.md` derive from it.

## Keep it simple, stupid

This is the first principle and it outranks every other one in this file.
When a design grows a table, a store, a mode or a job, the question is not
whether it is correct but whether the product needs it to do what the
transcript below shows. If not, it is written down and not built. What the
product does need is all of it: learning and execution are one product, and
it ships whole.

## The pitch

Agents act on the web without opening a browser. An agent runs one command
and gets a few hundred tokens of JSON back, with the next things it can do
listed at the bottom. Faster than a browser, simpler than a browser, and
reliable, because `ok` means the thing happened, not that the process
survived.

```
npm install -g okati
okati amazon.com search "guitar capo"
okati amazon.com cart add 1
```

That is the entire call to action. No account to open, no key to paste, no
login to okati. The one line the landing page needs to say is how to install
it, and under that, live, three numbers: how many installs, how many commands
run, how many sites indexed.

## Launch, thought backwards

okati is launched when it is on Product Hunt, Twitter and LinkedIn with a
demo and the install line above. Everything built between now and then is
judged by whether it makes that demo true.

Success is measured by three counters, shown live and without login:

1. installs, counted as the first successful command from a new device
2. commands run, every `okati <site> <subcommand>` anywhere
3. sites indexed, counted as domains with at least one verified contract

Per site and per command, the count of how often each one is run is
collected from day one. It orders every menu, and it is the stat that says
which sites are doing well. It is not published on the website; the three
totals are.

## The business

Closed source. Free for individuals, with no limit worth mentioning. Paid
deals for enterprises, later, when one asks. The method is talked about
openly and the code is not given away. What makes that possible is that the
valuable part is not on any laptop: the index and the compiler live behind
the service, and the client on npm is a thin executor that fetches what it
needs per command.

## The one test every decision passes

Can an LLM understand this and act on it? If yes, do it that way. If no,
find another way. Agent-first, and a human at a terminal is served by the
same surface. Nothing in this product has a login wall, a dashboard, or a
step that needs a person in a browser.

## The experience, before and after a site is known

An agent's experience on a site okati has never seen must be identical to
its experience on a site a thousand people have used. Same commands, same
JSON, same next moves. The only difference is time, and it is reported in
the response, never hidden and never explained away.

Day one on target.com, nobody has touched it:

```
$ okati target.com
target.com  Target : Expect More. Pay Less.

commands:
  search <query>     ...
  cart               ...
  login <email>      ...
  (14 more: --page=2, --find <word>)

$ okati target.com search "running shoes"
{"ok":true,"command":"search","count":24,"results":[...],
 "next":["okati target.com cart add <n>", ...],"ms":31400,"via":"browser"}
```

A month later, the same two commands return the same bodies with
`"ms":1900,"via":"replay"`. The menu is longer, because more of the site has
been walked. Nothing else moved.

Rules that make the transcript hold:

- **One output contract per kind of page, owned by okati.** The browser path
  and the replay path both target it. They cannot drift apart.
- **The menu comes from the site.** Subcommands are named from the controls
  the page itself presents. okati holds no opinion about what a site is for.
  A newspaper's menu is its sections, a bank's is login, a store's is search.
- **Ranked by use, then by the page's own order.** Until anyone has run a
  subcommand, the page's order stands. After that, counts decide. Menus are
  paginated and searchable, never cut to a fixed number.
- **The browser is the silent fallback.** When a replay fails, the agent
  never sees that failure. okati opens a browser and does the thing there.
  The only errors an agent ever sees are the site's own outcomes: wrong
  password, captcha, sold out.
- **A fallback is also a repair.** The browser run that covered for a failed
  replay is a fresh capture of the same move, and it recompiles the route.

## amazon.com is the gold standard the compiler has to reach

amazon.com is compiled by hand today: nine request contracts in
`schemas/amazon.com/v1/`, measured off live traffic, and parsers that return
Amazon's own fields as numbers. That work is not the product. It is the
answer key.

The compiler described below is run against amazon.com first, and its
output is diffed against the hand-written contracts and against the JSON
the hand parsers return for the same commands. Where they differ, the
compiler is wrong, and it is iterated until they do not. Only then is it
pointed at a site nobody has hand-compiled. This is the first test in the
test-first plan, and it is the one that says whether the technology is
real: a compiler that cannot reproduce four days of careful hand work on
one site cannot be trusted with the web.

One measurement precedes even that: whether a request captured in
Browserbase replays from a plain process against a site behind Akamai or
PerimeterX, which amazon.com is not. If it does not, the replay runs as a
fetch from inside a warm browser session instead, which is slower than a
laptop and far faster than driving a page. Either way the transcript holds.

## The technology

okati is two products in one: learning and execution. They share one
command surface. There is no learn subcommand and no learn mode an agent can
see.

### The index is a graph of pages and subcommands

A **page** is a place an agent can stand, identified by its URL shape and
the controls on it, not by a URL. Two users on the same results page with
different queries are on the same page. A **subcommand** is a control on a
page: a form, a link, a button, named from its own label. It has two lives.
*Declared* means someone saw it on the page: name, argument shape, selector,
nothing else. It costs nothing. *Compiled* means someone ran it and the
compiler produced a verified **contract**: the request to replay, what it
needs from earlier pages, how to read what it lands on, and where it lands.

Only subcommands people run get compiled. The menu lists everything the page
declares; the index holds only what was walked. That is the line between
opening every door on the web and polluting the index with rooms nobody
entered.

### The first time anyone runs a subcommand

1. Stagehand performs it in a Browserbase session from the agent's words or
   the declared control. Its `observe` gives the landing page's menu, its
   `extract` gives the rows the agent is looking at, in okati's contract.
2. The agent gets its answer from that session immediately. Everything below
   happens after, behind the service.
3. A CDP capture recorded every request the move fired. Out of hundreds, the
   one that matters is the one whose response body overlaps most with the
   rows the agent saw, measured as shared tokens rather than exact strings,
   because titles are truncated on screen and prices are split across
   spans. That anchor is arithmetic, not a judgment.
4. Sampler sessions run the same move with different inputs at the same
   time. Diffing the captures separates input parameters from session
   material from constants.
5. A frontier model writes the contract from that evidence: request
   template, parameter classification, extraction map, dependencies, name
   and description. It proposes; it does not decide.
6. Verifier sessions replay the proposed contract from a clean context. It
   is stored as verified only if the replay reproduces the rows on every
   sampled input. Otherwise it is dropped and the browser keeps covering.
7. Jev sits at every cheap decision: which anchored response is the data
   call, whether replayed rows are coherent, whether two pages are one
   place, whether a mutation happened. It returns probabilities and
   choices, never strings, and it fails open to the code's own answer.

The next agent to run that subcommand, anywhere, replays one HTTP request.

### Getting off a passkey wall

A passkey or WebAuthn sign-in cannot be driven: there is no fingerprint reader
and no security key in a datacenter browser. But a site that offers a passkey
almost always keeps a way back to a factor okati can drive: a password, then a
TOTP or an emailed OTP, which are supportable because okati parks the session
and the human or a password manager supplies the code.

Getting back to that path is not something to do by matching button labels;
which link means "use a password instead" is exactly the intuitive judgement a
rule gets wrong. So this is a classic stuck-go-to-the-browser fallback: okati
detects the passkey screen cheaply and deterministically (that part is a rule),
and then hands the browser to Stagehand v4 with the intent "sign in with a
password instead", letting it find and take the affordance. The deterministic
detector knows when we are stuck; Stagehand does the unintuitive step. This is
the same shape as every other fallback here: the fast, certain path first, the
browser and a model only where certainty runs out.

Stagehand v4 is okati's designated browser fallback for anything the
deterministic path cannot do, not only this. It runs in the Browserbase session
okati already holds, and its results are cached on Browserbase's side so a
repeated action skips the model. Wiring it in is the next build step; the rule
it serves is written here so it plugs into a shape already decided.

### What is deliberately not learned

Nothing outside the move that was asked for. No crawling, no speculative
compilation of neighbouring subcommands, no background jobs. The one
exception is the paired read that confirms a mutation, because a cart add
without a cart read is a lie waiting to happen.

### Where things live

- The index, relational and domain-scoped, in Cloudflare D1.
- One small cached document per domain in KV, the menu and page structure,
  fetched by the client with an ETag. Contracts are fetched one at a time
  when a subcommand is run and cached locally by version.
- Counters in one Durable Object with SQLite: commands run, installs, sites
  indexed, per day, per domain, per subcommand, never per user. The website
  reads them directly.
- Sessions and cookies in the account's browser context and its local jar.
  The index names what a contract needs and never holds it.
- Nothing personal in the shared index. Requests are stored as names and
  classifications, never values. Names and paths taken from a page are
  scrubbed, and anything first seen behind a login stays private to the
  account that saw it until a second account produces the same signature.
  Two strangers do not share an address, so what two accounts both saw is
  generic by construction.
- Where an agent is currently standing, and the last rows it saw, on the
  laptop only.

### The stack

JavaScript on node, no rewrite. Stagehand, Playwright and the Browserbase
SDK are JavaScript-native, and the existing 3,000 lines and 140 tests are
verified against a real account. No CLI framework, because the command tree
is whatever the index says for that site. zod for the output contracts,
because Stagehand's `extract` takes the same schema the replay path is
validated against.

## What is not built, on purpose

Checkout. Open source. A graph database. Speculative indexing. A separate
learn command. A dashboard.

## How work proceeds

Backwards. First this document. Then `queries.md`, the questions the store
must answer. Then `schema.md`, derived from the queries. Then tests: the
transcript above pinned on amazon.com and on a site okati has never seen,
and the gold standard diff of the compiler's amazon.com against the hand
compile. Then the code that makes the tests pass.
