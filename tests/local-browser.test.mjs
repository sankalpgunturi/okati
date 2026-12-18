// Local browser mode: OKATI_LOCAL_BROWSER=1 must open the browser on this
// machine, never ask the okati service for one, and never enrol. The run below
// reaches one public site (en.wikipedia.org) from the local browser; the okati
// service is a local stub that records every request it receives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../okati.mjs', import.meta.url));
const hasChrome = existsSync('/usr/bin/google-chrome') || Boolean(process.env.OKATI_LOCAL_CHROME);

test('local browser mode never enrols and never asks the service for a browser', { skip: !hasChrome && 'no local Chrome' }, async () => {
  const hits = [];
  const service = createServer((req, res) => { hits.push(`${req.method} ${req.url}`); res.statusCode = 500; res.end('{}'); });
  await new Promise((r) => service.listen(0, '127.0.0.1', r));
  const home = mkdtempSync(join(tmpdir(), 'okati-local-'));
  try {
    const env = { ...process.env, OKATI_HOME: home, OKATI_LOCAL_BROWSER: '1', OKATI_NO_SHARED_INDEX: '1', OKATI_NO_USAGE: '1', OKATI_API: `http://127.0.0.1:${service.address().port}` };
    delete env.OKATI_TOKEN;
    const r = spawnSync(process.execPath, [CLI, 'en.wikipedia.org', 'search', 'Albert Einstein'], { env, encoding: 'utf8', timeout: 120000 });
    assert.equal(existsSync(join(home, 'credentials.json')), false, 'local mode must not enrol');
    assert.deepEqual(hits, [], 'local mode must not call the okati service');
    assert.equal(existsSync(join(home, 'local-browser')), true, 'the local browser profile directory was created');
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.via, 'browser');
  } finally {
    service.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('an old-format verified contract is re-learned under the current format', { skip: !hasChrome && 'no local Chrome' }, async () => {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'okati-stale-'));
  const env = { ...process.env, OKATI_HOME: home, OKATI_LOCAL_BROWSER: '1', OKATI_NO_SHARED_INDEX: '1', OKATI_NO_USAGE: '1', OKATI_API: 'http://127.0.0.1:9' };
  delete env.OKATI_TOKEN;
  const run = (q) => spawnSync(process.execPath, [CLI, 'en.wikipedia.org', 'search', q], { env, encoding: 'utf8', timeout: 120000 });
  const rec = join(home, 'db', 'en.wikipedia.org.json');
  try {
    assert.equal(run('Albert Einstein').status, 0);
    const d = JSON.parse(readFileSync(rec, 'utf8'));
    assert.equal(d.verbs.search.contract?.format, 3, 'first run learned a current contract');
    d.verbs.search.contract.format = 2;
    writeFileSync(rec, JSON.stringify(d));
    const again = run('Isaac Newton');
    assert.equal(again.status, 0, again.stderr);
    const after = JSON.parse(readFileSync(rec, 'utf8')).verbs.search.contract;
    assert.equal(after.format, 3, 'the stale contract was replaced by a current one');
    assert.equal(after.verified, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
