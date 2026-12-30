# Coordinator messaging

How the coordinator and the threads it oversees talk to each other through RuCode's MCP tools. The
code is the reference for tool shapes; this page holds the decisions that are easy to undo by
accident. The tools live in
[`apps/server/src/mcp/toolkits/coordinator/`](../../../apps/server/src/mcp/toolkits/coordinator/).

## Role-gated tools, not `t3_thread_send`

- Every tool tells the model about itself, and every thread pays for that text in its context
  budget. Extending `t3_thread_send` with coordinator kinds would charge every thread, coordinated
  or not. The coordinator's tools are instead hidden from every thread that is neither the
  coordinator nor overseen. The one exception is `coordinator_report_status`, which every top-level thread
  lists (about 1.1 KB): a live session's tool list is fixed when it starts, so a thread put under a
  coordinator later could never otherwise get it without a restart. A delegated thread lists it
  only when it is overseen, or the thread that launched it coordinates or is overseen: its own link
  is written after it is created, too late for the tool list. With neither at session start, a later
  link brings the tool at the next session.
- Hiding is only a convenience. The handler re-checks the role at call time
  ([callerRole.ts](../../../apps/server/src/mcp/toolkits/coordinator/callerRole.ts)), and a
  delegated thread is refused every coordinator tool there except its own status report. A
  provider-native subagent shares its parent's credential, so it calls as the parent.
- One `coordinator_message` tool carries all four message kinds (answer, directive, heads-up, stop
  or pause) to keep the coordinator's own tool list short
  ([messages.ts](../../../apps/server/src/mcp/toolkits/coordinator/messages.ts)).

## A linked coordinator can interrupt

- Agent messages wait for the coordinator's next wake, because agents were waking it for work it
  could not act on. A `steer` from another environment's coordinator goes through
  ([AgentMessageGate.ts](../../../apps/server/src/coordinator/AgentMessageGate.ts)): it cannot use
  `coordinator_report_status`, so it has no other way to be heard in time.
- Its `restart` stays batched, since a restart stops a turn without checking for an open question.
  So does a `steer` with `freshContext` or `outputSchema`, which would queue a new turn, and with
  `freshContext` would drop the coordinator's context.
- Past the batch, an idle coordinator gets a turn of its own, and a turn waiting on a question
  gets the message queued behind it. A turn that cannot be steered for another reason still
  returns an error. Only live steering checks for the question: a provider that steers by
  restarting the turn restarts it.
- The receiver cannot tell what the sender is, so the sending server says it, in
  `T3-Sender-Coordinator`.

## A question is never shortened

- A coordinator answers from the wake, and a cut question lost the sentence that decided it. Rule
  lines and messages may be shortened to fit; a question waits for the next wake instead
  ([wakeDigest.ts](../../../apps/server/src/coordinator/wakeDigest.ts)). Only one too large for the
  digest's wire limit on its own is clipped, and it says where to read the rest.
- The words come from where they are whole. The runtime request holds none, and some providers
  publish it before its card, so a card question wakes once the card can be read. The thread's stored
  copy of a written question is cut and has no answers, so those are read from the asking message.
- A status report's `report` takes its fields from the report form chats use for Chief
  ([mail.ts](../../../packages/contracts/src/chief/mail.ts)), so RuCode has one form. The driver's
  own server writes it into the question text, so wakes carry nothing new. A server refuses a whole
  call for an argument it does not know, so the form is not sent to another server.

## Turn context is an app-context entry

- The overseer, the standing orders and the quiet status tool reach an overseen thread as an
  `appContext` entry keyed `rucode_coordinator`, built at each turn start. Session instructions
  were rejected: they are built once per provider session, and a session outlives a change to the
  standing orders, so a live thread would keep stale ones.
- The coordinator gets a second entry, `rucode_coordinator_mandate`, with its cost duty, permissions and
  standing orders. It is separate because the first entry changes with every waiting call and is
  near the size cap; an entry is sent again only when its own text changes.
- Wake items that have not gone out yet are a third entry, `rucode_coordinator_waiting`. Without it,
  a turn that is not the wake itself answers from facts a waiting message has already changed.
- A steer does not carry the entry. It reaches the thread at its next turn start.
- A steer that carries MCP app notes replaces Claude's map of delivered digests
  (`deliveredAppContext` in
  [ClaudeAdapterV2.ts](../../../apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts)), so
  an unchanged `rucode_coordinator` entry is sent again on the next turn. The cost is extra tokens,
  not wrong behaviour. Carrying the entry over beside the thread-facts key, as that adapter already
  does for thread facts, would remove it.
- Every text passes through `coordinatorContextText` before it leaves the server (see
  [runtimeInstructions.ts](../../../packages/provider-core/src/server/runtimeInstructions.ts)). For
  an overseen thread the friction-report line is reserved before the standing-orders text is cut,
  so the cap never drops it. The orders are fitted to what that reserve leaves, so the second cut
  never removes an order or the count of those left out.
- Orders that do not fit are dropped person's-last. The calling thread's next
  `coordinator_report_status` answer returns those that do not fit, fitted by the same code as the
  turn context, so no extra tool is needed. The answer reflects the orders as they stand when the
  report is made, not what the turn was given; an order that fits by then arrives in the next turn's
  block instead. The notice says not to report just to read them, because a report that needs
  nothing clears the thread's recorded question.

## The turn-context hook is late-bound

`RunExecutionService` asks a replaceable provider held in a `Context.Reference` for the entries
([turnContext.ts](../../../apps/server/src/mcp/toolkits/coordinator/turnContext.ts)). It must not
depend on `CoordinatorService` directly: the coordinator service is built above the orchestration
runtime and needs it, so the dependency would be a layer cycle. The coordinator toolkit's layer
installs the real provider while it is alive and restores "no entries" when its scope closes.
Without a coordinator service nothing is installed, and a failure inside the provider is logged
and treated as no entries so it can never stop a turn from starting.

## First answer wins

- A question can be answered by Biruk or by the coordinator, never twice. The check sits in the
  `coordinator_message` tool, not in the coordinator service, because the tool is where the answer
  is delivered ([messages.ts](../../../apps/server/src/mcp/toolkits/coordinator/messages.ts)).
- A pending question card is answered only while the request is still pending. A question raised
  through `coordinator_report_status` is refused once Biruk has messaged that thread after the
  report. Either way the coordinator gets `already-answered`, with who answered first and when.

## Sessions rotate on context size

- RuCode swaps the coordinator onto a fresh session in the same thread. Leaving it to the
  provider's auto-compaction was rejected: on the first day the coordinator ran at a median of 246k
  context tokens and was compacted at about 367k, five times.
- RuCode measures against the reported compaction threshold, or the context size when no threshold
  is reported. If the resulting limit is missing or nonpositive, it uses 300,000 tokens. At 75% it
  prepares the handover for the cache lapse. At 85% it is due without waiting for the cache.
  At 95% it can interrupt the running turn, leaving room to send the handover before compaction.
  For a 333,000-token Claude coordinator whose compaction threshold is 300,000, those points are
  225,000, 255,000 and 285,000 used tokens.
  ([Handover logic](../../../apps/server/src/mcp/toolkits/coordinator/handover.ts))
- A swap that size alone makes due waits until 30 minutes after the last one sent, because every
  fresh session reads its notes again. The 95% line, a swap the coordinator asks for and the one at
  the cache lapse do not wait. The send time is saved, so a restart keeps it.
- A swap that size alone makes due is not sent by itself. It waits for the next message that starts a
  turn, and that turn opens the fresh session behind the handover, because a swap sent as its own
  message paid for a turn that did nothing else.
- A swap the coordinator asks for, `now` included, or one forced at 95% is its own message. It is
  held until the thread has no running or waiting turn.
  A message written during a turn misses what the turn says next, and a fresh run queued behind a
  turn ends the session's subagents, though
  [its commands go on](../07_server-updates.md#recovering-interrupted-threads). A message the person
  sent meanwhile runs first in the old session.
- The dispatch itself checks again, under the thread's lock, that the thread is idle and that no turn
  has ended since the message was written. It refuses instead of queueing, because a queued fresh run
  skips the background-work check when it starts. It first waits for the last turn's checkpoint
  capture: a capture that fails reports nothing that could start another attempt.
- An idle thread with background work refuses the swap, which then waits for a later turn to end. It
  is not retried on a timer, because a retry between the work finishing and the wake that reports it
  would lose the result.
- A coordinator that never stops must still rotate, so a held swap can go out in the middle of a turn:
  at 95% of the limit, or once it has been held for 60 minutes and either a turn end since then did
  not send it or the running turn is itself an hour old. Only that path can cut a turn off, so its
  message says the last turn may have said more.
- Both limits are read only when the running turn reports its token usage. A turn that sits inside one
  long command reports nothing, so it can pass the 60 minutes by as long as that command takes. A
  timer was rejected because it would end the session, and the command with it.
- While the account waits for its allowance the swap is refused like any other that cannot start at
  once, and nothing sends it when the allowance returns. The next turn runs on the old context, and
  the swap follows at its end. Queueing it instead would skip the background-work check.
- A person's **Start fresh** drops a held swap, which would otherwise replace the session twice. While
  it is still queued, nothing is sent in the middle of the turn. A schedule's fresh run is a side
  conversation the session outlives, so neither its start nor its token usage counts here.
- Waiting for the lapse matters because a swap sent on the next wake would first pay for a cold
  turn on the full old context, which is the cost the swap exists to avoid. A model call after
  arming moves the lapse later, so the send time is re-read before it fires. With the window
  unknown it waits the longest window there is.
- An automatic swap carries no file the coordinator kept for itself. A duty that lived only in such a
  file was lost on nearly every swap, so anything lasting belongs in a standing order.
- The automatic note is built from the coordinator's store. A handover the coordinator arms
  itself carries its own note instead, and reads live state through the overview and
  handover-context tools. The person's **Start fresh** carries no note.
- Every fresh session also gets RuCode's record of what the coordinator answered, was allowed,
  promised and left running
  ([coordinatorLog.ts](../../../apps/server/src/coordinator/coordinatorLog.ts)). It holds recorded
  facts only: a model's summary would cost a turn on the full old context and could be wrong. What
  cannot be read is named unknown, never left looking like nothing.
- A swap waiting for the next message is saved. An armed or held one lives in memory: a server
  restart drops it, and the next turn that reports usage past a threshold arms it again.

## Choosing a model for a new chat

Chief and coordinators classify a Claude launch by the work it will do. An agreed plan uses Sonnet
and asks the new chat to send unresolved decisions back. Analysis or decision-making uses Opus.
RuCode refuses a launch that needs this classification when the caller omits it. A quoted choice from
the person takes precedence. RuCode uses the quote as supplied by the caller and includes it in the
launch result so it can be checked. In a batch launch, a model supplied by a saved delegate profile
is already the person's choice.

For a linked launch the sending server applies the rule, then forwards the chosen model and leaves
out the new fields. It checks the provider on the destination when a custom instance is named. A
batch launch stays on the local server.
[Batch launches](../../../apps/server/src/mcp/OrchestratorMcpService.ts) · [Single launches](../../../apps/server/src/mcp/toolkits/project/handlers.ts)

## Where the grant is enforced

- RuCode's own acts are checked in code: `pull_request_create` and `pull_request_merge` call
  `checkGrant` with `record: true` when the caller is the coordinator thread and refuse outside the
  grant ([pullRequests/handlers.ts](../../../apps/server/src/mcp/toolkits/pullRequests/handlers.ts)).
- Claude checks recognizable worktree removals and unfiltered test runs before executing its Bash
  tool. The coordinator relies on its instructions and `coordinator_check_grant` for other shell
  actions such as stopping or restarting processes. See
  [Grant enforcement](coordinator.md#grant-enforcement).
