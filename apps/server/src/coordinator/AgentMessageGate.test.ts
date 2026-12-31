import { assert, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WakeItem } from "@t3tools/contracts/coordinator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Gate from "./AgentMessageGate.ts";
import { CoordinatorRegistry } from "./CoordinatorRegistry.ts";
import { WakeRules } from "./WakeRules.ts";
import { WakeScheduler } from "./WakeScheduler.ts";

const target = ThreadId.make("thread:coordinator");
const sender = ThreadId.make("thread:agent");
const message = {
  threadId: target,
  messageId: MessageId.make("message:agent"),
  createdBy: "agent",
  linked: false,
  mode: "auto",
  senderCoordinates: false,
  startsNewTurn: false,
  selfRefresh: false,
  senderThreadId: sender,
  senderTitle: "Build",
  environmentLabel: "local",
  text: "x".repeat(4001),
} as const;

it.effect(
  "batches agent and linked messages only while installed, passing through people, fresh sessions and other targets",
  () =>
    Effect.gen(function* () {
      const gate = yield* Gate.AgentMessageGate;
      const items: WakeItem[] = [];
      const install = Gate.layerInstall.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(CoordinatorRegistry)({ coordinatorThreadId: Effect.succeed(target) }),
            Layer.mock(WakeRules)({
              agentMessage: (item, messageId) =>
                Effect.sync(() => {
                  assert.equal(messageId, message.messageId);
                  items.push(item);
                }),
            }),
            Layer.mock(WakeScheduler)({
              nextBatchAt: Effect.succeed("2026-12-13T11:09:00.000Z"),
            }),
          ),
        ),
      );
      assert.isNull(yield* gate.batch(message));
      const chief: Gate.ChiefGate = {
        mark: () => Effect.void,
        ride: () => Effect.succeed([]),
        offer: (send) => Effect.succeed(send.threadId === sender ? { note: "Held" } : null),
      };
      yield* Effect.gen(function* () {
        yield* Layer.build(install);
        gate.chief = chief;
        assert.isNull(yield* gate.chief.offer(message, Effect.succeed("no")));
        assert.isNull(yield* gate.batch({ ...message, createdBy: "user" }));
        assert.isNull(yield* gate.batch({ ...message, selfRefresh: true }));
        assert.isNull(yield* gate.batch({ ...message, threadId: sender }));
        assert.isNull(yield* gate.batch({ ...message, senderCoordinates: true, mode: "steer" }));
        assert.isNull(yield* gate.batch({ ...message, senderChief: true, mode: "steer" }));
        assert.isTrue(yield* gate.coordinates(target));
        assert.isFalse(yield* gate.coordinates(sender));
        assert.equal(
          yield* gate.batch(message),
          "Queued for the coordinator's next wake (about 11:09Z). For a blocking question use coordinator_report_status with a question. Routine messages need no mode.",
        );
        yield* gate.batch({
          ...message,
          createdBy: "user",
          linked: true,
          environmentLabel: "work",
          text: "linked",
        });
        // Only a coordinator's or Chief's steer of the running turn interrupts; the rest still wait.
        for (const held of [
          { senderCoordinates: true, mode: "queue" },
          { senderCoordinates: true, mode: "restart" },
          { senderCoordinates: true, mode: "steer", startsNewTurn: true },
          { senderCoordinates: false, mode: "steer" },
          { senderCoordinates: false, mode: "restart" },
          { senderChief: true, mode: "auto" },
          { senderChief: true, mode: "queue" },
          { senderChief: true, mode: "restart" },
          { senderChief: true, mode: "steer", startsNewTurn: true },
        ] as const)
          assert.isNotNull(yield* gate.batch({ ...message, ...held }));
      }).pipe(Effect.scoped);
      assert.isNull(yield* gate.batch(message));
      assert.isFalse(yield* gate.coordinates(target));
      assert.strictEqual(gate.chief, chief);
      assert.deepEqual(
        yield* gate.chief!.offer({ ...message, threadId: sender }, Effect.succeed("no")),
        { note: "Held" },
      );
      assert.lengthOf(items, 11);
      assert.equal(items[0]?.ruleId, "agent-message");
      assert.equal(items[0]?.message?.text, "x".repeat(4000));
      assert.notInclude(items[0]!.fact.text, "xxx");
      assert.deepEqual(items[1]?.message, {
        senderThreadId: sender,
        senderTitle: "Build",
        environmentLabel: "work",
        text: "linked",
      });
    }).pipe(
      Effect.provideService(Gate.AgentMessageGate, {
        batch: () => Effect.succeed(null),
        coordinates: () => Effect.succeed(false),
      }),
    ),
);
