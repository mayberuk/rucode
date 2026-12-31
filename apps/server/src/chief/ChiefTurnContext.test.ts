import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ChiefError,
  type ChiefCard,
  type ChiefComingUp,
  type ChiefMemory,
} from "@t3tools/contracts/chief";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { PromiseMode } from "@t3tools/contracts/promises";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  COORDINATOR_CONTEXT_MAX_BYTES,
  byteLength,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as TestClock from "effect/testing/TestClock";

import { makeMessage, makeRun } from "../../testkit/PersistenceFixtures.ts";
import { AgentMessageGate } from "../coordinator/AgentMessageGate.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { listText } from "../promises/listText.ts";
import { PromiseList } from "../promises/PromiseList.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ChiefCards from "./ChiefCards.ts";
import * as ChiefRecords from "./ChiefRecords.ts";
import * as ChiefService from "./ChiefService.ts";
import * as ChiefTurnContext from "./ChiefTurnContext.ts";
import * as Services from "./services.ts";

const chiefThread = ThreadId.make("mcp:launch:" + "a".repeat(64));
const at = "2026-12-28T09:00:00.000Z";
const now = Date.parse(at);
const card = (id: string, short: string, status: ChiefCard["status"] = "open") => ({
  id,
  short,
  status,
});
const reminder = (title: string, due: string): ChiefComingUp => ({
  id: title,
  at: due,
  title,
  kind: "reminder",
  cardId: null,
  workspaceId: null,
});
const memory = (text: string, workspaceId: string | null = null): ChiefMemory => ({
  id: text,
  text,
  at,
  workspaceId,
  always: false,
});

it("lists open cards, reminders already due, memories and the look-ups left", () => {
  const text = ChiefTurnContext.chiefStateText({
    cards: [card("card-1", "Ship today?"), card("card-2", "Old question", "answered")],
    comingUp: [
      reminder("Check the alerts", at),
      reminder("Plan the week", "2026-12-28T09:00:00.001Z"),
      { ...reminder("Sign in again", at), kind: "sign-in" },
    ],
    memories: [memory("Keep it short"), memory("Use the staging account", "workspace-a")],
    now,
  });
  expect(text).toMatch(/look-ups left this turn: 5\b/i);
  expect(text).toContain("card-1: Ship today?");
  expect(text).toContain("Check the alerts");
  expect(text).toContain("Keep it short");
  expect(text).toMatch(/workspace-a.*Use the staging account/);
  for (const absent of ["Old question", "Plan the week", "Sign in again"])
    expect(text).not.toContain(absent);
});

it("names no empty list", () => {
  const text = ChiefTurnContext.chiefStateText({ cards: [], comingUp: [], memories: [], now });
  expect(text.split("\n")).toHaveLength(1);
});

it("stays within the coordinator's size, showing some of every list and counting the rest", () => {
  const text = ChiefTurnContext.chiefStateText({
    cards: Array.from({ length: 100 }, (_, index) => card(`card-${index}`, "é".repeat(60))),
    comingUp: Array.from({ length: 100 }, (_, index) =>
      reminder(`due ${index} ${"ü".repeat(80)}`, at),
    ),
    memories: Array.from({ length: 200 }, (_, index) => memory(`fact ${index} ${"ö".repeat(480)}`)),
    now,
  });
  expect(byteLength(text)).toBeLessThanOrEqual(COORDINATOR_CONTEXT_MAX_BYTES);
  for (const [shownLine, total] of [
    [/^- card-\d+:/gm, 100],
    [/^- due \d+ /gm, 100],
    [/^- fact \d+ /gm, 200],
  ] as const) {
    const shown = text.match(shownLine)?.length ?? 0;
    expect(shown).toBeGreaterThan(0);
    expect(text).toContain(`- ${total - shown} more in`);
  }
});

const services = (
  options: {
    readonly on?: boolean;
    readonly maySettings?: boolean;
    readonly quiet?: boolean;
    readonly activeRunId?: RunId;
    readonly promises?: PromiseMode;
    readonly driver?: string;
    readonly find?: Services.ChiefDirectory["Service"]["find"];
    readonly open?: Services.ChiefCards["Service"]["open"];
  } = {},
) => {
  const instance = ProviderInstanceId.make("work-account");
  const on = options.on ?? true;
  return Layer.mergeAll(
    Layer.succeed(Services.ChiefService, {
      ...ChiefService.unavailable,
      current: Effect.succeed({
        environmentId: EnvironmentId.make("desk"),
        threadId: chiefThread,
        on,
      }),
    }),
    Layer.succeed(Services.ChiefDirectory, {
      here: Effect.succeed({
        thread: {
          id: chiefThread,
          providerInstanceId: instance,
          activeRunId: options.activeRunId ?? null,
        } as OrchestrationV2ThreadShell,
        profile: {
          on,
          createdAt: at,
          maySettings: options.maySettings ?? true,
          ...(options.quiet === undefined ? {} : { quiet: options.quiet }),
          notify: "questions" as const,
          promises: options.promises ?? "off",
        },
      }),
      find: options.find ?? Effect.succeed(null),
    }),
    Layer.succeed(Services.ChiefCards, {
      ...ChiefCards.unavailable,
      open: options.open ?? Effect.succeed([]),
    }),
    ChiefRecords.layer.pipe(
      Layer.provideMerge(
        Layer.merge(
          CoordinatorStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
          NodeCrypto.layer,
        ),
      ),
    ),
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
        ...registry,
        getProviders: Effect.succeed([
          {
            instanceId: instance,
            driver: ProviderDriverKind.make(options.driver ?? "claudeAgent"),
          } as ServerProvider,
        ]),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
  );
};
const context = ChiefTurnContext.make.pipe(Effect.map((made) => made!));
const unreadable = new ChiefError({ reason: "unreadable", detail: "No answer" });

it.effect("offers Chief its role and state on every turn, so compaction gets them sent again", () =>
  Effect.gen(function* () {
    const { entriesFor } = yield* context;
    yield* (yield* Services.ChiefRecords).memories.put({
      text: "Keep it short",
      workspaceId: null,
    });
    for (let turn = 0; turn < 2; turn++) {
      const entries = (yield* entriesFor(chiefThread))!;
      expect(entries.map(({ key }) => key)).toEqual(["rucode_chief", "rucode_chief_state"]);
      expect(entries[0]!.text).toMatch(/^You are Chief\b/);
      expect(entries[0]!.text).toContain("at most 300 characters, six a day");
      expect(entries[1]!.text).toContain("Keep it short");
    }
    expect(yield* entriesFor(ThreadId.make("thread:other"))).toBeNull();
  }).pipe(Effect.provide(services())),
);

const listServices = (
  promises: PromiseMode,
  owner: string | null,
  turnText: PromiseList["Service"]["turnText"],
) =>
  Layer.merge(
    services({ promises }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- inject list ownership and read failures without starting the polling loop.
    Layer.mock(PromiseList)({ runsOn: Effect.succeed(owner), turnText }),
  );

it.effect("puts the list and its rules in separate entries on every Chief turn", () => {
  const text = [
    "1. Review desk: approved, nothing recorded since 16:48.",
    '2. Notes in the sidebar: waits for you. "Keep the old view?"',
    ...Array.from(
      { length: 27 },
      (_, index) => `${index + 3}. Draft ${index + 1}: last active 18:00.`,
    ),
    "Read 18:52 (desk) and 18:51 (work). 8 more.",
  ].join("\n");
  return Effect.gen(function* () {
    const { entriesFor } = yield* context;
    for (let turn = 0; turn < 2; turn++) {
      const entries = (yield* entriesFor(chiefThread))!;
      expect(entries.map(({ key }) => key)).toEqual([
        "rucode_chief",
        "rucode_chief_state",
        "rucode_chief_list",
        "rucode_chief_list_rules",
      ]);
      expect(entries[0]?.text).toContain(
        "On every wake, read `rucode_chief_list`, first what isn't moving.",
      );
      expect(entries[2]?.text).toBe(text);
      expect(entries[3]?.text).toContain("A warning can be old: find its plan");
      expect(byteLength(entries[3]!.text)).toBeLessThan(1_600);
    }
  }).pipe(Effect.provide(listServices("on", null, Effect.succeed(text))));
});

it.effect("says how many lines did not fit", () => {
  const environmentId = EnvironmentId.make("desk");
  const { text } = listText(
    {
      now,
      entries: [],
      told: new Map(),
      work: [],
      cards: [],
      since: 0,
      logins: [
        {
          environmentId,
          label: "desk",
          linked: true,
          readable: true,
          tooOld: false,
          kept: {
            linkedSince: at,
            receivedAt: at,
            failedSince: {},
            requests: {},
            reading: {
              environmentId,
              label: "desk",
              readAt: at,
              version: "1.10.0",
              initiatives: [],
              closedEarlier: [],
              waits: [],
              chats: Array.from({ length: 40 }, (_, index) => ({
                threadId: ThreadId.make("mcp:launch:" + String(index).padStart(64, "0")),
                working: true,
                title: "<Draft> " + "界".repeat(40),
                at,
              })),
              calls: [],
              ready: [],
              failed: [],
              readyLostBefore: null,
              leftOut: { chats: 0, calls: 0, ready: 0 },
            },
          },
        },
      ],
    },
    { lines: 12, bytes: 3000 },
  );
  return Effect.gen(function* () {
    const entries = (yield* (yield* context).entriesFor(chiefThread))!;
    const entry = entries.find(({ key }) => key === "rucode_chief_list")!.text;
    const shown = entry.match(/^\d+\. /gmu)?.length ?? 0;
    expect(shown).toBeGreaterThan(0);
    expect(entry).toContain(`(${40 - shown} more not shown)`);
    expect(byteLength(entry)).toBeLessThanOrEqual(3_000);
  }).pipe(Effect.provide(listServices("on", null, Effect.succeed(text))));
});

it.effect("caps the list entry in bytes and escapes provider context delimiters", () =>
  Effect.gen(function* () {
    const entries = (yield* (yield* context).entriesFor(chiefThread))!;
    expect(entries.find(({ key }) => key === "rucode_chief_list")?.text).toBe(
      "[" + "界".repeat(999),
    );
  }).pipe(Effect.provide(listServices("on", null, Effect.succeed("<" + "界".repeat(1_200))))),
);

it.effect.each([
  { mode: "trial", owner: null, rules: true },
  { mode: "off", owner: null, rules: false },
  { mode: "on", owner: "Workshop", rules: false },
  { mode: "trial", owner: "Workshop", rules: false },
] as const)("keeps today's role in $mode with list owner $owner", ({ mode, owner, rules }) =>
  Effect.gen(function* () {
    const entries = (yield* (yield* context).entriesFor(chiefThread))!;
    expect(entries.map(({ key }) => key)).toEqual(
      rules
        ? ["rucode_chief", "rucode_chief_state", "rucode_chief_list_rules"]
        : ["rucode_chief", "rucode_chief_state"],
    );
    expect(entries[0]?.text).toContain(
      "On every wake, use `chief_overview` to check every initiative.",
    );
    if (rules) {
      expect(entries[2]?.text).toContain("The list is on trial. Nothing else may rest on it.");
      expect(entries[2]?.text).not.toContain("A warning can be old");
    }
  }).pipe(Effect.provide(listServices(mode, owner, Effect.die("The list must not be read")))),
);

it.effect.each(["trial", "on"] as const)(
  "still sends the rules in %s when the list's server has not answered",
  (mode) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* (yield* Services.ChiefRecords).comingUp.put(reminder("Check the alerts", at));
      const { entriesFor } = yield* context;
      const asked = yield* Effect.forkChild(entriesFor(chiefThread), { startImmediately: true });
      yield* TestClock.adjust("1 second");
      const entries = (yield* Fiber.join(asked))!;
      expect(entries.map(({ key }) => key)).toEqual([
        "rucode_chief",
        "rucode_chief_state",
        ...(mode === "on" ? ["rucode_chief_list"] : []),
        "rucode_chief_list_rules",
      ]);
      expect(entries[1]!.text).toContain("card-1: Ship today?");
      expect(entries[1]!.text).toContain("Check the alerts");
      const rules = entries.at(-1)!.text;
      if (mode === "trial") {
        expect(rules).toContain("The list is on trial. Nothing else may rest on it.");
      } else {
        expect(entries[2]!.text).toBe("The list could not be read. Say so if asked.");
        expect(rules).toContain("A warning can be old: find its plan");
      }
    }).pipe(
      Effect.provide(
        Layer.merge(
          services({
            promises: mode,
            open: Effect.succeed([card("card-1", "Ship today?") as ChiefCard]),
          }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- a list server that never answers cannot be produced by the polling loop here.
          Layer.mock(PromiseList)({
            runsOn: Effect.never,
            turnText: Effect.die("The list must not be read"),
          }),
        ),
      ),
    ),
);

it.effect.each([
  { reason: "the read failed", read: Effect.fail(unreadable) },
  { reason: "the read is not ready", read: Effect.succeed("") },
])("starts the turn with a line saying the list could not be read when $reason", ({ read }) =>
  Effect.gen(function* () {
    const entries = (yield* (yield* context).entriesFor(chiefThread))!;
    expect(entries.map(({ key }) => key)).toEqual([
      "rucode_chief",
      "rucode_chief_state",
      "rucode_chief_list",
      "rucode_chief_list_rules",
    ]);
    expect(entries[2]?.text).toBe("The list could not be read. Say so if asked.");
  }).pipe(Effect.provide(listServices("on", null, read))),
);

it.effect("lists kept notices whole, measuring the waiting entry in bytes", () => {
  const run = makeRun(chiefThread, RunId.make("typed"), DateTime.makeUnsafe(at), {
    status: "running",
  });
  const prompt = makeMessage(chiefThread, run.userMessageId, run.requestedAt, {
    role: "user",
    runId: run.id,
  });
  const texts = ["a", "b", "c", "d"].map((prefix) => prefix + "文".repeat(299));
  return Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    for (const [index, text] of texts.entries()) {
      yield* store.putRecord({
        kind: "chief-notice",
        id: String(index),
        threadId: chiefThread,
        status: "kept",
        createdAt: at,
        updatedAt: at,
        body: { text, runId: RunId.make("earlier"), day: "2026-12-28", handedRunId: null },
      });
    }
    const entries = yield* (yield* context).entriesFor(chiefThread);
    expect(entries?.at(-1)).toEqual({
      key: "rucode_chief_waiting",
      text: `Pass these on now:\n- ${texts[0]}\n- ${texts[1]}\n- ${texts[2]}`,
    });
    const rows = yield* store.listRecords({ kind: "chief-notice", oldestFirst: true, limit: -1 });
    expect(rows.map(({ body }) => body.handedRunId)).toEqual([run.id, run.id, run.id, null]);
  }).pipe(
    Effect.provide(
      Layer.merge(
        services({ activeRunId: run.id }),
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- only the active prompt is needed to establish a typed turn.
        Layer.mock(ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              ...idleThreadProjection(liveThreadShell(chiefThread)),
              runs: [run],
              messages: [prompt],
            }),
        }),
      ),
    ),
  );
});

it.effect.each([
  { sent: "a message", takes: true },
  { sent: "a turn that goes on where it stopped", resumes: true, takes: false },
  { sent: "Claude's own wake", creationSource: "provider", takes: false },
  { sent: "a command, also when resumed", text: "/compact", takes: false },
] as const)("waiting messages go along with $sent: $takes", ({ takes, ...sent }) => {
  const prompt = {
    text: "Go on",
    creationSource: "web",
    attemptId: RunAttemptId.make("first"),
    resumes: false,
    ...sent,
  } as const;
  const run = makeRun(chiefThread, RunId.make("woken"), DateTime.makeUnsafe(at), {
    status: "running",
  });
  // A resumed run keeps an empty message of its own.
  const stored = makeMessage(chiefThread, run.userMessageId, run.requestedAt, {
    role: "user",
    runId: run.id,
    text: "",
  });
  const mail = { key: "rucode_chief_mail", text: "Question: May I merge?" };
  return Effect.gen(function* () {
    const entries = yield* (yield* context).entriesFor(chiefThread, prompt);
    expect(entries?.some(({ key }) => key === mail.key)).toBe(takes);
  }).pipe(
    Effect.provideService(AgentMessageGate, {
      batch: () => Effect.succeed(null),
      coordinates: () => Effect.succeed(false),
      chief: {
        offer: () => Effect.die("No message is sent"),
        mark: () => Effect.void,
        ride: () => Effect.succeed([mail]),
      },
    }),
    Effect.provide(
      Layer.merge(
        services({ activeRunId: run.id }),
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- only the message that started the turn is needed.
        Layer.mock(ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              ...idleThreadProjection(liveThreadShell(chiefThread)),
              runs: [run],
              messages: [stored],
            }),
          getMessagesById: () => Effect.succeed(new Map([[stored.id, stored]])),
        }),
      ),
    ),
  );
});

it.effect("omits the short notice instructions when holding is off", () =>
  Effect.gen(function* () {
    const [role] = (yield* (yield* context).entriesFor(chiefThread))!;
    expect(role!.text).not.toContain("send_to_user");
  }).pipe(Effect.provide(services({ quiet: false }))),
);

it.effect("gives a Chief that is off nothing", () =>
  Effect.gen(function* () {
    expect(yield* (yield* context).entriesFor(chiefThread)).toBeNull();
  }).pipe(Effect.provide(services({ on: false }))),
);

it.effect.each([
  ["claudeAgent", "RuCode enforces the limit on every tool."],
  ["codex", "RuCode enforces the limit only on its own tools."],
] as const)("tells a Chief on %s how far its limit is enforced", ([driver, line]) =>
  Effect.gen(function* () {
    const [role] = (yield* (yield* context).entriesFor(chiefThread))!;
    expect(role!.text).toContain(line);
    expect(role!.text).toContain("Do not change settings or connections.");
  }).pipe(Effect.provide(services({ driver, maySettings: false }))),
);

it.effect("keeps due reminders in the overview and turn ahead of a full page of future ones", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const { comingUp } = yield* Services.ChiefRecords;
    const due = reminder("Ship today", at);
    yield* comingUp.put(due);
    for (let i = 0; i < 100; i++)
      yield* comingUp.put(reminder(`Future ${i}`, "2026-12-29T09:00:00.000Z"));
    const overview = yield* comingUp.list;
    expect(overview).toHaveLength(100);
    expect(overview).toContainEqual(due);
    const entries = yield* (yield* context).entriesFor(chiefThread);
    expect(entries?.[1]?.text).toContain(due.title);
    expect(entries?.[1]?.text).not.toContain("Future");
  }).pipe(Effect.provide(services())),
);

it.effect("still sends the role when cards cannot be read", () =>
  Effect.gen(function* () {
    const entries = yield* (yield* context).entriesFor(chiefThread);
    expect(entries?.map(({ key }) => key)).toEqual(["rucode_chief"]);
  }).pipe(Effect.provide(services({ open: Effect.fail(unreadable) }))),
);

it.effect.each([
  ["one here", Effect.succeed({ place: "here" as const }), true],
  [
    "one on a linked server",
    Effect.succeed({ place: "linked" as const, environmentId: EnvironmentId.make("vps") }),
    true,
  ],
  ["none", Effect.succeed(null), false],
  ["a failed look-up", Effect.fail(unreadable), false],
] as const)("tells whether a Chief is on: %s", ([_, find, expected]) =>
  Effect.gen(function* () {
    expect(yield* (yield* context).hasChief).toBe(expected);
  }).pipe(Effect.provide(services({ find }))),
);

it.effect("does not hold a coordinator's turn for a linked server that never answers", () =>
  Effect.gen(function* () {
    const asked = yield* Effect.forkChild((yield* context).hasChief, { startImmediately: true });
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(asked)).toBe(false);
  }).pipe(Effect.provide(services({ find: Effect.never }))),
);

it.effect("is absent on a server without Chief's services", () =>
  Effect.gen(function* () {
    expect(yield* ChiefTurnContext.make).toBeNull();
  }),
);
