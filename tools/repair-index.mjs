#!/usr/bin/env node
// Offline repair for exported shared-index documents. Free: no network, no
// browser, no model. Reads one JSON file per argument (a bare document, or the
// { ok, doc } answer of GET /v1/index/<domain>), reports, and with --write
// saves the repaired document beside it as <name>.repaired.json.
//
//   node tools/repair-index.mjs export/*.json            # report only
//   node tools/repair-index.mjs --write export/*.json    # also save repaired copies
//
// It clears the leftover "synthetic" (guess) flag on a verb whose contract
// carries a full verification record, and lists every contract that is still
// in an older format. It never rewrites a contract: an old contract becomes a
// current one only when a browser run re-learns and re-verifies it, which is
// the one step here that is not free.
import { readFileSync, writeFileSync } from 'node:fs';
import { repairDoc } from '../index.mjs';

const args = process.argv.slice(2);
const write = args.includes('--write');
const files = args.filter((a) => !a.startsWith('--'));
if (!files.length) { console.error('usage: repair-index.mjs [--write] <document.json>...'); process.exit(2); }

let changed = 0;
for (const f of files) {
  const raw = JSON.parse(readFileSync(f, 'utf8'));
  const doc = raw?.doc ?? raw;
  const r = repairDoc(doc);
  console.log(JSON.stringify({ file: f, domain: doc.domain, cleared: r.cleared, kept_flagged: r.kept, stale_contracts: r.stale }));
  if (write && r.cleared.length) {
    writeFileSync(f.replace(/\.json$/, '') + '.repaired.json', JSON.stringify(raw?.doc ? { ...raw, doc: r.doc } : r.doc, null, 2) + '\n');
    changed++;
  }
}
console.log(JSON.stringify({ files: files.length, repaired: changed }));
