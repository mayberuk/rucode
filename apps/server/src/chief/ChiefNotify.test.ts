import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard, ChiefProfile } from "@t3tools/contracts/chief";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { CoordinatorStore, layer as storeLayer } from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ReadyToTry, type StoredReady } from "../questions/ReadyToTry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { createVapidKeys } from "../webPush/vapid.ts";
import * as Cards from "./ChiefCards.ts";
import * as Notify from "./ChiefNotify.ts";
import { ChiefCards, ChiefDirectory, ChiefNotify } from "./services.ts";

const startedAt = "1970-01-01T00:00:00.000Z";
const chiefThread = ThreadId.make("chief");
const reportThread = ThreadId.make("work");
const at = Effect.map(DateTime.now, DateTime.formatIso);
const services = Layer.merge(NodeCrypto.layer, NodeServices.layer);

const fixture = Effect.fn("ChiefNotify.testFixture")(function* (
  respond: (path: string) => number = () => 201,
  quietHours = false,
) {
  const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const changes = yield* Effect.acquireRelease(PubSub.unbounded<ChiefCard>(), PubSub.shutdown);
  const readyChanges = yield* Effect.acquireRelease(PubSub.unbounded<ThreadId>(), PubSub.shutdown);
  const reports = yield* Ref.make<ReadonlyArray<StoredReady>>([]);
  const preference = yield* Ref.make<ChiefProfile["notify"]>("questions");
  const requests = yield* Queue.unbounded<string>();
  const paths: string[] = [];
  const openCards = yield* Ref.make(new Map<string, ChiefCard>());
  const updates = Layer.succeed(ChiefCards, {
    ...Cards.unavailable,
    open: Ref.get(openCards).pipe(Effect.map((cards) => Array.from(cards.values()))),
    changes: Stream.fromPubSub(changes),
  });
  const thread = {
    ...makeThread(chiefThread, yield* DateTime.now),
    latestRunId: null,
    activeRunId: null,
    status: "idle" as const,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
  };
  const directory = Layer.succeed(ChiefDirectory, {
    here: Ref.get(preference).pipe(
      Effect.map((notify) => ({
        thread,
        profile: { notify, on: true, createdAt: startedAt, maySettings: false },
      })),
    ),
    find: Effect.succeed({ place: "here" as const }),
  });
  const ready = Layer.succeed(ReadyToTry, {
    ...(yield* ReadyToTry),
    list: Ref.get(reports),
    changes: Stream.fromPubSub(readyChanges),
  });
  const fetch: typeof globalThis.fetch = (url) => {
    const { pathname } = new URL(String(url));
    paths.push(pathname);
    Queue.offerUnsafe(requests, pathname);
    return Promise.resolve(new Response(null, { status: respond(pathname) }));
  };
  const dependencies = Layer.mergeAll(
    ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layerTest("/repo", dir))),
    storeLayer.pipe(Layer.provide(Sqlite.layerMemory)),
    updates,
    directory,
    ready,
    Layer.succeed(FetchHttpClient.Fetch, fetch),
    Layer.succeed(ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("desk")),
    }),
    DateTime.layerCurrentZoneOffset(0),
    ServerSettingsService.layerTest({
      phoneQuietHoursEnabled: quietHours,
      phoneQuietHoursFrom: "00:00",
      phoneQuietHoursTo: "01:00",
    }),
  );
  const live = Notify.layer.pipe(Layer.provideMerge(dependencies));
  const subscription = (path: string) => ({
    endpoint: `https://web.push.apple.com/${path}`,
    p256dh: createVapidKeys().publicKey,
    auth: Buffer.alloc(16, 3).toString("base64url"),
  });
  const putCard = Effect.fn("ChiefNotify.testCard")(function* (
    id: string,
    status: ChiefCard["status"] = "open",
  ) {
    const now = yield* at;
    const body = {
      id,
      status,
      kind: "question",
      from: "Chief",
      workspaceId: "workspace",
      text: "Merge now?",
      short: "Merge?",
      why: "Release is ready",
      options: [
        { key: "yes", label: "Merge", means: ["Release today"] },
        { key: "no", label: "Hold", means: ["Wait for tomorrow"] },
      ],
      otherwise: null,
      askAgainAt: "1970-01-02T00:00:00.000Z",
      askedAt: now,
      irreversible: false,
      refs: [],
      laterUntil: null,
      answer: null,
      always: null,
      draft: null,
      fingerprints: [],
    } as const;
    const store = yield* CoordinatorStore;
    yield* store.putRecord({
      kind: "chief-card",
      id,
      status,
      threadId: null,
      createdAt: now,
      updatedAt: now,
      body,
    });
    yield* Ref.update(openCards, (cards) => {
      if (status === "open") cards.set(id, body);
      else cards.delete(id);
      return cards;
    });
    yield* PubSub.publish(changes, body);
  });
  const report = Effect.gen(function* () {
    yield* Ref.set(reports, [
      {
        threadId: reportThread,
        reportedAt: yield* at,
        source: "report",
        what: "Release",
        how: "Open the app",
        failed: false,
        link: null,
        installedOn: [],
        doneAt: null,
        agedOutAt: null,
      },
    ]);
    yield* PubSub.publish(readyChanges, reportThread);
  });
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provide(Notify.layer, { local: true }));
  return { live, dependencies, run, requests, paths, preference, subscription, putCard, report };
});

it.effect("creates one key pair on first use and loads it in another service instance", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      expect(Option.isNone(yield* store.get("chief-vapid-key-pair"))).toBe(true);
      const left = yield* ChiefNotify;
      const right = yield* ChiefNotify.pipe(Effect.provide(Notify.layer));
      const [first, second] = yield* Effect.all([left.publicKey, right.publicKey], {
        concurrency: 2,
      });
      expect(first.publicKey).toMatch(/^[\w-]{87}$/);
      expect(second).toEqual(first);
      expect(
        yield* ChiefNotify.pipe(
          Effect.flatMap(({ publicKey }) => publicKey),
          Effect.provide(Notify.layer),
        ),
      ).toEqual(first);
    }).pipe(Effect.provide(f.live));
  }).pipe(Effect.provide(services)),
);

it.effect(
  "sends one push per subscribed phone, refuses other hosts and lets phones unsubscribe",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* Effect.gen(function* () {
        const notify = yield* ChiefNotify;
        const first = f.subscription("first");
        const second = f.subscription("second");
        const removed = f.subscription("removed");
        yield* notify.subscribe(first);
        yield* notify.subscribe(second);
        yield* notify.subscribe(first);
        yield* notify.subscribe(removed);
        yield* notify.unsubscribe(removed);
        const invalid = { ...first, endpoint: "https://web.push.apple.com.example/first" };
        expect(yield* Effect.flip(notify.subscribe(invalid))).toMatchObject({
          detail: "Unsupported push address.",
        });
        yield* f.putCard("question");
        expect([yield* Queue.take(f.requests), yield* Queue.take(f.requests)].sort()).toEqual([
          "/first",
          "/second",
        ]);
        yield* f.putCard("question");
        yield* TestClock.adjust("1 minute");
        expect(f.paths).toHaveLength(2);
      }).pipe(Effect.provide(f.live));
    }).pipe(Effect.provide(services)),
);

it.effect("waits for quiet hours to end and skips a question closed during the wait", () =>
  Effect.gen(function* () {
    const f = yield* fixture(() => 201, true);
    yield* Effect.gen(function* () {
      const notify = yield* ChiefNotify;
      yield* notify.subscribe(f.subscription("phone"));
      yield* f.putCard("withdrawn-overnight");
      yield* TestClock.adjust("59 minutes");
      expect(f.paths).toEqual([]);
      yield* f.putCard("withdrawn-overnight", "withdrawn");
      yield* TestClock.adjust("1 minute");
      expect(f.paths).toEqual([]);

      yield* TestClock.adjust("23 hours");
      yield* f.putCard("still-open");
      yield* TestClock.adjust("59 minutes");
      expect(f.paths).toEqual([]);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(f.requests)).toBe("/phone");
      yield* TestClock.adjust("1 minute");
      expect(f.paths).toEqual(["/phone"]);
    }).pipe(Effect.provide(f.live));
  }).pipe(Effect.provide(services)),
);

it.effect("recovers quiet-hours alerts after restart and skips closed and older cards", () =>
  Effect.gen(function* () {
    const f = yield* fixture(() => 201, true);
    yield* Effect.gen(function* () {
      yield* f.putCard("opened-before-notifications-started");
      yield* f.run(
        Effect.gen(function* () {
          yield* (yield* ChiefNotify).subscribe(f.subscription("phone"));
          yield* Ref.set(f.preference, "questions-and-ready");
          yield* f.putCard("closed-while-offline");
          yield* f.putCard("still-open");
          yield* f.report;
          yield* TestClock.adjust("30 minutes");
          expect(f.paths).toEqual([]);
        }),
      );
      yield* f.putCard("closed-while-offline", "withdrawn");
      yield* f.run(
        Effect.gen(function* () {
          yield* TestClock.adjust("29 minutes");
          expect(f.paths).toEqual([]);
          yield* (yield* ChiefNotify).publicKey;
          yield* TestClock.adjust("1 minute");
          expect(f.paths).toEqual(["/phone", "/phone"]);
        }),
      );
      yield* f.run(TestClock.adjust("1 minute"));
      expect(f.paths).toEqual(["/phone", "/phone"]);
    }).pipe(Effect.provide(f.dependencies));
  }).pipe(Effect.provide(services)),
);

it.effect("resumes only the remaining attempts for a failing phone after restart", () =>
  Effect.gen(function* () {
    const f = yield* fixture((path) => (path === "/busy" ? 503 : 201));
    yield* Effect.gen(function* () {
      yield* f.run(
        Effect.gen(function* () {
          const notify = yield* ChiefNotify;
          yield* notify.subscribe(f.subscription("available"));
          yield* notify.subscribe(f.subscription("busy"));
          yield* f.putCard("question");
          expect([yield* Queue.take(f.requests), yield* Queue.take(f.requests)].sort()).toEqual([
            "/available",
            "/busy",
          ]);
          yield* TestClock.adjust("1 second");
          expect(yield* Queue.take(f.requests)).toBe("/busy");
          yield* TestClock.adjust(0);
          expect(f.paths.filter((path) => path === "/busy")).toHaveLength(2);
          expect(f.paths.filter((path) => path === "/available")).toHaveLength(1);
        }),
      );
      yield* f.run(
        Effect.gen(function* () {
          yield* (yield* ChiefNotify).publicKey;
          yield* TestClock.adjust(4_999);
          expect(f.paths).toHaveLength(3);
          yield* TestClock.adjust(1);
          expect(f.paths.at(-1)).toBe("/busy");
          expect(f.paths).toHaveLength(4);
          yield* TestClock.adjust("30 seconds");
          expect(f.paths.at(-1)).toBe("/busy");
          expect(f.paths).toHaveLength(5);
        }),
      );
      yield* f.run(TestClock.adjust("1 hour"));
      expect(f.paths.filter((path) => path === "/busy")).toHaveLength(4);
      expect(f.paths.filter((path) => path === "/available")).toHaveLength(1);
    }).pipe(Effect.provide(f.dependencies));
  }).pipe(Effect.provide(services)),
);

it.effect("removes expired subscriptions and retries other failures only three times", () =>
  Effect.gen(function* () {
    const f = yield* fixture((path) =>
      path === "/missing" ? 404 : path === "/expired" ? 410 : 503,
    );
    yield* Effect.gen(function* () {
      const notify = yield* ChiefNotify;
      const store = yield* CoordinatorStore;
      for (const device of ["missing", "expired", "busy"])
        yield* notify.subscribe(f.subscription(device));
      const changes = yield* store.subscribeRecordChanges;
      const removals = yield* Effect.forkScoped(
        Stream.runDrain(
          changes.pipe(
            Stream.filter((kind) => kind === "chief-push"),
            Stream.take(2),
          ),
        ),
        { startImmediately: true },
      );
      yield* f.putCard("question");
      expect(
        [
          yield* Queue.take(f.requests),
          yield* Queue.take(f.requests),
          yield* Queue.take(f.requests),
        ].sort(),
      ).toEqual(["/busy", "/expired", "/missing"]);
      for (const [before, after] of [
        [999, 1],
        [4_999, 1],
        [29_999, 1],
      ] as const) {
        yield* TestClock.adjust(before);
        expect(yield* Queue.poll(f.requests)).toEqual(Option.none());
        yield* TestClock.adjust(after);
        expect(yield* Queue.take(f.requests)).toBe("/busy");
      }
      yield* TestClock.adjust("1 hour");
      expect(f.paths).toHaveLength(6);
      yield* Fiber.join(removals);
      expect(
        (yield* store.listRecords({ kind: "chief-push", limit: -1 })).map(
          ({ body }) => body.endpoint,
        ),
      ).toEqual(["https://web.push.apple.com/busy"]);
    }).pipe(Effect.provide(f.live));
  }).pipe(Effect.provide(services)),
);

it.effect("honors never and only sends a ready alert with the ready preference", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.gen(function* () {
      yield* (yield* ChiefNotify).subscribe(f.subscription("phone"));
      yield* Ref.set(f.preference, "never");
      yield* f.putCard("muted");
      yield* TestClock.adjust("1 minute");
      expect(f.paths).toEqual([]);
      yield* Ref.set(f.preference, "questions");
      yield* f.report;
      yield* TestClock.adjust("1 minute");
      expect(f.paths).toEqual([]);
      yield* Ref.set(f.preference, "questions-and-ready");
      yield* f.report;
      expect(yield* Queue.take(f.requests)).toBe("/phone");
      yield* TestClock.adjust("1 minute");
      expect(f.paths).toEqual(["/phone"]);
    }).pipe(Effect.provide(f.live));
  }).pipe(Effect.provide(services)),
);
