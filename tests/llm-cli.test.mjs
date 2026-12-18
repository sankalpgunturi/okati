// The optional local-CLI model backend. Fake `claude` and `codex` programs on
// PATH stand in for the real ones, so no model is called and nothing is spent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const setup = (claudeBody, codexBody) => {
  const dir = mkdtempSync(join(tmpdir(), 'okati-cli-'));
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  require_mkdir(bin); require_mkdir(home);
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\n' + claudeBody); chmodSync(join(bin, 'claude'), 0o755);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\n' + codexBody); chmodSync(join(bin, 'codex'), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}`, OKATI_HOME: home, OKATI_MODEL_LOG: join(dir, 'calls.jsonl'), OKATI_MODEL_CLI_GAP_MS: '0' };
  return { dir, home, env };
};
import { mkdirSync } from 'node:fs';
const require_mkdir = (d) => mkdirSync(d, { recursive: true });

const withEnv = async (env, fn) => {
  const was = {};
  for (const k of ['PATH', 'OKATI_HOME', 'OKATI_MODEL_LOG', 'OKATI_MODEL_CLI', 'OKATI_MODEL_CLI_GAP_MS', 'OKATI_MODEL_CLI_MODEL']) was[k] = process.env[k];
  Object.assign(process.env, env);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

const msgs = [{ role: 'system', content: 'Reply with JSON.' }, { role: 'user', content: 'Page text: our subscription plan has a usage quota.' }];

test('off by default: no backend, no call', async () => {
  const { backend, ask } = await import('../llm-cli.mjs');
  await withEnv({ OKATI_MODEL_CLI: '' }, async () => {
    assert.equal(backend(), null);
    assert.equal((await ask({ messages: msgs })).ok, false);
  });
});

test('claude backend returns the text and records the model that answered', async () => {
  const { ask } = await import('../llm-cli.mjs');
  const s = setup(`cat > /dev/null; echo '{"result":"{\\"rows\\":[]}","is_error":false,"modelUsage":{"claude-test-1":{}}}'`, 'exit 1');
  try {
    await withEnv({ ...s.env, OKATI_MODEL_CLI: 'claude' }, async () => {
      const r = await ask({ messages: msgs }, { purpose: 'rescue' });
      assert.equal(r.ok, true);
      assert.equal(r.body.content, '{"rows":[]}');
      assert.equal(r.body.model, 'claude-test-1');
      const rec = JSON.parse(readFileSync(s.env.OKATI_MODEL_LOG, 'utf8').trim().split('\n').pop());
      assert.equal(rec.backend, 'claude'); assert.equal(rec.model, 'claude-test-1'); assert.equal(rec.purpose, 'rescue');
      assert.equal(existsSync(join(s.home, 'model-cli.STOP')), false, 'page text that mentions a quota never stops a run');
    });
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('codex backend reads the last-message file', async () => {
  const { ask } = await import('../llm-cli.mjs');
  // Write the answer to the file named after -o, echo the prompt on stderr as codex does.
  const body = 'while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then shift; OUT="$1"; fi; shift; done; cat >&2; echo "model: gpt-test" ; printf \'{"facts":{}}\' > "$OUT"';
  const s = setup('exit 1', body);
  try {
    await withEnv({ ...s.env, OKATI_MODEL_CLI: 'codex' }, async () => {
      const r = await ask({ messages: msgs });
      assert.equal(r.ok, true);
      assert.equal(r.body.content, '{"facts":{}}');
      assert.equal(r.body.model, 'gpt-test');
      assert.equal(existsSync(join(s.home, 'model-cli.STOP')), false);
    });
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('a rate-limit warning stops the backend, and later calls refuse without running the CLI', async () => {
  const { ask } = await import('../llm-cli.mjs');
  const s = setup('cat > /dev/null; echo "API Error: 429 rate limit reached" >&2; exit 1', 'exit 1');
  try {
    await withEnv({ ...s.env, OKATI_MODEL_CLI: 'claude' }, async () => {
      const first = await ask({ messages: msgs });
      assert.equal(first.ok, false);
      assert.equal(first.body.error, 'model_cli_warning');
      assert.equal(existsSync(join(s.home, 'model-cli.STOP')), true);
      const lines = () => readFileSync(s.env.OKATI_MODEL_LOG, 'utf8').trim().split('\n').length;
      const before = lines();
      const second = await ask({ messages: msgs });
      assert.equal(second.body.error, 'model_cli_stopped');
      assert.equal(JSON.parse(readFileSync(s.env.OKATI_MODEL_LOG, 'utf8').trim().split('\n').pop()).refused, 'stopped');
      assert.equal(lines(), before + 1);
    });
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});

test('calls are paced: the gap is kept between two calls', async () => {
  const { ask } = await import('../llm-cli.mjs');
  const s = setup(`cat > /dev/null; echo '{"result":"x","is_error":false,"modelUsage":{"m":{}}}'`, 'exit 1');
  try {
    await withEnv({ ...s.env, OKATI_MODEL_CLI: 'claude', OKATI_MODEL_CLI_GAP_MS: '1500' }, async () => {
      await ask({ messages: msgs });
      const t0 = Date.now();
      await ask({ messages: msgs });
      assert.ok(Date.now() - t0 >= 1400, 'second call waited for the gap');
    });
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
});
