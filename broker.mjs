// The client's entire view of okati's backend.
//
// An okati install holds exactly one secret: an okati device token, in
// ~/.okati/credentials.json at mode 0600. It holds no Browserbase key, no
// project id, and no copy of anyone's login. Everything that needs a vendor
// credential happens on the other side of this file.
//
// What comes back for the browser leg is the per-session connect URL the
// backend mints. Measured against the live vendor API on 2026-09-16, that URL
// carries a session-scoped signing key which answers 401 on create-session,
// list-sessions and create-context, and names a session that is COMPLETED the
// moment it is released. It is a capability for one browser, not a credential.

import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_API = 'https://okati.sh';

const credsPath = (home) => join(home, 'credentials.json');

export const loadCredentials = (home) => {
  // OKATI_TOKEN is for CI and for a container, where writing a file is wrong.
  if (process.env.OKATI_TOKEN) {
    return { apiBase: process.env.OKATI_API ?? DEFAULT_API, token: process.env.OKATI_TOKEN, from: 'env' };
  }
  const path = credsPath(home);
  if (!existsSync(path)) return null;
  try {
    const rec = JSON.parse(readFileSync(path, 'utf8'));
    if (!rec.token) return null;
    return { apiBase: process.env.OKATI_API ?? rec.apiBase ?? DEFAULT_API, token: rec.token, from: path, account: rec.account, label: rec.label };
  } catch {
    return null;
  }
};

export const saveCredentials = (home, rec) => {
  mkdirSync(home, { recursive: true });
  // The token is written before the mode is narrowed on some filesystems, so
  // create the file empty and restrictive first.
  const path = credsPath(home);
  writeFileSync(path, JSON.stringify(rec, null, 2), { mode: 0o600 });
  return path;
};

export const clearCredentials = (home) => {
  const path = credsPath(home);
  if (existsSync(path)) { unlinkSync(path); return true; }
  return false;
};

const TIMEOUT = Number(process.env.OKATI_API_TIMEOUT ?? 30000);

// One shape for every answer, so a caller never has to tell "the service said
// no" apart from "I could not reach the service" by reading an exception.
export const call = async (creds, path, init = {}) => {
  const base = (creds?.apiBase ?? DEFAULT_API).replace(/\/$/, '');
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      ...init,
      signal: AbortSignal.timeout(TIMEOUT),
      headers: {
        'content-type': 'application/json',
        ...(creds?.token ? { authorization: `Bearer ${creds.token}` } : {}),
        ...(init.headers ?? {}),
      },
    });
  } catch (err) {
    return { ok: false, status: 0, unreachable: true, code: err?.cause?.code ?? err?.name ?? 'unknown', body: null };
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { ok: res.ok, status: res.status, body, text: text.slice(0, 300) };
};

export const enroll = async (apiBase, invite, label) =>
  call({ apiBase }, '/v1/devices', { method: 'POST', body: JSON.stringify({ invite, label }) });

export const whoami = async (creds) => call(creds, '/v1/me');

export const openBrowser = async (creds, domain, { continueLogin = false } = {}) =>
  call(creds, '/v1/browser/sessions', { method: 'POST', body: JSON.stringify({ domain, ...(continueLogin ? { continueLogin: true } : {}) }) });

export const currentBrowser = async (creds, domain) =>
  call(creds, `/v1/browser/current?domain=${encodeURIComponent(domain)}`);

export const browserStatus = async (creds, id) => call(creds, `/v1/browser/sessions/${id}`);

export const setBrowserState = async (creds, id, state) =>
  call(creds, `/v1/browser/sessions/${id}/state`, { method: 'POST', body: JSON.stringify(state) });

export const releaseBrowser = async (creds, id) =>
  call(creds, `/v1/browser/sessions/${id}/release`, { method: 'POST' });

export const recordingOf = async (creds, id) => call(creds, `/v1/browser/sessions/${id}/recording`);

// --- the site login, as opposed to the okati login ---------------------------
// `okati login` enrols this device. These three are about the ACCOUNT's login
// to a site, which lives on the service in a browser context and is shared by
// every device on the account. The epoch is what makes that sharing safe to
// undo: a client stamps its cookie jar with the epoch it was warmed under, and
// a jar stamped with any other value is a jar from a login that no longer
// exists.
export const authState = async (creds, domain) =>
  call(creds, `/v1/auth/state?domain=${encodeURIComponent(domain)}`);

export const markSignedIn = async (creds, domain) =>
  call(creds, '/v1/auth/mark', { method: 'POST', body: JSON.stringify({ domain }) });

export const askModel = async (creds, payload) =>
  call(creds, '/v1/llm', { method: 'POST', body: JSON.stringify(payload) });

export const resetAuth = async (creds, domain) =>
  call(creds, '/v1/auth/reset', { method: 'POST', body: JSON.stringify({ domain }) });
