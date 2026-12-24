# Providers

Provider protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../packages/provider-core/src/server/ProviderAdapter.ts). Orchestration and
clients read declared capabilities, never provider names.

## Identity and integration shape

- **App IDs are primary; provider IDs are refs.** Never match native provider IDs globally without
  provider/session/thread scope, and never let child provider turn completions close a parent run.
- **Route by provider instance, not driver kind.** Session state, catalogs, and credentials belong
  to a provider instance so two accounts on the same driver cannot share mutable state. Strip
  ambient credentials the instance did not configure.
- **Strict ACP compliance for non-first-party agents.** Generic
  [ACP Registry](../user/providers-acp.md) and local ACP commands follow the ACP specification
  strictly—never deviate from the spec or add agent-id checks, vendor extensions, or
  driver-specific workarounds in the shared ACP adapter for non-first-party agents. If an upstream
  ACP agent deviates from or lacks part of the spec, let orchestration degrade through capabilities
  rather than special-casing it here. Dedicated ACP flavors (over `packages/provider-acp`) are
  reserved for first-party drivers that need behavior outside the ACP spec; native
  `ProviderAdapter` adapters are only for non-ACP protocols.
- **Package boundaries.** Providers live in `packages/provider-<name>` (see
  [Pi](../../packages/provider-pi) as reference). Server code imports only
  `@t3tools/provider-core/server/*`, contracts, and shared, reaching host capabilities through
  `ProviderHost` rather than `apps/server`. Client definitions (`./client`) must stay browser- and
  React Native-safe.

## Choose the integration shape

The generic ACP integration excludes per-agent branches, private vendor RPC or HTTP calls, and
readers for a vendor CLI's credentials or history. A dedicated driver requires a maintainer's
explicit decision to own that integration. Existing exceptions establish no precedent.

Decline workarounds for agents that violate the ACP spec and ask the author to file an issue with
the agent's maintainer, including a minimal protocol transcript and the relevant spec section.
Missing portable capabilities belong upstream in ACP. Vendor-neutral primitives, including shared
ACP text generation and user-hosted HTTP quota sources, are welcome.

A misleading permission guarantee in T3 is a T3 bug. Correct the shared behavior so the capability
and permission claims match what the protocol can enforce.

## Honest capabilities and permissions

- **Declare only what the provider actually supports.** Turn off fork, rollback, steering, or
  subagent capabilities the provider lacks so orchestration degrades cleanly (for example, portable
  context handoff for forks). A capability left enabled that fails at runtime is a bug.
- **Never emulate missing permission modes.** Expose only modes the provider enforces natively; do
  not fake a mode by auto-answering approvals in T3. Unoffered stored modes fall back to Supervised.
  Pass native approval and question option IDs through unchanged, and ensure every request can be
  declined.
- **Hide plan mode unless it produces proposed-plan cards.**
- **Startup phases come from real signals.** An adapter reports the step a starting turn is on as
  `startupPhase` on its provider session, and only when the protocol says so: a notification or an
  awaited request with one meaning, never a timer. Clear it the moment the provider can be doing
  something else. Clients show it until the run's first output. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Before a turn opens, even before the server has the send, clients show "Starting" only when the
  session is not live or reports a phase. A live session with no process reports `launch` while no
  turn is open; an open turn, even one being stopped, would read it as starting.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.providerSession`, so a phase that spans it must be on that record.
- **Reject conversation rollback before touching files** when the provider cannot roll back its
  conversation (see [checkpoints](./01_architecture.md#turn-completion-and-checkpoints)).

## Process, setup, and security boundaries

- **Health checks must stay passive.** Background status and model probes must never open a session
  that starts MCP servers, runs hooks, or launches a login flow. Reserve heavier probes for explicit
  refresh or setup.
- **Updates run only through a provably owning installer.** Prove ownership from the resolved
  executable path (or use a self-updater that checks its own install); leave ambiguous, pinned, or
  read-only installs (such as Nix) manual-only.
- **Attachments stay outside the project workspace.** Never copy uploads into the project tree to
  bypass a provider's sandbox or approval rules.
- **T3 MCP tools.** Inject the thread's authenticated MCP server so agents can reach T3 tools, and
  keep turns working if that server is unreachable.
- **Account registry.** Each environment keeps its own registry in a fork-owned file, never in
  `settings.json`. Account identity comes only from the CLIs' own status commands
  (`claude auth status --json` and Codex's app-server `account/read`), never from credential or
  account files such as `.credentials.json`, `.claude.json` or `auth.json`. Codex's
  `account/rateLimits/read` supplies the organization ID, and only after `config/read` confirms
  native OpenAI routing; a Codex login routed elsewhere is not registered, since its workspace
  cannot be verified.
  The registry never persists email addresses or sends them over the `accounts.*` stream.
  Settings → Providers still shows each provider instance's sign-in email through the provider feed,
  and that feed reaches read-only paired clients too, with the Claude organization name. This is
  upstream's behaviour for default instances, kept on purpose; each added account adds one more.
  A pasted sign-in callback is forwarded only to the flow's own loopback redirect, so the paste
  field cannot reach other local ports.
- **Usage ledger.** Each environment keeps a per-request ledger in its own SQLite file, outside
  upstream's migrations, so the fork never adds a migration to the shared database. Requests are
  keyed by provider and provider request id, so a transcript record, a session-file entry and an
  OpenTelemetry event for the same request are one row and never count twice. A row stored without an
  account can get one later, when its account hash is first matched and at each ingest pass; an
  account key already set is never relabelled. The hashed account id read from a
  transcript only matches a request to an account already registered; it never registers one.
  Prompts, tool output and raw provider account ids are never stored.
- **Account switching.** A Claude move resumes the whole conversation when the two homes share their
  transcripts; any other move, and every Codex move, hands it over as text: whole when it fits,
  otherwise a written summary or an extract. That holds whatever started the move: the turn planner, a
  pin, a model-picker pick or a queued message. Only Claude and Codex instances write summaries. The
  prompt holds the whole conversation, which only the login the thread moves to may receive, and an
  instance of another driver can hold logins of several vendors.
  `ProviderSwitchService.plan` enforces it, planning `create_with_handoff` whenever two instances of
  one driver differ and that driver's switch in `@t3tools/shared/accountSwitching` is false.
  `CODEX_ACCOUNT_SWITCH_NATIVE` stays false until a live probe shows Codex resuming across homes.
  `ClaudeTranscriptOverlay` makes each pool's homes share one `projects` folder, so the continuation
  key (the real path of `projects`) matches across the pool while the credential key (the real path of
  the config folder) still differs. Claude Code refuses to resume a session another account wrote
  unless it is started with `--allow-account-switch`, which the adapter passes.
  A home the user configured is only linked while its `projects` is missing or empty; otherwise it
  falls back to handing over text. A home RuCode created for an added account also shares the anchor home's
  instructions, settings, skills and plugins, from an allow-list, because an entry nobody listed may
  hold a login. A settings file whose keys pick a login is not shared, and a session refuses to open
  while a shared one has gained such a key. What such a home already held is merged or set aside in the
  same home, never deleted, and a used home changes only at startup, before a session can have those
  files open. A home that leaves its pool is unlinked at the next start; its earlier conversations stay
  where they were written. The overlay never reads a credential file.
- **Launch settings on a move.** An instance is both a login and launch settings, so an automatic move
  would otherwise drop the settings a thread was started with, including limits such as disallowed
  tools. The thread keeps its own record of the instance those settings come from, and the session opens
  with that instance's settings on the account's login. Whatever in those settings picks a login is left
  out and the rest still applies, also when the instance is turned off, because dropping it could lift a
  limit. Only deleting the instance, or picking another one by hand, ends it.
- **Older Claude Code.** Versions before `--allow-account-switch` exit when they are given it, so the
  adapter passes it only when the probed version is known to take it.
- **Moves and background work.** Background work holds a move back only when the move would end a native session, so while native
  resume is off it holds none back; a turn started by a provider notification always stays on its
  account. Only the server's turn planner acts on `planTurnAccount`. The chip and banner reuse its
  planning through `announceSwitch`; Usage forecasts and Canvas use the module's helpers and their own
  simulation, so a changed rule needs those checked too. `AUTOMATIC_SWITCHING_PROVIDERS` names
  the providers that move automatically. Pins work for every provider, and Return at a time only follows an
  automatic move. Account modes and switch items ride thread events, so the feature adds no migration.
- **Switching defaults.** Every default in `AccountSwitchingSettings` stays as settled until the
  switch log has covered two weekly resets, except the idle time, which follows the cache-expiry probe.
  Then a person reads the log and applies the rule below. The rules themselves are in
  [`accountSwitching.ts`](../../packages/shared/src/accountSwitching.ts); this section gives the reasons
  and the direction of each change.
  - **Forecast moves** happen between turns, because a thread's remaining work cannot be known and the
    next turn is the unit switching already moves between. The pace is the account's, because every
    consumer on the account burns the same window. A stale reading, or a thread with no finished turn,
    makes no forecast. `moveOnForecast` is optional on the wire so older peers and stored settings stay valid.
  - **Idle** follows the prompt-cache lifetime. For each provider, take the first sampled idle time
    (5, 61 or 120 minutes) at which a resumed turn reads none of the earlier prefix from cache; the
    default is the larger of the two, written as 5, 60 or 120. A move while the cache is warm rewrites
    the whole context on the new account; a move after it expires costs nothing extra and only delays a
    free move. For Claude, the ledger's split of cache writes between the 5-minute and 1-hour lifetimes
    shows which one a thread used, so check it before trusting one probe. Measured 2026-12-22: Claude's
    cache was gone by 61 minutes, but Codex's was still warm at 2 hours, so the default stays 60 until a
    longer Codex sample exists. Raise the value if either provider's cache is still warm at it. Lower it
    only if both caches are measured gone earlier, because a shorter value moves threads whose cache is warm.
  - **Move points** (5-hour 5%, weekly 2%). A `limited` switch in the switch log means a thread ran out
    mid-turn despite forecast moves, so the point is too late: raise it. With no `limited` switch across
    two weekly resets, the points are only a backstop; leave them.
  - **Idle line** (10% left, after the idle time). A `limited` switch on a thread that had already been idle
    past the idle time means the line is too low: raise it. Lower it when idle moves are common and the
    threads they moved had room to finish their next turn without moving.
  - **Wait and extra room.** A thread moved back to the account it left within one 5-hour window, not by
    a pin or a return at reset, means the room rule is too small: raise extra room. Moves whose
    `savedMinutes` are mostly under the wait time gained little: raise the wait.
  - **Compact over.** For moves whose context sat just under the line, compare
    `firstTurnCacheWriteTokens` with `contextTokens`. A first turn that rewrites nearly the whole context
    on the new account argues for lowering the line. Compactions skipped because the old account had no
    room argue against lowering it, since a lower line only adds compactions that cannot run.

## Model manifest

The bundled [`model-manifest.json`](../../apps/server/src/provider/model-manifest.json) enables
offline startup while remote fetches from `main` update metadata between releases. A bundled
manifest outranks the cached remote copy by `updatedAt`, so **bump `updatedAt` on every edit**.
Declare broken-version minimums in the manifest policy rather than as driver constants. Test catalog
and adapter semantics with synthetic model names so adding a model never requires duplicating config
in tests.

## Cross-provider traps and testing

Prove adapter behavior with replay fixtures recorded from the real provider and replayed through the
real orchestrator, adapter, and projections. Hand-written protocol frames guess at wire behavior; use
unit tests for pure logic and failure paths a real provider cannot trigger on demand. Drive new
adapter tests through `@t3tools/provider-testing/adapterHarness`, wire every `ProviderAdapter`
into `@t3tools/provider-testing/adapterContract` for shared lifecycle and fault conformance, and
reuse `@t3tools/provider-acp/testing` (`makeAcpContractDriver`, `AcpScript`) across ACP flavors
instead of copying runtime stubs or JSON-RPC frame builders.

Traps that have broken multiple adapters:

- **Lazy config advertisement.** Providers often advertise options only after a session opens or a
  model runs. Wait for advertisement before applying settings, and skip unoffered stored options
  rather than failing.
- **`"Default"` is a sentinel, not a model ID.** Never send it to a provider; clear or reset the
  session's model selection instead.
- **Early Stop.** Cancelling before the provider registers the prompt can be ignored or strand a
  session. Gate cancellation on the provider's turn-started signal.
- **Work outliving a turn.** Background tasks, subagents, and provider-initiated continuations can
  report after T3's turn settles. Route subagent updates by subagent (not active run), request
  continuations when needed, and report pending background work so idle cleanup does not kill the
  session. A detached server the agent started, such as a dev server or a database, also ends with the
  provider process, and no provider reports it. Check for a listening one before any optional
  process replacement.
- **Terminal settlement.** Every terminal path (completion, Stop, provider error, process exit) must
  settle open tool calls, subagents, and pending requests.
- **Usage limits.** Classify quota/rate-limit errors as `usage_limit` (with reset time when
  available) rather than generic failures.
- **Symlinked workspaces.** Test symlinked paths (such as macOS `/tmp`); providers that compare
  canonical paths break if cwd handling disagrees.
