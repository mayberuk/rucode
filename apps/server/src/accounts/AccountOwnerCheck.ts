import {
  type ServerSettingsError,
  type AccountOwnerCheckSettings,
  type AccountRegistrySnapshot,
  DEFAULT_ACCOUNT_OWNER_CHECK_SETTINGS,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { derivedPoolKey } from "@t3tools/shared/accountRegistry";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { AccountSwitchingSnapshot } from "./switching/AccountSwitchingState.ts";
import { AccountTurnPlannerSlot } from "./switching/AccountTurnPlanner.ts";
import { AccountOwnerCheck, ProviderAccountOwnerRefusedError } from "./AccountOwnerCheckService.ts";

const Owner = Schema.Literals(["personal", "company"]);
type Owner = typeof Owner.Type;

/**
 * Who started the chat and everything that caused it, fixed at its first session. Never the verdict:
 * the login's settings turn these into an owner, so a changed setting reaches old chats too.
 */
const Facts = Schema.Struct({ roots: Schema.Array(Owner), unknown: Schema.Boolean });
type Facts = typeof Facts.Type;

const decodeFacts = Schema.decodeUnknownEffect(Schema.fromJsonString(Facts));
const encodeFacts = Schema.encodeSync(Schema.fromJsonString(Facts));

const decodeCreation = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      projectId: ProjectId,
      modelSelection: Schema.Struct({ instanceId: ProviderInstanceId }),
      accountPool: Schema.optional(Schema.Struct({ poolId: Schema.String })),
    }),
  ),
);

const decodeEditors = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ environmentId: Schema.optional(Schema.String), threadId: ThreadId }),
    ),
  ),
);

/** Plan names that are a person's own; any other, or none, may be a company's. */
const PERSONAL_PLANS = new Set(["free", "go", "plus", "pro", "prolite", "max"]);

/** A Codex login check took 1.3-1.8s here (Claude 0.03s); the probe itself gives up at 20s. */
const CHECK_WAIT = "10 seconds";

/** The account this server last saw signed in here; a registered binding alone proves nothing. */
function observedKey(registry: AccountRegistrySnapshot, instanceId: ProviderInstanceId) {
  const signIn = registry.signIns.find((signIn) => signIn.instanceId === instanceId);
  return signIn?.status === "signedIn" ||
    signIn?.status === "expiring" ||
    signIn?.status === "mismatch"
    ? signIn.observedAccountKey
    : null;
}

/** Anything not provably the company's counts as personal. */
function companyUnlessPersonal(chat: Facts, personChatsAreWork: boolean): Owner {
  const company =
    !chat.unknown &&
    chat.roots.length > 0 &&
    (personChatsAreWork || chat.roots.every((root) => root === "company"));
  return company ? "company" : "personal";
}

/**
 * The account a session on this instance would really use, from this server's own sign-ins only:
 * the pool book can be merged in from another machine.
 */
function usedAccount(snapshot: AccountSwitchingSnapshot, instanceId: ProviderInstanceId) {
  const { signIns, accounts } = snapshot.registry;
  const key = observedKey(snapshot.registry, instanceId);
  const entry = accounts.find((entry) => entry.key === key);
  const registered = signIns.find((signIn) => signIn.instanceId === instanceId)?.accountKey;
  return {
    key,
    personal: entry?.plan != null && PERSONAL_PLANS.has(entry.plan),
    company: entry?.planKind === "organization",
    codex: entry?.provider === "codex",
    name:
      entry?.label ??
      accounts.find((entry) => entry.key === registered)?.label ??
      snapshot.providers.find((provider) => provider.instanceId === instanceId)?.displayName ??
      instanceId,
  };
}

/** A pool id a company account of this server derives; pool records themselves can be merged in. */
const isCompanyPool = (snapshot: AccountSwitchingSnapshot, poolId: string | undefined) =>
  snapshot.registry.accounts.some(
    (entry) =>
      entry.planKind === "organization" &&
      entry.organizationId !== null &&
      derivedPoolKey(entry) === poolId,
  );

export const layer = Layer.effect(
  AccountOwnerCheck,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const planner = yield* AccountTurnPlannerSlot;
    const files = yield* Effect.context<ServerConfig.ServerConfig | FileSystem.FileSystem>();
    // Optional so a server without one, as in tests, never loads the platform's policy here.
    const policy = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
    /** The account each live session opened on. */
    const openedOn = new Map<string, ReturnType<typeof usedAccount>>();

    /** A file the server can't read says nothing about the mode, so the last one read stands. */
    const checkSettings = Effect.gen(function* () {
      const read = yield* serverSettings.getSettings.pipe(Effect.option);
      const failure = yield* Option.match(policy, {
        onNone: () => Effect.succeedNone,
        onSome: (policy) =>
          ServerSettings.readServerSettingsFileFailure.pipe(
            Effect.provideService(ManagedPolicy.ManagedPolicy, policy),
            Effect.provideContext(files),
          ),
      });
      const storedMode = sql<{ readonly mode: AccountOwnerCheckSettings["mode"] }>`
        SELECT mode FROM thread_owner_mode
      `;
      if (Option.isSome(read) && Option.isNone(failure)) {
        const settings = read.value.accountOwnerCheck;
        yield* Effect.gen(function* () {
          if ((yield* storedMode)[0]?.mode !== settings.mode) {
            yield* sql`INSERT OR REPLACE INTO thread_owner_mode (id, mode) VALUES (1, ${settings.mode})`;
          }
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("The account owner check's mode could not be stored", { cause }),
          ),
        );
        return settings;
      }
      const stored = yield* storedMode;
      return { ...DEFAULT_ACCOUNT_OWNER_CHECK_SETTINGS, mode: stored[0]?.mode ?? "count" };
    });
    const readSettings = checkSettings.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("The account owner check's settings could not be read", { cause }).pipe(
          Effect.as(DEFAULT_ACCOUNT_OWNER_CHECK_SETTINGS),
        ),
      ),
    );

    /** One login check per sign-in at a time, shared by everything waiting for it. */
    const checking = yield* FiberMap.make<ProviderInstanceId>();
    const checkOnce = (instanceId: ProviderInstanceId, check: Effect.Effect<void>) =>
      Effect.suspend(() => {
        const running = FiberMap.getUnsafe(checking, instanceId);
        return Option.isSome(running)
          ? Effect.succeed(running.value)
          : FiberMap.run(checking, instanceId, check);
      });

    /** What the server recorded when the chat was made. */
    const creationOf = Effect.fnUntraced(function* (threadId: ThreadId) {
      const rows = yield* sql<{ readonly payload: string }>`
        SELECT payload_json AS payload FROM orchestration_events
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
          AND event_type = 'thread.created' AND stream_id = ${threadId}
        ORDER BY sequence
        LIMIT 1
      `;
      return rows[0] ? yield* decodeCreation(rows[0].payload) : undefined;
    });

    const hasRun = (threadId: ThreadId) =>
      sql`
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.nativeThreadRef') IS NOT NULL
        LIMIT 1
      `.pipe(Effect.map((rows) => rows.length > 0));

    const causesOf = Effect.fnUntraced(function* (
      thread: OrchestrationV2AppThread,
      environmentId: string,
    ) {
      // The task that launched the chat, if one did. A deleted task leaves its causes unknown.
      const launched = yield* sql<{ readonly editors: string | null }>`
        SELECT task.prompt_editors_json AS editors
        FROM (
          SELECT json_extract(payload_json, '$.scheduledTaskId') AS task_id
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${thread.id}
          ORDER BY rowid
          LIMIT 1
        ) AS first
        LEFT JOIN scheduled_tasks AS task ON task.task_id = first.task_id
        WHERE first.task_id IS NOT NULL
      `;
      const editors =
        launched[0]?.editors != null ? yield* decodeEditors(launched[0].editors) : undefined;
      const recorded = yield* sql<{ readonly threadId: ThreadId }>`
        SELECT cause_thread_id AS "threadId" FROM thread_owner_causes WHERE thread_id = ${thread.id}
      `;
      const linked = [thread.launchedFrom, thread.handedOffFrom, ...(editors ?? [])].flatMap(
        (ref) => (ref ? [ref] : []),
      );
      const here = (ref: { readonly environmentId?: string | undefined }) =>
        ref.environmentId === undefined || ref.environmentId === environmentId;
      const local = [
        ...new Set([
          ...(thread.lineage.parentThreadId === null ? [] : [thread.lineage.parentThreadId]),
          ...linked.filter(here).map((ref) => ref.threadId),
          ...recorded.map((row) => row.threadId),
        ]),
      ].filter((id) => id !== thread.id);
      const byAgent = thread.createdBy !== "user";
      // Which chat asked for a fork or hand-off is stored nowhere else.
      const askerLost =
        byAgent &&
        recorded.length === 0 &&
        (thread.lineage.relationshipToParent === "fork" || thread.handedOffFrom != null);
      return {
        local,
        unknown:
          thread.linkOrigin !== undefined ||
          thread.delegatedFrom != null ||
          !linked.every(here) ||
          (launched.length > 0 && editors === undefined) ||
          askerLost ||
          (byAgent && local.length === 0),
      };
    });

    /** Whose a chat nothing caused is, judged as its first session opens. */
    const rootOwner = Effect.fnUntraced(function* (
      snapshot: AccountSwitchingSnapshot,
      thread: OrchestrationV2AppThread,
      requested: ProviderInstanceId,
      driver: string,
    ) {
      const created = yield* creationOf(thread.id);
      if (!created) return "personal";
      const pools = [created.accountPool?.poolId, thread.accountPool?.poolId];
      if (pools.some((id) => id !== undefined && !isCompanyPool(snapshot, id))) return "personal";
      // Personal projects use the company's Codex, so the account says nothing about a chat.
      if (driver === "codex") {
        const settings = yield* serverSettings.getSettings;
        const pool =
          settings.projectSettingsOverrides[created.projectId]?.accountPools?.claudeAgent;
        return isCompanyPool(snapshot, pool) ? "company" : "personal";
      }
      return [created.modelSelection.instanceId, requested].every(
        (instanceId) => usedAccount(snapshot, instanceId).company,
      )
        ? "company"
        : "personal";
    });

    /**
     * Stored facts, or facts derived from every cause. Only the chat whose first session is opening
     * can show its own account; any other chat with no facts and no cause has nothing to prove one.
     */
    const factsOf = (
      snapshot: AccountSwitchingSnapshot,
      threadId: ThreadId,
      opening: { readonly instanceId: ProviderInstanceId; readonly driver: string } | undefined,
      seen: ReadonlySet<ThreadId>,
    ): Effect.Effect<
      Facts,
      SqlError | Schema.SchemaError | ProjectionStore.ProjectionStoreV2Error | ServerSettingsError
    > => Effect.suspend(() => deriveFacts(snapshot, threadId, opening, seen));
    const deriveFacts = Effect.fn("AccountOwnerCheck.deriveFacts")(function* (
      snapshot: AccountSwitchingSnapshot,
      threadId: ThreadId,
      opening: { readonly instanceId: ProviderInstanceId; readonly driver: string } | undefined,
      seen: ReadonlySet<ThreadId>,
    ) {
      const stored = yield* sql<{ readonly facts: string }>`
        SELECT facts_json AS facts FROM thread_owner_facts WHERE thread_id = ${threadId}
      `;
      if (stored[0]) return yield* decodeFacts(stored[0].facts);
      const thread = yield* projections.findThread(threadId);
      if (thread === null || seen.has(threadId)) return { roots: [], unknown: true };
      const causes = yield* causesOf(thread, snapshot.registry.environmentId);
      if (causes.local.length === 0) {
        if (causes.unknown) return { roots: [], unknown: true };
        const owner: Owner =
          opening && !(yield* hasRun(threadId))
            ? yield* rootOwner(snapshot, thread, opening.instanceId, opening.driver)
            : "personal";
        return { roots: [owner], unknown: false };
      }
      const from = yield* Effect.forEach(causes.local, (id) =>
        factsOf(snapshot, id, undefined, new Set([...seen, threadId])),
      );
      return {
        roots: [...new Set(from.flatMap((facts) => facts.roots))],
        unknown: causes.unknown || from.some((facts) => facts.unknown),
      };
    });

    const judge = Effect.fnUntraced(function* (
      input: Parameters<AccountOwnerCheck["Service"]["check"]>[0],
      settings: AccountOwnerCheckSettings,
    ) {
      const cached = planner.current?.waitSnapshot && (yield* planner.current.waitSnapshot);
      const registry = planner.current?.currentSignIns && (yield* planner.current.currentSignIns);
      const snapshot = cached && registry ? { ...cached, registry } : cached;
      const thread = yield* projections.findThread(input.threadId);
      if (!snapshot || thread === null) {
        return yield* Effect.die(new Error("The accounts or the chat could not be read"));
      }
      const opening = { instanceId: input.instanceIds[0]!, driver: input.driver };
      const facts = yield* factsOf(snapshot, input.threadId, opening, new Set());
      const owner = companyUnlessPersonal(facts, settings.personChatsAreWork);
      const accounts = input.instanceIds.map((instanceId) => usedAccount(snapshot, instanceId));
      const opened = input.session.live ? openedOn.get(input.session.id) : undefined;
      const pick = thread.personAccountPick;
      const refused = [...accounts, ...(opened ? [opened] : [])].find(
        (account) =>
          !account.personal &&
          owner !== "company" &&
          !(account.codex && account.key === settings.sharedCodexAccount) &&
          !(pick?.threadId === thread.id && pick.accountKey === account.key),
      );
      if (refused && settings.mode === "refuse") {
        const why =
          refused.key === null
            ? "RuCode couldn't confirm which account it is signed in to. Check that it is signed in with a subscription login and try again, or choose another account for this chat."
            : `it is a company account and this chat counts as personal. In this chat, pick ${refused.name} as its account (picking a pool doesn't count), or choose a personal account.`;
        return yield* new ProviderAccountOwnerRefusedError({
          threadId: input.threadId,
          detail: `"${thread.title}" can't start on ${refused.name}: ${why}`,
        });
      }
      if (refused) {
        yield* Effect.logWarning("A chat started on a company account it would be refused", {
          threadId: input.threadId,
          accountKey: refused.key,
        });
      }
      if (!input.session.live && accounts[0]!.key !== null) {
        openedOn.set(input.session.id, accounts[0]!);
      }
      // Kept only once a session may start, so a refused account never becomes the chat's own.
      yield* sql`
        INSERT OR IGNORE INTO thread_owner_facts (thread_id, facts_json)
        VALUES (${input.threadId}, ${encodeFacts(facts)})
      `;
    });

    const confirmSignIns = Effect.fnUntraced(function* (
      input: Parameters<AccountOwnerCheck["Service"]["confirm"]>[0],
    ) {
      const current = planner.current;
      if (!current?.currentSignIns || !current.checkSignIn) return;
      const settings = yield* readSettings;
      const created = yield* creationOf(input.threadId);
      const registry = yield* current.currentSignIns;
      // The instance the chat was made on decides whose it is, so it needs observing too.
      const unobserved = [
        ...new Set([...input.instanceIds, ...(created ? [created.modelSelection.instanceId] : [])]),
      ].filter((instanceId) => observedKey(registry, instanceId) === null);
      const checks = yield* Effect.forEach(unobserved, (instanceId) =>
        checkOnce(instanceId, current.checkSignIn!(instanceId)),
      );
      if (settings.mode === "count") return;
      yield* Effect.forEach(checks, Fiber.await, { discard: true }).pipe(
        Effect.timeoutOption(CHECK_WAIT),
      );
    });

    return AccountOwnerCheck.of({
      confirm: Effect.fn("AccountOwnerCheck.confirm")(function* (input) {
        const failed = (cause: unknown) =>
          Effect.logWarning("A sign-in could not be checked before a session", { cause });
        // `check` decides what an unconfirmed sign-in means; this must never stop a session.
        yield* confirmSignIns(input).pipe(Effect.catch(failed), Effect.catchDefect(failed));
      }),
      check: Effect.fn("AccountOwnerCheck.check")(function* (input) {
        const settings = yield* readSettings;
        yield* judge(input, settings).pipe(
          Effect.catchCause((cause) => {
            const refusal = Cause.findErrorOption(cause).pipe(
              Option.filter(Schema.is(ProviderAccountOwnerRefusedError)),
            );
            if (Option.isSome(refusal)) return Effect.fail(refusal.value);
            const log = Effect.logWarning("The account owner check failed", { cause });
            return settings.mode === "count"
              ? log
              : log.pipe(
                  Effect.andThen(
                    new ProviderAccountOwnerRefusedError({
                      threadId: input.threadId,
                      detail: "RuCode couldn't check whose account this chat may use. Try again.",
                    }),
                  ),
                );
          }),
        );
      }),
    });
  }),
);

/**
 * Records the chats that asked for `threadId`, which its own links may not name. A caller on another
 * machine, or with no chat, is `UNKNOWN_CAUSE`. Call before it can start.
 */
export const addOwnerCauses = Effect.fnUntraced(function* (
  threadId: ThreadId,
  causes: ReadonlyArray<ThreadId>,
) {
  // Read as optional so tool declarations need not name the database; absent, the call must fail.
  const sql = Option.getOrThrow(yield* Effect.serviceOption(SqlClient.SqlClient));
  yield* Effect.forEach(
    causes,
    (cause) => sql`
      INSERT OR IGNORE INTO thread_owner_causes (thread_id, cause_thread_id)
      VALUES (${threadId}, ${cause})
    `,
    { discard: true },
  ).pipe(Effect.orDie);
});
