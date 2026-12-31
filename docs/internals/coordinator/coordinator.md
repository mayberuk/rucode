# Coordinator

The coordinator is a server service that tracks the threads it oversees: stage, health, what each
waits on, and what it spends. It contains no model. Its facts come from RuCode's event stream and
from dispatch's run feed, and it wakes the coordinator thread only when a rule says so. This page
holds the decisions that are easy to undo by accident. The code is the reference for everything
else.

## One coordinator per login

- The wake batch, grant, rules, cursors and standing orders are all kept per server, so a server
  has at most one coordinator. Several per server would need every one of them keyed.
- The profile is a setting in the coordinator's key-value table (`coordinator_kv`), and remote
  records are new record kinds in the existing tables. This needs no database migration, which
  the fork [does not add](../legacy-orchestration-migration.md).
- The profile owns one hidden thread for life. A fresh session replaces the provider session
  inside that thread ([rotation](messaging.md#sessions-rotate-on-context-size)), so idle
  compaction and auto-settlement skip it.
- Removing a coordinator releases its threads, supersedes its open calls and settles its thread.
  The grant, rules and standing orders belong to the login and survive. An interrupted removal is
  saved and finished before anything else is created.

## Across servers

Each server keeps its own coordinator and facts. Linked servers share only what goes over
[peer links](../05_remote.md#peer-links): a directory of coordinator names and scopes, and status
reports. Streaming one server's events to another was rejected as a second sync protocol.

- A thread routed by scope to a peer's coordinator gets a `remote-oversight` record on its own
  server. Its status reports are recorded there and forwarded to the peer, which keeps them as
  `remote-thread` records for the desk.
- A remote thread is report-only. The coordinator's server has none of its events, so it gets no
  health tracking, grant facts or hygiene from that side. Keep an unreadable, missing, or timed-out
  result unknown in [Chief's work-state reader](../../../apps/server/src/chief/WorkState.ts). Treating
  it as finished would close a question or mark work done when a peer was simply out of reach.
- An unreachable coordinator is said to be unreachable, in the thread's turn context and in the
  report's result. It is never treated as absent and replaced by the local one.

## Event cursor

- The cursor lives in the coordinator's own table, not in a position shared with other readers.
  A restart resumes from it with `sink.stream({ afterSequence })`
  ([DomainEventIngest.ts](../../../apps/server/src/coordinator/DomainEventIngest.ts)). The
  coordinator can never move another reader's position, and a bug in it cannot make another
  reader skip events.
- The first start seeds the cursor at the latest event and skips history. Replaying old events
  would wake the coordinator on news that is no longer news.
- A failed cursor read is not a first start. Treating it as one would re-seed at the latest event
  and silently skip everything written since the last save, so the ingest reports the source failed
  and retries.
- An event whose handling fails is retried in place, then delivered again from the cursor. After
  five failures in a row at one sequence it is written to a `dead-letter` record and skipped, so one
  poison event cannot halt every later one. A store fault that lasts about two minutes therefore
  loses that event, and the record says which. The `rucode-events` source stays live, so every
  fact read from it stays readable. The snapshot lists unread records as their own `dead-letters`
  source, failed until the person clears them with the `coordinator.markDeadLetterRead` RPC; its detail names the latest record and the unread count. No fact names that source,
  so a failure there blinds nothing. Spend recomputation is best-effort and never counts toward
  this.
- The cursor is saved every 100 events, every 2 seconds, and at shutdown. After a crash, the
  events since the last save are delivered again, so event handling must tolerate a repeat.

## Restart-cut runs

A restart that cuts a run short starts a continuation of it. The continuation names the cut run in
`restartContinuationOfRunId`; the coordinator follows that link instead of reporting a failure
([recovery rules](../07_server-updates.md#recovering-interrupted-threads)).

- A cut run is held for 90 seconds before it is reported as failed. Startup recovery can be slow to
  create the continuation, so the window has to cover that. If the continuation appears in time,
  the coordinator reports the run as continued.
- Three continuations in a row within a five-minute window are reported as a failure at once. That
  is the same limit and window RestartContinuation uses to give up, so a run that keeps getting cut
  cannot hide behind its continuations.
- A run cancelled before it started never counts as cut.

## Freshness

- Every fact carries its source, the time it was observed, and a budget in seconds.
  [`readFact`](../../../packages/shared/src/coordinator/freshness.ts) shows a value only while its
  budget holds and its source is `live` and inside that source's own budget. Otherwise the reading
  is `unknown since` the observed time. It never falls back to the last value.
- A driver's own words have a 45 minute budget, except where nobody is left to renew them. Done
  stands until the chat reports another stage. Blocked, paused and a wait stand until the chat runs
  again. Without this, a chat that rightly waits looks abandoned and raises an alarm. "Building" of
  an idle chat still expires: that is work that stopped without a word.
- The server applies the same rule when it builds a snapshot and sends `null` in place of an
  expired value ([CoordinatorService.ts](../../../apps/server/src/coordinator/CoordinatorService.ts)).
  A client that forgets the helper still cannot display a stale value. Checking freshness only in
  the client was rejected for this reason.
- Facts that change only when an event arrives (provider, helper counts, pull requests) have no
  budget of their own. They stay valid while the event feed is live and turn unknown when it goes
  silent, so a quiet feed shows "unknown", not "old".

## Dispatch feed bookmark

- The bookmark `{ ino, offset, seq }` is saved in the same transaction as the rows it produced and
  the thread facts they changed
  ([DispatchFeedIngest.ts](../../../apps/server/src/coordinator/DispatchFeedIngest.ts)). A bookmark
  saved first would skip those rows after a crash. Saved with them, a crash only re-reads them.
- `ino` names the file generation. After rotation, the rotated backup is read from the saved offset.
  A file shorter than the offset was truncated, so reading restarts at zero
  ([RunFeedReader.ts](../../../apps/server/src/coordinator/runFeed/RunFeedReader.ts)).
- Heartbeat rows are what separate a quiet run from a dead one. A run with no row for three times
  its `every_s` is suspected silent and is then confirmed as alive, gone or unknown. A gap in the
  rows marks the feed silent with the reason, not a guess.
- Dispatch facts come from the host-wide run feed, not from the per-checkout `events.jsonl` files,
  which had too much volume to tail.

## Wake pacing

- A batch goes out at its lapse time minus a margin: 60 seconds before a one-hour prompt cache
  lapses, 30 seconds before a five-minute one. An urgent item flushes the batch now. An empty batch
  never wakes ([wakePacing.ts](../../../packages/shared/src/coordinator/wakePacing.ts)).
- A turn that starts before then renews the cache, but the batch keeps its time, or turn after turn
  would hold it back without end. The turn is shown the waiting items in its context, and the wake
  still delivers them. What does not fit one wake keeps the time too.
- The prompt cache is the provider's stored copy of the conversation, which keeps the next turn
  cheap. Its window is read from the coordinator's own Claude session file: the last assistant entry
  that wrote cache tokens sets the window, one hour when `ephemeral_1h_input_tokens` is positive and
  five minutes when `ephemeral_5m_input_tokens` is positive. The lapse time is that entry's time
  plus the window ([CacheWindowReader.ts](../../../apps/server/src/coordinator/readers/CacheWindowReader.ts)).
- With no such entry, an unreadable file, or a non-Claude coordinator, the reader reports a
  five-minute window with source `assumed`. It has no lapse time, so the batch flushes at once: there
  is no cache entry to protect. `wakePacing.test.ts` pins this behaviour.

## The overview

`coordinator_overview` is what a coordinator reads on waking: problems first, then calls waiting for
an answer, unfinished pieces and chats. Each section counts what it leaves out. `threadId` or `part`
gives one record in full, in pages.

`coordinator_piece_wait` records why an approved piece on this login waits, or ends the wait early.
The [list of promises](chief-list.md#waits) holds the reasons and limits.

## What wakes it

Each rule here exists because the first day's cost was mostly wakes nobody needed.

- A message to the coordinator from an agent or a linked server usually waits for the next wake
  batch, which carries the full text. The sender is told when and can raise a question if blocked.
  A linked coordinator's live steer can go through directly. The person's own messages always go
  through. Messages addressed to Chief follow [Chief's own rules](chief-quiet.md).
- A failed dispatch wave wakes the coordinator only once the driver stalls: no newer launch and no
  heartbeat for the same wave within the longer of 10 minutes and three heartbeat intervals.
  Drivers usually retry a failed wave themselves.
- An idle chat is reported once until another of its runs ends. The end-of-turn check and the
  ten-minute clock check share one saved key, so neither a restart nor a watch that delays the clock
  check can repeat the alert. A busy coordinator was woken again about chats that had not changed.
- A chat that stops with nothing recorded that will wake it is reported after two minutes, with its
  last words, because ten minutes of waiting left real standstills idle. A delegated helper whose
  result reached its launcher raises no idle alert: those were most of the false alarms.
- A wait has an end time, because a stuck job held its chat as "working" forever and the alert above
  never fired. When it passes, the chat is woken once and the wait stops holding it, so a chat that
  then does nothing is reported. The coordinator's next wake carries a line about it, but that
  line starts no wake itself, because the chat usually settles it alone. An end moved back a second
  time is urgent: a chat could otherwise push it back for ever. The default is a flat time and not a
  rule about silence, because a job that writes to a log file looks silent while it works.
- Answering a chat withdraws the queued wakes that repeat, in the same words, a question the
  coordinator was shown. Anything else wakes again: a second wake is cheap, and a question closed
  unseen stops a chat.
- Cost, Codex share and machine load are watched by rules, not by a standing instruction to audit
  every thread on each wake. For a week an "efficiency" order had only that instruction behind it
  and nobody acted: the overview is too large to re-read each time, and each overload alarm on its
  own looked like a passing burst. So an alarm says when the condition lasts or repeats, and what to
  do about it.
- A standing order is free text that no rule reads. An order about Codex is only checked when it
  carries `codexShare`, and the coordinator's context says so while none does.

## Calls

- A direction call must name the grant action it needs or say why it falls outside the grant. An
  action the grant allows becomes a call to review, not one that waits for the person. Without
  this, the coordinator asked for permission it already had.
- Chief makes every card displayed as its own. A forwarded question gives Chief a reference and
  context so it can resolve the question or decide what the person needs to see. Copying each source
  call into a new card would expose duplicate questions and give the source and Chief independent
  ways to answer the same request. A call that can't be forwarded stays with its source.
- Only Chief marks new work ready to try. A coordinator or driver can still send its status and how
  to try the work. An overseen chat can settle before Chief marks it ready. Open questions still
  hold the chat. [Ready-work holds](../../../apps/server/src/questions/QuestionInbox.ts)
- A raise about the same thread with the same question as an open call merges into it and counts
  the repeat.
- A call the person answered in chat is closed by the coordinator, so its turn context lists the
  calls still waiting.

## Compatibility across versions

Use optional fields or separately named records for Chief and coordinator additions. Keep new names
out of values older readers decode against a closed set. Adding a literal to such a field can make
an older peer or client reject the entire record before it gets to the parts it understands.

Chief's look-up limit is stronger in Claude because its adapter can refuse tool calls before they
run, including provider tools. Other providers can be stopped at RuCode's tool boundary, but Chief
has to count their own reads and shell calls from its instructions.

## Grant enforcement

- The rules are pure: `evaluateGrant` in
  [grant.ts](../../../packages/shared/src/coordinator/grant.ts). The server gathers the facts a rule
  needs (pending waits, runs mid-step, the creations ledger, overseen worktrees) and checks through
  `CoordinatorService.checkGrant`
  ([CoordinatorGrant.ts](../../../apps/server/src/coordinator/CoordinatorGrant.ts)). Only an allowed
  check with `record: true` counts as a use. A delete leaves the creation live until the caller
  reports it done with `completeDeletion`: an allowed check can precede a delete that fails.
- Every acting tool must call that same check, so tools and the panel cannot disagree. A tool that
  acts without calling it is a bypass. Person-only operations
  (grant, rule, settings, flag-status and call-decision edits, marking a dead letter read, and
  creating, editing, resetting or removing the coordinator)
  are refused for thread callers inside the service, not in the transport. Beside that list sit two
  other guards: person-or-coordinator calls admit the person and the coordinator thread, and
  self-or-coordinator calls (a hold, a status report) also admit a thread acting on itself.
- `launched-by-coordinator` and `evidence-helper` links are written only by the server, never chosen
  by a caller. Only the coordinator and threads with one of those two links may record a creation or
  report a deletion done. One test (`ownable`) runs at record time and again on every read, so a
  ledger entry on `main`, on a ref spelled `refs/heads/...`, or on an unmanaged path never counts as
  an own creation. It also refuses a branch or worktree that any thread the coordinator did not
  launch uses, so a thread the person releases and takes over stops being deletable even when its
  branch is already on the ledger. The checkout of a thread it launched on its own, with no parent
  thread, is refused too: Retry can bind such a thread to a folder the person picked, and nothing
  kept proves who made it. So only delegated child threads give delete rights. A thread counts as launched by its link, or by its lineage while
  the ingest has not linked it yet; lineage counts only for a thread the person did not create and
  that was created after its coordinator was set (the server stores that moment, and when it is
  unknown no lineage counts). A person's fork of a launched thread, and a child of a thread that
  predates the coordinator, therefore stay the person's. Branch names are compared case-insensitively. A person's thread
  is never deletable by the coordinator, whatever it records.
- The grant check sees requests made through RuCode's tools. A provider's built-in file edits can
  reach disk without it, so the rule about editing an overseen worktree still relies on the
  coordinator's instructions.

### Two enforced rules for agent-run chats

These checks apply to Chief, coordinators, agent-started chats and helpers, including native
helpers acting in those chats. Your own chats, RuCode's buttons and the machine's own cleanup
follow their usual rules.

- **Leave worktrees for cleanup.** Claude's Bash hook refuses `git worktree remove` and recognized
  recursive removals of a worktree or a folder containing one up to two levels below it. This
  includes worktrees that no chat uses. RuCode also refuses a forced project deletion through its
  agent tool if any chat in the project has a worktree, including archived chats and calls from
  other providers. The coordinator's grant check refuses requests to delete a worktree. Archiving
  and settling a chat still let the machine clean up its worktree.
- **Get a slot for a full test run.** Claude's Bash hook checks unfiltered suite commands when
  the chat's project matches `github.com/mayberuk/rucode` or `github.com/mayberuk/cc-plugins`,
  including forks whose origin matches. The rule follows the chat's project wherever the command
  runs. The list is `SLOT_REPOSITORIES` in
  [HardRules.ts](../../../apps/server/src/coordinator/HardRules.ts). Run selected files or tests, or
  put `dp gate-lock --deadline-seconds 1800 --` before a full suite so it waits its turn.

The checks catch mistakes in commands RuCode can recognize. A determined agent can go around them.
The shell check cannot see commands hidden in scripts, aliases or variables. Shell commands in
Codex, terminals, sessions outside RuCode and dispatch's own child sessions also fall outside it.
While a question is waiting, the coordinator's standing order is the only guard against merging.

## Snapshot pacing

- The snapshot is published at most once per one-second window, by one loop, so subscribers never
  see a newer snapshot overwritten by an older build. `view()` rebuilds the whole snapshot on every
  call and never publishes it.

## Flags file

- The friction log is `docs/operations/friction-flags.jsonl` in the main checkout. It is git-ignored
  local state, appended by its one writer. Committing it would dirty the main checkout on every flag
  and collide with merges.
- The reader never rewrites the file. A person's `fixed` or `wontfix` goes to the coordinator's
  overlay store, keyed by the flag's time and summary
  ([FlagsReader.ts](../../../apps/server/src/coordinator/readers/FlagsReader.ts)). The overlay only
  applies to lines whose file status is still `open`, so a status written in the file wins.
  Editing a flag's time or summary detaches its overlay.
- Only the very first start treats the flags already open as old news, and the set it silenced is
  stored. A later start announces a flag opened while the server was down and does not repeat the
  silenced ones.
- Malformed lines are counted and skipped; one bad line does not hide the rest.

## Account labels

- An account row in the machine view is labelled with the organization name, else the sign-in email,
  else the provider's display name. The label can therefore be an email address or an organization
  name.
- The coordinator thread reads it through the `machine` tool result, and every snapshot subscriber
  receives it. No log line carries it: the account sample warns only with an error tag or a count of
  failed reads.
