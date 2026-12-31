import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  lastQueuePosition,
  queuedRunsInDeliveryOrder,
  rekeyRunsAfterSteer,
  steerQueuePosition,
} from "./QueuedRunOrder.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const delegatedCompletion = {
  generation: 1,
  parentRunId: "run:parent",
  taskIds: ["task:child"],
};
const notification = {
  source: { kind: "background_task" },
  outcome: "updated",
  summary: "Background activity updated",
};

describe("queued run delivery order", () => {
  it.each([
    ["completions", { delegatedCompletion }],
    ["wake notifications", { notification }],
  ])("delivers %s and queued messages in request order, keeping manual queue order", (_, kind) => {
    const projection = {
      messages: [
        { id: "message:old" },
        { id: "message:moved" },
        { id: "message:earlier-automatic", ...kind },
        { id: "message:later-automatic", ...kind },
      ],
      runs: [
        {
          id: "run:old",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:old",
        },
        {
          id: "run:moved",
          ordinal: 4,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
        {
          id: "run:earlier-automatic",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("09:59:00"),
          status: "queued",
          userMessageId: "message:earlier-automatic",
        },
        {
          id: "run:later-automatic",
          ordinal: 5,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:later-automatic",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:earlier-automatic",
      "run:moved",
      "run:old",
      "run:later-automatic",
    ]);
  });

  it("keeps manual queue order for queued messages when history holds automatic ones", () => {
    const projection = {
      messages: [
        { id: "message:delivered-wake", notification },
        { id: "message:first" },
        { id: "message:moved" },
      ],
      runs: [
        {
          id: "run:delivered-wake",
          ordinal: 1,
          requestedAt: at("09:00:00"),
          status: "completed",
          userMessageId: "message:delivered-wake",
        },
        {
          id: "run:first",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:first",
        },
        {
          id: "run:moved",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:moved",
      "run:first",
    ]);
  });

  it("keeps request order for a wake saved behind a later completion", () => {
    // Positions an older server saved after moving the message to the end of the queue: it put
    // completions first and counted the wake as a message.
    const projection = {
      messages: [
        { id: "message:wake", notification },
        { id: "message:user" },
        { id: "message:completion", delegatedCompletion },
      ],
      runs: [
        {
          id: "run:wake",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:wake",
        },
        {
          id: "run:user",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:user",
        },
        {
          id: "run:completion",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:completion",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:wake",
      "run:user",
      "run:completion",
    ]);
  });

  it.each([
    ["backgroundWork", ["run:wake", "run:user", "run:monitor"]],
    ["pinnedLimit", ["run:user", "run:monitor", "run:wake"]],
  ])("orders a later provider wake around a message waiting for %s", (reason, expected) => {
    const run = (name: string, ordinal: number, accountWait?: object) => ({
      id: `run:${name}`,
      ordinal,
      requestedAt: at(`10:0${ordinal}:00`),
      status: "queued",
      userMessageId: `message:${name}`,
      accountWait,
    });
    const projection = {
      messages: [
        { id: "message:user", createdBy: "user", creationSource: "web" },
        { id: "message:monitor", createdBy: "agent", creationSource: "server", notification },
        { id: "message:wake", createdBy: "agent", creationSource: "provider", notification },
      ],
      runs: [run("user", 1, { reason }), run("monitor", 2), run("wake", 3)],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map(({ id }) => id)).toEqual(expected);
  });

  it("keeps a requeued wake ahead of the later wakes it was placed before", () => {
    const projection = {
      messages: [
        { id: "message:requeued", notification },
        { id: "message:waiting", notification },
      ],
      runs: [
        {
          id: "run:waiting",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:waiting",
        },
        {
          id: "run:requeued",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:05:00"),
          status: "queued",
          userMessageId: "message:requeued",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:requeued",
      "run:waiting",
    ]);
  });

  it.each([
    ["numbered from 1", 1, 2, 3, ["before", "steer", "moved up", "after"]],
    ["never numbered", null, null, null, ["before", "steer", "after", "moved up"]],
    [
      "keyed since the update",
      lastQueuePosition(2),
      lastQueuePosition(3) - 1,
      lastQueuePosition(3),
      ["before", "steer", "moved up", "after"],
    ],
  ])(
    "puts a returning steer between the messages sent before and after it when those are %s",
    (_, before, movedUp, after, expected) => {
      const queued = (id: string, ordinal: number, queuePosition: number | null) => ({
        id,
        ordinal,
        queuePosition,
        requestedAt: at("10:00:00"),
        status: "queued",
        userMessageId: id,
      });
      // The steer went out after run 2 was queued, and runs 3 and 4 were queued after it.
      const runs = [
        queued("before", 2, before),
        queued("after", 3, after),
        queued("moved up", 4, movedUp),
      ] as never as Parameters<typeof rekeyRunsAfterSteer>[0];
      const steer = queued("steer", 5, steerQueuePosition(2, 1_000_100)) as never;
      const rekeyed = new Map(rekeyRunsAfterSteer(runs, 2).map((run) => [run.id, run]));
      expect(
        queuedRunsInDeliveryOrder({
          messages: [],
          runs: [...runs.map((run) => rekeyed.get(run.id) ?? run), steer],
        }).map((run) => run.id),
      ).toEqual(expected);
    },
  );
});
