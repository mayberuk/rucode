import {
  type ServerSettingsError,
  type AccountOwnerCheckSettings,
  DEFAULT_ACCOUNT_OWNER_CHECK_SETTINGS,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { derivedPoolKey } from "@t3tools/shared/accountRegistry";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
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
  const signIn = snapshot.registry.signIns.find((signIn) => signIn.instanceId === instanceId);
  const key =
    (signIn?.status === "mismatch" ? signIn.observedAccountKey : signIn?.accountKey) ?? null;
  const entry = snapshot.registry.accounts.find((entry) => entry.key === key);
  return {
    key,
    personal: entry?.plan != null && PERSONAL_PLANS.has(entry.plan),
    company: entry?.planKind === "organization",
    codex: entry?.provider === "codex",
    name:
      entry?.label ??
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
    const settingsFile = yield* Effect.context<
      ServerConfig.ServerConfig | FileSystem.FileSystem | ManagedPolicy.ManagedPolicy
    >();
    /** The account each live session opened on. */
    const openedOn = new Map<string, ReturnType<typeof usedAccount>>();

    /** A file the server can't read says nothing about the mode, so the last one read stands. */
    const checkSettings = Effect.gen(function* () {
      const read = yield* serverSettings.getSettings.pipe(Effect.option);
      const failure = yield* ServerSettings.readServerSettingsFileFailure.pipe(
        Effect.provideContext(settingsFile),
      );
      const stored = yield* sql<{ readonly mode: AccountOwnerCheckSettings["mode"] }>`
        SELECT mode FROM thread_owner_mode
      `;
      if (Option.isSome(read) && Option.isNone(failure)) {
        const settings = read.value.accountOwnerCheck;
        if (stored[0]?.mode !== settings.mode) {
          yield* sql`INSERT OR REPLACE INTO thread_owner_mode (id, mode) VALUES (1, ${settings.mode})`;
        }
        return settings;
      }
      return { ...DEFAULT_ACCOUNT_OWNER_CHECK_SETTINGS, mode: stored[0]?.mode ?? "count" };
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
      const snapshot = planner.current?.waitSnapshot && (yield* planner.current.waitSnapshot);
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
        const remedy =
          refused.key === null
            ? "Choose another account for this chat."
            : `In this chat, pick ${refused.name} as its account (picking a pool doesn't count), or choose a personal account.`;
        return yield* new ProviderAccountOwnerRefusedError({
          threadId: input.threadId,
          detail: `"${thread.title}" can't start on ${refused.name}: it is a company account and this chat counts as personal. ${remedy}`,
        });
      }
      if (refused) {
        yield* Effect.logWarning("A chat started on a company account it would be refused", {
          threadId: input.threadId,
          accountKey: refused.key,
        });
      }
      if (!input.session.live) openedOn.set(input.session.id, accounts[0]!);
      // Kept only once a session may start, so a refused account never becomes the chat's own.
      yield* sql`
        INSERT OR IGNORE INTO thread_owner_facts (thread_id, facts_json)
        VALUES (${input.threadId}, ${encodeFacts(facts)})
      `;
    });

    return AccountOwnerCheck.of({
      check: Effect.fn("AccountOwnerCheck.check")(function* (input) {
        const settings = yield* checkSettings.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("The account owner check's settings could not be read", {
              cause,
            }).pipe(Effect.as(DEFAULT_ACCOUNT_OWNER_CHECK_SETTINGS)),
          ),
        );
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
