import { assert, it } from "@effect/vitest";
import { MessageId, ThreadId, type WakeItem } from "@t3tools/contracts";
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
  freshContext: false,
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
                  return true;
                }),
            }),
            Layer.mock(WakeScheduler)({
              nextBatchAt: Effect.succeed("2026-12-13T11:09:00.000Z"),
            }),
          ),
        ),
      );
      assert.isNull(yield* gate.batch(message));
      yield* Effect.gen(function* () {
        yield* Layer.build(install);
        assert.isNull(yield* gate.batch({ ...message, createdBy: "user" }));
        assert.isNull(yield* gate.batch({ ...message, freshContext: true }));
        assert.isNull(yield* gate.batch({ ...message, threadId: sender }));
        assert.equal(
          yield* gate.batch(message),
          "Queued for the coordinator's next wake (about 11:09Z). For a blocking question use coordinator_report_status with a question.",
        );
        yield* gate.batch({
          ...message,
          createdBy: "user",
          linked: true,
          environmentLabel: "work",
          text: "linked",
        });
      }).pipe(Effect.scoped);
      assert.isNull(yield* gate.batch(message));
      assert.lengthOf(items, 2);
      assert.equal(items[0]?.ruleId, "agent-message");
      assert.equal(items[0]?.message?.text, "x".repeat(4000));
      assert.notInclude(items[0]!.fact.text, "xxx");
      assert.deepEqual(items[1]?.message, {
        senderThreadId: sender,
        senderTitle: "Build",
        environmentLabel: "work",
        text: "linked",
      });
    }).pipe(Effect.provideService(Gate.AgentMessageGate, { batch: () => Effect.succeed(null) })),
);
