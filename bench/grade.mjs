// Grading for bench/four-metrics.mjs, pure so it can be tested: an answer is
// correct only when it matches every expectation AND is bound to something
// okati returned with ok:true and exit 0 -- a result row the answer names
// (two shared title words, or the whole title) at the exact price it states,
// or a page whose title/summary carries the expectations. Wording alone,
// or a plausible price that belongs to no returned row, is not correct.
const toks = (t) => String(t ?? '').toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
const num = (v) => Number(String(v ?? '').replace(/[^\d.]/g, ''));

export const grade = ({ answer, expects, okOuts, outcome }) => {
  const want = (Array.isArray(expects) ? expects : [expects]).filter(Boolean);
  if (outcome !== 'done' || !okOuts?.length) return false;
  if (!want.every((x) => new RegExp(x, 'i').test(answer))) return false;
  const answerToks = new Set(toks(answer));
  const prices = (answer.match(/\$\s?(\d[\d,]*(?:\.\d{1,2})?)/g) ?? []).map(num);
  const wantsPrice = want.includes('\\$');
  const low = String(answer).toLowerCase();
  const rowBound = okOuts.some((o) => (o.results ?? []).some((r) => {
    const tt = toks(r.title);
    const shared = tt.filter((w) => answerToks.has(w)).length;
    const named = shared >= 2 || (tt.length > 0 && tt.every((w) => answerToks.has(w)));
    if (!named) return false;
    if (!wantsPrice) return true;
    if (r.price == null) return false;
    // The price bound to THIS row is the first one stated after the row's
    // title in the answer ("Mercer Jacket $89; Mogul $199" against Mercer at
    // 199 is wrong), else the only price in the answer.
    const at = Math.max(...tt.map((w) => low.indexOf(w)).filter((i) => i >= 0), -1);
    // This row's segment of the answer runs to the next returned title.
    const others = (o.results ?? []).filter((x) => x !== r).flatMap((x) => toks(x.title).filter((w) => !answerToks.has(w) ? false : !tt.includes(w)).map((w) => low.indexOf(w, at + 1)).filter((i) => i > at));
    const end = others.length ? Math.min(...others) : low.length;
    const after = at >= 0 ? (low.slice(at, end).match(/\$\s?(\d[\d,]*(?:\.\d{1,2})?)/) ?? [])[1] : null;
    const bound = after != null ? num(after) : (prices.length === 1 && at < 0 ? prices[0] : NaN);
    return Math.abs(bound - num(r.price)) < 0.005;
  }));
  const pageBound = okOuts.some((o) => o.kind === 'page' && want.every((x) => new RegExp(x, 'i').test(`${o.title ?? ''} ${o.summary ?? ''}`)));
  return rowBound || pageBound;
};
