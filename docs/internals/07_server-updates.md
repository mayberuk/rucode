# Server updates

The [launcher](../../apps/server/src/serviceLauncher.ts) alone writes durable service state.
Remote updates replace the child only. Preflight exact staged versions against the running
launcher's advertised behavior. A unit file or protocol version cannot tell you whether
migration progress extends its trial deadline. Keep local `t3 update --yes` outside RuCode available
without that deadline.

## Account launch fence

The [account launch fence](../../apps/server/src/launchFence/LaunchFence.ts) lives outside the RuCode
home so it stays closed across a restart, a trial runtime, or a database restore. A closed fence
refuses new launches, lets running work finish, and defers owed work until the operator releases it.

On an enforced profile, updates, restarts, runtime publication, and pruning require a valid closed
fence and quiet protected work. Stale or unreadable fences still block launches. Both maintenance
requirements apply with `force`.

## Restarting on an agent's request

[`SafeRestart`](../../apps/server/src/restart/SafeRestart.ts) restarts the background service for an
agent. It refuses new launches, waits until a restart would cut nothing off, then restarts. The
request returns at once because the calling thread is itself mid-turn. The test is whether work
lives in the database or in a process the restart ends.

| Blocks the restart                                  | Safe to restart over                                              |
| --------------------------------------------------- | ----------------------------------------------------------------- |
| A turn preparing, starting or running               | Queued runs and owed wakes                                        |
| A waiting run with a pending question or approval   | A parent waiting on delegated tasks; each child counts for itself |
| A live native subagent                              | Pull request watches                                              |
| A running scheduled task                            | Scheduled tasks that are not running                              |
| A background shell the next process would not adopt | A background shell the next process would adopt                   |
|                                                     | A finished background shell                                       |

A starting run whose start is still pending in the outbox does not block when its prompt is a
person's own: the hold defers that start, and the next process resends it or holds it as a queued
message. Any other pending start blocks, because the next process may drop it unsent.

Work that cannot be read counts as blocking. The status names the sources that cannot be read. The log
records the hold being taken, how it ended with counts by kind of blocker, and a source's
readability only when it changes.

The launch hold is in memory, not a record on disk, so it ends with the process and the new one
starts open. A wait that times out or is cancelled reopens launches and stops nothing. Holds are
counted, because an update that waited can take its own while a restart holds launches.

An update a person sets to run when idle uses the same test but holds nothing back while it waits:
nobody is stuck behind it, so new work simply makes it wait longer, without a deadline. It takes the
hold only for a last check and the handoff, and work that started in between puts it back to waiting.
Downloading and checking the version always happens before the hold: launches are refused under it and
the update can no longer be cancelled. The wait is in memory too, so a server that restarts for
another reason forgets it.

On an enforced profile the hold authorizes nothing. The request needs the operator's valid closed
fence, and the restart itself still requires quiet protected work, which counts stored work. Queued
runs, held runs and pull request watches do not clear while launches are refused, so the request is
refused up front and names their counts. Owed wakes, due scheduled tasks and deferred starts are not
checked up front; they do not extend the wait, and the restart fails once nothing else blocks it.

A refused launch says that RuCode is restarting and names `t3 service restart` and the 4-hour limit
on the wait, not this wait's own deadline.
Those are the ways out once the requesting agent's turn has ended, because no new message can start
the turn that would cancel.

## Commit and rollback

- Persist pending intent before shutdown. Require space for a SQLite snapshot. A live clone needs
  WAL protection and validation against the stopped database. Fall back to an offline copy.
  Never overwrite a published snapshot on retry. Attachments are outside rollback.
- Report prepared only after migrations, dependency acquisition and binding. Gate work until
  durable launcher commit. An accepted RPC is pending. Match the update ID on reconnect.
  Desktop must return the prepare token before stopping its own backend.
- Stop failed trials before restoring. Never overwrite a file another reader holds.
  Restore under SQLite's exclusive lock or replace via a new file when readers remain.
  Retry disk exhaustion inside the launcher to avoid exhausting service restart limits.
  Retain the snapshot across restarts until the outcome is recorded.

## Interrupted work

Retire lost-process effects before admitting work; processes that are
still running are [adopted](#background-processes-survive-a-restart). Continue from the durable outbox only after
activation. Bound consecutive crash recoveries. Never auto-resume archived, settled, snoozed,
user-stopped turns or those awaiting approval, a question response or a secret.

### Background processes survive a restart

A provider CLI is the transport; the background task processes it started are the work. The CLI
ends with the server and is resumed from the provider's session store, but a shell or monitor runs
in its own session and keeps going, so cancelling it at restart throws away work that was fine.

- A shutdown leaves the Claude agent scope running and kills the CLI itself, because closing the
  CLI's stdin makes it kill its jobs
  ([`ClaudeAdapter.ts`](../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts)). Boot
  keeps the scopes that still hold a task process and stops the rest of the owned slice
  ([`agentScope.ts`](../../apps/server/src/process/agentScope.ts)).
- Boot adopts a process only when its stdout is a Claude task output file whose session and task id
  match a roster entry on a cut run ([`taskProcesses.ts`](../../apps/server/src/process/taskProcesses.ts)).
  No pid is persisted, so a crash needs no extra bookkeeping; `/proc` is the record.
  [`AdoptedBackgroundWork.ts`](../../apps/server/src/orchestration-v2/AdoptedBackgroundWork.ts)
  wakes the thread once when the process exits.
- A new session in the same Claude chat keeps commands and monitors the same way. They stay listed
  on the replaced session, and only a person's Stop, archiving, settling or deleting ends them. One
  that cannot be kept is reported to the chat and never started again. Subagents end with the old
  session.
- A waiting run whose awaited work is all adopted stays waiting. A running run is still cut and
  continued, and its note lists adopted work separately from cancelled work
  ([`RestartBackgroundNote.ts`](../../apps/server/src/orchestration-v2/RestartBackgroundNote.ts)).
- Native subagents run inside the CLI, so they are resumed from the session store, not adopted.
- macOS and Windows find no task processes, so they keep cancel-and-note.

`apps/server/scripts/verify-restart-survival-live.ts --mode survival` proves this against a real
Claude thread on a scratch server, for a SIGTERM restart and a SIGKILL one.
