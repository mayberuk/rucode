import { IsoDateTime, ThreadId, type OverseenLink } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  autoLink,
  dispatchCommandReason,
  lineageReason,
  type OverseeCandidate,
  type OverseeState,
} from "./autoOversee.ts";

const coordinator = ThreadId.make("thread:coordinator");
const child = ThreadId.make("thread:child");
const other = ThreadId.make("thread:other");
const NOW = IsoDateTime.make("2026-12-13T10:00:00.000Z");
const SINCE = IsoDateTime.make("2026-12-13T08:00:00.000Z");

const link = (threadId: ThreadId, overrides: Partial<OverseenLink> = {}): OverseenLink => ({
  threadId,
  overseerThreadId: coordinator,
  reason: "launched-by-coordinator",
  createdAt: IsoDateTime.make("2026-12-13T09:00:00.000Z"),
  createdBy: "auto",
  releasedAt: null,
  ...overrides,
});

const state = (
  links: ReadonlyArray<OverseenLink> = [],
  coordinatorThreadId: ThreadId | null = coordinator,
  coordinatorSince: IsoDateTime | null = SINCE,
): OverseeState => ({
  coordinatorThreadId,
  coordinatorSince,
  linkOf: (threadId) => links.find((entry) => entry.threadId === threadId),
});

const candidate = (overrides: Partial<OverseeCandidate> = {}): OverseeCandidate => ({
  threadId: child,
  parentThreadId: null,
  relationshipToParent: null,
  delegatedFromThreadId: null,
  createdBy: "agent",
  createdAt: NOW,
  ...overrides,
});

describe("dispatchCommandReason", () => {
  it.each([
    ["dp wave run --part coord-core", "dispatch-driver"],
    ["cd /work/rucode && dp wave gate", "dispatch-driver"],
    ["dp initiative status coord", "dispatch-driver"],
    ["dp   wave   run", "dispatch-driver"],
    ["(dp wave run)", "dispatch-driver"],
    ["/home/biruk/.local/bin/dp wave run", "dispatch-driver"],
    ["/dispatch:initiative coordinator", "dispatch-driver"],
    ["please run /dispatch:execute now", "dispatch-driver"],
    ["/dispatch:plan docs/brief.md", "dispatch-planner"],
  ] as const)("recognises %s", (text, reason) => {
    assert.strictEqual(dispatchCommandReason(text), reason);
  });

  it.each([
    "",
    "dp wave runner",
    "dp waves run",
    "dp wave status",
    "dp initiatives",
    "mydp wave run",
    "dispatch:plan without a slash",
    "/dispatch:planner",
    "/dispatch:review",
    "echo dpwave run",
  ])("ignores %j", (text) => {
    assert.strictEqual(dispatchCommandReason(text), null);
  });
});

describe("lineageReason", () => {
  it("links a thread whose lineage parent is the coordinator", () => {
    assert.strictEqual(
      lineageReason(candidate({ parentThreadId: coordinator }), state()),
      "launched-by-coordinator",
    );
  });

  it("links a thread delegated from the coordinator", () => {
    assert.strictEqual(
      lineageReason(candidate({ delegatedFromThreadId: coordinator }), state()),
      "launched-by-coordinator",
    );
  });

  it("links a thread launched by a thread the coordinator launched", () => {
    assert.strictEqual(
      lineageReason(candidate({ parentThreadId: other }), state([link(other)])),
      "launched-by-coordinator",
    );
  });

  it("does not follow a launcher whose link was released", () => {
    assert.strictEqual(
      lineageReason(
        candidate({ parentThreadId: other }),
        state([link(other, { releasedAt: IsoDateTime.make("2026-12-13T09:30:00.000Z") })]),
      ),
      null,
    );
  });

  it("does not follow a launcher overseen for a reason other than being launched", () => {
    assert.strictEqual(
      lineageReason(
        candidate({ parentThreadId: other }),
        state([link(other, { reason: "marked-by-person" })]),
      ),
      null,
    );
  });

  it("links a dispatch pair seat", () => {
    const seat = ThreadId.make("thread:dp-pair:coord:1:driver");
    assert.strictEqual(lineageReason(candidate({ threadId: seat }), state()), "dispatch-pair");
  });

  it("links nothing while no coordinator thread is set", () => {
    const seat = ThreadId.make("thread:dp-pair:coord:1:driver");
    assert.strictEqual(lineageReason(candidate({ threadId: seat }), state([], null)), null);
    assert.strictEqual(
      lineageReason(candidate({ parentThreadId: coordinator }), state([], null)),
      null,
    );
  });

  it("never links the coordinator to itself", () => {
    assert.strictEqual(
      lineageReason(candidate({ threadId: coordinator, parentThreadId: coordinator }), state()),
      null,
    );
  });

  it("links an unrelated thread for no reason", () => {
    assert.strictEqual(lineageReason(candidate({ parentThreadId: other }), state()), null);
  });
});

describe("lineageReason ownership", () => {
  it("leaves the person's own fork of a launched thread to the person", () => {
    assert.strictEqual(
      lineageReason(candidate({ parentThreadId: other, createdBy: "user" }), state([link(other)])),
      null,
    );
  });

  it("never counts a fork as launched, whoever its parent is", () => {
    const fork = { relationshipToParent: "fork", createdBy: "agent" } as const;
    assert.strictEqual(
      lineageReason(candidate({ ...fork, parentThreadId: other }), state([link(other)])),
      null,
    );
    assert.strictEqual(
      lineageReason(candidate({ ...fork, parentThreadId: coordinator }), state()),
      null,
    );
  });

  it("still counts a subagent of a launched thread created after the coordinator", () => {
    assert.strictEqual(
      lineageReason(
        candidate({ relationshipToParent: "subagent", parentThreadId: other }),
        state([link(other)]),
      ),
      "launched-by-coordinator",
    );
  });

  it("leaves a thread that predates the coordinator to the person", () => {
    const before = IsoDateTime.make("2026-12-13T07:59:59.999Z");
    assert.strictEqual(
      lineageReason(candidate({ parentThreadId: coordinator, createdAt: before }), state()),
      null,
    );
    assert.strictEqual(
      lineageReason(candidate({ parentThreadId: coordinator, createdAt: SINCE }), state()),
      "launched-by-coordinator",
    );
  });

  it("counts no lineage while the moment the coordinator was set is unknown", () => {
    assert.strictEqual(
      lineageReason(candidate({ parentThreadId: coordinator }), state([], coordinator, null)),
      null,
    );
  });

  it("still links a pair seat whoever created it", () => {
    const seat = ThreadId.make("thread:dp-pair:coord:1:driver");
    assert.strictEqual(
      lineageReason(candidate({ threadId: seat, createdBy: "user" }), state()),
      "dispatch-pair",
    );
  });
});

describe("autoLink", () => {
  it("creates an automatic link to the coordinator", () => {
    assert.deepStrictEqual(autoLink(child, "dispatch-driver", state(), NOW), {
      threadId: child,
      overseerThreadId: coordinator,
      reason: "dispatch-driver",
      createdAt: NOW,
      createdBy: "auto",
      releasedAt: null,
    });
  });

  it("never re-adds a released link", () => {
    const released = link(child, { releasedAt: IsoDateTime.make("2026-12-13T09:30:00.000Z") });
    assert.strictEqual(autoLink(child, "launched-by-coordinator", state([released]), NOW), null);
  });

  it("leaves an existing link alone", () => {
    assert.strictEqual(
      autoLink(child, "dispatch-driver", state([link(child, { reason: "marked-by-person" })]), NOW),
      null,
    );
  });

  it("links nothing without a coordinator thread, and never the coordinator itself", () => {
    assert.strictEqual(autoLink(child, "dispatch-driver", state([], null), NOW), null);
    assert.strictEqual(autoLink(coordinator, "dispatch-driver", state(), NOW), null);
  });
});
