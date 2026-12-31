import { AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError, type PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type {
  UsageLedgerStatus,
  UsageMachineAnswer,
  UsageReadRequest,
} from "@t3tools/contracts/usageLedger";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { descriptorOf } from "../../peer/PeerLinks.testkit.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as OtlpUsageReceiver from "./OtlpUsageReceiver.ts";
import * as UsageFederation from "./UsageFederation.ts";
import * as UsageInsights from "./UsageInsights.ts";
import * as UsageLedgerIngest from "./UsageLedgerIngest.ts";
import * as UsageLedgerStore from "./UsageLedgerStore.ts";

const NOW = "2026-12-22T10:00:00.000Z";
const at = (iso: string) => DateTime.makeUnsafe(iso);
const secondsBeforeNow = (seconds: number) => DateTime.makeUnsafe(Date.parse(NOW) - seconds * 1000);

const here = descriptorOf("devbox-biruk", "devbox · biruk");
const macbook = EnvironmentId.make("macbook");
const work = EnvironmentId.make("devbox-work");

const accountsRequest: UsageReadRequest = { _tag: "accounts" };
const ledgerRequest: UsageReadRequest = {
  _tag: "ledger",
  query: {
    start: at("2026-12-15T00:00:00.000Z"),
    end: at("2026-12-22T00:00:00.000Z"),
    bucket: "day",
    groupBy: "account",
    filter: {},
    compareWithPrevious: false,
  },
};
const activityRequest: UsageReadRequest = { _tag: "activity" };
const windowRequest: UsageReadRequest = {
  _tag: "window",
  query: { accountKey: AccountKey.make("claudeAgent:main:none"), windowId: "five_hour" },
};

/** What UsageInsights reports on its own, before the federation fills in the live status. */
const insightsStatus: UsageLedgerStatus = {
  state: "ready",
  reason: null,
  lastIngestAt: null,
  otelReceiver: "off",
};
const readyStatus: UsageLedgerStatus = {
  state: "ready",
  reason: null,
  lastIngestAt: at("2026-12-22T09:59:50.000Z"),
  otelReceiver: "listening",
};

const emptyBody = (request: UsageReadRequest): UsageMachineAnswer["body"] => {
  switch (request._tag) {
    case "accounts":
      return { _tag: "accounts", result: [] };
    case "activity":
      return { _tag: "activity", result: { windows: [], rows: [] } };
    case "window":
      return {
        _tag: "window",
        result: {
          ...request.query,
          since: at(NOW),
          until: null,
          startUsedPercent: null,
          currentUsedPercent: null,
          observedAt: null,
          contributors: [],
        },
      };
    case "ledger":
      return {
        _tag: "ledger",
        result: {
          totals: {
            tokens: {
              input: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
              cacheRead: 0,
              output: 0,
              reasoning: 0,
            },
            costUsd: 0,
            requests: 0,
            unpricedRequests: 0,
            sessions: 0,
            activeHours: 0,
          },
          previousTotals: null,
          groups: [],
          series: [],
          oldestRecordAt: null,
        },
      };
  }
};

const answerOf = (
  environmentId: EnvironmentId,
  request: UsageReadRequest,
  status: UsageLedgerStatus,
  asOf = at(NOW),
): UsageMachineAnswer => ({ environmentId, asOf, status, body: emptyBody(request) });

/** The answer's JSON as a peer's route writes it. */
const wireAnswer = (answer: UsageMachineAnswer) => ({
  ...answer,
  asOf: DateTime.formatIso(answer.asOf),
  status: {
    ...answer.status,
    lastIngestAt:
      answer.status.lastIngestAt === null ? null : DateTime.formatIso(answer.status.lastIngestAt),
  },
});

const summaryOf = (
  environmentId: EnvironmentId,
  label: string,
  status: PeerLinkSummary["status"] = "reachable",
): PeerLinkSummary => ({
  environmentId,
  label,
  urls: [`https://${environmentId}.test`],
  access: "read-only",
  linkedAt: at("2026-12-01T00:00:00.000Z"),
  expiresAt: at("2027-01-01T00:00:00.000Z"),
  lastReachedAt: at("2026-12-21T18:00:00.000Z"),
  lastError: null,
  status,
});

interface FakePeer {
  readonly summary: PeerLinkSummary;
  readonly resolve?: Effect.Effect<PeerLinks.ResolvedPeerLink, PeerLinkError>;
  readonly respond?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;
}

const jsonResponse = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: unknown,
) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    ),
  );

const bodyText = (request: HttpClientRequest.HttpClientRequest) =>
  request.body._tag === "Uint8Array"
    ? (request.body.text ?? new TextDecoder().decode(request.body.body))
    : undefined;

const makeFederation = Effect.fn("test.makeFederation")(function* (options: {
  readonly peers?: ReadonlyArray<FakePeer>;
  readonly expectedBody?: unknown;
  readonly disabled?: string;
  readonly ingest?: UsageLedgerIngest.UsageLedgerIngestStatus;
  readonly ingestNow?: Effect.Effect<void>;
  readonly receiver?: UsageLedgerStatus["otelReceiver"];
  readonly refreshLimits?: Effect.Effect<void>;
  readonly read?: (
    request: UsageReadRequest,
  ) => Effect.Effect<UsageMachineAnswer, UsageLedgerStore.UsageLedgerStoreError>;
}) {
  const calls = {
    ingestNow: 0,
    limitRefreshes: 0,
    reads: [] as Array<UsageReadRequest>,
    listed: 0,
    resolved: [] as Array<EnvironmentId>,
    posted: [] as Array<string>,
    outcomes: [] as Array<readonly [EnvironmentId, string | null]>,
  };
  const peers = new Map((options.peers ?? []).map((peer) => [peer.summary.environmentId, peer]));
  const byOrigin = new Map(
    (options.peers ?? []).map((peer) => [peer.summary.urls[0]!, peer] as const),
  );
  const resolvedOf = (peer: FakePeer): PeerLinks.ResolvedPeerLink => ({
    link: peer.summary,
    url: peer.summary.urls[0]!,
    token: `token-${peer.summary.environmentId}`,
    capabilities: { repositoryIdentity: true, linkUsageRead: true },
  });
  const httpClient = HttpClient.make((request, url) => {
    const peer = byOrigin.get(url.origin);
    if (
      peer === undefined ||
      request.method !== "POST" ||
      url.pathname !== "/api/links/usage/read" ||
      request.headers.authorization !== `Bearer token-${peer.summary.environmentId}` ||
      (options.expectedBody !== undefined &&
        JSON.stringify(JSON.parse(bodyText(request) ?? "null")) !==
          JSON.stringify(options.expectedBody))
    ) {
      return Effect.die(`unexpected peer request ${request.method} ${url.href}`);
    }
    calls.posted.push(peer.summary.environmentId);
    return peer.respond === undefined
      ? Effect.die(`no answer for ${url.href}`)
      : peer.respond(request);
  });
  const layer = UsageFederation.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(UsageInsights.UsageInsights)({
          read: (request) =>
            Effect.sync(() => calls.reads.push(request)).pipe(
              Effect.andThen(
                options.read?.(request) ??
                  Effect.succeed(answerOf(here.environmentId, request, insightsStatus)),
              ),
            ),
        }),
        Layer.mock(UsageLedgerIngest.UsageLedgerIngest)({
          status: () =>
            Effect.succeed(
              options.ingest ?? {
                state: "ready",
                reason: null,
                lastIngestAt: readyStatus.lastIngestAt,
              },
            ),
          ingestNow: () =>
            Effect.sync(() => {
              calls.ingestNow += 1;
            }).pipe(Effect.andThen(options.ingestNow ?? Effect.void)),
        }),
        Layer.succeed(OtlpUsageReceiver.OtlpUsageReceiver, {
          status: options.receiver ?? "listening",
          endpoint: null,
        }),
        Layer.mock(PeerLinks.PeerLinks)({
          disabled: options.disabled,
          list: Effect.sync(() => {
            calls.listed += 1;
            return (options.peers ?? []).map((peer) => peer.summary);
          }),
          resolve: (environmentId) => {
            const peer = peers.get(environmentId);
            if (peer === undefined) return Effect.die(`resolved unknown link ${environmentId}`);
            calls.resolved.push(environmentId);
            return peer.resolve ?? Effect.succeed(resolvedOf(peer));
          },
          recordOutcome: (environmentId, outcome) =>
            Effect.sync(() => {
              if (!peers.has(environmentId)) throw new Error(`recorded unknown ${environmentId}`);
              calls.outcomes.push([environmentId, outcome.error]);
            }),
          recordExpiry: () => Effect.void,
        }),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          refreshUsageLimits: () =>
            Effect.sync(() => {
              calls.limitRefreshes += 1;
            }).pipe(Effect.andThen(options.refreshLimits ?? Effect.void)),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed(here),
        }),
      ),
    ),
  );
  // Built into the test's scope: the federation's ingest passes outlive the read that starts them.
  const federation = Context.get(yield* Layer.build(layer), UsageFederation.UsageFederation);
  return { federation, calls, resolvedOf };
});

const atNow = TestClock.setTime(Date.parse(NOW));

it.effect(
  "machine reach answers for this machine with the live ledger status, asking no peer",
  () =>
    Effect.gen(function* () {
      yield* atNow;
      const { federation, calls } = yield* makeFederation({
        peers: [{ summary: summaryOf(macbook, "MacBook") }],
        ingest: { state: "backfilling", reason: null, lastIngestAt: null },
        receiver: "failed",
      });

      const read = yield* federation.read({ request: ledgerRequest, reach: "machine" });

      assert.deepEqual(read, {
        asOf: at(NOW),
        partial: false,
        machines: [
          {
            environmentId: here.environmentId,
            label: "devbox · biruk",
            state: "answered",
            lastSeenAt: at(NOW),
          },
        ],
        answers: [
          answerOf(here.environmentId, ledgerRequest, {
            state: "backfilling",
            reason: null,
            lastIngestAt: null,
            otelReceiver: "failed",
          }),
        ],
      });
      assert.deepEqual(calls.reads, [ledgerRequest]);
      // A backfill already runs; waiting on another pass would hold the read for its whole length.
      assert.equal(calls.ingestNow, 0);
      assert.equal(calls.listed, 0);
      assert.deepEqual(calls.resolved, []);
      assert.deepEqual(calls.posted, []);
    }),
);

it.effect("reports an unavailable ledger with its reason and receiver state", () =>
  Effect.gen(function* () {
    yield* atNow;
    const { federation } = yield* makeFederation({
      ingest: { state: "unavailable", reason: "newerFormat", lastIngestAt: null },
      receiver: "off",
    });
    const read = yield* federation.read({ request: accountsRequest, reach: "machine" });
    assert.deepEqual(
      read.answers.map((answer) => answer.status),
      [{ state: "unavailable", reason: "newerFormat", lastIngestAt: null, otelReceiver: "off" }],
    );
  }),
);

it.effect.each([
  { name: "ledger 31 s after the last ingest", request: ledgerRequest, age: 31, passes: 1 },
  { name: "activity 31 s after", request: activityRequest, age: 31, passes: 1 },
  { name: "window 31 s after", request: windowRequest, age: 31, passes: 1 },
  { name: "ledger exactly 30 s after", request: ledgerRequest, age: 30, passes: 0 },
  { name: "ledger 10 s after", request: ledgerRequest, age: 10, passes: 0 },
  { name: "accounts 31 s after", request: accountsRequest, age: 31, passes: 0 },
])("ingests before answering a $name: $passes pass", ({ request, age, passes }) =>
  Effect.gen(function* () {
    yield* atNow;
    const { federation, calls } = yield* makeFederation({
      ingest: { state: "ready", reason: null, lastIngestAt: secondsBeforeNow(age) },
    });
    yield* federation.read({ request, reach: "machine" });
    assert.equal(calls.ingestNow, passes);
  }),
);

/** One account whose weekly window was observed at `observedAt`. */
const accountObserved = (observedAt: DateTime.Utc, stale: boolean): UsageMachineAnswer => ({
  ...answerOf(here.environmentId, accountsRequest, insightsStatus),
  body: {
    _tag: "accounts",
    result: [
      {
        accountKey: AccountKey.make("claudeAgent:main:none"),
        providerInstanceIds: [],
        windows: [
          {
            windowId: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 40,
            resetsAt: null,
            windowDurationMins: null,
            observedAt,
            stale,
            pointsPerHour: null,
            pace: null,
            runsOutAt: null,
            unusedAtResetPercent: null,
          },
        ],
        limitedUntil: null,
        activeSessions: 1,
        lastReadingAt: observedAt,
      },
    ],
  },
});
const threeHoursAgo = secondsBeforeNow(3 * 3600);
const observedIn = (read: { readonly answers: ReadonlyArray<UsageMachineAnswer> }) =>
  read.answers.flatMap(({ body }) =>
    body._tag === "accounts" ? body.result.map((account) => account.lastReadingAt) : [],
  );

it.effect.each([
  { name: "an agent reads old limits", refreshStale: true, stale: true, refreshes: 1 },
  { name: "an agent reads recent limits", refreshStale: true, stale: false, refreshes: 0 },
  { name: "a client reads old limits", refreshStale: undefined, stale: true, refreshes: 0 },
])("re-reads limits $refreshes times when $name", ({ refreshStale, stale, refreshes }) =>
  Effect.gen(function* () {
    yield* atNow;
    let current = accountObserved(threeHoursAgo, stale);
    const { federation, calls } = yield* makeFederation({
      read: () => Effect.sync(() => current),
      refreshLimits: Effect.sync(() => {
        current = accountObserved(at(NOW), false);
      }),
    });
    const read = yield* federation.read({
      request: { _tag: "accounts", ...(refreshStale === undefined ? {} : { refreshStale }) },
      reach: "machine",
    });
    assert.equal(calls.limitRefreshes, refreshes);
    assert.deepEqual(observedIn(read), [refreshes === 1 ? at(NOW) : threeHoursAgo]);
  }),
);

it.effect("tries limits that stay old again only after five minutes", () =>
  Effect.gen(function* () {
    yield* atNow;
    const { federation, calls } = yield* makeFederation({
      read: () => Effect.succeed(accountObserved(threeHoursAgo, true)),
    });
    const read = federation.read({
      request: { _tag: "accounts", refreshStale: true },
      reach: "machine",
    });
    yield* read;
    yield* TestClock.adjust(Duration.minutes(5));
    yield* read;
    assert.equal(calls.limitRefreshes, 1);
    yield* TestClock.adjust(Duration.seconds(1));
    yield* read;
    assert.equal(calls.limitRefreshes, 2);
  }),
);

it.effect("keeps the first answer when the read after a re-read fails", () =>
  Effect.gen(function* () {
    yield* atNow;
    let reads = 0;
    const { federation } = yield* makeFederation({
      read: () =>
        Effect.suspend(() => {
          reads += 1;
          return reads === 1
            ? Effect.succeed(accountObserved(threeHoursAgo, true))
            : Effect.fail(
                new UsageLedgerStore.UsageLedgerStoreError({ operation: "query", cause: "disk" }),
              );
        }),
    });
    const read = yield* federation.read({
      request: { _tag: "accounts", refreshStale: true },
      reach: "machine",
    });
    assert.equal(reads, 2);
    assert.isFalse(read.partial);
    assert.deepEqual(observedIn(read), [threeHoursAgo]);
  }),
);

it.effect("answers with old limits when a re-read is slow", () =>
  Effect.gen(function* () {
    yield* atNow;
    const { federation } = yield* makeFederation({
      read: () => Effect.succeed(accountObserved(threeHoursAgo, true)),
      refreshLimits: Effect.never,
    });
    const reading = yield* federation
      .read({ request: { _tag: "accounts", refreshStale: true }, reach: "machine" })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(3));
    assert.deepEqual(observedIn(yield* Fiber.join(reading)), [threeHoursAgo]);
  }),
);

it.effect("answers from the ledger as it is when an ingest pass is slow", () =>
  Effect.gen(function* () {
    yield* atNow;
    const { federation, calls } = yield* makeFederation({
      ingest: { state: "ready", reason: null, lastIngestAt: secondsBeforeNow(120) },
      ingestNow: Effect.never,
    });
    const reading = yield* federation
      .read({ request: ledgerRequest, reach: "machine" })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(3));
    const read = yield* Fiber.join(reading);
    assert.equal(calls.ingestNow, 1);
    assert.deepEqual(
      read.machines.map((machine) => machine.state),
      ["answered"],
    );
  }),
);

it.effect(
  "fleet reach adds a peer that answers in time and lists one that stays silent as offline",
  () =>
    Effect.gen(function* () {
      yield* atNow;
      const silentReached = yield* Deferred.make<void>();
      const macbookAnswer = answerOf(macbook, accountsRequest, readyStatus, secondsBeforeNow(1));
      const { federation, calls } = yield* makeFederation({
        expectedBody: { _tag: "accounts" },
        peers: [
          {
            summary: summaryOf(macbook, "MacBook"),
            // Just inside the limit: a timeout shorter than 5 seconds would drop it.
            respond: (request) =>
              Effect.sleep(Duration.seconds(4)).pipe(
                Effect.andThen(jsonResponse(request, 200, wireAnswer(macbookAnswer))),
              ),
          },
          {
            summary: summaryOf(work, "devbox · work"),
            respond: () =>
              Deferred.succeed(silentReached, undefined).pipe(Effect.andThen(Effect.never)),
          },
        ],
      });

      const reading = yield* federation
        .read({ request: accountsRequest, reach: "fleet" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(silentReached);
      yield* TestClock.adjust(Duration.seconds(5));
      const read = yield* Fiber.join(reading);

      assert.deepEqual(read, {
        asOf: secondsBeforeNow(-5),
        partial: true,
        machines: [
          {
            environmentId: here.environmentId,
            label: "devbox · biruk",
            state: "answered",
            lastSeenAt: at(NOW),
          },
          {
            environmentId: macbook,
            label: "MacBook",
            state: "answered",
            lastSeenAt: secondsBeforeNow(1),
          },
          {
            environmentId: work,
            label: "devbox · work",
            state: "offline",
            lastSeenAt: at("2026-12-21T18:00:00.000Z"),
          },
        ],
        answers: [answerOf(here.environmentId, accountsRequest, readyStatus), macbookAnswer],
      });
      assert.deepEqual(
        calls.outcomes.toSorted(([a], [b]) => a.localeCompare(b)),
        [
          [work, "devbox · work did not answer the usage read within 5 seconds."],
          [macbook, null],
        ],
      );
    }),
);

it.effect(
  "lists a peer without the usage read capability as unsupported and answers the rest",
  () =>
    Effect.gen(function* () {
      yield* atNow;
      const macbookAnswer = answerOf(macbook, accountsRequest, readyStatus);
      const old = summaryOf(work, "devbox · work");
      const { federation, calls } = yield* makeFederation({
        peers: [
          {
            summary: summaryOf(macbook, "MacBook"),
            respond: (request) => jsonResponse(request, 200, wireAnswer(macbookAnswer)),
          },
          {
            summary: old,
            resolve: Effect.succeed({
              link: old,
              url: old.urls[0]!,
              token: `token-${work}`,
              capabilities: { repositoryIdentity: true, linkThreadStream: true },
            }),
          },
        ],
      });

      const read = yield* federation.read({ request: accountsRequest, reach: "fleet" });

      assert.isTrue(read.partial);
      assert.deepEqual(read.machines.slice(1), [
        { environmentId: macbook, label: "MacBook", state: "answered", lastSeenAt: at(NOW) },
        {
          environmentId: work,
          label: "devbox · work",
          state: "unsupported",
          lastSeenAt: at("2026-12-21T18:00:00.000Z"),
        },
      ]);
      assert.deepEqual(
        read.answers.map((answer) => answer.environmentId),
        [here.environmentId, macbook],
      );
      assert.deepEqual(calls.posted, [macbook]);
    }),
);

const unreachable = new PeerLinkError({ reason: "unreachable", message: "No answer." });
const expired = new PeerLinkError({ reason: "expired", message: "The link expired." });

it.effect.each<{
  readonly name: string;
  readonly status?: PeerLinkSummary["status"];
  readonly resolve?: PeerLinkError;
  readonly respond?: FakePeer["respond"];
  readonly state: "offline" | "failed";
  readonly posted: boolean;
}>([
  { name: "listed as unreachable", status: "unreachable", state: "offline", posted: false },
  { name: "unreachable when resolved", resolve: unreachable, state: "offline", posted: false },
  {
    name: "refused at the transport",
    respond: (request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
      ),
    state: "offline",
    posted: true,
  },
  { name: "expired", status: "expired", resolve: expired, state: "failed", posted: false },
  {
    name: "answering 503",
    respond: (request) => jsonResponse(request, 503, { error: "ledger_unavailable" }),
    state: "failed",
    posted: true,
  },
  {
    name: "answering 403",
    respond: (request) => jsonResponse(request, 403, { error: "linked_environments_off" }),
    state: "failed",
    posted: true,
  },
  {
    name: "answering for another machine",
    respond: (request) =>
      jsonResponse(request, 200, wireAnswer(answerOf(work, accountsRequest, readyStatus))),
    state: "failed",
    posted: true,
  },
  {
    name: "answering another view",
    respond: (request) =>
      jsonResponse(request, 200, wireAnswer(answerOf(macbook, activityRequest, readyStatus))),
    state: "failed",
    posted: true,
  },
  {
    name: "answering what is not an answer",
    respond: (request) => jsonResponse(request, 200, { totals: 3 }),
    state: "failed",
    posted: true,
  },
])(
  "a peer $name is $state, with the link's last-seen time",
  ({ status, resolve, respond, state, posted }) =>
    Effect.gen(function* () {
      yield* atNow;
      const { federation, calls } = yield* makeFederation({
        peers: [
          {
            summary: summaryOf(macbook, "MacBook", status),
            ...(resolve === undefined ? {} : { resolve: Effect.fail(resolve) }),
            ...(respond === undefined ? {} : { respond }),
          },
        ],
      });

      const read = yield* federation.read({ request: accountsRequest, reach: "fleet" });

      assert.isTrue(read.partial);
      assert.deepEqual(read.machines[1], {
        environmentId: macbook,
        label: "MacBook",
        state,
        lastSeenAt: at("2026-12-21T18:00:00.000Z"),
      });
      assert.deepEqual(
        read.answers.map((answer) => answer.environmentId),
        [here.environmentId],
      );
      assert.deepEqual(calls.posted, posted ? [macbook] : []);
      // A call that reached the peer and failed leaves its reason on the link.
      if (posted) {
        assert.deepEqual(
          calls.outcomes.map(([id]) => id),
          [macbook],
        );
        assert.isNotNull(calls.outcomes[0]![1]);
      }
    }),
);

it.effect("asks no peer while a policy turns links off here", () =>
  Effect.gen(function* () {
    yield* atNow;
    const { federation, calls } = yield* makeFederation({
      disabled: "Your administrator turned links off.",
      peers: [{ summary: summaryOf(macbook, "MacBook") }],
    });
    const read = yield* federation.read({ request: accountsRequest, reach: "fleet" });
    assert.deepEqual(
      read.machines.map((machine) => machine.environmentId),
      [here.environmentId],
    );
    assert.isFalse(read.partial);
    assert.equal(calls.listed, 0);
  }),
);

it.effect(
  "lists this machine as failed when its ledger read fails and still answers for peers",
  () =>
    Effect.gen(function* () {
      yield* atNow;
      const macbookAnswer = answerOf(macbook, accountsRequest, readyStatus);
      const { federation } = yield* makeFederation({
        read: () =>
          Effect.fail(
            new UsageLedgerStore.UsageLedgerStoreError({ operation: "query", cause: "disk" }),
          ),
        peers: [
          {
            summary: summaryOf(macbook, "MacBook"),
            respond: (request) => jsonResponse(request, 200, wireAnswer(macbookAnswer)),
          },
        ],
      });

      const read = yield* federation.read({ request: accountsRequest, reach: "fleet" });

      assert.isTrue(read.partial);
      assert.deepEqual(read.machines[0], {
        environmentId: here.environmentId,
        label: "devbox · biruk",
        state: "failed",
        lastSeenAt: null,
      });
      assert.deepEqual(read.answers, [macbookAnswer]);
    }),
);
