# Server updates

<<<<<<< ours
## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC and never rewrite their service definition. Foreground CLI
processes do not self-update.

Remote updates replace only the server child, not the launcher, so every existing background service
lags behind after a launcher-protocol bump. Keep new server runtimes compatible with the previous
launcher protocol unless impossible, and validate protocol compatibility during preflight.

Older launchers give a trial a fixed deadline, and a fix to it never reaches a service that already
runs one. So a launcher that waits for migrations says so in its context, and without that the
staged target's preflight refuses a remote update that is likely to outlast the deadline and points
at `t3 update --yes`. Do not infer this from the protocol, which did not change, or from the
installed unit: a committed update repoints the unit while the old launcher keeps running. The first
nightlies that wait do not say so and are treated like older launchers. That refuses only a retry
after a timeout, since they have already run the migrations that are too slow. A local
`t3 update` passes the same arguments, but must never be refused this way: it has no deadline and is
the way out. Only the server's own request runs the preflight with the launcher's context and no
agent thread id. A local update clears the context, but older CLIs pass on what their shell
inherited. T3 terminals and most agents set the thread id, which covers those; an agent shell that
does not can still be refused, so the message says to use a terminal outside RuCode.

Installations use exact versions and stage/preflight before publishing an immutable runtime so
restarts never depend on npm cache eviction or a moving tag.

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

## Commit boundary and database rollback

1. Record the pending update durably (atomic rename + fsync) before stopping the old child.
2. Refuse the update if a database snapshot will not fit on disk. The launcher copies the main file
   under a WAL read transaction while the server runs, reflinking it on Linux when the filesystem
   can. A reflink costs time per extent, so cloning a fragmented database can take as long as
   copying it; neither should count as downtime. The space check only covers a clone, so a failed
   reflink falls back to the offline copy instead of a full copy beside the live server. Before
   the clone, the launcher retries a best-effort checkpoint up to the snapshot. This makes it
   unlikely that a later checkpoint writes the main file mid-clone, which on XFS stalls every
   reader behind the clone. A long-running older reader can still prevent it, and the clone goes
   ahead anyway because correctness comes from the WAL. The offline backup clones after the stop
   where a clone can't run beside the server: macOS `cp -c`, XFS before Linux 6.7 and btrfs
   before 6.10, which block every read for the whole clone. The launcher copies the WAL after
   shutdown and checks that SQLite sees the same page count and latest event as the stopped
   database; a failed check falls back to an offline copy.
   Never overwrite a published snapshot on retry. Files outside SQLite (such as attachments) are
   outside rollback.
3. Start the new runtime as a trial. It must finish migrations, acquire fallible dependencies, bind
   HTTP, and hold long-running roots at the activation gate before reporting `prepared`.
   Migrations scale with the database, so the trial reports `migrating` while they run and the
   launcher restarts its deadline on each report. Launchers that predate the report ignore it.
4. Only after the launcher commits the new version durably and replies `committed` may the child
   release activation gates and accept work. A failed or timed-out trial stops and restores the
   snapshot before booting the old version. Another process (a CLI command, a duplicate server, a
   `sqlite3` session) can have the database open, and copying over files it holds corrupts the
   restore. Copy in place under SQLite's exclusive lock. SQLite grants it only when no other
   connection holds state for the database, and a connection that opens or first reads later
   waits. That needs a copy into the same file: macOS `cp -c` replaces the file, so there a
   connection opened earlier keeps the old one. If a process keeps the database open, restore
   into a new file and rename it into place, so that process keeps the old files. Copy in place
   without the lock only when nothing shows another process: SQLite cannot lock the file at all
   (a full disk, not a database), or on Windows, where the lock is untested. Keep that snapshot
   through service restarts in case the old version cannot open the restore. Mark it `.retained`
   only after recording the outcome.
   The next valid update request reclaims it even if a reinstall cleared the update record.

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
- A new session in the same Claude chat keeps commands and monitors the same way. They stay listed
  on the replaced session, and only a person's Stop, archiving, settling or deleting ends them. One
  that cannot be kept is reported to the chat and never started again. Subagents end with the old
  session.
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
||||||| base
## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC and never rewrite their service definition. Foreground CLI
processes do not self-update.

Remote updates replace only the server child, not the launcher, so every existing background service
lags behind after a launcher-protocol bump. Keep new server runtimes compatible with the previous
launcher protocol unless impossible, and validate protocol compatibility during preflight.

Older launchers give a trial a fixed deadline, and a fix to it never reaches a service that already
runs one. So a launcher that waits for migrations says so in its context, and without that the
staged target's preflight refuses a remote update that is likely to outlast the deadline and points
at `t3 update --yes`. Do not infer this from the protocol, which did not change, or from the
installed unit: a committed update repoints the unit while the old launcher keeps running. The first
nightlies that wait do not say so and are treated like older launchers. That refuses only a retry
after a timeout, since they have already run the migrations that are too slow. A local
`t3 update` passes the same arguments, but must never be refused this way: it has no deadline and is
the way out. Only the server's own request runs the preflight with the launcher's context and no
agent thread id. A local update clears the context, but older CLIs pass on what their shell
inherited. T3 terminals and most agents set the thread id, which covers those; an agent shell that
does not can still be refused, so the message says to use a terminal outside RuCode.

Installations use exact versions and stage/preflight before publishing an immutable runtime so
restarts never depend on npm cache eviction or a moving tag.

## Commit boundary and database rollback

1. Record the pending update durably (atomic rename + fsync) before stopping the old child.
2. Refuse the update if a database snapshot will not fit on disk. The launcher copies the main file
   under a WAL read transaction while the server runs, reflinking it on Linux when the filesystem
   can. A reflink costs time per extent, so cloning a fragmented database can take as long as
   copying it; neither should count as downtime. The space check only covers a clone, so a failed
   reflink falls back to the offline copy instead of a full copy beside the live server. Before
   the clone, the launcher retries a best-effort checkpoint up to the snapshot. This makes it
   unlikely that a later checkpoint writes the main file mid-clone, which on XFS stalls every
   reader behind the clone. A long-running older reader can still prevent it, and the clone goes
   ahead anyway because correctness comes from the WAL. The offline backup clones after the stop
   where a clone can't run beside the server: macOS `cp -c`, XFS before Linux 6.7 and btrfs
   before 6.10, which block every read for the whole clone. The launcher copies the WAL after
   shutdown and checks that SQLite sees the same page count and latest event as the stopped
   database; a failed check falls back to an offline copy.
   Never overwrite a published snapshot on retry. Files outside SQLite (such as attachments) are
   outside rollback.
3. Start the new runtime as a trial. It must finish migrations, acquire fallible dependencies, bind
   HTTP, and hold long-running roots at the activation gate before reporting `prepared`.
   Migrations scale with the database, so the trial reports `migrating` while they run and the
   launcher restarts its deadline on each report. Launchers that predate the report ignore it.
4. Only after the launcher commits the new version durably and replies `committed` may the child
   release activation gates and accept work. A failed or timed-out trial stops and restores the
   snapshot before booting the old version. Another process (a CLI command, a duplicate server, a
   `sqlite3` session) can have the database open, and copying over files it holds corrupts the
   restore. Copy in place under SQLite's exclusive lock. SQLite grants it only when no other
   connection holds state for the database, and a connection that opens or first reads later
   waits. That needs a copy into the same file: macOS `cp -c` replaces the file, so there a
   connection opened earlier keeps the old one. If a process keeps the database open, restore
   into a new file and rename it into place, so that process keeps the old files. Copy in place
   without the lock only when nothing shows another process: SQLite cannot lock the file at all
   (a full disk, not a database), or on Windows, where the lock is untested. Keep that snapshot
   through service restarts in case the old version cannot open the restore. Mark it `.retained`
   only after recording the outcome.
   The next valid update request reclaims it even if a reinstall cleared the update record.

## Client acknowledgement

An accepted update RPC is only pending. Clients correlate the launcher's update ID with the
reconnected ready state to distinguish commit from rollback. Desktop updates use a two-phase handoff
(prepare token while connected, commit after receiving it) because installing stops the bundled
backend.

## Recovering interrupted threads

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).
=======
The [launcher](../../apps/server/src/serviceLauncher.ts) alone writes durable service state.
Remote updates replace the child only. Preflight exact staged versions against the running
launcher's advertised behavior. A unit file or protocol version cannot tell you whether
migration progress extends its trial deadline. Keep local `t3 update --yes` outside T3 available
without that deadline.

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

Retire lost-process effects before admitting work. Continue from the durable outbox only after
activation. Bound consecutive crash recoveries. Never auto-resume archived, settled, snoozed,
user-stopped turns or those awaiting approval, a question response or a secret.
>>>>>>> theirs
