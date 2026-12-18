// Every function the CLI dispatches to must exist. A section cut (removing
// `lucky`) silently took `genericOpen` with it, and the first sign was a
// benchmark run: `open 1` -> "genericOpen is not defined". This reads the
// source and checks each `await <name>(` in the dispatch region against a
// definition anywhere in the file, with no browser and no execution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('every function the CLI awaits is defined in okati.mjs', () => {
  const src = readFileSync(new URL('../okati.mjs', import.meta.url), 'utf8');
  const BUILTIN = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'await', 'typeof', 'new', 'function', 'String', 'Number', 'Boolean', 'Array', 'Object', 'JSON', 'Promise', 'Set', 'Map', 'Date', 'RegExp', 'Error', 'URL', 'URLSearchParams', 'Math', 'parseInt', 'parseFloat', 'encodeURIComponent', 'decodeURIComponent', 'fetch', 'setTimeout', 'clearInterval', 'setInterval', 'require', 'import', 'isNaN', 'Symbol', 'AbortSignal', 'Request', 'Response', 'Headers', 'TextEncoder', 'TextDecoder', 'structuredClone', 'CSS', 'Function', 'BigInt']);
  const mainAt = src.indexOf('const main = async');
  const region = mainAt >= 0 ? src.slice(mainAt) : src;
  const called = new Set([...region.matchAll(/(?<![.\w$'"`])([A-Za-z_]\w*)\(/g)].map((m) => m[1]).filter((n) => !BUILTIN.has(n)));
  const defined = new Set([...src.matchAll(/^(?:export )?(?:const|let|async function|function) (\w+)/gm)].map((m) => m[1]));
  const imported = new Set([...src.matchAll(/^import \{([^}]+)\} from/gm)].flatMap((m) => m[1].split(',').map((x) => x.trim().split(' as ').pop().trim())));
  const local = new Set([...region.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=|\bfunction\s+(\w+)|(\w+)\s*=\s*(?:async\s*)?\(/g)].flatMap((m) => [m[1], m[2], m[3]]).filter(Boolean));
  const missing = [...called].filter((n) => !defined.has(n) && !imported.has(n) && !local.has(n));
  assert.deepEqual(missing, [], `dispatched but undefined: ${missing.join(', ')}`);
  assert.ok(called.size >= 5, `dispatch table found ${called.size} callees`);
});

test('every ALL-CAPS constant okati.mjs uses is defined or imported', () => {
  const src = readFileSync(new URL('../okati.mjs', import.meta.url), 'utf8');
  const code = src.replace(/\/\/[^\n]*/g, '').replace(/`(?:[^`\\]|\\.)*`/g, '``').replace(/'(?:[^'\\\n]|\\.)*'/g, "''").replace(/"(?:[^"\\\n]|\\.)*"/g, '""');   // not comments, not strings
  const used = new Set([...code.matchAll(/(?<![.\w$])([A-Z][A-Z_]{3,})(?=[\[.(\s;,)])/g)].map((m) => m[1]));
  const defined = new Set([...src.matchAll(/^\s*(?:export )?(?:const|let) ([A-Z][A-Z0-9_]{3,})\b/gm)].map((m) => m[1]));
  const imported = new Set([...src.matchAll(/^import \{([^}]+)\} from/gm)].flatMap((m) => m[1].split(',').map((x) => x.trim().split(' as ').pop().trim())));
  const BUILTIN = new Set(['JSON', 'URL', 'HTML', 'NaN', 'CSS', 'TODO', 'NOTE', 'POST', 'GET', 'DELETE', 'PUT', 'HEAD', 'ISO', 'ASIN', 'OTP', 'TOTP', 'URLS', 'API', 'CDP', 'CLI', 'SPA', 'ARIA', 'DOM', 'UTC', 'TTL', 'PATH', 'HOME', 'JS', 'US', 'UUID', 'HTTP', 'HTTPS', 'ID', 'KV', 'D1']);
  const missing = [...used].filter((n) => !defined.has(n) && !imported.has(n) && !BUILTIN.has(n) && !/^(process|globalThis)$/.test(n));
  assert.deepEqual(missing, [], `used but undefined: ${missing.join(', ')}`);
});
