// The last rung: when the deterministic browser scrape finds no search box, or
// reads no rows off the page, a model drives the browser to accomplish the
// task, and okati learns from what worked. This is the reliability cornerstone:
// okati never surfaces a "could not" for something a person could plainly do in
// the browser -- it does it.
//
// Three rules, the same shape as every other fallback here:
//   1. CODE OWNS THE LOOP. The model never drives free-form. It is asked for
//      ONE bounded thing at a time -- which control to act on, or the rows on a
//      page -- as JSON, and okati performs it. No model output becomes a
//      selector okati runs blindly; every action names a control okati already
//      digested and tagged.
//   2. THE CLIENT HOLDS NO KEY. Every model call goes through the okati service
//      (broker.askModel), which holds the OpenAI key. An install with no
//      service, or a service with no model configured, simply skips this rung
//      and returns what the heuristic returned -- exactly as today.
//   3. THE DIGEST IS SMALL AND SCRUBBED. What crosses to the model is a compact
//      list of interactive controls (roles, labels, placeholders) and, for a
//      row read, the page's visible text capped hard -- never the raw HTML, and
//      the same scrub the shared index uses is applied to labels.
import { normQ } from './learn.mjs';
import { pageRefuses } from './forms.mjs';
import { scrubLabel } from './identity.mjs';

// Are these rows actually about the query, or did we scrape homepage chrome?
// A real result set for "kubernetes" says "kubernetes"; a marketing hero does
// not. Require a real share of the rows to carry a query token.
const qtokens = (q) => (String(q).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
export const relevant = (rows, query) => {
  const want = new Set(qtokens(query));
  if (!want.size || !rows.length) return false;
  // A token matches by its stem too: "fares" is about "Fare Structure",
  // "schedules" about "Train Schedules". Plural/singular only, nothing clever.
  const stem = (w) => (w.length > 4 ? w.replace(/(ies|es|s)$/, (m) => (m === 'ies' ? 'y' : '')) : w);
  const hit = rows.filter((r) => {
    const t = String(r.title ?? '').toLowerCase();
    for (const w of want) if (t.includes(w) || (stem(w).length >= 3 && t.includes(stem(w)))) return true;
    return false;
  }).length;
  return hit / rows.length >= 0.3;
};

// The soft lie a search URL still lets through: a list of three or more rows
// with NO relation to the query and no prices. A product search legitimately
// returns names that never say the query ("sneakers" -> "Chuck 70"), and those
// rows carry prices; a site search whose rows neither mention the query nor
// price anything is the page's own chrome (quicklly's "Shop by Category",
// njtransit's "Meet our Customer Advocate") and must not be returned as ok.
export const looksChrome = (rows, query) => {
  if (!query || (rows?.length ?? 0) < 3) return false;
  if (relevant(rows, query)) return false;
  // Priced means half the list carries a price; one sponsored card does not
  // excuse a page of navigation.
  return rows.filter((r) => r.price != null && r.price !== '').length < Math.ceil(rows.length / 2);
};

// Runs inside page.evaluate. Tags each candidate control with data-okati-r=<i>
// so okati can act on it by that attribute rather than a fragile selector, and
// returns a compact description of each. Self-contained: evaluate ships it as
// source, so it closes over nothing.
export const digestSource = (limit = 40) => `(${((max) => {
  for (const t of document.querySelectorAll('[data-okati-r]')) t.removeAttribute('data-okati-r');
  const pick = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return null;
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute('type') || (tag === 'select' ? 'select' : '');
    const role = el.getAttribute('role') || '';
    const label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.innerText || el.value || '').trim().slice(0, 60);
    return { tag, type, role, label, name: el.getAttribute('name') || '' };
  };
  const sel = 'input, textarea, select, button, [role=search], [role=combobox], [role=searchbox], a[href]';
  const els = [...document.querySelectorAll(sel)]
    .filter((el) => el.getAttribute('type') !== 'hidden');
  const out = [];
  for (const el of els) {
    if (out.length >= max) break;
    const d = pick(el);
    if (!d || (!d.label && !d.name && d.tag === 'a')) continue;
    el.setAttribute('data-okati-r', String(out.length));
    out.push({ i: out.length, ...d });
  }
  return out;
})})(${Number(limit) || 40})`;

// The prompt asking the model for ONE action to make progress on the intent.
// Pure and testable. The model must answer with strict JSON.
export const actionPrompt = (domain, intent, digest) => {
  const rows = digest.map((d) => `${d.i}: <${d.tag}${d.type ? ' type=' + d.type : ''}${d.role ? ' role=' + d.role : ''}> "${scrubLabel(d.label) || d.name}"`).join('\n');
  return [
    { role: 'system', content: 'You help a CLI act on a web page. You are given the interactive controls on the page, each with an index. Reply with ONLY a JSON object naming the single next action: {"action":"fill","index":N,"value":"text"} to type into a field, {"action":"click","index":N} to click, or {"action":"none"} if nothing fits. Never invent an index. Prefer a search box for a search intent.' },
    { role: 'user', content: `Site: ${domain}\nIntent: ${intent}\n\nControls:\n${rows}\n\nThe single next action, as JSON:` },
  ];
};

export const parseAction = (content) => {
  try {
    const m = String(content).match(/\{[\s\S]*\}/);
    const j = JSON.parse(m ? m[0] : content);
    if (j.action === 'none') return { action: 'none' };
    if ((j.action === 'fill' || j.action === 'click') && Number.isInteger(j.index)) {
      return { action: j.action, index: j.index, value: j.action === 'fill' ? String(j.value ?? '') : undefined };
    }
  } catch { /* not json */ }
  return { action: 'none' };
};

// When a page clearly has results but okati's selectors missed them, ask the
// model to read the rows off the visible text. Bounded output, JSON only.
export const extractPrompt = (domain, query, textDigest) => [
  { role: 'system', content: 'You read search results off a page. Given the visible text of a results page, return ONLY a JSON object {"rows":[{"title":"...","price":"..."}]} with up to 15 real result items. Omit navigation, ads, and footers. price is optional; title is required. Never invent a URL: visible text has none. If there are no real results, return {"rows":[]}.' },
  { role: 'user', content: `Site: ${domain}\nThe query was: ${query}\n\nVisible text:\n${String(textDigest).slice(0, 6000)}\n\nThe results as JSON:` },
];

export const parseRows = (content) => {
  try {
    const m = String(content).match(/\{[\s\S]*\}/);
    const j = JSON.parse(m ? m[0] : content);
    const rows = Array.isArray(j.rows) ? j.rows : [];
    return rows.filter((r) => r && typeof r.title === 'string' && r.title.trim())
      .slice(0, 15)
      // No url: the model read visible text, which carries no link targets,
      // so any url it returned would be a guess a later command might fetch.
      .map((r) => ({ title: String(r.title).trim().slice(0, 120), price: r.price ? String(r.price) : null }));
  } catch { return []; }
};

// The orchestration. `ask` is an injected model caller (returns { content }),
// so the whole thing is testable without a network or a browser. `page` is the
// live Playwright page okati already holds. Returns rows (possibly empty) and a
// short trail of what it did, never throws.
export const rescue = async ({ page, domain, intent, query, ask, maxActions = 3, extractRows, deadlineMs = 18000 }) => {
  const trail = [];
  // A hopeless site must fail FAST, not after three model rounds each waiting
  // 12s for network idle (that stacked to ~90s and burned browser minutes).
  // The whole rescue is bounded: once the budget is spent we stop starting new
  // work and return an honest empty result.
  const t0 = Date.now();
  const overBudget = () => Date.now() - t0 > deadlineMs;
  // page.url() is synchronous in Playwright. Treating it as a promise made
  // startUrl empty and navigated() always true, which quietly defeated this
  // whole anti-hallucination gate.
  const currentUrl = () => { try { return page.url(); } catch { return ''; } };
  const startUrl = currentUrl();
  const navigated = () => currentUrl() !== startUrl;
  const refused = async () => page.evaluate(() => (document.body?.innerText ?? '').slice(0, 4000)).then(pageRefuses).catch(() => false);
  const accept = async (rows) => {
    // A refusing page vouches for nothing on it, relevant or not; chrome is
    // never a result. Then: rows plainly about the query, or a search-shaped
    // url reached by the press.
    if (await refused()) return false;
    if (looksChrome(rows, query)) return false;
    if (relevant(rows, query)) return true;
    return navigated() && /search|\bq=|\bquery=|results|find/i.test(currentUrl());
  };
  try {
    for (let step = 0; step < maxActions; step += 1) {
      if (overBudget()) break;
      const digest = await page.evaluate(digestSource(40)).catch(() => []);
      if (!digest.length) break;
      const a = await ask({ json: true, messages: actionPrompt(domain, intent, digest) });
      const act = parseAction(a?.content ?? '');
      trail.push({ step, action: act.action, index: act.index });
      if (act.action === 'none') break;
      const target = page.locator(`[data-okati-r="${act.index}"]`).first();
      if (!(await target.count().catch(() => 0))) break;
      if (act.action === 'fill') {
        await target.fill(act.value || query).catch(() => {});
        await target.press('Enter').catch(() => {});
      } else {
        await target.click().catch(() => {});
      }
      await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});

      // Did the deterministic reader now find rows?
      const read = extractRows ? await extractRows(page) : [];
      if (read.length >= 3 && (await accept(read))) return { rows: read, trail, via: 'action' };
    }

    // The page is where the action led, but the reader still finds nothing.
    // Ask the model to read the rows off the visible text as a last resort.
    const text = overBudget() ? '' : await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 8000)).catch(() => '');
    if (text) {
      const r = await ask({ json: true, messages: extractPrompt(domain, query, text) });
      // The model read this text; a title that is not in it was invented.
      const onPage = (t) => String(t ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
      const flat = onPage(text);
      const rows = parseRows(r?.content ?? '').filter((row) => { const k = onPage(row.title).split(' ').slice(0, 3).join(' '); return k && flat.includes(k); });
      if (rows.length && (await accept(rows))) return { rows, trail, via: 'extract' };
    }
  } catch (err) {
    trail.push({ error: String(err?.message ?? err).slice(0, 80) });
  }
  return { rows: [], trail, via: 'none' };
};

// Where a rescued search LANDED is the lesson worth keeping. If the browser
// navigated to a URL that carries the query in a parameter (swarovski typed
// into its box and arrived at /search/?q=jacket), that URL is the site's real
// search form: the next run goes there directly, and the learn step can
// compile a replay contract from it instead of from the made-up
// `https://site/?query=` a synthetic verb starts with. Pure.
export const landedSearch = (startUrl, endUrl, query) => {
  if (!endUrl || endUrl === startUrl || !query) return null;
  let u; try { u = new URL(endUrl); } catch { return null; }
  const want = normQ(query);
  const field = [...u.searchParams].find(([, v]) => normQ(v) === want)?.[0];
  if (!field) return null;
  const action = new URL(u.href); action.search = ''; action.hash = '';
  return { action: action.href, field, lastUrl: u.href };
};

// --- opening a result for detail ---------------------------------------------
// Every model that used okati asked for the same thing: after a search, a way
// to open one result and see the detail an amazon `product` gives -- generically,
// on any site. `open <n>` loads the result's page; describePage reads the
// readable shape (title, summary, sections) with no model, and a bounded model
// call pulls the salient facts as key/values. Pure prompt/parse below.
export const factsPrompt = (domain, title, text) => [
  { role: 'system', content: 'You extract the salient facts about one item from its page. Return ONLY a JSON object {"facts":{"key":"value",...}} with up to 12 concise, factual key/value pairs a shopper or reader would want (e.g. price, rating, brand, availability, author, date, language, stars, size). Keys are short lowercase words. Omit marketing copy and navigation. If the page has no clear facts, return {"facts":{}}.' },
  { role: 'user', content: `Site: ${domain}\nItem: ${title}\n\nPage text:\n${String(text).slice(0, 5000)}\n\nThe facts as JSON:` },
];

export const parseFacts = (content) => {
  try {
    const m = String(content).match(/\{[\s\S]*\}/);
    const j = JSON.parse(m ? m[0] : content);
    const f = j.facts && typeof j.facts === 'object' ? j.facts : {};
    const out = {};
    for (const [k, v] of Object.entries(f)) {
      if (Object.keys(out).length >= 12) break;
      const key = String(k).toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim().slice(0, 24);
      const val = (typeof v === 'object' ? JSON.stringify(v) : String(v)).trim().slice(0, 120);
      if (key && val) out[key] = val;
    }
    return out;
  } catch { return {}; }
};
