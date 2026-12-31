import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorProfile, CoordinatorSnapshot } from "@t3tools/contracts/coordinator";
import { describe, expect, it } from "vite-plus/test";

import type { CoordinatorFeed } from "../coordinator/coordinatorView.logic";
import { coordinatorHomes } from "./coordinatorHomes.logic";

const personal = EnvironmentId.make("personal");
const work = EnvironmentId.make("work");
const threadId = ThreadId.make("coordinator-thread");
const personalProfile: CoordinatorProfile = {
  name: "Personal",
  scope: { patterns: [], unmatched: true },
  providerInstanceId: "codex",
  model: "gpt-6",
  dailyBudgetUsd: 10,
  createdAt: "2026-12-14T13:47:00.000Z",
};
const workProfile = { ...personalProfile, name: "Work" };
const receivedAt = new Date("2026-12-14T13:48:00.000Z");

function snapshot(
  coordinatorThreadId: ThreadId | null,
  profile?: CoordinatorProfile,
  kind: "live" | "lost" = "live",
): CoordinatorFeed {
  return {
    kind,
    snapshot: { coordinatorThreadId, profile } as CoordinatorSnapshot,
    receivedAt,
  };
}

describe("coordinator homes", () => {
  it("keeps both profiles in environment order even when the backing IDs match", () => {
    expect(
      coordinatorHomes([
        { environmentId: work, feed: snapshot(threadId, workProfile) },
        { environmentId: personal, feed: snapshot(threadId, personalProfile) },
      ]),
    ).toEqual([
      { environmentId: work, threadId, profile: workProfile, feedKind: "live" },
      { environmentId: personal, threadId, profile: personalProfile, feedKind: "live" },
    ]);
  });

  it("clears a remembered home when the live feed no longer names a coordinator", () => {
    expect(
      coordinatorHomes([
        {
          environmentId: personal,
          feed: snapshot(null),
          remembered: { threadId, profile: personalProfile },
        },
      ]),
    ).toEqual([]);
  });

  it("keeps the remembered thread and profile only for the loading environment", () => {
    expect(
      coordinatorHomes([
        { environmentId: work, feed: { kind: "loading" } },
        {
          environmentId: personal,
          feed: { kind: "loading" },
          remembered: { threadId, profile: personalProfile },
        },
      ]),
    ).toEqual([
      { environmentId: personal, threadId, profile: personalProfile, feedKind: "loading" },
    ]);
  });

  it("keeps a lost home, including a legacy home with no profile", () => {
    expect(
      coordinatorHomes([{ environmentId: work, feed: snapshot(threadId, undefined, "lost") }]),
    ).toEqual([{ environmentId: work, threadId, profile: null, feedKind: "lost" }]);
  });

  it.each([
    { kind: "failed", detail: "socket refused", retry: () => {} },
    { kind: "unavailable", reason: "no-permission" },
  ] as const)("omits a remembered row when the feed is $kind", (feed) => {
    expect(
      coordinatorHomes([
        { environmentId: work, feed, remembered: { threadId, profile: workProfile } },
      ]),
    ).toEqual([]);
  });
});
