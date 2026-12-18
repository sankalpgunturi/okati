#!/usr/bin/env node
// The web is the canvas: run okati cold against sites nobody hand-coded and
// record what happened. Each site gets the menu, one search through the
// browser, and the same search again, which should replay.
//
//   node bench/sites.mjs [site:query ...]
//
// Writes bench/sites-<date>.json and prints one line per site. Uses a scratch
// OKATI_HOME so nothing here touches the developer's own site records.
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'okati.mjs');
const HOME = process.env.OKATI_BENCH_HOME ?? mkdtempSync(join(tmpdir(), 'okati-bench-'));

const DEFAULT = [
  'wikipedia.org:hypertext', 'ebay.com:fender stratocaster', 'etsy.com:ceramic mug', 'apple.com:macbook',
  'alibaba.com:usb hub', 'united.com:flights', 'target.com:running shoes', 'bestbuy.com:usb c hub',
  'walmart.com:coffee maker', 'github.com:playwright', 'npmjs.com:linkedom', 'stackoverflow.com:async iterator',
];
const sites = (process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT).map((s) => {
  const i = s.indexOf(':');
  return { domain: s.slice(0, i), query: s.slice(i + 1) };
});

const run = (args, timeout = 120_000) => {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, OKATI_HOME: HOME, OKATI_NO_USAGE: process.env.OKATI_COUNT ? '' : '1' },
    encoding: 'utf8', timeout,
  });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* text or nothing */ }
  return { ms: Date.now() - t0, code: r.status, out, stdout: r.stdout.slice(0, 4000), stderr: r.stderr.slice(-800) };
};

const summary = (r) => {
  if (!r.out) return { ok: false, code: r.code, ms: r.ms, why: (r.stderr.trim().split('\n').pop() ?? '').slice(0, 120) };
  const o = r.out;
  return {
    ok: o.ok, ms: r.ms, via: o.via, kind: o.kind, count: o.count ?? (o.links?.length ?? 0),
    first: o.results?.[0]?.title ?? o.title ?? null,
    learned: o.learned ?? null, fellBackTo: o.fellBackTo ?? null, error: o.error ?? o.status ?? null,
  };
};

const report = { at: new Date().toISOString(), home: HOME, sites: [] };
for (const { domain, query } of sites) {
  const menu = run([domain]);
  const verbs = (menu.stdout.match(/^ {2}(\S[^\n]*?)\s{2,}/gm) ?? []).map((l) => l.trim().split(/\s{2,}/)[0]);
  const hasSearch = /^\s+search /m.test(menu.stdout);
  const first = hasSearch ? run([domain, 'search', query]) : null;
  const second = hasSearch && first?.out?.ok ? run([domain, 'search', query]) : null;
  const row = {
    domain, query,
    menu: { ms: menu.ms, code: menu.code, verbs, hasSearch },
    first: first ? summary(first) : null,
    second: second ? summary(second) : null,
  };
  report.sites.push(row);
  const f = row.first; const s = row.second;
  console.log([
    domain.padEnd(18),
    `menu ${String(menu.ms).padStart(5)}ms ${verbs.length} verbs`,
    f ? `| 1st ${f.ok ? 'ok ' : 'FAIL'} ${String(f.ms).padStart(6)}ms ${f.via ?? '-'} ${f.kind ?? ''} ${f.count ?? ''} ${f.learned?.replayNextTime ? 'learned' : (f.learned?.why ?? '')}` : '| no search',
    s ? `| 2nd ${s.ok ? 'ok ' : 'FAIL'} ${String(s.ms).padStart(6)}ms ${s.via ?? '-'} ${s.fellBackTo ? 'fell:' + s.fellBackTo.join(',') : ''}` : '',
  ].join(' '));
}
const file = join(ROOT, 'bench', `sites-${report.at.slice(0, 10)}.json`);
writeFileSync(file, JSON.stringify(report, null, 2));
console.log(`\nwrote ${file}`);
