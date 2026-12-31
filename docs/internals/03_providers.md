# Providers

## Choose the integration shape

<<<<<<< ours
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

## Account pools and moves

- **The pool book.** Each environment keeps accounts, pools, memberships and machine defaults in
  its own file under `accounts/`, and no machine is the owner. Clients merge the books of connected
  machines and write the result back ([`accountPoolBook.ts`](../../packages/shared/src/accountPoolBook.ts)).
  A record's existence and its settings are stamped separately and the newer stamp wins, so a rename
  cannot undo a removal. Removed records stay as tombstones, or an offline machine would bring them
  back. Rows made by a conversion carry time zero, so anything a person did beats them; between two
  conversions the larger kept amount and "switching off" win. A pool's owner is set once. Unknown
  fields are preserved, so an older server does not strip a newer one's. A file that is unreadable or
  changes underneath the server makes the pools read only.
- **One choosing rule.** `planPoolTurn` in [`accountPools.ts`](../../packages/shared/src/accountPools.ts)
  decides for the server, and clients use the same module for menus and forecasts. It runs at the start
  of a turn only, and background work from the last turn holds the thread. A member whose owner differs from the pool's and that nobody accepted is treated as
  not allowed: two machines can each add the first account of an empty pool, and the merge keeps one
  owner. `planTurnAccount` in `accountSwitching.ts` is the earlier rule. Only the chip and banner for
  older and unconverted machines read it, through `announceSwitch`.
- **Confirmed limits.** A turn that fails with a usage limit and a reset time is recorded per account
  in the usage ledger (with the model for Claude, the window for Codex). The account is skipped until
  then, across restarts, even if a later reading shows room. Only a reset that refilled the window
  ends it early.
- **Waiting.** When no account can take a turn, the run stays queued with `accountWait` and the
  usage-limit recovery sweep resumes it. Clients and servers that predate the field do not read it.
- **How a move carries the conversation.** A Claude move resumes natively when both homes share their
  saved conversations; other moves, every Codex move and every move between owners hand it over as
  text: whole when it fits, otherwise a written summary or an extract. That holds whatever started the
  move. Only Claude and Codex instances write summaries: the prompt holds the whole conversation, which
  only the login the thread moves to may receive, and an instance of another driver can hold logins of
  several vendors. `CODEX_ACCOUNT_SWITCH_NATIVE` stays false until a live probe shows Codex resuming
  across homes. Claude Code refuses to resume a session another account wrote without
  `--allow-account-switch`; older versions exit when given it, so the adapter passes it only when the
  probed version is known to take it.
- **Claude setup and history.** `ClaudeTranscriptOverlay` makes the homes of a pool share one
  `projects` folder, so the continuation key (the real path of `projects`) matches while the credential
  key (the real path of the config folder) differs. An account in several pools keeps its own. A home
  the user configured is linked only while its `projects` is missing or empty. A home RuCode created
  also shares the main home's setup from an allow-list, because an entry nobody listed may hold a
  login; a settings file that picks a login is not shared, and a session refuses to open if a shared
  one gains such a key. What a home already held is merged or set aside, never deleted, and a used home
  changes only at startup, before a session can have those files open. The overlay never reads a
  credential file. A resume copies a conversation in from another home only when the run attempts show
  this instance ran it last and the usage ledger's account for that run is the one signed in now,
  because any other conversation there may belong to another owner.
- **Pool memory.** Claude's project and agent memory follow the pool: the server passes a per-pool
  folder at launch, and records which folder belongs to which pool. This relies on settings Claude
  Code does not promise to keep, so before merging a Claude Agent SDK upgrade run
  `node apps/server/scripts/verify-claude-memory-live.ts`, which needs a Claude sign-in in the
  environment.
- **Launch settings on a move.** An instance is both a login and launch settings, so a move would
  otherwise drop the settings a thread was started with, including limits such as disallowed tools.
  The thread records the instance those settings come from, and the session opens with them on the
  account's login. Whatever in them picks a login is left out, also when the instance is turned off,
  because dropping the rest could lift a limit. Only deleting the instance, or picking another by hand,
  ends it.
- **Hand-off to an older machine.** A thread handed to another machine keeps its choice, pool and
  answered owner questions. A receiver that cannot read them is refused, except for an automatic thread
  whose plan-based pool there is the same pool.
- **Agent marker.** Every process RuCode starts for an agent has `RUCODE_AGENT_SESSION=1`, so a
  script or hook can tell it from a terminal a person opened. `CLAUDE_CODE_ENTRYPOINT` cannot: it
  describes the client, and stays `t3-code`.
- Account choices and move records ride thread events, so the feature adds no database migration.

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
||||||| base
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
=======
Generic [ACP](../user/providers-acp.md) follows the spec. No per-agent branches, private APIs or
vendor credential and history readers. Report violations upstream with a minimal transcript and
spec section. Fix misleading T3 permission claims here.

A dedicated driver needs explicit maintainer approval. Precedent grants no exception.
Reserve [ACP flavors](../../packages/provider-acp) for first-party extensions and native
[adapters](../../packages/provider-core/src/server/ProviderAdapter.ts) for non-ACP protocols.
Use `ProviderHost` instead of importing the server. Keep client exports browser and mobile safe.

## Review boundaries

- Isolate caches, sessions and credentials by instance. Strip unconfigured ambient credentials.
  Scope native IDs to session and thread. Route late updates by subagent. Never settle its parent.
- Pass the thread's authenticated T3 MCP server to the provider. Keep turns running if it's unreachable.
- [Shared processes](../../packages/provider-acp/src/server/SharedAcpProcess.ts) must isolate cwd,
  MCP credentials, cancellation and cleanup. Never put thread credentials in shared env.
  Give `agy` a private process for MCP commands because it keeps them alive past session close.
- Expose only permission modes the provider enforces natively. Never emulate a mode by
  auto-answering approvals. Fall back to Supervised if a saved mode disappears.
  Preserve native option IDs and always allow users to decline.
- Advertise only supported capabilities. Plan mode requires plan cards.
  Wait for advertised options. `Default` clears model selection.
- Keep probes passive. Never start MCP, hooks or login in background checks. Update only proven
  installer-owned binaries. Keep uploads outside the workspace.
- Gate Stop on the provider's turn-start signal. Settle pending tools, subagents and requests
  on every exit. Check pending work and listening servers before recycling a process.
- Report quota and rate limits as `usage_limit` with the reset time when known.
- Bump `updatedAt` on every [manifest](../../apps/server/src/provider/model-manifest.json) edit.
  Replay real recordings through orchestration. Register every adapter in `adapterContract`.
>>>>>>> theirs
