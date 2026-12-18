// The benchmark's grader must not be fooled by wording.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { grade } from '../bench/grade.mjs';

const mercer = { ok: true, kind: 'list', results: [{ n: 1, title: 'Mercer Jacket', price: 199 }, { n: 2, title: 'Mogul Fleece Jacket', price: 89 }] };

test('a named row at its exact price is correct; an imaginary item or price is not', () => {
  assert.equal(grade({ answer: 'Mercer Jacket priced at $199.', expects: ['jacket', '\\$'], okOuts: [mercer], outcome: 'done' }), true);
  assert.equal(grade({ answer: 'Imaginary jacket $99', expects: ['jacket', '\\$'], okOuts: [mercer], outcome: 'done' }), false, 'no returned row is named');
  assert.equal(grade({ answer: 'Mercer Jacket $99', expects: ['jacket', '\\$'], okOuts: [mercer], outcome: 'done' }), false, 'the price belongs to no returned row');
  assert.equal(grade({ answer: 'Mercer Jacket $199', expects: ['jacket', '\\$'], okOuts: [], outcome: 'done' }), false, 'no ok:true output at all');
  assert.equal(grade({ answer: 'Mercer Jacket $199', expects: ['jacket', '\\$'], okOuts: [mercer], outcome: 'giveup' }), false);
});

test('a page answer is bound to the returned page', () => {
  const page = { ok: true, kind: 'page', title: 'Albert Einstein', summary: 'a German-born theoretical physicist known for the theory of relativity' };
  assert.equal(grade({ answer: 'He was known for the theory of relativity', expects: ['physic|relativity'], okOuts: [page], outcome: 'done' }), true);
  assert.equal(grade({ answer: 'He was a famous chef', expects: ['physic|relativity'], okOuts: [page], outcome: 'done' }), false);
});

test('a price is bound to the row it follows in the answer, not to any price anywhere', () => {
  assert.equal(grade({ answer: 'Mercer Jacket $89; Mogul Fleece Jacket $199', expects: ['jacket', '\\$'], okOuts: [mercer], outcome: 'done' }), false, 'swapped prices');
  assert.equal(grade({ answer: 'Mogul Fleece Jacket at $89 and Mercer Jacket at $199', expects: ['jacket', '\\$'], okOuts: [mercer], outcome: 'done' }), true);
});

test('a price after another returned title belongs to that title, not to this row', () => {
  assert.equal(grade({ answer: 'Mercer Jacket; Mogul Fleece Jacket $199', expects: ['jacket', '\\$'], okOuts: [mercer], outcome: 'done' }), false, 'the only price follows Mogul, and Mogul is 89');
  assert.equal(grade({ answer: 'Mercer Jacket $199; Mogul Fleece Jacket $89', expects: ['jacket', '\\$'], okOuts: [mercer], outcome: 'done' }), true);
});
