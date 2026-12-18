# Okati

Okati is a command-line tool that lets an AI agent act on websites without driving a browser itself. It learns a site's search once in a real browser, stores the request that produced the results as a replayable "contract" in an index, and later replays that contract without a browser. A contract counts as verified when its replay matched the browser's result closely enough, for example by title overlap of at least half the rows. When Okati detects that a site cannot be handled, it answers `ok: false` with the reason.

This repository holds the Okati source used in the research pilot: Okati 0.1.1 plus the unmerged changes from pull requests #2, #3 and #4 of the development repository (local browser mode, a command-line model backend, and fixes for rescued searches and the `--why` option). The pilot studied how often a replayed web search reports success while returning a wrong answer, which the paper calls a silent wrong answer.

## Requirements

- Node.js 20 or newer
- Google Chrome, for the learning step and for local browser mode (driven through Playwright)

## Install

```
git clone https://github.com/sankalpgunturi/okati.git
cd okati
npm ci
npx playwright-core install chrome   # only if Google Chrome is not already installed
```

## Run

Local browser mode runs the learning step in a Chrome on your own machine and needs no Okati account or hosted service:

```
export OKATI_LOCAL_BROWSER=1
node okati.mjs en.wikipedia.org search "hypertext"
node okati.mjs en.wikipedia.org
```

To send Okati's model calls through a local command-line model instead of the hosted service:

```
export OKATI_MODEL_CLI=claude    # or: codex
```

Without local browser mode, the client talks to the hosted Okati service at https://okati.sh, which owns the remote browser credentials and the shared index.

Run `node okati.mjs --help` for a summary of the commands.

## Tests

```
npm test
```

The tests cover the parsers, the compiler, the index and the service logic. The local browser tests reach one public site (en.wikipedia.org) when Chrome is available. Three tests that use saved copies of live web pages are skipped in this repository, because those page copies are not redistributed here.

## Layout

| Path | Contents |
|---|---|
| `okati.mjs` | Command-line entry point and dispatch |
| `learn.mjs`, `extract.mjs`, `forms.mjs`, `rescue.mjs` | Learning a site, reading results, search forms, browser rescue |
| `direct.mjs`, `index.mjs`, `identity.mjs` | Browser-free replay, the contract index, public-value rules |
| `llm-cli.mjs` | Optional local command-line model backend |
| `broker.mjs`, `service/` | Client for the hosted service, and the Cloudflare Worker service |
| `schemas/`, `seeds/` | Hand-written Amazon operation schemas and seed data |
| `bench/` | Benchmark scripts and recorded benchmark outputs |
| `docs/` | Design notes, protocol notes and benchmark write-ups |
| `tests/` | Offline test suite |

## Citation

If you use Okati in research, please cite:

```bibtex
@misc{gunturi2026okati,
  author = {Gunturi, Sankalp},
  title  = {Silent Wrong Answers from Replayed Web Shortcuts: A Pre-Registered Measurement of Okati},
  year   = {2026},
  note   = {Manuscript},
  url    = {https://github.com/sankalpgunturi/okati}
}
```

## License

Okati is licensed under the PolyForm Noncommercial License 1.0.0. It is free for individuals and for noncommercial use, including research. Commercial use needs a separate license from the author.

Copyright Sankalp Gunturi, 2026.

Contact: https://linkedin.com/in/sankalpgunturi
