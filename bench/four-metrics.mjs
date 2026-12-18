// The four metrics, measured the way an agent experiences them.
//
// An independent model is given a task on a site and can act ONLY by running
// okati commands; it sees okati's JSON and nothing else. For each task we
// record what the user cares about:
//   turns         okati commands the model needed (each is one agent turn)
//   wall_ms       end to end, model thinking included
//   input_tokens  prompt tokens the model consumed, summed over the turns
//   cost_usd      from the model's public per-token price
// plus whether the answer was right (an expectation regex over the answer).
//
//   OPENAI_API_KEY=... node bench/four-metrics.mjs [model] [tasks.json]
//
// Prints one JSON line per task and, at the end, a markdown table ready for
// docs/four-metrics.md. Prices are USD per million tokens (input, output).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { grade } from './grade.mjs';

const API_KEY = process.env.OPENAI_API_KEY;
if (!API_KEY) { console.error('OPENAI_API_KEY is required'); process.exit(2); }
const MODEL = process.argv[2] ?? 'gpt-4o-mini';
const OKATI = fileURLToPath(new URL('../okati.mjs', import.meta.url));
const PRICE = { 'gpt-4o-mini': [0.15, 0.60], 'gpt-4o': [2.50, 10.00], 'gpt-4.1-mini': [0.40, 1.60], 'gpt-4.1': [2.00, 8.00] };
const price = PRICE[MODEL] ?? (process.env.PRICE_IN ? [Number(process.env.PRICE_IN), Number(process.env.PRICE_OUT ?? 0)] : null);

// `expect`: every pattern must match the answer (a product AND its price).
const DEFAULT_TASKS = [
  { site: 'amazon.com', goal: 'Search for a USB C hub and give one product with its price', expect: ['hub', '\\$'] },
  { site: 'patagonia.com', goal: 'Find a jacket and name one with its price', expect: ['jacket', '\\$'] },
  { site: 'converse.com', goal: 'Find a jacket and name one', expect: ['jacket'] },
  { site: 'bonobos.com', goal: 'Find a jacket and name one with its price', expect: ['jacket', '\\$'] },
  { site: 'swarovski.com', goal: 'Search for a jacket and name one result', expect: ['jacket'] },
  { site: 'pangobooks.com', goal: 'Find a book about Python and name it', expect: ['python'] },
  { site: 'quicklly.com', goal: 'Find paneer and name one product', expect: ['paneer'] },
  { site: 'njtransit.com', goal: 'Find the page about train schedules and give its title', expect: ['schedule|timetable'] },
  { site: 'caltrain.com', goal: 'Find the page about fares and give its URL', expect: ['caltrain\\.com/.*fare'] },
  { site: 'en.wikipedia.org', goal: 'What was Albert Einstein known for?', expect: ['physic|relativity'] },
];
const TASKS = process.argv[3] ? JSON.parse(readFileSync(process.argv[3], 'utf8')) : DEFAULT_TASKS;

const SYSTEM = `You are an AI agent that acts on the web ONLY through a CLI tool called "okati". You cannot browse or use any other tool.
How okati works:
- "okati <domain>" lists the commands (subcommands) available on that site.
- "okati <domain> <command> [args]" runs one, e.g. "okati wikipedia.org search Einstein".
- Every response is one JSON object. Check "ok". Read "results" (each has an "n" you can pass to later commands) or, for a single page, "title"/"summary". Read "next" for what you can do from here.
- Slow first runs (via: browser) are normal; a repeat is fast (via: replay). Same output either way.
Rules for you:
- Respond with EXACTLY ONE line and nothing else.
- To run a command: RUN: okati <domain> <command> [args]
- When you have the answer: DONE: <the answer>
- If you are stuck after several tries: GIVEUP: <why>
- Do not repeat a command that already succeeded. Prefer commands listed in "next".`;

// The model's line is parsed the way a shell would, without a shell: quotes
// group, an unquoted `#` starts a comment (the form okati's `next` hints use).
const tokenize = (line) => {
  const out = []; let cur = ''; let q = null;
  for (const ch of line) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '#') break;
    if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
};

const runOkati = (argsLine) => {
  const args = tokenize(argsLine).filter((a, i) => !(i === 0 && a === 'okati'));
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [OKATI, ...args], { env: process.env, encoding: 'utf8', timeout: 120000 });
  return { out: (r.stdout || r.stderr || '').slice(0, 4000), full: r.stdout || '', status: r.status ?? 1, ms: Date.now() - t0 };
};

const usage = { input: 0, output: 0 };
const chat = async (messages) => {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, temperature: 0, max_tokens: 300 }),
  });
  const j = await r.json();
  usage.input += j.usage?.prompt_tokens ?? 0; usage.output += j.usage?.completion_tokens ?? 0;
  if (!j.choices) return `ERROR ${JSON.stringify(j).slice(0, 200)}`;
  return j.choices[0].message.content.trim();
};

const runTask = async (task) => {
  usage.input = 0; usage.output = 0;
  const t0 = Date.now();
  const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: `Site: ${task.site}\nTask: ${task.goal}\nStart now.` }];
  let turns = 0; let okatiMs = 0; let outcome = 'maxsteps'; let answer = ''; const vias = []; const trace = []; let evidence = ''; const okOuts = [];
  for (let step = 0; step < 8; step++) {
    const line = (await chat(messages)).split('\n')[0].trim();
    messages.push({ role: 'assistant', content: line });
    if (line.startsWith('DONE:')) { outcome = 'done'; answer = line.slice(5).trim(); break; }
    if (line.startsWith('GIVEUP:')) { outcome = 'giveup'; answer = line.slice(7).trim(); break; }
    const m = line.match(/^RUN:\s*(.+)/);
    if (!m) { messages.push({ role: 'user', content: 'Respond with exactly one line starting RUN:, DONE:, or GIVEUP:.' }); continue; }
    turns++;
    const { out, full, status, ms } = runOkati(m[1].trim());
    okatiMs += ms;
    const via = /"via":\s*"(\w+)"/.exec(out); if (via) vias.push(via[1]);
    trace.push({ cmd: m[1].trim(), ms, out: out.replace(/\s+/g, ' ').slice(0, 160) });
    let parsed = null; try { parsed = JSON.parse(full); } catch { parsed = null; }   // the whole output, parsed
    if (parsed && parsed.ok === true && status === 0) { evidence += '\n' + full; okOuts.push(parsed); }
    messages.push({ role: 'user', content: `okati output:\n${out}` });
  }
  // Correct means: every expectation matches the answer AND is backed by an
  // ok:true okati output the model actually received. "DONE: Imaginary
  // jacket $99" with no tool call, or after only failures, is not correct.
  const expects = Array.isArray(task.expect) ? task.expect : [task.expect].filter(Boolean);
  const success = grade({ answer, expects, okOuts, outcome });   // bench/grade.mjs, tested
  const cost = price ? (usage.input * price[0] + usage.output * price[1]) / 1e6 : null;
  return { model: MODEL, site: task.site, success, outcome, turns, wall_ms: Date.now() - t0, okati_ms: okatiMs, input_tokens: usage.input, output_tokens: usage.output, cost_usd: cost, via: vias.join(','), answer: answer.slice(0, 120), trace };
};

const rows = [];
for (const task of TASKS) {
  const r = await runTask(task);
  rows.push(r);
  console.log(JSON.stringify(r));
}
const money = (c) => (c == null ? 'n/a' : `$${c.toFixed(4)}`);
console.log('\n| site | ok | turns | wall | okati time | input tokens | cost | via |');
console.log('|---|---|---|---|---|---|---|---|');
for (const r of rows) console.log(`| ${r.site} | ${r.success ? 'yes' : 'NO (' + r.outcome + ')'} | ${r.turns} | ${(r.wall_ms / 1000).toFixed(1)}s | ${(r.okati_ms / 1000).toFixed(1)}s | ${r.input_tokens} | ${money(r.cost_usd)} | ${r.via} |`);
const ok = rows.filter((r) => r.success).length;
const sum = (k) => rows.reduce((n, r) => n + (r[k] ?? 0), 0);
console.log(`\n${ok}/${rows.length} correct; mean turns ${(sum('turns') / rows.length).toFixed(1)}; mean wall ${(sum('wall_ms') / rows.length / 1000).toFixed(1)}s; mean input tokens ${Math.round(sum('input_tokens') / rows.length)}; total cost ${money(price ? sum('cost_usd') : null)}`);
