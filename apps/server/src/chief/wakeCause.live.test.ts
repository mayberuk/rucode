import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as Directory from "../coordinator/CoordinatorDirectory.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { CoordinatorStore } from "../persistence/CoordinatorStore.ts";
import * as Events from "../persistence/OrchestrationEventStore.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as Cards from "./ChiefCards.ts";
import * as ChiefLive from "./ChiefLive.ts";
import * as ChiefTurn from "./ChiefTurn.ts";
import { chief, server, until } from "./chiefFlow.testkit.ts";
import { ChiefCards } from "./services.ts";
import { readWakeOrigin } from "./wakeCause.ts";

const desk = EnvironmentId.make("desk");
const question = {
  from: "Coordinator",
  text: "Ship today?",
  why: "The checks passed.",
  options: [
    { key: "ship", label: "Ship", means: ["release"] },
    { key: "wait", label: "Wait", means: ["hold"] },
  ],
  irreversible: false,
};
const answer = { kind: "option", optionKey: "ship", text: null } as const;

for (const route of ["direct", "tell"] as const) {
  it.effect.each([
    { by: "person", key: "chief-answer:", cause: "person", ownAct: true },
    { by: "time", key: "chief-answer:by-time:", cause: "agent", ownAct: false },
    { by: "chief", key: "chief-answer:by-chief:", cause: "agent", ownAct: false },
  ])(`reads the started turn after a $by answer via ${route}`, ({ by, key, cause, ownAct }) =>
    Effect.gen(function* () {
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const local = server(cwd, desk, (yield* Path.Path).join(cwd, "chief.sqlite"));
      const live = ChiefLive.layerChief.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Directory.layer,
            DocumentText.layer,
            Events.layer,
            ChiefTurn.toolGateLayer,
            Layer.succeed(ServerEnvironmentIdentity, { getEnvironmentId: Effect.succeed(desk) }),
          ),
        ),
        Layer.provideMerge(local.layer),
      );
      yield* Effect.gen(function* () {
        yield* local.create(chief);
        const cards = yield* ChiefCards;
        if (by === "chief") {
          const ref = { kind: "coordinator-call", environmentId: desk, id: "call_ship" } as const;
          yield* cards.receiveQuestion({ ...question, ref });
          yield* cards.answerCoordinator({ ref, answer });
        } else {
          const card = yield* cards.ask({
            ...question,
            short: "Release",
            workspaceId: null,
            refs: [{ kind: "thread", environmentId: desk, id: chief }],
            otherwise: { optionKey: "wait", at: "1970-01-01T00:01:00.000Z" },
            askAgainAt: null,
            always: null,
            touches: [],
          });
          if (by === "time") yield* TestClock.adjust("1 minute");
          else yield* cards.answer({ cardId: card.id, answer });
        }
        yield* until((event) => event.type === "run.created" && event.threadId === chief);
        const { turn } = yield* local.turn(chief);
        const threads = yield* ThreadManagementService;
        const store = yield* CoordinatorStore;
        const { runs } = yield* threads.getThreadRecords(chief, ["runs"], { runIds: [turn.runId] });
        const run = runs[0]!;
        const prefix = route === "direct" ? "" : "chief-tell:chief:";
        expect(run.userMessageId).toMatch(new RegExp(`^${prefix}${key}[^:]+$`));
        expect(yield* readWakeOrigin({ threads, store }, run)).toEqual({
          cause,
          ownAct,
          typed: false,
          tellKey: run.userMessageId.slice(prefix.length),
        });
      }).pipe(
        Effect.provide(
          route === "direct" ? live : Layer.fresh(Cards.layer).pipe(Layer.provideMerge(live)),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}
