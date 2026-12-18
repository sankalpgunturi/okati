// The output contract, offline: whatever path produced the rows, a list answer
// and a page answer have the same stable shape, and a price only appears when
// it is real. This is the npm-test guard behind the live morning experience.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shapeResults } from '../okati.mjs';

const known = { verbs: { search: {}, cart: {}, login: {} } };

test('a list answer has the stable envelope and numbered results', () => {
  const rows = [{ id: 'a1', title: 'Thing One', price: 9.99, url: 'https://x.test/a1' },
    { id: 'a2', title: 'Thing Two', price: 19.99, url: 'https://x.test/a2' }];
  const out = shapeResults('x.test', 'search', ['q'], 'Results', rows, known, []);
  assert.equal(out.kind, 'list');
  assert.equal(out.command, 'search');
  assert.equal(out.count, 2);
  assert.equal(out.results[0].n, 1);
  assert.ok(Array.isArray(out.next) && out.next.length);
  assert.ok(out.next.some((n) => n.includes('every command')));
});

test('a price is kept when the rows carry one', () => {
  const rows = [{ id: 'a1', title: 'Priced', price: 9.99, url: 'https://x.test/a1' }];
  const out = shapeResults('x.test', 'search', ['q'], 'R', rows, known, []);
  assert.equal(out.results[0].price, 9.99);
});

test('a null price never prints as a field (no fabricated $ on an article)', () => {
  const rows = [{ id: 'a1', title: 'Free Article', price: null, url: 'https://x.test/a1' }];
  const out = shapeResults('x.test', 'search', ['q'], 'R', rows, known, []);
  assert.equal('price' in out.results[0], false);
  assert.deepEqual(Object.keys(out.results[0]).sort(), ['id', 'n', 'title', 'url']);
});

test('a document landing is a page answer with a title and summary, not a row list', () => {
  const landed = { isDocument: true, title: 'Albert Einstein', summary: 'A physicist.', headings: ['Life', 'Work'], url: 'https://x.test/wiki/Einstein' };
  const out = shapeResults('x.test', 'search', ['q'], 'Albert Einstein', [{ id: 'l1', title: 'link', url: 'https://x.test/l1' }], known, [], landed);
  assert.equal(out.kind, 'page');
  assert.equal(out.title, 'Albert Einstein');
  assert.equal(out.summary, 'A physicist.');
  assert.deepEqual(out.sections, ['Life', 'Work']);
  assert.ok(Array.isArray(out.next));
});

test('next always points home so an agent is never stuck', () => {
  const out = shapeResults('x.test', 'search', ['q'], 'R', [], known, []);
  assert.ok(out.next.some((n) => n === 'okati x.test   every command on this site'));  // emit() turns the why into a shell comment
});

test('hintify turns "command   why" into command + shell comment, so a verbatim copy runs a real command', async () => {
  const { hintify } = await import('../okati.mjs');
  assert.equal(hintify('okati x.test   every command on this site'), 'okati x.test  # every command on this site');
  assert.equal(hintify('okati x.test open <n>   open a result for details'), 'okati x.test open <n>  # open a result for details');
  assert.equal(hintify('okati x.test search q --help   narrow the results'), 'okati x.test search q --help  # narrow the results');
  assert.equal(hintify('okati x.test  # already a comment'), 'okati x.test  # already a comment');
  assert.equal(hintify('okati x.test search jacket'), 'okati x.test search jacket', 'a bare command is left alone');
});
