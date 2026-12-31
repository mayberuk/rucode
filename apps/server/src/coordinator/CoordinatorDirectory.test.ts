import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CoordinatorDirectoryResult } from "@t3tools/contracts/coordinator";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError, type PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CoordinatorDirectory, layer } from "./CoordinatorDirectory.ts";

const epoch = "1970-01-01T00:00:00.000Z";
const work = EnvironmentId.make("env-work");
const other = EnvironmentId.make("env-other");
const profile = {
  name: "Work",
  scope: { patterns: ["gitlab.sezzle.com/*", "MOBILE-*"], unmatched: false },
  model: "example",
  providerInstanceId: "codex",
  dailyBudgetUsd: 10,
  createdAt: epoch,
};
const personal = {
  ...profile,
  name: "Personal",
  scope: { patterns: ["github.com/mayberuk/*"], unmatched: false },
};
const subject = { repository: "gitlab.sezzle.com/team/app", branch: null, title: null };
const link = (
  environmentId = work,
  status: PeerLinkSummary["status"] = "reachable",
): PeerLinkSummary => ({
  environmentId,
  label: "stored label",
  status,
  urls: ["https://example.com"],
  access: "read-only",
  linkedAt: DateTime.makeUnsafe(0),
  expiresAt: DateTime.makeUnsafe(1_000_000),
  lastReachedAt: null,
  lastError: null,
});
const answer = {
  environmentId: work,
  environmentLabel: "devbox · work",
  profile,
  threadId: ThreadId.make("thread:work"),
};
const peer = {
  environmentId: work,
  environmentLabel: "devbox · work",
  name: "Work",
  scope: profile.scope,
  reachable: true,
  observedAt: epoch,
};

const failure = new OrchestratorMcpFailure({ code: "orchestration_error", message: "No answer" });
const isLinkError = Schema.is(PeerLinkError);
const decode = Schema.decodeUnknownEffect(CoordinatorDirectoryResult);
const fixture = (
  options: {
    links?: readonly PeerLinkSummary[] | PeerLinkError;
    reply?: (id: EnvironmentId) => unknown;
    disabled?: string;
  } = {},
) => {
  const calls: EnvironmentId[] = [];
  const links = options.links ?? [link()];
  const live = layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(PeerLinks)({
          disabled: options.disabled,
          list: isLinkError(links) ? Effect.fail(links) : Effect.succeed(links),
        }),
        Layer.mock(PeerMcpClient)({
          call: (input) =>
            Effect.suspend(() => {
              assert.include([work, other], input.environmentId);
              assert.deepStrictEqual<unknown>(input, {
                environmentId: input.environmentId,
                tool: "coordinator_directory",
                limits: { runtimeMode: "approval-required", interactionMode: "plan" },
                arguments: {},
                success: CoordinatorDirectoryResult,
              });
              calls.push(input.environmentId);
              const reply = options.reply ? options.reply(input.environmentId) : answer;
              if (reply === failure) return Effect.fail(failure);
              if (reply === Effect.never) return Effect.never;
              return decode(reply).pipe(Effect.mapError(() => failure));
            }),
        }),
        CoordinatorStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
  );
  return { calls, live };
};

it.effect.each([
  ["repository", subject],
  ["branch", { repository: null, branch: "topic/MOBILE-13", title: null }],
  ["title", { repository: "invalid", branch: null, title: "Fix MOBILE-9 now" }],
] as const)("routes a %s match ahead of a local fallback", ([_, input]) =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    yield* store.putSetting(
      "coordinatorProfile",
      { ...personal, scope: { patterns: [], unmatched: true } },
      epoch,
    );
    const directory = yield* CoordinatorDirectory;
    assert.deepStrictEqual(yield* directory.resolveFor(input), { kind: "peer", peer });
  }).pipe(Effect.provide(fixture().live)),
);

it.effect("reads the local profile on each lookup even when the peers are cached", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    const directory = yield* CoordinatorDirectory;
    const repo = { ...subject, repository: "github.com/mayberuk/rucode" };
    assert.deepStrictEqual(yield* directory.resolveFor(repo), { kind: "none", unreachable: [] });
    yield* store.putSetting("coordinatorProfile", personal, epoch);
    assert.deepStrictEqual(yield* directory.resolveFor(repo), { kind: "local" });
    yield* store.putSetting("coordinatorProfile", profile, epoch);
    assert.deepStrictEqual(yield* directory.resolveFor(subject), { kind: "local" });
  }).pipe(Effect.provide(fixture().live)),
);

it.effect.each([null, "", "gitlab.sezzle.com/invalid"])(
  "leaves %s without a matching ticket unrouted",
  (repository) =>
    Effect.gen(function* () {
      const directory = yield* CoordinatorDirectory;
      assert.deepStrictEqual(yield* directory.resolveFor({ repository, branch: "", title: null }), {
        kind: "none",
        unreachable: [],
      });
    }).pipe(Effect.provide(fixture().live)),
);

it.effect.each(["expired", "unreachable"] as const)(
  "does not call or list a never-seen link listed as %s",
  (status) => {
    const { live, calls } = fixture({ links: [link(work, status)] });
    return Effect.gen(function* () {
      const directory = yield* CoordinatorDirectory;
      assert.deepStrictEqual(yield* directory.resolveFor(subject), {
        kind: "none",
        unreachable: [],
      });
      assert.deepStrictEqual(yield* directory.peers, []);
      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(live));
  },
);

it.effect.each([
  ["failure", failure],
  ["malformed profile", { ...answer, profile: {} }],
  ["wrong environment", { ...answer, environmentId: other }],
] as const)("isolates a directory %s from the other peer", ([_, reply]) => {
  const { live, calls } = fixture({
    links: [link(), link(other)],
    reply: (id) => (id === work ? reply : { ...answer, environmentId: other }),
  });
  return Effect.gen(function* () {
    const directory = yield* CoordinatorDirectory;
    const healthy = { ...peer, environmentId: other };
    assert.deepStrictEqual(yield* directory.peers, [healthy]);
    assert.deepStrictEqual(yield* directory.resolveFor(subject), { kind: "peer", peer: healthy });
    assert.deepStrictEqual(yield* directory.resolveFor({ ...subject, repository: null }), {
      kind: "none",
      unreachable: [],
    });
    assert.deepStrictEqual(calls.toSorted(), [other, work]);
  }).pipe(Effect.provide(live));
});

it.effect.each([
  ["no links", { links: [] }],
  ["disabled", { disabled: "Your administrator turned links off." }],
  ["storage failure", { links: new PeerLinkError({ reason: "storage", message: "unavailable" }) }],
] as const)("keeps local resolution with %s", ([_, options]) => {
  const { live, calls } = fixture(options);
  return Effect.gen(function* () {
    yield* (yield* CoordinatorStore.CoordinatorStore).putSetting(
      "coordinatorProfile",
      profile,
      epoch,
    );
    const directory = yield* CoordinatorDirectory;
    assert.deepStrictEqual(yield* directory.peers, []);
    assert.deepStrictEqual(yield* directory.resolveFor(subject), { kind: "local" });
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(live));
});

it.effect("omits a reachable server with no coordinator", () => {
  const { live, calls } = fixture({ reply: () => ({ ...answer, profile: null, threadId: null }) });
  return Effect.gen(function* () {
    const directory = yield* CoordinatorDirectory;
    assert.deepStrictEqual(yield* directory.peers, []);
    assert.deepStrictEqual(yield* directory.resolveFor(subject), { kind: "none", unreachable: [] });
    assert.deepStrictEqual(calls, [work]);
  }).pipe(Effect.provide(live));
});

it.effect(
  "shares concurrent directory reads until 60 seconds and remembers the failed peer's identity",
  () => {
    let down = false;
    const { live, calls } = fixture({ reply: () => (down ? failure : answer) });
    return Effect.gen(function* () {
      const directory = yield* CoordinatorDirectory;
      assert.deepStrictEqual(
        yield* Effect.all([directory.peers, directory.peers], { concurrency: 2 }),
        [[peer], [peer]],
      );
      down = true;
      yield* TestClock.adjust(59999);
      assert.deepStrictEqual(yield* directory.peers, [peer]);
      assert.deepStrictEqual(calls, [work]);
      yield* TestClock.adjust(1);
      yield* (yield* CoordinatorStore.CoordinatorStore).putSetting(
        "coordinatorProfile",
        { ...personal, scope: { patterns: [], unmatched: true } },
        epoch,
      );
      assert.deepStrictEqual(yield* directory.resolveFor(subject), {
        kind: "unreachable",
        peer: { ...peer, reachable: false, observedAt: "1970-01-01T00:01:00.000Z" },
      });
      assert.deepStrictEqual(calls, [work, work]);
      down = false;
      yield* TestClock.adjust("60 seconds");
      assert.deepStrictEqual(yield* directory.peers, [
        { ...peer, observedAt: "1970-01-01T00:02:00.000Z" },
      ]);
      assert.deepStrictEqual(calls, [work, work, work]);
    }).pipe(Effect.provide(live));
  },
);

it.effect("serves stale peers during a slow refresh and caches only its completed result", () => {
  let slow = false;
  const { live, calls } = fixture({ reply: () => (slow ? Effect.never : answer) });
  return Effect.gen(function* () {
    const directory = yield* CoordinatorDirectory;
    assert.deepStrictEqual(yield* directory.peers, [peer]);
    slow = true;
    yield* TestClock.adjust("60 seconds");
    const reads = yield* Effect.forkChild(
      Effect.all([directory.peers, directory.resolveFor(subject)], { concurrency: 2 }),
    );
    yield* TestClock.adjust("250 millis");
    assert.isDefined(reads.pollUnsafe());
    assert.deepStrictEqual(yield* Fiber.join(reads), [[peer], { kind: "peer", peer }]);
    assert.deepStrictEqual(calls, [work, work]);
    yield* TestClock.adjust("10 seconds");
    assert.deepStrictEqual(yield* directory.peers, [
      { ...peer, reachable: false, observedAt: "1970-01-01T00:01:10.000Z" },
    ]);
    assert.deepStrictEqual(calls, [work, work]);
    slow = false;
    yield* TestClock.adjust("50 seconds");
    assert.deepStrictEqual(yield* directory.peers, [
      { ...peer, reachable: false, observedAt: "1970-01-01T00:01:10.000Z" },
    ]);
    assert.deepStrictEqual(calls, [work, work]);
  }).pipe(Effect.provide(live));
});

it.effect("marks a directory that never answers unreachable so a turn can start", () => {
  const { live, calls } = fixture({ reply: () => Effect.never });
  return Effect.gen(function* () {
    const directory = yield* CoordinatorDirectory;
    const pending = yield* Effect.forkChild(directory.resolveFor(subject));
    yield* TestClock.adjust("250 millis");
    assert.isDefined(pending.pollUnsafe());
    assert.strictEqual((yield* Fiber.join(pending)).kind, "pending");
    assert.deepStrictEqual(yield* directory.peers, []);
    assert.strictEqual((yield* directory.resolveFor(subject)).kind, "pending");
    yield* TestClock.adjust("10 seconds");
    assert.deepStrictEqual(yield* directory.resolveFor(subject), {
      kind: "none",
      unreachable: [],
    });
    assert.deepStrictEqual(calls, [work]);
  }).pipe(Effect.provide(live));
});

it.effect("offers only reachable full-access Chiefs as older servers drop out", () => {
  const down = new Set<EnvironmentId>();
  const chief = { createdAt: "2026-12-01T00:00:00.000Z" };
  const younger = { createdAt: "2026-12-02T00:00:00.000Z" };
  const links: PeerLinkSummary[] = [{ ...link(), access: "full-access" }, link(other)];
  const { live } = fixture({
    links,
    reply: (environmentId) =>
      down.has(environmentId)
        ? failure
        : {
            ...answer,
            environmentId,
            profile: null,
            threadId: null,
            chief: environmentId === work ? chief : younger,
          },
  });
  return Effect.gen(function* () {
    const directory = yield* CoordinatorDirectory;
    const listed = [{ environmentId: work, ...chief }];
    assert.deepStrictEqual(yield* directory.chiefs, listed);
    links[1] = { ...link(other), access: "full-access" };
    down.add(work);
    yield* TestClock.adjust("60 seconds");
    assert.deepStrictEqual(yield* directory.chiefs, [{ environmentId: other, ...younger }]);
    assert.isTrue(
      (yield* directory.chiefRoutes!).some(
        (r) => r.environmentId === work && r.unreachable && r.wasChief,
      ),
    );
    down.add(other);
    yield* TestClock.adjust("60 seconds");
    assert.deepStrictEqual(yield* directory.chiefs, []);
  }).pipe(Effect.provide(live));
});
