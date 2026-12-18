// The structured-search classifier is pure: a form (what discovery captured)
// in, a classification out. These pin the contract before any runtime wiring:
// united-like from/to/date forms are STRUCTURED, a search box with optional
// filters stays a scalar SEARCH, a lone required address box is a LOCATION
// gate, and required is only ever claimed from evidence the form volunteered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyForm, argKey, usageLine, parseArgs, structuredCheck, looksLikeSearchBox, controlKind, fillPlan, toUS } from '../forms.mjs';

test('controlKind: dates by type or by name, selects, comboboxes, else text', () => {
  assert.equal(controlKind({ type: 'date' }), 'date');
  assert.equal(controlKind({ type: 'text', name: 'DepartDate', arg: 'depart' }), 'date');
  assert.equal(controlKind({ type: 'select' }), 'select');
  assert.equal(controlKind({ type: 'text', role: 'combobox', arg: 'from' }), 'combobox');
  assert.equal(controlKind({ type: 'text', name: 'bookFlightOriginInput', arg: 'from' }), 'text');
});

test('fillPlan keeps only provided args and orders places/text before selects before dates', () => {
  const fields = [
    { arg: 'depart', name: 'DepartDate', type: 'text' },
    { arg: 'from', name: 'origin', type: 'text' },
    { arg: 'passengers', name: 'pax', type: 'select' },
    { arg: 'to', name: 'dest', type: 'text', role: 'combobox' },
    { arg: 'return', name: 'ReturnDate', type: 'text' },
  ];
  const plan = fillPlan(fields, { from: 'SFO', to: 'JFK', depart: '2026-10-15', passengers: '2' });
  assert.deepEqual(plan.map((s) => s.arg), ['from', 'to', 'passengers', 'depart']);
  assert.deepEqual(plan.map((s) => s.kind), ['text', 'combobox', 'select', 'date']);
  assert.equal(plan.find((s) => s.arg === 'depart').value, '2026-10-15');
});

test('toUS turns ISO into the common local form, and nothing else', () => {
  assert.equal(toUS('2026-10-15'), '10/15/2026');
  assert.equal(toUS('next friday'), null);
});

test('a lone text box is a search box only when something says so', () => {
  // the co-browse PIN box that became united.com's "search" verb
  assert.equal(looksLikeSearchBox(f('cobrowse.pin', 'text', { required: true }), { action: 'https://united.com/' }), false);
  assert.equal(looksLikeSearchBox(f('email', 'text', { label: 'Email' }), { action: 'https://site.example/subscribe' }), false);
  assert.equal(looksLikeSearchBox(f('q', 'text'), { action: 'https://site.example/' }), true);
  assert.equal(looksLikeSearchBox(f('term', 'text', { placeholder: 'Search products' }), {}), true);
  assert.equal(looksLikeSearchBox(f('x', 'text'), { action: 'https://site.example/search' }), true);
  assert.equal(looksLikeSearchBox(f('x', 'search'), {}), true);
});

test('duplicate renderings of one field collapse to the best copy; wordless generated ids are dropped', () => {
  // jetblue: "From" rendered as a required react-aria combobox, a plain copy, and a hidden legacy input
  const form = { action: 'https://air.example/', method: 'GET', fields: [
    f('react-aria9695162196-_r_1h_', 'text', { label: 'From', placeholder: ' ', role: 'combobox', required: true }),
    f('react-aria9695162196-_r_1p_', 'text', { label: 'From', placeholder: ' ' }),
    f('from', 'text', { required: true }),
    f('react-aria9695162196-_r_20_', 'text', { label: 'To', placeholder: ' ', role: 'combobox', required: true }),
    f('react-aria9695162196-_r_2e_', 'text'),                       // wordless generated id: unaddressable
    f('DepartDate', 'text', { required: true }),
  ] };
  const c = classifyForm(form);
  assert.equal(c.kind, 'structured');
  const args = c.fields.map((x) => x.arg);
  assert.deepEqual(args.filter((a) => a.startsWith('from')), ['from', 'from-2'].slice(0, args.filter((a) => a.startsWith('from')).length));
  assert.equal(args.filter((a) => a === 'from').length, 1);
  assert.ok(!args.some((a) => /react-aria/.test(a)), 'no generated-id keys in the usage');
  // the kept `from` is the combobox copy
  assert.equal(c.fields.find((x) => x.arg === 'from').role, 'combobox');
  assert.ok(args.includes('to') && args.includes('depart'));
});

test('a lone unmarked location box is a location gate (zillow); its requirement stays unknown, but a bare call is refused', async () => {
  const form = { action: 'https://homes.example/', method: 'GET', fields: [
    f('x', 'text', { placeholder: 'Enter an address, neighborhood, city, or ZIP code' }),
  ] };
  const c = classifyForm(form);
  assert.equal(c.kind, 'location');
  assert.equal(c.fields[0].arg, 'location');
  assert.equal(c.fields[0].required, null);
  assert.equal(structuredCheck({ name: 'set-location', fields: c.fields, usage: c.usage }, []).error, 'structured_args_required');
  assert.equal(structuredCheck({ name: 'set-location', fields: c.fields, usage: c.usage }, ['location=New York, NY']), null);
});

test('looksLikeJunkForm: a wordless tracking form is junk; real search and structured forms are not', async () => {
  const { looksLikeJunkForm } = await import('../forms.mjs');
  // doordash posts to /tr with id, ev, dl, rl -- an analytics pixel, not a command
  assert.equal(looksLikeJunkForm({ action: 'https://food.example/tr', method: 'POST', fields: [
    f('id', 'text'), f('ev', 'text'), f('dl', 'text'), f('rl', 'text'),
  ] }), true);
  assert.equal(looksLikeJunkForm({ action: 'https://shop.example/s', method: 'GET', fields: [f('k', 'text', { placeholder: 'Search' })] }), false);
  assert.equal(looksLikeJunkForm({ action: 'https://air.example/book', method: 'GET', fields: [
    f('origin', 'text', { label: 'From' }), f('dest', 'text', { label: 'To' }), f('d', 'date', { label: 'Departure date' }),
  ] }), false);
  // a wordless but REQUIRED field is a real control, not junk
  assert.equal(looksLikeJunkForm({ action: 'https://site.example/', method: 'POST', fields: [f('pin', 'text', { required: true })] }), false);
});

test('collision suffixes advance: three wordless copies of one field are from, from-2, from-3', () => {
  const form = { action: 'https://air.example/', method: 'GET', fields: [
    f('from', 'text', { required: true }), f('from_mobile', 'text', { required: true, ariaLabel: 'From' }), f('fromLegacy', 'text', { required: true }),
  ] };
  // all three alias to `from`; none share words with another (two are wordless with distinct names, one has aria "From")
  const args = classifyForm(form).fields.map((x) => x.arg).filter((a) => a.startsWith('from'));
  assert.deepEqual(args, ['from', 'from-2', 'from-3']);
});

test('parseArgs splits key=value from positional text', () => {
  const { kv, positional } = parseArgs(['from=SFO', 'to=New York', 'extra word']);
  assert.deepEqual(kv, { from: 'SFO', to: 'New York' });
  assert.deepEqual(positional, ['extra word']);
});

test('structuredCheck: names missing required args, rejects unknown keys, refuses free text; null when well-formed', () => {
  const verb = { name: 'search', usage: 'search from=<text> to=<text> [depart=<YYYY-MM-DD>]', fields: [
    { arg: 'from', name: 'origin', type: 'text', required: true },
    { arg: 'to', name: 'dest', type: 'text', required: true },
    { arg: 'depart', name: 'd', type: 'date', required: null },
  ] };
  const miss = structuredCheck(verb, ['from=SFO']);
  assert.equal(miss.error, 'missing_required_args');
  assert.deepEqual(miss.missing, ['to']);
  assert.equal(miss.usage, verb.usage);
  const unk = structuredCheck(verb, ['from=SFO', 'to=JFK', 'foo=1']);
  assert.equal(unk.error, 'unknown_args');
  assert.deepEqual(unk.unknown, ['foo']);
  assert.deepEqual(unk.accepted, ['from', 'to', 'depart']);
  const free = structuredCheck({ ...verb, fields: verb.fields.map((f) => ({ ...f, required: null })) }, ['New York']);
  assert.equal(free.error, 'structured_args_required');
  assert.match(free.message, /New York/);
  assert.equal(structuredCheck(verb, ['from=SFO', 'to=JFK']), null);
});

const f = (name, type, extra = {}) => ({ name, type, ...extra });

test('a from/to/date form is structured by shape, even with no required attrs', () => {
  const form = { action: 'https://air.example/book', method: 'GET', fields: [
    f('origin', 'text', { label: 'From' }),
    f('destination', 'text', { label: 'To' }),
    f('departureDate', 'date', { label: 'Departure date' }),
    f('returnDate', 'date', { label: 'Return date' }),
    f('pax', 'select', { label: 'Passengers', options: ['1', '2', '3'] }),
  ] };
  const c = classifyForm(form);
  assert.equal(c.kind, 'structured');
  const args = c.fields.map((x) => x.arg);
  assert.ok(args.includes('from') && args.includes('to') && args.includes('depart') && args.includes('return'));
  // requirement was inferred from shape, never asserted as fact
  assert.ok(c.fields.every((x) => x.required === null));
  assert.match(usageLine('search', c.fields), /search .*from=<text>.*to=<text>.*depart=<YYYY-MM-DD>/);
});

test('two confirmed-required primary fields is structured', () => {
  const form = { action: 'https://cars.example/reserve', method: 'POST', fields: [
    f('pickupLocation', 'text', { required: true, label: 'Pick-up location' }),
    f('pickupDate', 'date', { required: true, label: 'Pick-up date' }),
    f('promo', 'text', { label: 'Promo code' }),
  ] };
  const c = classifyForm(form);
  assert.equal(c.kind, 'structured');
  const req = c.fields.filter((x) => x.required === true);
  assert.equal(req.length, 2);
  assert.ok(req.every((x) => x.evidence === 'required'));
  // an unmarked field is unknown, not "optional"
  assert.equal(c.fields.find((x) => x.name === 'promo').required, null);
});

test('a search box plus optional filters is a scalar search, not structured', () => {
  const form = { action: 'https://shop.example/s', method: 'GET', fields: [
    f('k', 'text', { placeholder: 'Search' }),
    f('sort', 'select', { options: ['relevance', 'price'] }),
    f('category', 'select', { options: ['all', 'books'] }),
  ] };
  assert.equal(classifyForm(form).kind, 'search');
});

test('a type=search input is a scalar search', () => {
  const form = { action: 'https://site.example/find', method: 'GET', fields: [f('q', 'search')] };
  assert.equal(classifyForm(form).kind, 'search');
});

test('a lone required address combobox is a location gate', () => {
  const form = { action: 'https://food.example/', method: 'GET', fields: [
    f('address', 'text', { role: 'combobox', ariaRequired: true, placeholder: 'Enter delivery address' }),
  ] };
  const c = classifyForm(form);
  assert.equal(c.kind, 'location');
  assert.equal(c.fields[0].arg, 'location');
  assert.equal(c.fields[0].required, true);
  assert.equal(c.fields[0].evidence, 'aria-required');
});

test('argKey prefers label, then aria, then placeholder, then name; aliases by ROLE (place vs date)', () => {
  assert.equal(argKey(f('origin', 'text', { label: 'From' })), 'from');
  assert.equal(argKey(f('x1', 'text', { ariaLabel: 'Destination' })), 'to');
  // a direction word on a PLACE field is a place, not a date (southwest's airport boxes)
  assert.equal(argKey(f('x2', 'text', { placeholder: 'Depart' })), 'from');
  assert.equal(argKey(f('x2b', 'text', { placeholder: 'Arrive' })), 'to');
  assert.equal(argKey(f('x2c', 'text', { label: 'Return Location (ZIP, City or Airport)' })), 'to');
  // the same words on a DATE field are dates
  assert.equal(argKey(f('x3', 'date', { label: 'Return' })), 'return');
  assert.equal(argKey(f('x3b', 'date', { label: 'Departure date' })), 'depart');
  assert.equal(argKey(f('x3c', 'text', { label: 'Pick-up date' })), 'depart');
  assert.equal(argKey(f('DepartDate', 'text')), 'depart');   // camelCase name says "date"
  assert.equal(argKey(f('addr', 'text', { label: 'Delivery address' })), 'location');
  // no alias: the normalized original, never a made-up vertical word
  assert.equal(argKey(f('x4', 'text', { label: 'Promo code' })), 'promo-code');
});

test('isDateField: by type or a date word, never by a direction word; a place is never a date', async () => {
  const { isDateField } = await import('../forms.mjs');
  assert.equal(isDateField(f('d', 'date')), true);
  assert.equal(isDateField(f('DepartDate', 'text')), true);
  assert.equal(isDateField(f('x', 'text', { label: 'Pick-up date' })), true);
  assert.equal(isDateField(f('x', 'text', { placeholder: 'Depart' })), false);
  assert.equal(isDateField(f('x', 'text', { label: 'Return Location (ZIP, City or Airport)' })), false);
});

test('login forms are left to the existing login path', () => {
  const form = { action: 'https://site.example/login', method: 'POST', fields: [
    f('email', 'email'), f('password', 'password'),
  ] };
  assert.equal(classifyForm(form).kind, 'login');
});

test('usage marks confirmed-required as <..> and everything else as [..]', () => {
  const fields = [
    { arg: 'from', type: 'text', required: true }, { arg: 'to', type: 'text', required: true },
    { arg: 'depart', type: 'date', required: null }, { arg: 'passengers', type: 'select', required: null },
  ];
  assert.equal(usageLine('search', fields), 'search from=<text> to=<text> [depart=<YYYY-MM-DD>] [passengers=<option>]');
});

test('a lone promo-code, coupon, email or phone box is not a search', async () => {
  const { classifyForm } = await import('../forms.mjs');
  const one = (name, placeholder) => ({ action: 'https://x.test/', method: 'GET', fields: [{ name, type: 'text', placeholder }], hidden: [] });
  assert.equal(classifyForm(one('promoCode', 'Enter promo code')).kind, null);
  assert.equal(classifyForm(one('coupon', 'Coupon code')).kind, null);
  assert.equal(classifyForm(one('email', 'Email address')).kind, null);
  assert.equal(classifyForm(one('q', 'Search')).kind, 'search', 'a real search box still is');
});

test('an address form -- a street box among type/country selects and a wordless apt line -- is a location gate (papajohns)', async () => {
  const { classifyForm } = await import('../forms.mjs');
  const f = { action: 'https://www.papajohns.com/order/delivery', method: 'GET', hidden: [], fields: [
    { name: 'addressType', type: 'select-one', label: 'Address Type', options: ['House', 'Apartment', 'Business'] },
    { name: 'country', type: 'select-one', label: 'Country', options: ['US', 'CA'] },
    { name: 'streetAddress', type: 'text', placeholder: 'Street Address' },
    { name: 'additionalAddress.option', type: 'select-one', options: ['Apt', 'Suite'] },
    { name: 'additionalAddress.info', type: 'text' },
  ] };
  const c = classifyForm(f);
  assert.equal(c.kind, 'location');
  assert.ok(c.fields.some((x) => /address|location/.test(x.arg)), `a location arg: ${c.fields.map((x) => x.arg)}`);
});

test('the same box rendered as tel and as text collapses to one `location`, never `location-2` alone (grubhub)', async () => {
  const { classifyForm } = await import('../forms.mjs');
  const f = { action: 'https://www.grubhub.com/', method: 'GET', hidden: [], fields: [
    { name: 'zIPCode', type: 'text', label: 'ZIP Code', placeholder: '11111', required: true },
    { name: 'zIPCode', type: 'tel', label: 'ZIP Code', placeholder: '11111', required: true },
  ] };
  const c = classifyForm(f);
  assert.equal(c.kind, 'location');
  assert.deepEqual(c.fields.map((x) => x.arg), ['location']);
});

test('an email+zip signup form is not a location gate, and the email box never takes the `location` name (grubhub)', async () => {
  const { classifyForm } = await import('../forms.mjs');
  const f = { action: 'https://www.grubhub.com/', method: 'GET', hidden: [], fields: [
    { name: 'emailAddress', type: 'email', placeholder: 'your@email.com', required: true },
    { name: 'zIPCode', type: 'tel', label: 'ZIP Code', placeholder: '11111', required: true },
  ] };
  const c = classifyForm(f);
  assert.notEqual(c.kind, 'location');
  assert.ok(!c.fields.some((x) => x.arg === 'location' && /email/i.test(x.name)), 'email is never `location`');
});

test('a "Search for city, state, or zip code" box is a location gate, not a search (dunkin)', async () => {
  const { classifyForm } = await import('../forms.mjs');
  const f = { action: 'https://www.dunkindonuts.com/locations/', method: 'GET', hidden: [], fields: [
    { name: 'pickup-input', type: 'text', placeholder: 'Search for city, state, or zip code' },
    { name: 'delivery-input', type: 'text', placeholder: 'Search for city, state, or zip code' },
  ] };
  const c = classifyForm(f);
  assert.equal(c.kind, 'location');
  assert.deepEqual(c.fields.map((x) => x.arg), ['location']);
});

test('a box whose only words are its aria-label is not junk (chipotle "Enter your address")', async () => {
  const { looksLikeJunkForm, classifyForm } = await import('../forms.mjs');
  const f = { action: 'https://www.chipotle.com/', method: 'GET', hidden: [], fields: [{ name: 'ChipotleSearch0.41214141719378605', type: 'text', ariaLabel: 'Enter your address' }] };
  assert.equal(looksLikeJunkForm(f), false);
  assert.equal(classifyForm(f).kind, 'location');
});

test('a broken i18n label ("Input label is undefined") is no label: the name and placeholder speak instead (alaskaair)', async () => {
  const { logicalFields } = await import('../forms.mjs');
  const f = { action: 'https://www.alaskaair.com/', method: 'GET', hidden: [], fields: [
    { name: 'from-combobox-input', type: 'text', ariaLabel: 'Input label is undefined', required: true },
    { name: 'to-combobox-input', type: 'text', ariaLabel: 'Input label is undefined', required: true },
    { name: 'qieqqe8wwwk-input', type: 'text', placeholder: 'MM/DD/YYYY', ariaLabel: 'Input label is undefined', required: true },
  ] };
  const args = logicalFields(f).map((x) => x.arg);
  assert.deepEqual(args.slice(0, 2), ['from', 'to']);
  assert.ok(!args.some((a) => /undefined/.test(a)), `no arg named after a broken label: ${args}`);
});

test('dateReadsBack: the day, the month, and the year when the display shows one', async () => {
  const { dateReadsBack } = await import('../forms.mjs');
  assert.equal(dateReadsBack('10/15', '2026-10-15'), true);
  assert.equal(dateReadsBack('Oct 15, 2026', '2026-10-15'), true);
  assert.equal(dateReadsBack('10/15/2025', '2026-10-15'), false, 'the wrong year is the wrong date');
  assert.equal(dateReadsBack('09/22', '2026-10-15'), false);
  assert.equal(dateReadsBack('', '2026-10-15'), false);
});

test('settledMatches: a suggestion widget must settle on what was typed', async () => {
  const { settledMatches } = await import('../forms.mjs');
  assert.equal(settledMatches('New York, NY 10001 US', '10001'), true);
  assert.equal(settledMatches('350 5th Ave, New York, NY, 10118', '350 5th Ave, New York, NY 10001'), true);
  assert.equal(settledMatches('Los Angeles (LAX)', 'JFK'), false, 'a different place is not accepted');
  assert.equal(settledMatches('', '10001'), false);
});

test('locationShown: the chosen place shown on the page, never inside a refusal', async () => {
  const { locationShown } = await import('../forms.mjs');
  assert.equal(locationShown('Delivering to 350 5th Ave, New York. Menu: ...', '350 5th Ave, New York, NY 10001'), true);
  assert.equal(locationShown('Sorry, we cannot deliver to 350 5th Ave right now.', '350 5th Ave, New York, NY 10001'), false);
  assert.equal(locationShown('Your store: Pizza Hut, 8th Ave, New York, NY. Local deals...', '350 5th Ave, New York, NY 10001 US'), false, 'the city alone does not confirm this address');
  assert.equal(locationShown('Sign in to continue', '350 5th Ave'), false);
});

test('settledMatches: two typed words must survive ("New Orleans" is not "New York"); a code may be canonicalised with its code kept', async () => {
  const { settledMatches } = await import('../forms.mjs');
  assert.equal(settledMatches('New Orleans, LA', 'New York, NY'), false);
  assert.equal(settledMatches('New York, NY 10001 US', 'New York'), true);
  assert.equal(settledMatches('John F. Kennedy International Airport (JFK)', 'JFK'), true);
  assert.equal(settledMatches('John F. Kennedy International Airport', 'JFK'), false, 'the code vanished: not proven');
});

test('dateReadsBack: US order for bare numbers, two-digit years count', async () => {
  const { dateReadsBack } = await import('../forms.mjs');
  assert.equal(dateReadsBack('11/10/2026', '2026-10-11'), false, 'day and month swapped');
  assert.equal(dateReadsBack('10/11/2026', '2026-10-11'), true);
  assert.equal(dateReadsBack('10/15/25', '2026-10-15'), false, 'a two-digit year is a year');
  assert.equal(dateReadsBack('10/15/26', '2026-10-15'), true);
  assert.equal(dateReadsBack('Oct 15', '2026-10-15'), true);
});

test('locationShown: strong evidence is the typed street or zip, and a refusal may follow the place too', async () => {
  const { locationShown } = await import('../forms.mjs');
  assert.equal(locationShown('350 5th Ave is outside our delivery area', '350 5th Ave, New York, NY 10001'), false, 'refusal after the place');
  assert.equal(locationShown('Popular restaurants in New York', '350 5th Ave, New York, NY 10001'), false, 'the city alone is not this address');
  assert.equal(locationShown('Delivering to 350 5th Ave', '350 5th Ave, New York, NY 10001'), true);
  assert.equal(locationShown('Your store for 10001: Pizza Hut 8th Ave', 'New York, NY 10001 US'), true, 'the zip is specific');
});

test('dateReadsBack: an ISO display reads year first', async () => {
  const { dateReadsBack } = await import('../forms.mjs');
  assert.equal(dateReadsBack('2026-10-22', '2026-10-22'), true);
  assert.equal(dateReadsBack('2026-10-22', '2026-10-15'), false);
});

test('settledMatches: a typed zip must settle in zip position, not as a street number (lugless: 94105 East Reata Road, WA)', async () => {
  const { settledMatches } = await import('../forms.mjs');
  assert.equal(settledMatches('San Francisco, CA, 94105, US', '94105'), true);
  assert.equal(settledMatches('New York, NY 10001 US', '10001'), true);
  assert.equal(settledMatches('94105 East Reata Road, Kennewick, WA, 99338, US', '94105'), false);
});

test('optionMatches needs the whole typed text; dateReadsBack with a month name reads any year exactly', async () => {
  const { optionMatches, dateReadsBack } = await import('../forms.mjs');
  assert.equal(optionMatches('350 5th Street, Boston', '350 5th Avenue, New York'), false);
  assert.equal(optionMatches('350 5th Avenue, New York, NY, USA', '350 5th Avenue, New York'), true);
  assert.equal(optionMatches('San Francisco, CA, 94105, US', '94105'), true);
  assert.equal(dateReadsBack('2026 Oct 15', '2026-10-15'), true);
  assert.equal(dateReadsBack('Oct 15, 2025', '2026-10-15'), false);
  assert.equal(dateReadsBack('15 Oct 26', '2026-10-15'), true);
});

test('criteriaShown: the page must display every applied criterion -- places by name, dates by month and day -- and refuse nothing', async () => {
  const { criteriaShown } = await import('../forms.mjs');
  const kv = { from: 'SFO', to: 'LAS', depart: '2026-10-15', return: '2026-10-22' };
  assert.equal(criteriaShown('Select flights SFO to LAS Oct 15 - 22 Depart: SFO LAS', kv), true);
  assert.equal(criteriaShown('Select flights SFO to LAS Oct 15 - 22 No flights available for these dates', kv), false);
  assert.equal(criteriaShown('Select flights SFO to LAS Oct 15 - 22 Wanna Get Away $134 Anytime Unavailable Business $244', kv), true, 'one unavailable fare is not a refusal');
  assert.equal(criteriaShown('Select your travel dates SFO LAS', kv), false, 'the dates are not shown yet');
  assert.equal(criteriaShown('One-way New York, NY, 10001 to 94105 East Reata Road, Kennewick Thu, Oct 15', { from: '10001', to: '94105', 'arrival-date': '2026-10-15' }), true);
});

test('criteriaShown and locationShown need every part of a place as whole words, and a displayed year must agree', async () => {
  const { criteriaShown, locationShown } = await import('../forms.mjs');
  assert.equal(criteriaShown('Flights New York Mills to Boston, MA Oct 15', { from: 'New York, NY', to: 'Boston, MA', depart: '2026-10-15' }), false, 'New York Mills is not New York, NY');
  assert.equal(criteriaShown('Flights New York, NY to Boston, MA Oct 15', { from: 'New York, NY', to: 'Boston, MA', depart: '2026-10-15' }), true);
  assert.equal(criteriaShown('SFO to LAS Oct 15 2025', { from: 'SFO', to: 'LAS', depart: '2026-10-15' }), false, 'a contradicting year');
  assert.equal(locationShown('Popular restaurants in New York', 'New York, NY'), false, 'the state part is missing');
  assert.equal(locationShown('Delivering to New York, NY', 'New York, NY'), true);
  assert.equal(locationShown('Delivering to 350 5th Ave, New York', '350 5th Ave, New York, NY 10001'), true, 'zip in the chosen text is not on the page, but street + city are');
});

test('criteriaShown: a leading year that contradicts fails; settledMatches needs three words when typed', async () => {
  const { criteriaShown, settledMatches } = await import('../forms.mjs');
  assert.equal(criteriaShown('SFO LAS 2025-10-15', { from: 'SFO', to: 'LAS', depart: '2026-10-15' }), false);
  assert.equal(criteriaShown('SFO LAS 2026-10-15', { from: 'SFO', to: 'LAS', depart: '2026-10-15' }), true);
  assert.equal(settledMatches('350 5th Street, Boston, MA', '350 5th Avenue, New York, NY'), false);
  assert.equal(settledMatches('350 5th Avenue, New York, NY, USA', '350 5th Ave, New York, NY'), true, 'Ave is a prefix of Avenue');
  assert.equal(settledMatches('New York, NY 10001 US', 'New York, NY'), true);
});
