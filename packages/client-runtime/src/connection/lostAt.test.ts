import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import type * as RpcSession from "../rpc/session.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-lost"),
  label: "Studio Mac",
  httpBaseUrl: "https://studio.example.test",
  wsBaseUrl: "wss://studio.example.test",
});

const ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.none(),
  enabled: true,
};

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};

const unreachable = () =>
  new ConnectionTransientError({ reason: "transport", detail: "Host did not answer." });

const harness = (reachable: boolean) =>
  Effect.gen(function* () {
    const canConnect = yield* Ref.make(reachable);
    const failures = yield* Queue.unbounded<ConnectionTransientError>();
    const sessions = yield* Queue.unbounded<Deferred.Deferred<never, ConnectionTransientError>>();
    const driver = ConnectionDriver.ConnectionDriver.of({
      connect: () =>
        Effect.gen(function* () {
          if (!(yield* Ref.get(canConnect))) {
            const error = unreachable();
            yield* Queue.offer(failures, error);
            return yield* error;
          }
          const dropped = yield* Deferred.make<never, ConnectionTransientError>();
          yield* Queue.offer(sessions, dropped);
          const session = {
            closed: Deferred.await(dropped),
            initialConfig: Effect.never,
            inboundFrames: Effect.succeed(0),
            awaitingReply: Effect.succeed(false),
            probe: Effect.void,
            client: {},
          } as unknown as RpcSession.RpcSession;
          return { prepared: PREPARED, session, refusedRouteIds: [] };
        }),
      preflight: () => Effect.succeed("ready" as const),
      checkHost: () => Effect.succeed("answered" as const),
    });
    const services = Layer.mergeAll(
      Layer.succeed(ConnectionDriver.ConnectionDriver, driver),
      Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.never }),
      ConnectionWakeups.layer({ changes: Stream.never }),
    );
    const supervisor = yield* EnvironmentSupervisor.make(ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(services));
    const untilState = (predicate: (state: SupervisorConnectionState) => boolean) =>
      SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter(predicate),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
    const loseConnection = Effect.gen(function* () {
      const dropped = yield* Queue.take(sessions);
      yield* Deferred.fail(dropped, unreachable());
    });
    return { canConnect, failures, untilState, loseConnection, state: supervisor.state };
  });

const lostAtOf = (state: SupervisorConnectionState) => state.lostAt;

describe("connection lostAt", () => {
  it.effect("keeps the time the connection ended through every failed retry", () =>
    Effect.gen(function* () {
      const { canConnect, failures, untilState, loseConnection, state } = yield* harness(true);
      yield* untilState((s) => s.phase === "connected");
      yield* TestClock.adjust("2 seconds");
      yield* Ref.set(canConnect, false);
      yield* loseConnection;
      const lost = yield* untilState((s) => s.phase === "backoff");
      expect(lostAtOf(lost)).toBe(2000);

      for (let retry = 1; retry <= 3; retry++) {
        const previousRetryAt = (yield* SubscriptionRef.get(state)).retryAt;
        yield* TestClock.adjust("1 hour");
        yield* Queue.take(failures);
        const backoff = yield* untilState(
          (s) => s.phase === "backoff" && s.retryAt !== previousRetryAt,
        );
        expect(lostAtOf(backoff)).toBe(2000);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("drops lostAt once the server is connected again", () =>
    Effect.gen(function* () {
      const { canConnect, untilState, loseConnection } = yield* harness(true);
      yield* untilState((s) => s.phase === "connected");
      yield* TestClock.adjust("2 seconds");
      yield* Ref.set(canConnect, false);
      yield* loseConnection;
      const lost = yield* untilState((s) => s.phase === "backoff");
      expect(lostAtOf(lost)).toBe(2000);

      yield* Ref.set(canConnect, true);
      yield* TestClock.adjust("1 hour");
      const reconnected = yield* untilState((s) => s.phase === "connected");
      expect(lostAtOf(reconnected)).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("gives no lostAt for a server that was never reached", () =>
    Effect.gen(function* () {
      const { failures, untilState } = yield* harness(false);
      yield* Queue.take(failures);
      const first = yield* untilState((s) => s.phase === "backoff");
      expect(lostAtOf(first)).toBeUndefined();

      yield* TestClock.adjust("1 hour");
      yield* Queue.take(failures);
      const second = yield* untilState((s) => s.phase === "backoff" && s.retryAt !== first.retryAt);
      expect(lostAtOf(second)).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});
