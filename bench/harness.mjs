import { spawn } from 'node:child_process';
import fs from 'node:fs';

const OUT = '/tmp/bench/cdp';
const p = spawn('npx', ['-y','chrome-devtools-mcp@latest', ...(process.env.CDP_ARGS||'').split(' ').filter(Boolean)], {stdio:['pipe','pipe','pipe']});
let buf='', nextId=10; const waiters=new Map();
p.stdout.on('data', d => { buf += d;
  const lines = buf.split('\n'); buf = lines.pop();
  for (const line of lines) { if(!line.trim())continue; let m; try{m=JSON.parse(line)}catch{continue}
    if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } }
});
const rpc = (method, params) => new Promise((res)=>{ const id = nextId++;
  waiters.set(id, res); p.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n'); });
const notify = (method,params)=>p.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params})+'\n');

const results = []; const vars = {};
const call = async (label, name, args) => {
  const t0 = Date.now();
  const m = await rpc('tools/call', {name, arguments: args});
  const ms = Date.now() - t0;
  const text = (m.result?.content ?? []).map(c => c.type==='text' ? c.text : `[${c.type}:${(c.data||'').length}b]`).join('\n');
  const bytes = Buffer.byteLength(text, 'utf8');
  const err = m.error ? JSON.stringify(m.error) : (m.result?.isError ? 'isError' : '');
  results.push({label, name, ms, bytes, err});
  console.log(`${label}\t${name}\tms=${ms}\tbytes=${bytes}\t${err}`);
  fs.writeFileSync(`${OUT}/${label}.txt`, text);
  return text;
};

const t0 = Date.now();
await rpc('initialize', {protocolVersion:'2024-11-05', capabilities:{}, clientInfo:{name:'bench',version:'1'}});
notify('notifications/initialized');
console.log(`init\tms=${Date.now()-t0}`);

const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
for (const step of plan) {
  if (step.sleep) { await new Promise(r=>setTimeout(r, step.sleep)); continue; }
  if (step.findUid) { // model-reads-snapshot simulation: pick a uid by regex from the last snapshot file
    const txt = fs.readFileSync(`${OUT}/${step.from}.txt`,'utf8');
    const m = txt.match(new RegExp(step.findUid));
    if (!m) { console.log(`FINDUID_FAIL ${step.label} ${step.findUid}`); continue; }
    vars[step.as] = m[1]; console.log(`${step.label}\tfindUid\t${step.as}=${m[1]}`); continue; }
  const args = JSON.parse(JSON.stringify(step.args).replace(/\$\{(\w+)\}/g, (_,k)=>vars[k]));
  await call(step.label, step.name, args);
  continue;
}
fs.writeFileSync(`${OUT}/metrics-${process.argv[3]||'run'}.json`, JSON.stringify(results,null,2));
process.exit(0);
