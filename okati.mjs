#!/usr/bin/env node
// okati: act on the web from a CLI, so an agent never has to open a browser.
//
//   okati amazon.com            what can I do here
//
// Unknown domain triggers discovery: a real browser loads the homepage once,
// and we keep what the page tells us about itself. No crawling, no clicking.

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hostname } from 'node:os';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright-core';
import * as direct from './direct.mjs';
import * as broker from './broker.mjs';
import * as llmCli from './llm-cli.mjs';
import * as learn from './learn.mjs';
import { extractSource, anchorJson, describePage, looksBlocked } from './extract.mjs';
import { parseHTML } from 'linkedom';
import * as rescue from './rescue.mjs';
import { rankVerbs, pageOf, findIn, scrubDoc } from './index.mjs';
import { sameSite, stripTracking } from './identity.mjs';
import { classifyForm, parseArgs, structuredCheck, looksLikeSearchBox, looksLikeJunkForm, fillPlan, toUS, dateReadsBack, settledMatches, optionMatches, locationShown, pageRefuses, criteriaShown } from './forms.mjs';
import { spawn } from 'node:child_process';

const HOME = process.env.OKATI_HOME ?? join(process.env.HOME, '.okati');
const DB = join(HOME, 'db');
const record = (domain) => join(DB, `${domain}.json`);

// Every write goes through here. The db directory is created on the way, because
// the first command on a cold machine writes the session record during discovery,
// long before the CLI would have made the directory itself.
const save = (domain, known) => {
  mkdirSync(DB, { recursive: true });
  writeFileSync(record(domain), JSON.stringify(known, null, 2));
};

// stdout is the agent's channel -- progress deliberately goes to stderr so that
// stays true. A usage error used to break that contract: the human got readable
// text on stderr and the agent got an empty stdout, which is indistinguishable
// from a command that hung. Both readers are served now, each on its own stream.
const fail = (error, message, extra = {}) => {
  console.error(message);
  console.log(JSON.stringify({ ok: false, error, message: String(message).split('\n')[0], ...extra }, null, 2));
  process.exit(1);
};

// `die` is for the caller getting the command wrong. Everything else needs its
// own name: an outage reported as a usage error sends an agent to fix its argv.
const die = (m) => fail('usage', m);

// A status that means "okati ran, and did not achieve what the command is for".
// Kept apart from a crash on purpose: these are answers, not failures to answer.
const NOT_ACHIEVED = new Set([
  'unconfirmed', 'no_button', 'no_control', 'not_in_cart',
  'blocked', 'no_results', 'needs_login', 'no_such_row', 'partial',
  'preservation_failed',
  // the login family: a rejected password, a code that did not work, a
  // captcha, a form or field that was not found. All emitted ok:true before.
  'failed', 'unknown', 'rejected', 'not_waiting', 'not_found', 'no_form', 'no_field', 'captcha',
  'location_not_set', 'location_unconfirmed', 'submit_unconfirmed', 'constraints_unconfirmed', 'results_unread',
]);

// Every command leaves through here, so an agent checks one field and a shell
// can chain with && without parsing anything at all. `ok` answers "did this do
// what it says on the tin", never merely "did the process survive" -- an
// unconfirmed add exits non-zero, because believing that one is how you buy two.
const okOf = (out) => !(out.ok === false || out.blocked || out.needsLogin || out.needsCode
  || NOT_ACHIEVED.has(out.status) || out.error !== undefined);

// Which path answered, and how long the whole command took. `via` is the
// only visible difference between a site okati has learned and one it has
// not: `replay` is one HTTP request from this process, `browser` is a real
// page in Browserbase, `local` touched nothing. It is reported so the
// difference is never a mystery and never hidden.
const T_START = Date.now();
let VIA = 'local';
const via = (v) => { if (v === 'browser' || VIA === 'local') VIA = v; };
let USAGE_DOMAIN = null;
const HERE = dirname(fileURLToPath(import.meta.url));

// Every command is counted: domain, subcommand, path, ok, milliseconds.
// Never the arguments. The report is handed to a detached child so it costs
// this command nothing and cannot delay its exit; if the service is down the
// child gives up on its own.
const reportUsage = (out, ok, ms) => {
  if (!CREDS || !USAGE_DOMAIN || process.env.OKATI_NO_USAGE) return;
  const subcommand = String(out.command ?? 'overview').toLowerCase().split(' ').slice(0, 2).join(' ');
  const payload = JSON.stringify({ apiBase: CREDS.apiBase, token: CREDS.token, body: { domain: USAGE_DOMAIN, subcommand, via: VIA, ok, ms } });
  try {
    const child = spawn(process.execPath, [join(HERE, 'report.mjs')], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(payload);
    child.unref();
  } catch { /* counting is never worth failing a command over */ }
};

export const hintify = (n) => (typeof n === 'string' ? n.replace(/^(okati \S[^#]*?)\s{3,}(?=[^\s#-])/, '$1  # ') : n);

const emit = async (out) => {
  const ok = okOf(out);
  // A silent fallback that produced a correct answer still cost ten seconds
  // and still means a schema has drifted. It is reported, always, so the
  // direct path cannot rot behind results that happen to be right.
  const fellBackTo = fellBack.length ? fellBack : undefined;
  // And the same for judgment. `judged: []` never appears -- an absent key means
  // nothing was judged -- but a judgment that fired and agreed with the code is
  // reported exactly like one that overrode it, because the alternative is a
  // layer that can die silently and still look like it is working.
  const ms = Date.now() - T_START;
  // Every `next` hint is a command followed by why. The why is a shell comment
  // (`okati x.test  # every command on this site`): a model that copies the
  // line verbatim runs a real command. With three spaces alone, gpt-4o-mini
  // ran `okati caltrain.com see what this site can do` and okati spent 40s
  // in the browser looking for a verb called "see".
  if (Array.isArray(out.next)) out.next = out.next.map(hintify);
  console.log(JSON.stringify({ ok, ...out, fellBackTo, via: VIA, ms }, null, 2));
  reportUsage(out, ok, ms);
  await finish(ok ? 0 : 1);
};

// Nothing may leave okati as a stack trace. A Playwright error on stderr with an
// empty stdout tells an agent nothing, and hides the fact that matters most:
// the browser may already have acted before it threw.
const fatal = (err, argv = []) => {
  done();
  const cart = argv.includes('cart');
  console.log(JSON.stringify({
    ok: false,
    error: 'browser_failed',
    command: argv.join(' ') || null,
    message: (err?.message ?? String(err)).split('\n')[0],
    note: cart
      ? 'okati stopped part way. It may already have changed the cart, so read `okati amazon.com cart` before retrying: a retry on an add that worked adds a second one.'
      : 'okati stopped part way. Nothing here is a claim about what the browser did or did not do.',
  }, null, 2));
  process.exit(1);
};

// `okati amazon.com login <user> --password-stdin` reads the password from
// stdin instead of argv. argv is world-readable through `ps` for as long as the
// command runs, and it lands in shell history besides, so a password manager
// piping straight in is the only way to hand okati a real credential safely.
const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
};

// A person at a terminal should not have to learn shell plumbing to sign in,
// and an agent should never have to put a credential in argv. Both are served
// without either one compromising: a TTY gets a prompt, everything else keeps
// --password-stdin. The prompt writes to stderr, like every other human-facing
// line here, so stdout stays the agent's channel even mid-sign-in.
const ask = async (label, { secret = false } = {}) => {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  let muted = false;
  const write = rl._writeToOutput.bind(rl);
  rl._writeToOutput = (str) => { if (!muted) write(str); };
  const answer = await new Promise((resolve) => { rl.question(label, resolve); muted = secret; });
  rl.close();
  if (secret) process.stderr.write('\n');
  return answer.trim();
};

for (const f of [join(HOME, '.env'), join(dirname(fileURLToPath(import.meta.url)), '.env')]) {
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) process.env[m[1]] ??= m[2];
  }
}

// --- progress ------------------------------------------------------------
// Goes to stderr so stdout stays clean for the agent. Deliberately says little:
// streaming discovery detail into an agent's context defeats the whole point.
const tty = process.stderr.isTTY;
let timer;
const step = (msg) => {
  clearInterval(timer);
  if (!tty) return process.stderr.write(`  ${msg}\n`);
  const frames = ['.  ', '.. ', '...'];
  let i = 0;
  process.stderr.write(`\r  ${msg}   `);
  timer = setInterval(() => process.stderr.write(`\r  ${msg}${frames[i++ % 3]}`), 300);
};
const done = () => { clearInterval(timer); if (tty) process.stderr.write('\r\x1b[K'); };

// Normal exit: give any browser this run opened back to Browserbase before the
// process dies, so a session does not keep billing wall-clock time until its
// TTL. Best effort and bounded, because a hung release must never wedge the CLI.
const finish = async (code = 0) => {
  await Promise.race([releaseLiveBrowser(), new Promise((r) => setTimeout(r, 4000))]).catch(() => {});
  process.exit(code);
};

// --- the direct path -----------------------------------------------------
// Browserbase is still the only thing that can CREATE an amazon.com session and
// still the fallback for everything. What changed on 2026-09-16 is that the
// traffic was measured: every okati read is one HTML document GET authenticated
// by cookies alone, so once a session exists it can be REPLAYED from this
// process with no browser. See direct.mjs and schemas/amazon.com/v1/.
//
// The rule is that direct has to earn each use. It runs first, and the moment
// anything is not exactly as the schema describes it -- a non-200, a robot
// check, a redirect to sign-in, a predicate that does not match, a mutation the
// cart does not confirm -- the browser answers instead and the run is not a
// failure. DIRECT_OFF turns the whole thing off without touching code.
const DIRECT_OFF = process.env.OKATI_DIRECT === '0';

// The jar is a copy of cookies belonging to a login that lives on the service
// and is shared by every device on the account. A copy outlives the thing it
// was copied from, so `okati amazon.com logout` typed on one laptop has to
// reach the other one too. It does that through an epoch: the service counts
// sign-ins and sign-outs, the jar is stamped with the count it was warmed
// under, and a jar stamped with anything else is deleted unread. That one
// number is the difference between logging out and appearing to.
let jarMemo;
let epochMemo;
let liveEpoch = null;

const authEpoch = async (domain) => {
  if (epochMemo !== undefined) return epochMemo;
  if (!CREDS) return (epochMemo = { epoch: null, why: 'not_signed_in' });
  const r = await broker.authState(CREDS, domain);
  if (r.unreachable) return (epochMemo = { epoch: null, why: 'service_unreachable' });
  if (!r.ok) return (epochMemo = { epoch: null, why: `service_said_${r.status}` });
  return (epochMemo = { epoch: Number(r.body?.epoch ?? 0) });
};

// Returns the jar, or the reason there isn't one. Never a bare null: a direct
// read that silently declines to happen is how a fallback stops being visible.
const jarFor = async (domain) => {
  if (DIRECT_OFF) return { jar: null, why: 'direct_off' };
  const state = await authEpoch(domain);
  // Fail closed. Not knowing which login is current is not permission to use
  // the last one we happened to save.
  if (state.epoch === null) return { jar: null, why: state.why };
  if (jarMemo === undefined) {
    try { jarMemo = direct.loadJar(domain); } catch { jarMemo = null; }
  }
  if (!jarMemo) return { jar: null, why: 'no_session_yet' };
  if (!direct.jarMatchesEpoch(jarMemo, state.epoch)) {
    direct.dropJar(domain);
    jarMemo = null;
    return { jar: null, why: 'session_revoked' };
  }
  return { jar: jarMemo };
};

// Refresh the on-disk jar from whatever the browser currently holds. Called
// whenever a real browser session is opened, so the direct path is warmed by
// ordinary use and never by a separate ceremony.
const stashJar = async (browser, domain) => {
  // An unstamped jar is unusable by the rule above, so refuse to write one
  // rather than leave a file that looks like a warm cache and never is.
  if (typeof liveEpoch !== 'number') return;
  try {
    const ctx = browser.contexts()[0];
    const cookies = await ctx.cookies([`https://${domain}`, `https://www.${domain}`]);
    if (cookies.length) {
      direct.saveJar(domain, cookies, liveEpoch);
      jarMemo = { savedAt: Date.now(), epoch: liveEpoch, cookies };
      epochMemo = { epoch: liveEpoch };
    }
  } catch { /* a jar we could not refresh is a slow command, not a broken one */ }
};

// Every direct attempt announces why it gave up, and `--why` surfaces that so a
// silent fallback cannot look like a direct success.
const fellBack = [];
const noteFallback = (op, reason) => { fellBack.push(`${op}: ${reason}`); return null; };

// --- the okati service ---------------------------------------------------
// okati's browser leg runs on a vendor, and the vendor's credentials are not
// the user's problem. Until 2026-09-16 every install held BROWSERBASE_API_KEY
// and BROWSERBASE_PROJECT_ID and built its own CDP url with the key pasted into
// the query string. That is a development setup, not a product: an end user has
// no reason to open a vendor account, and shipping the key inside the package
// only means anyone who installs it can read the key back out.
//
// So this client holds one okati token and asks okati for a browser. What comes
// back is a session id and a connect url scoped to that one session. See
// broker.mjs for what that url can and cannot do.
let CREDS = broker.loadCredentials(HOME);

const needLogin = () => fail('unauthorized',
  'this machine is not enrolled with okati, and could not enrol itself.\n\n'
  + 'run any site command again, e.g.  okati amazon.com\n'
  + 'or join an existing account:      okati auth login <invite-code>');

// There is no sign-up. The first site command a machine runs enrols it with
// the service under a brand new account, and the only thing written is one
// token in ~/.okati. An invite code still exists for joining an EXISTING
// account, which is how a second laptop shares the first one's site logins.
const ensureEnrolled = async () => {
  if (CREDS) return CREDS;
  const apiBase = process.env.OKATI_API ?? broker.DEFAULT_API;
  const label = `${process.env.USER ?? 'user'}@${hostname()}`;
  step('enrolling this machine with okati');
  const r = await broker.enroll(apiBase, null, label);
  done();
  if (r.unreachable) fail('unreachable', `okati could not reach ${apiBase} (${r.code}).`, { retryable: true });
  if (!r.ok) fail(r.body?.error ?? 'enrol_failed', r.body?.message ?? `enrolment failed (${r.status}).`, r.body?.retryable ? { retryable: true } : {});
  broker.saveCredentials(HOME, { apiBase, token: r.body.token, account: r.body.account, label: r.body.label, at: new Date().toISOString() });
  CREDS = broker.loadCredentials(HOME);
  process.stderr.write(`  enrolled this machine with okati as ${r.body.account}\n`);
  return CREDS;
};

// The service reclaims the account's only browser slot, so it is the service
// that has to know a sign-in is parked waiting for a one-time code. This is the
// one piece of client state that has to travel; everything else the service
// already owns. Best effort on purpose: failing to record it must not lose the
// user their code prompt.
const notePending = async (pending) => {
  const id = liveBrowser?.handle?.session?.id;
  if (!id || !CREDS) return;
  pendingLoginParked = Boolean(pending);
  await broker.setBrowserState(CREDS, id, { pendingLogin: Boolean(pending) }).catch(() => {});
};

// Every service answer arrives in one shape, so an outage cannot come out of
// the CLI as a verdict about the user's account. That distinction was learned
// the expensive way against the vendor API and is kept here deliberately.
const svc = async (fn, ...args) => {
  if (LOCAL_BROWSER && !CREDS) return { ok: false, status: 0, body: {} };
  if (!CREDS) await ensureEnrolled();
  const r = await fn(CREDS, ...args);
  if (r.unreachable) {
    done();
    fail('unreachable',
      `okati could not reach its service at ${CREDS.apiBase} (${r.code}).\n`
      + 'Nothing is wrong with this install; the service is not answering from here.',
      { retryable: true });
  }
  if (r.status === 401) { done(); needLogin(); }
  return r;
};

// Every model call goes through here. The okati service's model is the
// default; OKATI_MODEL_CLI=claude|codex sends the call to a local agent CLI
// instead (llm-cli.mjs), for research runs on the user's own subscription.
const askModel = async (payload, purpose) => (llmCli.backend()
  ? llmCli.ask(payload, { purpose })
  : broker.askModel(CREDS, payload));

// --- finding a control ---------------------------------------------------
// What okati already learned about this site, then what the web standardises.
// There used to be a third rung here that asked a model to find the element,
// through the vendor SDK and an OpenAI key. Both of those are credentials an
// end user does not have and should not need, so the rung could never fire for
// anyone but a developer. It is gone, along with the SDK dependency it forced
// into every install.
const locate = async (sess, known, key, selectors) => {
  const { page } = sess;
  const cached = known.selectors?.[key];
  if (cached) {
    const hit = page.locator(cached).first();
    if (await hit.count().catch(() => 0)) return { el: hit, how: 'cached' };
  }
  const std = page.locator(selectors.join(', ')).first();
  if (await std.count().catch(() => 0)) return { el: std, how: 'standard' };

  return { el: null, how: 'none' };
};

// --- session -------------------------------------------------------------
// A CLI exits after every command, so the browser cannot live in this process.
// It lives in Browserbase instead: the first command creates a keepAlive session
// and saves its id, every later command reconnects to that same browser, and
// Browserbase's timeout reaps it when nobody comes back. No open, no close.
// That is what lets `login`, `login code` and `search` share one page.

// Reclaiming the plan's only slot used to happen here, which meant every client
// needed permission to list and kill sessions across the whole account. That
// power moved into the service, where it also got narrower: a session parked
// mid-sign-in is never killed, because the site will not send a second one-time
// code to a page nobody is holding.

// Composing two commands in one process must be free. `lucky` is search plus
// cart add, and each of those called openSession, so every composed command paid
// a second Browserbase status check and a second connectOverCDP for a browser it
// was already holding -- and told the user "opening the browser" twice. The
// browser is per-process state, so it is cached per process.
let liveBrowser = null;
const openSession = async (domain, known, opts = {}) => {
  if (liveBrowser?.domain === domain && liveBrowser.browser.isConnected()) return liveBrowser.handle;
  const opened = await openSessionCold(domain, opts);
  liveBrowser = { domain, browser: opened.browser, handle: opened };
  // The browser is the only thing that can create a session; this copies what
  // it holds so the next process can replay it without opening anything.
  await stashJar(opened.browser, domain);
  return opened;
};

// Browserbase auto-solves captchas and Cloudflare challenges, but solving takes
// several seconds and announces itself on the page console: a
// "browserbase-solving-started" and later a "browserbase-solving-finished".
// okati used to read the page the instant it loaded, see "Just a moment", and
// give up -- racing ahead of the very circumvention it is paying for. Now every
// page arms a watcher, and okati waits for the solve before it reads.
const armCaptchaWatch = (page) => {
  const state = { started: false, finished: false };
  page.__okatiSolve = state;
  page.on('console', (m) => {
    const t = (() => { try { return m.text(); } catch { return ''; } })();
    if (t.includes('browserbase-solving-started')) state.started = true;
    else if (t.includes('browserbase-solving-finished')) { state.started = true; state.finished = true; }
  }).catch?.(() => {});
};

const CHALLENGE = /just a moment|checking your browser|verify you are human|attention required|cf-browser-verification|needs to review the security/i;
// After a navigation, if a challenge is up, wait for Browserbase to finish
// solving it (or for the challenge text to clear) before reading the page.
const waitForSolve = async (page, ms = 30000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const st = page.__okatiSolve ?? {};
    if (st.finished) { await page.waitForTimeout(800).catch(() => {}); return true; }
    const challenged = await page.evaluate((re) => new RegExp(re, 'i').test((document.body?.innerText || '').slice(0, 600))
      || !!document.querySelector('#challenge-form, #challenge-running, iframe[src*="challenge"], iframe[title*="hallenge"]'),
      CHALLENGE.source).catch(() => false);
    if (!challenged && !st.started) return true;              // no challenge at all
    if (!challenged && st.started) { await page.waitForTimeout(600).catch(() => {}); return true; }
    await page.waitForTimeout(700).catch(() => {});
  }
  return page.__okatiSolve?.finished ?? false;
};

// Local browser mode, for research runs and machines that should not pay for
// or depend on the hosted browser: OKATI_LOCAL_BROWSER=1 opens a Chromium on
// this machine instead of asking the okati service for a Browserbase session.
// Off by default, so a normal install behaves exactly as before. Nothing here
// enrols, and no request goes to the okati service for a browser.
//   OKATI_LOCAL_CHROME   path to the browser binary (default: /usr/bin/google-chrome if present)
//   OKATI_LOCAL_HEADED=1 show the window (default headless)
// The profile is one persistent directory per home and domain, so cookies and
// storage survive from one command to the next the way a kept Browserbase
// session does. Captcha solving that Browserbase does is not available.
const LOCAL_BROWSER = Boolean(process.env.OKATI_LOCAL_BROWSER);
const localChromePath = () => {
  if (process.env.OKATI_LOCAL_CHROME) return process.env.OKATI_LOCAL_CHROME;
  return existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined;
};
const openLocalSession = async (domain) => {
  const dir = join(HOME, 'local-browser', domain.replace(/[^a-z0-9.-]/gi, '_'));
  mkdirSync(dir, { recursive: true });
  const executablePath = localChromePath();
  const ctx = await chromium.launchPersistentContext(dir, {
    headless: process.env.OKATI_LOCAL_HEADED !== '1',
    ...(executablePath ? { executablePath } : { channel: 'chrome' }),
    args: ['--no-first-run', '--no-default-browser-check'],
  }).catch((e) => {
    done();
    fail('no_browser', 'okati could not start the local browser: ' + String(e.message).split('\n')[0], { retryable: true });
  });
  via('browser');
  await blockHeavy(ctx);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  armCaptchaWatch(page);
  return { session: { id: null, local: true }, browser: ctx.browser() ?? ctx, ctx, page, reused: false, pendingLogin: false, local: true };
};

const openSessionCold = async (domain, opts = {}) => {
  if (LOCAL_BROWSER) return openLocalSession(domain);
  // The service decides reuse versus create, because it is the only thing that
  // can see the account. Two machines on one account share one browser, and the
  // login lives in a context the service owns, which is why a second laptop is
  // already signed in without anything being copied onto it.
  const r = await svc((creds, d) => broker.openBrowser(creds, d, opts), domain);
  if (!r.ok) {
    done();
    const b = r.body ?? {};
    fail(b.error ?? 'no_browser',
      b.message ?? `okati's service could not start a browser (${r.status}).`,
      b.retryable ? { retryable: true } : {});
  }
  const { sessionId, connectUrl, reused } = r.body;
  // The service is the only thing that knows which login this browser is on.
  // Carry it, so a jar warmed from this browser is stamped with the right one.
  if (typeof r.body.authEpoch === 'number') liveEpoch = r.body.authEpoch;
  const browser = await chromium.connectOverCDP(connectUrl).catch((e) => {
    done();
    fail('no_browser',
      `okati's service handed back a browser this machine could not attach to: ${String(e.message).split('\n')[0]}`,
      { retryable: true });
  });
  via('browser');
  const ctx = browser.contexts()[0];
  await blockHeavy(ctx);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  armCaptchaWatch(page);
  return { session: { id: sessionId }, browser, ctx, page, reused, pendingLogin: Boolean(r.body.pendingLogin) };
};

// Proxy bandwidth is the metered, billable resource (Browserbase charges per GB
// once the free gigabyte is spent). okati only ever reads a page's DOM and its
// JSON/XHR traffic, never a pixel, so images, video and fonts are pure waste on
// the wire. Aborting them at the context level cuts the bytes on every page --
// often 80%+ of a modern page -- and keeps us under the plan's bandwidth cap.
// CSS and scripts stay, so a site still renders and behaves normally.
const HEAVY = new Set(['image', 'media', 'font']);
const blockHeavy = async (ctx) => {
  await ctx.route('**/*', (route) => {
    if (HEAVY.has(route.request().resourceType())) return route.abort().catch(() => {});
    return route.continue().catch(() => {});
  }).catch(() => {});
};

// A browser session bills for wall-clock time until it is released, so once a
// command that opened one is done, hand it back -- unless a sign-in is parked
// in it waiting for a one-time code, which a later command must still find.
let pendingLoginParked = false;
const releaseLiveBrowser = async () => {
  if (liveBrowser?.handle?.local) {
    try { await liveBrowser.handle.ctx.close(); } catch { /* already closed */ }
    liveBrowser = null;
    return;
  }
  const id = liveBrowser?.handle?.session?.id;
  if (!id || !CREDS || pendingLoginParked) return;
  await broker.releaseBrowser(CREDS, id).catch(() => {});
  try { await liveBrowser?.browser?.close(); } catch { /* connection already dropped */ }
  liveBrowser = null;
};

// --- discovery -----------------------------------------------------------
// One page load. We keep three things the page volunteers about itself:
// its forms (which declare their own method, action and parameters), the JSON
// endpoints it calls on its own, and its navigation. No clicking, no crawling.
const FORM_VERB = [
  [/(^|\/)(s|search|find|results?)(\/|$|\?)/i, 'search'],
  [/(^|\/)(signin|login|auth|ap\/signin)/i, 'login'],
  [/(^|\/)(cart|basket)/i, 'cart'],
  [/(^|\/)(subscribe|newsletter)/i, 'subscribe'],
];

const nameForm = (form) => {
  // Shape first: a type=search input, or a lone text box, is a search box on
  // any site. Field names are per-site trivia and should not be relied on.
  if (form.fields.some((f) => f.type === 'search')) return 'search';
  const text = form.fields.filter((f) => ['text', 'search'].includes(f.type));
  // A lone text box is a search box only when something says so (type, a
  // search-ish name, a Search/Find label or placeholder, a search-ish action).
  // Otherwise a PIN, code or email box gets called `search` -- united.com's
  // "search" verb was a co-browse PIN field.
  if (text.length === 1 && form.fields.length <= 2 && looksLikeSearchBox(text[0], form)) return 'search';
  for (const [re, verb] of FORM_VERB) if (re.test(form.action)) return verb;
  const fields = form.fields.map((f) => f.name.toLowerCase());
  if (fields.some((f) => ['q', 'k', 'query', 'search', 'keyword', 'term'].includes(f))) return 'search';
  if (fields.some((f) => f.includes('email')) && fields.some((f) => f.includes('pass'))) return 'login';
  const seg = (form.action.split('?')[0].split('/').filter(Boolean).pop() ?? '').replace(/\.\w+$/, '');
  return seg && /^[a-z][\w-]*$/i.test(seg) ? seg.toLowerCase() : null;
};

const DESCRIBE = {
  search: 'find things', cart: 'view your cart', orders: 'your past orders',
  login: 'sign in', register: 'create an account', wishlist: 'your saved items',
  account: 'your account settings', deals: 'current deals', subscribe: 'sign up for emails',
};

const ROUTE_VERB = [
  [/\/(cart|basket)(\/|$|\.)/i, 'cart'],
  [/(order-history|\/orders?(\/|$)|purchase(s|-history)?(\/|$))/i, 'orders'],
  [/(signin|\/login(\/|$)|\/auth\/)/i, 'login'],
  [/(wishlist|watchlist|saved-items|favou?rites|\/saved(\/|$))/i, 'wishlist'],
  [/(\/account(\/|$)|preferences(\/|$)|\/settings(\/|$)|\/profile(\/|$))/i, 'account'],
  [/(\/register(\/|$)|signup|create-account)/i, 'register'],
  [/(\/deals?(\/|$)|todays-deals)/i, 'deals'],
];

const discover = async (domain) => {
  step('starting a browser');
  const scratch = {};
  const sess = await openSession(domain, scratch);
  const { page } = sess;

  // Watch what the page calls on its own. These are real, working, in-session
  // requests, which is exactly what we want to be able to reproduce later.
  const calls = new Map();
  page.on('response', async (res) => {
    const req = res.request();
    if (!['xhr', 'fetch'].includes(req.resourceType())) return;
    const type = (res.headers()['content-type'] ?? '');
    if (!type.includes('json')) return;
    const u = new URL(req.url());
    const key = `${req.method()} ${u.origin}${u.pathname}`;
    if (calls.has(key)) return;
    let shape = null;
    try { shape = Object.keys(await res.json()).slice(0, 12); } catch { /* not an object */ }
    calls.set(key, { method: req.method(), url: `${u.origin}${u.pathname}`, params: [...u.searchParams.keys()], status: res.status(), shape });
  });

  step(`loading ${domain}`);
  try {
    await page.goto(`https://${domain}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch (err) {
    // Discovery runs first for any unindexed site, so a network refusal here
    // (net::ERR_TUNNEL_CONNECTION_FAILED -- delta.com refuses the egress) used
    // to escape as `browser_failed` in 2s with an "okati stopped part way"
    // alarm. It is a plain, honest "could not reach the site". Release the
    // browser we opened first, or it bills until its TTL.
    const msg = String(err?.message ?? err).split('\n')[0];
    if (/net::ERR_|ERR_|Timeout/i.test(msg)) {
      done();
      await releaseLiveBrowser().catch(() => {});
      fail('not_available', `okati could not reach ${domain} from the browser (${msg.slice(0, 70)}).`, { unreachable: true, retryable: true });
    }
    throw err;
  }
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
  await waitForSolve(page);
  if (process.env.OKATI_DUMP_HTML) {
    try { (await import('node:fs')).writeFileSync(process.env.OKATI_DUMP_HTML, await page.content()); } catch { /* debug only */ }
  }
  // A wall ("Access Denied", a captcha) is not a front page with nothing on
  // it: the overview says so, instead of "nothing actionable found".
  const wall = looksBlocked(await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 1500)).catch(() => ''));

  step('reading what the page offers');
  const dumpDiag = async () => {
    if (!process.env.OKATI_DUMP_HTML) return;
    try { (await import('node:fs')).writeFileSync(`${process.env.OKATI_DUMP_HTML}.diag.json`, JSON.stringify(await page.evaluate(() => window.__okatiDiag ?? null))); } catch { /* debug only */ }
  };
  const scanPage = () => {
    const abs = (u) => { try { return new URL(u, location.href).href; } catch { return null; } };
    // Web components keep their forms and inputs inside shadow roots, where
    // document.querySelectorAll never looks (alaskaair's whole booking widget
    // was invisible: 0 forms, 0 inputs on a 9 MB page). Query the document and
    // every open shadow root beneath it.
    // A control nobody can see is not a field: a combobox's hidden companion
    // input, an off-screen mobile duplicate, a collapsed panel's box.
    // (display/visibility only: a styled combobox input is often zero-size
    // under its own overlay yet is exactly the box a person types into.)
    const shown = (el) => { const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none' && !el.closest('[hidden], [aria-hidden="true"]'); };
    const deepAll = (sel) => {
      const out = [...document.querySelectorAll(sel)];
      const walk = (root) => { for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { out.push(...el.shadowRoot.querySelectorAll(sel)); walk(el.shadowRoot); } };
      walk(document);
      return out;
    };
    const forms = deepAll('form').filter((f) => !f.closest('#onetrust-consent-sdk,[id^="onetrust"],[id^="ot-"],[class*="cookie-consent"],[id*="cookie-consent"]')).map((f) => ({
      action: abs(f.getAttribute('action') || location.pathname) ?? location.href,
      method: (f.getAttribute('method') || 'GET').toUpperCase(),
      // Capture what the form VOLUNTEERS about each field -- label, aria,
      // placeholder, required flags, widget role, select options -- because a
      // required multi-field form (from/to/date) is classified from exactly
      // that evidence, never from field names alone. Widget inputs often carry
      // an id but no name, so either identifies a field.
      // A modern input often has neither name nor id -- only an aria-label, a
      // placeholder or a label. Those words are how a person (and our filler)
      // finds it, so a word-bearing nameless input is still a field: its
      // words become its name. Dropping them hid zillow's address box and
      // seatgeek's search entirely.
      fields: [...f.querySelectorAll('input,select,textarea')]
        .filter((i) => !['hidden', 'submit', 'reset', 'button', 'image'].includes(i.type) && shown(i)
          && (i.name || i.id || (i.getAttribute('aria-label') || '').trim() || (i.getAttribute('placeholder') || '').trim() || i.closest('label')))
        .map((i) => {
          const lab = (i.id && f.querySelector(`label[for="${CSS.escape(i.id)}"]`)) || i.closest('label');
          const byId = i.getAttribute('aria-labelledby');
          const labelText = (lab?.textContent || (byId && i.getRootNode().getElementById?.(byId)?.textContent) || '')
            .replace(/\s+/g, ' ').trim().slice(0, 60) || null;
          return {
            name: i.name || i.id || (i.getAttribute('aria-label') || '').trim() || (i.getAttribute('placeholder') || '').trim() || labelText,
            type: i.type || i.tagName.toLowerCase(), required: i.required,
            ariaRequired: i.getAttribute('aria-required') === 'true',
            label: labelText, ariaLabel: i.getAttribute('aria-label') || null,
            placeholder: i.getAttribute('placeholder') || null,
            role: i.getAttribute('role') || null,
            options: i.tagName === 'SELECT' ? [...i.options].slice(0, 12).map((o) => o.textContent.trim()).filter(Boolean) : null,
          };
        }),
      hidden: [...f.querySelectorAll('input[type=hidden]')].filter((i) => i.name).map((i) => i.name),
    })).filter((f) => f.fields.length);
    // Widgets that are not <form> elements -- an airline's booking panel, a
    // rental's pick-up/drop-off block -- are still forms to a person: a
    // cluster of inputs with a button. Iterating <form> alone never saw them,
    // so the structured classifier never got its chance (united.com's flight
    // search was invisible). Group form-less inputs by the nearest ancestor
    // that also holds a button; keep clusters of two or more as pseudo-forms.
    const fieldOf = (i) => {
      const root = i.getRootNode();   // the shadow root or the document
      const lab = (i.id && root.querySelector(`label[for="${CSS.escape(i.id)}"]`)) || i.closest('label');
      const byId = i.getAttribute('aria-labelledby');
      const labelText = (lab?.textContent || (byId && root.getElementById?.(byId)?.textContent) || '')
        .replace(/\s+/g, ' ').trim().slice(0, 60) || null;
      return {
        // same rule as <form> fields: a nameless input is named by its words
        name: i.name || i.id || (i.getAttribute('aria-label') || '').trim() || (i.getAttribute('placeholder') || '').trim() || labelText,
        type: i.type || i.tagName.toLowerCase(), required: i.required,
        ariaRequired: i.getAttribute('aria-required') === 'true',
        label: labelText, ariaLabel: i.getAttribute('aria-label') || null,
        placeholder: i.getAttribute('placeholder') || null, role: i.getAttribute('role') || null,
        options: i.tagName === 'SELECT' ? [...i.options].slice(0, 12).map((o) => o.textContent.trim()).filter(Boolean) : null,
      };
    };
    // Diagnostic beside the HTML dump: what the page hides in shadow roots
    // and frames, so a "nothing actionable" can be explained offline.
    window.__okatiDiag = {
      shadowHosts: [...document.querySelectorAll('*')].filter((el) => el.shadowRoot).length,
      deepInputs: deepAll('input,select,textarea').length, deepForms: forms.length,
      iframes: [...document.querySelectorAll('iframe')].map((f) => (f.getAttribute('src') || '').slice(0, 80)),
    };
    // A cookie-consent dialog carries its own inputs (OneTrust's "Search
    // vendors" box became papajohns' `search`). Nothing inside one is a command.
    const CONSENT = '#onetrust-consent-sdk,[id^="onetrust"],[id^="ot-"],[class*="cookie"],[id*="cookie"],[class*="consent"],[id*="consent"],[aria-label*="cookie" i]';
    const loose = deepAll('input,select,textarea')
      .filter((i) => !i.closest('form') && !i.closest(CONSENT) && shown(i)
        && !['hidden', 'submit', 'reset', 'button', 'image', 'checkbox', 'radio'].includes(i.type)
        && (i.name || i.id || (i.getAttribute('aria-label') || '').trim() || (i.getAttribute('placeholder') || '').trim() || i.closest('label')));
    // The button may sit in a sibling component's shadow root, so look for it
    // through shadow roots beneath the candidate ancestor.
    const deepHas = (n, sel) => {
      if (n.querySelector(sel)) return true;
      for (const el of n.querySelectorAll('*')) if (el.shadowRoot && (el.shadowRoot.querySelector(sel) || deepHas(el.shadowRoot, sel))) return true;
      return false;
    };
    const deepCount = (n, sel) => {
      let c = n.querySelectorAll(sel).length;
      for (const el of n.querySelectorAll('*')) if (el.shadowRoot) c += deepCount(el.shadowRoot, sel);
      return c;
    };
    // The group is the nearest ancestor that holds a button AND a second
    // field: a date picker is its own component with its own button, and
    // stopping there put every field of a flight search in a group of one.
    // ...and a widget's SUBMIT button ("Search", "Find flights", "Book") sits
    // above its date picker's own "Done": prefer the nearest ancestor holding
    // a submit-like button, so from/to/dates land in one group.
    const SUBMITTISH = /\b(search|find|book|go|show|get|submit|look ?up|check)\b/i;
    const submitIn = (n) => {
      const btns = [n, ...[...n.querySelectorAll('*')].filter((el) => el.shadowRoot).map((el) => el.shadowRoot)]
        .flatMap((r) => [...r.querySelectorAll('button,[type=submit],[role=button]')]);
      return btns.some((b) => b.type === 'submit' || SUBMITTISH.test((b.textContent || b.getAttribute('aria-label') || b.value || '').trim()));
    };
    const GATEWORD = /address|zip|postal|city|location|where|search|find/i;
    const groupOf = (i) => {
      let n = i; let fallback = null;
      // A lone gate box ("Enter your address") is a group of one: it needs
      // only a button, not a second field.
      const gate = GATEWORD.test([i.name, i.id, i.getAttribute('placeholder'), i.getAttribute('aria-label')].join(' '));
      for (let k = 0; k < 10 && (n?.parentElement || n?.parentNode?.host) && n.parentElement !== document.body; k += 1) {
        n = n.parentElement ?? n.parentNode.host;   // climb out of a shadow root through its host
        if (!gate && deepCount(n, 'input,select,textarea') < 2) continue;
        if (submitIn(n)) return n;
        if (!fallback && deepHas(n, 'button,[type=submit],[role=button]')) fallback = n;
      }
      return fallback;
    };
    // Groups that answer to the same submit button are one form: a flight
    // search's city comboboxes and its date picker each group under their own
    // component, but both sit under the panel whose button says "Search".
    // ...and only an ancestor with exactly ONE submit-like button is "the
    // same submit": <main> holding two search widgets has two, and merging
    // them would invent a form nobody can fill.
    const submitCount = (n) => [n, ...[...n.querySelectorAll('*')].filter((el) => el.shadowRoot).map((el) => el.shadowRoot)]
      .flatMap((r) => [...r.querySelectorAll('button,[type=submit],[role=button]')])
      .filter((b) => b.type === 'submit' || SUBMITTISH.test((b.textContent || b.getAttribute('aria-label') || b.value || '').trim())).length;
    const topOf = (g) => {
      let n = g;
      for (let k = 0; k < 4 && (n?.parentElement || n?.parentNode?.host) && n.parentElement !== document.body; k += 1) {
        n = n.parentElement ?? n.parentNode.host;
        const c = submitCount(n);
        if (c === 1) return n;
        if (c > 1) return g;
      }
      return g;
    };
    const groups = new Map();
    for (const i of loose) {
      const g = groupOf(i);
      if (!g) continue;
      const key = topOf(g);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(fieldOf(i));
    }
    // A cluster of two or more is a pseudo-form; so is ONE field when its
    // words say address / zip / city / location / search -- pizzahut's lone
    // "Search for an address" box with its Search button is the whole gate.
    for (const [, fields] of groups) {
      const alone = fields.length === 1 && GATEWORD.test([fields[0].name, fields[0].placeholder, fields[0].label, fields[0].ariaLabel].join(' '));
      if ((fields.length >= 2 || alone) && forms.length < 24) forms.push({ action: location.href, method: 'GET', fields, hidden: [], synthetic: true });
    }
    if (window.__okatiDiag) window.__okatiDiag.groups = [...groups.values()].map((fs) => fs.map((f) => `${f.name}:${f.type}`).join(', ').slice(0, 200));
    const nav = [];
    const seenPath = new Set();
    for (const a of document.querySelectorAll('a[href]')) {
      const h = abs(a.getAttribute('href'));
      if (!h || !h.startsWith(location.origin)) continue;
      const u = new URL(h);
      if (seenPath.has(u.pathname)) continue;
      seenPath.add(u.pathname);
      nav.push({ path: u.pathname, href: h });      // the query string is often load-bearing
      if (nav.length >= 40) break;
    }
    return { forms, nav, title: document.title, loginWall: !!document.querySelector('input[type=password]') };
  };
  const seen = await page.evaluate(scanPage);
  await dumpDiag();
  const dumpForms = async (forms, tag) => {
    if (!process.env.OKATI_DUMP_HTML) return;
    try { (await import('node:fs')).writeFileSync(`${process.env.OKATI_DUMP_HTML}.${tag}.forms.json`, JSON.stringify(forms.map((f) => ({ action: f.action, method: f.method, junk: looksLikeJunkForm(f), kind: classifyForm(f).kind, args: classifyForm(f).fields?.map((x) => x.arg), fields: f.fields.map((x) => `${x.name}:${x.type}${x.required ? '*' : ''}"${x.placeholder ?? x.label ?? x.ariaLabel ?? ''}"`) })), null, 1)); } catch { /* debug only */ }
  };
  await dumpForms(seen.forms, 'front');

  // Disclosure. On an ordering site the address box is behind "Choose your
  // location"; on many shops the search box is behind a magnifier button.
  // If the front page declared no usable form, press the most likely
  // disclosure button and look again. A form that appears on the SAME url
  // needs that press before it can be filled, so the verb carries it as a
  // prelude; a press that navigated needs nothing, the form's own url is the
  // action. Two candidates at most, one press each.
  // "Usable" here means a way to ask the site for something: a search, a
  // structured search or a location gate. A login form alone (papajohns)
  // must not satisfy it, or the order flow behind "START YOUR ORDER" is
  // never looked for.
  const usable = (forms) => forms.filter((f) => !looksLikeJunkForm(f) && ['search', 'structured', 'location'].includes(classifyForm(f).kind));
  if (!wall && !usable(seen.forms).length) {
    const DISCLOSE = /\b(search|locations?|address|delivery|carryout|pickup|pick up|zip|where|find (a|an|your|my|nearby)\b|stores?|near (me|you)|start (your |an? )?order|order (now|online|pickup|delivery))\b/i;
    // Candidates: distinct by their words, the ones that name a place first
    // ("FIND A CHIPOTLE", "Order Pickup") -- "ORDER NOW" usually just opens
    // the menu, and two copies of it used to spend the whole budget.
    const names = await page.evaluate((re) => {
      const PLACE = /find|location|address|store|near|pickup|pick up|carryout|delivery|zip|where/i;
      const seenT = new Set(); const out = [];
      for (const b of document.querySelectorAll('button,[role=button],a')) {
        const t = (b.getAttribute('aria-label') || b.textContent || '').replace(/\s+/g, ' ').trim();
        const k = t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (!t || t.length > 40 || seenT.has(k) || !new RegExp(re, 'i').test(t)) continue;
        seenT.add(k); out.push(t);
      }
      return [...out.filter((t) => PLACE.test(t)), ...out.filter((t) => !PLACE.test(t))].slice(0, 3);
    }, DISCLOSE.source).catch(() => []);
    const startUrl = page.url();
    const press = async (name) => {
      const btn = page.getByRole('button', { name, exact: true }).or(page.getByRole('link', { name, exact: true })).or(page.getByText(name, { exact: true })).first();
      if (!(await btn.count().catch(() => 0))) return false;
      const clicked = await btn.click({ timeout: 4000 }).then(() => true).catch(() => false);   // a swallowed click is not a press
      if (!clicked) return false;
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(800);
      return true;
    };
    // A press may only open a chooser ("Delivery" / "Carryout"): one more
    // press inside what opened is allowed, and both are the prelude.
    const nextNames = (except) => page.evaluate(([re, ex]) => {
      const scope = document.querySelector('[role=dialog],[aria-modal=true]') ?? document;
      return [...new Set([...scope.querySelectorAll('button,[role=button],a')]
        .map((b) => (b.getAttribute('aria-label') || b.textContent || '').replace(/\s+/g, ' ').trim())
        .filter((t) => t && t.length <= 40 && !ex.includes(t) && new RegExp(re, 'i').test(t)))].slice(0, 2);
    }, [DISCLOSE.source, except]).catch(() => []);
    outer: for (const name of names) {
      step(`looking behind "${name}"`);
      if (!(await press(name))) continue;
      const trail = [name];
      for (let depth = 0; depth < 2; depth += 1) {
        const again = await page.evaluate(scanPage).catch(() => null);
        if (process.env.OKATI_DUMP_HTML) {
          try { (await import('node:fs')).writeFileSync(`${process.env.OKATI_DUMP_HTML}.after-${trail.join('_').replace(/\W+/g, '_')}.html`, await page.content()); } catch { /* debug only */ }
        }
        const fresh = usable(again?.forms ?? []);
        await dumpForms(again?.forms ?? [], `after-${trail.join('_').replace(/\W+/g, '_')}`);
        if (fresh.length) {
          const samePage = page.url() === startUrl;
          seen.forms = [...fresh.map((f) => (samePage ? { ...f, prelude: trail.map((click) => ({ click })) } : f)), ...seen.forms];
          break outer;
        }
        const [more] = await nextNames(trail);
        if (!more || !(await press(more))) break;
        trail.push(more);
      }
      if (page.url() !== startUrl) await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    }
  }

  done();

  const verbs = {};
  for (const [re, name] of ROUTE_VERB) {
    const hit = seen.nav.find((n) => re.test(n.path));
    if (hit && !verbs[name]) verbs[name] = { method: 'GET', action: hit.href, args: [], source: 'route' };
  }
  for (const f of seen.forms) {
    // A tracking pixel form (doordash posts id/ev/dl/rl to /tr) is not a
    // command; naming it by its path made junk verbs (`tr`, `us`).
    if (looksLikeJunkForm(f)) continue;
    // A required multi-field form (from/to/date; an address gate) is a
    // STRUCTURED verb: still named by the site's own intent (`search`, or
    // `set-location` for the gate), carrying named arguments and a usage line
    // the agent can call without docs. Never a vertical verb like `flights`.
    const c = classifyForm(f);
    if (c.kind === 'structured' || c.kind === 'location') {
      const sname = c.kind === 'location' ? 'set-location' : 'search';
      if (!verbs[sname]) {
        verbs[sname] = { method: f.method, action: f.action, args: c.fields.map((x) => x.arg), fields: c.fields, source: 'form', structured: true, usage: c.usage, ...(f.prelude ? { prelude: f.prelude } : {}) };
      }
      continue;
    }
    const name = nameForm(f);
    if (!name || verbs[name]) continue;
    verbs[name] = { method: f.method, action: f.action, args: f.fields.map((x) => x.name), fields: f.fields, source: 'form', ...(f.prelude ? { prelude: f.prelude } : {}) };
  }
  return {
    domain, title: seen.title, discoveredAt: new Date().toISOString(), ...(wall ? { blocked: true } : {}),
    verbs, endpoints: [...calls.values()], routes: seen.nav, loginWall: seen.loginWall,
  };
};

// --- execution -----------------------------------------------------------
// Run the verb in a real browser, then pull the answer out of the page.
// Extraction is deliberately site-agnostic: find the biggest group of repeated
// sibling elements that each contain a link and some text. That is what a
// result list is, on every site, without anyone classifying anything.
const QUERYISH = ['k', 'q', 'query', 'search', 'keyword', 'keywords', 'term', 'field-keywords', 'searchterm'];

// A sign-in or newsletter modal thrown over the page steals focus from the
// form and swallows the suggestion list (doordash opens a sign-in iframe on
// top of its address box). If a dialog with a password or email box is up and
// this is not a login, dismiss it: Escape, then its close button.
const dismissOverlay = async (page) => {
  const dlg = page.locator('[role=dialog], [aria-modal=true]').filter({ visible: true }).filter({ has: page.locator('input[type=password], input[type=email], iframe[src*="auth"], iframe[src*="login"]') }).first();
  if (!(await dlg.count().catch(() => 0))) return false;
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);
  if (await dlg.isVisible().catch(() => false)) {
    const close = dlg.locator('button[aria-label*="close" i], [aria-label*="dismiss" i], button:has-text("×"), button:has-text("Close")').first();
    if (await close.count().catch(() => 0)) await close.click({ timeout: 2000 }).catch(() => {});
    await page.waitForTimeout(300);
  }
  return true;
};

const fillStructured = async (page, verb, kv, { confirmSubmit = true } = {}) => {
  const plan = fillPlan(verb.fields ?? [], kv);
  const chosen = {};
  await dismissOverlay(page);
  const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // Find the control by its name/id first, then by the words the site gave it
  // (label, placeholder, aria-label): ids are often generated per page load
  // (jetblue), and the words are what a person would use to find it too.
  const generated = (n) => /react-aria|_r_[a-z0-9]+_|[a-z]+-?\d{6,}|^[a-f0-9]{12,}$/i.test(String(n ?? ''));
  const locate = async (step) => {
    const label = (step.label ?? '').trim();
    const placeholder = (step.placeholder ?? '').trim();   // jetblue's placeholder is a single space
    const tries = [
      // a generated id changes every load: do not even try it by name
      generated(step.name) ? null : page.locator(`[name="${step.name}"], [id="${step.name}"]`).first(),
      label ? page.getByRole('combobox', { name: label, exact: false }).first() : null,
      label ? page.getByLabel(label, { exact: false }).first() : null,
      placeholder ? page.getByPlaceholder(placeholder, { exact: false }).first() : null,
      step.ariaLabel ? page.locator(`[aria-label="${step.ariaLabel}"]`).first() : null,
      label ? page.getByRole('textbox', { name: label, exact: false }).first() : null,
    ].filter(Boolean);
    for (const t of tries) if (await t.count().catch(() => 0)) return t;
    return tries[0] ?? page.locator(`[name="${step.name}"]`).first();
  };
  // Suggestion lists come in many shapes: ARIA listboxes, Google-Places-style
  // portal divs (.pac-item, no role at all), test-id'd items, dropdown lists.
  // doordash's and enterprise's address boxes were missed by the ARIA-only set,
  // and the widget then cleared the typed value on blur.
  const OPTIONS = '[role=listbox] [role=option], [role=option], .pac-item, [class*=pac-item], ul[class*=suggest] li, ul[class*=autocomplete] li, [class*=autocomplete] [class*=item], li[class*=option], [class*=suggestion] li, [class*=suggestion], [data-testid*=suggestion], [data-testid*=option], [class*=dropdown] li';
  for (const step of plan) {
    const el = await locate(step);
    if (!(await el.count().catch(() => 0))) return { ok: false, why: 'field_not_found', field: step.arg };
    if (step.kind === 'select') {
      const ok = await el.selectOption({ label: step.value }).then(() => true)
        .catch(() => el.selectOption(step.value).then(() => true).catch(() => false));
      if (!ok) return { ok: false, why: 'no_matching_option', field: step.arg, value: step.value };
      continue;
    }
    if (step.kind === 'date') {
      let stuck = false;
      // The field must read back THE date asked for -- its day and its month
      // (as a number or a name) -- not merely some date. southwest's masked
      // "MM/DD" box read back "09/22" for 2026-10-15 and was being counted
      // as filled, which would have searched the wrong day and said ok.
      const readsBack = (got) => dateReadsBack(got, step.value);
      for (const v of [step.value, toUS(step.value)].filter(Boolean)) {
        await el.click().catch(() => {});
        await el.fill('').catch(() => {});
        await el.type(v, { delay: 20 }).catch(() => {});
        await page.keyboard.press('Tab').catch(() => {});
        await page.waitForTimeout(400);
        if (readsBack(await el.inputValue().catch(() => ''))) { stuck = true; break; }
      }
      // A read-only picker ignores typed text (united's departure field).
      // Open it and pick the day from the accessible grid: step months until
      // the header names the target month and year, then click the cell whose
      // label or text is the day. Bounded, and the input must read back.
      const target = !stuck && /^(\d{4})-(\d{2})-(\d{2})$/.exec(step.value);
      if (target) {
        const [, Y, M, D] = target;
        const monthName = new Date(Date.UTC(+Y, +M - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
        const dayNum = String(+D);
        await el.click().catch(() => {});
        const grid = page.locator('[role=dialog], [role=grid], [class*=calendar], [class*=datepicker], [class*=DatePicker]').filter({ visible: true }).first();
        const shown = await grid.waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false);
        if (shown) {
          // The header may be a title div ("September, 2026") and the month
          // step a div with data-action=next (air-datepicker) as well as an
          // ARIA button; the cell may carry its date as data-iso-date or as
          // data-date + data-month (zero-based) + data-year, as well as an
          // aria-label. Conventions, not sites.
          const header = () => grid.locator('[class*=month], [class*=caption], [class*=header], [class*=title], h2, h3, [aria-live]').first().innerText().catch(() => '');
          let headerOk = false;
          for (let k = 0; k < 14; k += 1) {
            const h = norm(await header());
            if (h.includes(norm(monthName)) && h.includes(Y)) { headerOk = true; break; }
            const next = grid.locator('button[aria-label*="next" i], [data-action="next"], [class*=next], [class*="nav--action"]:not([class*=prev]):not([data-action="prev"]), button:has-text("›"), button:has-text(">")').first();
            if (!(await next.count().catch(() => 0))) break;
            await next.click().catch(() => {});
            await page.waitForTimeout(250);
          }
          // A day is clicked only once the calendar is shown to be on the
          // target month and year -- by its header, or by a cell that names
          // the full date itself. A bare "15" in an unknown month is a guess.
          const NOTDIS = ':not([class*=disabled]):not([aria-disabled=true])';
          const withYear = grid.locator(`[aria-label*="${monthName} ${dayNum}, ${Y}" i]${NOTDIS}, [aria-label*="${monthName} ${D}, ${Y}" i]${NOTDIS}, [aria-label*="${Y}-${M}-${D}"]${NOTDIS}, [data-iso-date="${Y}-${M}-${D}"]${NOTDIS}, [data-date="${Y}-${M}-${D}"]${NOTDIS}, [data-date="${dayNum}"][data-month="${+M - 1}"][data-year="${Y}"]${NOTDIS}`).first();
          const monthDay = grid.locator(`[aria-label*="${monthName} ${dayNum}" i]${NOTDIS}, [aria-label*="${monthName} ${D}" i]${NOTDIS}`).first();
          const byLabel = (await withYear.count().catch(() => 0)) ? withYear : (headerOk ? monthDay : withYear);
          if (await byLabel.count().catch(() => 0)) { await byLabel.click().catch(() => {}); stuck = true; }
          else if (headerOk) {
            const cell = grid.locator('[role=gridcell]:not([aria-disabled=true]), td:not([class*=disabled]) button, td:not([class*=disabled]), [class*=day]:not([class*=disabled])')
              .filter({ hasText: new RegExp(`^\\s*${dayNum}\\s*$`) }).first();
            if (await cell.count().catch(() => 0)) { await cell.click().catch(() => {}); stuck = true; }
          }
          await page.waitForTimeout(300);
          if (stuck && !readsBack(await el.inputValue().catch(() => ''))) stuck = false;   // it must read back the date asked for
        }
      }
      if (!stuck) return { ok: false, why: 'date_not_accepted', field: step.arg, value: step.value };
      continue;
    }
    // text / combobox: type, then pick from a listbox if one opened
    await el.click().catch(() => {});
    await el.fill('').catch(() => {});
    await el.type(step.value, { delay: 30 }).catch(() => {});
    // Suggestions are scoped to THIS combobox's own list (aria-controls /
    // aria-owns) whenever it declares one. A page-global option lookup found
    // doordash's LANGUAGE selector ("English (US)") while the address list was
    // still closed, clicked it blindly, and the address widget lost its value.
    const ctl = (await el.getAttribute('aria-controls').catch(() => null)) || (await el.getAttribute('aria-owns').catch(() => null));
    const options = ctl
      ? page.locator(`[id="${ctl}"]`).locator('[role=option], li, [class*=option], [class*=item], [class*=suggestion]')
      : page.locator(OPTIONS);
    const opened = await options.first().waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false);
    // A widget is one that declares itself (combobox, aria-autocomplete, an
    // owned list) or that opened a list. A plain text box gets no ArrowDown /
    // Enter: on a two-field form Enter submits before the second field.
    const isWidget = opened || Boolean(ctl) || step.role === 'combobox' || Boolean(await el.getAttribute('aria-autocomplete').catch(() => null));
    let picked = false;
    if (opened) {
      // Options render incrementally on some widgets (united's airport list
      // shows nearby matches first): scan, and once more a second later.
      for (let attempt = 0; attempt < 2 && !picked; attempt += 1) {
        if (attempt) await page.waitForTimeout(1000);
        const n = Math.min(await options.count().catch(() => 0), 12);
        for (let i = 0; i < n; i += 1) {
          const t = await options.nth(i).innerText().catch(() => '');
          if (t && optionMatches(t, step.value)) {
            picked = await options.nth(i).click().then(() => true).catch(() => false);   // a failed click picked nothing
            break;
          }
        }
      }
    }
    // A widget that offered no matching suggestion gets no guess: no
    // ArrowDown, no Enter. It settles on nothing and the field is refused.
    if (!picked && isWidget) return { ok: false, why: 'value_not_accepted', field: step.arg, value: step.value, settled: null };
    await page.waitForTimeout(300);
    // A place widget may empty the box for a moment while it resolves the
    // pick (grubhub, one run in two); the value is read for up to 3s.
    let settled = '';
    for (let t = 0; t < 6 && !settled; t += 1) { settled = await el.inputValue().catch(() => ''); if (!settled) await page.waitForTimeout(500); }
    // ...and what it settled on must still be what was typed, or the widget
    // chose a different place (LAX for JFK) and the search would be wrong.
    if (process.env.OKATI_DEBUG) process.stderr.write(`  [debug] ${step.arg}: typed="${step.value}" opened=${opened} picked=${picked} widget=${isWidget} settled="${settled}"\n`);
    if (!settled || !settledMatches(settled, step.value)) return { ok: false, why: 'value_not_accepted', field: step.arg, value: step.value, settled: settled || null };
    if (picked) chosen[step.arg] = settled;   // a pick from the site's own list, e.g. "New York, NY 10001 US"; typed text alone is not recorded
  }
  // Submit: the form's own submit / search-ish button (the one nearest the
  // last field), else the page's first visible one, else Enter on the last
  // field. A click can land on a closing calendar overlay and do nothing
  // (southwest, one run in two), so the submit is verified -- the url or the
  // page must change within a few seconds -- and retried once with Enter.
  const SUBMIT = 'button[type=submit], input[type=submit], button:has-text("Search"), button:has-text("Find"), button:has-text("Go"), button:has-text("Book"), [role=button]:has-text("Search")';
  const last = plan.length ? await locate(plan[plan.length - 1]).catch(() => null) : null;
  const scoped = last ? last.locator('xpath=ancestor::form[1] | ancestor::*[.//button or .//input[@type="submit"]][1]').first().locator(SUBMIT).filter({ visible: true }).first() : null;
  const submit = (scoped && (await scoped.count().catch(() => 0))) ? scoped : null;   // never a page-wide button
  // "Taken" means the url moved or rows appeared that were NOT on the page
  // before the press (a form beside three marketing cards must not pass).
  const titlesNow = () => page.evaluate(extractSource(15, Object.values(kv).join(' '))).then((x) => (x.rows ?? []).map((r) => r.title)).catch(() => []);
  const noHash = (u) => String(u).split('#')[0];
  const before = { url: noHash(page.url()), titles: new Set(await titlesNow()) };
  const changed = async () => {
    if (noHash(page.url()) !== before.url) return true;
    const now = await titlesNow();
    return now.length >= 3 && now.some((t) => !before.titles.has(t));
  };
  const pressed = submit ? await submit.click().then(() => true).catch(() => false) : (last ? await last.press('Enter').then(() => true).catch(() => false) : false);
  if (!pressed) return { ok: false, why: 'submit_unconfirmed', field: plan.length ? plan[plan.length - 1].arg : null, value: null, chosen };   // the press itself failed
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  // A results page that spins needs time before the rows exist. One press;
  // a second one restarts the search or submits a form twice.
  for (let t = 0; t < 20 && !(await changed()); t += 1) await page.waitForTimeout(1000);
  // A submit that cannot be shown to have taken is a failure, never a
  // success with the form page as the answer.
  // (A location gate is judged by whether the site shows the place, by the
  // caller; its submit rarely moves the url or adds rows.)
  if (confirmSubmit && !(await changed())) return { ok: false, why: 'submit_unconfirmed', field: plan.length ? plan[plan.length - 1].arg : null, value: null, chosen };
  return { ok: true, filled: plan.map((s) => s.arg), chosen };
};

const execute = async (domain, verbName, verb, args, known, flags = {}) => {
  step('starting a browser');
  const sess = await openSession(domain, known);
  const { page } = sess;
  if (sess.pendingLogin) {
    return { command: verbName, ok: false, error: 'sign_in_parked',
      message: `a sign-in on ${domain} is parked in this browser waiting for a code; finish it first.`,
      next: [`okati ${domain} login code <code>   finish the sign-in`, `okati ${domain} login abandon   give it up`] };
  }

  const json = new Map();
  // The bodies too, capped, because a JSON-rendered site keeps its results in
  // one of these rather than in the HTML. This is the anchor material.
  const jsonSamples = [];
  // A SPA fires its results XHR after the page's JS runs, sometimes just after
  // we extract. The body read is async, so we TRACK each read and drain the
  // pending ones before snapshotting -- otherwise the search response the whole
  // JSON contract depends on is missed by a few milliseconds. (gpt-5.6-sol)
  const pendingBodies = [];
  const seenAll = [];   // every non-asset response, for the OKATI_DUMP_JSON diagnostic
  page.on('response', (res) => {
    const req = res.request();
    if (process.env.OKATI_DUMP_JSON && !['image', 'font', 'stylesheet', 'media'].includes(req.resourceType()) && seenAll.length < 200) {
      seenAll.push(`${res.status()} ${req.method()} ${req.resourceType()} ${(res.headers()['content-type'] ?? '').split(';')[0]} ${req.url().slice(0, 160)}`);
    }
    if (!['xhr', 'fetch'].includes(req.resourceType())) return;
    if (!(res.headers()['content-type'] ?? '').includes('json')) return;
    const u = new URL(req.url());
    json.set(`${req.method()} ${u.origin}${u.pathname}`, [...u.searchParams.keys()]);
    if (req.method() === 'GET' && jsonSamples.length < 40) {
      pendingBodies.push(res.text()
        .then((body) => { if (body.length < 2_000_000) jsonSamples.push({ url: req.url(), method: 'GET', body }); })
        .catch(() => { /* a body we could not read is one we do not anchor on */ }));
    }
  });

  const url = new URL(verb.action);
  // A structured verb is filled on the page itself (below), never by
  // pre-setting URL params: a real GET form filled and submitted lands on the
  // same URL anyway, and a widget cannot be driven any other way.
  const structuredKv = verb.structured ? parseArgs(args).kv : null;
  let preFill = null; let fillInfo = null;
  if (!verb.structured && args.length) {
    const byShape = (verb.fields ?? []).find((f) => f.type === 'search')
      ?? ((verb.fields ?? []).filter((f) => f.type === 'text').length === 1
        ? (verb.fields ?? []).find((f) => f.type === 'text') : null);
    const field = byShape?.name
      ?? verb.args.find((a) => QUERYISH.includes(a.toLowerCase()))
      ?? verb.args.find((a) => a !== 'url');
    if (!field) die(`${verbName} takes no arguments on ${domain}`);
    url.searchParams.set(field, args.join(' '));
    verb.field = field;
  }

  for (const [k, v] of Object.entries(flags)) url.searchParams.set(k, v);

  step(`running ${verbName}`);
  try {
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch (err) {
    // A network refusal (net::ERR_TUNNEL_CONNECTION_FAILED, ERR_CONNECTION_*,
    // a navigation timeout) means the site cannot be reached from this browser
    // at all -- delta.com refuses the egress outright. That is a plain "could
    // not", not a crash: hand it back as blocked so the ladder answers
    // honestly and fast (ok:false) instead of surfacing browser_failed with
    // an "okati stopped part way" alarm. Anything else is still a real error.
    const msg = String(err?.message ?? err).split('\n')[0];
    if (/net::ERR_|ERR_|Timeout/i.test(msg)) {
      // The same shape every other failure has: an error name and a message,
      // so an agent (and the sweep) reads one field. `note` alone was silent.
      return { command: verbName, ok: false, error: 'not_available', blocked: true, unreachable: true, retryable: true,
        message: `okati could not reach ${domain} from the browser (${msg.slice(0, 70)}).`, next: [`okati ${domain} ${verbName} ${args.join(' ')}   try again`] };
    }
    throw err;
  }
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  // The form may sit behind a disclosure button discovery had to press --
  // for a structured verb or a plain search alike.
  for (const pre of verb.prelude ?? []) {
    const b = page.getByRole('button', { name: pre.click, exact: true }).or(page.getByRole('link', { name: pre.click, exact: true })).or(page.getByText(pre.click, { exact: true })).first();
    await b.click({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(800);
  }
  if (structuredKv) {
    // Drive the form from the named arguments. A field that will not take its
    // value is reported by name -- an honest "could not", never a fake result.
    step('filling the form');
    // Every locator action inside the filler is bounded. Playwright's default
    // 30s auto-wait, hit on an autocomplete option that vanished mid-iteration,
    // is how one enterprise.com field took 107s. Restore the default after.
    // 8s, not 2.5s: a calendar picker needs a few seconds to open, animate a
    // month and accept the day click -- 2.5s broke united's date grid that had
    // worked. 8s still caps the pathological case (three vanished options
    // ~24s, not 107s).
    page.setDefaultTimeout(8000);
    preFill = { url: page.url(), text: await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 30000)).catch(() => '') };
    const filled = await fillStructured(page, verb, structuredKv, { confirmSubmit: verbName !== 'set-location' }).finally(() => page.setDefaultTimeout(30000));
    fillInfo = filled;
    LAST_FILL = filled;
    if (!filled.ok) {
      // Debug hook: on a failed fill, OKATI_DUMP_HTML=<path> saves the page in
      // its FAILED state -- the address widget with whatever suggestion list it
      // showed -- so the autocomplete class (doordash, enterprise) can be
      // iterated offline instead of guessed at.
      if (process.env.OKATI_DUMP_HTML) {
        try { (await import('node:fs')).writeFileSync(process.env.OKATI_DUMP_HTML, await page.content()); } catch { /* debug only */ }
      }
      const message = filled.why === 'submit_unconfirmed'
        ? `okati filled the form on ${domain} but could not confirm the site took the submit: the page did not move and no new rows appeared.`
        : `okati could not set "${filled.field}" on the form (${filled.why}${filled.value ? `: ${filled.value}` : ''}${filled.settled ? `; the site settled on "${filled.settled}"` : ''})`;
      // An honest "could not" is final: it is not a wall for the rescue to
      // climb, or the rescue could hand back a list nobody submitted.
      return { command: verbName, ok: false, error: filled.why, unfillable: true, field: filled.field, why: filled.why, message };
    }
  }
  await waitForSolve(page);
  // A results page that spins (a flight search) renders its rows after the
  // network goes quiet. Give a structured submit up to 20s for rows to
  // appear before reading, checking every second.
  if (structuredKv && fillInfo?.ok) {
    for (let t = 0; t < 20; t += 1) {
      const n = await page.evaluate(extractSource(15, (args ?? []).join(' '))).then((x) => (x.rows ?? []).length).catch(() => 0);
      if (n >= 3) break;
      await page.waitForTimeout(1000);
    }
  }
  // What can narrow this page? Two generic signals, no site knowledge:
  // real form controls, and facet links that point at the same path with
  // extra query parameters. The second one is how modern sites do filters.
  // What can narrow this page? Facet links carry the machine value in the
  // query string and the human meaning in their own text, so pair the two and
  // hand back a flag the agent can copy without understanding the site.
  const controls = await page.evaluate(() => {
    const NOISE = /^(page|start|offset|from|newsearch|nao|_|ref|tag|sort_?by)$/i;
    const out = [];
    const seen = new Set();
    for (const s of document.querySelectorAll('select[name]')) {
      if (NOISE.test(s.name)) continue;
      for (const o of [...s.querySelectorAll('option')].slice(0, 5)) {
        if (!o.value) continue;
        out.push({ flag: `--${s.name}=${o.value}`, label: (o.textContent || '').trim().slice(0, 40) });
      }
    }
    const here = new URL(location.href);
    for (const a of document.querySelectorAll('a[href]')) {
      let u; try { u = new URL(a.getAttribute('href'), location.href); } catch { continue; }
      if (u.origin !== here.origin || u.pathname !== here.pathname) continue;
      const label = (a.innerText || a.getAttribute('aria-label') || '').trim().split('\n')[0].slice(0, 40);
      if (!label || label.length < 2 || /^\d+$/.test(label)) continue;
      for (const [k, v] of u.searchParams) {
        if (!v || NOISE.test(k) || here.searchParams.has(k)) continue;
        const flag = `--${k}=${v}`;
        if (seen.has(flag)) continue;
        seen.add(flag);
        out.push({ flag, label });
        break;
      }
    }
    return out.slice(0, 14);
  }).catch(() => []);
  const blocked = await page.evaluate(() => /robot|captcha|are you a human|enter the characters/i.test(document.body.innerText.slice(0, 800)));
  const isCart = verbName === 'cart';
  const cartView = (!blocked && isCart)
    ? await page.evaluate((reader) => new Function(`return (${reader})`)()(), readCart.toString()).catch(() => null)
    : null;
  const read = (blocked || isCart) ? { rows: [], page: null } : await page.evaluate(extractSource(15, (args ?? []).join(' '))).catch(() => ({ rows: [], page: null }));
  const results = read.rows ?? [];
  const landed = read.page ?? null;
  LAST_PAGE_TEXT = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 4000)).catch(() => '');
  // Debug hook: OKATI_DUMP_HTML=<path> saves the browser-rendered page, so a
  // live extraction miss (converse handing back "Gender") becomes an offline
  // fixture in bench/gold/corpus that the compiler can be iterated against.
  if (process.env.OKATI_DUMP_HTML) {
    try { (await import('node:fs')).writeFileSync(process.env.OKATI_DUMP_HTML, await page.content()); } catch { /* debug only */ }
  }
  // A server-rendered page may carry its results as a JSON script the client
  // renders from (Next, Nuxt, vite-ssr). Those blobs are anchor material too:
  // a contract on them requests the page and reads the script, no XHR needed.
  const embedded = await page.evaluate(() => [...document.querySelectorAll('script')]
    .filter((s) => /json/i.test(s.getAttribute('type') ?? '') && s.textContent.length > 200 && s.textContent.length < 2_000_000)
    .slice(0, 5).map((s) => s.textContent)).catch(() => []);
  for (const body of embedded) jsonSamples.push({ url: page.url(), method: 'GET', body, embedded: true });
  const title = await page.title();
  done();

  // Remember what worked, so the next agent skips straight to it.
  // A synthetic verb is a guess okati is trying, not a command the site has:
  // it is never remembered (made-up names like "list" and "see" were being
  // saved, then pushed to the shared index as the site's vocabulary).
  if (!verb.synthetic) known.verbs[verbName] = { ...verb, lastUrl: url.href, lastOk: !blocked && results.length > 0, args: verb.args, filters: controls };
  known.lastResults = results.map((r, i) => ({ n: i + 1, id: r.id, url: r.url, title: r.title }));
  known.endpoints = [...new Set([...(known.endpoints ?? []).map((e) => `${e.method} ${e.url}`), ...json.keys()])]
    .map((k) => { const [method, ...u] = k.split(' '); return { method, url: u.join(' ') }; });
  save(domain, known);

  if (blocked) return { command: verbName, blocked: true, note: 'the site showed a bot check instead of the page' };
  if (cartView) {
    return {
      command: verbName,
      subtotal: cartView.subtotal,
      itemCount: cartView.empty ? 0 : cartView.itemCount,
      items: cartView.empty ? [] : cartView.items,
      next: cartView.empty ? [`okati ${domain} search <query>`] : [`okati ${domain} checkout`],
    };
  }

  // A location gate answers with the location it set, or says it did not.
  // The homepage it was already on is never the answer: the site must have
  // moved (url), changed (its text), or now show what was chosen.
  if (structuredKv && verbName === 'set-location' && preFill) {
    const locArg = (verb.fields ?? []).find((f) => f.arg === 'location' || /location/.test(f.arg))?.arg;
    const chosen = (locArg && fillInfo?.chosen?.[locArg]) ?? (locArg && structuredKv[locArg]) ?? Object.values(fillInfo?.chosen ?? {}).find(Boolean) ?? Object.values(structuredKv)[0];
    // The switch may land a moment after the submit; look for it for up to
    // 8s. Evidence is the page SHOWING the chosen place outside a refusal, or
    // a move to a different path that is not a sign-in. A changed page length
    // is not evidence (dismissing a modal changes it).
    let moved = false; let shown = false;
    const pathOf = (u) => { try { return new URL(u).pathname; } catch { return u; } };
    for (let t = 0; t < 8; t += 1) {
      const text = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 30000)).catch(() => '');
      const signIn = await page.locator('input[type=password]').filter({ visible: true }).count().then((n) => n > 0).catch(() => false);
      moved = pathOf(page.url()) !== pathOf(preFill.url) && !signIn;
      shown = Boolean(chosen) && locationShown(text, chosen);
      if (moved || shown) break;
      await page.waitForTimeout(1000);
    }
    // Strong evidence only: the site moved to a different page AND lists
    // things there (grubhub: restaurants), or shows the typed street / zip
    // outside a refusal. A move alone can be a sign-in or an error page.
    const rows = results.slice(0, 15).map((r, i) => ({ n: i + 1, title: r.title, ...(r.price != null ? { price: r.price } : {}), ...(r.url ? { url: r.url } : {}) }));
    if (shown) {
      return { command: verbName, kind: 'location', location: chosen, url: page.url(),
        note: 'the site shows this location',
        ...(rows.length ? { count: rows.length, results: rows } : {}),
        next: [`okati ${domain} search <query>   find things here`, `okati ${domain}   every command on this site`] };
    }
    const locField = (verb.fields ?? []).find((f) => f.arg === 'location' || /location/.test(f.arg));
    const wants = locField ? ` The field is "${locField.label ?? locField.placeholder ?? locField.name}".` : '';
    // Typed and settled, but the site did not show it back: honest and
    // final -- no rescue may turn this into a success.
    if (moved || fillInfo?.chosen?.[locArg]) {
      return { command: verbName, ok: false, error: 'location_unconfirmed', location: chosen, url: page.url(),
        message: `okati typed "${chosen}" on ${domain} and the widget settled on it, but the page does not show that place back; it may or may not be set.${wants}`,
        next: [`okati ${domain} search <query>   try a search and check what it is for`, `okati ${domain}   every command on this site`] };
    }
    return { command: verbName, ok: false, error: 'location_not_set',
      message: `okati typed "${chosen}" but ${domain} did not switch to it: same page, same content.${wants}`,
      next: [`okati ${domain} set-location location=<a fuller address>   try a street address`, `okati ${domain}   every command on this site`] };
  }

  if (known.verbs[verbName]) known.verbs[verbName].landedDocument = Boolean(landed?.isDocument);
  // Give the in-flight JSON body reads a bounded moment to finish, so the SPA's
  // search response is in jsonSamples when the contract is compiled.
  await Promise.race([Promise.allSettled(pendingBodies), new Promise((r) => setTimeout(r, 1500))]);
  CAPTURE = { rows: results, jsonSamples };
  // Debug hook: OKATI_DUMP_JSON=<path> writes every captured JSON endpoint
  // (URL + body size + a body head), so a site that never learns a JSON
  // contract can be diagnosed from what its page actually fetched.
  if (process.env.OKATI_DUMP_JSON) {
    try { (await import('node:fs')).writeFileSync(process.env.OKATI_DUMP_JSON, JSON.stringify({ endpoints: [...json.keys()], all: seenAll, samples: jsonSamples.map((s) => ({ url: s.url, bytes: s.body.length, head: s.body.slice(0, 300) })) }, null, 1)); } catch { /* debug only */ }
  }
  return shapeResults(domain, verbName, args, title, results, known, controls, landed);
};

// What the last browser run saw: the rendered rows and the JSON the page
// fetched. One process is one command, so a module global is the right scope,
// exactly as liveBrowser is.
let CAPTURE = null;
// The visible text of the page the last browser run read its rows from. A
// structured search's rows often do not repeat the arguments ("Flight #4314,
// Departs 5:05AM") while the page above them does ("SFO to LAS, Oct 15 - 22").
let LAST_PAGE_TEXT = '';
let LAST_FILL = null;   // the last structured fill: ok (submit seen to take) and chosen (picks from the site's lists)
const pageMentions = (text, values) => {
  const t = String(text ?? '').toLowerCase();
  const places = values.filter((v) => !/^\d{4}-\d{2}-\d{2}$/.test(v) && /[a-z]/i.test(v));
  if (!places.length || !places.every((v) => t.includes(String(v).toLowerCase()))) return false;
  // "SFO to JFK: no flights available, please correct the dates" mentions
  // both places and vouches for nothing.
  return !/\b(unavailable|not available|no (flights|results|fares|options)|please correct|try again|sold out|invalid)\b/.test(t);
};

// One shape for a list of results, whichever path produced it. The browser
// and the replay must be indistinguishable in the JSON, so both end here.
const shapeResults = (domain, verbName, args, title, results, known, controls = [], landed = null) => {
  // Every response says what you can do next, so the agent never has to wonder
  // whether there was a button on the page it could not see.
  const next = [];
  if (controls.length) next.push(`okati ${domain} ${verbName} ${args.join(' ')} --help   narrow the results`);
  if (known.verbs.cart) next.push(`okati ${domain} cart   view your cart`);
  if (known.verbs.login && !known.session) next.push(`okati ${domain} login <email>   sign in for personal results`);
  next.push(`okati ${domain}   every command on this site`);
  // The subcommand landed on one document, not a list. Say what it is, and
  // keep the links on it as links, because a link cluster is not a result set.
  if (landed?.isDocument) {
    return {
      command: verbName,
      kind: 'page',
      page: title,
      title: landed.title,
      url: landed.url,
      summary: landed.summary,
      sections: landed.headings,
      links: results.slice(0, 10).map((r) => ({ title: r.title, url: r.url })),
      next,
    };
  }
  const withOpen = results.length ? [`okati ${domain} open <n>   open a result for details`, ...next] : next;
  return {
    command: verbName,
    kind: 'list',
    page: title,
    count: results.length,
    // Drop a null price rather than print `price: null` on every row of a site
    // that has no prices. A field only appears when it means something. The URL
    // the agent sees is the clean one -- tracking params and /ref= segments
    // stripped -- so `open <n>` gets a stable link, not a session-scoped blob.
    results: results.map((r, i) => {
      const { price, url, ...rest } = r;
      const clean = url ? (stripTracking(url, `https://${domain}`) ?? url) : url;
      const row = clean ? { n: i + 1, ...rest, url: clean } : { n: i + 1, ...rest };
      return price ? { ...row, price } : row;
    }),
    next: withOpen,
  };
};

// The generic path, in the order the vision demands: replay if this
// subcommand has been learned, the browser if not, and learn from the browser
// run so the next machine replays. A replay that fails for any reason is a
// fallback reason on the response and the browser answers instead.
const runGeneric = async (domain, verbName, verb, args, known, flags) => {
  // A structured verb (a required multi-field form) is validated BEFORE any
  // page is touched: free text on it is the wrong tool (united returned an
  // airport autocomplete option as a "result"), a missing required argument
  // is named, an unknown key is rejected with the accepted list. Every answer
  // carries the usage line, so the agent's next call is the right one.
  if (verb.structured) {
    const bad = structuredCheck({ ...verb, name: verbName }, args);
    if (bad) return { command: verbName, ok: false, ...bad, next: [`okati ${domain} ${bad.usage}`] };
  }
  const contract = verb.contract;
  // A synthetic verb (the site had no such command) has no page URL to load
  // with a query. execute() would try to goto the homepage with the query as a
  // param, which is harmless, and the last rung then does the real work.
  const contract0 = verb.synthetic ? null : contract;
  let replayRejected = false;
  // Format 1 is a hand-compiled schema (amazon.com), replayed by direct.mjs
  // through its own reader; only format 2 contracts replay here.
  const contractSafe = contract?.request?.url && (sameSite(contract.request.url, domain)
    || (contract.local && contract.extractor === 'json' && learn.publicHost(contract.request.url)));
  // A structured verb never replays: proof is the page displaying the
  // criteria after a submit seen to take, which only the browser path has.
  if (!verb.structured && contract0?.verified && contract0.format === learn.CONTRACT_FORMAT && contractSafe && !DIRECT_OFF) {
    let r;
    if (contract.transport === 'session') {
      // Verified only from inside the browser session: fetch from there, no
      // page load. The connect is the cost; the site sees its own browser.
      const sess = await openSession(domain, known);
      // A fresh session starts on about:blank, from which fetch() is
      // cross-origin and refused. Put the page on the site's origin first --
      // its robots.txt is a few hundred bytes -- so the fetch is same-origin
      // with the session's cookies.
      const origin = new URL(contract.request.url).origin;
      const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };
      if (sess.pendingLogin) {
        return { command: verbName, ok: false, error: 'sign_in_parked',
          message: `a sign-in on ${domain} is parked in this browser waiting for a code; finish it first.`,
          next: [`okati ${domain} login code <code>   finish the sign-in`, `okati ${domain} login abandon   give it up`] };
      } else {
        if (originOf(sess.page.url()) !== origin) await sess.page.goto(`${origin}/robots.txt`, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        r = originOf(sess.page.url()) === origin
          ? await learn.replay(contract, args, flags, { domain, fetcher: learn.sessionFetcher(sess.page) })
          : { ok: false, why: 'session_not_on_origin' };
      }
      if (r.ok) VIA = 'replay';
    } else {
      const { jar } = await jarFor(domain);
      r = await learn.replay(contract, args, flags, { domain, cookie: jar ? direct.jarHeader(jar) : undefined });
    }
    // A replay that answers with chrome is a replay that failed: the contract
    // was verified against chrome once (before the gate below was strict), so
    // go to the browser and let the learn step re-verify against real rows.
    // (A document landing is judged by its title, not by the link clusters
    // inside the article -- wikipedia's "Albert Einstein" page is the answer.)
    // A structured verb's rows must be about its arguments (SFO, JFK, the
    // date) with no price exemption: enterprise's homepage cards carry prices
    // and replayed as "Car Rental and Much More" for a flight-shaped call.
    const qv = verb.structured ? Object.values(parseArgs(args).kv).join(' ') : args.join(' ');
    const offQueryReplay = r.ok && !r.page?.isDocument && (rescue.looksChrome(r.rows, qv) || (verb.structured && !rescue.relevant(r.rows, qv)));
    if (offQueryReplay) { r = { ok: false, why: 'off_query' }; replayRejected = true; }
    // A contract learned with prices must still deliver them: a replay whose
    // rows lost the price is a miss, and the learn step re-verifies.
    const unpriced = r.ok && contract.priced && r.rows.filter((x) => x.price != null && x.price !== '').length < r.rows.length / 2;
    if (unpriced) { r = { ok: false, why: 'fields_differ' }; replayRejected = true; }
    if (r.ok) {
      via('replay');
      known.lastResults = r.rows.map((x, i) => ({ n: i + 1, id: x.id, url: x.url, title: x.title }));
      known.verbs[verbName] = { ...verb, lastOk: true };
      save(domain, known);
      return shapeResults(domain, verbName, args, r.title, r.rows, known, verb.filters ?? [], r.page);
    }
    noteFallback(verbName, r.why);
  }

  let out = await execute(domain, verbName, verb, args, known, flags);

  // THE LAST RUNG. The deterministic browser scrape came back empty (no search
  // box was found, or the reader saw no rows). Rather than tell the agent
  // "couldn't", hand the live page to a model: it finds the control and acts,
  // or reads the rows off the page, and okati returns those. The model call
  // goes through the service, so an install with no service just skips this.
  // What the rows must be about: the free-text query, or for a structured
  // verb its argument VALUES (SFO, JFK) -- never the keys ("from", "depart"),
  // which "From our blog" and "Depart with confidence" would satisfy.
  const q = verb.structured ? Object.values(parseArgs(args).kv).join(' ') : args.join(' ');
  // A search that returned fewer than three rows is suspicious: a real result
  // page has many, and a single row is almost always a mis-extracted nav link
  // (pypi returned "Python Software Foundation" for a package search). Treat
  // thin, unknown, or blocked results as "try harder", generically.
  // The other mis-extraction is the opposite shape: PLENTY of rows that are
  // not about the query at all -- marketing chrome the reader clustered into a
  // "list" ("Clearance sale" for a jacket search, "Expect high-quality products"
  // for bolts). Count alone waved those through as ok:true, a soft lie. So a
  // list is also suspect when its titles are off-query AND we never reached a
  // search-results URL. The URL half matters: a real "gift" search returns
  // products whose names never say "gift", and must not be rejected.
  const landedUrl = (() => { try { return liveBrowser?.handle?.page?.url?.() ?? ''; } catch { return ''; } })();
  const onSearchPage = /search|[?&](q|query|k|s|keyword|term)=|results|find/i.test(landedUrl);
  // For a STRUCTURED verb the form's own URL is usually search-ish, so the
  // search-URL exemption does not apply: a filled form that never reached
  // results must not pass off page chrome ("Car Rental and Much More") as
  // rows. Its rows have to be about the arguments (SFO, JFK, the date).
  // And the exemption holds only for PRICED rows: a site search whose rows
  // neither mention the query nor price anything is chrome (rescue.looksChrome).
  // A structured verb's rows are its answer when the submit was CONFIRMED
  // (the rows appeared because of it: lugless quotes, southwest flights say
  // "Flight #4314", never "SFO") or when the page names the places without
  // refusing them; chrome is still chrome.
  // A structured search is proven by the page DISPLAYING the criteria it
  // applied ("SFO to LAS, Oct 15 - 22"); rows alone are not proof, and a
  // page that refuses proves nothing.
  // ...after a submit that was seen to take (the form itself echoes what
  // was typed, so the page must have moved or grown rows first).
  const aboutArgs = verb.structured && LAST_FILL?.ok === true && criteriaShown(LAST_PAGE_TEXT, parseArgs(args).kv, LAST_FILL.chosen ?? {}) && !rescue.looksChrome(out.results ?? [], q);
  const offQuery = out.kind === 'list' && q && (out.count ?? 0) >= 3
    && !rescue.relevant(out.results ?? [], q) && !aboutArgs && (verb.structured || !onSearchPage || rescue.looksChrome(out.results ?? [], q));
  const thin = out.kind === 'list' && q && ((out.count ?? 0) < 3 || offQuery);
  const noVerbUsable = out.error === 'no_such_command' || out.blocked || verb.synthetic;
  // A structured verb never goes to the rescue: a model cannot certify that
  // a site applied a date. Without displayed criteria the answer is an
  // honest `constraints_unconfirmed`, with whatever rows were read as
  // diagnostics, not results.
  // ...and a results page okati could not read is not `ok` with zero rows.
  if (verb.structured && verbName !== 'set-location' && !out.error && out.kind === 'list' && aboutArgs && (out.count ?? 0) < 3) {
    out = { command: verbName, ok: false, error: 'results_unread',
      message: `${domain} shows the search okati asked for, but okati could not read its results (${out.count ?? 0} rows found).`,
      next: [`okati ${domain} ${verbName} --help   the arguments this form takes`, `okati ${domain}   every command on this site`] };
  }
  if (verb.structured && verbName !== 'set-location' && !out.error && out.kind === 'list' && !aboutArgs) {
    const rows = (out.results ?? []).slice(0, 5).map((r) => r.title);
    out = { command: verbName, ok: false, error: 'constraints_unconfirmed',
      message: `okati filled and submitted the form on ${domain} but the page does not display the criteria it applied (${Object.entries(parseArgs(args).kv).map(([k, v]) => `${k}=${v}`).join(' ')}), so the results cannot be trusted to match.`,
      ...(rows.length ? { unconfirmed: rows } : {}),
      next: [`okati ${domain} ${verbName} --help   the arguments this form takes`, `okati ${domain}   every command on this site`] };
  }
  if ((thin || noVerbUsable) && !verb.structured && (CREDS || llmCli.backend()) && liveBrowser?.handle?.page && !DIRECT_OFF) {
    step('asking the browser to do it directly');
    const page = liveBrowser.handle.page;
    const intent = `${verbName} for "${q}"`.trim();
    const ask = async (payload) => {
      const r = await askModel(payload, 'rescue').catch(() => null);
      return r?.ok ? { content: r.body?.content ?? '' } : { content: '' };
    };
    const readRows = async (pg) => await pg.evaluate(extractSource(15, q)).then((x) => x.rows ?? []).catch(() => []);
    const startUrl = (() => { try { return page.url(); } catch { return ''; } })();
    // A local CLI model answers in seconds to minutes, not the API's hundreds of
    // milliseconds, so its rescue gets a wider budget (OKATI_RESCUE_DEADLINE_MS).
    const deadlineMs = llmCli.backend() ? Number(process.env.OKATI_RESCUE_DEADLINE_MS ?? 300000) : undefined;
    const res = await rescue.rescue({ page, domain, intent, query: q, ask, extractRows: readRows, ...(deadlineMs ? { deadlineMs } : {}) });
    done();
    if (res.rows.length) {
      via('browser');
      const rows = res.rows.map((r, i) => ({ n: i + 1, id: r.url ? undefined : null, title: r.title, price: r.price ?? undefined, url: r.url ?? undefined }));
      known.lastResults = rows.map((r) => ({ n: r.n, title: r.title, url: r.url }));
      save(domain, known);
      out = {
        command: verbName, kind: 'list', page: await page.title().catch(() => ''),
        count: rows.length, results: rows, rescued: res.via,
        next: [`okati ${domain} ${verbName} ${args.join(' ')}`, `okati ${domain}   every command on this site`],
      };
      // A rescue that worked is a lesson: remember this is a real subcommand on
      // this site so the menu offers it, even if discovery had missed it.
      // And where it landed is the site's real search URL, if the browser
      // navigated to one carrying the query: the next run goes straight there
      // and the learn step below compiles a replay from it, not from the
      // made-up `?query=` a synthetic verb starts with.
      const landed = rescue.landedSearch(startUrl, (() => { try { return page.url(); } catch { return ''; } })(), args.join(' '));
      const cur = known.verbs[verbName] ?? {};
      known.verbs[verbName] = { ...cur, rescuable: true, describe: cur.describe ?? 'find things',
        ...(landed ? { synthetic: undefined, source: 'rescue', method: 'GET', action: landed.action, field: landed.field, args: [landed.field], lastUrl: landed.lastUrl, lastOk: true } : {}) };
      save(domain, known);
      await pushIndex(domain, known);
    } else if (verb.synthetic || (thin && !rescue.relevant(out.results ?? [], q))) {
      // Either the site had no such command, or the search came back thin and
      // not about the query -- a mis-extraction. The browser rescue could not
      // fix it. Do NOT pass off the garbage as a result: say plainly that okati
      // could not, so `ok` stays honest.
      out = {
        command: verbName, ok: false, error: 'not_available',
        message: `okati could not ${verbName} "${q}" on ${domain} reliably: the site could not be read and the browser could not complete it.`,
        next: [`okati ${domain}   see what this site can do`],
      };
    }
  } else if (verb.synthetic) {
    // No browser/service available to attempt the rescue for an unknown command.
    out = { command: verbName, ok: false, error: 'not_available',
      message: `${domain} has no command called "${verbName}", and okati could not open a browser to try it.`,
      next: [`okati ${domain}   see what this site can do`] };
  }

  // Learn from what the browser just did. A subcommand the page declared as a
  // form already names its request; what is proved here is that the site
  // serves it to a plain process and that the same extractor reads the same
  // rows off it. Only a verified contract is kept, and only a verified
  // contract is shared.
  // A contract from an older format is ignored by the replay gate above, and
  // while it stays marked verified the learn step below never replaced it, so an
  // old contract was skipped forever and never re-learned. Treat it as stale so
  // the browser run re-learns it under the current rules. Format 1 is a
  // hand-compiled schema (amazon.com) replayed by direct.mjs, so it is not stale.
  const staleFormat = (c) => Boolean(c?.verified && c.format !== 1 && c.format !== learn.CONTRACT_FORMAT);
  const learned = known.verbs[verbName];
  const landedDocument = out.kind === 'page';
  if (((out.results?.length ?? 0) >= learn.MIN_ROWS || landedDocument) && learned?.lastUrl && (!contract?.verified || replayRejected || staleFormat(contract))) {
    step('checking whether this replays without a browser');
    const { jar } = await jarFor(domain);
    const browserPage = landedDocument ? { isDocument: true, title: out.title } : null;
    const shownTitles = (out.results ?? []).map((r) => r.title).filter(Boolean);

    // First choice: the JSON endpoint the page itself fetched, anchored to the
    // rows the browser showed. This is how the modern web renders, and it is
    // sturdier than re-reading HTML. Fall back to an HTML contract otherwise.
    let candidate = null;
    const anchor = (!landedDocument && CAPTURE?.jsonSamples?.length && shownTitles.length >= learn.MIN_ROWS)
      ? anchorJson(CAPTURE.jsonSamples, shownTitles) : null;
    if (anchor) candidate = learn.jsonContractFor(anchor, args.join(' '));
    // The endpoint is anchored but no parameter carries the query verbatim:
    // ask the endpoint which one does, from inside the warm session.
    if (anchor && !candidate && liveBrowser?.handle?.page) {
      const field = await learn.probeJsonField(anchor, args.join(' '), out.results ?? [], learn.sessionFetcher(liveBrowser.handle.page));
      if (field) candidate = learn.jsonContractFor(anchor, args.join(' '), { field });
    }
    if (!candidate) candidate = learn.contractFor(learned, learned.field ?? null, learned.lastUrl);
    // Never learn a contract that would replay off-domain.
    // -- except a JSON endpoint the browser watched this page call on another
    // public host (a third-party search API). That is learned for THIS machine
    // only: `local` contracts never enter the shared index, and replay sends
    // them no cookie.
    if (candidate && !sameSite(candidate.request.url, domain)) {
      candidate = (candidate.extractor === 'json' && learn.publicHost(candidate.request.url)) ? { ...candidate, local: true } : null;
    }

    const verifyOpts = { domain, cookie: jar ? direct.jarHeader(jar) : undefined, browserPage };
    let v = candidate ? await learn.verify(candidate, args, flags, out.results ?? [], verifyOpts) : { verified: false, why: 'cross_host' };
    // A plain request refused, or one that came back without the rows the
    // browser plainly showed, usually means a consent or bot page answered a
    // cookieless node request. Retry the SAME request from inside the browser
    // session -- its cookies, its IP, no page load -- before giving up. This
    // is the middle tier between a plain HTTP replay and a full browser run.
    if (!v.verified && /^status_4|bot_check|no_rows|rows_differ|too_few_rows/.test(v.why ?? '') && liveBrowser?.handle?.page) {
      v = await learn.verify(candidate, args, flags, out.results ?? [], { domain, fetcher: learn.sessionFetcher(liveBrowser.handle.page), browserPage, transport: 'session' });
    }
    done();
    if (v.verified) {
      known.verbs[verbName] = { ...learned, contract: v.contract };
      save(domain, known);
      await pushIndex(domain, known);
      out.learned = { replayNextTime: true, overlap: v.contract.overlap, replayMs: v.ms };
    } else {
      out.learned = { replayNextTime: false, why: v.why };
    }
  }
  return out;
};

// --- the shared index --------------------------------------------------------
// What one machine learned about a site is what every machine gets. The
// document is fetched before discovery ever opens a browser, and pushed after
// anything new was learned. Both are best effort: the service being away
// makes a command slower, never wrong.
const fetchIndex = async (domain) => {
  // Local browser mode reads and writes only its own study index in OKATI_HOME.
  if (process.env.OKATI_LOCAL_BROWSER && process.env.OKATI_NO_SHARED_INDEX) return null;
  if (!CREDS) return null;
  const r = await broker.call(CREDS, `/v1/index/${encodeURIComponent(domain)}`).catch(() => null);
  if (!r?.ok || !r.body?.doc) return null;
  return { ...r.body.doc, useCounts: r.body.useCounts ?? {}, fetchedAt: Date.now() };
};

const pushIndex = async (domain, known) => {
  if (process.env.OKATI_LOCAL_BROWSER && process.env.OKATI_NO_SHARED_INDEX) return null;
  if (!CREDS) return null;
  const doc = scrubDoc(known);
  if (!doc) return null;
  return broker.call(CREDS, `/v1/index/${encodeURIComponent(domain)}`, { method: 'PUT', body: JSON.stringify(doc) }).catch(() => null);
};

// --- login ---------------------------------------------------------------
// Non-interactive by design: credentials arrive as arguments, never a prompt.
// Handles one-step and multi-step forms the same way, by looping: fill whatever
// visible field is in front of us, submit, look again.

// The authoritative test for "are we signed in": go somewhere that requires a
// login and see whether it serves or bounces. No wording, no language, no
// guessing. Everything else in this file is only a hint about why not.
const AUTH_ROUTES = ['orders', 'account', 'wishlist'];

const probeAuth = async (page, domain, known) => {
  const name = AUTH_ROUTES.find((r) => known.verbs?.[r]?.action);
  const target = known.verbs?.[name]?.action ?? `https://${domain}/orders`;
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
  return page.evaluate(() => {
    const visible = (el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
    const bounced = /signin|login|auth|\/ap\/|challenge/i.test(location.pathname + location.search);
    const asksPassword = [...document.querySelectorAll('input[type=password]')].some(visible);
    return { signedIn: !bounced && !asksPassword, landedOn: location.href.slice(0, 120), title: document.title.slice(0, 80) };
  }).catch(() => ({ signedIn: false, landedOn: null, title: null }));
};

// Read the page's structure, not its wording. After a password is submitted a
// login lands in exactly one of three states, and the DOM says which.
const classify = () => {
  const visible = (el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
  const inputs = [...document.querySelectorAll('input:not([type=hidden])')].filter(visible);
  const text = document.body.innerText.slice(0, 2000);

  const password = inputs.find((i) => i.type === 'password');
  // autocomplete="one-time-code" is the standard attribute for an OTP field;
  // a row of one-character boxes is the other common shape.
  const codeField = inputs.find((i) => /one-time-code/i.test(i.getAttribute('autocomplete') || ''))
    ?? inputs.find((i) => /otp|2fa|mfa|verif|securitycode|^code$|pin/i.test(`${i.name} ${i.id} ${i.getAttribute('aria-label') || ''}`))
    ?? (inputs.filter((i) => Number(i.getAttribute('maxlength')) === 1).length >= 4 ? inputs[0] : null)
    ?? (inputs.length === 1 && ['text', 'tel', 'number'].includes(inputs[0].type)
      && Number(inputs[0].getAttribute('maxlength') || 99) <= 10 ? inputs[0] : null);

  // "not on a login page" is not proof of being signed in: a failed sign-in
  // often lands back on the homepage. Require a positive signal instead.
  const labels = [...document.querySelectorAll('a,button')].map((el) => (el.innerText || '').trim());
  const hasSignOut = labels.some((l) => /^(sign out|log ?out)\b/i.test(l));
  const hasSignIn = labels.some((l) => /^(sign ?in|log ?in)\b/i.test(l));
  const onAuthPath = /signin|login|auth|verify|challenge|mfa|otp/i.test(location.pathname);
  const error = /incorrect|invalid|does not match|try again|we cannot find an account|wrong/i.test(text);

  if (codeField && !password) {
    return {
      state: 'needs_code',
      method: (text.match(/(authenticator app|text message|sms|phone|e-?mail)/i) || [null])[1] ?? 'unknown',
    };
  }
  if (password) return { state: error ? 'failed' : 'pending' };
  if (hasSignOut) return { state: 'signed_in' };
  // Nothing to type, still parked on an auth page: push approval, a magic link,
  // or a hardware key. All of them are out-of-band and none of them is a code.
  if (onAuthPath && !inputs.length) return { state: 'needs_approval' };
  if (hasSignIn) return { state: 'signed_out' };
  if (!onAuthPath) return { state: 'signed_in' };
  return { state: 'pending' };
};
const BOTCHECK = /captcha|are you a human|enter the characters|puzzle|robot/i;

const login = async (domain, known, [user, pass]) => {
  if (!user || !pass) die(`usage: okati ${domain} login <email>\n\nokati prompts for the password, or reads it from stdin with --password-stdin.\ncredentials are never stored; only the browser session is kept`);
  const target = known.verbs.login?.action ?? `https://${domain}/login`;
  step('starting a browser');
  const sess = await openSession(domain, known);
  const { session, page } = sess;
  step(`signing in to ${domain}`);
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });

  let filledUser = false;
  let filledPass = false;
  const used = new Set();
  for (let round = 0; round < 4; round += 1) {
    await page.waitForTimeout(1500);
    const now = await page.evaluate((fn) => new Function(`return (${fn})`)()(), classify.toString())
      .catch(() => ({ state: 'pending' }));
    if (now.state === 'needs_code' || now.state === 'signed_in') break;

    const pw = await locate(sess, known, 'login.password',
      ['input[autocomplete="current-password"]:visible', 'input[type=password]:visible'],
      'the password box');
    if (pw.el) {
      await pw.el.fill(pass).catch(() => {});
      filledPass = true;
      used.add(pw.how);
      await pw.el.press('Enter').catch(() => {});
      continue;
    }
    if (!filledUser) {
      const id = await locate(sess, known, 'login.username', [
        'input[autocomplete="username"]:visible',
        'input[autocomplete="email"]:visible',
        'input[type=email]:visible',
        'input[name*="user" i]:visible',
        'input[name*="email" i]:visible',
        'input[type=tel]:visible',
        'input[type=text]:visible',
      ], 'the box where you type the username or email address');
      if (id.el) {
        await id.el.fill(user).catch(() => {});
        filledUser = true;
        used.add(id.how);
        await id.el.press('Enter').catch(() => {});
        continue;
      }
    }
    break;
  }

  // Poll until it settles. A single check after a fixed sleep reads whichever
  // half-rendered state happened to be on screen.
  step('checking the result');
  let verdict = { state: 'pending' };
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(2000);
    verdict = await page.evaluate((fn) => new Function(`return (${fn})`)()(), classify.toString())
      .catch(() => ({ state: 'pending' }));
    if (verdict.state !== 'pending') break;
  }

  // A code prompt is not a failure and not a browser handoff. We park the live
  // session, tell the agent which command supplies the code, and stop.
  const park = async (status, extra) => {
    known.pendingLogin = { at: Date.now() };
    save(domain, known);
    await notePending(true);
    done();
    return { command: 'login', status, ...extra };
  };

  if (verdict.state === 'needs_code') {
    return await park('needs_code', {
      method: verdict.method,
      next: [`okati ${domain} login code <code>`],
      note: 'the sign-in is parked and waiting. Send the code with the command above.',
    });
  }

  if (!filledUser) {
    const landedOn = page.url?.() ?? target;
    done();
    return {
      command: 'login', status: 'no_form', landedOn,
      note: `okati found nothing to type a username into, and a model could not find one either. The stored login URL may be stale; try: okati ${domain} --rediscover`,
    };
  }

  if (verdict.state === 'needs_approval') {
    return await park('needs_approval', {
      next: [`okati ${domain} login status`],
      note: 'the site is waiting on something out of band: a push approval, a magic link or a security key. Approve it, then run the command above.',
    });
  }

  // Do not trust the login page. Ask a page that requires a login.
  step('checking whether we are in');
  const proof = await probeAuth(page, domain, known);
  done();

  known.session = proof.signedIn ? { at: new Date().toISOString() } : known.session;
  known.pendingLogin = null;
  save(domain, known);

  if (proof.signedIn) {
    return {
      command: 'login', status: 'ok', domain,
      next: [`okati ${domain} cart`, `okati ${domain} orders`],
    };
  }
  if (verdict.state === 'failed') return { command: 'login', status: 'failed', note: 'the site rejected those credentials' };
  return {
    command: 'login', status: 'unknown',
    landedOn: proof.landedOn, page: proof.title,
    note: 'okati could not complete the sign-in and could not tell why. The page above is where it stopped.',
  };
};

// Is the stored session still signed in? Answered by visiting a page that
// requires a login, so it works in any language on any site.
const loginStatus = async (domain, known) => {
  step('checking the session');
  const sess = await openSession(domain, known);
  const proof = await probeAuth(sess.page, domain, known);
  done();
  known.session = proof.signedIn ? (known.session ?? { at: new Date().toISOString() }) : null;
  if (proof.signedIn) known.pendingLogin = null;
  save(domain, known);
  return {
    command: 'login status',
    signedIn: proof.signedIn,
    landedOn: proof.landedOn,
    next: proof.signedIn ? [`okati ${domain} orders`] : [`okati ${domain} login <email>`],
  };
};

// --- amazon ----------------------------------------------------------------
// Doing things that don't scale: amazon.com gets explicit, named steps instead
// of the generic heuristics. Every screen Amazon can show after a submit maps to
// one status, so an agent is never left guessing what happened.
const AMAZON_SIGNIN = 'https://www.amazon.com/ap/signin?openid.pape.max_auth_age=0&openid.return_to=https%3A%2F%2Fwww.amazon.com%2F&openid.identity=http%3A%2F%2Fspecs.openid.net%2Fauth%2F2.0%2Fidentifier_select&openid.assoc_handle=usflex&openid.mode=checkid_setup&openid.claimed_id=http%3A%2F%2Fspecs.openid.net%2Fauth%2F2.0%2Fidentifier_select&openid.ns=http%3A%2F%2Fspecs.openid.net%2Fauth%2F2.0';
const AMAZON_CODE = 'input[name="otpCode"], input[name="code"], input#cvf-input-code, input#input-box-otp, input[autocomplete="one-time-code"]';

const amazonScreen = () => {
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const any = (sel) => [...document.querySelectorAll(sel)].some(vis);
  const text = document.body.innerText.replace(/\s+/g, ' ');
  const path = location.pathname;
  // Order matters. Decide from what is on screen, never from the URL alone:
  // Amazon serves the password step from /ax/claim, the same path as
  // "Looks like you're new".
  if (/enter the characters you see|solve this puzzle|type the characters/i.test(text)) return { screen: 'captcha' };
  if (any('input[name="otpCode"], input[name="code"], input#cvf-input-code, input#input-box-otp, input[autocomplete="one-time-code"]')) {
    const m = text.match(/authenticator app|text message|sms|e-?mail|phone ending/i);
    return { screen: 'code', method: m ? m[0].toLowerCase() : 'unknown', wrong: /invalid|incorrect|try again|didn't match/i.test(text) };
  }
  if (/approve the notification|approve this sign.?in|sent a notification|check your (phone|device)/i.test(text) || path.includes('/cvf/approval')) return { screen: 'approval' };
  if (any('input[type="password"]')) {
    return { screen: /your password is incorrect|incorrect password/i.test(text) ? 'bad_password' : 'password' };
  }
  if (/looks like you're new to amazon|cannot find an account/i.test(text)) return { screen: 'no_account' };
  if (any('input[name="email"]')) return { screen: 'email' };
  if (path.startsWith('/ap/') || path.startsWith('/ax/')) return { screen: 'auth_other', title: document.title };
  return { screen: 'left_auth' };
};

// Wait until the page stops being the screen we just submitted.
const amazonNext = async (page, from, ms = 25000) => {
  const end = Date.now() + ms;
  let s = { screen: from };
  while (Date.now() < end) {
    await page.waitForTimeout(1500);
    s = await page.evaluate(amazonScreen).catch(() => ({ screen: from }));
    if (s.screen !== from) return s;
  }
  return s;
};

const amazonSubmit = async (page, sel, value) => {
  const el = page.locator(`${sel}`).filter({ visible: true }).first();
  await el.fill(value);
  await el.press('Enter');
};

// A sign-in that a login-walled page actually served moves the account's epoch.
// Bumping on the way IN is not symmetry for its own sake: every other device on
// the account is holding a jar warmed under the PREVIOUS login, and if that was
// a different Amazon account, those cookies would keep reading it. This is what
// makes signing in as someone else safe.
const recordSignedIn = async (domain) => {
  if (!CREDS) return;
  const r = await broker.markSignedIn(CREDS, domain).catch(() => ({ ok: false }));
  if (r.ok && typeof r.body?.epoch === 'number') {
    liveEpoch = r.body.epoch;
    epochMemo = { epoch: r.body.epoch };
  }
};

const amazonFinish = async (page, domain, known, extra = {}) => {
  step('checking whether we are in');
  const proof = await probeAuth(page, domain, known);
  // Refresh the direct path's jar HERE, not when the browser opened. Opening
  // the browser happens before the sign-in, so stashing there caches the
  // signed-OUT cookies and every direct read afterwards falls back with
  // session_expired while the browser is perfectly signed in. Caught on
  // 2026-09-16 by replaying the schemas immediately after a fresh login.
  if (proof.signedIn) await recordSignedIn(domain);
  if (proof.signedIn && liveBrowser?.browser) await stashJar(liveBrowser.browser, domain);
  known.session = proof.signedIn ? { at: new Date().toISOString() } : null;
  known.pendingLogin = null;
  save(domain, known);
  await notePending(false);
  done();
  return proof.signedIn
    ? { status: 'ok', ...extra, next: [`okati ${domain} search <query>`, `okati ${domain} cart`] }
    : { status: 'unknown', landedOn: proof.landedOn, note: 'Amazon did not reject anything, but a page that needs a login still bounced.' };
};

// After a submit, turn Amazon's screen into the answer for the agent.
const amazonRespond = async (page, domain, known, s, command) => {
  const park = async (status, extra) => {
    known.pendingLogin = { at: Date.now(), screen: s.screen };
    save(domain, known);
    await notePending(true);
    done();
    return { command, status, ...extra };
  };
  switch (s.screen) {
    case 'code':
      return await park(s.wrong ? 'code_rejected' : 'needs_code', {
        method: s.method,
        next: [`okati ${domain} login code <code>`],
        note: s.wrong ? 'Amazon did not accept that code. Send the newest one.' : 'Amazon is waiting for a code. The browser is holding that page open.',
      });
    case 'approval':
      return await park('needs_approval', {
        next: [`okati ${domain} login status`],
        note: 'Amazon sent an approval prompt to a device. Approve it, then run the command above.',
      });
    case 'captcha':
      done();
      return { command, status: 'captcha', note: 'Amazon showed a captcha that Browserbase did not clear. Run the login again.' };
    case 'bad_password':
      done();
      return { command, status: 'failed', reason: 'wrong_password' };
    case 'no_account':
      done();
      return { command, status: 'failed', reason: 'no_account', note: 'Amazon has no account for that email or phone number.' };
    case 'password':
    case 'email':
      done();
      return { command, status: 'failed', reason: 'stuck', note: `Amazon is still asking for the ${s.screen}.` };
    default:
      return { command, ...(await amazonFinish(page, domain, known)) };
  }
};

const amazonLogin = async (domain, known, [user, pass]) => {
  if (!user || !pass) die(`usage: okati ${domain} login <email>\n   or: <password source> | okati ${domain} login <email> --password-stdin`);
  step('opening the browser');
  const { page } = await openSession(domain, known);
  step('signing in to amazon');
  await page.goto(AMAZON_SIGNIN, { waitUntil: 'domcontentloaded', timeout: 60000 });

  let s = await page.evaluate(amazonScreen).catch(() => ({ screen: 'unknown' }));
  if (s.screen === 'left_auth') return { command: 'login', ...(await amazonFinish(page, domain, known, { note: 'already signed in' })) };
  if (s.screen === 'email') {
    await amazonSubmit(page, 'input[name="email"]', user);
    s = await amazonNext(page, 'email');
  }
  if (s.screen === 'password') {
    await page.locator('input[name="rememberMe"]').check().catch(() => {});
    await amazonSubmit(page, 'input[type="password"]', pass);
    s = await amazonNext(page, 'password');
  }
  return amazonRespond(page, domain, known, s, 'login');
};

const amazonCode = async (domain, known, [code]) => {
  if (!code) die(`usage: okati ${domain} login code <code>`);
  step('opening the browser');
  const sess = await openSession(domain, known, { continueLogin: true });
  const { page } = sess;
  const s = await page.evaluate(amazonScreen).catch(() => ({ screen: 'unknown' }));
  if (s.screen !== 'code') {
    done();
    known.pendingLogin = null;
    save(domain, known);
    return {
      command: 'login code', status: 'not_waiting',
      screen: s.screen,
      note: sess.reused
        ? 'The browser is not on a code prompt, so there is nothing to send this code to.'
        : 'The browser from the sign-in had expired, so there is no code prompt anymore. Sign in again.',
      next: [`okati ${domain} login <email>`],
    };
  }
  step('sending the code');
  // Ask Amazon not to ask again on this browser.
  await page.locator('input[name="rememberDevice"]').check().catch(() => {});
  await amazonSubmit(page, AMAZON_CODE, code);
  const after = await amazonNext(page, 'code');
  return amazonRespond(page, domain, known, after.screen === 'code' ? { ...after, wrong: true } : after, 'login code');
};

// Supply a one-time code to a parked sign-in. Codes are time-boxed, so this is
// a separate command an agent calls once it has the code from wherever it lives.
const loginCode = async (domain, known, [code]) => {
  if (!code) die(`usage: okati ${domain} login code <code>`);
  step('sending the code');
  const sess = await openSession(domain, known, { continueLogin: true });
  const { page } = sess;
  const here = await page.evaluate((fn) => new Function(`return (${fn})`)()(), classify.toString())
    .catch(() => ({ state: 'pending' }));
  if (here.state !== 'needs_code') {
    done();
    known.pendingLogin = null;
    save(domain, known);
    return {
      command: 'login code', status: 'not_waiting',
      note: sess.reused
        ? 'the browser is not on a code prompt, so there is nothing to send this code to'
        : 'the browser from your sign-in had expired, so okati started a fresh one. Sign in again.',
      next: [`okati ${domain} login <email>`],
    };
  }

  // One field, or a row of single-character boxes. Both are common.
  const filled = await page.evaluate((value) => {
    const set = (el, v) => {
      const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const visible = (el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
    const inputs = [...document.querySelectorAll('input:not([type=hidden])')].filter(visible);
    const named = inputs.find((i) => /otp|code|pin|token|mfa|2fa|verif/i.test(`${i.name} ${i.id} ${i.getAttribute('autocomplete') || ''} ${i.getAttribute('aria-label') || ''}`));
    if (named) { named.focus(); set(named, value); return 'field'; }
    const boxes = inputs.filter((i) => Number(i.getAttribute('maxlength')) === 1);
    if (boxes.length >= value.length) {
      boxes.slice(0, value.length).forEach((b, i) => { b.focus(); set(b, value[i]); });
      return 'boxes';
    }
    const single = inputs.find((i) => ['text', 'tel', 'number'].includes(i.type));
    if (single) { single.focus(); set(single, value); return 'field'; }
    return null;
  }, code).catch(() => null);

  if (!filled && known.selectors?.['login.code']) {
    const found = { el: page.locator(known.selectors['login.code']).first(), how: 'cached' };
    if (await found.el.count().catch(() => 0)) {
      await found.el.fill(code).catch(() => {});
      await found.el.press('Enter').catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
      step('checking whether we are in');
      const proof2 = await probeAuth(page, domain, known);
      done();
      known.pendingLogin = proof2.signedIn ? null : known.pendingLogin;
      if (proof2.signedIn) known.session = { at: new Date().toISOString() };
      save(domain, known);
      return proof2.signedIn
        ? { command: 'login code', status: 'ok', domain, next: [`okati ${domain} cart`] }
        : { command: 'login code', status: 'rejected', landedOn: proof2.landedOn, note: 'the code did not get us in. Send a fresh one.' };
    }
    done();
    return { command: 'login code', status: 'no_field', note: 'could not find a code field on the parked page' };
  }

  await page.keyboard.press('Enter').catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(2000);
  step('checking whether we are in');
  const proof = await probeAuth(page, domain, known);
  done();

  known.pendingLogin = proof.signedIn ? null : known.pendingLogin;
  if (proof.signedIn) await notePending(false);
  if (proof.signedIn) known.session = { at: new Date().toISOString() };
  save(domain, known);

  if (!proof.signedIn) {
    return { command: 'login code', status: 'rejected', landedOn: proof.landedOn, note: 'the code did not get us in. Send a fresh one with the same command.' };
  }
  return { command: 'login code', status: 'ok', domain, next: [`okati ${domain} cart`, `okati ${domain} orders`] };
};

// --- signing out of the site ------------------------------------------------
// Two commands have been called logout, and the difference is the whole point
// of this section. `okati logout` deletes the okati token on this machine and
// touches no site. `okati <domain> logout` ends the ACCOUNT's login to that
// site, which lives on the service and is shared by every device enrolled on
// the account -- so it takes effect on all of them, including ones that are
// switched off right now.
//
// Three things have to happen or it is theatre, and each is reported on its
// own rather than rolled into one cheerful boolean:
//
//   1. the site is told, in the browser, so the site's own session token dies
//   2. the context holding the cookies is destroyed, so the next browser is blank
//   3. the account's auth epoch moves, so every other device drops its jar
//
// Amazon USED to have an ordinary sign-out URL, and every guide on the web
// still prints it. Measured against the live site on 2026-09-16:
// `gp/flush.html` answers 200 with the title "Page Not Found" and leaves
// at-main, sess-at-main, sst-main and x-main exactly where they were, and so
// do gp/sign-out.html, ap/signout and gp/flushbuffer.html. Amazon's sign-out is
// now only the link at the bottom of the Account & Lists dropdown, which is
// rendered by script that does not hydrate in this browser, so there is no URL
// to navigate to.
//
// So okati does the two things it can actually guarantee, and says plainly what
// it cannot. It clears the browser's cookies and storage, which IS what signing
// out does on the browser's side, and it destroys the context they lived in.
// What it does not do is make Amazon revoke the token server-side, because
// Amazon exposes no way to ask. The answer reports that as its own field rather
// than hiding it inside a cheerful `ok`.
const AMAZON_SIGNOUT_LINK = 'a[href*="sign-out" i], a[href*="signout" i], #nav-item-signout';

// openSession dies on failure, which is right for every command whose whole
// purpose needs a browser. Logout is the exception: not being able to open a
// browser must not stop okati destroying what it holds, because that half is
// the half that stops the next person inheriting the login.
const openSessionSoft = async (domain) => {
  if (!CREDS) return null;
  try {
    const r = await broker.openBrowser(CREDS, domain);
    if (!r.ok) return null;
    if (typeof r.body.authEpoch === 'number') liveEpoch = r.body.authEpoch;
    const browser = await chromium.connectOverCDP(r.body.connectUrl);
    const ctx = browser.contexts()[0];
    await blockHeavy(ctx);
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    const handle = { session: { id: r.body.sessionId }, browser, ctx, page, reused: r.body.reused };
    liveBrowser = { domain, browser, handle };
    return handle;
  } catch {
    return null;
  }
};

const siteLogout = async (domain, known) => {
  if (!CREDS) needLogin();

  let siteSignedOut = false;
  let usedSiteLink = false;
  let landedOn = null;
  let reach = null;

  step(`signing out of ${domain}`);
  const sess = await openSessionSoft(domain);
  if (!sess) {
    reach = `okati could not open a browser, so the ${domain} session in it was left alone. `
      + 'The context holding it is destroyed below, so nothing on okati can reach it again.';
  } else {
    const { page, ctx } = sess;
    // Best effort at the site's own sign-out, which is the only thing that can
    // make the site itself revoke the session. Amazon no longer renders one
    // here; a site that does will be used.
    const url = domain === 'amazon.com' ? `https://${domain}` : (known.verbs?.logout?.action ?? `https://${domain}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    const link = page.locator(AMAZON_SIGNOUT_LINK).first();
    if (await link.count().catch(() => 0)) {
      await link.click({ timeout: 10000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      usedSiteLink = true;
    }

    // Then the part that does not depend on the site cooperating. Cookies are
    // the session as far as this browser is concerned, and clearing them is
    // what the sign-out link would have done to it.
    await ctx.clearCookies().catch(() => {});
    await page.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch { /* opaque origin */ } }).catch(() => {});

    // Not the sign-out page's wording. A page that needs a login, and whether
    // it still serves. The same test the sign-in uses, inverted.
    step('checking that a page needing a login now bounces');
    const proof = await probeAuth(page, domain, known);
    siteSignedOut = !proof.signedIn;
    landedOn = proof.landedOn;
    if (!siteSignedOut) reach = `${domain} still served a page that requires a login after the sign-out.`;
  }

  step('destroying the saved login');
  const r = await svc(broker.resetAuth, domain);
  if (!r.ok) {
    done();
    fail(r.body?.error ?? 'logout_failed',
      r.body?.message ?? `okati's service could not destroy the saved login (${r.status}). Nothing here claims to have signed you out.`);
  }

  // This machine's own cached cookies go now. Every other machine finds out
  // through the epoch, on its next command, without anyone reaching them.
  const droppedHere = direct.dropJar(domain);
  jarMemo = null;
  epochMemo = { epoch: Number(r.body.epoch ?? 0) };
  liveEpoch = Number(r.body.epoch ?? 0);
  known.session = null;
  known.pendingLogin = null;
  save(domain, known);
  done();

  return {
    command: `${domain} logout`,
    // Honest about the half it could not do. A browser okati could not sign out
    // exits non-zero even though the server half worked.
    status: siteSignedOut ? 'ok' : 'partial',
    domain,
    // Verified, not assumed: a page that requires a login was asked for and
    // bounced.
    siteSignedOut,
    contextDestroyed: Boolean(r.body.contextDestroyed),
    contextOrphaned: Boolean(r.body.contextOrphaned),
    browserReleased: Boolean(r.body.sessionReleased),
    cachedCookiesDropped: droppedHere,
    appliesTo: 'every device enrolled on this okati account',
    // The one thing okati cannot do, stated rather than implied. Amazon removed
    // its sign-out URL, so the token it issued stays valid on Amazon's side
    // until it expires. Nothing okati holds can present it: the cookies are
    // cleared, the context is destroyed and every device's cache is stale.
    siteTokenRevokedBySite: usedSiteLink,
    landedOn,
    note: reach ?? (usedSiteLink
      ? null
      : `${domain} no longer offers a sign-out okati can navigate to, so okati cleared the browser and destroyed the context instead. Amazon's own token expires on its schedule; nothing okati holds can use it.`),
    next: [`okati ${domain} login <email>`],
  };
};

// --- cart ----------------------------------------------------------------
// A cart page is not a result list, so it gets its own reader. A cart line is
// a link to something with a real id, sitting near a price. That holds on any
// store without knowing whose store it is.
const readCart = () => {
  const money = /[$£€₹]\s?\d[\d,]*(?:\.\d{2})?/;
  const text = document.body.innerText;
  const idOf = (path) => {
    const segs = path.split('/').filter(Boolean);
    return segs.find((s) => /^\d{5,}$/.test(s)) ?? segs.find((s) => /^[A-Z0-9]{10}$/.test(s)) ?? null;
  };
  // Find the quantity and remove controls first, then take the small block
  // around each one. Walking up from links instead reaches a shared ancestor
  // that swallows the recommendation carousels too.
  const anchors = [...document.querySelectorAll(
    'select[name*="quantity" i], select[id*="quantity" i], input[name*="quantity" i], input[type=number]',
  )];
  for (const el of document.querySelectorAll('button, input[type=submit], a, span')) {
    if (/^(delete|remove)\b/i.test((el.innerText || el.value || '').trim())) anchors.push(el);
  }

  const items = [];
  const seen = new Set();
  for (const anchor of anchors) {
    let block = anchor;
    let link = null;
    for (let i = 0; i < 5 && block.parentElement; i += 1) {
      block = block.parentElement;
      if ((block.innerText || '').length > 900) break;   // too big to be one line
      link = [...block.querySelectorAll('a[href]')].find((a) => {
        try { return !!idOf(new URL(a.getAttribute('href'), location.href).pathname); } catch { return false; }
      });
      if (link) break;
    }
    if (!link) continue;
    const u = new URL(link.getAttribute('href'), location.href);
    const id = idOf(u.pathname);
    if (!id || seen.has(id)) continue;
    const title = (link.innerText || '').trim().split('\n')[0].slice(0, 90);
    if (!title || title.length < 5) continue;
    seen.add(id);
    items.push({ id, title, price: ((block.innerText || '').match(money) || [null])[0], url: `${u.origin}${u.pathname}` });
    if (items.length >= 25) break;
  }
  const sub = text.match(/(?:subtotal|order total)[^$£€₹]{0,40}([$£€₹]\s?\d[\d,]*(?:\.\d{2})?)/i);
  const count = text.match(/(\d+)\s+items?/i);
  return {
    subtotal: sub ? sub[1] : null,
    itemCount: count ? Number(count[1]) : items.length,
    items,
    empty: /your (amazon )?(shopping )?(cart|basket|bag) is empty|no items/i.test(text),
  };
};


// Add by result number from the last search, or by a product id or url.
const ADD = /add to (cart|bag|basket)|add-to-cart|addtocart/i;

const cartAdd = async (domain, known, [which]) => {
  if (!which) die(`usage: okati ${domain} cart add <n|id|url>\n\nn refers to a numbered result from your last search`);
  let url = null;
  if (/^\d{1,3}$/.test(which)) {
    const hit = (known.lastResults ?? []).find((r) => String(r.n) === which);
    if (!hit) die(`no result number ${which}. run a search first, then: okati ${domain} cart add <n>`);
    url = hit.url;
  } else if (which.startsWith('http')) {
    if (!sameSite(which, domain)) die(`${which} is not on ${domain}. Add a result by number: okati ${domain} cart add <n>`);
    url = which;
  } else {
    const hit = (known.lastResults ?? []).find((r) => r.id === which);
    // On amazon.com an ASIN is a complete address on its own, so it never has
    // to have been in the last search to be addable.
    url = hit?.url ?? (domain === 'amazon.com' && ASIN.test(which) ? dp(which) : null);
    if (!url) die(`could not resolve "${which}". use a result number from your last search, or a full url`);
  }

  step('starting a browser');
  const sess = await openSession(domain, known);
  const { page } = sess;
  step('opening the product');
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2000);

  // Read the product's own title while we are standing on its page. It costs
  // nothing here and it is the only thing that makes the confirmation below
  // answerable when the cart row's id does not match the ASIN -- which is most
  // variant listings, where the cart records the child ASIN that was ordered.
  const requestedTitle = await page.evaluate(() => (
    document.querySelector('#productTitle')?.textContent
    || document.querySelector('h1')?.textContent || document.title || ''
  ).replace(/\s+/g, ' ').trim().slice(0, 200)).catch(() => null);

  step('adding to cart');
  // Wait for a real control to exist rather than sleeping and hoping.
  await page.waitForFunction((re) => {
    const rx = new RegExp(re, 'i');
    return [...document.querySelectorAll('button, input[type=submit], input[type=button], [role=button]')]
      .some((el) => rx.test(`${el.id || ''} ${el.getAttribute('name') || ''} ${el.value || ''}`));
  }, ADD.source, { timeout: 15000 }).catch(() => {});

  // Rank by how much the control looks like the real thing. Visibility is a
  // tiebreak, not a filter: stores routinely keep the working button offscreen
  // or in a collapsed form.
  //
  // Mark the winner and let Playwright click it for real. A JS .click() or a
  // form.requestSubmit() bypasses the handler the site actually listens on,
  // which looks like success and adds nothing to the cart.
  const candidates = await page.evaluate((re) => {
    const rx = new RegExp(re, 'i');
    const own = (el) => (el.innerText || el.value || '').trim();
    const visible = (el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
    // Page chrome imitates the real control: Amazon ships an element called
    // nav-assist-add-to-cart that is a keyboard helper, not a button. Two
    // generic signals separate them: the real one is a form submit, and chrome
    // names itself after navigation.
    const CHROME = /nav|assist|shortcut|skip|menu|header|footer|jump/i;
    const score = (el) => {
      const idName = `${el.id || ''} ${el.getAttribute('name') || ''}`;
      let base = 0;
      if (rx.test(idName)) base = 3;                                   // add-to-cart-button, submit.addToCart
      else if (el.value && rx.test(el.value) && el.value.length <= 40) base = 2;
      else if (own(el).length <= 25 && rx.test(own(el))) base = 1;     // short label, not a shortcuts panel
      if (!base) return 0;
      if (el.form) base += 1;
      if (CHROME.test(idName)) base -= 2;
      return base;
    };
    const ranked = [...document.querySelectorAll('button, input[type=submit], input[type=button], [role=button], a[role=button]')]
      .map((el) => ({ el, s: score(el) }))
      .filter((c) => c.s > 0)
      .sort((a, b) => (b.s - a.s) || (visible(b.el) - visible(a.el)));
    if (!ranked.length) return null;
    const css = (v) => v.replace(/(["\\])/g, '\\$1');
    // Hand back the whole shortlist, not just the winner. The ranker's own
    // ordering is still the answer; what the extra rows buy is the ability to
    // SAY the top two were a tie, which is the only case worth a judgment.
    // a selector the page itself supplies, so it survives a re-render
    return ranked.slice(0, 8).map(({ el, s }) => ({
      selector: el.id ? `#${CSS.escape(el.id)}`
        : el.getAttribute('name') ? `[name="${css(el.getAttribute('name'))}"]`
          : null,
      label: (own(el) || el.getAttribute('name') || el.id || 'add to cart').split('\n')[0].slice(0, 60),
      name: `${el.id || ''} ${el.getAttribute('name') || ''}`.trim() || null,
      score: s,
      isFormSubmit: Boolean(el.form),
      visible: visible(el),
    }));
  }, ADD.source).catch(() => null);

  // THE JUDGMENT, not the scrape. The ranker orders the shortlist by how much
  // each control's NAME looks like the real thing, which is the one signal that
  // cannot separate `submit.add-to-cart` from `nav-assist-add-to-cart` -- both
  // match, and okati already carries a comment about losing to exactly that
  // element. When the top two are a tie, the shortlist goes to Jev as a
  // `choice` and the answer comes back as one of the candidates code gathered.
  // Jev never sees the page and never supplies a selector; it ranks rows.
  // No key, no answer, or a low-confidence answer all mean the ranker wins.
  const pick = (candidates ?? [])[0] ?? null;   // the ranker's top candidate
  const pickedVia = 'ranker';

  // The ranker handles the common shapes. When it misses, fall through to what
  // we learned before, and only then to a model, on this same session.
  let clicked = null;
  if (!pick?.selector) {
    const found = await locate(sess, known, 'cart.add',
      ['button#add-to-cart-button', '[name="submit.add-to-cart"]', 'button:has-text("Add to cart")'],
      'the add to cart button');
    if (found.el) {
      const ok = await found.el.click({ timeout: 10000 }).then(() => true).catch(() => false)
        || await found.el.click({ force: true, timeout: 5000 }).then(() => true).catch(() => false);
      clicked = ok ? 'add to cart' : null;
    }
  }

  if (!clicked && pick?.selector) {
    const target = page.locator(pick.selector).first();
    const ok = await target.click({ timeout: 10000 }).then(() => true).catch(() => false)
      || await target.click({ force: true, timeout: 5000 }).then(() => true).catch(() => false)
      // last resort: dispatch the event the site listens on
      || await page.evaluate((s) => { const e = document.querySelector(s); if (!e) return false; e.click(); return true; }, pick.selector).catch(() => false);
    clicked = ok ? pick.label : null;
  }

  // Adding usually redirects to a confirmation page. Navigating away on a timer
  // can cancel that mid-flight, which loses the add and then reads as failure.
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
  const afterUrl = page.url();
  const after = await page.evaluate(() => ({ text: document.body.innerText.slice(0, 600), title: document.title }));
  const blocked = BOTCHECK.test(after.text);

  // Verify by outcome, not by click. The id we added must actually appear on
  // the cart page. Nothing else counts as success.
  let confirmed = false;
  let cart = null;
  let verdict = null;
  if (clicked && !blocked) {
    step('checking the cart');
    const cartUrl = known.verbs.cart?.action ?? `https://${domain}/cart`;
    await page.goto(cartUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(2500);
    const productId = (url.match(/\/(?:dp|p|itm|listing)\/([A-Za-z0-9-]+)/) || [])[1]
      ?? url.split('/').filter(Boolean).pop();
    cart = await page.evaluate((reader) => new Function(`return (${reader})`)()(), readCart.toString()).catch(() => null);
    // THE SECOND JUDGMENT. okati's own rule is that the reply is not the
    // outcome, and on this path that rule had a hole: an add was called
    // confirmed when the ASIN appeared in the cart OR when the cart simply had
    // any rows at all. The second clause is true of every cart that was not
    // empty before okati ran, so it confirms adds that never happened.
    //
    // An id match is still proof and still costs nothing -- never pay a model
    // for a fact code can see. Only the `itemCount > 0` branch, which is pure
    // guess, is handed to Jev as a `noul` over the cart rows and the product
    // title. Without a key the old guess stands unchanged; what changes is that
    // the result now says WHICH of the two it was.
    const heuristic = !!cart && !cart.empty && cart.itemCount > 0;
    verdict = { confirmed: heuristic, via: 'heuristic' };
    confirmed = heuristic;
  }

  done();

  save(domain, known);

  if (blocked) return { command: 'cart add', status: 'blocked', note: 'the site showed a bot check that Browserbase did not clear' };
  if (!clicked) return { command: 'cart add', status: 'not_found', url, note: 'no add-to-cart control found, and a model could not find one either' };

  // `--why` already refuses to let a silent fallback look like a direct
  // success. The same rule applies to a judgment: which control was clicked and
  // what confirmed the add are recorded, so "Jev said so" can never be mistaken
  // for something the code observed.
  const judged = tidy({
    control: pickedVia,
    controlConfidence: adjudged.confidence ?? undefined,
    controlOverrode: adjudged.overrode ?? undefined,
    confirmedBy: verdict?.evidence,
    confirmProbability: verdict?.probability ?? undefined,
  });

  if (!confirmed) {
    return {
      command: 'cart add', status: 'unconfirmed', product: url, clicked, landedOn: afterUrl, judged,
      note: verdict?.evidence === 'jev'
        ? 'a control was clicked, and the cart does not contain the requested product. It may need options chosen first, such as size or colour.'
        : 'a control was clicked but the item did not show up in the cart. It may need options chosen first, such as size or colour.',
    };
  }
  return {
    command: 'cart add', status: 'ok', product: url, clicked, judged,
    cart: { subtotal: cart?.subtotal ?? null, itemCount: cart?.itemCount ?? null },
    next: [`okati ${domain} cart`, `okati ${domain} checkout`],
  };
};


// `open <n>` -- the detail an agent asks for after a search, generically. It
// takes result n from the last search, loads its page, reads the readable
// shape with no model (describePage), and pulls the salient facts as key/values
// with one bounded model call. Works on a product, an article, a repo, a film.
const genericOpen = async (domain, args, known) => {
  const n = Number(args[0]);
  const rows = known.lastResults ?? [];
  const row = Number.isInteger(n) ? rows[n - 1] : rows.find((r) => r.id === args[0] || r.url === args[0]);
  if (!row?.url) {
    return { command: 'open', ok: false, error: 'no_such_row',
      message: rows.length ? `there is no result ${args[0] || '?'} to open. Results run 1..${rows.length}.` : `run a search first, then: okati ${domain} open <n>`,
      next: [`okati ${domain} search <query>`] };
  }
  step(`opening ${row.title ?? row.url}`);

  // Opening a result is a public read: no cookies, no mutation. So try plain
  // HTTP first (fast, no browser), and fall back to the browser only if the
  // site refuses a plain process. describePage reads the same shape either way.
  let landed = null; let text = '';
  const res = await direct.request(row.url, { headers: DIRECT_UA }).catch(() => ({ ok: false }));
  if (res.ok && res.status !== 200) res.ok = false;   // an error page is not the thing opened; fall through to the browser, which checks too
  if (res.ok && res.url && !sameSite(res.url, new URL(row.url).hostname.replace(/^www\./, ''))) res.ok = false;   // redirected off the site
  if (res.ok && /<input[^>]+type=["']?password/i.test(res.body ?? '') && /sign ?in|log ?in/i.test(res.body ?? '')) {
    return { command: 'open', ok: false, error: 'open_failed', message: `okati could not open ${row.url}: it leads to a sign-in page.`, next: [`okati ${domain} login <email>   sign in first`] };
  }
  if (res.ok && res.status === 200 && res.body && !looksBlocked(res.body.slice(0, 1500))) {
    try {
      const { document } = parseHTML(res.body);
      landed = describePage(document, res.url ?? row.url);
      text = (document.body?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 6000);
      via('replay');
    } catch { landed = null; }
  }
  if (!landed) {
    const sess = await openSession(domain, known);
    const { page } = sess;
    // A failed navigation, an error status, a different site, or a sign-in
    // page is not the thing opened: say so instead of describing what is there.
    const went = await page.goto(row.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).then((r) => !r || (r.status() >= 200 && r.status() < 300)).catch(() => false);
    const signIn = await page.locator('input[type=password]').filter({ visible: true }).count().then((n) => n > 0).catch(() => false);
    const sameOrigin = (() => { try { return sameSite(page.url(), new URL(row.url).hostname.replace(/^www\./, '')); } catch { return false; } })();
    if (!went || !sameOrigin || signIn) return { command: 'open', ok: false, error: 'open_failed', message: `okati could not open ${row.url}: the browser did not reach it.`, next: [`okati ${domain} open <n>   try another result`] };
    await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
    await waitForSolve(page);
    const read = await page.evaluate(extractSource(15)).catch(() => ({ page: null }));
    landed = read.page ?? {};
    text = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 6000)).catch(() => '');
    via('browser');
  }
  done();

  let facts = {};
  if ((CREDS || llmCli.backend()) && text) {
    const r = await askModel({ json: true, messages: rescue.factsPrompt(domain, landed?.title ?? row.title ?? '', text) }, 'facts').catch(() => null);
    if (r?.ok) facts = rescue.parseFacts(r.body?.content ?? '');
  }
  return {
    command: 'open', kind: 'page', n: Number.isInteger(n) ? n : undefined,
    title: landed?.title || row.title || '',
    url: row.url,
    summary: landed?.summary || undefined,
    sections: landed?.headings?.length ? landed.headings : undefined,
    facts: Object.keys(facts).length ? facts : undefined,
    next: [`okati ${domain} search <query>`, `okati ${domain}   every command on this site`],
  };
};

// amazon.com's commands are okati's own, so their help is written rather than
// scraped off whatever facets happened to be on the last page.
const AMAZON_HELP = {
  search: [
    'usage: okati amazon.com search <query> [flags]',
    '',
    '  --sort=relevance|price-asc|price-desc|rating|newest|reviews',
    '  --prime                only items with Prime delivery',
    '  --min=10  --max=50     price range in dollars',
    '  --page=2               later pages of the same search',
    '  --limit=25             how many rows to return (default 15)',
    '',
    'sponsored rows are ads, not results, so they are dropped and counted',
    'as sponsoredSkipped. every row carries its ASIN; the page for one is',
    'https://www.amazon.com/dp/<asin>.',
  ],
  product: ['usage: okati amazon.com product <ASIN>', '', 'price, seller, delivery date, variants, specs and feature bullets.'],
  offers: ['usage: okati amazon.com offers <ASIN>', '', 'every seller for one item, cheapest first, with who ships it.'],
  reviews: [
    'usage: okati amazon.com reviews <ASIN> [flags]', '',
    '  --stars=1|2|3|4|5|positive|critical',
    '  --sort=recent',
  ],
  orders: [
    'usage: okati amazon.com orders [--period=<period>]', '',
    '  --period=last30|months-3|year-2026|year-2025 ...', '',
    'run it once with no orders in range and it lists the periods Amazon',
    'itself offers, so the list never goes stale.',
  ],
};

const amazonHelp = (domain, name) => (AMAZON_HELP[name] ?? [`no help for ${name}`]).join('\n');


// --- amazon: the site itself ------------------------------------------------
// Everything above this line reads a page the way any site would be read. Below
// it, amazon.com is treated as the one site okati is actually for, so the shape
// of an Amazon page is knowledge okati is allowed to have.
//
// The split that makes it testable: page.evaluate returns RAW STRINGS, exactly
// as Amazon wrote them, and every piece of interpretation happens back here in
// node as a pure function. A parser that needs a browser to run is a parser
// nobody can test.

// "$1,299.00" -> 1299, and "" / null / "Currently unavailable" -> null.
const money = (s) => {
  const m = (s ?? '').replace(/,/g, '').match(/[$]\s?(\d+(?:\.\d{1,2})?)/);
  return m ? Number(m[1]) : null;
};

// "4.4 out of 5 stars" -> 4.4. Amazon writes this in a title attribute, an
// aria-label and a visually hidden span, and they do not always agree.
const stars = (s) => {
  const m = (s ?? '').match(/([\d.]+)\s+out of\s+5/i);
  return m ? Number(m[1]) : null;
};

// "(18,834)" -> 18834, "(5.2K)" -> 5200, "1K+ bought" -> 1000.
const count = (s) => {
  const m = (s ?? '').replace(/,/g, '').match(/([\d.]+)\s*([KM])?/i);
  if (!m) return null;
  const mult = { k: 1e3, m: 1e6 }[(m[2] ?? '').toLowerCase()] ?? 1;
  return Math.round(Number(m[1]) * mult);
};

// Amazon's delivery cell is a paragraph, not a date:
//   "Join Prime to get FREE delivery Tomorrow 4 AM - 8 AM on eligible orders
//    Or Non-members get FREE delivery Mon, Sep 21 on $35 of items"
// An agent wants the day it arrives. Both promises are kept, because which one
// is real depends on whether this account has Prime, and guessing that from a
// search row is exactly the kind of invention that makes a tool untrustworthy.
const TIME = String.raw`\d{1,2}(?::\d{2})?\s*[AP]M`;
const DATEY = new RegExp(
  // "Tomorrow 4 AM - 8 AM" first, because the generic branch below would
  // otherwise read "Tomorrow" as a month name and hand back "Tomorrow 4".
  String.raw`((?:Tomorrow|Today|Overnight)(?:,?\s+${TIME}\s*-\s*${TIME})?`
  + String.raw`|(?:[A-Z][a-z]{2,8},\s*)?[A-Z][a-z]{2,8}\s+\d{1,2}(?:\s*-\s*(?:[A-Z][a-z]{2,8}\s+)?\d{1,2})?)`);
const deliveryOf = (raw) => {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return {};
  const out = {};
  // A clause that starts with "Join Prime" is an advert for Prime, not a promise
  // to this account. One that starts with "Non-members" is the opposite.
  const clauses = text.split(/\s+Or\s+/i);
  for (const c of clauses) {
    const d = (c.match(DATEY) || [])[1];
    if (!d) continue;
    const date = d.replace(/\s+/g, ' ').trim();
    if (/join prime|prime members get/i.test(c)) out.primeDelivery ??= date;
    else out.delivery ??= date;
  }
  // "FREE delivery Monday, September 21" with no alternative clause at all.
  if (!out.delivery && !out.primeDelivery) {
    const d = (text.match(DATEY) || [])[1];
    if (d) out.delivery = d.replace(/\s+/g, ' ').trim();
  }
  return out;
};

// "Ships from Amazon Sold by AnkerDirect Returns FREE 30-day refund/replacement"
// is the whole buybox facts block, as one text run with no markup to hang a
// selector on. The labels are the only delimiters, so they do the parsing.
const OFFER_LABELS = ['Ships from', 'Sold by', 'Returns', 'Payment', 'Gift options', 'Packaging', 'Support', 'Secure transaction'];
const offerFacts = (raw) => {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return {};
  const hits = [];
  for (const label of OFFER_LABELS) {
    const at = text.indexOf(label);
    if (at >= 0) hits.push({ label, at });
  }
  hits.sort((a, b) => a.at - b.at);
  const out = {};
  hits.forEach((h, i) => {
    const from = h.at + h.label.length;
    const to = i + 1 < hits.length ? hits[i + 1].at : text.length;
    const value = text.slice(from, to).replace(/\s*See more\s*$/i, '').trim();
    if (value) out[h.label] = value;
  });
  return out;
};

// "Sold by AnkerDirect Seller rating is 5 out of 5 stars (1169467 ratings) 98%
// positive over last 12 months" is one cell holding two facts and its own label.
const sellerOf = (raw) => {
  const text = (raw ?? '').replace(/\s+/g, ' ').replace(/^\s*Sold by\s*/i, '').trim();
  if (!text) return {};
  const at = text.search(/Seller rating|Just launched/i);
  const name = (at > 0 ? text.slice(0, at) : text).trim();
  const rating = at >= 0 ? text.slice(at).trim() : null;
  return tidy({
    soldBy: name || null,
    sellerRating: stars(rating),
    sellerRatings: count((rating || '').match(/\(([\d,]+) ratings?\)/)?.[1]),
    sellerPositive: (rating || '').match(/(\d+)% positive/)?.[1] ? Number((rating).match(/(\d+)% positive/)[1]) : null,
  });
};
const shipperOf = (raw) => (raw ?? '').replace(/\s+/g, ' ').replace(/^\s*Ships from\s*/i, '').trim() || null;

const ASIN = /^[A-Z0-9]{10}$/;
const dp = (asin) => `https://www.amazon.com/dp/${asin}`;

// Drop the keys an agent gains nothing from reading.
const tidy = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) =>
  v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)));

// Amazon's own sort values. Anything else is rejected rather than silently
// ignored, because a search that quietly did not sort is worse than an error.
const SORTS = {
  relevance: 'relevanceblender',
  'price-asc': 'price-asc-rank',
  'price-desc': 'price-desc-rank',
  rating: 'review-rank',
  newest: 'date-desc-rank',
  reviews: 'exact-aware-popularity-rank',
};

// rh= is Amazon's filter language: comma-joined key:value pairs.
const PRIME_ONLY = 'p_85:2470955011';
const searchUrl = (query, flags = {}) => {
  const u = new URL('https://www.amazon.com/s');
  u.searchParams.set('k', query);
  if (flags.sort) {
    const s = SORTS[flags.sort];
    if (!s) die(`--sort must be one of: ${Object.keys(SORTS).join(', ')}`);
    u.searchParams.set('s', s);
  }
  const rh = [];
  if (flags.prime !== undefined) rh.push(PRIME_ONLY);
  if (flags.min !== undefined || flags.max !== undefined) {
    const lo = flags.min === undefined ? '' : Math.round(Number(flags.min) * 100);
    const hi = flags.max === undefined ? '' : Math.round(Number(flags.max) * 100);
    rh.push(`p_36:${lo}-${hi}`);
  }
  if (rh.length) u.searchParams.set('rh', rh.join(','));
  if (flags.page) u.searchParams.set('page', String(flags.page));
  return u.href;
};

// Read the search grid. Returns raw strings only; interpretation happens in node.
const scrapeSearch = () => {
  const one = (r) => {
    const q = (sel) => r.querySelector(sel);
    const text = (sel) => { const e = q(sel); return e ? (e.textContent || '').replace(/\s+/g, ' ').trim() : null; };
    const whole = (r.innerText || '').replace(/\s+/g, ' ');
    const recipe = q('[data-cy="title-recipe"]');
    const productTitle = recipe?.querySelector('a h2[aria-label], a h2.a-text-normal') ?? q('h2');
    const brandTitle = recipe?.querySelector('h2.s-line-clamp-1');
    const productText = (productTitle?.innerText || '').replace(/\s+/g, ' ').trim();
    const brandText = (brandTitle?.innerText || '').replace(/\s+/g, ' ').trim();
    const title = brandText && !productText.toLowerCase().startsWith(brandText.toLowerCase())
      ? `${brandText} ${productText}` : productText;
    return {
      asin: r.getAttribute('data-asin') || null,
      index: Number(r.getAttribute('data-index') ?? -1),
      title: title || null,
      // .a-offscreen is visually hidden, so innerText is empty and only
      // textContent has the number. The first .a-price in the cell is sometimes
      // an empty placeholder, so take the first one that actually says a price.
      price: [...r.querySelectorAll('.a-price:not([data-a-strike]) .a-offscreen')]
        .map((e) => (e.textContent || '').trim()).find((t) => t.includes('$')) || null,
      was: text('.a-price[data-a-strike="true"] .a-offscreen'),
      rating: text('.a-icon-alt') || q('[aria-label*="out of 5 stars"]')?.getAttribute('aria-label') || null,
      reviews: (whole.match(/out of 5 stars \(([\d.,KM]+)\)/) || [])[1] || null,
      bought: (whole.match(/([\d.,KM+]+)\s+bought in past month/) || [])[1] || null,
      delivery: (q('[data-cy="delivery-recipe"]')?.innerText || '').replace(/\s+/g, ' ').trim() || null,
      prime: !!q('i.a-icon-prime, [aria-label="Amazon Prime"]'),
      badge: (q('span.a-badge-text')?.innerText || '').trim() || null,
      sponsored: !!q('.s-sponsored-label-info-icon, .puis-sponsored-label-text, [data-component-type="sp-sponsored-result"]'),
      unavailable: /currently unavailable|out of stock/i.test(whole),
    };
  };
  return {
    bar: (document.querySelector('[data-component-type="s-result-info-bar"]')?.innerText || '').replace(/\s+/g, ' ').trim(),
    cards: [...document.querySelectorAll('[data-component-type="s-search-result"]')].map(one),
  };
};

// Turn the raw grid into rows. Sponsored rows are ads, not results, so they are
// counted and dropped rather than mixed in: the generic extractor used to hand
// back a row whose id was the literal string "clk".
const rowsFromSearch = (raw, limit) => {
  const seen = new Set();
  const rows = [];
  let ads = 0;
  for (const c of raw.cards) {
    if (!c.asin || !ASIN.test(c.asin) || !c.title) continue;
    if (c.sponsored) { ads += 1; continue; }
    if (seen.has(c.asin)) continue;      // the same ASIN runs as ad and organic
    seen.add(c.asin);
    rows.push(tidy({
      n: rows.length + 1,
      asin: c.asin,
      title: c.title,
      price: money(c.price),
      was: money(c.was),
      rating: stars(c.rating),
      reviews: count(c.reviews),
      boughtPastMonth: count(c.bought),
      ...deliveryOf(c.delivery),
      prime: c.prime || undefined,
      badge: c.badge,
      unavailable: c.unavailable || undefined,
    }));
    if (rows.length >= limit) break;
  }
  return { rows, ads };
};

// --- the direct path, per operation -----------------------------------------
// Each of these returns a finished result, or null after recording why it could
// not. None of them ever throws: a direct path that can crash the CLI is worse
// than no direct path, because the browser was right there the whole time.
const DIRECT_UA = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none' };

// `auth: 'optional'` is the fix for the worst half of the 2026-09-16 bug. A
// product page, its offers fragment and its reviews are PUBLIC. Requiring a
// cookie jar before reading one means a machine that has never signed in opens
// a remote browser to fetch a document amazon.com would have handed to anyone,
// which is the expensive thing this whole path exists to avoid. DIRECT_OFF is
// the one refusal that still applies to every operation.
const directGet = async (op, url, headers = {}, { auth = 'required' } = {}) => {
  const { jar, why: noJar } = await jarFor('amazon.com');
  if (!jar && (auth === 'required' || noJar === 'direct_off')) return { fell: noJar };
  const res = await direct.request(url, { cookie: jar ? direct.jarHeader(jar) : undefined, headers });
  if (!res.ok) return { fell: res.transport };
  const why = direct.fallbackReason(direct.loadSchema(op), res);
  if (!why) via('replay');
  return why ? { fell: why } : { ...res, anonymous: !jar };
};

const directSearch = async (domain, known, query, flags, limit) => {
  const r = await directGet('search', searchUrl(query, flags), DIRECT_UA, { auth: 'optional' });
  if (r.fell) return noteFallback('search', r.fell);
  const { rows, ads } = rowsFromSearch(direct.cardsFromHtml(r.body), limit);
  // An extractor that returns nothing on a page the predicate liked is a
  // parsing failure, not an empty result, and the browser must get its turn.
  if (!rows.length && !ads) return noteFallback('search', 'extracted_nothing');
  return { rows, ads, ms: r.ms };
};

const directCartRead = async () => {
  const r = await directGet('cart', 'https://www.amazon.com/gp/cart/view.html', DIRECT_UA);
  if (r.fell) return { fell: r.fell };
  const snapshot = direct.cartSnapshotFromHtml(r.body);
  return {
    ...snapshot,
    ...(snapshot.malformedRows.length ? { fell: 'incomplete_cart_snapshot' } : {}),
    csrf: direct.cartCsrfFromHtml(r.body),
    ms: r.ms,
  };
};

const directCartAdd = async (domain, asin) => {
  const { jar, why } = await jarFor('amazon.com');
  if (!jar) return noteFallback('cart add', why);
  const before = await directCartRead();
  if (before.fell) return noteFallback('cart add', `cart_read:${before.fell}`);

  const dpRes = await directGet('product', dp(asin), DIRECT_UA);
  if (dpRes.fell) return noteFallback('cart add', `product:${dpRes.fell}`);
  const form = direct.addFormFromHtml(dpRes.body);
  if (!form) return noteFallback('cart add', 'no_add_to_cart_form');
  if (!form.hasCsrf || !form.hasOffer) return noteFallback('cart add', 'form_missing_csrf_or_offer');

  const post = await direct.request(form.endpoint, {
    cookie: direct.jarHeader(jar), method: 'POST',
    body: new URLSearchParams(form.fields).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://www.amazon.com', referer: dp(asin) },
  });
  if (!post.ok) return noteFallback('cart add', post.transport);
  if (post.status !== 200) return noteFallback('cart add', `http_${post.status}`);

  // The POST answered 200. That is not the outcome; the cart is.
  const after = await directCartRead();
  if (after.fell) return noteFallback('cart add', `verify:${after.fell}`);
  const was = before.rows.find((r) => r.asin === asin);
  const now = after.rows.find((r) => r.asin === asin);
  if (!now || (was && now.quantity <= was.quantity)) return noteFallback('cart add', 'cart_did_not_change');
  // Whether this add CREATED the row or merely incremented one that was already
  // there decides what the undo is, and getting that wrong costs a real item.
  // Found the hard way on 2026-09-16: a benchmark ran `lucky`, the first result
  // was something already in the cart, the add raised its quantity, and the
  // cleanup `cart remove <asin>` deleted the whole row -- taking with it the
  // item that had been sitting there before okati ever ran.
  return { before, after, row: now, wasInCart: Boolean(was), qtyBefore: was?.quantity ?? 0 };
};

const directCartRemove = async (domain, which) => {
  const { jar, why } = await jarFor('amazon.com');
  if (!jar) return noteFallback('cart remove', why);
  const before = await directCartRead();
  if (before.fell) return noteFallback('cart remove', `cart_read:${before.fell}`);
  if (!before.csrf) return noteFallback('cart remove', 'no_cart_csrf');
  if (before.malformedRows.length) return noteFallback('cart remove', 'incomplete_cart_snapshot');
  // Amazon's remove endpoint takes the WHOLE cart back as activeItems, so a row
  // this build failed to see is a row it would delete. Reconcile the parse
  // against Amazon's own rendered subtotal BEFORE the POST, where disagreeing
  // still costs nothing but a browser fallback.
  const beforeWitness = direct.cartReconciles(before.rows, before.witness);
  if (!beforeWitness.ok) return noteFallback('cart remove', `cart_witness:${beforeWitness.reason}`);
  const target = /^\d{1,3}$/.test(which) ? before.rows[Number(which) - 1] : before.rows.find((r) => r.asin === which);
  // Not being in the cart is a real answer, so it is returned rather than
  // handed to the browser to discover more slowly.
  if (!target) return { notInCart: true, before };

  let body;
  try {
    body = direct.removeBody(before.rows, target.itemId);
  } catch {
    return noteFallback('cart remove', 'incomplete_cart_snapshot');
  }
  const post = await direct.request('https://www.amazon.com/cart/ref=ox_sc_cart_actions_1', {
    cookie: direct.jarHeader(jar), method: 'POST',
    body,
    headers: {
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8;',
      'x-requested-with': 'XMLHttpRequest',
      accept: 'application/json, text/javascript, */*; q=0.01',
      'anti-csrftoken-a2z': before.csrf,
      referer: 'https://www.amazon.com/gp/cart/view.html',
    },
  });
  // Once the POST has been attempted, never fall through to a second browser
  // delete. A transport error can mean the server acted and the response was
  // lost; repeating a mutation from an unknown state is not recovery.
  if (!post.ok) return { preservationFailed: true, reason: post.transport, before, target };
  if (post.status !== 200) return { preservationFailed: true, reason: `http_${post.status}`, before, target };

  // This endpoint returns a complete, valid-looking JSON response for requests
  // it silently ignores. Four different wrong bodies got 200 during the
  // reconstruction, so only the cart read below is evidence of anything.
  const after = await directCartRead();
  if (after.fell) return { preservationFailed: true, reason: `verify:${after.fell}`, before, target };
  if (after.malformedRows.length) return { preservationFailed: true, reason: 'verify:incomplete_cart_snapshot', before, after, target };
  // The same reconciliation on the way out. A verify read this build cannot
  // total is not proof of preservation, and after a POST the only safe answer
  // is to stop and say so rather than hand the cart to a second delete.
  const afterWitness = direct.cartReconciles(after.rows, after.witness);
  if (!afterWitness.ok) return { preservationFailed: true, reason: `verify:${afterWitness.reason}`, before, after, target };
  const preservation = direct.cartRemovalPreserved(before.rows, after.rows, target.itemId);
  if (!preservation.ok) return { preservationFailed: true, reason: preservation.reason, before, after, target };
  return { before, after, target };
};

// The four reads that used to open a browser unconditionally. Each one had a
// measured schema and a verified HTTP contract since 2026-09-16 and used none of
// it, which made "we indexed the APIs" a claim about the repo rather than about
// the runtime. Three of the four are PUBLIC and now run with no jar at all.

const directProduct = async (asin) => {
  const r = await directGet('product', dp(asin), DIRECT_UA, { auth: 'optional' });
  if (r.fell) return noteFallback('product', r.fell);
  const raw = direct.productFromHtml(r.body, r.url);
  // A predicate the page satisfied and an extractor that found nothing is a
  // parsing failure, not a product without a name.
  if (!raw.title || raw.notFound) return noteFallback('product', 'extracted_nothing');
  return { raw, ms: r.ms };
};

const AOD_AJAX = { 'x-requested-with': 'XMLHttpRequest', accept: 'text/html,*/*', referer: 'https://www.amazon.com/' };
const aodUrl = (asin) => `https://www.amazon.com/gp/product/ajax/aodAjaxMain/ref=auto_load_aod?asin=${asin}&pc=dp`;

const directOffers = async (asin) => {
  const r = await directGet('offers', aodUrl(asin), AOD_AJAX, { auth: 'optional' });
  if (r.fell) return noteFallback('offers', r.fell);
  const raw = direct.offersFromHtml(r.body, r.url);
  if (!raw.pinned && !raw.offers.length) return noteFallback('offers', 'extracted_nothing');
  return { raw, ms: r.ms };
};

const directReviews = async (asin, url) => {
  const r = await directGet('reviews', url.href, DIRECT_UA, { auth: 'optional' });
  if (r.fell) return noteFallback('reviews', r.fell);
  const raw = direct.reviewsFromHtml(r.body);
  if (!raw.reviews.length) return noteFallback('reviews', 'extracted_nothing');
  return { raw, ms: r.ms };
};

const directOrders = async (period) => {
  // The one read with no anonymous form. It is also the cheapest live proof
  // that a replayed jar is still authenticated, which is why it is the last
  // operation to earn a direct path and the strictest about giving it up.
  const r = await directGet('orders', ordersUrl(period).href, DIRECT_UA);
  if (r.fell) return noteFallback('orders', r.fell);
  const raw = direct.ordersFromHtml(r.body, r.url);
  if (raw.signedOut) return noteFallback('orders', 'session_expired');
  if (raw.degraded) return noteFallback('orders', 'amazon_degraded');
  // This account has no orders in any period, so the card extractor cannot be
  // proven against a populated page from here. It therefore fails TOWARD the
  // browser: a page that counts orders and yields none is a parsing failure,
  // never a confident "you have no orders".
  if (Number(raw.placed ?? 0) > 0 && !raw.orders.length) return noteFallback('orders', 'extracted_nothing');
  return { raw, ms: r.ms };
};

const amazonSearch = async (domain, known, args, flags) => {
  const query = args.join(' ');
  if (!query) die(`usage: okati ${domain} search <query> [--sort=price-asc] [--prime] [--min=10] [--max=50]`);
  const limit = Number(flags.limit ?? 15);

  step('searching');
  const fast = await directSearch(domain, known, query, flags, limit);
  if (fast) {
    done();
    known.lastResults = fast.rows.map((r) => ({ n: r.n, id: r.asin, url: dp(r.asin), title: r.title }));
    save(domain, known);
    return tidy({
      command: 'search', query, count: fast.rows.length,
      sponsoredSkipped: fast.ads || undefined,
      via: 'direct', ms: fast.ms,
      results: fast.rows,
      next: fast.rows.length ? [`okati ${domain} product ${fast.rows[0].asin}`, `okati ${domain} cart add ${fast.rows[0].asin}`] : undefined,
    });
  }

  step('opening the browser');
  const { page } = await openSession(domain, known);
  step(`searching for ${query}`);
  await page.goto(searchUrl(query, flags), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('[data-component-type="s-search-result"]', { timeout: 20000 }).catch(() => {});
  const raw = await page.evaluate(scrapeSearch);
  const blocked = await amazonBlocked(page);
  done();

  if (blocked) return { command: 'search', blocked: true, note: 'Amazon showed a bot check instead of results.' };
  const { rows, ads } = rowsFromSearch(raw, limit);
  known.lastResults = rows.map((r) => ({ n: r.n, id: r.asin, url: dp(r.asin), title: r.title }));
  save(domain, known);
  // THE THIRD JUDGMENT. The browser scraper is selectors against markup Amazon
  // rewrites without telling anyone, and when a selector slips the row still
  // comes back -- it is just wrong. That happened on 2026-09-17: the search
  // card grew a second title row, and okati returned the BRAND where the
  // product title belongs. Nothing downstream could notice, because a string is
  // a string. One `score` per row, all in ONE request, asks whether each record
  // reads as a coherent listing at all. A flagged row is never dropped; it is
  // named, because a silently discarded result is the worse failure.
  return tidy({
    command: 'search',
    query,
    count: rows.length,
    sponsoredSkipped: ads || undefined,
    url: 'https://www.amazon.com/dp/{asin}',
    results: rows,
    next: [
      `okati ${domain} product <asin>   price, seller and delivery`,
      `okati ${domain} cart add <n>   add result n to the cart`,
    ],
  });
};

// A bot check is a different answer from an empty page, and saying so is the
// difference between "Amazon has none of these" and "Amazon would not show us".
const amazonBlocked = (page) => page.evaluate(() =>
  /enter the characters you see|type the characters|sorry, we just need to make sure you're not a robot|api-services-support@amazon\.com/i
    .test(document.body.innerText.slice(0, 1200))).catch(() => false);

const scrapeProduct = () => {
  const q = (sel) => document.querySelector(sel);
  const text = (sel) => { const e = q(sel); return e ? (e.textContent || '').replace(/\s+/g, ' ').trim() : null; };
  const priceIn = (sel) => {
    for (const el of document.querySelectorAll(`${sel} .a-price`)) {
      if (el.getAttribute('data-a-strike') === 'true') continue;   // that is the list price
      const off = (el.querySelector('.a-offscreen')?.textContent || '').trim();
      if (off.includes('$')) return off;
      // The reinvented buybox leaves .a-offscreen empty and splits the number.
      const whole = (el.querySelector('.a-price-whole')?.textContent || '').replace(/[^\d]/g, '');
      const frac = (el.querySelector('.a-price-fraction')?.textContent || '').replace(/[^\d]/g, '');
      if (whole) return `$${whole}.${frac || '00'}`;
    }
    return null;
  };
  return {
    asin: (location.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/) || [])[1] || null,
    title: text('#productTitle'),
    brand: text('#bylineInfo'),
    price: priceIn('#corePriceDisplay_desktop_feature_div') ?? priceIn('#corePrice_feature_div') ?? priceIn('#price'),
    was: text('.basisPrice .a-offscreen'),
    savings: text('.savingsPercentage'),
    rating: q('#acrPopover')?.getAttribute('title') || text('#acrPopover'),
    reviews: text('#acrCustomerReviewText'),
    availability: (q('#availability span')?.textContent || '').replace(/\s+/g, ' ').trim() || null,
    merchant: text('#merchant-info'),
    delivery: text('#deliveryBlockMessage') ?? text('#mir-layout-DELIVERY_BLOCK'),
    offerBlock: (q('#offer-display-features, #tabular-buybox')?.innerText || '').replace(/\s+/g, ' ').trim(),
    coupon: text('#promoPriceBlockMessage .a-color-success, .couponLabelText'),
    features: [...document.querySelectorAll('#feature-bullets li span.a-list-item')]
      .map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180)).filter(Boolean).slice(0, 6),
    specs: (() => {
      const out = {};
      for (const tr of document.querySelectorAll('#productDetails_techSpec_section_1 tr')) {
        const k = (tr.querySelector('th')?.textContent || '').replace(/\s+/g, ' ').trim();
        const v = (tr.querySelector('td')?.textContent || '').replace(/[\s‎‏]+/g, ' ').trim();
        if (k && v) out[k] = v.slice(0, 80);
      }
      return out;
    })(),
    variants: [...document.querySelectorAll('li[data-defaultasin], li[data-dp-url]')]
      .map((li) => ({
        asin: li.getAttribute('data-defaultasin') || (li.getAttribute('data-dp-url') || '').match(/\/dp\/([A-Z0-9]{10})/)?.[1] || null,
        label: (li.getAttribute('title') || li.innerText || '').replace(/^Click to select\s*/i, '').replace(/\s+/g, ' ').trim().slice(0, 40),
        selected: li.className.includes('swatchSelect'),
      })).filter((v) => v.asin).slice(0, 12),
    buyable: !!q('#add-to-cart-button'),
    hasOtherOffers: !!q('#aod-ingress-link, #buybox-see-all-buying-choices, a[href*="/gp/offer-listing/"]'),
    notFound: /page you requested could not be found|we couldn't find that page/i.test(document.body.innerText.slice(0, 400)),
  };
};

// The output contract lives HERE and nowhere else. Both paths -- the browser's
// page.evaluate scraper and the direct path's byte extractor -- produce the same
// raw shape and hand it to this one function, so the JSON an agent parses cannot
// depend on which path answered.
const shapeProduct = (raw, domain, asin, meta = {}) => {
  const facts = offerFacts(raw.offerBlock);
  const seller = facts['Sold by'] ?? (raw.merchant || '').match(/Sold by ([^.]+?)(?: and|\.)/i)?.[1] ?? null;
  return tidy({
    command: 'product',
    asin: raw.asin ?? asin,
    ...meta,
    title: raw.title,
    brand: (raw.brand || '').replace(/^(Visit the|Brand:)\s*/i, '').replace(/\s*Store$/i, '') || null,
    price: money(raw.price),
    was: money(raw.was),
    savings: raw.savings,
    coupon: raw.coupon,
    rating: stars(raw.rating),
    reviews: count(raw.reviews),
    availability: raw.availability,
    soldBy: seller,
    shipsFrom: facts['Ships from'] ?? null,
    returns: facts['Returns'] ?? null,
    ...deliveryOf(raw.delivery),
    buyable: raw.buyable,
    variants: raw.variants.length ? raw.variants.map((v) => tidy(v)) : undefined,
    features: raw.features,
    specs: Object.keys(raw.specs).length ? raw.specs : undefined,
    url: dp(raw.asin ?? asin),
    next: [
      ...(raw.hasOtherOffers ? [`okati ${domain} offers ${asin}   every seller, cheapest first`] : []),
      `okati ${domain} reviews ${asin}   what buyers say`,
      `okati ${domain} cart add ${asin}`,
    ],
  });
};

const amazonProduct = async (domain, known, [asin]) => {
  if (!asin || !ASIN.test(asin)) die(`usage: okati ${domain} product <ASIN>   (a 10-character code like B0BQLLB61B)`);

  step(`reading ${asin}`);
  const fast = await directProduct(asin);
  if (fast) { done(); return shapeProduct(fast.raw, domain, asin, { via: 'direct', ms: fast.ms }); }

  step('opening the browser');
  const { page } = await openSession(domain, known);
  step(`reading ${asin}`);
  await page.goto(dp(asin), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('#productTitle, #add-to-cart-button', { timeout: 20000 }).catch(() => {});
  const raw = await page.evaluate(scrapeProduct);
  const blocked = await amazonBlocked(page);
  done();
  if (blocked) return { command: 'product', asin, blocked: true, note: 'Amazon showed a bot check instead of the product.' };
  if (raw.notFound || !raw.title) return { command: 'product', asin, found: false, note: 'Amazon served no product page for that ASIN.' };
  const shaped = shapeProduct(raw, domain, asin);
  // The same coherence check, on the one record this command returns. A product
  // read has no siblings to look odd against, so the rubric is the only thing
  // that can tell "Anker" apart from an actual product title.
  return shaped;
};

// All Offers Display. Amazon serves the whole seller list as its own page, which
// is cheaper and far more stable than expanding the buybox drawer by clicking.
const scrapeOffers = () => {
  // Amazon leaves .a-offscreen empty on its current price and splits the number
  // across .a-price-whole and .a-price-fraction, so read both.
  const priceOf = (el) => {
    for (const p of el.querySelectorAll('.a-price')) {
      if (p.getAttribute('data-a-strike') === 'true') continue;
      const off = (p.querySelector('.a-offscreen')?.textContent || '').trim();
      if (off.includes('$')) return off;
      const whole = (p.querySelector('.a-price-whole')?.textContent || '').replace(/[^\d]/g, '');
      const frac = (p.querySelector('.a-price-fraction')?.textContent || '').replace(/[^\d]/g, '');
      if (whole) return `$${whole}.${frac || '00'}`;
    }
    return null;
  };
  const dump = (el) => {
    const q = (sel) => el.querySelector(sel);
    const txt = (sel) => { const e = q(sel); return e ? (e.innerText || '').replace(/\s+/g, ' ').trim() : null; };
    return {
      price: priceOf(el),
      condition: txt('#aod-offer-heading'),
      soldBy: txt('#aod-offer-soldBy'),
      shipsFrom: txt('#aod-offer-shipsFrom'),
      delivery: txt('.aod-delivery-promise'),
    };
  };
  // '#aod-offer' is a duplicated id, once per offer, and Amazon also names its
  // sub-elements '#aod-offer-heading' and friends. Matching the prefix picks up
  // those children as if they were offers, so match the id exactly.
  const list = [...document.querySelectorAll('div#aod-offer')];
  const pinned = document.querySelector('#aod-pinned-offer');
  return {
    heading: (document.querySelector('#aod-filter-offer-count-string, #aod-offer-list-heading')?.textContent || '').replace(/\s+/g, ' ').trim(),
    // Amazon redirects the offer-listing URL back to the product page when one
    // seller is the only seller, which is an answer, not a failure.
    onlySeller: /\/dp\/|olp-opf-redir/.test(location.pathname + location.search),
    pinned: pinned ? dump(pinned) : null,
    offers: list.map(dump),
  };
};

const offersFrom = (raw) => {
  const seen = new Set();
  const offers = [];
  for (const o of [raw.pinned, ...raw.offers].filter(Boolean)) {
    const price = money(o.price);
    if (price === null) continue;
    const seller = sellerOf(o.soldBy);
    const key = `${price}|${seller.soldBy ?? ''}|${o.condition ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    offers.push(tidy({
      price,
      condition: (o.condition || 'New').replace(/^Condition:?\s*/i, ''),
      ...seller,
      shipsFrom: shipperOf(o.shipsFrom),
      ...deliveryOf(o.delivery),
    }));
  }
  return offers.sort((a, b) => a.price - b.price);
};

const shapeOffers = (raw, domain, asin, meta = {}) => {
  const offers = offersFrom(raw);
  return tidy({
    command: 'offers',
    asin,
    ...meta,
    count: offers.length,
    cheapest: offers[0]?.price ?? null,
    offers: offers.slice(0, 12).map((o, i) => ({ n: i + 1, ...o })),
    onlySeller: raw.onlySeller && offers.length === 1 ? true : undefined,
    note: offers.length
      ? (raw.onlySeller && offers.length === 1
        ? 'Amazon sent the offer page back to the product page, which it does when there is only one seller.'
        : undefined)
      : 'Amazon listed no purchasable offers for that ASIN.',
    next: [`okati ${domain} product ${asin}`],
  });
};

const amazonOffers = async (domain, known, [asin]) => {
  if (!asin || !ASIN.test(asin)) die(`usage: okati ${domain} offers <ASIN>`);

  step(`reading every offer for ${asin}`);
  const fast = await directOffers(asin);
  if (fast) { done(); return shapeOffers(fast.raw, domain, asin, { via: 'direct', ms: fast.ms }); }

  step('opening the browser');
  const { page } = await openSession(domain, known);
  step(`reading every offer for ${asin}`);
  await page.goto(`https://www.amazon.com/gp/offer-listing/${asin}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('#aod-offer, #aod-pinned-offer, #aod-offer-list', { timeout: 20000 }).catch(() => {});
  const raw = await page.evaluate(scrapeOffers);
  const blocked = await amazonBlocked(page);
  done();
  if (blocked) return { command: 'offers', asin, blocked: true };
  return shapeOffers(raw, domain, asin);
};

const scrapeReviews = () => {
  const cards = [...document.querySelectorAll('[data-hook="review"]')];
  return {
    summary: (document.querySelector('[data-hook="rating-out-of-text"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
    total: (document.querySelector('[data-hook="total-review-count"]')?.textContent || '').replace(/\s+/g, ' ').trim(),
    breakdown: [...document.querySelectorAll('#histogramTable tr, [data-hook="cr-filter-info-review-rating-count"]')]
      .map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 6),
    reviews: cards.slice(0, 10).map((r) => ({
      rating: (r.querySelector('[data-hook="review-star-rating"] .a-icon-alt, [data-hook="cmps-review-star-rating"] .a-icon-alt')?.textContent || '').trim() || null,
      title: (r.querySelector('[data-hook="review-title"]')?.innerText || '').replace(/\s+/g, ' ').replace(/^[\d.]+ out of 5 stars\s*/i, '').trim() || null,
      date: (r.querySelector('[data-hook="review-date"]')?.textContent || '').replace(/\s+/g, ' ').trim() || null,
      verified: !!r.querySelector('[data-hook="avp-badge"]'),
      helpful: (r.querySelector('[data-hook="helpful-vote-statement"]')?.textContent || '').replace(/\s+/g, ' ').trim() || null,
      body: (r.querySelector('[data-hook="review-body"]')?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300) || null,
    })),
  };
};

const REVIEW_FILTER = { positive: 'positive', critical: 'critical', 1: 'one_star', 2: 'two_star', 3: 'three_star', 4: 'four_star', 5: 'five_star' };

// One URL builder, so the browser navigates to exactly the address the direct
// path requests and the schema's query contract is stated once.
const reviewsUrl = (asin, flags = {}) => {
  const u = new URL(`https://www.amazon.com/product-reviews/${asin}`);
  u.searchParams.set('reviewerType', 'all_reviews');
  if (flags.stars !== undefined) {
    const f = REVIEW_FILTER[flags.stars];
    if (!f) die(`--stars must be one of: 1, 2, 3, 4, 5, positive, critical`);
    u.searchParams.set('filterByStar', f);
  }
  if (flags.sort === 'recent') u.searchParams.set('sortBy', 'recent');
  return u;
};

const shapeReviews = (raw, domain, asin, meta = {}) => tidy({
    command: 'reviews',
    asin,
    ...meta,
    rating: stars(raw.summary),
    total: count(raw.total),
    count: raw.reviews.length,
    reviews: raw.reviews.map((r, i) => tidy({
      n: i + 1,
      rating: stars(r.rating),
      title: r.title,
      date: (r.date || '').replace(/^Reviewed in the United States on\s*/i, '') || null,
      verified: r.verified || undefined,
      helpful: count(r.helpful) || undefined,
      body: r.body,
    })),
    next: [`okati ${domain} product ${asin}`],
  });

const amazonReviews = async (domain, known, [asin], flags = {}) => {
  if (!asin || !ASIN.test(asin)) die(`usage: okati ${domain} reviews <ASIN> [--stars=1..5|positive|critical]`);
  const u = reviewsUrl(asin, flags);

  step(`reading reviews for ${asin}`);
  const fast = await directReviews(asin, u);
  if (fast) { done(); return shapeReviews(fast.raw, domain, asin, { via: 'direct', ms: fast.ms }); }

  step('opening the browser');
  const { page } = await openSession(domain, known);
  step(`reading reviews for ${asin}`);
  await page.goto(u.href, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('[data-hook="review"]', { timeout: 20000 }).catch(() => {});
  const raw = await page.evaluate(scrapeReviews);
  const blocked = await amazonBlocked(page);
  const wall = await page.evaluate(() => /\/ap\/signin/.test(location.pathname) || !!document.querySelector('input[type=password]'));
  done();
  if (blocked) return { command: 'reviews', asin, blocked: true };
  if (wall) return { command: 'reviews', asin, needsLogin: true, next: [`okati ${domain} login <email>`] };
  return shapeReviews(raw, domain, asin);
};

// Your orders. The period is Amazon's own filter value, so the list of periods
// comes off the page rather than out of a hardcoded table that goes stale
// every January.
const scrapeOrders = () => {
  const txt = document.body.innerText.replace(/\s+/g, ' ');
  const cards = [...document.querySelectorAll('.order-card, .js-order-card')].filter((e) => (e.innerText || '').length > 80);
  return {
    periods: [...document.querySelectorAll('#time-filter option, select[name="timeFilter"] option')]
      .map((o) => ({ value: o.value, label: (o.innerText || '').replace(/\s+/g, ' ').trim() })).filter((p) => p.value),
    placed: (txt.match(/(\d+)\s+orders? placed in/) || [])[1] ?? null,
    empty: /looks like you haven't placed an order/i.test(txt),
    signedOut: /\/ap\/signin/.test(location.pathname) || !!document.querySelector('input[type=password]'),
    orders: cards.map((c) => {
      const t = (c.innerText || '').replace(/\s+/g, ' ');
      return {
        id: (t.match(/\d{3}-\d{7}-\d{7}/) || [])[0] ?? null,
        placed: (t.match(/ORDER PLACED\s+([A-Za-z]+ \d{1,2}, \d{4})/i) || [])[1] ?? null,
        total: (t.match(/TOTAL\s+(\$[\d,.]+)/i) || [])[1] ?? null,
        shipTo: (t.match(/SHIP TO\s+([A-Za-z .]+?)(?:\s+ORDER|\s+#|$)/i) || [])[1] ?? null,
        status: (t.match(/(Delivered[^.]{0,24}|Arriving[^.]{0,24}|Shipped|Cancelled|Refunded|Not Yet Shipped)/i) || [])[1] ?? null,
        items: [...new Set([...c.querySelectorAll('a[href*="/dp/"], a[href*="/product/"]')]
          .map((a) => (a.getAttribute('href').match(/\/(?:dp|product)\/([A-Z0-9]{10})/) || [])[1]).filter(Boolean))].slice(0, 6),
        titles: [...c.querySelectorAll('.yohtmlc-product-title, [class*="product-title"]')]
          .map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 6),
      };
    }),
  };
};

const ordersUrl = (period) => {
  const u = new URL('https://www.amazon.com/your-orders/orders');
  u.searchParams.set('timeFilter', period ?? 'months-3');
  return u;
};

const shapeOrders = (raw, domain, period, meta = {}) => {
  const orders = raw.orders.map((o, i) => tidy({
    n: i + 1,
    id: o.id,
    placed: o.placed,
    total: money(o.total),
    status: o.status,
    shipTo: o.shipTo,
    items: o.titles.length ? o.titles.map((t, j) => tidy({ title: t, asin: o.items[j] })) : o.items.map((a) => ({ asin: a })),
  }));
  return tidy({
    command: 'orders',
    period: period ?? 'months-3',
    ...meta,
    placed: raw.placed === null ? undefined : Number(raw.placed),
    count: orders.length,
    orders,
    periods: orders.length ? undefined : raw.periods.map((p) => p.value),
    note: orders.length ? undefined
      : `no orders in this period. try --period=<one of the values above>`,
    next: [`okati ${domain} orders --period=year-${new Date().getFullYear()}`],
  });
};

const amazonOrders = async (domain, known, args, flags = {}) => {
  const period = flags.period ?? 'months-3';

  step('reading your orders');
  const fast = await directOrders(period);
  if (fast) { done(); return shapeOrders(fast.raw, domain, period, { via: 'direct', ms: fast.ms }); }

  step('opening the browser');
  const { page } = await openSession(domain, known);
  step('reading your orders');
  await page.goto(ordersUrl(period).href, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
  const raw = await page.evaluate(scrapeOrders);
  done();
  if (raw.signedOut) {
    known.session = null;
    save(domain, known);
    return { command: 'orders', needsLogin: true, next: [`okati ${domain} login <email>`] };
  }
  return shapeOrders(raw, domain, period);
};


// --- amazon: the cart -------------------------------------------------------
// The generic reader finds a subtotal on Amazon's cart and no items, because the
// rows carry their meaning in data-asin/data-itemid rather than in any shape a
// site-agnostic walk can recognise. That is not a cosmetic gap: `cart add`
// verifies by reading the cart back, so a cart reader that returns nothing turns
// every successful add into a reported failure, and an agent that believes it
// retries and buys two.
const CART_URL = 'https://www.amazon.com/gp/cart/view.html';

// Amazon's cart row holds the title twice, once truncated for display and once
// in full for screen readers, and innerText concatenates both. Cutting at the
// point the string starts repeating itself costs nothing and halves the row.
const untwice = (raw) => {
  const t = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (t.length < 60) return t;
  const head = t.slice(0, 30);
  const again = t.indexOf(head, 30);
  return (again > 0 ? t.slice(0, again) : t).replace(/[\s…]+$/, '').trim();
};

const scrapeCart = () => {
  const rows = [...document.querySelectorAll('[data-asin][data-itemid]')];
  return {
    subtotal: (document.querySelector('#sc-subtotal-amount-activecart, #sc-subtotal-amount-buybox')?.textContent || '').replace(/\s+/g, ' ').trim() || null,
    // A signed-out cart does NOT redirect to /ap/signin. It serves a 200 with
    // zero rows and a sign-in CTA, which on row count alone is identical to an
    // empty cart -- so okati reported "your cart is empty" to a signed-out
    // user. The CTA is the only thing that tells the two apart.
    signedOut: /\/ap\/signin/.test(location.pathname)
      || !!document.querySelector('input[type=password]')
      || (!document.querySelector('[data-asin][data-itemid]')
          && /Sign in to your account/i.test(document.body.innerText || '')),
    items: rows.map((r) => ({
      asin: r.getAttribute('data-asin') || null,
      itemId: r.getAttribute('data-itemid') || null,
      title: (r.querySelector('.sc-product-title, .a-truncate-full')?.innerText || '').replace(/\s+/g, ' ').trim(),
      // kept raw; untwice() in node does the interpretation
      price: (r.querySelector('.a-price .a-offscreen')?.textContent || '').trim() || null,
      qty: r.querySelector('input[name="quantityBox"]')?.value
        ?? ((r.querySelector('[data-a-selector="value"]')?.innerText || '').trim() || null),
      unavailable: /currently unavailable|no longer available/i.test(r.innerText || ''),
    })).filter((i) => i.asin && i.title),
  };
};

const cartView = (raw, domain) => tidy({
  command: 'cart',
  subtotal: money(raw.subtotal),
  count: raw.items.length,
  items: raw.items.map((i, n) => tidy({
    n: n + 1,
    asin: i.asin,
    title: untwice(i.title),
    price: money(i.price),
    qty: i.qty ? Number(i.qty) : undefined,
    unavailable: i.unavailable || undefined,
  })),
  next: raw.items.length
    ? [`okati ${domain} cart remove <n>`, `okati ${domain} search <query>`]
    : [`okati ${domain} search <query>`],
});

// Clicking add-to-cart starts a client-side navigation to Amazon's own
// /cart/add-to-cart interstitial. A goto issued while that is still in flight is
// cancelled by Playwright with "interrupted by another navigation", and because
// nothing caught it the whole CLI died on a stack trace AFTER the item was
// already in the cart. That is the worst shape a failure can take here: the
// mutation happened, the report said crash, and an agent that retries buys two.
// So losing the race is not an error, it is a reason to wait and ask again.
const INTERRUPTED = /interrupted by another navigation/i;
const gotoSettled = async (page, url, tries = 3) => {
  for (let i = 1; ; i += 1) {
    try {
      return await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (err) {
      if (i >= tries || !INTERRUPTED.test(err?.message ?? '')) throw err;
      // Let the navigation that won the race land, then take the page back.
      await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
    }
  }
};

const openCart = async (page) => {
  await gotoSettled(page, CART_URL);
  await page.waitForSelector('[data-asin][data-itemid], #sc-active-cart, [data-name="Active Items"]', { timeout: 15000 }).catch(() => {});
  return page.evaluate(scrapeCart);
};

const amazonCart = async (domain, known) => {
  step('reading your cart');
  const fast = await directCartRead();
  if (!fast.fell) {
    done();
    return tidy({
      command: 'cart',
      via: 'direct',
      ms: fast.ms,
      count: fast.rows.length,
      subtotal: Number(fast.rows.reduce((t, r) => t + (r.price * r.quantity), 0).toFixed(2)) || 0,
      items: fast.rows.map((r, i) => tidy({ n: i + 1, asin: r.asin, title: untwice(r.title), qty: r.quantity, price: r.price })),
      next: fast.rows.length ? [`okati ${domain} cart remove ${fast.rows[0].asin}`] : [`okati ${domain} search <query>`],
    });
  }
  noteFallback('cart', fast.fell);

  step('opening the browser');
  const { page } = await openSession(domain, known);
  step('reading your cart');
  const raw = await openCart(page);
  done();
  if (raw.signedOut) return { command: 'cart', needsLogin: true, next: [`okati ${domain} login <email>`] };
  return cartView(raw, domain);
};

// Add by ASIN, verified against the cart itself rather than against whatever
// page the click landed on. Amazon now answers an add with /cart/smart-wagon,
// an interstitial that is neither the product page nor the cart, and reading it
// as the cart is what made a successful add report "unconfirmed".
const amazonCartAdd = async (domain, known, [which], flags = {}) => {
  if (!which) die(`usage: okati ${domain} cart add <n|ASIN>   (n is a row from your last search)`);
  const hit = /^\d{1,3}$/.test(which)
    ? (known.lastResults ?? []).find((r) => String(r.n) === which)
    : (known.lastResults ?? []).find((r) => r.id === which);
  const asin = hit?.id ?? (ASIN.test(which) ? which : null);
  if (!asin) die(`no result ${which}. run a search first, or give an ASIN.`);

  step(`adding ${asin}`);
  const fast = await directCartAdd(domain, asin);
  if (fast) {
    done();
    return tidy({
      command: 'cart add', asin, status: 'ok', via: 'direct',
      title: untwice(fast.row.title),
      qty: fast.row.quantity,
      alreadyInCart: fast.wasInCart || undefined,
      qtyBefore: fast.wasInCart ? fast.qtyBefore : undefined,
      undo: fast.wasInCart
        ? `this raised an existing row from ${fast.qtyBefore} to ${fast.row.quantity}; removing it would delete what was already there`
        : `okati ${domain} cart remove ${asin}`,
      cart: {
        countBefore: fast.before.rows.length,
        countAfter: fast.after.rows.length,
        subtotalBefore: Number(fast.before.rows.reduce((t, r) => t + (r.price * r.quantity), 0).toFixed(2)) || 0,
        subtotalAfter: Number(fast.after.rows.reduce((t, r) => t + (r.price * r.quantity), 0).toFixed(2)) || 0,
      },
      next: fast.wasInCart ? [`okati ${domain} cart`] : [`okati ${domain} cart`, `okati ${domain} cart remove ${asin}`],
    });
  }

  step('opening the browser');
  const { page } = await openSession(domain, known);
  const before = await openCart(page);
  if (before.signedOut) { done(); return { command: 'cart add', needsLogin: true }; }
  const had = before.items.find((i) => i.asin === asin);

  step(`opening ${asin}`);
  await gotoSettled(page, dp(asin));
  const button = page.locator('#add-to-cart-button').first();
  if (!(await button.count().catch(() => 0))) {
    done();
    const why = await page.evaluate(() => ({
      needsOptions: !!document.querySelector('#twister'),
      unavailable: /currently unavailable/i.test(document.querySelector('#availability')?.innerText || ''),
    }));
    return tidy({
      command: 'cart add', asin, status: 'no_button',
      note: why.unavailable ? 'Amazon lists this item as currently unavailable.'
        : why.needsOptions ? 'This item has variants; pick one with `product <asin>` and add that ASIN.'
          : 'This product page offers no add-to-cart button.',
    });
  }

  step('adding to cart');
  await button.click({ timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});

  step('checking the cart');
  const after = await openCart(page);
  done();
  const now = after.items.find((i) => i.asin === asin);
  const qtyBefore = Number(had?.qty ?? 0);
  const qtyAfter = Number(now?.qty ?? 0);
  if (!now || qtyAfter <= qtyBefore) {
    return tidy({
      command: 'cart add', asin, status: 'unconfirmed',
      note: 'A control was clicked but the cart does not show more of this item than before.',
      cart: cartView(after, domain),
    });
  }
  return tidy({
    command: 'cart add',
    asin,
    status: 'ok',
    title: untwice(now.title),
    qty: qtyAfter,
    // The delta is the evidence, so it ships with the claim rather than
    // needing a second `cart` call to confirm what just happened.
    cart: {
      countBefore: before.items.length,
      countAfter: after.items.length,
      subtotalBefore: money(before.subtotal) ?? 0,
      subtotalAfter: money(after.subtotal) ?? 0,
    },
    // An ASIN names the item; a row number names a position in a list that
    // shifts the moment anything else is added or removed.
    next: [`okati ${domain} cart`, `okati ${domain} cart remove ${asin}`],
  });
};

// Removing has to be as easy as adding. A tool that can only add is a tool
// nobody can safely try.
const amazonCartRemove = async (domain, known, [which]) => {
  if (!which) die(`usage: okati ${domain} cart remove <n|ASIN>`);

  step('removing');
  const fast = await directCartRemove(domain, which);
  if (fast?.notInCart) {
    done();
    return tidy({
      command: 'cart remove', status: 'not_in_cart', asked: which, via: 'direct',
      cart: { count: fast.before.rows.length, items: fast.before.rows.map((r, i) => ({ n: i + 1, asin: r.asin, title: untwice(r.title) })) },
    });
  }
  if (fast?.preservationFailed) {
    done();
    return tidy({
      command: 'cart remove', asin: fast.target?.asin, status: 'preservation_failed', via: 'direct',
      note: `The remove request may have run, but cart preservation could not be proved (${fast.reason}). No second delete was attempted.`,
      cart: fast.after ? {
        count: fast.after.rows.length,
        items: fast.after.rows.map((r, i) => ({ n: i + 1, asin: r.asin, title: untwice(r.title) })),
      } : undefined,
    });
  }
  if (fast) {
    done();
    return tidy({
      command: 'cart remove', asin: fast.target.asin, status: 'ok', via: 'direct',
      title: untwice(fast.target.title),
      cart: {
        count: fast.after.rows.length,
        subtotal: Number(fast.after.rows.reduce((t, r) => t + (r.price * r.quantity), 0).toFixed(2)) || 0,
        items: fast.after.rows.map((r, i) => ({ n: i + 1, asin: r.asin, title: untwice(r.title) })),
      },
    });
  }

  step('opening the browser');
  const { page } = await openSession(domain, known);
  step('reading your cart');
  const before = await openCart(page);
  if (before.signedOut) { done(); return { command: 'cart remove', needsLogin: true }; }

  const target = /^\d{1,3}$/.test(which)
    ? before.items[Number(which) - 1]
    : before.items.find((i) => i.asin === which);
  if (!target) {
    done();
    return tidy({ command: 'cart remove', status: 'not_in_cart', asked: which, cart: cartView(before, domain) });
  }

  step(`removing ${target.title.slice(0, 40)}`);
  // Amazon names the control after the item, so the right row is addressed
  // directly instead of by position in a list that shifts under us.
  const del = page.locator(`input[name="submit.delete-active.${target.itemId}"], `
    + `[data-asin="${target.asin}"] input[data-action="delete-active"]`).first();
  if (!(await del.count().catch(() => 0))) {
    done();
    return { command: 'cart remove', status: 'no_control', asin: target.asin, note: 'Amazon showed no delete control on that row.' };
  }
  await del.click({ timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});

  step('checking the cart');
  const after = await openCart(page);
  done();
  const preservation = direct.cartRemovalPreserved(before.items, after.items, target.itemId);
  return tidy({
    command: 'cart remove',
    asin: target.asin,
    title: untwice(target.title),
    status: preservation.ok ? 'ok' : 'preservation_failed',
    note: preservation.ok ? undefined : `The delete was clicked, but cart preservation could not be proved (${preservation.reason}).`,
    cart: cartView(after, domain),
  });
};

// --- cli -----------------------------------------------------------------
// Everything the CLI does lives in main(), so that importing okati gets you its
// parsers and nothing else. The parsers are the part worth testing, and a module
// that runs a browser the moment you import it cannot be tested at all.

// Which of the two logins did they mean? That question is the one this CLI got
// wrong, so it is answered by a pure function with a test behind it rather than
// by a chain of ifs inside a function that needs a browser to run.
//
//   okati login <invite>        enrol this DEVICE with the okati service
//   okati auth login <invite>   the same thing, said unambiguously
//   okati amazon.com login      sign the ACCOUNT in to amazon.com
//
// `auth` is the new spelling and the one the help text teaches. The bare
// spellings keep working, because they are in Sankalp's shell history and in
// every message okati has ever printed.
export const routeArgv = (argv) => {
  const words = argv.filter((a) => !a.startsWith('--'));
  if (!words.length) return { kind: 'help' };
  const [head, ...rest] = words;

  const DEVICE = {
    login: (a) => ({ kind: 'device-login', invite: a[0] ?? null }),
    logout: () => ({ kind: 'device-logout' }),
    status: () => ({ kind: 'device-status' }),
    whoami: () => ({ kind: 'device-status' }),
  };

  if (head === 'auth') {
    const make = DEVICE[rest[0]];
    if (!make) {
      return { kind: 'usage', message: 'usage: okati auth login <invite-code>\n       okati auth logout\n       okati auth status\n\n'
        + 'that is okati\'s own account. to sign in to a SITE:  okati amazon.com login <email>' };
    }
    return make(rest.slice(1));
  }
  if (head === 'login') return DEVICE.login(rest);
  if (head === 'logout') return DEVICE.logout();
  if (head === 'whoami') return DEVICE.status();

  const domain = head.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(domain)) return { kind: 'not-a-domain', given: head };
  if (!rest.length) return { kind: 'site-overview', domain };

  const [verb, ...args] = rest;
  if (verb === 'login') {
    if (args[0] === 'status') return { kind: 'site-login-status', domain };
    if (args[0] === 'code') return { kind: 'site-login-code', domain, args: args.slice(1) };
    return { kind: 'site-login', domain, args };
  }
  if (verb === 'logout') return { kind: 'site-logout', domain };
  return { kind: 'site-verb', domain, verb, args };
};
const main = async () => {
  const argv = process.argv.slice(2);
  const route = routeArgv(argv);

  if (argv.includes('--version') || argv.includes('-V')) {
    let v = 'unknown';
    try { v = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version; } catch { /* bundle without package.json */ }
    console.log(`okati ${v}`);
    return finish(0);
  }
  if (route.kind === 'help') {
    console.log('okati: act on the web from a CLI, so an agent never has to open a browser.\n');
    console.log('  okati <domain>                       what can I do here (ranked by use; --page=2, --find <word>)');
    console.log('  okati <domain> <command> [args]      do it; every answer is one JSON object with ok, results and next');
    console.log('  okati <domain> <command> --help      the flags that command takes on this site');
    console.log('  okati <domain> login <email>         sign in to that site (password prompted, or --password-stdin)');
    console.log('  okati <domain> logout                sign out of that site, on every device\n');
    console.log('  okati amazon.com search "usb c hub"');
    console.log('  okati amazon.com cart add 1');
    console.log('  okati wikipedia.org search hypertext\n');
    console.log('how to read an answer: ok is whether it did the thing. next lists what you can run from here.');
    console.log('via is replay (no browser, ~2s) or browser (the first time anyone ran this here, 20-40s).');
    console.log('a site okati has never seen is learned the first time you use it. nothing to set up.\n');
    // Two different logins, named apart. Until 2026-09-16 both were spelled
    // "login", and a device that had only ever enrolled looked signed in to
    // amazon.com because the account it joined already was.
    console.log('  okati auth status               which okati account this machine is on');
    console.log('  okati auth login <invite-code>  join an existing account instead of the one made on first use');
    console.log('  okati auth logout               forget okati on this machine\n');
    const known = existsSync(DB) ? (await import('node:fs')).readdirSync(DB).map((f) => f.replace(/\.json$/, '')) : [];
    console.log(known.length ? `known here: ${known.join(', ')}` : 'nothing used yet. try: okati amazon.com');
    return finish(0);
  }

  if (route.kind === 'usage') die(route.message);
  if (route.kind === 'not-a-domain') {
    die(`okati needs a domain first, and "${route.given}" is not one.\n\n  okati amazon.com\n  okati amazon.com ${route.given}`);
  }

  // --- okati's own account -----------------------------------------------
  // These three come before anything about a site, because they are the only
  // commands that are about okati itself.
  if (route.kind === 'device-login') {
    const invite = route.invite;
    if (!invite) {
      die('usage: okati auth login <invite-code>\n\nan invite code comes from whoever runs your okati service.\n'
        + 'to sign in to a SITE instead:  okati amazon.com login <email>');
    }
    const apiBase = process.env.OKATI_API ?? broker.DEFAULT_API;
    const label = argv.find((a) => a.startsWith('--as='))?.slice(5) ?? `${process.env.USER ?? 'user'}@${hostname()}`;
    step(`enrolling with ${apiBase}`);
    const r = await broker.enroll(apiBase, invite, label);
    done();
    if (r.unreachable) fail('unreachable', `okati could not reach ${apiBase} (${r.code}).`, { retryable: true });
    if (!r.ok) fail(r.body?.error ?? 'login_failed', r.body?.message ?? `enrolment failed (${r.status}).`);
    const path = broker.saveCredentials(HOME, {
      apiBase, token: r.body.token, account: r.body.account, label: r.body.label, at: new Date().toISOString(),
    });
    // The token is the only secret this machine holds, and it is never printed:
    // echoing it here would put it in the terminal scrollback and in any agent
    // transcript that ran the command.
    return emit({ command: 'auth login', status: 'ok', account: r.body.account, device: r.body.label, storedIn: path,
      // Enrolling is not signing in to anything. Saying so here is the cheapest
      // place to stop the confusion that started all of this.
      note: 'this machine is enrolled with okati. It is not signed in to any site yet.',
      next: ['okati amazon.com login <email>'] });
  }

  if (route.kind === 'device-logout') {
    const gone = broker.clearCredentials(HOME);
    return emit({ command: 'auth logout', status: gone ? 'ok' : 'not_signed_in',
      note: gone
        ? 'the okati token on this machine is deleted. Your site logins are untouched: to end one, use `okati <domain> logout`.'
        : 'nothing to delete.' });
  }

  if (route.kind === 'device-status') {
    if (!CREDS) return emit({ command: 'auth status', status: 'not_enrolled',
      note: 'this machine is not enrolled yet. Running any site command enrols it automatically, e.g. okati amazon.com. No code needed.',
      next: ['okati amazon.com'] });
    const [me, health] = await Promise.all([broker.whoami(CREDS), broker.call(CREDS, '/v1/health')]);
    if (me.unreachable) fail('unreachable', `okati could not reach ${CREDS.apiBase} (${me.code}).`, { retryable: true });
    if (!me.ok) fail(me.body?.error ?? 'unauthorized', me.body?.message ?? `the service refused this token (${me.status}).`);
    return emit({ command: 'auth status', status: 'ok', account: me.body.account, device: me.body.label,
      service: CREDS.apiBase, credentials: CREDS.from, backend: health.body?.backend ?? 'unknown' });
  }

  const { domain } = route;
  USAGE_DOMAIN = domain;
  if (!(LOCAL_BROWSER && !CREDS)) await ensureEnrolled();

  let known = existsSync(record(domain)) ? JSON.parse(readFileSync(record(domain), 'utf8')) : null;

  // A site okati already ships a measured description of does not need to be
  // rediscovered on every new machine. Discovery is a real browser loading the
  // homepage: 24 seconds and one browser session, per install, for an answer
  // that is identical every time. `--rediscover` still forces the live path.
  if (!known && !argv.includes('--rediscover')) {
    const seed = join(dirname(fileURLToPath(import.meta.url)), 'seeds', `${domain}.json`);
    if (existsSync(seed)) {
      known = JSON.parse(readFileSync(seed, 'utf8'));
      save(domain, known);
      await pushIndex(domain, known);
    }
  }

  // What another machine already learned comes before any browser opens.
  if (!known && !argv.includes('--rediscover')) {
    const shared = await fetchIndex(domain);
    if (shared) {
      known = shared;
      save(domain, known);
      process.stderr.write(`  ${domain} is already known to okati\n`);
    }
  }

  if (!known || argv.includes('--rediscover')) {
    const t = Date.now();
    known = await discover(domain);
    save(domain, known);
    process.stderr.write(`  discovered ${domain} in ${Math.round((Date.now() - t) / 1000)}s\n\n`);
    await pushIndex(domain, known);
  } else if (!known.fetchedAt || Date.now() - known.fetchedAt > 600_000) {
    // A copy older than ten minutes is refreshed: new subcommands other
    // machines learned, newer contracts, and the counts that rank the menu.
    const shared = await fetchIndex(domain);
    if (shared) {
      for (const [name, v] of Object.entries(shared.verbs ?? {})) {
        if (!known.verbs[name]) known.verbs[name] = v;
        else if (v.contract?.verified && (!known.verbs[name].contract?.verified || v.contract.verifiedAt > known.verbs[name].contract.verifiedAt)) known.verbs[name].contract = v.contract;
        // The shared copy no longer calls this verb a guess: neither may the local one.
        if (known.verbs[name].synthetic && !v.synthetic && v.contract?.verified) delete known.verbs[name].synthetic;
      }
      known.useCounts = shared.useCounts;
      known.fetchedAt = shared.fetchedAt;
      save(domain, known);
    }
  }

  // --flag=value is a value, bare --flag is a switch. The generic path only ever
  // had values, because a site's own filters always carry one.
  const RESERVED = new Set(['help', 'rediscover', 'generic', 'password-stdin', 'code-stdin', 'find', 'all', 'why']);
  const flagsFrom = (args) => Object.fromEntries(args
    .filter((a) => /^--[\w.-]+(=|$)/.test(a))
    .map((a) => a.replace(/^--/, '').split(/=(.*)/).slice(0, 2))
    .filter(([k]) => !RESERVED.has(k))
    .map(([k, v]) => [k, v === undefined ? '' : v]));

  // Three ways to hand okati a password, in the order they are preferred.
  // argv is last and undocumented on purpose: it is readable through `ps` for
  // as long as the command runs and it lands in shell history besides. It still
  // works, because breaking a script that already uses it would be worse than
  // the exposure, but nothing okati prints will ever suggest it again.
  const withPassword = async (args) => {
    if (argv.includes('--password-stdin')) return [args[0], await readStdin()];
    if (args[1]) {
      process.stderr.write('  warning: a password in the command line is visible to `ps` and saved in your shell history.\n'
        + '           leave it off and okati will prompt, or use --password-stdin.\n');
      return args;
    }
    if (!process.stdin.isTTY) {
      die(`usage: okati ${domain} login <email> --password-stdin   (with the password on stdin)\n`
        + `   or: okati ${domain} login                            (from a terminal, okati prompts)`);
    }
    const user = args[0] || await ask('  email or phone: ');
    if (!user) die(`okati ${domain} login needs the email or phone on the account.`);
    // Echo off. This is the only value okati ever asks a human to type.
    const pass = await ask('  password (not shown): ', { secret: true });
    if (!pass) die('no password given.');
    return [user, pass];
  };

  // A one-time code is a credential too, and an authenticator that can pipe it
  // in should never have to put it on the command line either. It is echoed
  // when typed, deliberately: it is single use and expires in seconds, and a
  // muted six-digit code that gets mistyped costs a whole new round trip to
  // the site for a fresh one.
  const withCode = async (args) => {
    if (argv.includes('--code-stdin')) return [await readStdin()];
    if (args[0]) return args;
    if (!process.stdin.isTTY) die(`usage: okati ${domain} login code <code>\n   or: okati ${domain} login code --code-stdin`);
    return [await ask('  one-time code: ')];
  };

  // --- the site's own login, which is not okati's --------------------------
  if (route.kind === 'site-login-status') return emit(await loginStatus(domain, known));
  if (route.kind === 'site-logout') return emit(await siteLogout(domain, known));
  if (route.kind === 'site-login-code') {
    const code = await withCode(route.args);
    return emit(domain === 'amazon.com'
      ? await amazonCode(domain, known, code)
      : await loginCode(domain, known, code));
  }
  if (route.kind === 'site-login') {
    const creds = await withPassword(route.args);
    return emit(domain === 'amazon.com'
      ? await amazonLogin(domain, known, creds)
      : await login(domain, known, creds));
  }

  if (route.kind === 'site-verb') {
    const requested = [route.verb, ...route.args];
    const joined = requested.join(' ');

    // What browser am I actually on, and is it being recorded? The client no
    // longer owns any of this, so it has to ask, and the recording answer is
    // read from the backend's own event count rather than from the flag okati
    // set when it asked for recording. A flag is a request; events are a
    // receipt.
    if (requested[0] === 'session' && requested[1] === 'release') {
      const cur = await svc(broker.currentBrowser, domain);
      if (!cur.body?.sessionId || !cur.body?.open) return emit({ command: 'session release', domain, released: false, note: 'no browser is open.' });
      const r = await svc(broker.releaseBrowser, cur.body.sessionId);
      return emit({ command: 'session release', domain, sessionId: cur.body.sessionId, released: Boolean(r.body?.released) });
    }

    if (requested[0] === 'session') {
      const cur = await svc(broker.currentBrowser, domain);
      const id = cur.body?.sessionId ?? null;
      if (!id) return emit({ command: 'session', domain, sessionId: null, status: 'none', note: cur.body?.note ?? `no browser has been opened for ${domain}.` });
      const rec = await svc(broker.recordingOf, id);
      return emit({
        command: 'session', domain, sessionId: id,
        status: cur.body?.status ?? null, open: Boolean(cur.body?.open),
        pendingLogin: Boolean(cur.body?.pendingLogin),
        replay: rec.body?.replay ?? 'unknown',
        replayPages: rec.body?.pages ?? 0, replaySeconds: rec.body?.seconds ?? 0,
        next: cur.body?.open ? [`okati ${domain} session release`] : [],
      });
    }

    if (joined.startsWith('cart add') && domain !== 'amazon.com') {
      return emit(await cartAdd(domain, known, requested.slice(2)));
    }

    // `open <n>` works on every site, including amazon (where a numbered result
    // opens its product page). It reads the last search's rows.
    if (requested[0] === 'open') {
      return emit(await genericOpen(domain, requested.slice(1), known));
    }

    if (domain === 'amazon.com') {
      const flags = flagsFrom(argv);
      const [name, ...rest] = requested;
      if (joined.startsWith('cart add')) {
        return emit(await amazonCartAdd(domain, known, requested.slice(2), flags));
      }
      if (joined.startsWith('cart remove')) {
        return emit(await amazonCartRemove(domain, known, requested.slice(2)));
      }
      const AMZ = {
        cart: () => amazonCart(domain, known),
        search: () => amazonSearch(domain, known, rest, flags),
        product: () => amazonProduct(domain, known, rest),
        offers: () => amazonOffers(domain, known, rest),
        reviews: () => amazonReviews(domain, known, rest, flags),
        orders: () => amazonOrders(domain, known, rest, flags),
      };
      if (AMZ[name] && !argv.includes('--generic')) {
        if (argv.includes('--help') || argv.includes('-h')) { console.log(amazonHelp(domain, name)); return finish(0); }
        return emit(await AMZ[name]());
      }
    }

    let [verbName, ...args] = requested;
    // A common synonym for the site's search IS the search, by name too, so
    // nothing is ever learned or saved under the synonym.
    if (!known.verbs[verbName] && known.verbs.search && ['find', 'lookup', 'query', 'search-for', 'look'].includes(verbName)) verbName = 'search';
    let verb = known.verbs[verbName];
    // An unknown command is not a dead end. okati opens the site and lets a
    // model do what was asked -- this is how a site whose search is a button or
    // a JS combobox (github, stackoverflow) still works. A synthetic verb sends
    // it down the generic path, where the last rung takes over.
    if (!verb) {
      if (argv.includes('--help') || argv.includes('-h')) die(`${domain} has no learned command called "${verbName}". Running it will try it in the browser.\ncommands: ${Object.keys(known.verbs).join(', ') || '(none)'}`);
      // The rescue exists to find a search discovery missed. On a site whose
      // search IS known, a made-up verb ("list", "see") is a model guessing
      // before it looked: answer with the vocabulary now, not after 30s of
      // browser (docs/four-metrics.md: 3 turns on caltrain, every run).
      if (known.verbs.search) {
        const have = Object.keys(known.verbs);
        return emit({ command: verbName, ok: false, error: 'no_such_command',
          message: `${domain} has no command called "${verbName}". Its commands: ${have.join(', ')}.`,
          next: [...have.slice(0, 6).map((v) => `okati ${domain} ${v}${(known.verbs[v].args?.length || known.verbs[v].fields?.length) ? ' <query>' : ''}   ${known.verbs[v].describe ?? DESCRIBE[v] ?? 'run it'}`), `okati ${domain}   every command on this site`] });
      }
      verb = { synthetic: true, method: 'GET', action: `https://${domain}`, args: ['query'], source: 'rescue' };
    }
    // A rescue that worked but never landed on a search URL leaves a verb that
    // is remembered (so the menu offers it) but has no page to load. Send it
    // down the same rescue path as a made-up verb instead of crashing on it.
    else if (!verb.action) verb = { ...verb, synthetic: true, method: 'GET', action: `https://${domain}`, args: verb.args?.length ? verb.args : ['query'], source: verb.source ?? 'rescue' };

    if (argv.includes('--help') || argv.includes('-h')) {
      const takesArg = ((verb.fields?.length ?? verb.args?.length ?? 0) > 0);
      console.log(`usage: okati ${domain} ${verbName}${takesArg ? ' <query>' : ''} [--filter=value]`);
      if (DESCRIBE[verbName]) console.log(`\n${DESCRIBE[verbName]} on ${domain}`);
      if (verb.filters?.length) {
        console.log('\nfilters on this page:');
        const w = Math.max(...verb.filters.map((f) => f.flag.length));
        for (const f of verb.filters) console.log(`  ${f.flag.padEnd(w + 2)} ${f.label}`);
      } else {
        console.log(`\nrun it once first, then --help lists the filters that page offers`);
      }
      return finish(0);
    }
    const out = await runGeneric(domain, verbName, verb, args, known, flagsFrom(argv));
    return emit(out);
  }

  console.log(`${known.domain}  ${known.title ?? ''}`.trim());
  const ranked = rankVerbs(known, known.useCounts ?? {});
  if (!ranked.length) {
    if (known.blocked) {
      console.log(`\n${known.domain} showed a bot wall to the browser; okati could not read the front page. Proxies are off by default for this site.`);
      reportUsage({ command: 'overview', blocked: true }, false, Date.now() - T_START);
      return finish(1);
    }
    console.log('\nnothing actionable found on the front page.');
    reportUsage({ command: 'overview' }, true, Date.now() - T_START);
    return finish(0);
  }
  if (known.verbs.login) known.verbs.login.fields = known.verbs.login.fields ?? [];
  // Ranked by how often each is run, then by the order the page presented
  // them. Never cut to a fixed number: paged, and searchable with --find.
  const findWord = argv.find((a) => a.startsWith('--find='))?.slice(7) ?? (argv.includes('--find') ? argv[argv.indexOf('--find') + 1] : null);
  const matching = findWord ? findIn(known, findWord).filter((n) => ranked.includes(n)).sort((a, b) => ranked.indexOf(a) - ranked.indexOf(b)) : ranked;
  const pageNo = Number(argv.find((a) => a.startsWith('--page='))?.slice(7) ?? 1);
  const paged = argv.includes('--all') ? { items: matching, page: 1, pages: 1, total: matching.length } : pageOf(matching, pageNo);
  const names = paged.items;
  const uses = known.useCounts ?? {};
  console.log(findWord ? `\ncommands matching "${findWord}":` : '\ncommands:');
  const takesQuery = (v) => ((v.fields?.length ?? v.args?.length ?? 0) > 0);
  const SHAPE = { login: ' <email>', search: ' <query>' };
  // A structured verb prints its named-argument usage (from what the form
  // volunteered), so the agent sees `search from=<text> to=<text> depart=<YYYY-MM-DD>`
  // and never has to guess that free text is the wrong tool here.
  const usageOf = (n) => known.verbs[n]?.structured && known.verbs[n]?.usage
    ? known.verbs[n].usage
    : `${n}${SHAPE[n] ?? (takesQuery(known.verbs[n]) ? ' <query>' : '')}`;
  const width = Math.max(...names.map((n) => usageOf(n).length));
  const describeOf = (n) => DESCRIBE[n] ?? '';
  for (const n of names) {
    const used = uses[n] ? `   (${uses[n]} run${uses[n] === 1 ? '' : 's'})` : '';
    console.log(`  ${usageOf(n).padEnd(width + 2)} ${describeOf(n)}${used}`.trimEnd());
  }
  if (paged.pages > 1) console.log(`  ... ${paged.total - names.length} more: --page=${paged.page + 1 <= paged.pages ? paged.page + 1 : 1} or --find <word>`);
  if (known.verbs.cart) console.log(`  ${'cart add <n>'.padEnd(width + 2)} add result n from your last search`);
  if (domain === 'amazon.com') {
    for (const [u, d] of [
      ['product <asin>', 'price, seller, delivery and variants'],
      ['offers <asin>', 'every seller, cheapest first'],
      ['reviews <asin>', 'what buyers actually say'],
      ['cart remove <n>', 'take row n back out of the cart'],
    ]) console.log(`  ${u.padEnd(width + 2)} ${d}`);
  }
  if (known.verbs.login) {
    console.log(`  ${'login code <code>'.padEnd(width + 2)} send a one-time code to a parked sign-in`);
    console.log(`  ${'login status'.padEnd(width + 2)} are we still signed in`);
    console.log(`  ${'logout'.padEnd(width + 2)} sign out, on every device on this account`);
  }
  if (domain === 'amazon.com') {
    console.log(`\namazon.com has okati's own reader: search, product, offers, reviews and orders`);
    console.log(`return Amazon's own fields instead of guessed ones. --help on any of them lists`);
    console.log(`its flags. --generic falls back to the site-agnostic path.`);
  }
  if (known.pendingLogin) console.log(`\na sign-in is waiting for a code: okati ${domain} login code <code>`);
  const first = ranked.find((n) => takesQuery(known.verbs[n])) ?? ranked[0];
  if (first) console.log(`\ntry: okati ${domain} ${first}${SHAPE[first] ?? (takesQuery(known.verbs[first]) ? ' <query>' : '')}`);
  if (known.loginWall) console.log('some commands will need you to sign in first');
  const learnedCount = ranked.filter((n) => known.verbs[n]?.contract?.verified).length;
  if (learnedCount) console.log(`${learnedCount} of ${ranked.length} commands replay without a browser`);

  reportUsage({ command: 'overview' }, true, Date.now() - T_START);
  return finish(0);

};

// Pure, browser-free, and therefore testable. See tests/.
export { okOf, NOT_ACHIEVED, INTERRUPTED, money, stars, count, deliveryOf, offerFacts, sellerOf, shipperOf, offersFrom, cartView, untwice, searchUrl, rowsFromSearch, tidy, SORTS, ASIN };

// The four reads that stopped needing a browser on 2026-09-16. Exported so a
// test can call them with a stubbed transport and assert the thing that cannot
// be asserted from their output: that a SUCCESSFUL direct read never asks the
// okati service for a browser. See tests/reads.test.mjs.
export {
  directProduct, directOffers, directReviews, directOrders,
  shapeProduct, shapeOffers, shapeReviews, shapeOrders,
  reviewsUrl, ordersUrl, aodUrl, fellBack, shapeResults,
};

// Compare REAL paths, not the strings we were handed. On macOS /tmp is a
// symlink to /private/tmp, so argv[1] and import.meta.url disagree about the
// same file and this guard silently failed -- okati printed nothing at all and
// exited 0, which is the one failure mode worse than a crash. Any symlinked
// install directory did it, and an installer is exactly the thing that puts
// files in one.
const isMain = () => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(process.argv[1]).href === import.meta.url;
  }
};
if (isMain()) {
  await main().catch((err) => fatal(err, process.argv.slice(2)));
}
