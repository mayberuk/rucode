import { AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { UsageReadError } from "@t3tools/contracts/usage";
import type { UsageFleetRead, UsageReach, UsageReadRequest } from "@t3tools/contracts/usageLedger";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { combineFleetReads, createUsageInsightsAtoms, usageReadKey } from "./usageInsights.ts";

const DEVBOX = EnvironmentId.make("devbox-biruk");
const MACBOOK = EnvironmentId.make("macbook");
const WORK = EnvironmentId.make("devbox-work");

const at = (iso: string) => DateTime.makeUnsafe(iso);

const LEDGER: UsageReadRequest = {
  _tag: "ledger",
  query: {
    start: at("2026-12-01T00:00:00.000Z"),
    end: at("2026-12-08T00:00:00.000Z"),
    bucket: "day",
    groupBy: "model",
    filter: { projectIds: ["rucode"], sources: ["thread"] },
    compareWithPrevious: true,
  },
};
/** `LEDGER` with every object's keys written in the opposite order. */
const LEDGER_REORDERED: UsageReadRequest = {
  query: {
    compareWithPrevious: true,
    filter: { sources: ["thread"], projectIds: ["rucode"] },
    groupBy: "model",
    bucket: "day",
    end: at("2026-12-08T00:00:00.000Z"),
    start: at("2026-12-01T00:00:00.000Z"),
  },
  _tag: "ledger",
};

/** A fleet read in which `environmentId` alone answered at `asOf`. */
function fleetRead(environmentId: EnvironmentId, label: string, asOf: string): UsageFleetRead {
  return {
    asOf: at(asOf),
    partial: false,
    machines: [{ environmentId, label, state: "answered", lastSeenAt: at(asOf) }],
    answers: [
      {
        environmentId,
        asOf: at(asOf),
        status: { state: "ready", reason: null, lastIngestAt: null, otelReceiver: "listening" },
        body: { _tag: "accounts", result: [] },
      },
    ],
  };
}

const failure = new UsageReadError({ reason: "scanFailed", detail: "ledger is down" });

describe("usageReadKey", () => {
  it("is the same for equal requests whatever their key order", () => {
    expect(usageReadKey(LEDGER_REORDERED)).toBe(usageReadKey(LEDGER));
  });

  it("treats an absent filter and an undefined one alike", () => {
    expect(
      usageReadKey({
        _tag: "ledger",
        query: { ...LEDGER.query, filter: { ...LEDGER.query.filter, models: undefined } },
      }),
    ).toBe(usageReadKey(LEDGER));
  });

  it.each<[string, UsageReadRequest]>([
    [
      "start time",
      { _tag: "ledger", query: { ...LEDGER.query, start: at("2026-12-02T00:00:00.000Z") } },
    ],
    ["nested filter", { _tag: "ledger", query: { ...LEDGER.query, filter: {} } }],
    ["kind", { _tag: "accounts" }],
  ])("differs when the %s differs", (_, request) => {
    expect(usageReadKey(request)).not.toBe(usageReadKey(LEDGER));
  });
});

describe("combineFleetReads", () => {
  const devbox = fleetRead(DEVBOX, "devbox · biruk", "2026-12-22T10:00:00.000Z");

  it("merges the successes, stays pending and names the failed environment", () => {
    expect(
      combineFleetReads([
        { environmentId: DEVBOX, result: AsyncResult.success(devbox) },
        { environmentId: MACBOOK, result: AsyncResult.initial(true) },
        { environmentId: WORK, result: AsyncResult.fail(failure) },
      ]),
    ).toEqual({ read: devbox, pending: true, failedEnvironments: [WORK] });
  });

  it("counts a machine reached through two environments once, newest answer winning", () => {
    const newer = fleetRead(DEVBOX, "devbox · biruk", "2026-12-22T10:05:00.000Z");
    expect(
      combineFleetReads([
        { environmentId: DEVBOX, result: AsyncResult.success(devbox) },
        { environmentId: MACBOOK, result: AsyncResult.success(newer) },
      ]),
    ).toEqual({ read: newer, pending: false, failedEnvironments: [] });
  });

  it("has no read when nothing succeeded", () => {
    expect(combineFleetReads([{ environmentId: WORK, result: AsyncResult.fail(failure) }])).toEqual(
      { read: null, pending: false, failedEnvironments: [WORK] },
    );
  });

  it("keeps an answer on screen while it is read again", () => {
    expect(
      combineFleetReads([
        { environmentId: DEVBOX, result: AsyncResult.success(devbox, { waiting: true }) },
      ]),
    ).toEqual({ read: devbox, pending: true, failedEnvironments: [] });
  });

  it("leaves out the earlier answer of a read that has since failed", () => {
    const result = AsyncResult.fail(failure, {
      previousSuccess: Option.some(AsyncResult.success(devbox)),
    });
    expect(combineFleetReads([{ environmentId: DEVBOX, result }])).toEqual({
      read: null,
      pending: false,
      failedEnvironments: [DEVBOX],
    });
  });
});

const makeHarness = Effect.fn("UsageInsightsTest.makeHarness")(function* (
  failing: ReadonlySet<EnvironmentId> = new Set(),
) {
  const calls: Array<{ environmentId: EnvironmentId; input: unknown }> = [];
  const supervisors = new Map<
    EnvironmentId,
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]
  >();
  for (const environmentId of [DEVBOX, MACBOOK]) {
    const client = {
      [WS_METHODS.usageRead]: (input: unknown) =>
        Effect.suspend(() => {
          calls.push({ environmentId, input });
          return failing.has(environmentId)
            ? Effect.fail(failure)
            : Effect.succeed(fleetRead(environmentId, environmentId, "2026-12-22T10:00:00.000Z"));
        }),
    } as unknown as WsRpcProtocolClient;
    const session: RpcSession = {
      client,
      initialConfig: Effect.never,
      subscribeServerConfig: () => Stream.never,
      socketOpened: Effect.void,
      ready: Effect.void,
      probe: Effect.void,
      inboundFrames: Effect.succeed(0),
      awaitingReply: Effect.succeed(false),
      closed: Effect.never,
    };
    supervisors.set(
      environmentId,
      EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: new PrimaryConnectionTarget({
          environmentId,
          label: environmentId,
          httpBaseUrl: "https://environment.example.test",
          wsBaseUrl: "wss://environment.example.test",
        }),
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      }),
    );
  }
  const environments = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (environmentId, effect) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(environmentId)!,
      ),
    followStream: (environmentId, stream) =>
      Stream.provideService(
        stream,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(environmentId)!,
      ),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const atoms = createUsageInsightsAtoms(
    Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments)),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  /** Mounts the atom until `ready` holds for a settled result, then lets go of it. */
  const settled = <A, E>(
    atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
    ready: () => boolean = () => true,
  ) =>
    AtomRegistry.toStream(registry, atom).pipe(
      Stream.filter((result) => !AsyncResult.isInitial(result) && !result.waiting && ready()),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  return { atoms, registry, settled, calls };
});

/** Lets the registry's queued node removals and mount revalidations run. */
const flushTasks = Effect.yieldNow.pipe(Effect.repeat({ times: 2 }));

const fakeTimers = (toFake: Array<"Date" | "setTimeout" | "clearTimeout">) =>
  Effect.acquireRelease(
    Effect.sync(() => vi.useFakeTimers({ toFake, now: Date.parse("2026-12-22T10:00:00.000Z") })),
    () => Effect.sync(() => vi.useRealTimers()),
  );

describe("createUsageInsightsAtoms", () => {
  it.effect("sends a ledger request with its dates intact, once for any key order", () =>
    Effect.gen(function* () {
      const { atoms, settled, calls } = yield* makeHarness();
      const atom = atoms.read({ environmentId: DEVBOX, request: LEDGER, reach: "fleet" });

      expect(atoms.read({ environmentId: DEVBOX, request: LEDGER_REORDERED, reach: "fleet" })).toBe(
        atom,
      );
      const result = yield* settled(atom);

      expect(AsyncResult.isSuccess(result)).toBe(true);
      expect(calls).toEqual([
        { environmentId: DEVBOX, input: { request: LEDGER, reach: "fleet" } },
      ]);
    }),
  );

  it.effect("reads each environment and reach on its own", () =>
    Effect.gen(function* () {
      const { atoms, settled, calls } = yield* makeHarness();
      const request: UsageReadRequest = { _tag: "accounts" };
      const keys: ReadonlyArray<[EnvironmentId, UsageReach]> = [
        [DEVBOX, "fleet"],
        [DEVBOX, "machine"],
        [MACBOOK, "fleet"],
      ];

      for (const [environmentId, reach] of keys) {
        yield* settled(atoms.read({ environmentId, request, reach }));
      }

      expect(calls).toEqual(
        keys.map(([environmentId, reach]) => ({ environmentId, input: { request, reach } })),
      );
    }),
  );

  it.effect("returns the other environment's read when one fails", () =>
    Effect.gen(function* () {
      const { atoms, settled } = yield* makeHarness(new Set([MACBOOK]));
      const entries = yield* Effect.forEach([DEVBOX, MACBOOK], (environmentId) =>
        settled(atoms.read({ environmentId, request: { _tag: "accounts" }, reach: "fleet" })).pipe(
          Effect.map((result) => ({ environmentId, result })),
        ),
      );

      expect(combineFleetReads(entries)).toEqual({
        read: fleetRead(DEVBOX, DEVBOX, "2026-12-22T10:00:00.000Z"),
        pending: false,
        failedEnvironments: [MACBOOK],
      });
    }),
  );

  it.effect.each<[string, UsageReadRequest, number]>([
    ["accounts", { _tag: "accounts" }, 30_000],
    ["activity", { _tag: "activity" }, 30_000],
    [
      "window",
      {
        _tag: "window",
        query: { accountKey: AccountKey.make("claude:main"), windowId: "five_hour" },
      },
      30_000,
    ],
    ["ledger", LEDGER, 120_000],
  ])("reads %s again on a mount only once it is stale", ([, request, staleMs]) =>
    Effect.gen(function* () {
      yield* fakeTimers(["Date"]);
      const { atoms, registry, settled, calls } = yield* makeHarness();
      const atom = atoms.read({ environmentId: DEVBOX, request, reach: "fleet" });
      yield* settled(atom);
      yield* flushTasks;

      vi.advanceTimersByTime(staleMs - 1);
      const unmount = registry.mount(atom);
      yield* flushTasks;
      expect(calls).toHaveLength(1);
      unmount();
      yield* flushTasks;

      vi.advanceTimersByTime(1);
      yield* settled(atom, () => calls.length === 2);
    }),
  );

  it.effect.each<[string, UsageReadRequest]>([
    ["accounts", { _tag: "accounts" }],
    ["ledger", LEDGER],
  ])("keeps an unread %s answer for 30 minutes", ([, request]) =>
    Effect.gen(function* () {
      yield* fakeTimers(["Date", "setTimeout", "clearTimeout"]);
      const { atoms, registry, settled } = yield* makeHarness();
      const atom = atoms.read({ environmentId: DEVBOX, request, reach: "fleet" });
      yield* settled(atom);
      yield* flushTasks;

      vi.advanceTimersByTime(29 * 60_000);
      yield* flushTasks;
      expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true);
      yield* settled(atom);
      yield* flushTasks;

      vi.advanceTimersByTime(32 * 60_000);
      yield* flushTasks;
      expect(AsyncResult.isInitial(registry.get(atom))).toBe(true);
    }),
  );
});
