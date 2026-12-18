// An optional model backend for research runs: the model calls okati makes
// (the browser rescue rung and the open command's facts) go to a local agent
// CLI the user is already signed in to, instead of the okati service's paid
// model. Off unless OKATI_MODEL_CLI is set, so a normal install is unchanged.
//
//   OKATI_MODEL_CLI=claude     shells out to `claude -p` (Claude Code, headless)
//   OKATI_MODEL_CLI=codex      shells out to `codex exec`
//   OKATI_MODEL_CLI_MODEL      optional model name passed through (--model / -m)
//   OKATI_MODEL_CLI_EFFORT     codex reasoning effort (default: unset)
//   OKATI_MODEL_CLI_GAP_MS     minimum gap between two calls on this machine (default 8000)
//   OKATI_MODEL_CLI_TIMEOUT_MS per-call timeout (default 180000)
//   OKATI_MODEL_LOG            JSONL file that records every call: backend, model, ms, outcome
//
// Pacing is one call at a time with a gap, enforced across processes by a lock
// and a timestamp file in OKATI_HOME. A rate-limit, quota or account warning in
// the CLI's output writes a STOP file and every later call refuses at once, so a
// run stops instead of retrying. Nothing here ever retries.
//
// Caveat for anyone reporting results: a subscription CLI wraps the model in
// its own agent scaffolding and system prompt, so it is not the same as a bare
// API call to the same model.
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, readFileSync, writeFileSync, appendFileSync, openSync, closeSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const backend = () => {
  const b = String(process.env.OKATI_MODEL_CLI ?? '').toLowerCase();
  return b === 'claude' || b === 'codex' ? b : null;
};

// Output that means the account, not the prompt, is the problem. Matched on the
// CLI's stdout and stderr together.
export const WARNING = /rate.?limit|usage limit|quota|limit (reached|exceeded)|too many requests|\b429\b|out of credits|insufficient credit|account (suspended|disabled|banned)|suspended|log ?in again|not logged in|authenticat(e|ion) (failed|required)/i;

export const promptOf = (messages = []) => {
  const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n\n');
  return { system: sys, prompt: rest };
};

const home = () => process.env.OKATI_HOME ?? join(process.env.HOME ?? tmpdir(), '.okati');
const stopFile = () => join(home(), 'model-cli.STOP');
const lastFile = () => join(home(), 'model-cli.last');
const lockFile = () => join(home(), 'model-cli.lock');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const log = (rec) => {
  const f = process.env.OKATI_MODEL_LOG;
  if (!f) return;
  try { appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), ...rec }) + '\n'); } catch { /* logging never breaks a run */ }
};

// One holder at a time across processes. A stale lock (holder died) older than
// the call timeout plus a minute is taken over.
const acquire = async (timeoutMs) => {
  mkdirSync(home(), { recursive: true });
  const t0 = Date.now();
  for (;;) {
    try { closeSync(openSync(lockFile(), 'wx')); return; } catch { /* held */ }
    try {
      const age = Date.now() - Number(readFileSync(lastFile(), 'utf8') || 0);
      if (age > timeoutMs + 60000 && existsSync(lockFile())) { unlinkSync(lockFile()); continue; }
    } catch { /* no timestamp yet */ }
    if (Date.now() - t0 > timeoutMs * 3) throw new Error('model_cli_busy');
    await sleep(1000);
  }
};
const release = () => { try { unlinkSync(lockFile()); } catch { /* gone */ } };

export const commandFor = (b, { system, prompt }, outFile) => {
  const model = process.env.OKATI_MODEL_CLI_MODEL;
  if (b === 'claude') {
    return { cmd: 'claude', args: ['-p', '--output-format', 'json', '--tools', '', '--no-session-persistence',
      ...(system ? ['--system-prompt', system] : []), ...(model ? ['--model', model] : [])], stdin: prompt };
  }
  const effort = process.env.OKATI_MODEL_CLI_EFFORT;
  const text = system ? `${system}\n\n${prompt}` : prompt;
  return { cmd: 'codex', args: ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-o', outFile,
    ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []), '-'], stdin: text };
};

// Read the answer and the model that produced it out of what the CLI printed.
export const parseOutput = (b, stdout, outFileText) => {
  if (b === 'claude') {
    try {
      const j = JSON.parse(stdout);
      return { content: String(j.result ?? ''), model: Object.keys(j.modelUsage ?? {}).join(',') || null, isError: Boolean(j.is_error) };
    } catch { return { content: '', model: null, isError: true }; }
  }
  const m = /^model:\s*(\S+)/m.exec(stdout);
  return { content: String(outFileText ?? '').trim(), model: m ? m[1] : (process.env.OKATI_MODEL_CLI_MODEL ?? null), isError: !outFileText };
};

const run = (cmd, args, stdin, timeoutMs, cwd) => new Promise((resolve) => {
  const child = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
  let out = ''; let err = ''; let killed = false;
  const timer = setTimeout(() => { killed = true; child.kill('SIGTERM'); }, timeoutMs);
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: err + String(e.message), killed }); });
  child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err, killed }); });
  child.stdin.end(stdin ?? '');
});

// Same answer shape as broker.askModel: { ok, status, body: { content } }.
export const ask = async (payload, { purpose = 'model' } = {}) => {
  const b = backend();
  if (!b) return { ok: false, status: 0, body: { error: 'no_cli' } };
  if (existsSync(stopFile())) {
    log({ backend: b, purpose, ok: false, refused: 'stopped' });
    return { ok: false, status: 429, body: { error: 'model_cli_stopped', message: readFileSync(stopFile(), 'utf8') } };
  }
  const timeoutMs = Number(process.env.OKATI_MODEL_CLI_TIMEOUT_MS ?? 180000);
  const gap = Number(process.env.OKATI_MODEL_CLI_GAP_MS ?? 8000);
  await acquire(timeoutMs);
  const dir = mkdtempSync(join(tmpdir(), 'okati-llm-'));
  try {
    try {
      const last = Number(readFileSync(lastFile(), 'utf8') || 0);
      const wait = last + gap - Date.now();
      if (wait > 0) await sleep(wait);
    } catch { /* first call */ }
    const outFile = join(dir, 'last.txt');
    const { cmd, args, stdin } = commandFor(b, promptOf(payload?.messages), outFile);
    const t0 = Date.now();
    // An empty working directory: no project instructions or files reach the model.
    const r = await run(cmd, args, stdin, timeoutMs, dir);
    writeFileSync(lastFile(), String(Date.now()));
    const fileText = existsSync(outFile) ? readFileSync(outFile, 'utf8') : '';
    const parsed = parseOutput(b, b === 'codex' ? r.out + '\n' + r.err : r.out, fileText);
    // Only the CLI's own error and warning lines are scanned: codex echoes the
    // prompt (page text) on stderr, and page text must never stop a run.
    const ownLines = (t) => String(t).split('\n').filter((l) => /^\s*(error|warn|\[[^\]]*\]\s*(error|warn))/i.test(l) || /^\s*(API Error|Claude AI usage limit)/i.test(l)).join('\n');
    const warned = WARNING.test(`${b === 'claude' ? r.err : ownLines(r.err)}\n${b === 'claude' && parsed.isError ? parsed.content : ''}\n${r.code !== 0 ? ownLines(r.out) : ''}`);
    const rec = { backend: b, model: parsed.model, purpose, ms: Date.now() - t0, exit: r.code, timedOut: r.killed, ok: !parsed.isError && r.code === 0 && Boolean(parsed.content) };
    if (warned) {
      const why = `${b} reported a rate-limit, quota or account warning at ${new Date().toISOString()}: ${(r.err || parsed.content || r.out).slice(0, 300)}`;
      writeFileSync(stopFile(), why);
      log({ ...rec, ok: false, warning: why.slice(0, 300) });
      return { ok: false, status: 429, body: { error: 'model_cli_warning', message: why } };
    }
    log(rec);
    if (!rec.ok) return { ok: false, status: 502, body: { error: 'model_cli_failed' } };
    return { ok: true, status: 200, body: { content: parsed.content, model: parsed.model, backend: b } };
  } finally {
    release();
    rmSync(dir, { recursive: true, force: true });
  }
};
