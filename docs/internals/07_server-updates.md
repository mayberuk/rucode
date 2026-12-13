# Server updates

## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC and never rewrite their service definition. Foreground CLI
processes do not self-update.

Remote updates replace only the server child, not the launcher, so every existing background service
lags behind after a launcher-protocol bump. Keep new server runtimes compatible with the previous
launcher protocol unless impossible, and validate protocol compatibility during preflight.

Installations use exact versions and stage/preflight before publishing an immutable runtime so
restarts never depend on npm cache eviction or a moving tag.

## Account launch fence

The [account launch fence](../../apps/server/src/launchFence/LaunchFence.ts) lives outside the RuCode
home so it stays closed across a restart, a trial runtime, or a database restore. A closed fence
refuses new launches, lets running work finish, and defers owed work until the operator releases it.

On an enforced profile, updates, restarts, runtime publication, and pruning require a valid closed
fence and quiet protected work. Stale or unreadable fences still block launches. Both maintenance
requirements apply with `force`.

## Commit boundary and database rollback

1. Record the pending update durably (atomic rename + fsync) before stopping the old child.
2. Refuse the update if a database snapshot will not fit on disk. After the old child exits, snapshot
   SQLite (main, WAL, SHM) once per update so failed trial migrations are reversible without down
   migrations. Never overwrite that snapshot on retry. Files outside SQLite (such as attachments)
   are outside this rollback boundary.
3. Start the new runtime as a trial. It must finish migrations, acquire fallible dependencies, bind
   HTTP, and hold long-running roots at the activation gate before reporting `prepared`.
4. Only after the launcher commits the new version durably and replies `committed` may the child
   release activation gates and accept work. A failed or timed-out trial stops and restores the
   snapshot before booting the old version.

## Client acknowledgement

An accepted update RPC is only pending. Clients correlate the launcher's update ID with the
reconnected ready state to distinguish commit from rollback. Desktop updates use a two-phase handoff
(prepare token while connected, commit after receiving it) because installing stops the bundled
backend.

## Recovering interrupted threads

A provider CLI is the transport; the background task processes it started are the work. The CLI
ends with the server and is resumed from the provider's session store, but a shell or monitor runs
in its own session and keeps going, so cancelling it at restart throws away work that was fine.

- A shutdown leaves the Claude agent scope running and kills the CLI itself, because closing the
  CLI's stdin makes it kill its jobs
  ([`ClaudeAdapterV2.ts`](../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts)). Boot
  keeps the scopes that still hold a task process and stops the rest of the owned slice
  ([`agentScope.ts`](../../apps/server/src/process/agentScope.ts)).
- Boot adopts a process only when its stdout is a Claude task output file whose session and task id
  match a roster entry on a cut run ([`taskProcesses.ts`](../../apps/server/src/process/taskProcesses.ts)).
  No pid is persisted, so a crash needs no extra bookkeeping; `/proc` is the record.
  [`AdoptedBackgroundWork.ts`](../../apps/server/src/orchestration-v2/AdoptedBackgroundWork.ts)
  wakes the thread once when the process exits.
- A waiting run whose awaited work is all adopted stays waiting. A running run is still cut and
  continued, and its note lists adopted work separately from cancelled work
  ([`RestartBackgroundNote.ts`](../../apps/server/src/orchestration-v2/RestartBackgroundNote.ts)).
- Native subagents run inside the CLI, so they are resumed from the session store, not adopted.
- macOS and Windows find no task processes, so they keep cancel-and-note.

Around that:

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).

`apps/server/scripts/verify-restart-survival-live.ts --mode survival` proves this against a real
Claude thread on a scratch server, for a SIGTERM restart and a SIGKILL one.
