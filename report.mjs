// Counts one command run, after the command has already exited.
//
// okati.mjs hands this process a JSON line on stdin and forgets about it. It
// posts to the service with a short timeout and exits. It prints nothing and
// never fails loudly: a count that did not land is a count that did not land.
import { readFileSync } from 'node:fs';

let payload;
try { payload = JSON.parse(readFileSync(0, 'utf8')); } catch { process.exit(0); }
const { apiBase, token, body } = payload ?? {};
if (!apiBase || !token || !body) process.exit(0);

try {
  await fetch(`${String(apiBase).replace(/\/$/, '')}/v1/usage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
} catch { /* the service is away; the command already answered */ }
process.exit(0);
