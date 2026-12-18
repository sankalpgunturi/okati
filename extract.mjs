// One extractor, two runtimes.
//
// The generic result reader used to live inside okati.mjs as a closure handed
// to page.evaluate, so it could only ever run in a browser. It now takes the
// document and the page's URL as arguments and references nothing else, which
// means the same function runs inside a Browserbase page and inside linkedom
// in a plain node process. That is what lets a replayed HTTP response produce
// the same rows the browser produced, graded by the same code.
//
// It must stay self-contained: page.evaluate ships it as source text, so it
// cannot close over anything in this module.

export const extractRows = (document, baseHref, limit = 15, query = '') => {
  const money = /(?:[$£€₹]\s?\d[\d,]*(?:\.\d{2})?)/;
  const textOf = (el) => (el?.innerText ?? el?.textContent ?? '').trim();
  const abs = (href) => { try { return new URL(href, baseHref).href; } catch { return null; } };
  const sig = (el) => `${el.tagName}.${(typeof el.className === 'string' ? el.className : '').split(/\s+/).slice(0, 3).join('.')}`;
  const buckets = new Map();
  // A candidate carries a link -- or, for the link-less result cards of a
  // flight or quote list, a button and a price.
  const MONEY_HINT = /[$£€₹]\s?\d/;
  for (const el of document.querySelectorAll('body *')) {
    const text = textOf(el);
    // (The price may sit in an aria-label or a visually hidden span, which
    // innerText omits; the money hint reads the raw textContent.)
    if (!el.querySelector('a[href]') && !(el.querySelector('button,[role=button],input[type=submit]') && (MONEY_HINT.test(text) || MONEY_HINT.test(el.textContent ?? '')))) continue;
    if (text.length < 15 || text.length > 8000) continue;
    const k = sig(el);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(el);
  }
  const linkOf = (el) => abs(el.querySelector('a[href]')?.getAttribute('href') ?? '');
  const HEADING = 'h1,h2,h3,h4,[role=heading]';
  // Sites that skip heading tags still mark the title semantically -- a web
  // convention (class="title", itemprop="name"), not a site rule. arXiv puts the
  // paper title in <p class="title"> and the first link is the arXiv ID. The
  // hint is consulted only when there is no real heading, so pages with h-tags
  // (amazon, shops) are untouched.
  // ...and the BEM-style name/title classes most product grids use
  // (product-tile__name, product-title, item-name): patagonia's tiles have no
  // heading tag at all, and without this the title came from the tile's
  // flattened text, badges first.
  const TITLE_HINT = '[class*="title"],[class*="Title"],[itemprop="name"],[class*="__name"],[class*="product-name"],[class*="product-title"],[class*="item-name"],[class*="item-title"],[class*="tile-name"]';
  // The element may itself be the heading (a card that is an <h2>, or whose
  // link is the heading). querySelector only looks at descendants, so check the
  // element too -- otherwise real cards score as headingless. (gpt-5.6-sol review)
  const headingOf = (el) => (el.matches?.(HEADING) ? el : (el.querySelector(HEADING) ?? el.querySelector(TITLE_HINT)));
  // Cluster tightness counts REAL headings only. Letting the class hint count
  // here made a 3-item nav strip (class*="title") outrank Wikipedia's headless
  // results. The hint is for reading a card's title, not for choosing the cards.
  const hasHeading = (el) => Boolean(el.matches?.(HEADING) || el.querySelector(HEADING));
  // The result cards are the tightest repeated family: a cluster of siblings
  // that share a signature and where nearly every member carries exactly one
  // result link and one heading (count ~= links ~= headings). That 1:1:1 shape
  // is what a product/result card looks like, and it beats a looser cluster of
  // stray ad rows that merely happen to hold many links. A site with no
  // headings (a bare list) has no such family, so we fall back to the cluster
  // with the most distinct links -- the old, still-correct behaviour there.
  // The card's own link: the one in its heading, else the anchor with the most
  // text -- never blindly the first. Patagonia's tiles all begin with a shared
  // "Quick Add" anchor, which made 36 products look like one destination and
  // disqualified the whole grid. (gpt-5.6-sol review)
  // A fragment or same-page link ("#", "javascript:") is never a destination:
  // eight amazon cards' longest anchor was a bare "#", which collapsed 27
  // products into 20 destinations and broke the card family's tightness.
  const isDestination = (a) => {
    const raw = (a.getAttribute('href') || '').trim();
    if (!raw || raw.startsWith('#') || /^javascript:/i.test(raw)) return false;
    const u = abs(raw); if (!u) return false;
    try { const x = new URL(u); const b = new URL(baseHref); return !(x.origin === b.origin && x.pathname === b.pathname && x.search === b.search); } catch { return true; }
  };
  const bestAnchor = (el) => {
    const h = el.matches?.(HEADING) ? el : el.querySelector(HEADING);
    // the heading's own link, else the anchor WRAPPING the heading (amazon
    // puts the link around the <h2>, not inside it)
    const inHead = h ? (h.matches?.('a[href]') ? h : (h.querySelector('a[href]') ?? h.closest?.('a[href]'))) : null;
    if (inHead && isDestination(inHead)) return inHead;
    let pick = null; let len = -1;
    for (const a of el.querySelectorAll('a[href]')) {
      if (!isDestination(a)) continue;
      const n = (a.textContent || '').trim().length;
      if (n > len) { pick = a; len = n; }
    }
    return pick ?? el.querySelector('a[href]');
  };
  const cardLink = (el) => {
    const u = abs(bestAnchor(el)?.getAttribute('href') ?? '');
    if (!u) return null;
    try { const x = new URL(u); x.hash = ''; return x.href; } catch { return u; }
  };
  // Chrome is STRUCTURAL: navigation, aside, footer, header, or the ARIA roles
  // for them. Class-name guesses ([class*=filter]) flagged real result grids
  // that live inside "filterable" containers, so they are gone.
  const CHROME = 'nav,aside,footer,header,[role=navigation],[role=banner],[role=contentinfo]';
  const isChrome = (els) => els.filter((e) => e.closest?.(CHROME)).length * 2 >= els.length;
  // A refinement list points back at THIS page with different query params
  // (converse's Price / Gender / Category facets). Structural, no class names,
  // and never a result set.
  const here = (() => { try { const u = new URL(baseHref); return u.origin + u.pathname; } catch { return ''; } })();
  const isRefinement = (els) => Boolean(here) && els.filter((e) => {
    try { const u = new URL(cardLink(e)); return u.origin + u.pathname === here && Boolean(u.search); } catch { return false; }
  }).length * 2 >= els.length;
  // Query relevance is only a tie-breaker. Weighting by it outright backfired
  // on airbnb: listings for "New York" say "Home in Spring Valley", while the
  // city-link nav literally says "New York".
  const qtok = String(query || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);
  const weight = (els) => {
    let w = isChrome(els) ? 0.2 : 1;
    if (qtok.length) {
      const rel = els.filter((e) => { const t = textOf(e).toLowerCase(); return qtok.some((q) => t.includes(q)); }).length / els.length;
      w *= 0.6 + 0.4 * rel;
    }
    // What a shopper came for carries prices: amazon's cards, patagonia's
    // tiles, airbnb's listings. Facets, footers and SEO link farms ("Brooklyn
    // Vacation rentals" x116) never do -- and their members are short
    // templates, while real results are richer. Both are site-agnostic.
    const priced = els.filter((e) => /[$£€₹]\s?\d/.test(textOf(e))).length / els.length;
    w *= 1 + priced;
    const med = els.map((e) => textOf(e).length).sort((x, y) => x - y)[Math.floor(els.length / 2)] ?? 0;
    w *= 0.7 + 0.3 * Math.min(med, 300) / 300;
    return w;
  };
  let best = [];
  let bestCard = 0;
  let fallback = [];
  let bestLinks = 0;
  // Some result cards carry no link at all -- a flight, a shipping quote, a
  // menu item is chosen with a BUTTON and shows a price. Such a family
  // counts its priced, buttoned members where a linked family counts links.
  const pricedButton = (e) => Boolean(e.querySelector('button,[role=button],input[type=submit]')) && (/[$£€₹]\s?\d/.test(textOf(e)) || /[$£€₹]\s?\d/.test(e.textContent ?? ''));
  const linkless = new Set();
  for (const [, els] of buckets) {
    if (els.length < 3 || els.length > 200) continue;
    const links = new Set(els.map(cardLink).filter(Boolean));
    let keys = links.size;
    if (keys < 3) {
      const pb = els.filter(pricedButton).length;
      if (!(pb >= 3 && pb >= els.length * 0.9)) continue;
      // Half weight, so a linked family of the same size wins; times the
      // priced buttons per member (capped at 3), so the FLIGHT ROW holding
      // three fare buttons beats the single fare card inside it.
      const perMember = els.reduce((n, e) => n + Math.min(3, [...e.querySelectorAll('button,[role=button]')].filter((b) => /[$£€₹]\s?\d/.test(textOf(b))).length), 0) / els.length;
      keys = pb * 0.5 * Math.max(1, perMember); linkless.add(els);
    }
    if (isRefinement(els)) continue;
    const w = weight(els);
    if (globalThis.__DBG) (globalThis.__dbg ??= []).push({ sig: sig(els[0]), n: els.length, keys, linkless: linkless.has(els), w: +w.toFixed(2), heads: els.filter(hasHeading).length });
    if (keys * w > bestLinks) { fallback = els; bestLinks = keys * w; }
    const heads = els.filter(hasHeading).length;
    const tight = linkless.has(els) ? keys * 2 >= els.length * 0.9 : (keys >= els.length * 0.9 && heads >= els.length * 0.9);
    if (tight && els.length * w > bestCard) { best = els; bestCard = els.length * w; }
  }
  // A tight family is preferred, not absolute. "Tight always wins" let a
  // 13-member family of airbnb page SECTIONS (each with an h2) beat the
  // 80-member listing family that simply has no heading tags. Compare by
  // score, with tightness worth a 2x bonus: amazon's 27 cards (54) still beat
  // the 37-link ad-feedback rows; airbnb's sections (~23) lose to its
  // listings (~50).
  best = (best.length && bestCard * 2 >= bestLinks) ? best : fallback;
  // Chrome is never a result set. With no real family in the DOM (converse's
  // results render after the snapshot) return nothing and let the ladder
  // rescue or fail honestly, rather than hand back the navigation.
  if (best.length && isChrome(best)) best = [];
  const unwrap = (href) => {
    try {
      let u = new URL(href);
      if (!/^https?:$/.test(u.protocol)) return null;
      for (const k of ['url', 'u', 'redirect', 'destination', 'target']) {
        const inner = u.searchParams.get(k);
        if (inner && inner.includes('/')) { u = new URL(inner, u.origin); break; }
      }
      u.pathname = u.pathname.replace(/\/ref=[^/]*/g, ''); u.hash = '';
      return u.href;
    } catch { return null; }
  };
  const idOf = (path) => {
    const segs = path.split('/').filter(Boolean);
    return segs.find((s) => /^\d{5,}$/.test(s))
      ?? segs.find((s) => /^[A-Z0-9]{10}$/.test(s))
      ?? segs[segs.length - 1]
      ?? null;
  };
  // Button labels and chrome lines are never titles ("Quick Add" led every
  // patagonia tile; "Search: 9 results found" led perfumania's).
  const NOISE = /^(leave ad feedback|sponsored|see more|shop now|add to (cart|bag|basket)|quick add|quick view|view details|compare|wishlist|save|[\d.]+ out of 5 stars|previous|next|view all|search:)/i;
  const resultLinks = new Set(best.map(cardLink).filter(Boolean));
  const oneResult = (node) => {
    let seen = 0;
    for (const link of node.querySelectorAll('a[href]')) {
      const u = abs(link.getAttribute('href'));
      if (u && resultLinks.has(u)) { seen += 1; if (seen > 1) return false; }
    }
    return seen === 1;
  };
  const cardOf = (el) => {
    let node = el; let card = el;
    for (let i = 0; i < 7 && node?.parentElement; i += 1) {
      node = node.parentElement;
      if (textOf(node).length > 1600 || !oneResult(node)) break; // climbing further merges products
      card = node;
    }
    return card;
  };
  // A badge that leads most cards ("Guest favorite", "Best Seller") is chrome,
  // not the title. In the live DOM (innerText) it is its own line, and the
  // same line heads at least half the family while saying nothing about the
  // query; the picker below skips it and strips it as a leading phrase.
  const pricey = (l) => /^[\s$£€₹\d.,]+$/.test(l) || /out of 5|list price|\bprice\b|\$\s?\d/i.test(l);
  // An identifier line (arXiv:..., DOI:..., ISBN ...) is never the title.
  const idLike = (l) => /^(arxiv|doi|isbn|issn|pmid)\s*[:#]/i.test(l);
  const titleLine = (l) => l.length > 8 && !pricey(l) && !idLike(l);
  const linesOf = (el0) => {
    const el = cardOf(el0); const a = bestAnchor(el0); const h = headingOf(el);
    return [textOf(h), textOf(a), textOf(el)].join('\n').split('\n').map((x) => x.trim()).filter(Boolean);
  };
  const firstLineOf = (el0) => (linesOf(el0).find(titleLine) || '').toLowerCase();
  const leadCounts = new Map();
  for (const el0 of best) { const f = firstLineOf(el0); if (f && f.length <= 40) leadCounts.set(f, (leadCounts.get(f) || 0) + 1); }
  const [lead = '', leadN = 0] = [...leadCounts.entries()].sort((x, y) => y[1] - x[1])[0] || [];
  const badge = (leadN >= Math.max(3, best.length * 0.5) && !qtok.some((q) => lead.includes(q))) ? lead : '';
  const seenUrl = new Set();
  const rows = [];
  for (const el0 of best) {
    const a = bestAnchor(el0);
    // A row is chrome when its element OR its link sits in navigation, aside,
    // footer or header. airbnb's "Site Footer" rode in as a page-section
    // member that CONTAINS the <footer>, so only the link's ancestry saw it.
    if (el0.closest?.(CHROME) || a?.closest?.(CHROME)) continue;
    const el = cardOf(el0);
    // Sponsored/ad cards are not results. The ad-disclosure label ("Sponsored")
    // is a web-wide convention; a card carrying it as a standalone label or an
    // aria-label is dropped, the same discipline the hand reader applies.
    const sponsored = [...el.querySelectorAll('*')].some((n) => /^sponsored$/i.test((n.textContent ?? '').trim()))
      || [...el.querySelectorAll('[aria-label]')].some((n) => /sponsored/i.test(n.getAttribute('aria-label') ?? ''));
    if (sponsored) continue;
    const heading = headingOf(el);
    const text = textOf(el);
    const lines = linesOf(el0).filter((l) => l.toLowerCase() !== badge);
    // Leading button labels are stripped from a long line ("Quick Add Viewed
    // ... W's Torrentshell 3L Rain Jacket" -> the product), and NOISE rejects
    // only a SHORT line that IS a label. A prefix test on the flattened card
    // text skipped every patagonia tile.
    const BUTTON = /^((quick add|quick view|add to (cart|bag|basket)|view details|compare|wishlist|save|new listing|sponsored|ad)\b[\s:|\-–]*)+/i;
    const raw = lines.find(titleLine) || lines.find((l) => l.length > 3) || '';
    const unbadged = badge && raw.toLowerCase().startsWith(badge) ? raw.slice(badge.length).replace(/^[\s:|\-–·]+/, '') : raw;
    const title = unbadged.replace(BUTTON, '').trim().slice(0, 120);
    if (!title || (title.length < 40 && NOISE.test(title))) continue;
    const url = a ? unwrap(abs(a.getAttribute('href'))) : null;
    if (globalThis.__DBG) (globalThis.__dbgRows ??= []).push({ title, url, linkless: linkless.has(best), hasA: Boolean(a) });
    if (!url && !linkless.has(best)) continue;   // a linked family's row without a link is a stray
    if (url && seenUrl.has(url)) continue;
    if (url) seenUrl.add(url);
    // Structured fields by generic pattern, not any site's class names, so the
    // generic path returns the shape the hand reader does: a strikethrough
    // price is the `was`, a rating reads "X out of 5", the review count is the
    // number beside it. Present only when found; prices are numbers, not "$..".
    const moneyG = /[$£€₹]\s?\d[\d,]*(?:\.\d{2})?/g;
    const money1 = /[$£€₹]\s?\d[\d,]*(?:\.\d{2})?/;
    const num = (p) => (p == null ? null : Number(String(p).replace(/[^\d.]/g, '')));
    // The `was` price is the struck-through one. Sites express strikethrough in
    // several ways -- a <s>/<del>/<strike> tag, a `line-through` style, or a
    // class/attribute naming it (strike, list-price) -- so we scan for any of
    // those signals and take the money inside, nested value included.
    const isStruck = (n) => {
      if (n.tagName === 'S' || n.tagName === 'DEL' || n.tagName === 'STRIKE') return true;
      if ((n.getAttribute('style') || '').toLowerCase().includes('line-through')) return true;
      for (const nm of (n.getAttributeNames ? n.getAttributeNames() : [])) {
        if (/strike|line-?through|list-?price/i.test(nm)) return true;
        if (/strike|line-?through/i.test(n.getAttribute(nm) || '')) return true;
      }
      return false;
    };
    let struck = '';
    for (const n of el.querySelectorAll('*')) {
      if (!isStruck(n)) continue;
      const mm = money1.exec(textOf(n));
      if (mm) { struck = mm[0]; break; }
    }
    // Prices often sit in a span innerText hides (a screen-reader label, a
    // collapsed sale row): scan the raw textContent, which is what the
    // offline reader sees, so live and offline rows carry the same price.
    const allPrices = ((el.textContent ?? '').replace(/\s+/g, ' ').match(moneyG) || text.match(moneyG) || []);
    const priceStr = allPrices.find((p) => p.trim() !== struck) ?? allPrices[0] ?? null;
    const price = num(priceStr);
    let was = /[$£€₹]/.test(struck) ? num(struck) : (allPrices.length > 1 ? Math.max(...allPrices.map(num)) : null);
    if (was != null && price != null && was <= price) was = null;
    const aria = [...el.querySelectorAll('[aria-label]')].map((x) => x.getAttribute('aria-label') || '').join(' ');
    const ratingM = /([0-5](?:\.\d)?)\s*(?:out of\s*5|\/\s*5|stars?\b)/i.exec(text + ' ' + aria);
    const rating = ratingM ? Number(ratingM[1]) : null;
    const cnt = (/\(([\d.,]+[KM]?)\)/.exec(text) || /([\d.,]+[KM]?)\s*(?:ratings?|reviews?)/i.exec(text + ' ' + aria) || [])[1];
    const reviews = cnt ? (() => { const m = /^([\d.,]+)([KM]?)$/.exec(String(cnt).replace(/,/g, '')); return m ? Math.round(Number(m[1]) * (m[2] === 'K' ? 1e3 : m[2] === 'M' ? 1e6 : 1)) : null; })() : null;
    // Drop short, priceless rows ONLY when they have no heading: that is nav
    // chrome ("Sign in", "Help"). A titled card with a short name is a real
    // result -- "Dune", "express", "serde", "Flask" -- and this rule used to
    // throw all of those away, which is why the canonical hit was missing.
    if (price == null && title.length < 25 && !heading) continue;
    let id = null;
    try { id = url ? idOf(new URL(url).pathname) : null; } catch { continue; }   // a link-less card has no id to take
    const row = { id, title, url };
    if (price != null) row.price = price;
    if (was != null) row.was = was;
    if (rating != null) row.rating = rating;
    if (reviews != null) row.reviews = reviews;
    rows.push(row);
    if (rows.length >= 40) break;   // collect a pool, then rank, then cut to limit
  }
  // A price on most rows means a shop; a lone price is a stray number on an
  // article. Only keep prices when they are the rule, never fabricate one.
  const priced = rows.filter((r) => r.price != null).length;
  if (priced < Math.ceil(rows.length / 2)) for (const r of rows) { delete r.price; delete r.was; }
  // Relevance ranking (gpt-5.6-sol review Q2): a browser scrape yields DOM order,
  // not relevance -- searching npm for "express" put an instrumentation package
  // first. When we know the query, score each row on how well its title/slug
  // matches it (exact title/slug and full token coverage win; extra title words
  // are penalised) and rank before cutting to the limit. No per-site code, and
  // with no query it stays DOM order so nothing else changes.
  const ranked = query ? rankByQuery(rows, query) : rows;
  return ranked.slice(0, limit);

  function rankByQuery(items, q) {
    const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const qn = norm(q);
    if (!qn) return items;
    const qtok = qn.split(' ').filter(Boolean);
    const slugOf = (u) => { try { const p = new URL(u).pathname.split('/').filter(Boolean).pop() ?? ''; return norm(decodeURIComponent(p)); } catch { return ''; } };
    const score = (r) => {
      const t = norm(r.title);
      const ttok = t.split(' ').filter(Boolean);
      const slug = slugOf(r.url);
      let s = qtok.filter((w) => ttok.includes(w)).length / qtok.length; // coverage 0..1
      if (t === qn) s += 3;                                   // exact title
      if (slug && (slug === qn || slug === qtok.join(''))) s += 2; // exact final path segment
      if (t.startsWith(qn)) s += 1;                            // phrase/prefix
      s -= Math.max(0, ttok.length - qtok.length) * 0.05;      // prefer tighter titles
      return s;
    };
    return items.map((r, i) => ({ r, i, s: score(r) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.r);
  }
};

// When a subcommand lands on one document rather than a list -- Wikipedia
// sends an exact search straight to the article, a product link lands on a
// product -- the honest answer is what that document is, not the biggest
// cluster of links on it. Self-contained for the same reason as extractRows.
export const describePage = (document, baseHref) => {
  const textOf = (el) => (el?.innerText ?? el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const h1 = document.querySelector('h1');
  const title = textOf(h1) || textOf(document.querySelector('title'));
  let summary = '';
  for (const p of document.querySelectorAll('main p, article p, #content p, #bodyContent p, .content p, p')) {
    const t = textOf(p);
    if (t.length >= 120) { summary = t.slice(0, 600); break; }
  }
  const headings = [];
  for (const h of document.querySelectorAll('h2, h3')) {
    const t = textOf(h).slice(0, 80);
    if (t && !headings.includes(t)) headings.push(t);
    if (headings.length >= 12) break;
  }
  let hasQuery = false;
  try { hasQuery = new URL(baseHref).search.length > 1; } catch { /* no url */ }
  // One document: a heading, a real paragraph, and a URL that names a thing
  // rather than a query. A results page fails at least one of those.
  const isDocument = Boolean(h1 && summary && !hasQuery);
  return { isDocument, title: title.slice(0, 200), summary, headings, url: baseHref };
};

// The source of the function above, ready for page.evaluate. Evaluate takes
// an expression string; this one calls the extractor on the page's own
// document with its own URL.
export const extractSource = (limit = 15, query = '') =>
  `({ rows: (${extractRows.toString()})(document, location.href, ${Number(limit) || 15}, ${JSON.stringify(String(query || ''))}), page: (${describePage.toString()})(document, location.href) })`;

// The same two readings in node, over linkedom.
export const readDocument = (document, baseHref, limit = 15, query = '') =>
  ({ rows: extractRows(document, baseHref, limit, query), page: describePage(document, baseHref) });

// Robot walls say so in the first screenful, in every language we have met.
export const BOT_CHECK = /robot|captcha|are you a human|enter the characters|access denied|unusual traffic|verify you are human|attention required|hang tight|routing to checkout|checking your browser|one moment while we/i;

export const looksBlocked = (text) => BOT_CHECK.test(String(text ?? '').slice(0, 1500));

// Does the replayed page carry what the browser showed? Titles are the
// evidence, matched loosely, because a replay is allowed to differ in order
// and in a few rows but not in what the page is about.

export const rowsOverlap = (shown, got) => {
  const want = new Set(shown.map((r) => normalizeText(r.title)).filter(Boolean));
  if (!want.size) return 0;
  const have = new Set(got.map((r) => normalizeText(r.title)).filter(Boolean));
  let hit = 0;
  for (const t of want) if (have.has(t)) hit += 1;
  return hit / want.size;
};

// --- JSON-rendered results ---------------------------------------------------
// Most modern retail renders its results from an XHR the page fires, not from
// the HTML document. The rows the browser showed are the anchor: find, among
// the JSON the page fetched, the array whose objects carry those titles, and
// learn to read that array. No site knowledge, just a string match against
// what was already on the screen. docs/vision.md calls this the anchor.

const normalizeText = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Node-side relevance ranking for the JSON-replay path, mirroring the inline
// ranker in extractRows (which must stay inline because it runs inside the
// page). Same rule: exact title/slug and full token coverage win, extra title
// words are penalised, original order breaks ties.
const rankByRelevance = (rows, query) => {
  const qn = normalizeText(query);
  if (!qn) return rows;
  const qtok = qn.split(' ').filter(Boolean);
  const slugOf = (u) => { try { return normalizeText(decodeURIComponent(new URL(u).pathname.split('/').filter(Boolean).pop() ?? '')); } catch { return ''; } };
  const score = (r) => {
    const t = normalizeText(r.title);
    const ttok = t.split(' ').filter(Boolean);
    const slug = slugOf(r.url);
    let s = qtok.filter((w) => ttok.includes(w)).length / qtok.length;
    if (t === qn) s += 3;
    if (slug && (slug === qn || slug === qtok.join(''))) s += 2;
    if (t.startsWith(qn)) s += 1;
    s -= Math.max(0, ttok.length - qtok.length) * 0.05;
    return s;
  };
  return rows.map((r, i) => ({ r, i, s: score(r) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.r);
};
const firstWords = (s, n = 5) => normalizeText(s).split(' ').slice(0, n).join(' ');

// Every scalar leaf of an object, as dot-paths, not descending into arrays.
const leaves = (obj, prefix = '', out = {}, depth = 0) => {
  if (obj == null || depth > 6) return out;
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v != null && typeof v === 'object' && !Array.isArray(v)) leaves(v, path, out, depth + 1);
    else if (typeof v === 'string' || typeof v === 'number') out[path] = v;
  }
  return out;
};

export const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);

// Walk the JSON, collect arrays of objects, and keep the one whose elements
// most often contain one of the shown titles.
const candidateArrays = (json, out = [], depth = 0) => {
  if (json == null || depth > 8) return out;
  if (Array.isArray(json)) {
    if (json.length >= 3 && json.filter((x) => x && typeof x === 'object' && !Array.isArray(x)).length >= 3) out.push(json);
    for (const el of json) candidateArrays(el, out, depth + 1);
  } else if (typeof json === 'object') {
    for (const v of Object.values(json)) candidateArrays(v, out, depth + 1);
  }
  return out;
};

const pathTo = (json, target, prefix = '', depth = 0) => {
  if (json === target) return prefix;
  if (json == null || typeof json !== 'object' || depth > 8) return null;
  for (const [k, v] of Object.entries(json)) {
    const p = prefix ? `${prefix}.${k}` : k;
    const hit = pathTo(v, target, p, depth + 1);
    if (hit !== null) return hit;
  }
  return null;
};

const MONEY_STR = /^[$£€₹]?\s?\d[\d,]*(?:\.\d{1,2})?$/;
const looksPrice = (v) => (typeof v === 'number' ? v > 0 && v < 1e6 : MONEY_STR.test(String(v).trim()));
const ID_KEY = /(^|[._])(id|sku|tcin|asin|pid|productid|itemid|objectid|gid)$/i;

// Given the winning array and the titles, decide which leaf paths are the
// title, the price and the id. Chosen by evidence across rows, not by name.
export const deriveFields = (rows, shownTitles) => {
  const wanted = shownTitles.map((t) => firstWords(t)).filter(Boolean);
  const flat = rows.map((r) => leaves(r));
  const paths = [...new Set(flat.flatMap((f) => Object.keys(f)))];

  const titleScore = (p) => flat.reduce((n, f) => {
    const v = f[p]; if (typeof v !== 'string') return n;
    const nv = normalizeText(v);
    if (!nv) return n;
    return n + (wanted.some((w) => nv.includes(w)) ? 1 : 0);
  }, 0);
  let title = null; let best = 0;
  for (const p of paths) { const s = titleScore(p); if (s > best) { best = s; title = p; } }
  if (!title || best < Math.min(3, Math.ceil(wanted.length * 0.4))) return null;

  const present = (p) => flat.filter((f) => f[p] !== undefined).length;
  const priceCands = paths.filter((p) => p !== title && flat.filter((f) => f[p] !== undefined && looksPrice(f[p])).length >= Math.ceil(rows.length * 0.5));
  const price = priceCands.sort((a, b) => (/(price|retail|amount|cost)/i.test(b) ? 1 : 0) - (/(price|retail|amount|cost)/i.test(a) ? 1 : 0) || present(b) - present(a))[0] ?? null;
  const idCands = paths.filter((p) => p !== title && ID_KEY.test(p) && present(p) === rows.length);
  const id = idCands[0]
    ?? paths.find((p) => p !== title && present(p) === rows.length && flat.every((f) => /^[\w-]{4,20}$/.test(String(f[p]))))
    ?? null;
  // The row's link: a string on most rows that is an absolute http(s) URL or
  // a site path, under a key that is not an image; url/href/link names first.
  const IMG = /(image|img|thumb|photo|picture|media|icon|swatch)/i;
  const linkish = (v) => typeof v === 'string' && (/^https?:\/\/\S+$/.test(v) || /^\/[\w\-./%?=&]+$/.test(v)) && !/\.(jpe?g|png|gif|webp|svg|avif)(\?|$)/i.test(v);
  const urlCands = paths.filter((p) => p !== title && !IMG.test(p) && flat.filter((f) => linkish(f[p])).length >= Math.ceil(rows.length * 0.5));
  const url = urlCands.sort((a, b) => (/(url|href|link|permalink)$/i.test(b) ? 1 : 0) - (/(url|href|link|permalink)$/i.test(a) ? 1 : 0) || present(b) - present(a))[0] ?? null;
  return { title, price, id, ...(url ? { url } : {}) };
};

export const findRowsInJson = (json, shownTitles) => {
  const arrays = candidateArrays(json);
  const wanted = shownTitles.map((t) => firstWords(t)).filter(Boolean);
  const score = (arr) => arr.filter((el) => {
    const s = JSON.stringify(el).toLowerCase();
    return wanted.some((w) => w && s.includes(w));
  }).length;
  let winner = null; let best = 0;
  for (const arr of arrays) { const s = score(arr); if (s > best) { best = s; winner = arr; } }
  if (!winner || best < Math.min(3, Math.ceil(wanted.length * 0.4))) return null;
  const rows = winner.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
  const fields = deriveFields(rows, shownTitles);
  if (!fields) return null;
  return { at: pathTo(json, winner) ?? '', fields, rowCount: rows.length };
};

export const extractFromJson = (json, map, limit = 15, query = '') => {
  const arr = map.at ? getPath(json, map.at) : json;
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const el of arr) {
    if (!el || typeof el !== 'object') continue;
    const title = String(getPath(el, map.fields.title) ?? '').trim();
    if (!title) continue;
    const priceRaw = map.fields.price ? getPath(el, map.fields.price) : null;
    const id = map.fields.id ? getPath(el, map.fields.id) : null;
    const url = map.fields.url ? String(getPath(el, map.fields.url) ?? '') : undefined;
    out.push({ id: id != null ? String(id) : null, title: title.slice(0, 120), price: priceRaw != null ? (typeof priceRaw === 'number' ? priceRaw : String(priceRaw)) : null, ...(url ? { url } : {}) });
    if (out.length >= 40) break;   // collect a pool, then rank, then cut to limit
  }
  return (query ? rankByRelevance(out, query) : out).slice(0, limit);
};

// The anchor over several captured responses: pick the body that best carries
// the shown rows, and return the endpoint plus the extraction map.
export const anchorJson = (samples, shownTitles) => {
  let bestMap = null; let bestSample = null; let bestCount = 0;
  for (const s of samples) {
    let json; try { json = typeof s.body === 'string' ? JSON.parse(s.body) : s.body; } catch { continue; }
    const found = findRowsInJson(json, shownTitles);
    if (found && found.rowCount > bestCount) { bestCount = found.rowCount; bestMap = found; bestSample = s; }
  }
  if (!bestMap) return null;
  return { url: bestSample.url, method: bestSample.method ?? 'GET', map: bestMap, ...(bestSample.embedded ? { embedded: true } : {}) };
};

// --- passkey downgrade -------------------------------------------------------
// A passkey / WebAuthn prompt cannot be driven from a headless browser: there
// is no fingerprint reader and no security key. But most sites that offer a
// passkey also keep a way back to a factor okati CAN drive -- a password, then
// a TOTP or an emailed code. The rule (docs/vision.md): when a sign-in screen
// goes into passkey mode, find the affordance that drops back to another
// method and take it, rather than giving up. Both functions are pure.

export const PASSKEY = /passkey|use your (fingerprint|face|touch id|windows hello)|security key|webauthn|use your phone to sign in|use biometrics/i;

export const looksPasskey = (text) => PASSKEY.test(String(text ?? ''));

// The escape from a passkey screen is not chosen by matching button text --
// which link means "use a password" is the intuitive judgement a rule gets
// wrong. That is a stuck-go-to-the-browser step for Stagehand (docs/vision.md).
// This module only DETECTS the wall, cheaply and deterministically.

