// okati.sh: one page, read by agents first and people second.
//
// The same content is served three ways and says the same thing in each:
//   GET /            text/html for a browser, text/plain for anything else
//   GET /llms.txt    the agent's copy, always plain text
//   GET /robots.txt  everyone welcome
//
// The counters are rendered into the page on the server so the numbers are
// true with no JavaScript at all, and the browser version refreshes them from
// /stats.json every few seconds so they are live.

export const CONTACT = {
  email: 'sankalp@okati.sh',
  x: 'https://x.com/@sankalpgunturi',
  linkedin: 'https://linkedin.com/in/sankalpgunturi',
};

// Install lines. `published` says which registries actually have the package
// yet; a command that does not work is not shown, because an agent will run it.
export const installLines = (origin, published = {}) => {
  const lines = [`curl -fsSL ${origin}/install | sh`];
  if (published.npm) lines.push('npm install -g okati');
  if (published.brew) lines.push('brew install sankalpgunturi/okati/okati');
  return lines;
};

const fmt = (n) => Number(n ?? 0).toLocaleString('en-US');

export const llmsText = (origin, totals, published) => `# okati

> Act on the web from a CLI, so an agent never has to open a browser. One command in, a few hundred tokens of JSON out, with the next things you can do listed at the bottom.

## Install (one line, no account, no key)

${installLines(origin, published).map((l) => '    ' + l).join('\n')}

Needs node 20 or newer. The first command enrols this machine on its own.

## Use

    okati <domain>                      what can I do here (the site's subcommands, ranked by use)
    okati <domain> <subcommand> [args]  do it
    okati <domain> <subcommand> --help  the flags this subcommand takes on this site
    okati <domain> --find <word>        search a long subcommand list
    okati <domain> login <email>        sign in to that site (password is prompted, or --password-stdin)

Examples:

    okati amazon.com
    okati amazon.com search "usb c hub" --limit=3
    okati amazon.com cart add 1
    okati wikipedia.org search "hypertext"

## How to read a response

Every command prints one JSON object and exits 0 when \`ok\` is true. \`ok\` means the command did what it says, not that the process survived: an add that could not be confirmed in the cart is \`ok: false\`.

- \`next\`: the commands you can run from here. Prefer these over guessing.
- \`results[].n\`: result numbers. Later commands take \`n\`, for example \`cart add 2\`.
- \`via\`: \`replay\` (no browser, about two seconds) or \`browser\` (the first time anyone runs this on this site, twenty to forty seconds). The output is the same either way.
- \`ms\`: how long it took.
- \`fellBackTo\`: present only when a fast path failed and the browser answered instead.

A site okati has never seen is learned the first time you use it, along the path you take, and replays for everyone after. There is no learn command and nothing to configure.

## Live

- installs: ${fmt(totals.installs)}
- commands run: ${fmt(totals.commands)}
- sites indexed: ${fmt(totals.sites_indexed)}

Machine-readable: ${origin}/stats.json

## Contact

- ${CONTACT.email}
- ${CONTACT.x}
- ${CONTACT.linkedin}
`;

export const robotsText = (origin) => `User-agent: *\nAllow: /\n\n# Agents: start at ${origin}/llms.txt\n`;

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const html = (origin, totals, published) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>okati</title>
<meta name="description" content="Act on the web from a CLI, so an agent never has to open a browser.">
<link rel="alternate" type="text/plain" href="${origin}/llms.txt" title="llms.txt">
<style>
  :root { --fg: #111; --bg: #fff; --mute: #666; --line: #e5e5e5; --box: #f6f6f6; }
  @media (prefers-color-scheme: dark) { :root { --fg: #eee; --bg: #111; --mute: #999; --line: #2a2a2a; --box: #1a1a1a; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  main { max-width: 720px; margin: 0 auto; padding: 48px 16px 64px; }
  h1 { font-size: 56px; line-height: 1; margin: 0 0 8px; letter-spacing: -0.02em; }
  p.tag { margin: 0 0 40px; color: var(--mute); }
  pre { margin: 0 0 12px; padding: 14px 16px; background: var(--box); border: 1px solid var(--line); border-radius: 6px; overflow-x: auto; white-space: pre; }
  pre button { float: right; margin-left: 12px; font: inherit; font-size: 12px; color: var(--mute); background: none; border: 1px solid var(--line); border-radius: 4px; padding: 2px 8px; cursor: pointer; }
  pre button:hover { color: var(--fg); }
  section { margin-top: 40px; }
  h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--mute); margin: 0 0 12px; font-weight: 600; }
  .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
  .stat { padding: 14px 16px; border: 1px solid var(--line); border-radius: 6px; }
  .stat b { display: block; font-size: 32px; line-height: 1.1; font-variant-numeric: tabular-nums; }
  .stat span { color: var(--mute); font-size: 13px; }
  @media (max-width: 520px) { .stats { grid-template-columns: 1fr; } h1 { font-size: 44px; } }
  a { color: inherit; }
  ul { padding-left: 18px; margin: 0; }
  li { margin: 4px 0; }
  .mute { color: var(--mute); }
</style>
</head>
<body>
<main>
  <h1>okati</h1>
  <p class="tag">Act on the web from a CLI, so an agent never has to open a browser.</p>

  ${installLines(origin, published).map((l) => `<pre><button type="button" data-copy="${esc(l)}">copy</button>${esc(l)}</pre>`).join('\n  ')}

  <section>
    <h2>Then</h2>
    <pre>okati amazon.com
okati amazon.com search "usb c hub"
okati amazon.com cart add 1
okati wikipedia.org search "hypertext"</pre>
    <p class="mute">Any site. Unknown ones are learned the first time you use them and replay for everyone after. Agents: <a href="${origin}/llms.txt">llms.txt</a>.</p>
  </section>

  <section>
    <h2>Live</h2>
    <div class="stats">
      <div class="stat"><b data-stat="installs">${fmt(totals.installs)}</b><span>installs</span></div>
      <div class="stat"><b data-stat="commands">${fmt(totals.commands)}</b><span>commands run</span></div>
      <div class="stat"><b data-stat="sites_indexed">${fmt(totals.sites_indexed)}</b><span>sites indexed</span></div>
    </div>
  </section>

  <section>
    <h2>Contact</h2>
    <ul>
      <li><a href="mailto:${CONTACT.email}">${CONTACT.email}</a></li>
      <li><a href="${CONTACT.x}">${CONTACT.x.replace('https://', '')}</a></li>
      <li><a href="${CONTACT.linkedin}">${CONTACT.linkedin.replace('https://', '')}</a></li>
    </ul>
  </section>
</main>
<script>
  for (const b of document.querySelectorAll('button[data-copy]')) {
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'copied'; setTimeout(() => { b.textContent = 'copy'; }, 1200); } catch {}
    });
  }
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');
  const tick = async () => {
    try {
      const r = await fetch('/stats.json', { cache: 'no-store' });
      const s = await r.json();
      for (const el of document.querySelectorAll('[data-stat]')) el.textContent = fmt(s[el.dataset.stat]);
    } catch {}
  };
  setInterval(tick, 5000);
</script>
</body>
</html>
`;

// A browser says so in Accept. curl, fetch, python-requests and every agent
// harness do not, and they get the text version without asking.
export const wantsHtml = (request) => {
  const accept = request.headers.get('accept') ?? '';
  return /text\/html/i.test(accept);
};
