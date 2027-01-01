# Workflows

For one prompt use a [scheduled task](./project-settings.md#scheduled-tasks-and-webhooks). Workflows run TypeScript on your server and save completed steps across restarts. Only install workflows you trust.

## Enable workflows

Turn on **Settings → Labs → Workflows** on the server that will run them (or set `"workflowsEnabled": true` in `~/.t3/userdata/settings.json` on headless servers). Existing runs pause while disabled and resume when re-enabled.

## Create a workflow

Place `.ts` files in `~/.t3/workflows/` (or the path in `T3CODE_WORKFLOWS`). The server watches the folder and hot-reloads valid edits.

- **With an agent (recommended)**: Copy the [`t3-workflows` skill](https://github.com/pingdotgg/t3code/blob/main/skills/t3-workflows/SKILL.md) into your agent's skills folder (e.g. `~/.claude/skills/` or `~/.agents/skills/`) and describe what you want.
- **Directly**: Edit files in `~/.t3/workflows/` or use **Definitions** on the Workflows page (**Open workflows** in the command palette; saving/deleting in the app requires terminal access).

Example (`~/.t3/workflows/release.ts`):

```ts
const { workflow, step, ask, stop, title } = T3;

export default workflow(
  "release",
  { version: 1, payload: Schema.Struct({ name: Schema.String }) },
  Effect.fn(function* (payload) {
    yield* title(`Release ${payload.name}`);
    const notes = yield* step("notes", { returns: Schema.String }, Effect.succeed("3 fixes"));
    const answer = yield* ask("ship", {
      title: `Ship ${payload.name}? ${notes}`,
      choices: ["Ship", "Hold"],
    });
    if (Option.isNone(answer) || answer.value.choice !== "Ship") return yield* stop("held back");
    return { shipped: payload.name };
  }),
);
```

- `T3`, `Effect`, `Schema`, and `Option` are globals—no imports needed.
- Filenames may use letters, digits, `-`, `_`, and `.`. Dot-files and subfolders are ignored (put shared helpers in a subfolder; edits to them reload the workflows that import them).
- **Versioning**: Keep older workflow versions defined while they have unfinished runs; bump `version` to deploy new steps alongside active runs.

## Wait for delegated work

Give `T3.agent` a `returns` schema and ask the agent to call `t3_submit_output` when the result arrives. Otherwise the first turn's last message ends the step. Set `quiet` longer than the expected wait to avoid early reminders. Include waiting and corrections in `timeout`.

## Merge a pull request

Wait for the checks, stop unless the pull request is open and passing, then merge the commit the wait gave as `headSha`. Take `pullRequests`, `step` and `stop` from `T3`; `project` and `url` name the pull request.

```ts
Effect.fn(function* () {
  const at = yield* pullRequests.wait(
    "checks",
    { project, url },
    { until: "checks", timeout: "2 hours" },
  );
  if (
    Option.isNone(at) ||
    at.value.state !== "open" ||
    at.value.checks !== "passing" ||
    at.value.headSha === undefined
  ) {
    return yield* stop("not ready to merge");
  }
  const merged = yield* step.try(
    "merge",
    { returns: Schema.Void },
    pullRequests.act({ project, url }, "merge", { expectedHeadSha: at.value.headSha }),
  );
  if (merged.outcome === "failed") return yield* stop(merged.reason);
});
```

`merge` and `enable-auto-merge` need `expectedHeadSha`. `merge` reads the pull request again and refuses unless it is open, its checks pass and its head is the named commit. A pull request with no listed checks is refused. `enable-auto-merge` leaves the waiting to the host: it merges at once where the host requires no checks, and the host may also merge later pushes once their checks pass. A host that gives no `headSha` cannot be merged on this way.

The merge goes inside `step.try` so that a failure comes back as `failed` with a `reason`. If the head moved, wait again and merge under new step names (such as `checks-2` and `merge-2`) instead of retrying the same commit.

Known limits of `merge`:

- Bitbucket does not apply the named commit when it merges, so a push at that moment can be included.
- GitLab's rebase method merges the rebased commit, not the one you named.
- GitHub's checks can have run on a test merge with an older base.

## CLI commands

```sh
t3 workflow start <name> --input '<json>' --key <key>
t3 workflow list [--status paused] [--tag <tag>] [--subject <url or id>]
t3 workflow show <run>
t3 workflow resume <run>
t3 workflow cancel <run> [--reason '<why>']
t3 workflow questions [--kind <kind>]
t3 workflow signal '{"choice":"yes"}' --run <run> --wait <name>
t3 workflow signal '<json>' --workflow <name> --channel <channel>
t3 workflow withdraw --run <run> --wait <name> [--reason '<why>']
t3 workflow hooks
t3 workflow store list
t3 workflow store set <key> '<json>'
```

- `--key` deduplicates starts across retries and version bumps.
- `signal` answers an open question or wakes a channel wait (signals sent before a channel wait are buffered for 7 days by default).
- `withdraw` cancels an open question so `ask` returns `None`.
- `store` reads/writes shared state persisted between runs.

## Concurrency limits

- **Whole-workflow cap**: Set `concurrency: 4` in workflow options.
- **Step pools**: Wrap a section in `within("builders", { limit: 4 }, ...)` (`limit: 1` acts as a lock). Waiting runs show as **Queued** in FIFO order; resumed runs re-acquire their pools first.
- Avoid nesting `within` on the same pool name (or a workflow's own concurrency pool), and avoid holding a lock across `invoke` if the child needs the same pool. Step names starting with `@pool:` are reserved.

## Triggers

- **Schedules**: `every` runs on an interval; `daily` runs at a local time of day (skipped if missed by >10 minutes while offline).
- **Webhooks**: Run `t3 workflow hooks` to get each hook's secret path (prepend your server URL). Deduplicates retries by delivery header (e.g. `X-GitHub-Delivery`), rejects bodies >1 MiB, and rate-limits to 60 runs/min (`429`). Blocked if managed policy disables webhooks.
- **Issues & PRs**: Triggers automatically on new issues or PRs via **Settings → Source control & issues** (polled ~every minute; only items opened after the workflow first loads).

## Follow runs and answer questions

Keep the original server online and Workflows enabled. In the command palette choose **Open workflows → Needs you**. Select the run, press a choice number and Enter. **All runs** shows steps, agent threads and failures.

Failed code steps retry after 5, 20 and 80 minutes. Choose **Resume** to retry now or restart a failed agent step. Cancel permanently stops active turns and child runs.
