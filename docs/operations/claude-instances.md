# Claude instances for dispatch and the coordinator

On the default 400,000-token window, the Dec 9–19 baseline recorded median compaction at 367,475 tokens for drivers (142 events) and 367,417 for the coordinator (24 events). Give both a 333,000-token window to compact at about 300,000. Biruk's own threads stay on the default Claude instance at 400,000.

## Configure the instances

- Claude Code reserves 33,000 tokens inside the configured window. A 333,000-token window therefore gives a 300,000-token compaction threshold, but only on a model whose context is larger than 333,000 tokens. On a smaller one, such as a 200,000-token model, the setting never applies. [Claude adapter](../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L317)
- A non-empty instance `autoCompactWindow` takes precedence over `--settings '{"autoCompactWindow":300000}'` in the launch arguments, which takes precedence over Claude's user settings file. Disabling compaction takes priority over the window. [Window resolution](../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L6901)
- Merge these three entries into `providerInstances` in `<stateDir>/settings.json` (`~/.t3/userdata/settings.json` on the devbox). Keep `autoCompactWindow` a string. RuCode re-reads the file within a second. New sessions pick up the change without a server restart. [Settings watcher](../../apps/server/src/serverSettings.ts#L1686)

```json
{
  "providerInstances": {
    "driver": {
      "driver": "claudeAgent",
      "config": {
        "autoCompactWindow": "333000"
      }
    },
    "lean-worker": {
      "driver": "claudeAgent",
      "config": {
        "autoCompactWindow": "200000"
      }
    },
    "coordinator": {
      "driver": "claudeAgent",
      "config": {
        "autoCompactWindow": "333000"
      }
    }
  }
}
```

- Set `driver.config.launchArgs` from the driver row in dispatch's startup-profile table (`plugins/dispatch/references/startup-profiles.json` in cc-plugins). Set `lean-worker.config.launchArgs` from the hand-spawned worker row. Each `launchArgs` value is one string. Leave the coordinator without profile flags.
- Keep `--mcp-config` out of the launch arguments. RuCode sends Model Context Protocol (MCP) servers to Claude over standard input. RuCode handles `--settings`, `--add-dir`, `--plugin-dir`, `--permission-mode`, `--append-system-prompt`, `--append-system-prompt-file`, and `--dangerously-skip-permissions`. Other flags are passed to Claude Code unchanged and unvalidated on ordinary launches. Launch arguments that set permissions apply only to threads in Full access, where they can narrow it. Stricter threads drop `--permission-mode`, `--dangerously-skip-permissions`, `--allow-dangerously-skip-permissions`, `--allowedTools`, `--permission-prompt-tool`, `--agents`, `--add-dir`, `--bare` and `--safe-mode`, and add `user` to a `--setting-sources` list. In `--settings`, they keep only the `permissions`, `sandbox` and `autoMode` keys that restrict: masked sandbox credentials become denied, and `soft_deny` and `hard_deny` lists gain `"$defaults"`. They also drop `disableAllHooks`, `enableAllProjectMcpServers`, `enabledMcpjsonServers`, `skipWebFetchPreflight`, and `CLAUDE_CODE_PLUGIN_DIRS`, `CLAUDE_CODE_SIMPLE` and `CLAUDE_CODE_SAFE_MODE` from `env`. Other settings pass unchanged. A Full access thread whose bypass is unavailable still takes `--permission-mode default` (or `manual`), `plan` or `dontAsk`, and `acceptEdits` when it runs in Auto. [Launch argument handling](../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L2845)

## Route threads and check rotation

- Launch driver threads with the `driver` instance selected. For a delegated task, set `target.providerInstanceId` to `driver` or `lean-worker` to select its instance explicitly. [Delegation target](../../apps/server/src/mcp/OrchestratorMcpService.ts#L1857)
- Select `coordinator` as `providerInstanceId` when creating the coordinator profile. `CoordinatorService.create` uses that field as the thread's model selection instance and stores the profile as `coordinatorProfile`. [Coordinator creation](../../apps/server/src/coordinator/CoordinatorService.ts#L1300)
- Rotation arms at 150,000 used tokens or 60% of the reported compaction threshold. It sends at cache lapse, with immediate sending at 250,000 used tokens or 85%. At a 300,000 threshold, the percentage triggers are 180,000 and 255,000, both before compaction. The fixed triggers are reached first if usage climbs through each threshold. [Coordinator handover](../../apps/server/src/mcp/toolkits/coordinator/handover.ts#L603)

## Verify after applying

Take a SQLite snapshot so the copy includes committed writes from the write-ahead log. Run the checks against the copy with the connection open read-only. Leaving the SQLite shell deletes the copy, which holds full conversations.

The copy stops at the moment you take it. The checks below wait for something to happen, such as a compaction, a delegate's first call or a handover. After each one happens, leave the shell and take a new snapshot before you query it.

```sh
(
  snapshot_dir=$(mktemp -d)
  trap 'rm -rf "$snapshot_dir"' EXIT
  sqlite3 -readonly "<stateDir>/statev2.sqlite" ".backup '$snapshot_dir/statev2.sqlite'"
  sqlite3 -readonly "$snapshot_dir/statev2.sqlite"
)
```

Set `:since` to the rollout time in UTC (for example, `2026-12-20T00:00:00Z`) and bind the delegate and coordinator thread IDs where used. In the SQLite shell, use `.parameter init` and `.parameter set` for these bindings.

- **Driver compaction.** Check that automatic compactions in fresh driver sessions have `beforeTokenCount` near 300,000. Manual compactions can produce other values.

  ```sql
  SELECT item.thread_id, item.updated_at,
         json_extract(item.payload_json, '$.beforeTokenCount') AS before_tokens
  FROM orchestration_v2_projection_turn_items AS item
  JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
  WHERE run.provider_instance_id = 'driver'
    AND item.type = 'compaction'
    AND julianday(item.updated_at) >= julianday(:since)
  ORDER BY item.updated_at DESC;
  ```

- **Lean-worker first call.** Start a fresh delegate and compare its first recorded model-call input tokens, including cached input, with the hand-spawned worker profile's target. Use the event history because the provider-turn projection keeps the latest usage sample.

  ```sql
  SELECT event.occurred_at,
         json_extract(event.payload_json, '$.tokenUsage.inputTokens') AS first_input_tokens
  FROM orchestration_events AS event
  JOIN orchestration_v2_projection_runs AS run
    ON run.run_id = json_extract(event.metadata_json, '$.runId')
  WHERE event.application_event_version = 2
    AND event.stream_id = :delegate_thread
    AND event.event_type = 'provider-turn.updated'
    AND run.provider_instance_id = 'lean-worker'
    AND json_extract(event.payload_json, '$.tokenUsage.inputTokens') > 0
    AND julianday(event.occurred_at) >= julianday(:since)
  ORDER BY event.sequence
  LIMIT 1;
  ```

- **Coordinator handover.** Monitor a fresh coordinator session through its first rotation. Expect a handover with zero prior compactions since rollout. No result means the check has yet to observe a handover.

  ```sql
  SELECT handover.updated_at,
         (SELECT count(*)
          FROM orchestration_v2_projection_turn_items AS item
          WHERE item.thread_id = handover.thread_id
            AND item.type = 'compaction'
            AND item.ordinal < handover.ordinal
            AND julianday(item.updated_at) >= julianday(:since)) AS prior_compactions
  FROM orchestration_v2_projection_turn_items AS handover
  WHERE handover.thread_id = :coordinator_thread
    AND handover.type = 'user_message'
    AND json_extract(handover.payload_json, '$.text') LIKE 'RuCode coordinator handover:%'
    AND julianday(handover.updated_at) >= julianday(:since)
  ORDER BY handover.ordinal
  LIMIT 1;
  ```
