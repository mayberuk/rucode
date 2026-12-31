import { EnvironmentId, IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OverseenLink } from "@t3tools/contracts/coordinator";
import { assert, describe, it } from "@effect/vitest";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import {
  autoLink,
  candidateOf,
  dispatchMessageReason,
  dispatchShellReason,
  lineageReason,
  type OverseeCandidate,
} from "./autoOversee.ts";

const coordinator = ThreadId.make("thread:coordinator");
const child = ThreadId.make("thread:child");
const other = ThreadId.make("thread:other");
const chief = ThreadId.make("thread:chief");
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
): Parameters<typeof autoLink>[2] => ({
  chiefThreadId: chief,
  coordinatorThreadId,
  coordinatorSince,
  linkOf: (threadId) => links.find((entry) => entry.threadId === threadId),
  launchedAlone: () => false,
});

const candidate = (overrides: Partial<OverseeCandidate> = {}): OverseeCandidate => ({
  threadId: child,
  parentThreadId: null,
  relationshipToParent: null,
  delegatedFromThreadId: null,
  launchedFromThreadId: null,
  createdBy: "agent",
  createdAt: NOW,
  ...overrides,
});

describe("dispatchMessageReason", () => {
  it.each([
    ["/dispatch:initiative coordinator", "dispatch-driver"],
    ["  /dispatch:execute", "dispatch-driver"],
    ["/dispatch:plan docs/brief.md", "dispatch-planner"],
  ] as const)("recognises %j", (text, reason) => {
    assert.strictEqual(dispatchMessageReason(text), reason);
  });

  it.each([
    "please run /dispatch:execute now",
    "the log says dp wave run failed",
    "dp wave run",
    "/dispatch:plan --help",
    "/dispatch:planner",
    "/dispatch:review",
    "dispatch:plan without a slash",
  ])("ignores the mention %j", (text) => {
    assert.strictEqual(dispatchMessageReason(text), null);
  });
});

describe("dispatchShellReason", () => {
  const read = (line: string) =>
    Effect.gen(function* () {
      return dispatchShellReason(yield* Path.Path, line);
    }).pipe(Effect.provide(Path.layer));

  it.effect.each([
    "dp wave run --part coord-core",
    "cd /work/rucode && dp wave gate",
    "dp initiative init coord",
    "dp initiative from-spec docs/spec.md",
    "dp initiative resume coord",
    "dp initiative --help; dp initiative resume coord",
    "dp wave run --help && dp wave run",
    "dp wave run\ngrep --help",
    "dp wave run --part help-page",
    "dp   wave   run",
    "(dp wave run)",
    "/home/user/.local/bin/dp wave run",
    "timeout --kill-after=60 3400 dp wave gate 2",
    "aspc run --cpu 4 -- dp wave gate 1",
    `aspc run -- sh -c 'cd /work && dp wave gate 1'`,
    `dp wave gate 1; for p in /proc/*; do case "$p" in *x) ;; esac; done`,
  ])("counts running %j", (line) =>
    Effect.gen(function* () {
      assert.strictEqual(yield* read(line), "dispatch-driver");
    }),
  );

  it.effect.each([
    "",
    "dp wave runner",
    "dp waves run",
    "dp wave status",
    "dp initiatives",
    "dp initiative",
    "dp initiative --help",
    "dp initiative -h",
    "dp initiative resume --help",
    "dp initiative resume coord -h",
    "dp wave run --help",
    "dp initiative status coord",
    "dp initiative list",
    "mydp wave run",
    "echo dpwave run",
    `rg "dp wave run" src`,
    `echo "dp wave gate 1"`,
    `git commit -m "fix: keep the dp wave gate environment"`,
    "cat > run.sh <<'EOF'\ndp wave run 1\nEOF",
  ])("ignores %j", (line) =>
    Effect.gen(function* () {
      assert.strictEqual(yield* read(line), null);
    }),
  );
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

  it("does not count a launch from a thread of the same id on another machine", () => {
    const thread = {
      id: child,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: child },
      createdBy: "agent",
      createdAt: DateTime.makeUnsafe(NOW),
    } as const;
    const from = (environmentId?: EnvironmentId) =>
      lineageReason(
        candidateOf({
          ...thread,
          launchedFrom: {
            threadId: coordinator,
            ...(environmentId === undefined ? {} : { environmentId }),
          },
        }),
        state(),
      );

    assert.strictEqual(from(), "launched-by-coordinator");
    assert.strictEqual(from(EnvironmentId.make("work")), null);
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

  it.each([
    ["with a local coordinator", coordinator],
    ["without a local coordinator", null],
  ] as const)("leaves a leftover pair seat alone %s", (_, current) => {
    const seat = ThreadId.make("thread:dp-pair:coord:1:driver");
    assert.strictEqual(
      lineageReason(candidate({ threadId: seat, parentThreadId: coordinator }), state([], current)),
      null,
    );
  });

  it("links a thread whose id only resembles a pair seat", () => {
    const lookalike = ThreadId.make("thread:dp-pair-notes");
    assert.strictEqual(
      lineageReason(candidate({ threadId: lookalike, parentThreadId: coordinator }), state()),
      "launched-by-coordinator",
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
    assert.strictEqual(
      lineageReason(candidate({ parentThreadId: coordinator }), state([], null)),
      null,
    );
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
});

describe("autoLink", () => {
  const local = { kind: "local" } as const;
  const remote = {
    kind: "peer",
    peer: {
      environmentId: EnvironmentId.make("work"),
      environmentLabel: "devbox",
      name: "Work",
      scope: { patterns: ["gitlab.sezzle.com/*"], unmatched: false },
      reachable: true,
      observedAt: NOW,
    },
  } as const;
  it.each([
    ["dispatch-driver", "dispatch"],
    ["dispatch-planner", "dispatch"],
    ["dispatch-pair", "dispatch"],
    ["launched-by-coordinator", "scope"],
  ] as const)("routes %s to the matched peer", (reason, matchedBy) => {
    assert.deepStrictEqual(autoLink(child, reason, state(), NOW, remote), {
      environmentId: EnvironmentId.make("work"),
      coordinatorName: "Work",
      matchedBy,
      createdAt: NOW,
      releasedAt: null,
    });
  });
  it("can route dispatch to a peer without a local coordinator", () => {
    assert.deepStrictEqual(autoLink(child, "dispatch-driver", state([], null), NOW, remote), {
      environmentId: EnvironmentId.make("work"),
      coordinatorName: "Work",
      matchedBy: "dispatch",
      createdAt: NOW,
      releasedAt: null,
    });
  });
  it("does not claim unmatched work for a configured coordinator", () => {
    assert.isNull(
      autoLink(child, "dispatch-driver", state(), NOW, { kind: "none", unreachable: [] }),
    );
  });
  it("keeps a launched thread that no coordinator covers with the coordinator that launched it", () => {
    assert.deepStrictEqual(
      autoLink(child, "launched-by-coordinator", state(), NOW, { kind: "none", unreachable: [] }),
      {
        threadId: child,
        overseerThreadId: coordinator,
        reason: "launched-by-coordinator",
        createdAt: NOW,
        createdBy: "auto",
        releasedAt: null,
      },
    );
  });
  it.each(["dispatch-driver", "launched-by-coordinator"] as const)(
    "defers %s while the peer that covers it is unreachable",
    (reason) => {
      const offline = { kind: "unreachable", peer: { ...remote.peer, reachable: false } } as const;
      assert.isNull(autoLink(child, reason, state(), NOW, offline));
    },
  );
  it("never moves a person's choice or a released link to a peer", () => {
    assert.isNull(
      autoLink(
        child,
        "dispatch-driver",
        state([link(child, { reason: "marked-by-person" })]),
        NOW,
        remote,
      ),
    );
    assert.isNull(
      autoLink(child, "dispatch-driver", state([link(child, { releasedAt: NOW })]), NOW, remote),
    );
    assert.isNull(autoLink(coordinator, "dispatch-driver", state(), NOW, remote));
  });
  it("creates an automatic link to the coordinator", () => {
    assert.deepStrictEqual(autoLink(child, "dispatch-driver", state(), NOW, local), {
      threadId: child,
      overseerThreadId: coordinator,
      reason: "dispatch-driver",
      createdAt: NOW,
      createdBy: "auto",
      releasedAt: null,
    });
  });

  it.each([
    ["this server's coordinator", local],
    ["a linked coordinator", remote],
  ] as const)("never puts Chief under %s", (_, resolution) => {
    for (const reason of ["dispatch-driver", "launched-by-coordinator"] as const)
      assert.isNull(autoLink(chief, reason, state(), NOW, resolution));
  });

  it("never re-adds a released link", () => {
    const released = link(child, { releasedAt: IsoDateTime.make("2026-12-13T09:30:00.000Z") });
    assert.strictEqual(
      autoLink(child, "launched-by-coordinator", state([released]), NOW, local),
      null,
    );
  });

  it("leaves an existing link alone", () => {
    assert.strictEqual(
      autoLink(
        child,
        "dispatch-driver",
        state([link(child, { reason: "marked-by-person" })]),
        NOW,
        local,
      ),
      null,
    );
  });

  it("links nothing without a coordinator thread, and never the coordinator itself", () => {
    assert.strictEqual(autoLink(child, "dispatch-driver", state([], null), NOW, local), null);
    assert.strictEqual(autoLink(coordinator, "dispatch-driver", state(), NOW, local), null);
  });
});
