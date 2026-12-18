// Real browser-rendered pages captured with OKATI_DUMP_HTML, each a live soft
// false positive the synthetic tests could not reproduce. These pin the fixes:
//   converse  -- no product family in the DOM; the facet list must NOT be
//                returned as results (a refinement list is never a result set)
//   patagonia -- 36 product tiles whose FIRST anchor is a shared "Quick Add";
//                the card's real link must be found, and the tiles must win
//   airbnb    -- listings say "Home in Spring Valley", not "New York"; the
//                city-link nav/footer family must not beat them
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { parseHTML } from 'linkedom';
import { extractRows } from '../extract.mjs';

const fixture = (name) => {
  const p = new URL(`../bench/gold/corpus/live-${name}.html`, import.meta.url);
  return existsSync(p) ? parseHTML(readFileSync(p, 'utf8')).document : null;
};

test('converse: a refinement/facet list is never returned as results', { skip: !fixture('converse') && 'fixture missing' }, () => {
  const rows = extractRows(fixture('converse'), 'https://www.converse.com/search?q=jacket', 15, 'jacket');
  assert.ok(!rows.some((r) => /^(price|gender|category|width|color|size)\b/i.test(r.title)), `facets leaked: ${rows.slice(0, 3).map((r) => r.title).join(' | ')}`);
  // with no product family in the DOM, honest is empty (the ladder then rescues or fails)
  assert.ok(rows.length === 0 || rows.every((r) => !/converse\.com\/search\?/.test(r.url ?? '')), 'no same-page refinement links as rows');
});

test('patagonia: the product tiles win even though their first anchor is a shared "Quick Add"', { skip: !fixture('patagonia') && 'fixture missing' }, () => {
  const rows = extractRows(fixture('patagonia'), 'https://www.patagonia.com/search/?q=jacket', 15, 'jacket');
  assert.ok(rows.length >= 10, `expected the tile family, got ${rows.length}: ${rows.slice(0, 3).map((r) => r.title).join(' | ')}`);
  assert.ok(!rows.some((r) => /^(shop by category|featured collections)$/i.test(r.title)), 'nav mega-menu leaked');
  assert.ok(rows.filter((r) => /jacket|vest|hoody|pullover|parka/i.test(r.title)).length >= 5, 'titles should be products');
  assert.ok(!rows.some((r) => /^quick add$/i.test(r.title)), 'a button label is not a title');
});

test('airbnb: the listing family beats the city-link nav, and footer rows never appear', { skip: !fixture('airbnb') && 'fixture missing' }, () => {
  const rows = extractRows(fixture('airbnb'), 'https://www.airbnb.com/s/New-York/homes', 15, 'New York');
  assert.ok(!rows.some((r) => /site footer/i.test(r.title)), 'footer chrome as a row');
  assert.ok(rows.filter((r) => r.price != null).length >= 8, `listings carry prices; got ${rows.filter((r) => r.price != null).length} priced of ${rows.length}`);
  assert.ok(!rows.some((r) => /^(popular homes in|homes in|stay in) /i.test(r.title)), 'city-link nav leaked as results');
  // a badge that leads every card ("Guest favorite") is not the title
  assert.ok(!/^guest favorite$/i.test(rows[0].title), `badge as title: ${rows[0].title}`);
  assert.ok(rows.filter((r) => /\b(home|room|loft|studio|apartment|condo|house|cabin|villa|place)\b/i.test(r.title)).length >= 8, 'titles should name the stay');
});
