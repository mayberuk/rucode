import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as DateTime from "effect/DateTime";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ChiefService from "./ChiefService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { CommandId, EnvironmentId, type MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ChiefApplyReadyParameters,
  ChiefAskParameters,
  ChiefError,
  type ChiefCard,
  type ChiefWorkRef,
} from "@t3tools/contracts/chief";
import {
  CoordinatorError,
  type GrantEntry,
  type GrantRequest,
} from "@t3tools/contracts/coordinator";
import { evaluateGrant } from "@t3tools/shared/coordinator";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import packageJson from "../../package.json" with { type: "json" };

import { decodeAnswer } from "../coordinator/CoordinatorGrant.testkit.ts";
import { CoordinatorGrant } from "../coordinator/CoordinatorGrant.ts";
import { GRANT_SEED } from "../coordinator/grantSeed.ts";
import * as WakeScheduler from "../coordinator/WakeScheduler.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ReadyToTry from "../questions/ReadyToTry.ts";
import * as ChiefCards from "./ChiefCards.ts";
import * as ChiefRecords from "./ChiefRecords.ts";
import * as Services from "./services.ts";
import { threadFingerprint } from "./WorkState.ts";

const decodeReady = Schema.decodeUnknownEffect(ChiefApplyReadyParameters);
const here = EnvironmentId.make("desk");
const ref: ChiefWorkRef = { kind: "thread", environmentId: here, id: "build" };
const quiet = threadFingerprint("");
/** The linked chat, once the person has written in it. */
const wrote = threadFingerprint("1970-01-01T00:00:30.000Z");
const at = "1970-01-01T00:01:00.000Z";
const ask: typeof ChiefAskParameters.Type = {
  workspaceId: null,
  from: "Build",
  short: "Ship?",
  text: "Should we ship today?",
  why: "The checks passed.",
  options: [
    { key: "yes", label: "Ship", means: ["release"] },
    { key: "no", label: "Wait", means: ["hold"] },
  ],
  otherwise: { optionKey: "no", at },
  askAgainAt: null,
  irreversible: false,
  refs: [ref],
  always: null,
  touches: [],
};
const yes = { kind: "option", optionKey: "yes", text: null } as const;
/** What a person reads: Markdown shows nothing for link definitions. */
const shown = (text = "") => text.replace(/^\[[^\]]+\]: <.*>$/gm, "").trim();
const irreversible = { ...ask, otherwise: null, askAgainAt: at, irreversible: true };
const database = ChiefRecords.layer.pipe(
  Layer.provideMerge(CoordinatorStore.layer),
  Layer.provideMerge(Layer.merge(NodeCrypto.layer, Sqlite.layerMemory)),
);

const fixture = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;
  yield* store.putSetting("coordinatorThreadId", ThreadId.make("coordinator"), at);
  const changes = yield* Queue.unbounded<ChiefWorkRef>();
  const messages: Array<{ text: string; key: string }> = [];
  const sent: string[] = [];
  const attempts: string[] = [];
  const entered = yield* Deferred.make<void>();
  const threadId = ThreadId.make("ready");
  const chief = { off: false };
  const coordinator = { off: false };
  const state: {
    known: boolean;
    fingerprint: string;
    ended: "merged" | "closed" | "answered" | "dropped" | null;
  } = { known: true, fingerprint: quiet, ended: null };
  const build = (interrupt = false) =>
    ChiefCards.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Services.WorkState, {
            changes: Stream.fromQueue(changes),
            read: (refs) => Effect.succeed(refs.map((ref) => ({ ref, ...state }))),
          }),
          Layer.succeed(Services.ChiefService, {
            ...ChiefService.unavailable,
            tell: (text, key) =>
              Effect.gen(function* () {
                attempts.push(key);
                if (chief.off)
                  return yield* new ChiefError({ reason: "off", detail: "Chief is off." });
                if (interrupt) {
                  yield* Deferred.succeed(entered, undefined);
                  return yield* Effect.never;
                }
                messages.push({ text, key });
              }),
          }),
          Layer.succeed(WakeScheduler.WakeDelivery, {
            deliver: ({ text }) =>
              coordinator.off
                ? Effect.fail(
                    new WakeScheduler.WakeDeliveryError({ detail: "Coordinator is off." }),
                  )
                : Effect.sync(() => {
                    sent.push(text);
                  }),
            queued: () => Effect.succeed(new Map()),
            withdraw: () => Effect.void,
          }),
        ),
      ),
    );
  const read = (id: string) =>
    store.getRecord("chief-card", id).pipe(Effect.map((row) => Option.getOrThrow(row).body));
  return {
    build,
    read,
    pending: store.listRecords({ kind: "chief-delivery", status: "pending", limit: 1 }),
    state,
    messages,
    sent,
    attempts,
    entered,
    changes,
    threadId,
    chief,
    coordinator,
  };
});

it.effect(
  "records what the standing permissions say and still puts each question to the person",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const chiefId = ThreadId.make("chief");
      let chiefPresent = true;
      const directory = Layer.succeed(Services.ChiefDirectory, {
        here: Effect.sync(() =>
          chiefPresent
            ? { thread: { id: chiefId } as OrchestrationV2ThreadShell, profile: null }
            : null,
        ),
        find: Effect.die("unexpected Chief search"),
      });
      const entries: ReadonlyArray<GrantEntry> = GRANT_SEED.map((entry) => ({
        ...entry,
        enabled: true,
        updatedAt: at,
        retiredAt: null,
        usedToday: 0,
      }));
      const merge = {
        action: "merge",
        repository: "github.com/mayberuk/rucode",
        pullRequest: 246,
      } as const;
      const makePublic = { action: "make-public", target: "github.com/mayberuk/rucode" } as const;
      const slow = {
        action: "restart-rucode",
        environmentId: EnvironmentId.make("elsewhere"),
      } as const;
      const failed = { action: "restart-rucode" } as const;
      const checking = yield* Deferred.make<void>();
      const checked: GrantRequest[] = [];
      const unexpected = Effect.die("unexpected grant operation");
      const grant = Layer.succeed(CoordinatorGrant, {
        entries: unexpected,
        readNamedEnvironment: () => unexpected,
        upsert: () => unexpected,
        retire: () => unexpected,
        recordCreation: () => unexpected,
        completeDeletion: () => unexpected,
        isOwnCreation: () => unexpected,
        check: (caller, request, record, reading) =>
          Effect.gen(function* () {
            expect([caller, record, reading]).toEqual([
              { kind: "thread", threadId: chiefId },
              false,
              undefined,
            ]);
            checked.push(request);
            if (request.action === "restart-rucode") {
              if (request.environmentId !== undefined) {
                expect(request).toEqual(slow);
                yield* Deferred.succeed(checking, undefined);
                return yield* Effect.never;
              }
              return yield* new CoordinatorError({
                reason: "source_unreadable",
                detail: "offline",
              });
            }
            return evaluateGrant(request, entries, {
              pendingWaits: 0,
              pendingSubagents: 0,
              runsMidStep: 0,
              ownCreation: false,
              overseenWorktrees: [],
            });
          }),
      });
      const decodeAsk = Schema.decodeUnknownEffect(ChiefAskParameters);
      const input = (text: string, request: GrantRequest, base = ask) =>
        decodeAsk({ ...base, text, goAhead: { optionKey: "yes", request } });
      const assertAsked = (card: ChiefCard, goAhead: unknown) =>
        Effect.gen(function* () {
          expect(card).toMatchObject({ status: "open", answer: null });
          expect(card).not.toHaveProperty("goAhead");
          const saved = yield* f.read(card.id);
          expect(saved).toMatchObject({ status: "open", answer: null });
          expect(saved.goAhead).toEqual(goAhead);
        });
      const unreadable = (request: GrantRequest) => ({
        optionKey: "yes",
        request,
        allowed: false,
        entryId: null,
        reason: "unreadable",
      });
      const live = f.build().pipe(Layer.provide(directory));
      yield* Effect.gen(function* () {
        const cards = yield* Services.ChiefCards;
        const visible = yield* cards.changes.pipe(
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        const mergeReading = {
          optionKey: "yes",
          request: merge,
          allowed: true,
          entryId: "grant_seed-01-merge",
          reason: null,
        };
        const allowed = yield* cards.ask(yield* input("Merge the pull request?", merge));
        yield* assertAsked(allowed, mergeReading);
        expect(Option.getOrThrow(yield* Fiber.join(visible))).toEqual(allowed);
        expect(yield* cards.open).toEqual([allowed]);
        yield* cards.answer({ cardId: allowed.id, answer: yes });
        expect(yield* f.read(allowed.id)).toMatchObject({
          status: "answered",
          answer: { by: "person", kind: "option", optionKey: "yes" },
        });
        expect((yield* f.read(allowed.id)).goAhead).toEqual(mergeReading);

        const refused = yield* cards.ask(yield* input("Make the repository public?", makePublic));
        yield* assertAsked(refused, {
          optionKey: "yes",
          request: makePublic,
          allowed: false,
          entryId: "grant_seed-13-make-public",
          reason: "still-yours",
        });
        const permanent = yield* cards.ask(
          yield* input("Merge irreversibly?", merge, irreversible),
        );
        yield* assertAsked(permanent, {
          ...mergeReading,
          allowed: false,
          reason: "irreversible",
        });

        const invalid = yield* Effect.flip(
          cards.ask({
            ...ask,
            goAhead: { optionKey: "missing", request: merge },
          }),
        );
        expect([invalid.reason, invalid.detail]).toEqual([
          "invalid-card",
          "goAhead must name one of the options.",
        ]);

        const restart = yield* input("Restart the linked server?", slow);
        const pending = yield* cards
          .ask(restart)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(checking);
        const concurrent = yield* cards.ask({ ...ask, text: "Ask while the lookup is pending?" });
        yield* assertAsked(concurrent, undefined);
        yield* TestClock.adjust("4999 millis");
        expect(new Set((yield* cards.open).map((card) => card.id))).toEqual(
          new Set([refused.id, permanent.id, concurrent.id]),
        );
        yield* TestClock.adjust("1 millis");
        yield* assertAsked(yield* Fiber.join(pending), unreadable(slow));
        const unavailable = yield* cards.ask(yield* input("Restart this server?", failed));
        yield* assertAsked(unavailable, unreadable(failed));
        for (const card of [refused, permanent, concurrent, unavailable])
          yield* cards.withdraw({ cardId: card.id, why: "The question was observed." });

        yield* assertAsked(
          yield* cards.ask(
            yield* input("Publish the repository irreversibly?", makePublic, irreversible),
          ),
          {
            optionKey: "yes",
            request: makePublic,
            allowed: false,
            entryId: "grant_seed-13-make-public",
            reason: "irreversible",
          },
        );

        chiefPresent = false;
        yield* assertAsked(
          yield* cards.ask(yield* input("Merge while Chief has no chat?", merge)),
          unreadable(merge),
        );
      }).pipe(Effect.provide(live.pipe(Layer.provide(grant))));
      expect(checked).toEqual([merge, makePublic, merge, slow, failed, makePublic]);

      chiefPresent = true;
      yield* Effect.gen(function* () {
        const cards = yield* Services.ChiefCards;
        yield* assertAsked(
          yield* cards.ask(yield* input("Merge while the permission service is missing?", merge)),
          unreadable(merge),
        );
      }).pipe(Effect.provide(live));
    }).pipe(Effect.provide(database)),
);

it.effect("takes an answer once it is saved, and tells Chief when Chief is back on", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const { id } = yield* cards.ask(irreversible);
      f.chief.off = true;
      expect(yield* cards.answer({ cardId: id, answer: yes })).toMatchObject({
        status: "answered",
        answer: { ...yes, by: "person" },
      });
      expect(f.messages).toEqual([]);
      f.chief.off = false;
      yield* TestClock.adjust("1 minute");
      expect(f.messages).toHaveLength(1);
      expect(new Set(f.attempts).size).toBe(1);
      expect(f.messages[0]?.key).toMatch(/^chief-answer:[^:]+$/);
    }).pipe(Effect.provide(f.build()));
  }).pipe(Effect.provide(database)),
);

it.effect(
  "recovers a committed answer before delivery and does not send it on another restart",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const id = yield* Effect.gen(function* () {
        const cards = yield* Services.ChiefCards;
        const { id } = yield* cards.ask(ask);
        const task = yield* cards
          .answer({ cardId: id, answer: { kind: "typed", text: "Wait for me", optionKey: null } })
          .pipe(Effect.forkChild);
        yield* Deferred.await(f.entered);
        expect((yield* f.read(id)).answer).toMatchObject({ text: "Wait for me", by: "person" });
        yield* Fiber.interrupt(task);
        return id;
      }).pipe(Effect.provide(f.build(true)));
      expect(f.messages).toHaveLength(0);
      for (let i = 0; i < 2; i++) {
        yield* Effect.gen(function* () {
          const cards = yield* Services.ChiefCards;
          expect((yield* cards.answer({ cardId: id, answer: yes })).answer?.text).toBe(
            "Wait for me",
          );
        }).pipe(Effect.provide(f.build()));
      }
      expect(f.attempts).toHaveLength(2);
      expect(f.attempts[1]).toEqual(f.attempts[0]);
      expect(f.messages).toHaveLength(1);
      for (const part of [ask.text, ask.why, "Wait for me", "Ship", "Wait"])
        expect(f.messages[0]?.text).toContain(part);
      expect(f.messages[0]?.text).toContain(id);
      expect(f.messages[0]?.text).toContain(ref.id);
      for (const internal of [id, ref.id, here])
        expect(shown(f.messages[0]?.text)).not.toContain(internal);
    }).pipe(Effect.provide(database)),
);

it.effect.each([
  { means: ["release", "tell Ops"], line: "yes. Ship (release, tell Ops)" },
  {
    means: ["Says “6 January”.", "Fewer people ask."],
    line: "yes. Ship (Says “6 January”. Fewer people ask.)",
  },
  { means: ["Says “soon.”", "Costs more"], line: "yes. Ship (Says “soon.” Costs more)" },
  { means: ["Is it safe?", "Yes!", "Go"], line: "yes. Ship (Is it safe? Yes! Go)" },
  { means: ["About $5 (monthly)", "no refund"], line: "yes. Ship (About $5 (monthly), no refund)" },
])("joins an option's notes as $line", ({ means, line }) =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const [ship, wait] = ask.options;
      const { id } = yield* cards.ask({ ...ask, options: [{ ...ship!, means }, wait!] });
      yield* cards.answer({ cardId: id, answer: yes });
      expect(f.messages[0]?.text.split("\n")).toContain(line);
    }).pipe(Effect.provide(f.build()));
  }).pipe(Effect.provide(database)),
);

it.effect("tells Chief while the coordinator is unreachable and retries only its message", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.coordinator.off = true;
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const { id } = yield* cards.draft({
        from: "Build",
        workspaceId: null,
        short: "Ship",
        draft: { to: "Ops", text: "Ship today" },
        refs: [],
      });
      yield* Effect.result(cards.sendDraft({ cardId: id }));
      expect(f.messages).toHaveLength(1);
      expect(shown(f.messages[0]?.text)).toBe(
        "From Build · Ship\nShip today\nApproved by the person to send to Ops. Delivery is not confirmed.",
      );
      expect(f.sent).toEqual([]);
      const [pending] = yield* (yield* CoordinatorStore.CoordinatorStore).listRecords({
        kind: "chief-delivery",
        status: "pending",
        limit: -1,
      });
      expect(pending?.body).toEqual({
        text: f.messages[0]!.text,
        coordinator: "To Ops\nShip today",
        chiefSent: true,
        by: "person",
      });
    }).pipe(Effect.provide(f.build()));
    f.coordinator.off = false;
    yield* Services.ChiefCards.pipe(Effect.provide(f.build()));
    expect(f.messages).toHaveLength(1);
    expect(f.sent).toEqual(["To Ops\nShip today"]);
  }).pipe(Effect.provide(database)),
);

const tellsOps = {
  ...ask,
  options: ask.options.map((option) => ({ ...option, tells: { who: "Ops", text: "Ship today" } })),
};

it.effect(
  "refuses a press whose message has no coordinator to go to, and sends nothing later",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putSetting("coordinatorThreadId", null, at);
      yield* Effect.gen(function* () {
        const cards = yield* Services.ChiefCards;
        const draft = yield* cards.draft({
          from: "Build",
          workspaceId: null,
          short: "Ship",
          draft: { to: "Ops", text: "Ship today" },
          refs: [],
        });
        const question = yield* cards.ask({ ...tellsOps, otherwise: null, askAgainAt: at });
        for (const press of [
          cards.sendDraft({ cardId: draft.id }),
          cards.answer({ cardId: question.id, answer: yes }),
        ])
          expect(yield* Effect.flip(press)).toMatchObject({ reason: "no-coordinator" });
        for (const { id } of [draft, question])
          expect(yield* f.read(id)).toMatchObject({ status: "open", answer: null });
      }).pipe(Effect.provide(f.build()));
      yield* store.putSetting("coordinatorThreadId", ThreadId.make("replacement"), at);
      yield* Services.ChiefCards.pipe(Effect.provide(f.build()));
      expect(f.messages).toEqual([]);
      expect(f.sent).toEqual([]);
    }).pipe(Effect.provide(database)),
);

it.effect("retains Chief's answer key when only Chief's half needs another attempt", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const store = yield* CoordinatorStore.CoordinatorStore;
    f.chief.off = true;
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      yield* cards.ask(tellsOps);
      yield* cards.answerCoordinator({ ref, answer: yes });
    }).pipe(Effect.provide(f.build()));
    const [pending] = yield* store.listRecords({
      kind: "chief-delivery",
      status: "pending",
      limit: -1,
    });
    const key = `chief-answer:by-chief:${pending!.id}`;
    expect(pending!.body.by).toBe("chief");
    expect(f.attempts).toEqual([key]);
    f.chief.off = false;
    yield* Services.ChiefCards.pipe(Effect.provide(f.build()));
    expect(f.messages.map((message) => message.key)).toEqual([key]);
    expect(f.sent).toEqual(["To Ops\nShip today"]);
  }).pipe(Effect.provide(database)),
);

it.effect("tells Chief that an automatic answer's message had no coordinator to go to", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const store = yield* CoordinatorStore.CoordinatorStore;
    yield* store.putSetting("coordinatorThreadId", null, at);
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const { id } = yield* cards.ask(tellsOps);
      yield* TestClock.adjust("1 minute");
      expect(yield* f.read(id)).toMatchObject({ status: "acted", answer: { by: "time" } });
      expect(f.messages).toHaveLength(1);
      expect(shown(f.messages[0]?.text)).toContain("The message to Ops was not sent");
      expect(f.messages[0]?.key).toMatch(/^chief-answer:by-time:[^:]+$/);
    }).pipe(Effect.provide(f.build()));
    yield* store.putSetting("coordinatorThreadId", ThreadId.make("replacement"), at);
    yield* Services.ChiefCards.pipe(Effect.provide(f.build()));
    expect(f.messages).toHaveLength(1);
    expect(f.sent).toEqual([]);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "retries a rejected command with the same message and never repeats an accepted one",
  () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      const refused = CommandId.make("coordinator-wake:chief-answer:pending");
      const sent: MessageId[] = [];
      const commands: CommandId[] = [];
      const live = ChiefCards.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Services.WorkState, {
              read: () => Effect.succeed([]),
              changes: Stream.never,
            }),
            Layer.succeed(Services.ChiefDirectory, {
              here: Effect.succeed({
                thread: { id: ThreadId.make("current") } as OrchestrationV2ThreadShell,
                profile: null,
              }),
              find: Effect.succeed({ place: "here" as const }),
            }),
            WakeScheduler.deliveryLayer.pipe(
              Layer.provide(
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- replay a refused dispatch without starting a provider.
                Layer.mock(Threads.ThreadManagementService)({
                  dispatch: (command) =>
                    Effect.gen(function* () {
                      if (command.type !== "message.dispatch")
                        return yield* Effect.die("unexpected command");
                      commands.push(command.commandId);
                      if (command.commandId === refused)
                        return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                          commandId: refused,
                          commandType: command.type,
                          detail: "archived",
                        });
                      if (commands.indexOf(command.commandId) === commands.length - 1)
                        sent.push(command.messageId);
                      return { sequence: 1, storedEvents: [] };
                    }),
                }),
              ),
            ),
          ),
        ),
      );
      for (let i = 0; i < 2; i++) {
        yield* store.putRecord({
          kind: "chief-delivery",
          id: "pending",
          status: "pending",
          threadId: null,
          createdAt: at,
          updatedAt: at,
          body: { text: "Answer" },
        });
        yield* Services.ChiefCards.pipe(Effect.provide(live));
        expect(sent).toEqual(["chief-answer:pending"]);
        expect(Option.isNone(yield* store.getRecord("chief-delivery", "pending"))).toBe(true);
      }
    }).pipe(Effect.provide(database)),
);

it.effect("keeps the first device's answer and delivers its reminder and message once", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const { id } = yield* cards.ask({
        ...ask,
        options: [
          {
            key: "yes",
            label: "Ship",
            means: ["release"],
            remind: { at, title: "Check release" },
            tells: { who: "Ops", text: "Ship today" },
          },
          ...ask.options.slice(1),
        ],
      });
      const results = yield* Effect.all(
        [
          cards.answer({ cardId: id, answer: yes }),
          cards.answer({ cardId: id, answer: { ...yes, optionKey: "no" } }),
        ],
        { concurrency: 2 },
      );
      expect(results[0].answer).toMatchObject({ ...yes, by: "person" });
      expect(results[1]).toEqual(results[0]);
      expect(f.sent).toEqual(["To Ops\nShip today"]);
      expect(f.messages).toHaveLength(1);
      expect(yield* (yield* Services.ChiefRecords).comingUp.list).toMatchObject([
        { at, title: "Check release", cardId: id },
      ]);
      f.state.fingerprint = wrote;
      const reopened = yield* cards.changeAnswer({ cardId: id });
      expect(reopened).toMatchObject({ status: "open", answer: null });
      expect(f.messages[1]?.text).toContain("Previous answer by person · Ship\n");
      const changed = yield* cards.answer({ cardId: id, answer: { ...yes, optionKey: "no" } });
      expect(changed).toMatchObject({ status: "answered", answer: { optionKey: "no" } });
      expect(new Set(f.messages.map((m) => m.key)).size).toBe(3);
      f.state.ended = "merged";
      expect((yield* cards.changeAnswer({ cardId: id })).status).toBe("overtaken");
      expect(yield* cards.open).toEqual([]);
      expect(f.messages).toHaveLength(3);
    }).pipe(Effect.provide(f.build()));
  }).pipe(Effect.provide(database)),
);

it.effect(
  "acts at the deadline once, leaves irreversible cards open and refuses to undo them",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* Effect.gen(function* () {
        const cards = yield* Services.ChiefCards;
        const auto = yield* cards.ask(ask);
        const locked = yield* cards.ask({ ...irreversible, refs: [{ ...ref, id: "other" }] });
        yield* TestClock.adjust("1 minute");
        expect(yield* f.read(auto.id)).toMatchObject({
          status: "acted",
          answer: { by: "time", optionKey: "no", at },
        });
        expect(yield* f.read(locked.id)).toMatchObject({ status: "open", answer: null });
        yield* cards.answer({ cardId: locked.id, answer: yes });
        expect((yield* Effect.flip(cards.changeAnswer({ cardId: locked.id }))).detail).toBe(
          "This can't be undone.",
        );
        f.chief.off = true;
        yield* cards.changeAnswer({ cardId: auto.id });
        const [reopened] = yield* (yield* CoordinatorStore.CoordinatorStore).listRecords({
          kind: "chief-delivery",
          status: "pending",
          limit: -1,
        });
        expect(reopened!.body).not.toHaveProperty("by");
        f.chief.off = false;
        yield* TestClock.adjust("2 minutes");
        expect(f.messages.at(-1)?.key).toBe(`chief-answer:${reopened!.id}`);
        expect((yield* f.read(auto.id)).status).toBe("open");
      }).pipe(Effect.provide(f.build()));
    }).pipe(Effect.provide(database)),
);

it.effect("moves a deferred deadline, keeps a checked card and retires ended work", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const { id: cardId } = yield* cards.ask(ask);
      const until = "1970-01-01T01:00:00.000Z";
      const later = yield* cards.later({ cardId, until });
      expect(Date.parse(later.otherwise?.at ?? "")).toBeGreaterThan(Date.parse(until));
      yield* TestClock.adjust("1 minute");
      expect((yield* f.read(cardId)).status).toBe("later");
      yield* cards.bringBack({ cardId });
      const change = Effect.gen(function* () {
        const task = yield* Stream.runHead(cards.changes).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Queue.offer(f.changes, ref);
        return Option.getOrThrow(yield* Fiber.join(task));
      });
      f.state.fingerprint = wrote;
      expect(yield* change).toMatchObject({ status: "open", checking: true });
      expect(yield* cards.open).toHaveLength(1);
      // Past the first deadline: nothing answers a card while it is being checked.
      yield* TestClock.adjust("1 day");
      expect((yield* f.read(cardId)).answer).toBeNull();
      expect(f.messages[0]?.text).toContain("confirm");
      for (const ended of ["answered", "dropped", "merged"] as const) {
        f.state.ended = null;
        const next = ended === "answered" ? { id: cardId } : yield* cards.ask({ ...irreversible });
        f.state.ended = ended;
        expect(yield* change).toMatchObject({ id: next.id, status: "overtaken" });
        expect((yield* f.read(next.id)).answer).toBeNull();
      }
      f.state.ended = null;
      const last = yield* cards.ask(irreversible);
      f.state.known = false;
      f.state.ended = "closed";
      yield* Queue.offer(f.changes, ref);
      yield* TestClock.adjust("1 minute");
      expect((yield* f.read(last.id)).status).toBe("open");
    }).pipe(Effect.provide(f.build()));
  }).pipe(Effect.provide(database)),
);

it.effect("takes a press on a card being checked, and keeps its delivery while Chief is off", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.chief.off = true;
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const { id: cardId } = yield* cards.ask(ask);
      f.state.fingerprint = wrote;
      const answered = yield* cards.answer({ cardId, answer: yes });
      expect(answered).toMatchObject({ status: "answered", answer: { by: "person" } });
      expect(answered.checking).toBeUndefined();
      const [pending] = yield* f.pending;
      expect(pending?.body.by).toBe("person");
      expect(f.attempts).toEqual([`chief-answer:${pending?.id}`]);
    }).pipe(Effect.provide(f.build()));
  }).pipe(Effect.provide(database)),
);

it.effect("sends an agent wake when the person writes in the chat behind an open card", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      yield* cards.ask(ask);
      f.state.fingerprint = wrote;
      yield* Queue.offer(f.changes, ref);
      yield* Deferred.await(f.entered);
      expect(f.attempts[0]).toMatch(/^chief-answer:by-chief:[^:]+$/);
      const [pending] = yield* f.pending;
      expect(pending?.body.by).toBe("chief");
    }).pipe(Effect.provide(f.build(true)));
  }).pipe(Effect.provide(database)),
);

it.effect("refuses empty meanings, repeated work and a sixth open question", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      yield* Effect.flip(
        cards.ask({ ...ask, options: ask.options.map((o) => ({ ...o, means: [" "] })) }),
      );
      const pull = { kind: "pull-request", environmentId: ref.environmentId, id: "pr:1" } as const;
      yield* cards.ask({ ...ask, refs: [ref, pull] });
      yield* Effect.flip(cards.ask({ ...ask, refs: [ref] }));
      yield* Effect.flip(cards.ask({ ...ask, text: "Different wording", refs: [ref, pull] }));
      yield* cards.ask({ ...ask, text: "Another decision in the same chat" });
      const about = (id: string) => ({ ...ask, refs: [{ ...ref, id }] });
      for (let i = 3; i <= 5; i++) yield* cards.ask(about(`build-${i}`));
      expect((yield* Effect.flip(cards.ask(about("build-6")))).detail).toBe(
        "Five questions are already open. Withdraw one or decide it yourself.",
      );
      expect(yield* cards.open).toHaveLength(5);
    }).pipe(Effect.provide(f.build()));
  }).pipe(Effect.provide(database)),
);

it.effect("stores ready work where the chat lives and handles answers and drafts once", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    yield* projection.apply(
      threadCreatedEvent("ready", makeThread(f.threadId, yield* DateTime.now)),
    );
    const reports = ReadyToTry.layer.pipe(
      Layer.provide(ServerEnvironment.layer),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(ServerConfig.ServerConfig.layerTest("/repo", dir)),
    );
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const ready = yield* ReadyToTry.ReadyToTry;
      const { item } = yield* cards.readyToTry({
        threadId: f.threadId,
        name: "The new release",
        firstStep: "Open the app",
        how: "Run it",
        picture: "preview.png",
      });
      expect(item.picture).toBe("preview.png");
      const input = { threadId: f.threadId, works: true, text: "Looks good" };
      yield* cards.answerReady(input);
      yield* cards.answerReady(input);
      expect(yield* ready.list).toMatchObject([
        { threadId: f.threadId, doneAt: "1970-01-01T00:00:00.000Z" },
      ]);
      expect(f.messages).toHaveLength(1);
      expect(f.messages[0]?.text).toContain("It works");
      expect(f.messages[0]?.key).toMatch(/^chief-answer:[^:]+$/);
      const [report] = yield* (yield* CoordinatorStore.CoordinatorStore).listRecords({
        kind: "chief-delivery",
        status: "latest",
        limit: -1,
      });
      expect(report!.body).not.toHaveProperty("by");
      expect(f.messages[0]?.text).toContain("Looks good");
      yield* ready.undoDone(f.threadId);
      yield* cards.answerReady(input);
      expect((yield* ready.list)[0]?.doneAt).not.toBeNull();
      yield* ready.undoDone(f.threadId);
      const problem = { ...input, works: false, text: "Crashes" };
      yield* cards.answerReady(problem);
      yield* cards.answerReady(problem);
      yield* cards.answerReady({ ...problem, text: "Crashes on startup" });
      expect((yield* ready.list)[0]?.doneAt).toBeNull();
      yield* cards.answerReady(input);
      expect((yield* ready.list)[0]?.doneAt).not.toBeNull();
      expect(f.messages[0]?.text).toContain(f.threadId);
      expect(shown(f.messages[0]?.text)).toBe("The new release\nIt works\nLooks good");
      expect(f.messages.map(({ text }) => shown(text).split("\n").at(-1))).toEqual([
        "Looks good",
        "Looks good",
        "Crashes",
        "Crashes on startup",
        "Looks good",
      ]);
      expect(new Set(f.messages.map(({ key }) => key)).size).toBe(5);
      const { id: cardId } = yield* cards.draft({
        from: "Build",
        workspaceId: null,
        short: "Ship",
        draft: { to: "Ops", text: "Go ahead" },
        refs: [],
      });
      yield* cards.sendDraft({ cardId });
      yield* cards.sendDraft({ cardId });
      expect(f.sent).toEqual(["To Ops\nGo ahead"]);

      const there = EnvironmentId.make("work");
      const older = EnvironmentId.make("older");
      const untried = EnvironmentId.make("untried");
      const broken = EnvironmentId.make("broken");
      const sent: Array<readonly [EnvironmentId, boolean]> = [];
      const tried = { notTried: "needs your Mac" };
      const peer = Layer.succeed(PeerMcpClient.PeerMcpClient, {
        diagnose: () => Effect.die("unused"),
        call: (request) =>
          Effect.gen(function* () {
            expect(request.tool).toBe("chief_apply_ready");
            expect(request.limits).toEqual({
              runtimeMode: "full-access",
              interactionMode: "default",
            });
            sent.push([request.environmentId, Object.hasOwn(request.arguments as object, "tried")]);
            if (request.environmentId === broken) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Invalid parameters for tool 'chief_apply_ready': Missing key.",
              });
            }
            if (
              request.environmentId === untried &&
              Object.hasOwn(request.arguments as object, "tried")
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `Invalid parameters for tool 'chief_apply_ready': Unknown argument "tried". Accepted arguments: name.`,
              });
            }
            if (request.environmentId === older) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Tool 'chief_apply_ready' not found",
              });
            }
            expect([there, untried]).toContain(request.environmentId);
            expect(request.arguments).not.toHaveProperty("environmentId");
            const input = yield* decodeReady(request.arguments).pipe(Effect.orDie);
            const answer = yield* cards.applyReady(input).pipe(Effect.orDie);
            return yield* decodeAnswer(request.success, answer);
          }),
      });
      const localEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(here),
        getDescriptor: Effect.die("unused"),
      });
      const localReports = Layer.succeed(ReadyToTry.ReadyToTry, {
        ...ready,
        report: () => Effect.die("A linked mark must not be written on Chief's server."),
        list: Effect.succeed([]),
      });
      yield* Effect.gen(function* () {
        const localCards = yield* Services.ChiefCards;
        const localReady = yield* ReadyToTry.ReadyToTry;
        const mark = {
          threadId: f.threadId,
          name: "Export reports",
          firstStep: "Open Reports",
          how: "Choose Export.",
          picture: "reports.png",
        };
        yield* localCards.readyToTry({ ...mark, tried, environmentId: untried });
        yield* Effect.flip(localCards.readyToTry({ ...mark, tried, environmentId: broken }));
        expect(yield* ready.list).toMatchObject([{ ...mark, doneAt: null }]);
        const linked = yield* localCards.readyToTry({ ...mark, tried, environmentId: there });
        expect(sent).toEqual([
          [untried, true],
          [untried, false],
          [broken, true],
          [there, true],
        ]);
        expect(linked.item).toMatchObject({ ...mark, doneAt: null });
        expect(yield* ready.list).toMatchObject([{ ...mark, doneAt: null }]);
        expect(yield* localReady.list).toEqual([]);
        const error = yield* Effect.flip(localCards.readyToTry({ ...mark, environmentId: older }));
        expect(error.detail).toBe(
          "That computer needs the RuCode update before its work can be shown here.",
        );
      }).pipe(
        Effect.provide(
          Layer.fresh(f.build()).pipe(
            Layer.provideMerge(Layer.mergeAll(localReports, localEnvironment, peer)),
          ),
        ),
      );
    }).pipe(Effect.provide(f.build().pipe(Layer.provideMerge(reports))));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        database,
        ProcessRunner.layer,
        ProjectionStore.layer.pipe(
          Layer.provide(Sqlite.layerMemory),
          Layer.provide(NodeCrypto.layerDigest),
        ),
      ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
  ),
);

it.effect(
  "checks the work again before acting even if the event was missed or the server is offline",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* Effect.gen(function* () {
        const cards = yield* Services.ChiefCards;
        const { id } = yield* cards.ask(ask);
        f.state.known = false;
        yield* TestClock.adjust("1 minute");
        expect(yield* f.read(id)).toMatchObject({ status: "open", answer: null });
        f.state.known = true;
        f.state.ended = "closed";
        yield* TestClock.adjust("2 minutes");
        expect(yield* f.read(id)).toMatchObject({ status: "overtaken", answer: null });
        expect(f.messages).toEqual([]);
      }).pipe(Effect.provide(f.build()));
    }).pipe(Effect.provide(database)),
);

it.effect("refuses ready work that does not say who tried it, unless the rule is off", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const chiefThread = ThreadId.make("current");
    const helper = ThreadId.make("helper");
    for (const id of [f.threadId, chiefThread, helper])
      yield* projection.apply(threadCreatedEvent(id, makeThread(id, yield* DateTime.now)));
    const profile: { on: true; createdAt: string; maySettings: false; triedFirst?: boolean } = {
      on: true,
      createdAt: at,
      maySettings: false,
    };
    const directory = Layer.succeed(Services.ChiefDirectory, {
      here: Effect.sync(() => ({
        thread: { id: chiefThread } as OrchestrationV2ThreadShell,
        profile: { ...profile, notify: "never" as const },
      })),
      find: Effect.succeed({ place: "here" as const }),
    });
    const reports = ReadyToTry.layer.pipe(
      Layer.provide(ServerEnvironment.layer),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(ServerConfig.ServerConfig.layerTest("/repo", dir)),
    );
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const ready = yield* ReadyToTry.ReadyToTry;
      const entry = {
        threadId: f.threadId,
        name: "Export reports",
        firstStep: "Open Reports",
        how: "Choose Export.",
        picture: "reports.png",
      };
      const tried = {
        threadId: helper,
        product: "rucode",
        version: packageJson.version,
        picture: "end.png",
      };
      const refused = (input: Parameters<typeof cards.readyToTry>[0]) =>
        Effect.map(Effect.flip(cards.readyToTry(input)), ({ detail }) => detail);
      expect(yield* refused(entry)).toBe(
        "Have a fresh helper follow the same steps in the installed app, changing nothing of the person's (use a test chat); send tried if they worked, or tried.notTried saying why it can't.",
      );
      const notTheHelper =
        "tried.threadId must be the helper's chat, not yours or the one that built this.";
      for (const threadId of [f.threadId, chiefThread]) {
        expect(yield* refused({ ...entry, tried: { ...tried, threadId } })).toBe(notTheHelper);
      }
      expect(
        yield* refused({ ...entry, tried: { ...tried, threadId: ThreadId.make("nobody") } }),
      ).toBe("No chat has that tried.threadId.");
      const older = { ...entry, tried: { ...tried, version: "v0.0.0" } };
      expect(yield* refused(older)).toBe(
        `tried.version is 0.0.0, but ${packageJson.version} is installed on this computer: try it there again, or send tried.notTried.`,
      );
      // A linked computer's version cannot be read from here, so the report goes on to it.
      expect(yield* refused({ ...older, environmentId: EnvironmentId.make("work") })).not.toContain(
        "is installed",
      );
      expect(yield* ready.list).toEqual([]);

      yield* cards.readyToTry({
        ...entry,
        tried: { ...tried, product: "the iPhone app", version: "7" },
      });
      yield* cards.readyToTry({ ...entry, tried: { ...tried, version: `v${tried.version}` } });
      yield* cards.readyToTry({ ...entry, tried });
      expect(yield* ready.list).toMatchObject([{ tried }]);
      yield* cards.readyToTry({ ...entry, tried: { notTried: "needs your Mac" } });
      expect(yield* ready.list).toMatchObject([{ tried: { notTried: "needs your Mac" } }]);
      profile.triedFirst = false;
      yield* cards.readyToTry(entry);
      expect((yield* ready.list).map(({ tried }) => tried)).toEqual([undefined]);
    }).pipe(Effect.provide(f.build().pipe(Layer.provideMerge(reports), Layer.provide(directory))));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        database,
        ProcessRunner.layer,
        ProjectionStore.layer.pipe(
          Layer.provide(Sqlite.layerMemory),
          Layer.provide(NodeCrypto.layerDigest),
        ),
      ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
  ),
);

it.effect("accepts ready work that says why nobody tried it while Chief cannot be read", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const directory = Layer.succeed(Services.ChiefDirectory, {
      here: Effect.fail(new ChiefError({ reason: "off", detail: "Unreadable." })),
      find: Effect.succeed({ place: "here" as const }),
    });
    const reports = Layer.succeed(ReadyToTry.ReadyToTry, {
      ...(yield* ReadyToTry.ReadyToTry),
      report: () => Effect.void,
      list: Effect.succeed([
        {
          threadId: f.threadId,
          reportedAt: "1970-01-01T00:00:00.000Z",
          doneAt: null,
          agedOutAt: null,
        } as ReadyToTry.StoredReady,
      ]),
    });
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      yield* cards.readyToTry({
        threadId: f.threadId,
        name: "The new release",
        firstStep: "Open the app",
        how: "Run it",
        picture: "preview.png",
        tried: { notTried: "needs your Mac" },
      });
    }).pipe(Effect.provide(f.build().pipe(Layer.provideMerge(reports), Layer.provide(directory))));
  }).pipe(Effect.provide(database)),
);

it.effect("titles ready work by its name when the chat cannot be found", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const entry = {
      threadId: f.threadId,
      reportedAt: "1970-01-01T00:00:00.000Z",
      doneAt: null,
      agedOutAt: null,
    } as ReadyToTry.StoredReady;
    const reports = Layer.succeed(ReadyToTry.ReadyToTry, {
      report: () => Effect.void,
      withdraw: () => Effect.void,
      markDone: () => Effect.void,
      undoDone: () => Effect.void,
      list: Effect.succeed([entry]),
      triedMarks: () => Effect.succeed(new Map()),
      installedVersion: () => Effect.succeed(null),
      changes: Stream.empty,
    });
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const { item } = yield* cards.readyToTry({
        threadId: f.threadId,
        name: "The new release",
        firstStep: "Open the app",
        how: "Run it",
        picture: "preview.png",
      });
      expect(item.threadTitle).toBe("The new release");
    }).pipe(Effect.provide(f.build().pipe(Layer.provideMerge(reports))));
  }).pipe(Effect.provide(database)),
);

it.effect("keeps what a question sets off once answered, and reads a card saved without it", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* Effect.gen(function* () {
      const cards = yield* Services.ChiefCards;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const marked = yield* cards.ask({ ...ask, touches: ["money"] });
      yield* cards.answer({ cardId: marked.id, answer: yes });
      expect((yield* f.read(marked.id)).touches).toEqual(["money"]);

      const older = yield* cards.ask({ ...ask, refs: [{ ...ref, id: "older" }] });
      const row = Option.getOrThrow(yield* store.getRecord("chief-card", older.id));
      const { touches: _, ...unmarked } = row.body;
      yield* store.putRecord({ ...row, body: unmarked });
      const answered = yield* cards.answer({ cardId: older.id, answer: yes });
      expect(answered).toMatchObject({ status: "answered" });
      expect(answered.touches).toBeUndefined();
    }).pipe(Effect.provide(f.build()));
  }).pipe(Effect.provide(database)),
);
