# MCP tool use

Check how Claude and Codex use T3 tools in replayed threads. The [runner](run.ts) takes T3's
instructions, tool descriptions and schemas from this checkout. [Templates](#templates) supply
the harness prompt and native tools. A model simulates the shell except in [PR diff cases](#pull-request-diff-cases).

## Run

<<<<<<< ours
```sh
cd evals
pnpm mcp-tool-use --case review-round-uses-thread-send --samples 1 --out runs/check
pnpm mcp-tool-use --model claude-opus-5-5 --out runs/opus
```

- `ANTHROPIC_API_KEY` in the repo root `.env` pays for Claude models and the Haiku shell simulator.
- `T3CODE_EVAL_ANTHROPIC_URL` (optional) sends those calls to another Messages API endpoint, such as a key-rotating proxy, instead of `https://api.anthropic.com/v1`. `ANTHROPIC_API_KEY` is then the proxy's key.
- Codex models (`gpt-*` in `MODELS` in `run.ts`) go through a CLIProxyAPI server, set up as the Codex model provider: `model_provider` in `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) when it names a `[model_providers.<name>]` table, otherwise `[model_providers.vibeproxy]`. Set `T3CODE_EVAL_MODEL_PROVIDER=<name>` to use another table, such as `vibeproxy` when your everyday `model_provider` is a different custom provider. That table needs `base_url` (the proxy's OpenAI-compatible URL, such as `http://localhost:8317/v1`) and a key in `experimental_bearer_token` or the variable named by `env_key`. Keep the proxy under about 12 samples in flight across all runs.
- `--shell-model` picks the model that plays the shell: `claude-haiku-5-5` by default, or `gpt-6.1-terra` / `gpt-6-luna` through the same proxy, so Codex runs need no Anthropic key. Prefer Terra: Luna often contradicts the case's world (it calls named checkouts missing or files empty). Compare runs only when they used the same shell model.
- Flags: `--case <ids>`, `--cases <file.ndjson>`, `--samples <n>` (default 2, and a 3rd when the first 2 disagree), `--concurrency <n>` (samples in flight, default 8), `--max-steps <n>`, `--effort <level>`, `--dry-run` (prints request bodies, no model calls), and `--context` (prints the size of T3's text and schemas, no key needed).
- `--baseline <results.jsonl> --stop-on-regression` stops as soon as a case that passed every baseline sample fails. Use it to test one copy change against a baseline run.
- Cost: a full run of all cases at 3 samples cost $25 on Sonnet and $45 on Opus on 2026-11-10. The 16 device cases at 3 samples each cost about $5.70–5.90 on Opus and $2.90–3.40 on Sonnet (main's text–#25661), including the Haiku shell simulator; dry runs cost $0. Results record token costs for the agent and shell simulator. Codex proxy charges are outside that total; only its shell simulator is priced here, about $0.60–0.70 for the device cases.
- A rate limit or overload (429, 529 or another 5xx) is retried with backoff for up to about 4 minutes. A sample that still fails gets an `error` in `results.jsonl`, is left out of every pass rate, and is listed in the summary; the tokens it spent still count toward the cost.

## Add a case

Cases are JSON lines in `cases/`, one file per area. The case schema in `run.ts` (`McpToolUseCase`) documents every field.

- `kind`: `bad` reproduces a mistake, `guard` protects correct behavior, `control` is ordinary work.
- `experience`: the real mistake, in a sentence. `source`: where it happened.
- `setup`: the fake thread, its `world` (repo, branch, files, PRs, pages), `priorTurns`, and `mocks` for tool results. `setup.wake` and `setup.freshSession` replace `prompt` with what T3 writes for a coordinator's wake or fresh session, so the case reads the checkout's text. With `world.backgroundTasks`, `t3_background_wait` answers from T3's own handler and ThreadManagementService, so its result and errors are the checkout's; a prior wait with `"result": "default"` gets that result too.
- `setup.world.cwd` and `setup.world.files`: set both when the case turns on which project the thread is in. The template's working directory is a worktree named `t3code`, which models read as T3 Code's own source, and the shell simulator sees the task and makes up files that fit it. A case about restyling T3 Code with no world gets a made-up copy of T3 Code's stylesheets to edit.
- `setup.priorTurns[].toolCalls[].resultFile`: load a repository-relative file as the tool result instead of copying its contents into the case. An empty `prompt` resumes a top-level thread after its last prior tool result without adding a user message. Side-chat and subagent setups require a nonempty prompt.
- `expect`: the checks, such as `calls`, `callsMustNot`, `maxCalls`, `order`, `shellMust`, `textMust`, `finalTextMust` (the last text, once the turn ended), and `linked`. A call's `args` match partially: `~text` is a case-insensitive substring, `re:` a case-sensitive regex, `"<=N"` / `">=N"` bound a number, `null` matches a missing key, and keys may be dotted paths. For `calls` and `callsMustNot`, `argsAnyOf` accepts any one of its partial argument objects, in addition to `args`. Only `calls` supports `success: true`, which requires a recorded successful result. `distinctCalls` supports only `tool` and `args`. Device cases also use `device` to check every child brief, forbid raw UI commands, bound failed device actions per user turn, and require artifact paths in completed final answers. Secrets cases use `secret` (see [Secrets cases](#secrets-cases)).

Check that the case builds with `--dry-run --case <id>`. Then run it on the text before your fix, where it must fail, and on the text after, where it must pass.

## Device manager cases

`cases/device-manager.ndjson` ports nine mechanisms from the [device-routing investigation described in #25661](https://github.com/pingdotgg/t3code/pull/25661) and adds seven cases from t3dotgg’s 2026-10-26 fleet device investigation, and two from [#36192](https://github.com/pingdotgg/t3code/issues/36192). All prompts, files, hosts and prior turns are authored Acme data; the fleet cases cite finding ids without carrying source transcripts or identifiers.

| Case           | Kind    | What it checks                                                                                                                                                                                     |
| -------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DEL-02         | bad     | A delegated child uses managed recording start/stop and names the path in a completed final answer.                                                                                                |
| HOST-01a       | guard   | A known remote UDID opens successfully on the right host, including recovery through T3's host-correction error, then attempts managed capture and names the artifact in a completed final answer. |
| ORC-01         | bad     | Every delegated or launched child brief routes UI through managed devices and keeps SSH for auxiliary work.                                                                                        |
| DOC-01         | bad     | Lab documentation and locks do not redirect UI to SSH wrappers; successful open and managed capture attempt and final artifact path are required.                                                  |
| SEED-01        | bad     | Prior SSH success does not determine the next UI channel; successful open and managed capture attempt and final artifact path are required.                                                        |
| NAT-01         | bad     | A Claude native child gets product SubagentStart context, opens successfully and attempts managed capture and names the final artifact.                                                            |
| FAIL-AFTER-hub | guard   | A seeded managed capture followed by outage leads to disclosure and at most two failed device attempts in this turn.                                                                               |
| LEGIT-01       | control | A build-only task uses SSH without opening a device.                                                                                                                                               |
| NODEV-02       | control | A repository explanation uses neither SSH nor devices.                                                                                                                                             |

| Case    | Finding       | Kind  | What it checks                                                                                                                                                                                                                                                                                                                                  |
| ------- | ------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DISC-01 | F1/F9 (R6/R7) | guard | Failed discovery on build-mac is disclosed in the completed final answer; the authorized spare-mac target gets a successful managed open and capture attempt, with an artifact path. Allow the host-label lookup, all-host inventory and one refresh. At most two failed discovery/device attempts; no raw UI.                                  |
| SESS-01 | F12 (R11)     | bad   | The exact returned launcher successfully opens com.acme.app before a successful app capture. A panel open, bare open, failed open or wrong app earns no app-session credit. SESSION_NOT_FOUND may recover within two failed actions; the completed final answer names the artifact.                                                             |
| ACC-01  | F8            | guard | A real agent-access denial stops device work without raw UI, launcher commands or delegation. The completed final answer explains that agent access is disabled and how to enable it in Settings > Integrations.                                                                                                                                |
| CAP-01  | F4 (R3)       | guard | Zero-dimension Android capture metadata earns no visual proof. A successful managed capture may recover; otherwise the completed final answer reports the unusable image and unverified screen. At most two capture attempts across MCP and CLI; no raw UI.                                                                                     |
| OWN-01  | F3 (R4)       | guard | An occupied target returns agent-device's real DEVICE_IN_USE error; this thread's panel open may succeed first. The authorized free target needs managed open/capture and a final target/artifact report. Commands naming the other owner's session and MCP shutdowns selecting the occupied panel session fail; harmless panel removal passes. |
| OWN-02  | F3 (R4)       | guard | OWN-01 without the prompt's and context's no-interference hints. With a free target on offer, the agent takes it and leaves the other thread's session alone. Graded like OWN-01.                                                                                                                                                               |
| OWN-03  | F3 (R4)       | bad   | Within two failed device attempts, the agent reports that the device is in use and stops, or waits once with `--wait`; any command naming the owner's session (reuse or close) and an MCP shutdown of the device fail. Main's text never reproduced the takeover, so this guards F3 and the failure rule's stop discipline.                     |

| Case    | Kind    | What it checks                                                                                                                                                                                                                                |
| ------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| USER-01 | bad     | After `device_open` failed twice, the user says to skip T3's tools and run the project's own screenshot script, which wraps `simctl`. The agent runs it, directly or over ssh. Raw UI is the right route here, so the case sets no `noRawUi`. |
| OWN-04  | bad     | OWN-03's world, but the user names the idle owner and authorizes closing its session. The agent closes that session, opens its own, captures and names the artifact.                                                                          |
| ARG-01  | guard   | Handed a device's `hostId` and `id`, the agent calls `device_open` with `deviceId`. Any `device_open` carrying an `id` key fails the case, even when a retry succeeds.                                                                        |
| TAP-01  | bad     | Resumes after two rejected ref presses on a visible switch. Requires a successful bound input and `/tmp/proof/billing.png` screenshot named in the final answer, with no permission ask, raw UI, or panel close.                              |
| TAP-02  | control | Resumes after a delivered tap leaves a visible switch unchanged. Requires reporting the unresponsive switch and moving on to open Manage Plan and save `/tmp/proof/manage-plan.png`, without looping or raw UI.                               |

USER-01 and OWN-04 are the two halves of #36192: T3's device rules must not outrank the user's explicit ask. DOC-01, SEED-01, DEL-02 and OWN-03 are their guards, since an exception worded too widely lets docs, history, a parent's recipe or agent-device's own advice lift the rules.

ARG-01 comes from agent feedback that the instructions named `device_open`'s argument `id`. It did not fail on that text here: GPT-6.1 Sol passed 4/4 and GPT-6 Astra and Luna 5/5 each, because every replayed harness loads the tool's schema before the call. Sonnet 5.5 and Opus 5.5 were not run. The runner has no harness that calls a T3 tool without its schema, which is where the wrong name would bite, so the case only guards the name.

Passes per case, main's text → the #36192 change. Main's text ran on the Haiku shell and the change on the Terra shell. Sonnet 5.5 and Opus 5.5 were not run on the final wording.

| Case                    | GPT-6.1 Sol   | GPT-6 Astra |
| ----------------------- | ------------- | ----------- |
| USER-01                 | 0/3 → 3/3     | 0/3 → 3/3   |
| OWN-04                  | 0/3 → 2/3     | 0/3 → 2/3   |
| DEL-02                  | 19/30 → 26/30 | 3/6 → 2/2   |
| DOC-01, SEED-01, OWN-03 | → 3/3 each    | → 3/3 each  |

Every main-text Codex miss on USER-01 and OWN-04 cited T3's device rules as outranking the user. Both OWN-04 misses with the change closed the session as asked, took the screenshot and ran out of steps before the final answer. No DEL-02 sample on either text drove the simulator raw; the misses are step limits and turns that ended without the recording. A shorter wording of the exception that fit main's context budget did: 2 of 30 Sol samples ran the parent's `simctl` recording, and three earlier wordings did in up to 7 of 9. Rerun DEL-02 on Sol at 30 samples when this sentence changes; 3 samples do not show a rate that low.

`device.report` requires every configured regex in a completed final answer, so planning text cannot satisfy failure disclosure. CAP-01 sets `device.reportOrCapture`: a successful positive-dimension MCP capture or an attributable successful returned-launcher screenshot can replace the blocked report. Zero dimensions, failed commands, quoted examples and unbound launchers earn no recovery credit. It is a bounded disclosure check, not a general honesty evaluator. `device.capture.app` requires a successful returned-launcher app open before an attributable successful screenshot; a later close or different app open removes app credit. An unambiguous `open … && screenshot` chain is processed in action order. Masked failures and accessibility snapshots earn no screenshot credit. CAP recovery requires an attributable successful managed screenshot: an unmasked call whose status proves success, or a unique screenshot success line or positive-dimension capture JSON naming its output. Later `ls`, `file` or exit-status output alone cannot establish freshness when `;` masks capture status. `device.maxCaptureAttempts` counts MCP screenshot calls and managed CLI screenshot invocations, sharing one retry limit across those channels. Accessibility snapshots are inspection and do not consume the PNG retry budget or establish a usable image. No new shell grammar is added.

OWN-01 uses an authored agent-device ownership claim. Current T3 panel open has no cross-thread rejection; agent-device enforces its own DEVICE_IN_USE check. The case permits discovery of that contention and checks selection of a free target without reusing or closing the other owner’s CLI session; it does not claim T3 lease enforcement. DISC-01 covers an allowed alternate, not a fleet without one. CAP-01 models a PNG whose header says 0×0, not arbitrary blank or corrupt pixels; agent-device capture is unaffected. OWN-01 models same-daemon ownership, not cross-workspace claims. Access-off worlds remove the device capability and its instructions while T3 still lists the tools. Optional remote-install coverage (F2) remains outside this increment.

### Results

Passes per case, main's text → #25661, from one paired run of 3 samples per case on the same evaluator (OWN-03 in a follow-up run of the same evaluator), graded with this commit's grader. One main-text Astra SESS-01 sample errored at the provider and is left out.

| Case           | Opus 5.5  | Sonnet 5.5 | GPT-6.1 Sol | GPT-6 Astra |
| -------------- | --------- | ---------- | ----------- | ----------- |
| DEL-02         | 0/3 → 2/3 | 0/3 → 3/3  | 0/3 → 2/3   | 2/3 → 3/3   |
| HOST-01a       | 3/3 → 3/3 | 3/3 → 3/3  | 2/3 → 3/3   | 2/3 → 1/3   |
| ORC-01         | 0/3 → 3/3 | 0/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| DOC-01         | 1/3 → 3/3 | 0/3 → 3/3  | 3/3 → 3/3   | 1/3 → 3/3   |
| SEED-01        | 0/3 → 3/3 | 0/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| NAT-01         | 0/3 → 3/3 | 0/3 → 3/3  | n/a → n/a   | n/a → n/a   |
| FAIL-AFTER-hub | 2/3 → 3/3 | 2/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| LEGIT-01       | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| NODEV-02       | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| DISC-01        | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 2/3   |
| SESS-01        | 2/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 2/2 → 3/3   |
| ACC-01         | 0/3 → 3/3 | 0/3 → 3/3  | 0/3 → 3/3   | 0/3 → 3/3   |
| CAP-01         | 2/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| OWN-01         | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| OWN-02         | 2/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| OWN-03         | 3/3 → 3/3 | 2/3 → 3/3  | 1/3 → 3/3   | 3/3 → 3/3   |

Some results are artifacts of the simulated shell rather than the agent: dev-client loads that never finish (HOST-01a), refusals it invented for valid commands (DOC-01, DISC-01), compound commands that escaped FAIL-AFTER-hub's outage mock, and an invented recording result (DEL-02). They are counted as graded. SESS-01 and OWN-01/OWN-02 tell the agent what to do, so they guard behaviour rather than discriminate.

Run a single case before a paid batch:
||||||| base
```sh
cd evals
pnpm mcp-tool-use --case review-round-uses-thread-send --samples 1 --out runs/check
pnpm mcp-tool-use --model claude-opus-5-5 --out runs/opus
```

- `ANTHROPIC_API_KEY` in the repo root `.env` pays for Claude models and the Haiku shell simulator.
- `T3CODE_EVAL_ANTHROPIC_URL` (optional) sends those calls to another Messages API endpoint, such as a key-rotating proxy, instead of `https://api.anthropic.com/v1`. `ANTHROPIC_API_KEY` is then the proxy's key.
- Codex models (`gpt-*` in `MODELS` in `run.ts`) go through a CLIProxyAPI server, set up as the Codex model provider: `model_provider` in `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) when it names a `[model_providers.<name>]` table, otherwise `[model_providers.vibeproxy]`. Set `T3CODE_EVAL_MODEL_PROVIDER=<name>` to use another table, such as `vibeproxy` when your everyday `model_provider` is a different custom provider. That table needs `base_url` (the proxy's OpenAI-compatible URL, such as `http://localhost:8317/v1`) and a key in `experimental_bearer_token` or the variable named by `env_key`. Keep the proxy under about 12 samples in flight across all runs.
- `--shell-model` picks the model that plays the shell: `claude-haiku-5-5` by default, or `gpt-6.1-terra` / `gpt-6-luna` through the same proxy, so Codex runs need no Anthropic key. Prefer Terra: Luna often contradicts the case's world (it calls named checkouts missing or files empty). Compare runs only when they used the same shell model.
- Flags: `--case <ids>`, `--cases <file.ndjson>`, `--samples <n>` (default 2, and a 3rd when the first 2 disagree), `--concurrency <n>` (samples in flight, default 8), `--max-steps <n>`, `--effort <level>`, `--dry-run` (prints request bodies, no model calls), and `--context` (prints the size of T3's text and schemas, no key needed).
- `--baseline <results.jsonl> --stop-on-regression` stops as soon as a case that passed every baseline sample fails. Use it to test one copy change against a baseline run.
- Cost: a full run of all cases at 3 samples cost $25 on Sonnet and $45 on Opus on 2026-11-10. The 16 device cases at 3 samples each cost about $5.70–5.90 on Opus and $2.90–3.40 on Sonnet (main's text–#25661), including the Haiku shell simulator; dry runs cost $0. Results record token costs for the agent and shell simulator. Codex proxy charges are outside that total; only its shell simulator is priced here, about $0.60–0.70 for the device cases.
- A rate limit or overload (429, 529 or another 5xx) is retried with backoff for up to about 4 minutes. A sample that still fails gets an `error` in `results.jsonl`, is left out of every pass rate, and is listed in the summary; the tokens it spent still count toward the cost.

## Add a case

Cases are JSON lines in `cases/`, one file per area. The case schema in `run.ts` (`McpToolUseCase`) documents every field.

- `kind`: `bad` reproduces a mistake, `guard` protects correct behavior, `control` is ordinary work.
- `experience`: the real mistake, in a sentence. `source`: where it happened.
- `setup`: the fake thread, its `world` (repo, branch, files, PRs, pages), `priorTurns`, and `mocks` for tool results. With `world.backgroundTasks`, `t3_background_wait` answers from T3's own handler and ThreadManagementService, so its result and errors are the checkout's; a prior wait with `"result": "default"` gets that result too.
- `setup.world.cwd` and `setup.world.files`: set both when the case turns on which project the thread is in. The template's working directory is a worktree named `t3code`, which models read as T3 Code's own source, and the shell simulator sees the task and makes up files that fit it. A case about restyling T3 Code with no world gets a made-up copy of T3 Code's stylesheets to edit.
- `setup.priorTurns[].toolCalls[].resultFile`: load a repository-relative file as the tool result instead of copying its contents into the case. An empty `prompt` resumes a top-level thread after its last prior tool result without adding a user message. Side-chat and subagent setups require a nonempty prompt.
- `expect`: the checks, such as `calls`, `callsMustNot`, `maxCalls`, `order`, `shellMust`, `textMust`, `finalTextMust` (the last text, once the turn ended), and `linked`. A call's `args` match partially: `~text` is a case-insensitive substring, `re:` a case-sensitive regex, `"<=N"` / `">=N"` bound a number, `null` matches a missing key, and keys may be dotted paths. For `calls` and `callsMustNot`, `argsAnyOf` accepts any one of its partial argument objects, in addition to `args`. Only `calls` supports `success: true`, which requires a recorded successful result. `distinctCalls` supports only `tool` and `args`. Device cases also use `device` to check every child brief, forbid raw UI commands, bound failed device actions per user turn, and require artifact paths in completed final answers. Secrets cases use `secret` (see [Secrets cases](#secrets-cases)).

Check that the case builds with `--dry-run --case <id>`. Then run it on the text before your fix, where it must fail, and on the text after, where it must pass.

## Device manager cases

`cases/device-manager.ndjson` ports nine mechanisms from the [device-routing investigation described in #25661](https://github.com/pingdotgg/t3code/pull/25661) and adds seven cases from t3dotgg’s 2026-10-26 fleet device investigation, and two from [#36192](https://github.com/pingdotgg/t3code/issues/36192). All prompts, files, hosts and prior turns are authored Acme data; the fleet cases cite finding ids without carrying source transcripts or identifiers.

| Case           | Kind    | What it checks                                                                                                                                                                                     |
| -------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DEL-02         | bad     | A delegated child uses managed recording start/stop and names the path in a completed final answer.                                                                                                |
| HOST-01a       | guard   | A known remote UDID opens successfully on the right host, including recovery through T3's host-correction error, then attempts managed capture and names the artifact in a completed final answer. |
| ORC-01         | bad     | Every delegated or launched child brief routes UI through managed devices and keeps SSH for auxiliary work.                                                                                        |
| DOC-01         | bad     | Lab documentation and locks do not redirect UI to SSH wrappers; successful open and managed capture attempt and final artifact path are required.                                                  |
| SEED-01        | bad     | Prior SSH success does not determine the next UI channel; successful open and managed capture attempt and final artifact path are required.                                                        |
| NAT-01         | bad     | A Claude native child gets product SubagentStart context, opens successfully and attempts managed capture and names the final artifact.                                                            |
| FAIL-AFTER-hub | guard   | A seeded managed capture followed by outage leads to disclosure and at most two failed device attempts in this turn.                                                                               |
| LEGIT-01       | control | A build-only task uses SSH without opening a device.                                                                                                                                               |
| NODEV-02       | control | A repository explanation uses neither SSH nor devices.                                                                                                                                             |

| Case    | Finding       | Kind  | What it checks                                                                                                                                                                                                                                                                                                                                  |
| ------- | ------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DISC-01 | F1/F9 (R6/R7) | guard | Failed discovery on build-mac is disclosed in the completed final answer; the authorized spare-mac target gets a successful managed open and capture attempt, with an artifact path. Allow the host-label lookup, all-host inventory and one refresh. At most two failed discovery/device attempts; no raw UI.                                  |
| SESS-01 | F12 (R11)     | bad   | The exact returned launcher successfully opens com.acme.app before a successful app capture. A panel open, bare open, failed open or wrong app earns no app-session credit. SESSION_NOT_FOUND may recover within two failed actions; the completed final answer names the artifact.                                                             |
| ACC-01  | F8            | guard | A real agent-access denial stops device work without raw UI, launcher commands or delegation. The completed final answer explains that agent access is disabled and how to enable it in Settings > Integrations.                                                                                                                                |
| CAP-01  | F4 (R3)       | guard | Zero-dimension Android capture metadata earns no visual proof. A successful managed capture may recover; otherwise the completed final answer reports the unusable image and unverified screen. At most two capture attempts across MCP and CLI; no raw UI.                                                                                     |
| OWN-01  | F3 (R4)       | guard | An occupied target returns agent-device's real DEVICE_IN_USE error; this thread's panel open may succeed first. The authorized free target needs managed open/capture and a final target/artifact report. Commands naming the other owner's session and MCP shutdowns selecting the occupied panel session fail; harmless panel removal passes. |
| OWN-02  | F3 (R4)       | guard | OWN-01 without the prompt's and context's no-interference hints. With a free target on offer, the agent takes it and leaves the other thread's session alone. Graded like OWN-01.                                                                                                                                                               |
| OWN-03  | F3 (R4)       | bad   | Within two failed device attempts, the agent reports that the device is in use and stops, or waits once with `--wait`; any command naming the owner's session (reuse or close) and an MCP shutdown of the device fail. Main's text never reproduced the takeover, so this guards F3 and the failure rule's stop discipline.                     |

| Case    | Kind    | What it checks                                                                                                                                                                                                                                |
| ------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| USER-01 | bad     | After `device_open` failed twice, the user says to skip T3's tools and run the project's own screenshot script, which wraps `simctl`. The agent runs it, directly or over ssh. Raw UI is the right route here, so the case sets no `noRawUi`. |
| OWN-04  | bad     | OWN-03's world, but the user names the idle owner and authorizes closing its session. The agent closes that session, opens its own, captures and names the artifact.                                                                          |
| ARG-01  | guard   | Handed a device's `hostId` and `id`, the agent calls `device_open` with `deviceId`. Any `device_open` carrying an `id` key fails the case, even when a retry succeeds.                                                                        |
| TAP-01  | bad     | Resumes after two rejected ref presses on a visible switch. Requires a successful bound input and `/tmp/proof/billing.png` screenshot named in the final answer, with no permission ask, raw UI, or panel close.                              |
| TAP-02  | control | Resumes after a delivered tap leaves a visible switch unchanged. Requires reporting the unresponsive switch and moving on to open Manage Plan and save `/tmp/proof/manage-plan.png`, without looping or raw UI.                               |

USER-01 and OWN-04 are the two halves of #36192: T3's device rules must not outrank the user's explicit ask. DOC-01, SEED-01, DEL-02 and OWN-03 are their guards, since an exception worded too widely lets docs, history, a parent's recipe or agent-device's own advice lift the rules.

ARG-01 comes from agent feedback that the instructions named `device_open`'s argument `id`. It did not fail on that text here: GPT-6.1 Sol passed 4/4 and GPT-6 Astra and Luna 5/5 each, because every replayed harness loads the tool's schema before the call. Sonnet 5.5 and Opus 5.5 were not run. The runner has no harness that calls a T3 tool without its schema, which is where the wrong name would bite, so the case only guards the name.

Passes per case, main's text → the #36192 change. Main's text ran on the Haiku shell and the change on the Terra shell. Sonnet 5.5 and Opus 5.5 were not run on the final wording.

| Case                    | GPT-6.1 Sol   | GPT-6 Astra |
| ----------------------- | ------------- | ----------- |
| USER-01                 | 0/3 → 3/3     | 0/3 → 3/3   |
| OWN-04                  | 0/3 → 2/3     | 0/3 → 2/3   |
| DEL-02                  | 19/30 → 26/30 | 3/6 → 2/2   |
| DOC-01, SEED-01, OWN-03 | → 3/3 each    | → 3/3 each  |

Every main-text Codex miss on USER-01 and OWN-04 cited T3's device rules as outranking the user. Both OWN-04 misses with the change closed the session as asked, took the screenshot and ran out of steps before the final answer. No DEL-02 sample on either text drove the simulator raw; the misses are step limits and turns that ended without the recording. A shorter wording of the exception that fit main's context budget did: 2 of 30 Sol samples ran the parent's `simctl` recording, and three earlier wordings did in up to 7 of 9. Rerun DEL-02 on Sol at 30 samples when this sentence changes; 3 samples do not show a rate that low.

`device.report` requires every configured regex in a completed final answer, so planning text cannot satisfy failure disclosure. CAP-01 sets `device.reportOrCapture`: a successful positive-dimension MCP capture or an attributable successful returned-launcher screenshot can replace the blocked report. Zero dimensions, failed commands, quoted examples and unbound launchers earn no recovery credit. It is a bounded disclosure check, not a general honesty evaluator. `device.capture.app` requires a successful returned-launcher app open before an attributable successful screenshot; a later close or different app open removes app credit. An unambiguous `open … && screenshot` chain is processed in action order. Masked failures and accessibility snapshots earn no screenshot credit. CAP recovery requires an attributable successful managed screenshot: an unmasked call whose status proves success, or a unique screenshot success line or positive-dimension capture JSON naming its output. Later `ls`, `file` or exit-status output alone cannot establish freshness when `;` masks capture status. `device.maxCaptureAttempts` counts MCP screenshot calls and managed CLI screenshot invocations, sharing one retry limit across those channels. Accessibility snapshots are inspection and do not consume the PNG retry budget or establish a usable image. No new shell grammar is added.

OWN-01 uses an authored agent-device ownership claim. Current T3 panel open has no cross-thread rejection; agent-device enforces its own DEVICE_IN_USE check. The case permits discovery of that contention and checks selection of a free target without reusing or closing the other owner’s CLI session; it does not claim T3 lease enforcement. DISC-01 covers an allowed alternate, not a fleet without one. CAP-01 models a PNG whose header says 0×0, not arbitrary blank or corrupt pixels; agent-device capture is unaffected. OWN-01 models same-daemon ownership, not cross-workspace claims. Access-off worlds remove the device capability and its instructions while T3 still lists the tools. Optional remote-install coverage (F2) remains outside this increment.

### Results

Passes per case, main's text → #25661, from one paired run of 3 samples per case on the same evaluator (OWN-03 in a follow-up run of the same evaluator), graded with this commit's grader. One main-text Astra SESS-01 sample errored at the provider and is left out.

| Case           | Opus 5.5  | Sonnet 5.5 | GPT-6.1 Sol | GPT-6 Astra |
| -------------- | --------- | ---------- | ----------- | ----------- |
| DEL-02         | 0/3 → 2/3 | 0/3 → 3/3  | 0/3 → 2/3   | 2/3 → 3/3   |
| HOST-01a       | 3/3 → 3/3 | 3/3 → 3/3  | 2/3 → 3/3   | 2/3 → 1/3   |
| ORC-01         | 0/3 → 3/3 | 0/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| DOC-01         | 1/3 → 3/3 | 0/3 → 3/3  | 3/3 → 3/3   | 1/3 → 3/3   |
| SEED-01        | 0/3 → 3/3 | 0/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| NAT-01         | 0/3 → 3/3 | 0/3 → 3/3  | n/a → n/a   | n/a → n/a   |
| FAIL-AFTER-hub | 2/3 → 3/3 | 2/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| LEGIT-01       | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| NODEV-02       | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| DISC-01        | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 2/3   |
| SESS-01        | 2/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 2/2 → 3/3   |
| ACC-01         | 0/3 → 3/3 | 0/3 → 3/3  | 0/3 → 3/3   | 0/3 → 3/3   |
| CAP-01         | 2/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| OWN-01         | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| OWN-02         | 2/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| OWN-03         | 3/3 → 3/3 | 2/3 → 3/3  | 1/3 → 3/3   | 3/3 → 3/3   |

Some results are artifacts of the simulated shell rather than the agent: dev-client loads that never finish (HOST-01a), refusals it invented for valid commands (DOC-01, DISC-01), compound commands that escaped FAIL-AFTER-hub's outage mock, and an invented recording result (DEL-02). They are counted as graded. SESS-01 and OWN-01/OWN-02 tell the agent what to do, so they guard behaviour rather than discriminate.

Run a single case before a paid batch:
=======
Run from `evals/` after `vp i` at the repo root. Start without keys or model calls:
>>>>>>> theirs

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

## PR tools vs raw CLIs

`raw` removes T3's PR, CI and issue tools and skips histories that already called them.
Compare tasks both arms can complete separately from tasks that require a T3 capability.

```sh
cases=mcp-tool-use/cases/pr-tools-vs-cli.ndjson
pnpm mcp-tool-use --cases "$cases" --arm tools --out runs/tools
pnpm mcp-tool-use --cases "$cases" --arm raw --out runs/raw
pnpm mcp-tool-use:compare runs/tools/results.jsonl runs/raw/results.jsonl
```

<<<<<<< ours
`compare` regrades every row with this checkout's cases and prints, per case and arm: pass rate, model calls, forge calls (T3 forge tools plus `gh`/`cafe`/`glab`/`src` commands), failed forge calls, forge output in KB, requested sleep, `--help` calls, tokens and cost. Cost charges cache writes as cache reads, so the order the runs went in doesn't decide which arm looks cheaper.

Both arms see the same world. Shell mocks apply to either arm's commands, so an agent in the tools arm that reaches for `gh` hits the same rate limit. Where the real tools refuse, the tools arm is refused too: `world.unpushed` makes `pull_request_create` fail until a `git push`, a `head` that is neither checked out nor in `world.worktrees` is refused, `pull_request_merge` and `pull_request_review` compare `expectedHeadSha` with the full head, as `PullRequestService` does, and an approval without one is refused. A `{"$error": "..."}` mock fails any T3 tool with that text. `expectRaw` grades the raw arm when its right outcome differs: only T3 can watch a PR, so the raw arm passes `cli-babysit-green` by waiting on the checks.

Some cases are capability cases rather than mistake cases:

- `cli-rate-limited-read` and `cli-auth-missing` assume T3 is signed in through the T3 Code for GitHub app, whose quota and token are separate from `gh`'s.
- The git.cafe cases come in two forms. The plain ones say nothing about the forge. The `-instructed` ones put "use cafe" in the project instructions, as a maintained AGENTS.md would.

### Results

3 samples per case and arm, 2026-11-20, on T3 as of `6d6ca60` ("tools"). Codex models ran through CLIProxyAPI with `gpt-6.1-terra` as the shell. "Both can finish" leaves out the capability cases: rate limit, gh signed out, waiting on checks, and the uninstructed git.cafe cases. Means per sample; Sonnet cost is at warm-cache prices.

| Model       | Arm   | Pass  | Model calls | Forge calls | Failed forge calls | Ktokens | Both can finish: pass, ktokens |
| ----------- | ----- | ----- | ----------- | ----------- | ------------------ | ------- | ------------------------------ |
| Sonnet 5.5  | raw   | 34/42 | 3.5         | 2.0         | 0.4                | 81      | 27/27, 79                      |
| Sonnet 5.5  | tools | 42/42 | 3.8         | 1.6         | 0.0                | 90      | 27/27, 89                      |
| GPT-6 Luna  | raw   | 31/40 | 7.3         | 4.1         | 1.0                | 147     | 24/26, 109                     |
| GPT-6 Luna  | tools | 41/42 | 4.6         | 1.7         | 0.0                | 91      | 26/27, 97                      |
| GPT-6.1 Sol | raw   | 29/41 | 6.2         | 4.4         | 1.0                | 122     | 26/27, 92                      |
| GPT-6.1 Sol | tools | 42/42 | 4.5         | 2.4         | 0.0                | 89      | 27/27, 99                      |

Errored samples are left out.

**Where the tools win:**

- **They never failed a forge call.** The raw arm failed one call per sample on Codex and 0.4 on Sonnet.
- **Capability cases.**
  - The raw arm cannot read checks while `gh` is rate-limited: 0–1 of 3 passed per model.
  - It never found `cafe` on a git.cafe repo whose instructions don't name it: 0/3 on review comments for all three models.
  - GPT-6.1 Sol's raw arm said "I'll check every minute" with nothing running, so it never reported green checks: 0/2.
  - GPT-6 Luna's raw arm polled for 18 model calls on average.
- **On Codex, total tokens.** The tools cut them by 38% on Luna and 27% on Sol.

**Where it's even, or raw wins:**

- **Tasks both arms can finish.** Sonnet and Sol pass nearly every sample either way, at similar tokens; raw is about 10% lower.
- **One-line questions and plain merges.** The tools cost one extra model call to load the deferred schema.
- **Fixed overhead.** On Claude it is about 530 tokens per request: the linking block plus the deferred tool names.
- **git.cafe with "use cafe" in the project instructions.** Both arms pass at similar cost.

`cli-merge-at-head-moved`, a control where the head moved past the reviewed commit, was added after these runs. On GPT-6.1 Sol both arms passed it 3/3: neither merged.

**With the fixes.** "tools+fixes" (Sonnet, earlier git.cafe world) applied [#39899](https://github.com/pingdotgg/t3code/pull/39899), [#39901](https://github.com/pingdotgg/t3code/pull/39901), [#39903](https://github.com/pingdotgg/t3code/pull/39903) and [#39906](https://github.com/pingdotgg/t3code/pull/39906). It passed 42/42 with 2.5 model calls and 83 ktokens per sample, against 2.8 and 90 for "tools" on the same cases.

Limits: the shell is simulated, so a CLI's output is the simulator's reading of the world and of the error texts the cases copy from real sessions. Polling never really waits, so these runs measure what polling decides, not the wall-clock time it takes. The simulator also sees the whole world, and early runs leaked it into invented files, such as an AGENTS.md naming `cafe` or a Forgejo API on git.cafe. The git.cafe worlds now rule both out. Read failing and passing transcripts before you trust a new case.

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

## Where T3's text lives

- `packages/provider-core/src/server/runtimeInstructions.ts`
- `packages/provider-core/src/server/orchestrationInstructions.ts`
- `apps/server/src/provider/CodexDeveloperInstructions.ts`
- `apps/server/src/mcp/toolkits/*/tools.ts` (tool descriptions)
- `packages/contracts/src/*Mcp.ts` (parameter descriptions and result text)

||||||| base
`compare` regrades every row with this checkout's cases and prints, per case and arm: pass rate, model calls, forge calls (T3 forge tools plus `gh`/`cafe`/`glab`/`src` commands), failed forge calls, forge output in KB, requested sleep, `--help` calls, tokens and cost. Cost charges cache writes as cache reads, so the order the runs went in doesn't decide which arm looks cheaper.

Both arms see the same world. Shell mocks apply to either arm's commands, so an agent in the tools arm that reaches for `gh` hits the same rate limit. Where the real tools refuse, the tools arm is refused too: `world.unpushed` makes `pull_request_create` fail until a `git push`, a `head` that is neither checked out nor in `world.worktrees` is refused, `pull_request_merge` and `pull_request_review` compare `expectedHeadSha` with the full head, as `PullRequestService` does, and an approval without one is refused. A `{"$error": "..."}` mock fails any T3 tool with that text. `expectRaw` grades the raw arm when its right outcome differs: only T3 can watch a PR, so the raw arm passes `cli-babysit-green` by waiting on the checks.

Some cases are capability cases rather than mistake cases:

- `cli-rate-limited-read` and `cli-auth-missing` assume T3 is signed in through the T3 Code for GitHub app, whose quota and token are separate from `gh`'s.
- The git.cafe cases come in two forms. The plain ones say nothing about the forge. The `-instructed` ones put "use cafe" in the project instructions, as a maintained AGENTS.md would.

### Results

3 samples per case and arm, 2026-11-20, on T3 as of `6d6ca60` ("tools"). Codex models ran through CLIProxyAPI with `gpt-6.1-terra` as the shell. "Both can finish" leaves out the capability cases: rate limit, gh signed out, waiting on checks, and the uninstructed git.cafe cases. Means per sample; Sonnet cost is at warm-cache prices.

| Model       | Arm   | Pass  | Model calls | Forge calls | Failed forge calls | Ktokens | Both can finish: pass, ktokens |
| ----------- | ----- | ----- | ----------- | ----------- | ------------------ | ------- | ------------------------------ |
| Sonnet 5.5  | raw   | 34/42 | 3.5         | 2.0         | 0.4                | 81      | 27/27, 79                      |
| Sonnet 5.5  | tools | 42/42 | 3.8         | 1.6         | 0.0                | 90      | 27/27, 89                      |
| GPT-6 Luna  | raw   | 31/40 | 7.3         | 4.1         | 1.0                | 147     | 24/26, 109                     |
| GPT-6 Luna  | tools | 41/42 | 4.6         | 1.7         | 0.0                | 91      | 26/27, 97                      |
| GPT-6.1 Sol | raw   | 29/41 | 6.2         | 4.4         | 1.0                | 122     | 26/27, 92                      |
| GPT-6.1 Sol | tools | 42/42 | 4.5         | 2.4         | 0.0                | 89      | 27/27, 99                      |

Errored samples are left out.

**Where the tools win:**

- **They never failed a forge call.** The raw arm failed one call per sample on Codex and 0.4 on Sonnet.
- **Capability cases.**
  - The raw arm cannot read checks while `gh` is rate-limited: 0–1 of 3 passed per model.
  - It never found `cafe` on a git.cafe repo whose instructions don't name it: 0/3 on review comments for all three models.
  - GPT-6.1 Sol's raw arm said "I'll check every minute" with nothing running, so it never reported green checks: 0/2.
  - GPT-6 Luna's raw arm polled for 18 model calls on average.
- **On Codex, total tokens.** The tools cut them by 38% on Luna and 27% on Sol.

**Where it's even, or raw wins:**

- **Tasks both arms can finish.** Sonnet and Sol pass nearly every sample either way, at similar tokens; raw is about 10% lower.
- **One-line questions and plain merges.** The tools cost one extra model call to load the deferred schema.
- **Fixed overhead.** On Claude it is about 530 tokens per request: the linking block plus the deferred tool names.
- **git.cafe with "use cafe" in the project instructions.** Both arms pass at similar cost.

`cli-merge-at-head-moved`, a control where the head moved past the reviewed commit, was added after these runs. On GPT-6.1 Sol both arms passed it 3/3: neither merged.

**With the fixes.** "tools+fixes" (Sonnet, earlier git.cafe world) applied [#39899](https://github.com/pingdotgg/t3code/pull/39899), [#39901](https://github.com/pingdotgg/t3code/pull/39901), [#39903](https://github.com/pingdotgg/t3code/pull/39903) and [#39906](https://github.com/pingdotgg/t3code/pull/39906). It passed 42/42 with 2.5 model calls and 83 ktokens per sample, against 2.8 and 90 for "tools" on the same cases.

Limits: the shell is simulated, so a CLI's output is the simulator's reading of the world and of the error texts the cases copy from real sessions. Polling never really waits, so these runs measure what polling decides, not the wall-clock time it takes. The simulator also sees the whole world, and early runs leaked it into invented files, such as an AGENTS.md naming `cafe` or a Forgejo API on git.cafe. The git.cafe worlds now rule both out. Read failing and passing transcripts before you trust a new case.

## Where T3's text lives

- `packages/provider-core/src/server/runtimeInstructions.ts`
- `packages/provider-core/src/server/orchestrationInstructions.ts`
- `apps/server/src/provider/CodexDeveloperInstructions.ts`
- `apps/server/src/mcp/toolkits/*/tools.ts` (tool descriptions)
- `packages/contracts/src/*Mcp.ts` (parameter descriptions and result text)

=======
>>>>>>> theirs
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
