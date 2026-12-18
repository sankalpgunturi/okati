#!/usr/bin/env node
// Index many sites overnight, in parallel, against the live service so the
// shared index and the sites-indexed counter actually grow. Each site runs in
// its own scratch HOME, which enrols its own account, so several browsers run
// at once inside the developer plan's concurrency instead of contending for
// one session. Public search only: no credentials, no login.
//
//   node bench/crawl.mjs           # the built-in list
//   node bench/crawl.mjs sites.txt # "domain:query" per line
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'okati.mjs');
const API = process.env.OKATI_API ?? 'https://okati-api.sgunturi.workers.dev';
const CONCURRENCY = Number(process.env.OKATI_CRAWL_CONCURRENCY ?? 5);

const LIST = `
wikipedia.org:quantum computing
npmjs.com:express
pypi.org:requests
crates.io:serde
stackoverflow.com:rust lifetimes
stackexchange.com:entropy
github.com:kubernetes
gitlab.com:gitlab
news.ycombinator.com:language models
reddit.com:mechanical keyboards
producthunt.com:ai
duckduckgo.com:okati
bing.com:browserbase
mdn.mozilla.org:fetch api
developer.mozilla.org:promise
arxiv.org:transformers
biorxiv.org:crispr
pubmed.ncbi.nlm.nih.gov:covid
scholar.google.com:attention is all you need
imdb.com:dune
rottentomatoes.com:oppenheimer
letterboxd.com:parasite
goodreads.com:dune
genius.com:bohemian rhapsody
bandcamp.com:ambient
soundcloud.com:lofi
archive.org:apollo 11
wikihow.com:tie a tie
allrecipes.com:carbonara
seriouseats.com:pizza dough
food.com:tacos
yelp.com:coffee
tripadvisor.com:tokyo
booking.com:paris hotels
craigslist.org:bicycle
etsy.com:ceramic mug
ebay.com:vintage camera
walmart.com:coffee maker
target.com:running shoes
bestbuy.com:headphones
homedepot.com:drill
ikea.com:desk
wayfair.com:sofa
nike.com:air max
adidas.com:ultraboost
zappos.com:sneakers
sephora.com:moisturizer
cvs.com:vitamins
apple.com:macbook
samsung.com:galaxy
espn.com:nba scores
weather.com:london
nytimes.com:election
theguardian.com:climate
bbc.com:ukraine
`.trim().split('\n').filter(Boolean);

const sites = (process.argv[2] ? readFileSync(process.argv[2], 'utf8').trim().split('\n') : LIST)
  .map((l) => { const i = l.indexOf(':'); return { domain: l.slice(0, i).trim(), query: l.slice(i + 1).trim() }; });

const run = (args, home, timeout = 90_000) => new Promise((resolve) => {
  const t0 = Date.now();
  const ch = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, OKATI_HOME: home, OKATI_API: API }, encoding: 'utf8' });
  let out = ''; let err = '';
  ch.stdout.on('data', (d) => { out += d; }); ch.stderr.on('data', (d) => { err += d; });
  const kill = setTimeout(() => ch.kill('SIGKILL'), timeout);
  ch.on('close', (code) => { clearTimeout(kill); let j = null; try { j = JSON.parse(out); } catch {} resolve({ ms: Date.now() - t0, code, out: j, stderr: err.slice(-300) }); });
});

const HOME = process.env.OKATI_HOME;
if (!HOME) { console.error('set OKATI_HOME to a single already-enrolled home'); process.exit(1); }

const one = async ({ domain, query }) => {
  const home = HOME;
  const menu = await run([domain], home);
  const hasSearch = /^\s+search /m.test(menu.out ? '' : '') || false;
  const first = await run([domain, 'search', query], home);
  const second = (first.out?.ok) ? await run([domain, 'search', query], home) : null;
  const sum = (r) => r && r.out ? { ok: r.out.ok, via: r.out.via, kind: r.out.kind, count: r.out.count ?? (r.out.links?.length ?? 0), learned: r.out.learned?.replayNextTime ?? null, why: r.out.learned?.why ?? r.out.fellBackTo ?? null, ms: r.ms } : { ok: false, ms: r?.ms, err: r?.stderr?.split('\n').pop()?.slice(0, 80) };
  const row = { domain, query, menuMs: menu.ms, first: sum(first), second: sum(second) };
  const f = row.first;
  console.log(`${domain.padEnd(24)} ${f.ok ? 'ok ' : 'XX '} ${String(f.ms).padStart(6)}ms ${(f.via ?? '-').padEnd(7)} ${(f.kind ?? '').padEnd(5)} n=${String(f.count ?? 0).padStart(2)} ${f.learned ? 'LEARNED' : (f.why ? 'why=' + JSON.stringify(f.why).slice(0, 40) : '')} ${row.second ? '| 2nd ' + (row.second.via ?? '-') : ''}`);
  return row;
};

const pool = async () => {
  const results = []; let i = 0;
  const worker = async () => { while (i < sites.length) { const n = i++; results[n] = await one(sites[n]); } };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return results;
};

const results = await pool();
const file = join(ROOT, 'bench', `crawl-${new Date().toISOString().slice(0, 10)}.json`);
writeFileSync(file, JSON.stringify(results, null, 2));
const learned = results.filter((r) => r.first?.learned || r.second?.via === 'replay').length;
const okFirst = results.filter((r) => r.first?.ok).length;
console.log(`\n${results.length} sites | ${okFirst} answered | ${learned} learned+replay | wrote ${file}`);
