// Load: many agents hitting okati at once. Two slices, because they cost
// differently -- a learned site replays with no browser and should scale
// like any HTTP client; a browser site takes a Browserbase session, and the
// plan's concurrency ceiling (25) is the real limit.
//
//   node bench/load.mjs replay [concurrency=20]   learned sites, no browser
//   node bench/load.mjs browser [concurrency=5]   browser sites, one round
//
// Prints ok rate, via, p50/p95/max wall per command, and every failure verbatim.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const OKATI = fileURLToPath(new URL('../okati.mjs', import.meta.url));
const slice = process.argv[2] ?? 'replay';
const conc = Number(process.argv[3] ?? (slice === 'browser' ? 5 : 20));
const REPLAY = [['bonobos.com', 'search', 'jacket'], ['en.wikipedia.org', 'search', 'Albert Einstein'], ['caltrain.com', 'search', 'fares'], ['converse.com', 'search', 'jacket'], ['swarovski.com', 'search', 'jacket'], ['pangobooks.com', 'search', 'python']];
const BROWSER = [['njtransit.com', 'search', 'schedules'], ['quicklly.com', 'search', 'paneer'], ['patagonia.com', 'search', 'jacket'], ['bookey.app', 'search', 'python'], ['goindigo.in', 'search', 'gift']];
const pool = slice === 'browser' ? BROWSER : REPLAY;

const one = (args) => new Promise((resolve) => {
  const t0 = Date.now(); let out = '';
  const p = spawn(process.execPath, [OKATI, ...args], { env: process.env });
  p.stdout.on('data', (d) => { out += d; });
  p.on('close', () => {
    let j = null; try { j = JSON.parse(out); } catch { /* not JSON */ }
    resolve({ args: args.join(' '), ms: Date.now() - t0, ok: j?.ok === true, via: j?.via ?? '-', count: j?.count ?? (j?.kind === 'page' ? 'page' : 0), error: j ? [j.error ?? '', (j.message ?? '').slice(0, 140)].filter(Boolean).join(': ') : `no-json: ${out.slice(0, 80)}` });
  });
});

const jobs = Array.from({ length: conc }, (_, i) => pool[i % pool.length]);
const t0 = Date.now();
const results = await Promise.all(jobs.map(one));
const wall = Date.now() - t0;
const ms = results.map((r) => r.ms).sort((a, b) => a - b);
const p = (q) => ms[Math.min(ms.length - 1, Math.floor(ms.length * q))];
const ok = results.filter((r) => r.ok).length;
const vias = {}; for (const r of results) vias[r.via] = (vias[r.via] || 0) + 1;
console.log(`${slice} slice: ${conc} concurrent commands | ok ${ok}/${conc} | via ${JSON.stringify(vias)} | p50 ${p(0.5)}ms p95 ${p(0.95)}ms max ${ms[ms.length - 1]}ms | total wall ${(wall / 1000).toFixed(1)}s`);
for (const r of results.filter((x) => !x.ok)) console.log(`  FAIL ${r.args}: ${r.error} (${r.ms}ms, via ${r.via})`);
for (const r of results) console.log(`  ${r.ok ? 'ok ' : 'ERR'} ${String(r.ms).padStart(6)}ms ${r.via.padEnd(8)} ${String(r.count).padStart(4)} ${r.args}`);
