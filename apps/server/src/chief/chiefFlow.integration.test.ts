import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChiefReceiveAnswerParameters,
  ChiefReceiveQuestionParameters,
  ChiefWorkStateParameters,
  EnvironmentId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { CoordinatorCalls } from "../coordinator/CoordinatorCalls.ts";
import { CoordinatorDirectory } from "../coordinator/CoordinatorDirectory.ts";
import { decodeAnswer } from "../coordinator/CoordinatorGrant.testkit.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Questions from "../questions/chiefQuestions.ts";
import * as Cards from "./ChiefCards.ts";
import * as Directory from "./ChiefDirectory.ts";
import * as Records from "./ChiefRecords.ts";
import * as Chief from "./ChiefService.ts";
import * as Work from "./WorkState.ts";
import { chief, coordinator, server } from "./chiefFlow.testkit.ts";
import { ChiefCards, WorkState } from "./services.ts";

const desk = EnvironmentId.make("desk");
const box = EnvironmentId.make("box");
const at = "2026-12-01T00:00:00.000Z";
const question = "Ship today?";
const decodeQuestion = Schema.decodeUnknownEffect(ChiefReceiveQuestionParameters);
const decodeWork = Schema.decodeUnknownEffect(ChiefWorkStateParameters);
const decodeReply = Schema.decodeUnknownEffect(ChiefReceiveAnswerParameters);
const readQuestion = Schema.decodeEffect(Schema.fromJsonString(ChiefReceiveQuestionParameters));

const services = (local: ReturnType<typeof server>, call: PeerMcpClient["Service"]["call"]) =>
  Chief.layer.pipe(
    Layer.provideMerge(Cards.layer),
    Layer.provideMerge(Layer.mergeAll(Records.layer, Directory.layer, Work.layer)),
    Layer.provideMerge(
      Layer.merge(
        Layer.succeed(PeerMcpClient, { call, diagnose: () => Effect.die("unexpected probe") }),
        Layer.succeed(CoordinatorDirectory, {
          chiefs: Effect.succeed([{ environmentId: desk, createdAt: at }]),
          peers: Effect.succeed([]),
          resolveFor: () => Effect.succeed({ kind: "none", unreachable: [] }),
        }),
      ),
    ),
    Layer.provideMerge(local.layer),
  );

const router = Questions.make.pipe(
  Effect.map((result) => {
    if (!result) throw new Error("Missing Chief question router");
    return result;
  }),
);

it.effect(
  "returns one linked answer after Chief restarts and the first acknowledgement is lost",
  () =>
    Effect.gen(function* () {
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const db = (yield* Path.Path).join(cwd, "chief.sqlite");
      const remote = server(cwd, box);
      let receive: Effect.Success<typeof router>["receiveQuestion"];
      const context = yield* Layer.build(
        services(remote, (request) =>
          Effect.gen(function* () {
            expect([request.environmentId, request.tool]).toEqual([desk, "chief_receive_question"]);
            yield* decodeQuestion(request.arguments).pipe(Effect.flatMap(receive), Effect.orDie);
            return yield* decodeAnswer(request.success, {});
          }),
        ),
      );
      const origin = yield* Effect.gen(function* () {
        yield* remote.create(coordinator);
        return {
          calls: yield* CoordinatorCalls,
          questions: yield* router,
          work: yield* WorkState,
          threads: yield* OrchestratorV2,
        };
      }).pipe(Effect.provideContext(context));

      let replies = 0;
      const link: PeerMcpClient["Service"]["call"] = (request) =>
        Effect.gen(function* () {
          expect(request.environmentId).toBe(box);
          if (request.tool === "chief_work_state") {
            const { ref } = yield* decodeWork(request.arguments).pipe(Effect.orDie);
            const [state] = yield* origin.work.read([ref]).pipe(Effect.orDie);
            return yield* decodeAnswer(request.success, { fingerprint: state!.fingerprint });
          }
          expect(request.tool).toBe("chief_receive_answer");
          const input = yield* decodeReply(request.arguments).pipe(Effect.orDie);
          const answer = yield* origin.questions.resolve(input, desk).pipe(Effect.orDie);
          if (++replies === 1)
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "acknowledgement lost",
            });
          return yield* decodeAnswer(request.success, { answer });
        });

      const local = server(cwd, desk, db);
      yield* Effect.gen(function* () {
        yield* local.create(chief);
        receive = (yield* router).receiveQuestion;
        const source = { kind: "repo" as const, ref: "notes", label: "notes" };
        const { call } = yield* origin.calls.raise(
          { kind: "thread", threadId: coordinator },
          {
            class: "direction",
            threadId: null,
            question,
            outsideGrantReason: "Timing needs a decision.",
            options: [
              { key: "ship", label: "Ship now" },
              { key: "wait", label: "Wait for review" },
            ],
            recommended: "wait",
            why: [
              { text: "Reviews are open.", source },
              { text: "There is time.", source },
            ],
            rejected: [{ option: "ship", text: "No reviews yet." }],
            reverse: { reversible: true, how: "Revert", cost: "One commit", undoEstimate: null },
            evidence: [],
            evidenceNote: "none",
            comparison: null,
            dispatchDecision: null,
          },
        );
        expect(call.waitsForChief).toBe(true);
        yield* origin.questions.sync([], [call]);
        const { turn } = yield* local.turn(chief);
        const { ref, options, ...input } = yield* readQuestion(turn.message.text);
        expect(ref).toEqual({ kind: "coordinator-call", environmentId: box, id: call.id });
        expect(input.text).toBe(question);
        expect((yield* (yield* OrchestratorV2).getThreadProjection(chief)).runs).toHaveLength(1);
        const cards = yield* ChiefCards;
        const card = yield* cards.ask({
          ...input,
          short: "Release",
          refs: [ref],
          workspaceId: null,
          options: options.map((option) => ({
            ...option,
            tells: { who: "Coordinator", text: option.label },
          })),
          otherwise: null,
          askAgainAt: "2027-01-01T00:00:00.000Z",
          always: null,
        });
        yield* cards.answer({
          cardId: card.id,
          answer: { kind: "option", optionKey: "wait", text: null },
        });
        expect((yield* origin.threads.getThreadProjection(coordinator)).runs).toHaveLength(0);
      }).pipe(Effect.provide(services(local, link)));

      yield* Effect.gen(function* () {
        const restarted = yield* router;
        yield* restarted.deliverReplies;
        yield* restarted.deliverReplies;
        expect(replies).toBe(2);
        expect(
          yield* (yield* Store.CoordinatorStore).listRecords({ kind: "question-reply", limit: -1 }),
        ).toEqual([]);
      }).pipe(Effect.provide(services(server(cwd, desk, db), link)));
      const { turn } = yield* remote.turn(coordinator).pipe(Effect.provideContext(context));
      expect(turn.message.text).toContain("Wait for review");
      expect((yield* origin.threads.getThreadProjection(coordinator)).runs).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "reads pre-Chief coordinators and keeps old record queries usable after a Chief write",
  () =>
    Effect.gen(function* () {
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const database = Sqlite.layerFromPath((yield* Path.Path).join(cwd, "legacy.sqlite"));
      const profile = {
        name: "Local",
        scope: { patterns: [], unmatched: true },
        providerInstanceId: "work",
        model: "model-a",
        dailyBudgetUsd: 10,
        createdAt: at,
      };
      const linked = ["Build", "Docs"].map((coordinatorName) => ({
        environmentId: coordinatorName.toLowerCase(),
        coordinatorName,
        matchedBy: "scope",
        createdAt: at,
        releasedAt: null,
      }));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO coordinator_kv VALUES ('setting:coordinatorProfile',${JSON.stringify(profile)},${at})`;
        for (const entry of linked) {
          yield* sql`INSERT INTO coordinator_records VALUES ('remote-oversight',${entry.environmentId},NULL,${entry.environmentId},${at},${at},${JSON.stringify(entry)})`;
        }
      }).pipe(Effect.provide(database));
      yield* Effect.gen(function* () {
        const store = yield* Store.CoordinatorStore;
        expect(Option.getOrThrow(yield* store.getSetting("coordinatorProfile"))).toEqual(profile);
        const rows = yield* store.listRecords({ kind: "remote-oversight", limit: -1 });
        expect(
          rows
            .map((row) => row.body)
            .toSorted((a, b) => a.coordinatorName.localeCompare(b.coordinatorName)),
        ).toEqual(linked);
        yield* store.putRecord({
          kind: "chief-delivery",
          id: "pending",
          threadId: null,
          status: "pending",
          createdAt: at,
          updatedAt: at,
          body: { text: "Review completed" },
        });
        const oldKinds = [
          "call",
          "standing-order",
          "grant-entry",
          "grant-use",
          "watch",
          "creation",
          "wake",
          "rule-fire",
          "rule-state",
          "flag-overlay",
          "dead-letter",
          "remote-oversight",
          "remote-thread",
        ] as const;
        const visible = yield* Effect.forEach(oldKinds, (kind) =>
          store.listRecords({ kind, limit: -1 }),
        );
        expect(visible.flat()).toEqual(rows);
      }).pipe(Effect.provide(Store.layer.pipe(Layer.provide(database))));
    }).pipe(Effect.provide(NodeServices.layer)),
);
