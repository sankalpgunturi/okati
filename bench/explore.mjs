// Drive a site one press at a time and print what each press reveals, so a
// flow the blind disclosure step cannot see through (a chooser in an iframe,
// an overlay swallowing a click) can be understood without a screen.
//
//   node bench/explore.mjs <domain> ["press text" ...] [--type "text"]
//
// Opens the site through the okati service (same account, same session
// rules), presses each text in turn, and after every press prints, for the
// page and every frame: url, dialogs, visible inputs (with placeholder /
// aria-label), and the buttons/links whose text looks like a next step.
// Releases the browser at the end.
import { chromium } from 'playwright-core';
import { homedir } from 'node:os';
import * as broker from '../broker.mjs';

const [domain, ...rest] = process.argv.slice(2);
if (!domain) { console.error('usage: node bench/explore.mjs <domain> ["press" ...] [--type "text"]'); process.exit(2); }
const typeAt = rest.indexOf('--type');
const presses = typeAt === -1 ? rest : rest.slice(0, typeAt);
const typed = typeAt === -1 ? null : rest[typeAt + 1];
const creds = broker.loadCredentials(process.env.OKATI_HOME ?? `${homedir()}/.okati`);
if (!creds) { console.error('not enrolled: run any okati command first'); process.exit(2); }

const SNAP = () => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const deep = (root, sel, out = []) => { out.push(...root.querySelectorAll(sel)); for (const el of root.querySelectorAll('*')) if (el.shadowRoot) deep(el.shadowRoot, sel, out); return out; };
  const inputs = deep(document, 'input,select,textarea').filter((i) => !['hidden', 'submit', 'button', 'checkbox', 'radio', 'image'].includes(i.type) && vis(i))
    .map((i) => `${i.tagName.toLowerCase()}[${i.type || ''}] ${i.name || i.id || ''} "${i.getAttribute('placeholder') || i.getAttribute('aria-label') || ''}"`.trim());
  const dialogs = deep(document, '[role=dialog],[aria-modal=true],dialog[open]').filter(vis).length;
  const NEXT = /\b(deliver|carryout|pickup|pick up|address|location|zip|search|find|continue|next|start|order|confirm|apply|done|go)\b/i;
  const buttons = [...new Set(deep(document, 'button,[role=button],a,[role=tab],label').filter(vis)
    .map((b) => (b.getAttribute('aria-label') || b.textContent || '').replace(/\s+/g, ' ').trim()).filter((t) => t && t.length <= 40 && NEXT.test(t)))].slice(0, 16);
  return { url: location.href, title: document.title, dialogs, inputs: inputs.slice(0, 20), buttons };
};

const r = await broker.openBrowser(creds, domain);
if (!r.ok) { console.error('no browser:', JSON.stringify(r.body).slice(0, 200)); process.exit(1); }
const browser = await chromium.connectOverCDP(r.body.connectUrl);
const ctx = browser.contexts()[0];
const page = ctx.pages()[0] ?? (await ctx.newPage());
await ctx.route('**/*', (route) => (['image', 'media', 'font'].includes(route.request().resourceType()) ? route.abort().catch(() => {}) : route.continue().catch(() => {})));

const report = async (label) => {
  console.log(`\n=== ${label}`);
  for (const f of page.frames()) {
    const snap = await f.evaluate(SNAP).catch((e) => ({ error: String(e.message).slice(0, 80) }));
    if (snap.error) { console.log(`  [frame ${f.url().slice(0, 80)}] ${snap.error}`); continue; }
    if (f !== page.mainFrame() && !snap.inputs.length && !snap.buttons.length) continue;
    console.log(`  [${f === page.mainFrame() ? 'main' : 'frame'}] ${snap.url.slice(0, 100)}  dialogs=${snap.dialogs}`);
    for (const i of snap.inputs) console.log(`     input  ${i}`);
    if (snap.buttons.length) console.log(`     next   ${snap.buttons.join(' | ')}`);
  }
};

try {
  await page.goto(`https://${domain}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  await report('front page');
  for (const text of presses) {
    let hit = false;
    for (const f of page.frames()) {
      const loc = f.getByRole('button', { name: text, exact: true }).or(f.getByRole('link', { name: text, exact: true })).or(f.getByText(text, { exact: true })).first();
      if (await loc.count().catch(() => 0)) { await loc.click({ timeout: 5000 }).catch((e) => console.log(`  click failed: ${String(e.message).split('\n')[0].slice(0, 100)}`)); hit = true; break; }
    }
    if (!hit) console.log(`\n=== "${text}": not found in any frame`);
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(1000);
    await report(`after "${text}"`);
  }
  if (typed) {
    const box = page.locator('input:visible').first();
    await box.fill(typed, { timeout: 5000 }).catch((e) => console.log(`  fill failed: ${String(e.message).slice(0, 100)}`));
    await page.waitForTimeout(1500);
    await report(`after typing "${typed}"`);
    const opts = await page.evaluate(() => [...document.querySelectorAll('[role=option],[role=listbox] li,ul[class*=suggest] li,[class*=autocomplete] li')].filter((e) => e.getBoundingClientRect().height > 0).map((e) => e.textContent.replace(/\s+/g, ' ').trim()).slice(0, 8));
    if (opts.length) console.log(`     options ${opts.join(' | ')}`);
  }
} finally {
  await broker.releaseBrowser(creds, r.body.sessionId).catch(() => {});
  await browser.close().catch(() => {});
}
