# Benchmark artifacts

Raw material for `docs/benchmark-chrome-devtools-mcp.md`. Measured 2026-09-16.

- `harness.mjs` - speaks JSON-RPC to `chrome-devtools-mcp` over stdio and times
  every `tools/call`, recording wall ms and response bytes. `CDP_ARGS` passes
  flags through to the server. A `findUid` step re-reads the previous snapshot
  file and picks a uid by regex, which is what a model does when it reads a
  snapshot and then clicks something.
- `plan-*.json` - the step sequences: `cold`, `warm` (incl. the
  `evaluate_script` counter-test), `cart` (authenticated reads), `mutate` and
  `mutate2` (add and remove).
- `metrics-*.json` - per-call ms and bytes for each plan.
- `okati-metrics.json` - the okati side, same tasks.
- `okati-responses/` - okati's actual stdout for the public-product commands.

Deliberately not committed: the captured a11y snapshots, and okati's responses
for the authenticated cart and order reads. Both contain a real account's data.

## `bench/agent/` - the agent-first half

Added after Sankalp's rule that "the benchmark is always agent first"
(`1789610134.648719`). Where `harness.mjs` measures the protocol layer, this
puts Claude Code on Haiku in front of each tool and measures what the model
actually spends.

- `task-read.txt`, `task-lucky.txt` - the prompts, byte-identical across arms.
- `mcp-none.json`, `mcp-cdp.json` - passed with `--strict-mcp-config` so each
  arm sees only its own tools. The okati arm loads no MCP server at all.
- `ground-truth.json` - the ten graded fields, verified by hand in Chrome
  DevTools rather than read off okati, which would have graded okati against
  itself.
- `okati-read.json`, `okati-lucky.json`, `cdp-read.json` - Claude Code's own
  `--output-format json` result for each run, including its token and cost
  accounting.
- `agent-first.json` - the comparison, with the ratios and with what was
  carried over rather than re-run.

## `bench/jev/` - the controller × tool matrix

Added after Sankalp asked for a benchmark that names a winner on ease of use,
time, cost and tokens, and after revision 2 of the report admitted it could not:
its two arms had run minutes apart on a live retail shelf, and a $18.99 cable
entered the top five between them.

- `freeze.py` - pins the candidate list. `capture` records the five ASINs in
  order with each title and price; `verify` re-reads them later and reports what
  moved. Every arm is handed the same frozen list, so the thing being compared
  is the controller and the tool rather than Amazon's ranker.
- `frozen-shelf.json`, `shelf-verify.json` - the pinned state, and the proof it
  held across every run in this revision (zero drift, checked after the fact).
- `controller.py` - the code-owned loop. `--tool okati|exa` swaps only the
  fetcher; the judgment step is byte-identical across tool arms.
- `cdp_fetch.mjs` - the same fetcher shape over chrome-devtools-mcp, extracting
  by regex from the page snapshot rather than by hand-written amazon.com
  selectors, which would be measuring okati wearing a browser.
- `grade.py`, `matrix.json` - grading, mechanical. Selection, per-candidate
  judgments and the reported price are three separate columns because they fail
  separately: an arm can name the right product and still quote a price nobody
  can buy at.
- `task-pick*.txt` - the prompts. The frozen variants name the five ASINs so
  every arm judges the same set.
- `okati-jev-frozen.json`, `exa-jev-frozen.json`, `haiku-*-pick-frozen-*.json`  - 
  three trials per cell.
- `bench/agent/run_agent.sh` - the agent invocation, as a file. It used to exist
  only as a sentence in this README, which is one typo away from two arms that
  were never actually matched.
