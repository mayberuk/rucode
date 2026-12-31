import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { AccountOwnerCheckSettings } from "@t3tools/contracts/accountSwitching";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import Rejudge from "../persistence/ForkSchema/rejudgeThreadOwners.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AccountOwnerCheck from "./AccountOwnerCheck.ts";
import * as Service from "./AccountOwnerCheckService.ts";
import type { AccountSwitchingSnapshot } from "./switching/AccountSwitchingState.ts";
import { AccountTurnPlannerSlot } from "./switching/AccountTurnPlanner.ts";

const environmentId = "here";
const project = ProjectId.make("project");
const personal = ProviderInstanceId.make("claude-personal");
const company = ProviderInstanceId.make("claude-company");
const otherCompany = ProviderInstanceId.make("claude-other-company");
const codex = ProviderInstanceId.make("codex-company");
const noPlan = ProviderInstanceId.make("no-plan");
const newPlan = ProviderInstanceId.make("new-plan");
const unbound = ProviderInstanceId.make("unbound");
const cursor = ProviderInstanceId.make("cursor");

const accounts = [
  [personal, "claudeAgent:a", "claudeAgent", "individual", "max"],
  [company, "claudeAgent:b", "claudeAgent", "organization", "team"],
  [otherCompany, "claudeAgent:c", "claudeAgent", "organization", "enterprise"],
  [codex, "codex:d", "codex", "organization", "business"],
  [noPlan, "claudeAgent:e", "claudeAgent", "individual", null],
  [newPlan, "claudeAgent:f", "claudeAgent", "individual", "not_yet_heard_of"],
] as const;

const companyPool = "claudeAgent:org:org";

const snapshot = (
  mismatch: ProviderInstanceId | undefined,
  unobserved: ReadonlySet<ProviderInstanceId> = new Set(),
) =>
  ({
    registry: {
      environmentId,
      accounts: accounts.map(([, key, provider, planKind, plan]) => ({
        key,
        provider,
        planKind,
        plan,
        organizationId: "org",
        label: key,
      })),
      signIns: accounts.map(([instanceId, accountKey]) =>
        unobserved.has(instanceId)
          ? { instanceId, accountKey, status: "unknown", observedAccountKey: null }
          : mismatch === instanceId
            ? { instanceId, accountKey, status: "mismatch", observedAccountKey: "claudeAgent:b" }
            : { instanceId, accountKey, status: "signedIn", observedAccountKey: accountKey },
      ),
    },
    // A book merged from another machine must not say whose anything is.
    book: {
      instances: [{ environmentId, instanceId: unbound, accountKey: "claudeAgent:a" }],
      pools: [{ id: "mystery-pool", settings: { owner: "org:x" } }],
      memberships: [],
    },
    providers: [],
  }) as unknown as AccountSwitchingSnapshot;

type Chat = Partial<OrchestrationV2AppThread> & {
  /** Stored at an earlier first session. */
  readonly facts?: "personal" | "company";
  /** It has run before. */
  readonly ran?: boolean;
  readonly parent?: string;
  /** The instance and pool the creation event names; `null` for no creation event. */
  readonly created?: { readonly on?: ProviderInstanceId; readonly pool?: string } | null;
};

interface Step {
  readonly subject: string;
  readonly on: ProviderInstanceId;
  readonly live?: boolean;
  readonly before?: Effect.Effect<
    void,
    PlatformError.PlatformError,
    ServerConfig.ServerConfig | FileSystem.FileSystem
  >;
}

const createdAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

/** Runs the real check, step by step, against a store holding `chats`. */
const run = (input: {
  readonly chats: Readonly<Record<string, Chat>>;
  readonly steps: ReadonlyArray<Step>;
  readonly settings?: Partial<AccountOwnerCheckSettings>;
  readonly mismatch?: ProviderInstanceId | undefined;
  readonly projectPool?: string | undefined;
  readonly noPlanner?: boolean;
  readonly seed?: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient> | undefined;
  /** Instances whose sign-in is not observed yet; a login check removes one. */
  readonly unobserved?: Set<ProviderInstanceId>;
  /** Every login check waits for this. */
  readonly loginCheck?: Deferred.Deferred<void>;
  readonly checked?: Array<ProviderInstanceId>;
  /** A login check observes nothing, as with an API key. */
  readonly checkFindsNothing?: boolean;
  /** Runs after the steps, before the judgments still running are waited for. */
  readonly after?: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient>;
  readonly finally?: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient>;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    for (const [name, { facts, ran, parent, created, ...chat }] of Object.entries(input.chats)) {
      const id = ThreadId.make(name);
      const instanceId = created?.on ?? company;
      const thread = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id,
        projectId: project,
        title: name,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "model" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: parent === undefined ? null : ThreadId.make(parent),
          relationshipToParent: parent === undefined ? null : ("subagent" as const),
          rootThreadId: ThreadId.make(parent ?? name),
        },
        forkedFrom: null,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
        ...chat,
      };
      yield* store.apply({
        id: EventId.make(`created-${name}`),
        type: "thread.created",
        threadId: id,
        providerInstanceId: instanceId,
        occurredAt: createdAt,
        payload: thread,
      });
      if (created !== null) {
        const payload = JSON.stringify({
          projectId: project,
          modelSelection: { instanceId },
          ...(created?.pool === undefined ? {} : { accountPool: { poolId: created.pool } }),
        });
        yield* sql`
          INSERT INTO orchestration_events
            (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
             actor_kind, payload_json, metadata_json, application_event_version)
          VALUES (${name}, 'thread', ${name}, 1, 'thread.created', '2026', 'user', ${payload}, '{}', 2)
        `;
      }
      if (facts !== undefined) {
        const stored = JSON.stringify({ roots: [facts], unknown: false });
        yield* sql`INSERT INTO thread_owner_facts VALUES (${name}, ${stored})`;
      }
      if (ran === true) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id, thread_id, provider, driver, provider_instance_id, status, updated_at, payload_json)
          VALUES (${name}, ${name}, 'p', 'd', 'i', 'idle', '2026', '{"nativeThreadRef":{},"createdAt":"2026"}')
        `;
      }
    }
    if (input.seed) yield* input.seed;
    const check = yield* Service.AccountOwnerCheck;
    const results: Array<"starts" | string> = [];
    for (const step of input.steps) {
      if (step.before) yield* step.before;
      yield* check.confirm({ threadId: ThreadId.make(step.subject), instanceIds: [step.on] });
      results.push(
        yield* check
          .check({
            threadId: ThreadId.make(step.subject),
            driver: step.on === codex ? "codex" : step.on === cursor ? "cursor" : "claudeAgent",
            instanceIds: [step.on],
            session: { id: "session", live: step.live === true },
          })
          .pipe(
            Effect.as("starts"),
            Effect.catch((refusal) => Effect.succeed(refusal.detail)),
          ),
      );
    }
    if (input.after) yield* input.after;
    yield* check.drain;
    if (input.finally) yield* input.finally;
    return results;
  }).pipe(
    Effect.provide(
      AccountOwnerCheck.layer.pipe(
        Layer.provideMerge(ProjectionStore.layer),
        Layer.provide(
          ServerSettings.layerTest({
            accountOwnerCheck: { mode: "refuse", ...input.settings },
            ...(input.projectPool === undefined
              ? {}
              : {
                  projectSettingsOverrides: {
                    [project]: { accountPools: { claudeAgent: input.projectPool as never } },
                  },
                }),
          }),
        ),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "owner-check-" })),
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(NodeCrypto.layerDigest),
      ),
    ),
    Effect.provideService(AccountTurnPlannerSlot, {
      current: input.noPlanner
        ? undefined
        : {
            waitSnapshot: Effect.sync(() => snapshot(input.mismatch, input.unobserved)),
            currentSignIns: Effect.sync(() => snapshot(input.mismatch, input.unobserved).registry),
            checkSignIn: (instanceId: ProviderInstanceId) =>
              Effect.gen(function* () {
                input.checked?.push(instanceId);
                if (input.loginCheck) yield* Deferred.await(input.loginCheck);
                if (!input.checkFindsNothing) input.unobserved?.delete(instanceId);
              }),
          },
    } as never),
  );

const agent = { createdBy: "agent" } as const;
const chats = {
  work: { facts: "company", ran: true },
  mine: { facts: "personal", ran: true },
} satisfies Record<string, Chat>;
const from = (threadId: string, on = environmentId) =>
  ({ environmentId: on, threadId, title: threadId, file: "brief" }) as never;
const fork = (parent: string) => ({
  ...agent,
  lineage: {
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "fork" as const,
    rootThreadId: ThreadId.make(parent),
  },
});
const causes = (...named: ReadonlyArray<string>) =>
  AccountOwnerCheck.addOwnerCauses(
    ThreadId.make("h"),
    named.map((name) => ThreadId.make(name)),
  );

/** A task that launched `h`; `editors` null is one from before authors were kept. */
const task = (editors: ReadonlyArray<unknown> | null, deleted = false) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (!deleted) {
      yield* sql`
        INSERT INTO scheduled_tasks
          (task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
           model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
           created_at, updated_at, last_run_status, run_count, prompt_editors_json)
        VALUES ('task', 't', 'p', 1, '{}', 'project', '{}', '{}', 'm', 'm', 'user', 'web',
          '2026', '2026', 'never', 0, ${editors === null ? null : JSON.stringify(editors)})
      `;
    }
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('m', 'h', 'user', 0, '2026', '2026', '{"scheduledTaskId":"task"}')
    `;
  });
const editor = (threadId: string, on = environmentId) => ({ environmentId: on, threadId });

type Case = readonly [
  value: string,
  h: Chat,
  extra?: {
    readonly on?: ProviderInstanceId;
    readonly seed?: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient>;
    readonly mismatch?: ProviderInstanceId;
    readonly settings?: Partial<AccountOwnerCheckSettings>;
    readonly projectPool?: string;
  },
];

const subject = (h: Chat, extra: Case[2]) =>
  run({
    chats: { ...chats, h },
    steps: [{ subject: "h", on: extra?.on ?? company }],
    seed: extra?.seed,
    mismatch: extra?.mismatch,
    projectPool: extra?.projectPool,
    ...(extra?.settings ? { settings: extra.settings } : {}),
  });

it.effect.each<Case>([
  ["a person's new chat on a company account", {}],
  ["another company organization", {}, { on: otherCompany }],
  ["a company chat's helper", { ...agent, parent: "work" }],
  ["a company chat's fork that names its asker", fork("work"), { seed: causes("work") }],
  ["a task written by a person", {}, { seed: task([]) }],
  ["a task written by a company chat", agent, { seed: task([editor("work")]) }],
  ["a company pool on the chat", { created: { pool: companyPool } }],
  ["a Codex chat in a company project", {}, { on: codex, projectPool: companyPool }],
  ["a personal chat on a personal account", { parent: "mine" }, { on: personal }],
])("starts %s", ([, h, extra]) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* subject(h, extra), ["starts"]);
  }),
);

it.effect.each<Case>([
  ["no creation event", { created: null }],
  ["created on a personal account", { created: { on: personal } }],
  ["no sign-in for the instance", {}, { on: unbound }],
  [
    "a sign-in logged in to another account",
    { parent: "mine" },
    { on: personal, mismatch: personal },
  ],
  ["an account with no plan", { parent: "mine" }, { on: noPlan }],
  ["an account with an unknown plan", { parent: "mine" }, { on: newPlan }],
  ["a driver with no sign-in", { parent: "mine" }, { on: cursor }],
  ["a chat that ran before its start was recorded", { ran: true }],
  ["a stored start that is personal", { facts: "personal" }],
  ["a parent that is gone", { ...agent, parent: "gone" }],
  ["a personal parent", { ...agent, parent: "mine" }],
  ["a parent with nothing recorded", { ...agent, parent: "old" }],
  ["a launching chat that is gone", { ...agent, launchedFrom: from("gone") }],
  ["a launching chat on another machine", { ...agent, launchedFrom: from("work", "there") }],
  ["a hand-off from a chat that is gone", { ...agent, handedOffFrom: from("gone") }],
  [
    "a hand-off from another machine",
    { ...agent, handedOffFrom: from("work", "there") },
    { seed: causes("work") },
  ],
  ["a hand-off whose asker was not recorded", { ...agent, handedOffFrom: from("work") }],
  [
    "a hand-off a personal chat asked for",
    { ...agent, handedOffFrom: from("work") },
    { seed: causes("mine") },
  ],
  ["a fork whose asker was not recorded", fork("work")],
  ["a fork asked for from elsewhere", fork("work"), { seed: causes(Service.UNKNOWN_CAUSE) }],
  [
    "a chat that came over a link",
    { parent: "work", linkOrigin: { sessionId: "s", label: "laptop" } as never },
  ],
  [
    "a chat delegated from another machine",
    { ...agent, delegatedFrom: { environmentId: "there", threadId: "x", title: "x" } as never },
  ],
  ["an agent's chat with no cause", agent],
  ["the server's chat with no cause", { createdBy: "system" }],
  ["a task that is gone", {}, { seed: task([], true) }],
  ["a task from before authors were kept", {}, { seed: task(null) }],
  ["a task a personal chat also wrote", agent, { seed: task([editor("work"), editor("mine")]) }],
  ["a task an unknown chat wrote", agent, { seed: task([editor(Service.UNKNOWN_CAUSE)]) }],
  ["a task written on another machine", agent, { seed: task([editor("work", "there")]) }],
  [
    "a pool nothing here derives on the chat",
    { accountPool: { poolId: "mystery-pool", from: "thread" } as never },
  ],
  ["a personal pool at creation", { created: { pool: "claudeAgent:personal" } }],
  ["a Codex chat with no project pool", {}, { on: codex }],
  ["a Codex chat in a personal project", {}, { on: codex, projectPool: "claudeAgent:personal" }],
  [
    "a shared setting naming an account that is not Codex",
    { parent: "mine" },
    { settings: { sharedCodexAccount: "claudeAgent:b" as never } },
  ],
  ["a Codex account no setting shares", { parent: "mine" }, { on: codex }],
  ["no pick", { created: { on: personal } }],
  [
    "a pick copied from another chat",
    {
      parent: "mine",
      personAccountPick: { accountKey: "claudeAgent:b", threadId: "mine" } as never,
    },
  ],
  [
    "a pick of another account",
    { parent: "mine", personAccountPick: { accountKey: "claudeAgent:c", threadId: "h" } as never },
  ],
])("refuses %s", ([, h, extra]) =>
  Effect.gen(function* () {
    const [result] = yield* run({
      chats: { ...chats, old: { ran: true }, h },
      steps: [{ subject: "h", on: extra?.on ?? company }],
      seed: extra?.seed,
      mismatch: extra?.mismatch,
      projectPool: extra?.projectPool,
      ...(extra?.settings ? { settings: extra.settings } : {}),
    });
    const noSignIn = extra?.on === unbound || extra?.on === cursor;
    assert.include(result, noSignIn ? "couldn't confirm" : "counts as personal");
  }),
);

it.effect("lets a person's pick on this chat through, and names that remedy when refusing", () =>
  Effect.gen(function* () {
    const pooled = {
      parent: "mine",
      accountPool: { poolId: companyPool, from: "thread" } as never,
    };
    assert.deepStrictEqual(yield* subject(pooled, undefined), [
      "\"h\" can't start on claudeAgent:b: it is a company account and this chat counts as personal. In this chat, pick claudeAgent:b as its account (picking a pool doesn't count), or choose a personal account.",
    ]);
    const personAccountPick = { accountKey: "claudeAgent:b", threadId: "h" } as never;
    assert.deepStrictEqual(yield* subject({ ...pooled, personAccountPick }, undefined), ["starts"]);
  }),
);

it.effect("lets every chat use the one shared Codex account", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(
      yield* subject(
        { parent: "mine" },
        { on: codex, settings: { sharedCodexAccount: "codex:d" as never } },
      ),
      ["starts"],
    );
  }),
);

it.effect("treats a person's chats as work when the login says so, but nothing unknown", () =>
  Effect.gen(function* () {
    const settings = { personChatsAreWork: true };
    assert.deepStrictEqual(yield* subject({ ...agent, parent: "mine" }, { settings }), ["starts"]);
    const [result] = yield* subject(agent, { settings });
    assert.include(result, "counts as personal");
  }),
);

it.effect("judges a reused session by the account it opened on", () =>
  Effect.gen(function* () {
    const results = yield* run({
      chats,
      steps: [
        { subject: "work", on: company },
        { subject: "mine", on: personal, live: true },
      ],
    });
    assert.strictEqual(results[0], "starts");
    assert.include(results[1], "claudeAgent:b");
  }),
);

it.effect.each([
  ["refuse", "refused"],
  ["count", "starts"],
] as const)("with no account planner or no chat, %s mode: %s", ([mode, expected]) =>
  Effect.gen(function* () {
    const outcome = (result: string | undefined) => (result === "starts" ? "starts" : "refused");
    const [unplanned] = yield* run({
      chats,
      steps: [{ subject: "work", on: company }],
      settings: { mode },
      noPlanner: true,
    });
    const [unstored] = yield* run({
      chats,
      steps: [{ subject: "gone", on: company }],
      settings: { mode },
    });
    assert.deepStrictEqual([outcome(unplanned), outcome(unstored)], [expected, expected]);
  }),
);

it.effect("still refuses when the file says refuse and the mode can't be stored", () =>
  Effect.gen(function* () {
    const seed = Effect.gen(function* () {
      yield* (yield* SqlClient.SqlClient)`DROP TABLE thread_owner_mode`;
    });
    const [result] = yield* run({ chats, steps: [{ subject: "mine", on: company }], seed });
    assert.include(result, "counts as personal");
  }),
);

const breakSettingsFile = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  yield* (yield* FileSystem.FileSystem).writeFileString(settingsPath, "{");
});

it.effect("keeps the last mode read while the settings file can't be read", () =>
  Effect.gen(function* () {
    const results = yield* run({
      chats,
      steps: [
        { subject: "work", on: company },
        // The shared account and pools are unreadable too, so only proven starts pass.
        { subject: "mine", on: company, before: breakSettingsFile },
      ],
    });
    assert.strictEqual(results[0], "starts");
    assert.include(results[1], "counts as personal");
    const [neverRead] = yield* run({
      chats,
      steps: [{ subject: "mine", on: company, before: breakSettingsFile }],
    });
    assert.strictEqual(neverRead, "starts");
  }),
);

const insertRun = (threadId: string, instanceId: ProviderInstanceId, createdAt: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const payload = JSON.stringify({
      providerInstanceId: instanceId,
      driver: "claudeAgent",
      nativeThreadRef: {},
      createdAt,
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, driver, provider_instance_id, status, updated_at, payload_json)
      VALUES (${threadId}, ${threadId}, 'p', 'claudeAgent', ${instanceId}, 'idle', '2026', ${payload})
    `;
  });

const storedRoots = (into: Array<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly facts: string }>`
      SELECT facts_json AS facts FROM thread_owner_facts WHERE thread_id = 'h'
    `;
    into.push(...rows.map((row) => row.facts));
  });

it.effect("in count mode, judges once the sign-in is observed, by how the chat stood before", () =>
  Effect.gen(function* () {
    const loginCheck = yield* Deferred.make<void>();
    const stored: Array<string> = [];
    yield* run({
      chats: { h: {} },
      steps: [{ subject: "h", on: company }],
      settings: { mode: "count" },
      unobserved: new Set([company]),
      loginCheck,
      // The session is up and running while the login check still is.
      after: Effect.gen(function* () {
        yield* storedRoots(stored);
        yield* insertRun("h", company, "2026-01-01T00:00:00.000Z");
        yield* Deferred.succeed(loginCheck, undefined);
      }),
      finally: storedRoots(stored),
    });
    assert.deepStrictEqual(stored, ['{"roots":["company"],"unknown":false}']);
  }),
);

it.effect("judges again what counting stored too early, keeping what was right", () =>
  Effect.gen(function* () {
    const late = "2999-01-01T00:00:00.000Z";
    const early = "2000-01-01T00:00:00.000Z";
    const stored = (name: string, root: string, unknown = false) =>
      Effect.gen(function* () {
        const facts = JSON.stringify({ roots: [root], unknown });
        yield* (yield* SqlClient.SqlClient)`
          INSERT INTO thread_owner_facts VALUES (${name}, ${facts})
        `;
      });
    const seed = Effect.gen(function* () {
      yield* insertRun("early", company, early);
      yield* insertRun("wrong", company, late);
      yield* insertRun("right", personal, late);
      yield* insertRun("work", personal, late);
      yield* stored("early", "personal");
      yield* stored("wrong", "personal");
      yield* stored("right", "personal");
      yield* stored("work", "company");
      yield* stored("helper", "personal", true);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT OR REPLACE INTO effect_sql_migrations (migration_id, name) VALUES (180, 'ThreadAccountOwner')`;
      yield* Rejudge;
    });
    const results = yield* run({
      chats: {
        early: {},
        wrong: {},
        right: { created: { on: personal } },
        work: {},
        helper: { ...agent, parent: "wrong" },
      },
      seed,
      steps: ["helper", "wrong", "early", "right", "work"].map((subject) => ({
        subject,
        on: company,
      })),
    });
    assert.deepStrictEqual(
      results.map((result) => (result === "starts" ? "starts" : "refused")),
      ["starts", "starts", "refused", "refused", "starts"],
    );
  }),
);

it.effect("treats a session opened on an unobserved sign-in as unknown when it is reused", () =>
  Effect.gen(function* () {
    const unobserved = new Set([personal]);
    const results = yield* run({
      chats,
      unobserved,
      // The first session opens on an API key; a personal account signs in afterwards.
      checkFindsNothing: true,
      steps: [
        { subject: "work", on: personal },
        {
          subject: "mine",
          on: personal,
          live: true,
          before: Effect.sync(() => void unobserved.delete(personal)),
        },
      ],
    });
    assert.include(results[1], "couldn't confirm");
  }),
);

it.effect("checks the creation instance only of a chat with no recorded owner", () =>
  Effect.gen(function* () {
    const checked: Array<ProviderInstanceId> = [];
    yield* run({
      chats: { ...chats, h: {} },
      unobserved: new Set([company]),
      checked,
      steps: [{ subject: "mine", on: personal }],
    });
    assert.deepStrictEqual(checked, []);
    yield* run({
      chats: { h: {} },
      unobserved: new Set([company]),
      checked,
      steps: [{ subject: "h", on: personal }],
    });
    assert.deepStrictEqual(checked, [company]);
  }),
);

/** A helper of `p`, a chat handed off from a work chat at `asker`'s request. */
const helperOfHandedOff = (asker: string) => {
  const parent = {
    ...agent,
    id: ThreadId.make("p"),
    handedOffFrom: from("work"),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make("p") },
  } as unknown as OrchestrationV2AppThread;
  const { id: _id, ...helper } = makeSubagentChildThread({
    parentThread: parent,
    childThreadId: ThreadId.make("h"),
    parentNodeId: "node" as never,
    activeProviderThreadId: null,
    providerInstanceId: company,
    modelSelection: { instanceId: company, model: "model" },
    title: "h",
    now: createdAt,
    createdBy: "agent",
    creationSource: "provider",
  });
  return run({
    chats: { ...chats, p: { ...agent, handedOffFrom: from("work") }, h: helper },
    steps: [{ subject: "h", on: company }],
    seed: AccountOwnerCheck.addOwnerCauses(
      ThreadId.make("p"),
      [asker].map((name) => ThreadId.make(name)),
    ),
  });
};

it.effect("gives a handed-off chat's helper that chat's owner, never a better one", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* helperOfHandedOff("work"), ["starts"]);
    for (const asker of ["mine", Service.UNKNOWN_CAUSE]) {
      const [result] = yield* helperOfHandedOff(asker);
      assert.include(result, "counts as personal");
    }
  }),
);
