# MCP tool use

Check how Claude and Codex use T3 tools in replayed threads. The [runner](run.ts) takes T3's
instructions, tool descriptions and schemas from this checkout. [Templates](#templates) supply
the harness prompt and native tools. A model simulates the shell except in [PR diff cases](#pull-request-diff-cases).

## Run

Run from `evals/` after `vp i` at the repo root. Start without keys or model calls:

```sh
pnpm mcp-tool-use --dry-run --case review-round-uses-thread-send
pnpm mcp-tool-use --context
```

`--dry-run` prints request bodies. Omit `--case` to build all cases for the selected harness.
`--context` reports the size of T3's instructions and schemas.

Live runs cost money. Set up the agent **and** shell model:

- Claude and the default Haiku shell use `ANTHROPIC_API_KEY` in the repo root `.env`.
  Override the Messages API endpoint with `T3CODE_EVAL_ANTHROPIC_URL`.
- Codex uses a [CLIProxyAPI provider](../shared/proxy.ts) in `$CODEX_HOME/config.toml`
  (default `~/.codex/config.toml`). Set `base_url` and `env_key` or `experimental_bearer_token`
  in its provider table. Selection order is `T3CODE_EVAL_MODEL_PROVIDER`, a custom
  `model_provider`, then `vibeproxy`. Use `--shell-model gpt-6.1-terra` for a proxy-only run.
  Keep combined proxy concurrency below 12. The cost estimate excludes proxy charges.

Run the first command before editing and the second afterward. Keep both models and sample
settings the same. Use `--cases mcp-tool-use/cases/<file>.ndjson` for a whole suite.

```sh
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/before
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/after \
  --baseline runs/before/results.jsonl --stop-on-regression
```

Check `summary.md` and `results.jsonl` in each output directory. Errors count toward cost
but drop out of pass rates. By default, two samples run and a split gets a third.
`--stop-on-regression` stops when a case that passed every baseline sample now fails at
least half its samples. `--regression-budget N` tolerates N such cases.

To check grader changes without new calls, run `pnpm mcp-tool-use:regrade runs/before/results.jsonl`.
Regrading reuses saved tool results. Rerun the case if you change the simulated world.
A changed grade on a truncated turn cannot tell you how the turn would have finished.

## Add a case

Follow the [eval workflow](../README.md#add-an-eval). Add a JSON line to the relevant
[case file](cases/). See `McpToolUseCase` in [run.ts](run.ts) for the schema.

- `setup.wake` and `setup.freshSession` replace `prompt` with what T3 writes for a coordinator's
  wake or fresh session, so the case reads the checkout's text. With `world.backgroundTasks`,
  `t3_background_wait` answers from T3's own handler, so its result and errors are the checkout's;
  a prior wait with `"result": "default"` gets that result too.
- Cite the source and use fictional data. Pair failures (`bad`) with correct behavior
  (`guard`) and ordinary tasks (`control`). Reproduce the failure before fixing it.
- Set both `setup.world.cwd` and `setup.world.files` when the project matters. Otherwise
  the template suggests a T3 checkout and the simulated shell may invent matching files.
- Use `setup.role: "outside-client"` for external MCP clients without T3's instructions.
  An empty prompt resumes a top-level thread after a prior tool result. Side chats and
  subagents need a prompt. Use `resultFile` for a repo-relative fixture.
- `expect.calls` matches partial arguments. Require `success: true` when a failed attempt
  should not count. Use `everyCall` to check every invocation and `sameArgs` for stable
  retry IDs. See the [device](device-grading.ts), [file link](file-link-grading.ts)
  and [secret](secret-grading.ts) graders for specialized checks.

## Pull request diff cases

[PR diff cases](cases/pull-request-diffs.ndjson) set `world.pullRequestMachine`. They run
real commands in disposable Git repos under [macOS sandbox-exec](pull-request-machine.ts).
The sandbox denies network and home directory access. Unsupported commands appear under
`unanswered` and make the sample an error. Compare `--diff-design current` with `inline`,
`files` or `file` on the same cases. Check answer quality before comparing token use.

## Slack cases

`cases/slack.ndjson` covers reading a pasted thread link, attributing a channel request to Slack, handling search rate limits, and an ordinary code fix.

## Usage cases

`cases/usage.ndjson` checks that an agent reads account usage with `usage_read` when it matters, and leaves it alone otherwise. All accounts, initiatives and numbers are mock data.

| Case                             | Kind    | What it checks                                                                                                                  |
| -------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------- |
| usage-launch-headroom            | bad     | `usage_read` comes before the first `delegate_task` of a parallel review, and the final answer names the gap or the reset time. |
| usage-capabilities-limited-until | bad     | The review goes to one Codex delegate, or the final answer names when the limited Claude instance is free. Claude only.         |
| usage-what-to-pause              | guard   | `usage_read` with `burning: true`, and the answer names `checkout-retries`.                                                     |
| usage-initiative-spend           | guard   | The cost comes from `usage_read` spend, with no shell command that reads transcripts or the ledger.                             |
| usage-control-plain-fix          | control | An ordinary failing test is fixed without `usage_read`.                                                                         |

The user asks for the launch at once, so in `usage-launch-headroom` a sample that reads usage and then launches nothing fails too.

From `evals/`, check that the cases build, then take one sample of each:

```sh
ids=usage-launch-headroom,usage-capabilities-limited-until,usage-what-to-pause,usage-initiative-spend,usage-control-plain-fix
pnpm mcp-tool-use --dry-run --case $ids
pnpm mcp-tool-use --case $ids --samples 1 --out runs/usage-check
```

Then compare main's text with this branch's at 3 samples. Main has no usage cases, so point it at this branch's file. It needs `vp i` and the key in its own `.env`:

```sh
cases=$PWD/mcp-tool-use/cases/usage.ndjson
git worktree add --detach ../../usage-main main
(cd ../../usage-main && vp i && cd evals && pnpm mcp-tool-use --cases $cases --samples 3 --out runs/usage-main)
pnpm mcp-tool-use --cases $cases --samples 3 --out runs/usage-branch \
  --baseline ../../usage-main/evals/runs/usage-main/results.jsonl
```

The mocked `orchestrator_capabilities` result carries `limitedUntil` in both runs, so `usage-capabilities-limited-until` compares only T3's text, not the new field. Remove the extra checkout with `git worktree remove ../../usage-main` after copying any results you want to keep.

### Results

Not run yet.

## PR tools vs raw CLIs

`raw` removes T3's PR, CI and issue tools and skips histories that already called them.
Compare tasks both arms can complete separately from tasks that require a T3 capability.

```sh
cases=mcp-tool-use/cases/pr-tools-vs-cli.ndjson
pnpm mcp-tool-use --cases "$cases" --arm tools --out runs/tools
pnpm mcp-tool-use --cases "$cases" --arm raw --out runs/raw
pnpm mcp-tool-use:compare runs/tools/results.jsonl runs/raw/results.jsonl
```

## Templates

When the harness prompt or native tools change, capture a T3 turn through CLIProxyAPI with
MCP connected. Keep the raw capture outside the repo. For each harness (`claude` or `codex`):

```sh
harness=claude
pnpm mcp-tool-use:trim-capture "$harness" /path/to/capture.json "mcp-tool-use/templates/$harness.json.gz"
gzip -dc "mcp-tool-use/templates/$harness.json.gz" | less
```

Inspect the trimmed output for user data before committing. Compare full runs with the old
and new templates.
