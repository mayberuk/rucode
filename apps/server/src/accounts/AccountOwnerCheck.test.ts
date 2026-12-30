import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type AccountOwnerCheckSettings,
  EventId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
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
const unbound = ProviderInstanceId.make("unbound");
const apiKey = ProviderInstanceId.make("api-key");

const accounts = [
  [personal, "claudeAgent:a", "individual"],
  [company, "claudeAgent:b", "organization"],
  [otherCompany, "claudeAgent:c", "organization"],
  [codex, "codex:d", "organization"],
] as const;

const snapshot = (mismatch: boolean) =>
  ({
    registry: {
      environmentId,
      accounts: accounts.map(([, key, planKind]) => ({
        key,
        planKind,
        organizationId: "org",
        label: key,
      })),
      signIns: accounts.map(([instanceId, accountKey]) =>
        // A sign-in bound to the personal account but logged in to a company one.
        mismatch && instanceId === personal
          ? { instanceId, accountKey, status: "mismatch", observedAccountKey: "claudeAgent:b" }
          : { instanceId, accountKey, status: "signedIn", observedAccountKey: accountKey },
      ),
    },
    book: {
      instances: [],
      pools: [
        { id: "personal-pool", settings: { owner: "personal" } },
        { id: "company-pool", settings: { owner: "org:x" } },
      ],
      memberships: [
        { poolId: "personal-pool", accountKey: "claudeAgent:b", existence: { removed: false } },
        { poolId: "company-pool", accountKey: "claudeAgent:b", existence: { removed: false } },
      ],
    },
    providers: [
      { instanceId: unbound, auth: { status: "authenticated" } },
      { instanceId: apiKey, auth: { status: "authenticated", type: "apiKey" } },
    ],
  }) as unknown as AccountSwitchingSnapshot;

type Chat = Partial<OrchestrationV2AppThread> & {
  /** The instance its first session opened on. */
  readonly ran?: ProviderInstanceId;
  readonly parent?: string;
};

/** Runs the real check for `subject` against a store holding `chats`. */
const open = (input: {
  readonly chats: Readonly<Record<string, Chat>>;
  readonly subject: string;
  readonly on: ProviderInstanceId;
  readonly settings?: Partial<AccountOwnerCheckSettings>;
  readonly mismatch?: boolean;
  readonly seed?: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient>;
}) => {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const createdAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    for (const [name, { ran, parent, ...chat }] of Object.entries(input.chats)) {
      const id = ThreadId.make(name);
      const instanceId = ran ?? input.on;
      yield* store.apply({
        id: EventId.make(`created-${name}`),
        type: "thread.created",
        threadId: id,
        providerInstanceId: instanceId,
        occurredAt: createdAt,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id,
          projectId: project,
          title: name,
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "model" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: parent === undefined ? null : ThreadId.make(parent),
            relationshipToParent: parent === undefined ? null : "subagent",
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
        },
      });
      if (ran === undefined) continue;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, driver, provider_instance_id, status, updated_at, payload_json)
        VALUES (${id}, ${id}, ${ran}, ${ran === codex ? "codex" : "claudeAgent"}, ${ran}, 'idle', '2026-01-01',
          '{"nativeThreadRef":{},"createdAt":"2026-01-01"}')
      `;
    }
    if (input.seed) yield* input.seed;
    const check = yield* Service.AccountOwnerCheck;
    return yield* check
      .check({
        threadId: ThreadId.make(input.subject),
        driver: input.on === codex ? "codex" : "claudeAgent",
        instanceIds: [input.on],
      })
      .pipe(
        Effect.as("starts" as const),
        Effect.orElseSucceed(() => "refused" as const),
      );
  }).pipe(
    Effect.provide(
      AccountOwnerCheck.layer.pipe(
        Layer.provideMerge(ProjectionStore.layer),
        Layer.provide(
          ServerSettings.layerTest({
            accountOwnerCheck: { mode: "refuse", ...input.settings },
          }),
        ),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(NodeCrypto.layerDigest),
      ),
    ),
    Effect.provideService(AccountTurnPlannerSlot, {
      current: { waitSnapshot: Effect.succeed(snapshot(input.mismatch ?? false)) },
    } as never),
  );
};

const task = (createdFrom: string | null, editedFrom: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const ref = (threadId: string | null) =>
      threadId === null ? null : JSON.stringify({ environmentId, threadId });
    yield* sql`
      INSERT INTO scheduled_tasks
        (task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
         model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
         created_at, updated_at, last_run_status, run_count, created_from_json, last_edited_from_json)
      VALUES ('task', 't', 'p', 1, '{}', 'project', '{}', '{}', 'm', 'm', 'agent', 'mcp',
        '2026', '2026', 'never', 0, ${ref(createdFrom)}, ${ref(editedFrom)})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('m', 'launched', 'user', 0, '2026', '2026', '{"scheduledTaskId":"task"}')
    `;
  });

const chats = {
  mine: { ran: personal },
  work: { ran: company },
  onCodex: { ran: codex },
} satisfies Record<string, Chat>;
const agent = { createdBy: "agent" } as const;
const link = (threadId: string, from = environmentId) =>
  ({ environmentId: from, threadId, title: threadId, file: "brief" }) as never;

it.effect.each([
  ["a personal chat", { ...chats }, "mine", "refused"],
  ["a work chat", { ...chats }, "work", "starts"],
  ["a delegated helper", { ...chats, h: { ...agent, parent: "mine" } }, "h", "refused"],
  ["a work chat's helper", { ...chats, h: { ...agent, parent: "work" } }, "h", "starts"],
  ["a launched chat", { ...chats, h: { ...agent, launchedFrom: link("mine") } }, "h", "refused"],
  [
    "a coordinator's evidence helper",
    { ...chats, h: { createdBy: "system", parent: "mine" } },
    "h",
    "refused",
  ],
  ["a Codex chat's helper", { ...chats, h: { ...agent, parent: "onCodex" } }, "h", "refused"],
  ["a chat with no cause", { h: { createdBy: "system" } }, "h", "refused"],
  [
    "a launch from a linked machine",
    { h: { ...agent, launchedFrom: link("x", "there") } },
    "h",
    "refused",
  ],
  [
    "a moved chat from a linked machine",
    { h: { ...agent, linkOrigin: { sessionId: "session", label: "laptop" } as never } },
    "h",
    "refused",
  ],
  ["a cause that is gone", { h: { ...agent, launchedFrom: link("gone") } }, "h", "refused"],
  [
    "a fresh handoff of a work chat by a personal chat",
    { ...chats, h: { ...agent, handedOffFrom: link("work") } },
    "h",
    // The personal caller is a recorded cause; see the seeded row below.
    "refused",
  ],
  [
    "a personal chat that starts on a company backup account",
    { h: { accountPool: { poolId: "personal-pool", from: "account" } as never } },
    "h",
    "refused",
  ],
] as const)("%s on a company account: %s", ([name, all, subject, expected]) =>
  Effect.gen(function* () {
    const result = yield* open({
      chats: all,
      subject,
      on: company,
      ...(name.startsWith("a fresh handoff")
        ? { seed: AccountOwnerCheck.addOwnerCauses(ThreadId.make("h"), [ThreadId.make("mine")]) }
        : {}),
    });
    assert.strictEqual(result, expected);
  }),
);

it.effect("treats every company organization as one owner", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* open({ chats, subject: "work", on: otherCompany }), "starts");
  }),
);

it.effect("starts a personal chat on a personal account and on an API key", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* open({ chats, subject: "mine", on: personal }), "starts");
    assert.strictEqual(yield* open({ chats, subject: "mine", on: apiKey }), "starts");
  }),
);

it.effect("judges the account a sign-in is really logged in to", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* open({ chats, subject: "mine", on: unbound }), "refused");
    assert.strictEqual(
      yield* open({ chats, subject: "mine", on: personal, mismatch: true }),
      "refused",
    );
  }),
);

it.effect("starts what it would refuse while the login only counts", () =>
  Effect.gen(function* () {
    const result = yield* open({
      chats,
      subject: "mine",
      on: company,
      settings: { mode: "count" },
    });
    assert.strictEqual(result, "starts");
  }),
);

it.effect("lets every chat use a listed shared account, and only that one", () =>
  Effect.gen(function* () {
    const settings = { sharedAccounts: ["codex:d" as never] };
    assert.strictEqual(yield* open({ chats, subject: "mine", on: codex, settings }), "starts");
    assert.strictEqual(yield* open({ chats, subject: "mine", on: company, settings }), "refused");
    assert.strictEqual(yield* open({ chats, subject: "mine", on: codex }), "refused");
  }),
);

it.effect("applies the person-chats setting to a person's chats and their helpers only", () =>
  Effect.gen(function* () {
    const settings = { personChatsAreWork: true };
    const all = {
      ...chats,
      h: { ...agent, parent: "mine" },
      linked: { ...agent, linkOrigin: { sessionId: "session", label: "laptop" } as never },
    };
    assert.strictEqual(yield* open({ chats: all, subject: "h", on: company, settings }), "starts");
    assert.strictEqual(
      yield* open({ chats: all, subject: "linked", on: company, settings }),
      "refused",
    );
  }),
);

it.effect.each([
  ["their pick of the account", { accountKey: "claudeAgent:b" }, "starts"],
  ["their pick of a company pool holding it", { poolId: "company-pool" }, "starts"],
  ["their pick of a personal pool that holds it as backup", { poolId: "personal-pool" }, "refused"],
  ["their pick of another account", { accountKey: "claudeAgent:c" }, "refused"],
] as const)("a person's hand pick: %s", ([, pick, expected]) =>
  Effect.gen(function* () {
    const all = { h: { ran: personal, personAccountPick: pick as never } };
    assert.strictEqual(yield* open({ chats: all, subject: "h", on: company }), expected);
  }),
);

it.effect.each([
  ["made by a work chat", "work", null, "starts"],
  ["made by a personal chat", "mine", null, "refused"],
  ["made by a work chat and last edited by a personal one", "work", "mine", "refused"],
] as const)("a chat a scheduled task launched, %s", ([, created, edited, expected]) =>
  Effect.gen(function* () {
    const all = { ...chats, launched: agent };
    const result = yield* open({
      chats: all,
      subject: "launched",
      on: company,
      seed: task(created, edited),
    });
    assert.strictEqual(result, expected);
  }),
);
