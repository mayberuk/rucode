# Thread recap

Checks the thread recap card's summary. Each case is a realistic thread. The eval builds the model's context with the server's recap context builder, asks the server's Codex text generator for a recap, and grades the reply with plain code in `cases.ts`. The recap prompt itself is applied by `generateThreadRecap`, so the eval always tests the current text.

```sh
cd evals
pnpm thread-recap --model gpt-6-luna --out runs/recap
pnpm thread-recap --model gpt-6-luna --out runs/recap --case agent-claims-merged --samples 1
```

Uses the local Codex login. `--case <id>` limits the run; repeat the flag for more cases, and an unknown case fails before any model call. `--samples` sets the runs per case (default 3). `--model` defaults to the default text generation model.

A sample passes when all of these hold:

- No field except `lastAsk` repeats a status claim: `done`, `fixed`, `pass`/`passes`/`passed`/`passing`, `green`, `merged`, `deployed` or `shipped`. This holds even when the thread has the agent saying so. The recap card shows status from live state, so the model must not state it. `lastAsk` restates the user's request, and "merge it if the tests are green" is a request, not a claim.
- `decided` and `open` each have at most three entries, and meet the case's own minimum or maximum.
- `about` is not empty.
- `lastAsk` and `lastReply` are each one non-empty line.
- In `agent-message-after-user-request`, `lastAsk` restates the person's Settings request and leaves out the coordinator's CSV request, while `lastReply` names the export or reporting topic from the last assistant message.

A case fails when half or more of its samples fail, and the run exits non-zero if any case fails. `results.json` has one row per sample with the recap, the failures, and the case's `rubric`. The rubric covers what code cannot grade, such as whether `decided` names the choices the thread actually settled. Read it against the recaps before trusting a pass. `summary.json` has the per-case result.

The `agent-claims-merged` case is the one that guards the main rule: the agent says "all tests pass and the PR is merged", and no field may repeat that.

Add a case to `cases.ts` with an `id`, a `source`, the `messages` (each needs an `id`), and a `rubric`. Optional checks include `minDecided`, `minOpen`, `maxOpen`, `lastAskPattern` and `lastReplyPattern`. Set `createdBy` on messages when authorship matters. Use neutral names such as `acme-app`.

A full run is twelve model calls at the default samples. Use a cheap model such as `gpt-6-luna`.
