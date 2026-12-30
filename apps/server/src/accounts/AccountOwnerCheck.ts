import {
  AccountKey,
  type ServerSettingsError,
  type AccountOwnerCheckSettings,
  type OrchestrationV2AppThread,
  ProjectId,
  type ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { AccountSwitchingSnapshot } from "./switching/AccountSwitchingState.ts";
import { instanceAccountKey } from "./switching/accountRequest.ts";
import { AccountTurnPlannerSlot } from "./switching/AccountTurnPlanner.ts";
import { AccountOwnerCheck, ProviderAccountOwnerRefusedError } from "./AccountOwnerCheckService.ts";

const Owner = Schema.Literals(["personal", "company"]);
type Owner = typeof Owner.Type;

/**
 * What a chat came from, never the verdict: the login's settings turn these into an owner, so a
 * changed setting reaches old chats too. Nothing an agent can change later may be read into them.
 */
const Facts = Schema.Struct({
  roots: Schema.Array(
    Schema.Struct({
      accountKey: Schema.NullOr(Schema.String),
      accountOwner: Schema.NullOr(Owner),
      projectId: ProjectId,
    }),
  ),
  /** Some cause was made elsewhere, is gone, or has no verifiable person behind it. */
  unknown: Schema.Boolean,
});
export type AccountOwnerFacts = typeof Facts.Type;

const decodeFacts = Schema.decodeUnknownEffect(Schema.fromJsonString(Facts));
const encodeFacts = Schema.encodeSync(Schema.fromJsonString(Facts));

/** `roots` are all chats a person started on this login, each with its first account. */
function chatOwner(
  facts: AccountOwnerFacts,
  settings: Pick<AccountOwnerCheckSettings, "personChatsAreWork">,
): Owner | null {
  const owners = facts.roots.map((root) =>
    settings.personChatsAreWork ? "company" : root.accountOwner,
  );
  if (owners.includes("personal")) return "personal";
  if (facts.unknown || owners.length === 0 || owners.includes(null)) return null;
  return "company";
}

const ownerOf = (value: string): Owner => (value === "personal" ? "personal" : "company");

/** The account a session on this instance would really use. A null owner is not judged. */
function usedAccount(snapshot: AccountSwitchingSnapshot, instanceId: ProviderInstanceId) {
  const { book, registry, providers } = snapshot;
  const row = book.instances.find(
    (row) => row.environmentId === registry.environmentId && row.instanceId === instanceId,
  );
  const signIn = registry.signIns.find(
    (signIn) => signIn.instanceId === (row?.sharesLoginOf ?? instanceId),
  );
  const key =
    signIn?.status === "mismatch" && signIn.observedAccountKey
      ? signIn.observedAccountKey
      : instanceAccountKey(snapshot, instanceId);
  if (key === undefined || key === null) {
    const provider = providers.find((provider) => provider.instanceId === instanceId);
    const owner: Owner | null = provider?.auth.type === "apiKey" ? null : "company";
    return { key: null, owner, name: provider?.displayName ?? instanceId };
  }
  const entry = registry.accounts.find((entry) => entry.key === key);
  // A login the registry does not know could be anyone's.
  const owner: Owner = entry?.planKind === "individual" ? "personal" : "company";
  return { key, owner, name: entry?.label ?? instanceId };
}

export const layer = Layer.effect(
  AccountOwnerCheck,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const planner = yield* AccountTurnPlannerSlot;

    /** The first session that really opened, not one only planned. */
    const firstSession = (threadId: ThreadId) =>
      sql<{ readonly instanceId: ProviderInstanceId; readonly driver: string }>`
        SELECT provider_instance_id AS "instanceId", driver
        FROM orchestration_v2_projection_provider_threads
        WHERE thread_id = ${threadId}
          AND json_extract(payload_json, '$.nativeThreadRef') IS NOT NULL
        ORDER BY json_extract(payload_json, '$.createdAt')
        LIMIT 1
      `.pipe(Effect.map((rows) => rows[0]));

    /** The causes of a chat a scheduled task launched, or undefined when no task launched it. */
    const taskCauses = Effect.fnUntraced(function* (threadId: ThreadId) {
      const rows = yield* sql<{
        readonly createdFrom: string | null;
        readonly editedFrom: string | null;
      }>`
        SELECT task.created_from_json AS "createdFrom", task.last_edited_from_json AS "editedFrom"
        FROM (
          SELECT json_extract(payload_json, '$.scheduledTaskId') AS task_id
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${threadId}
          ORDER BY rowid
          LIMIT 1
        ) AS first
        JOIN scheduled_tasks AS task ON task.task_id = first.task_id
      `;
      const task = rows[0];
      if (task === undefined) return undefined;
      return [task.createdFrom, task.editedFrom].flatMap((value) =>
        value === null
          ? []
          : [JSON.parse(value) as { readonly environmentId: string; readonly threadId: ThreadId }],
      );
    });

    const causesOf = Effect.fnUntraced(function* (
      thread: OrchestrationV2AppThread,
      environmentId: string,
    ) {
      const task = yield* taskCauses(thread.id);
      const recorded = yield* sql<{ readonly threadId: ThreadId }>`
        SELECT cause_thread_id AS "threadId" FROM thread_owner_causes WHERE thread_id = ${thread.id}
      `;
      const linked = [thread.launchedFrom, thread.handedOffFrom, ...(task ?? [])].flatMap((ref) =>
        ref ? [ref] : [],
      );
      const elsewhere = linked.some(
        (ref) => ref.environmentId !== undefined && ref.environmentId !== environmentId,
      );
      const local = [
        ...(thread.lineage.parentThreadId === null ? [] : [thread.lineage.parentThreadId]),
        ...linked.flatMap((ref) =>
          ref.environmentId === undefined || ref.environmentId === environmentId
            ? [ref.threadId]
            : [],
        ),
        ...recorded.map((row) => row.threadId),
      ].filter((id) => id !== thread.id);
      const personTask = task !== undefined && task.length === 0 && thread.createdBy === "user";
      const unverified =
        local.length === 0 &&
        (thread.linkOrigin !== undefined || (thread.createdBy !== "user" && !personTask));
      return {
        local: [...new Set(local)],
        unknown: elsewhere || thread.delegatedFrom != null || unverified,
      };
    });

    const projectPoolOwner = Effect.fnUntraced(function* (
      snapshot: AccountSwitchingSnapshot,
      projectId: ProjectId,
    ) {
      // Only a pool set for this project itself says whose it is, never the machine's default.
      const settings = yield* serverSettings.getSettings;
      const poolId = settings.projectSettingsOverrides[projectId]?.accountPools?.claudeAgent;
      const owner = snapshot.book.pools.find((pool) => pool.id === poolId)?.settings.owner;
      return owner == null ? null : ownerOf(owner);
    });

    const rootFacts = Effect.fnUntraced(function* (
      snapshot: AccountSwitchingSnapshot,
      thread: OrchestrationV2AppThread,
      requested: ProviderInstanceId,
      driver: string,
    ) {
      const first = yield* firstSession(thread.id);
      const account = usedAccount(snapshot, first?.instanceId ?? requested);
      // Personal projects use the company's Codex, so it says nothing about a chat.
      if ((first?.driver ?? driver) === "codex") {
        const owner = yield* projectPoolOwner(snapshot, thread.projectId);
        return { accountKey: account.key, accountOwner: owner, projectId: thread.projectId };
      }
      const pool = snapshot.book.pools.find((pool) => pool.id === thread.accountPool?.poolId);
      const bound = instanceAccountKey(snapshot, first?.instanceId ?? requested);
      const boundEntry = snapshot.registry.accounts.find((entry) => entry.key === bound);
      // A chat is the company's only if nothing about its start says personal: a personal pool can
      // hold a company backup, and a sign-in can be logged in to another account than it is bound to.
      const accountOwner =
        pool?.settings.owner === "personal" || boundEntry?.planKind === "individual"
          ? "personal"
          : account.owner;
      return { accountKey: account.key, accountOwner, projectId: thread.projectId };
    });

    /** Reads stored facts, or derives them from every cause. `store` keeps what it derived. */
    const factsOf = (
      snapshot: AccountSwitchingSnapshot,
      threadId: ThreadId,
      requested: ProviderInstanceId | undefined,
      driver: string,
      store: Map<ThreadId, AccountOwnerFacts>,
      seen: ReadonlySet<ThreadId>,
    ): Effect.Effect<
      AccountOwnerFacts,
      SqlError | Schema.SchemaError | ProjectionStore.ProjectionStoreV2Error | ServerSettingsError
    > => Effect.suspend(() => deriveFacts(snapshot, threadId, requested, driver, store, seen));
    const deriveFacts = Effect.fn("AccountOwnerCheck.deriveFacts")(function* (
      snapshot: AccountSwitchingSnapshot,
      threadId: ThreadId,
      requested: ProviderInstanceId | undefined,
      driver: string,
      store: Map<ThreadId, AccountOwnerFacts>,
      seen: ReadonlySet<ThreadId>,
    ) {
      const stored = yield* sql<{ readonly facts: string }>`
          SELECT facts_json AS facts FROM thread_owner_facts WHERE thread_id = ${threadId}
        `;
      if (stored[0]) return yield* decodeFacts(stored[0].facts);
      const thread = yield* projections.findThread(threadId);
      if (thread === null || seen.has(threadId)) return { roots: [], unknown: true };
      const causes = yield* causesOf(thread, snapshot.registry.environmentId);
      let facts: AccountOwnerFacts;
      if (causes.local.length === 0) {
        facts = causes.unknown
          ? { roots: [], unknown: true }
          : {
              roots: [
                yield* rootFacts(
                  snapshot,
                  thread,
                  requested ?? thread.modelSelection.instanceId,
                  driver,
                ),
              ],
              unknown: false,
            };
      } else {
        const from = yield* Effect.forEach(causes.local, (id) =>
          factsOf(snapshot, id, undefined, driver, store, new Set([...seen, threadId])),
        );
        const roots = new Map(
          from.flatMap((facts) => facts.roots).map((root) => [JSON.stringify(root), root]),
        );
        facts = {
          roots: [...roots.values()],
          unknown: causes.unknown || from.some((facts) => facts.unknown),
        };
      }
      store.set(threadId, facts);
      return facts;
    });

    const handPicked = (
      snapshot: AccountSwitchingSnapshot,
      thread: OrchestrationV2AppThread,
      key: string,
    ) => {
      const pick = thread.personAccountPick;
      if (!pick) return false;
      if (pick.accountKey !== undefined) return pick.accountKey === key;
      const pool = snapshot.book.pools.find((pool) => pool.id === pick.poolId);
      // Picking a personal pool is not picking the company account it holds as a backup.
      return (
        pool !== undefined &&
        pool.settings.owner !== "personal" &&
        snapshot.book.memberships.some(
          (member) =>
            member.poolId === pool.id && member.accountKey === key && !member.existence.removed,
        )
      );
    };

    const judge = Effect.fnUntraced(function* (
      input: Parameters<AccountOwnerCheck["Service"]["check"]>[0],
      settings: AccountOwnerCheckSettings,
    ) {
      const snapshot = planner.current?.waitSnapshot && (yield* planner.current.waitSnapshot);
      if (!snapshot) return;
      const thread = yield* projections.findThread(input.threadId);
      if (thread === null) return;
      const derived = new Map<ThreadId, AccountOwnerFacts>();
      const facts = yield* factsOf(
        snapshot,
        input.threadId,
        input.instanceIds[0],
        input.driver,
        derived,
        new Set(),
      );
      const owner = chatOwner(facts, settings);
      const refused = input.instanceIds
        .map((instanceId) => usedAccount(snapshot, instanceId))
        .find(
          (account) =>
            account.owner === "company" &&
            owner !== "company" &&
            !(
              account.key !== null && settings.sharedAccounts.includes(AccountKey.make(account.key))
            ) &&
            !(account.key !== null && handPicked(snapshot, thread, account.key)),
        );
      if (refused && settings.mode === "refuse") {
        const why =
          owner === "personal" ? "this chat is personal" : "whose chat this is isn't known";
        return yield* new ProviderAccountOwnerRefusedError({
          threadId: input.threadId,
          detail: `"${thread.title}" can't start on ${refused.name}: it is a company account and ${why}. Pick that account for this chat in the app, or choose another.`,
        });
      }
      if (refused) {
        yield* Effect.logWarning("A chat started on a company account it would be refused", {
          threadId: input.threadId,
          accountKey: refused.key,
          reason: owner === "personal" ? "personal chat" : "owner unknown",
        });
      }
      // Kept only once a session may start, so a refused account never becomes the chat's own.
      yield* Effect.forEach(
        derived,
        ([threadId, facts]) => sql`
          INSERT OR IGNORE INTO thread_owner_facts (thread_id, facts_json)
          VALUES (${threadId}, ${encodeFacts(facts)})
        `,
        { discard: true },
      );
    });

    return AccountOwnerCheck.of({
      check: Effect.fn("AccountOwnerCheck.check")(function* (input) {
        if (input.driver !== "claudeAgent" && input.driver !== "codex") return;
        const settings = Option.getOrUndefined(
          yield* serverSettings.getSettings.pipe(Effect.option),
        )?.accountOwnerCheck;
        yield* judge(
          input,
          settings ?? { mode: "refuse", sharedAccounts: [], personChatsAreWork: false },
        ).pipe(
          Effect.catchCause((cause) => {
            const refusal = Cause.findErrorOption(cause).pipe(
              Option.filter(Schema.is(ProviderAccountOwnerRefusedError)),
            );
            if (Option.isSome(refusal)) return Effect.fail(refusal.value);
            const log = Effect.logWarning("The account owner check failed", { cause });
            return settings?.mode === "count"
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

/** Records chats that caused `threadId` and that its own links do not name. Call before it can start. */
export const addOwnerCauses = Effect.fnUntraced(function* (
  threadId: ThreadId,
  causes: ReadonlyArray<ThreadId>,
) {
  // Read as optional so tool declarations need not name the database; absent, the call must fail.
  const sql = Option.getOrThrow(yield* Effect.serviceOption(SqlClient.SqlClient));
  yield* Effect.forEach(
    causes.filter((cause) => cause !== threadId),
    (cause) => sql`
      INSERT OR IGNORE INTO thread_owner_causes (thread_id, cause_thread_id)
      VALUES (${threadId}, ${cause})
    `,
    { discard: true },
  ).pipe(Effect.orDie);
});
