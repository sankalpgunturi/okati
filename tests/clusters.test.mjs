// Cluster selection must not be fooled by chrome. The 44-site re-sweep showed
// four soft false positives of one shape: a nav / facet / footer family that
// is the LARGER tight 1:1:1 cluster beats the real results, and because the
// page is a genuine search URL the relevance gate lets it through. converse
// returned "Gender" for a jacket search, airbnb returned "Site Footer". These
// pin the fix: families inside nav/aside/footer/filter containers are
// penalised, and when the query is known a family is weighted by how many of
// its members relate to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { extractRows } from '../extract.mjs';

const page = (body) => parseHTML(`<!doctype html><html><body>${body}</body></html>`).document;

const facets = ['Gender', 'Size', 'Color', 'Price', 'Brand', 'Sort by'].map((f, i) =>
  `<li class="facet"><h3><a href="/search?q=jacket&f=${i}">${f}</a></h3><span>Refine your results by ${f.toLowerCase()}</span></li>`).join('');
const products = ['Retro Track Jacket', 'Chuck Taylor Puffer Jacket', 'Court Bomber Jacket', 'Star Chevron Rain Jacket'].map((t, i) =>
  `<article class="product"><h2><a href="/p/${100 + i}">${t}</a></h2><div class="price">$${60 + i * 10}.00</div><p>A ${t.toLowerCase()} for everyday wear.</p></article>`).join('');

test('a facet list larger than the product list loses to the products for a jacket search', () => {
  const doc = page(`<nav class="filters"><ul>${facets}</ul></nav><main><div class="results">${products}</div></main>`);
  const rows = extractRows(doc, 'https://shoes.example/search?q=jacket', 15, 'jacket');
  assert.ok(rows.length >= 3, `expected product rows, got ${rows.length}`);
  assert.match(rows[0].title, /jacket/i);
  assert.ok(!rows.some((r) => /^(gender|size|color|price|brand|sort by)$/i.test(r.title)), 'no facet labels as results');
});

test('a footer link family never wins, even with no query', () => {
  const footer = ['Site Footer', 'About us', 'Careers', 'Press', 'Help center'].map((t, i) =>
    `<li><h4><a href="/${t.toLowerCase().replace(/\s+/g, '-')}">${t}</a></h4><span>Learn more about ${t.toLowerCase()} here</span></li>`).join('');
  const stays = ['Cozy loft in Brooklyn', 'Sunny studio near Central Park', 'Quiet room in Queens'].map((t, i) =>
    `<div class="listing"><h2><a href="/rooms/${200 + i}">${t}</a></h2><div class="price">$${120 + i * 15}</div><p>Entire place, great reviews.</p></div>`).join('');
  const doc = page(`<main><section class="listings">${stays}</section></main><footer><ul>${footer}</ul></footer>`);
  const rows = extractRows(doc, 'https://stays.example/s/New-York', 15, '');
  assert.ok(rows.length >= 3);
  assert.ok(!rows.some((r) => /site footer|about us|careers|press|help center/i.test(r.title)), 'footer chrome must not be a result');
  assert.match(rows[0].title, /loft|studio|room/i);
});

test('a family of link-less cards with a button and a price is a result list (flights, quotes)', () => {
  const cards = [['4314', '5:05AM', '$149'], ['2210', '7:40AM', '$189'], ['887', '10:15AM', '$209'], ['1502', '1:30PM', '$229']].map(([n, t, p]) =>
    `<li class="flight"><div class="hdr"><span class="num">Flight #${n}</span> <span>Departs ${t}</span> <span>Nonstop</span></div><div class="fares"><button>${p} Wanna Get Away</button><button>$${+p.slice(1) + 60} Anytime</button></div></li>`).join('');
  const doc = page(`<nav><a href="/">Home</a><a href="/deals">Deals</a><a href="/help">Help</a></nav><main><h1>Select flights</h1><ul class="flights">${cards}</ul></main>`);
  const rows = extractRows(doc, 'https://air.example/booking/select', 15, 'SFO LAS');
  assert.ok(rows.length >= 4, `expected the flight cards, got ${rows.length}: ${rows.map((r) => r.title).join(' | ')}`);
  assert.match(rows[0].title, /Flight #4314/);
  assert.equal(rows[0].price, 149);
  assert.ok(!rows.some((r) => /^(home|deals|help)$/i.test(r.title)), 'nav links are not the list');
});
