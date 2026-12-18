// Structured-search classification, pure. A form (what discovery captured:
// fields with type, name, label, aria-label, placeholder, required flags, role,
// options) comes in; out comes what kind of thing it is and how an agent should
// call it. Airlines, car rental, real estate, ticketing and food delivery have
// no free-text search -- they have a REQUIRED multi-field form -- and the 44-site
// sweep showed that shape as the biggest failure class when treated as
// `search <text>`. Rules (design: bench/reviews/2026-09-18-structured-search):
//   - required is claimed only from evidence the form volunteered (required,
//     aria-required); an unmarked field is `null` = unknown, never "optional".
//   - shape may classify (a from/to pair plus a date is structured) but never
//     asserts requirement as fact.
//   - argument keys come from what the site says (label > aria > placeholder >
//     name) through a tiny site-agnostic alias vocabulary; never a vertical
//     verb ("flights") invented from domain knowledge.

// Aliasing is ROLE-aware. "Depart"/"Return" are direction words, not dates:
// southwest labels its airport boxes "Depart" and "Arrive", enterprise has a
// "Return Location", and treating those as dates typed a ZIP into a "date".
// A field is a date only when its type says so or it carries a date word; a
// field naming a place is a place. Then direction words map by role:
//   place + from/origin/depart/pickup -> from     place + to/arrive/return/dropoff -> to
//   date  + depart/start/pickup/checkin -> depart date + return/end/dropoff/checkout -> return
const ALIAS_PLACE = [
  ['from', ['origin', 'from', 'departing', 'depart', 'departure', 'pickup']],
  ['to', ['destination', 'to', 'arriving', 'arrive', 'arrival', 'dropoff', 'return']],
];
const ALIAS_DATE = [
  ['depart', ['departure', 'depart', 'start', 'outbound', 'pickup', 'checkin']],
  ['return', ['return', 'end', 'inbound', 'dropoff', 'checkout']],
];
const LOC_WORDS = ['address', 'location', 'where', 'zip', 'postal', 'city', 'deliver', 'delivery', 'airport', 'station'];
const DIRECTION = ['from', 'to', 'origin', 'destination', 'departing', 'arriving', 'depart', 'arrive', 'pickup', 'dropoff', 'return'];

const PAIRS = [['from', 'to'], ['depart', 'return'], ['pickup', 'dropoff'], ['checkin', 'checkout'], ['start', 'end']];

// camelCase splits into words ("DepartDate" -> depart-date), so a field's own
// name can say "date" even when it has no label.
const norm = (s) => String(s ?? '').replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
// A label that is an unrendered i18n key or a developer placeholder ("Input
// label is undefined", "{{label}}", "null") says nothing; the placeholder and
// the name speak instead.
const JUNK_LABEL = /undefined|\bnull\b|\{\{|%s|^\s*label\s*$/i;
const said = (v) => (v && !JUNK_LABEL.test(v) ? v : '');
const wordsOf = (f) => norm(said(f.label) || said(f.ariaLabel) || f.placeholder || f.name || '').split('-').filter(Boolean);
// whole-word match, plus a joined match for compound words ("Pick-up date" -> pickup)
const hasWord = (words, vocab) => { const joined = words.join(''); return vocab.some((w) => words.includes(w) || (w.length >= 5 && joined.includes(w))); };

const DATE_WORDS = ['date', 'when', 'calendar'];
const PLACE_WORDS = ['location', 'city', 'airport', 'zip', 'postal', 'where', 'address'];
export const isDateField = (f) => {
  if (f.type === 'date') return true;
  if (/\b(mm|dd|yyyy|yy)\b/i.test(String(f.placeholder ?? ''))) return true;   // "MM/DD/YYYY" says date without the word

  const all = norm([f.name, f.label, f.placeholder, f.ariaLabel].filter(Boolean).join(' ')).split('-');
  const shown = norm([f.label, f.placeholder].filter(Boolean).join(' ')).split('-');
  return DATE_WORDS.some((w) => all.includes(w)) && !PLACE_WORDS.some((w) => shown.includes(w));
};

// Words that make a box plainly something other than a query or a place: a
// promo code, a coupon, an email, a phone, a password. Such a box is never
// `location` (grubhub's "your@email.com" box was, because "email address"
// says address) and never a search.
const NOT_A_QUERY = /promo|coupon|voucher|gift ?card|discount|order (number|id|#)|e-?mail|phone|password|\bname\b/i;
const plainlyOther = (f) => ['email', 'password', 'tel'].includes(String(f.type ?? '').toLowerCase()) && !/zip|postal/i.test([f.label, f.placeholder, f.ariaLabel, f.name].join(' '))
  || NOT_A_QUERY.test([f.name, f.placeholder, f.label, f.ariaLabel].filter(Boolean).join(' '));

export const argKey = (f) => {
  const words = wordsOf(f);
  const raw = words.join('-');
  if (isDateField(f)) {
    for (const [key, vocab] of ALIAS_DATE) if (hasWord(words, vocab)) return key;
  } else {
    // `location` is the TYPED box. A select beside it ("Address Type",
    // "Country") and a wordless extra line ("additionalAddress.info") keep
    // their own names, or every field of an address form would be `location`.
    const typed = !['select', 'select-one', 'select-multiple'].includes(String(f.type ?? 'text').toLowerCase());
    const worded = Boolean(((f.label ?? '') + (f.placeholder ?? '') + (f.ariaLabel ?? '')).trim());
    const placey = typed && worded && !plainlyOther(f);
    if (placey && hasWord(words, LOC_WORDS) && !hasWord(words, DIRECTION)) return 'location';
    for (const [key, vocab] of ALIAS_PLACE) if (hasWord(words, vocab)) return key;
    if (placey && hasWord(words, LOC_WORDS)) return 'location';
  }
  return raw || norm(f.name);
};

const CONTROL = new Set(['hidden', 'submit', 'reset', 'button', 'image']);
const PRIMARY = new Set(['text', 'search', 'date', 'number', 'tel', 'select', 'textarea']);

export const logicalFields = (form) => {
  const out = [];
  for (const f of form.fields ?? []) {
    const type = String(f.type ?? 'text').toLowerCase();
    if (CONTROL.has(type)) continue;
    const required = f.required === true ? true : (f.ariaRequired === true ? true : null);
    const evidence = f.required === true ? 'required' : (f.ariaRequired === true ? 'aria-required' : null);
    out.push({ name: f.name, type, label: f.label ?? null, placeholder: f.placeholder ?? null, role: f.role ?? null,
      ariaLabel: f.ariaLabel ?? null, options: f.options ?? null, required, evidence, arg: argKey(f) });
  }
  // One argument never binds to two fields: on an alias collision the later
  // field keeps its own normalised name instead.
  // A generated id (react-aria..., _r_1h_) with no words is unaddressable by an
  // agent and changes every load: it is not a field anyone can name. Drop it
  // from the usage rather than expose `react-aria9695162196-r-2e=<text>`.
  const generated = (n) => /react-aria|_r_[a-z0-9]+_|[a-z]+-?\d{6,}|^[a-f0-9]{12,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(n ?? ''));
  const wordless = (f) => !said(f.label).trim() && !(f.placeholder ?? '').trim() && !said(f.ariaLabel).trim();
  const kept = out.filter((f) => !(generated(f.name) && wordless(f)));
  // The same logical field is often rendered several times (desktop, mobile,
  // a hidden legacy input) and every copy says "From". Collapse copies that
  // carry identical words, keeping the most interactive one (a combobox, then
  // a required one, then the first) -- one `from`, never `from-2` or worse.
  const byWords = new Map();
  const rank = (f) => (f.role === 'combobox' ? 2 : 0) + (f.required === true ? 1 : 0);
  // A text-like box is the same box whether it says text, tel, search or
  // number (grubhub's ZIP box is rendered once as text and once as tel).
  const tkey = (t) => (['text', 'tel', 'search', 'email', 'number', 'url'].includes(t) ? 'text' : t);
  for (const f of kept) {
    const key = `${tkey(f.type)}|${norm(said(f.label) || f.placeholder || said(f.ariaLabel) || '')}`;
    if (!key.endsWith('|')) {
      const cur = byWords.get(key);
      if (!cur || rank(f) > rank(cur)) byWords.set(key, f);
      continue;
    }
    // a wordless field keys on its own name in a separate namespace ('#' never
    // appears in a words key), so it can never overwrite a real words entry
    byWords.set(`${key}#${f.name}`, f);
  }
  const uniq = kept.filter((f) => [...byWords.values()].includes(f));
  // Whatever still collides gets a numeric suffix, never a generated id. The
  // ORIGINAL key's count is what advances, so a third copy is `from-3`, not a
  // second `from-2` (jetblue produced `from-2` twice).
  const seen = new Map();
  for (const f of uniq) {
    const base = f.arg;
    if (seen.has(base)) {
      const n = seen.get(base) + 1;
      seen.set(base, n);
      f.arg = `${base}-${n}`;
    } else {
      seen.set(base, 1);
    }
  }
  return uniq;
};

const isPrimary = (f) => PRIMARY.has(f.type) || f.role === 'combobox';
const isQueryish = (f) => f.type === 'search'
  || /^(q|k|s|query|search|keyword|keywords|term)$/i.test(f.name ?? '')
  || /\b(search|find)\b/i.test(`${f.label ?? ''} ${f.placeholder ?? ''}`);
const isLocationish = (f) => f.arg === 'location'
  || /address|location|zip|postal|city|deliver/i.test(`${f.label ?? ''} ${f.placeholder ?? ''} ${f.ariaLabel ?? ''} ${f.name ?? ''}`);
const isDateish = (f) => f.type === 'date' || /date|depart|return|checkin|checkout/i.test(f.arg);

const hint = (f) => (f.type === 'date' ? 'YYYY-MM-DD' : f.type === 'number' ? 'integer' : f.type === 'select' ? 'option' : 'text');

// `<..>` only for confirmed-required; everything else `[..]` (optional OR
// unknown -- the fields list carries which).
export const usageLine = (verb, fields) => {
  const req = fields.filter((f) => f.required === true);
  const rest = fields.filter((f) => f.required !== true);
  return [verb, ...req.map((f) => `${f.arg}=<${hint(f)}>`), ...rest.map((f) => `[${f.arg}=<${hint(f)}>]`)].join(' ');
};

// Is this lone text box actually a search box? Only if something SAYS so: its
// type, a search-ish name, a Search/Find label or placeholder, or a search-ish
// action. A lone required PIN, code or email box is not a search box -- naming
// one `search` made a co-browse PIN field united.com's "search" verb.
export const looksLikeSearchBox = (f, form = {}) => f.type === 'search'
  || /^(q|k|s|query|search|keyword|keywords|term)$/i.test(f.name ?? '')
  || /\b(search|find|look)\b/i.test(`${f.label ?? ''} ${f.placeholder ?? ''} ${f.ariaLabel ?? ''}`)
  || /(^|\/)(s|search|find|results?)(\/|$|\?)/i.test(String(form.action ?? ''));

// `key=value` tokens become named arguments; anything else is positional text.
export const parseArgs = (args) => {
  const kv = {}; const positional = [];
  for (const a of args ?? []) {
    const m = /^([a-zA-Z][\w-]*)=([\s\S]*)$/.exec(String(a));
    if (m) kv[m[1]] = m[2]; else positional.push(String(a));
  }
  return { kv, positional };
};

// Validate a call to a structured verb BEFORE touching the page. Returns null
// when well-formed, else the honest failure body: unknown keys are rejected
// with the accepted list; missing confirmed-required keys are named; free text
// on a form that takes named arguments is told so. Every body carries usage.
export const structuredCheck = (verb, args) => {
  const { kv, positional } = parseArgs(args);
  const fields = verb.fields ?? [];
  const accepted = fields.map((f) => f.arg);
  const usage = verb.usage ?? usageLine(verb.name ?? 'search', fields);
  const unknown = Object.keys(kv).filter((k) => !accepted.includes(k));
  if (unknown.length) return { error: 'unknown_args', message: `unknown argument(s): ${unknown.join(', ')}`, unknown, accepted, usage, fields };
  const required = fields.filter((f) => f.required === true).map((f) => f.arg);
  const missing = required.filter((k) => !(k in kv));
  if (missing.length) return { error: 'missing_required_args', message: `${verb.name ?? 'search'} requires ${required.join(', ')}`, missing, usage, fields };
  if (!Object.keys(kv).length) {
    return { error: 'structured_args_required', message: `this form takes named arguments, not free text${positional.length ? ` ("${positional.join(' ')}")` : ''}`, usage, fields };
  }
  return null;
};

// How a field is driven. Dates and selects are their own thing; everything
// else is typed into -- and if a listbox opens while typing, the runtime picks
// the matching option, so a text box that is secretly an autocomplete (an
// airline's origin field with no role attribute) still works.
export const controlKind = (f) => {
  if (f.type === 'select') return 'select';
  if (isDateField(f)) return 'date';   // by type or a date word -- never by a direction word alone
  return (f.role === 'combobox') ? 'combobox' : 'text';
};

// The steps to take, in dependency order: places and text first (a date widget
// often enables only after a location is chosen), then selects, then dates.
// Each step carries the field's own words too, so the filler can find it by
// label, placeholder or aria-label when its id is dynamic (jetblue).
export const fillPlan = (fields, kv) => {
  const order = { text: 0, combobox: 0, select: 1, date: 2 };
  return (fields ?? []).filter((f) => f.arg in (kv ?? {}))
    .map((f) => ({ arg: f.arg, name: f.name, value: String(kv[f.arg]), kind: controlKind(f),
      label: f.label ?? null, placeholder: f.placeholder ?? null, ariaLabel: f.ariaLabel ?? null }))
    .sort((a, b) => order[a.kind] - order[b.kind]);
};

// ISO in; the common local form out, tried only when ISO is not accepted.
export const toUS = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? ''));
  return m ? `${m[2]}/${m[3]}/${m[1]}` : null;
};

// A tracking / analytics form (doordash posts to /tr with fields id, ev, dl,
// rl) is not a command: every field wordless, untyped, unrequired, and the
// action not search-ish. Naming it by its path made junk verbs (`tr`, `us`).
export const looksLikeJunkForm = (form) => {
  const fields = logicalFields(form);
  if (!fields.length) return true;
  const wordless = (f) => !(f.label ?? '').trim() && !(f.placeholder ?? '').trim() && !(f.ariaLabel ?? '').trim();
  const typed = (f) => ['search', 'date', 'select', 'password', 'email', 'number', 'tel'].includes(f.type) || f.role === 'combobox';
  const searchish = /(^|\/)(s|search|find|results?)(\/|$|\?)/i.test(String(form.action ?? ''));
  return !searchish && !fields.some(isQueryish) && fields.every((f) => wordless(f) && !typed(f) && f.required !== true);
};

export const classifyForm = (form) => {
  const fields = logicalFields(form);
  if (fields.some((f) => f.type === 'password')) return { kind: 'login', fields };
  const primary = fields.filter(isPrimary);
  const required = primary.filter((f) => f.required === true);
  const args = primary.map((f) => f.arg);
  const hasPair = PAIRS.some(([a, b]) => args.includes(a) && args.includes(b));
  const structured = primary.length >= 2
    && (required.length >= 2 || (required.length >= 1 && hasPair) || (hasPair && primary.some(isDateish)));
  if (structured) return { kind: 'structured', fields: primary, usage: usageLine('search', primary) };
  // A lone location box ("Enter an address, neighborhood, city, or ZIP code")
  // is a location gate whether or not the site marked it required: it is the
  // only thing to fill. Requirement stays as captured (unknown is honest);
  // a call with no named argument is still refused with the usage.
  const locs = primary.filter((f) => isLocationish(f) && !plainlyOther(f));   // "Email address" is not a location
  // The gate is the location box; what surrounds it may be selects (address
  // type, country) or wordless extras (an apartment line) without changing
  // what the form is for. Any other WORDED text box makes it something else.
  const wordedText = (f) => f.type === 'text' && !isLocationish(f) && Boolean((f.label ?? f.placeholder ?? f.ariaLabel ?? '').trim());
  // A required email/phone/password beside it makes the form a signup, not a
  // gate; a box that says "Search for city, state, or zip code" is a place
  // box, so its "search" word does not make it a query.
  const signup = fields.some((f) => plainlyOther(f) && f.required === true);   // an email box is not primary, but it still says signup
  const onlyLocation = locs.length >= 1 && !signup && !primary.some((f) => isQueryish(f) && !isLocationish(f)) && !primary.some(wordedText)
    && required.every((f) => isLocationish(f) || f.type !== 'text');
  if (onlyLocation) {
    return { kind: 'location', fields: primary, usage: usageLine('set-location', primary) };
  }
  if (primary.some(isQueryish) || (primary.filter((f) => f.type === 'text').length === 1 && fields.length <= 2 && !primary.some(plainlyOther))) {
    return { kind: 'search', fields: primary, usage: usageLine('search', primary) };
  }
  return { kind: null, fields: primary };
};

// The date a field reads back must be the date asked for: its day and its
// month (as a number or a name) and, when the display carries a year, that
// year. "10/15/2025" for 2026-10-15 is the wrong date, not a near miss.
export const dateReadsBack = (got, iso) => {
  if (!got) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso));
  if (!m) return String(got).replace(/\D/g, '').length >= 6;
  const [, y, mo, d] = m;
  const g = String(got).toLowerCase();
  const mon = new Date(Date.UTC(2000, +mo - 1, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }).toLowerCase();
  const nums = (g.match(/\d+/g) ?? []).map(Number);
  if (g.includes(mon)) {
    // "Oct 15", "Oct 15, 2026", "2026 Oct 15", "15 Oct 26": the day must be
    // there; every other number is a year and must be ours (4 or 2 digits).
    if (!nums.includes(+d)) return false;
    const rest = nums.filter((n, i) => i !== nums.indexOf(+d));
    return rest.every((n) => n === +y || (n < 100 && n === +y % 100));
  }
  // Bare numbers read in US order: month, day, then an optional year (4 or 2
  // digits) -- or ISO order when a four-digit year leads.
  if (nums.length < 2) return false;
  const [a, b, c] = nums[0] >= 1000 ? [nums[1], nums[2], nums[0]] : nums;
  const yearOk = c === undefined || c === +y || (c < 100 && c === +y % 100);
  return a === +mo && b === +d && yearOk;
};

// What a suggestion widget settled on must still be what was typed: the
// typed value's first word (a zip, a street number, an airport code) has to
// survive in the settled text, or the widget chose something else.
const plain = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const settledMatches = (settled, typed) => {
  const words = plain(typed).split(' ').filter(Boolean);
  if (!words.length) return false;
  // A bare zip must land in zip position -- after a state code -- or the
  // widget took it as a street number somewhere else entirely.
  if (words.length === 1 && /^\d{5}$/.test(words[0])) return new RegExp(`\\b[a-z]{2} ${words[0]}\\b`).test(plain(settled));
  const key = words.slice(0, 3).join(' ');   // "new york ny", "350 5th ave", "jfk" -- never just "350 5th"
  return plain(settled).includes(key);
};
// The option to click for a typed value: for a bare zip, one that carries
// it in zip position; otherwise one that contains the typed text.
export const optionMatches = (optionText, typed) => {
  const t = plain(typed);
  if (/^\d{5}$/.test(t)) return settledMatches(optionText, typed);   // zip position
  return Boolean(t) && plain(optionText).includes(t);                // the whole typed text
};

// A location counts as set when the page shows what was chosen somewhere
// that is not a refusal ("sorry, we cannot deliver to ..."). Text alone: a
// navigation or a changed page length proves nothing.
// Every comma part of a place, as whole words, in order of appearance not
// required: "New York, NY" needs "new york" and "ny"; "SF, CA, US" needs all
// three. A single-part place needs itself as whole words.
const placeShown = (t, v) => {
  const parts = String(v ?? '').split(',').map((x) => plain(x)).filter((x) => x.length >= 2);
  return parts.length > 0 && parts.every((part) => new RegExp(`\\b${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(t));
};

export const locationShown = (text, chosen) => {
  // Evidence, in strength order: the zip (specific on its own); else the
  // street shown together with its city; a place with no street (a city)
  // must be shown with every part it was given ("New York" alone never
  // confirms "New York, NY"). A refusal within a sentence of the match
  // ("cannot deliver to ...") cancels it.
  const parts = String(chosen ?? '').split(',').map((x) => plain(x)).filter(Boolean);
  if (!parts.length) return false;
  const body = plain(text);
  const REFUSAL = /\b(not|cannot|can t|unable|invalid|error|sorry|don t|doesn t|outside|unavailable|no (stores|results|locations))\b/;
  const clean = (key) => {
    if (!key) return false;
    const re = new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
    for (let m = re.exec(body); m; m = re.exec(body)) {
      const around = body.slice(Math.max(0, m.index - 80), m.index + key.length + 80);
      if (!REFUSAL.test(around)) return true;
    }
    return false;
  };
  const zips = parts.flatMap((x) => x.match(/\b\d{5}\b/g) ?? []);
  if (zips.some(clean)) return true;
  const street = /\d/.test(parts[0]) ? parts[0] : null;
  const words = (x) => x.replace(/\b\d{5}\b/g, '').replace(/\b(us|usa)\b/g, '').trim();
  if (street) return clean(street);   // a numbered street is specific on its own
  return parts.map(words).filter((x) => x.length >= 2).every(clean);
};

// A page that refuses the request ("No flights available", "please correct
// the dates") vouches for nothing on it, however it was reached.
// About the REQUEST, not about one item: a fare marked "Unavailable" on a
// results page is not the page refusing the search.
export const pageRefuses = (text) => /\b(no (flights|results|fares|options|matches|listings|stores|restaurants)( were)?( found| available)?|0 results|nothing found|we (couldn't|could not|didn't|did not) find|did not match|please (correct|check) (the|your)|try (again|different|another)|not (a )?valid|invalid (date|address|zip|airport|city|input))\b/i.test(String(text ?? ''));

// A structured search is proven only by the page DISPLAYING the criteria it
// applied: each place value by name, each date as "Oct 15" / "10/15" /
// "2026-10-15", and no refusal anywhere. Rows that appeared are not proof
// on their own; a site that silently dropped a date still shows rows.
export const criteriaShown = (text, kv, picked = {}) => {
  const t = plain(text);
  if (!t || pageRefuses(text)) return false;
  for (const [k, v] of Object.entries(kv ?? {})) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v));
    if (m) {
      const [, y, mo, d] = m;
      const mon = new Date(Date.UTC(2000, +mo - 1, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }).toLowerCase();
      // "Oct 15", "10/15", "2026-10-15", "15 Oct", and the end of a range
      // shown as "Oct 15 - 22" (the same month named once).
      const forms = [`${mon} ${+d}`, `${mon} ${d}`, `${+mo} ${+d}`, `${mo} ${d}`, `${y} ${mo} ${d}`, `${+d} ${mon}`, `${mon} \\d{1,2} ${+d}`, `${mon} \\d{1,2} ${d}`];
      const hit = forms.map((f) => new RegExp(`(?:(\\d{4}) )?\\b${f}\\b(?: (\\d{4}))?`).exec(t)).find(Boolean);
      if (!hit) return false;
      const shownYear = hit[1] ?? hit[2];
      if (shownYear && shownYear !== y) return false;   // "2025 10 15" or "Oct 15 2025" displayed for 2026-10-15 is a contradiction
    } else {
      // A place the site's own suggestion list confirmed (the widget settled
      // on a matching pick) is applied by the site's own hand; otherwise the
      // page must show EVERY part of it as whole words ("New York" and "NY"
      // for "New York, NY" -- "New York Mills" does not pass).
      if (picked[k]) continue;
      if (!placeShown(t, v)) return false;
    }
  }
  return true;
};
