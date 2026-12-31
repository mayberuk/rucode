import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { PEER_LINK_USAGE_READ_ROUTE } from "@t3tools/contracts/peerLink";
import type {
  UsageFleetRead,
  UsageMachineAnswer,
  UsageReach,
  UsageReadRequest,
} from "@t3tools/contracts/usageLedger";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as OtlpUsageReceiver from "../usage/ledger/OtlpUsageReceiver.ts";
import * as UsageFederation from "../usage/ledger/UsageFederation.ts";
import * as UsageInsights from "../usage/ledger/UsageInsights.ts";
import * as UsageLedgerIngest from "../usage/ledger/UsageLedgerIngest.ts";
import * as LinkUsageHttp from "./linkUsageHttp.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "MacBook", { linkUsageRead: true });
const box = descriptorOf("environment-box", "devbox · work", { linkUsageRead: true });

const boxAnswerJson = {
  environmentId: box.environmentId,
  asOf: "2026-12-22T10:00:00.000Z",
  status: {
    state: "ready",
    reason: null,
    lastIngestAt: "2026-12-22T09:59:40.000Z",
    otelReceiver: "listening",
  },
  body: { _tag: "accounts", result: [] },
} as const;
const boxAnswer: UsageMachineAnswer = {
  ...boxAnswerJson,
  asOf: DateTime.makeUnsafe(boxAnswerJson.asOf),
  status: {
    ...boxAnswerJson.status,
    lastIngestAt: DateTime.makeUnsafe(boxAnswerJson.status.lastIngestAt),
  },
};
const boxRead = (answers: ReadonlyArray<UsageMachineAnswer>): UsageFleetRead => ({
  asOf: boxAnswer.asOf,
  partial: answers.length === 0,
  machines: [
    {
      environmentId: box.environmentId,
      label: box.label,
      state: answers.length === 0 ? "failed" : "answered",
      lastSeenAt: answers.length === 0 ? null : boxAnswer.asOf,
    },
  ],
  answers,
});

/** The box, serving its usage to its links: `reads` records each read that reached its ledger. */
const serveBox = Effect.gen(function* () {
  const reads = yield* Ref.make<
    ReadonlyArray<{ readonly request: UsageReadRequest; readonly reach: UsageReach }>
  >([]);
  const answers = yield* Ref.make<ReadonlyArray<UsageMachineAnswer>>([boxAnswer]);
  const federation = Layer.mock(UsageFederation.UsageFederation)({
    read: (input) =>
      Ref.update(reads, (seen) => [...seen, input]).pipe(
        Effect.andThen(Ref.get(answers)),
        Effect.map(boxRead),
      ),
  });
  const peer = yield* servePeer(
    box,
    Layer.empty,
    LinkUsageHttp.layer.pipe(Layer.provide(federation)),
  );
  return { ...peer, reads, answers };
});

const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  return {
    linking,
    links: Context.get(linking, PeerLinks.PeerLinks),
  };
});

const post = (url: string, headers: Record<string, string>, body: string) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const response = yield* http.execute(
      HttpClientRequest.post(`${url}${PEER_LINK_USAGE_READ_ROUTE}`).pipe(
        HttpClientRequest.setHeaders(headers),
        HttpClientRequest.bodyText(body, "application/json"),
      ),
    );
    return { status: response.status, headers: response.headers, json: yield* response.json };
  });

const accountsBody = JSON.stringify({ _tag: "accounts" });

it.effect("answers a link's usage read with this machine's answer alone", () =>
  Effect.gen(function* () {
    const b = yield* serveBox;
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b, "read-only");
    const token = (yield* a.links.resolve(box.environmentId)).token;

    const ledgerBody = {
      _tag: "ledger",
      query: {
        start: "2026-12-15T00:00:00.000Z",
        end: "2026-12-22T00:00:00.000Z",
        bucket: "day",
        groupBy: "initiative",
        filter: { accountKeys: ["none"] },
        compareWithPrevious: true,
      },
    };
    const answered = yield* post(
      b.url,
      { authorization: `Bearer ${token}` },
      JSON.stringify(ledgerBody),
    );

    assert.equal(answered.status, 200);
    assert.deepEqual(answered.json, boxAnswerJson);
    assert.equal(answered.headers["cache-control"], "no-store");
    assert.isString(answered.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]);
    assert.deepEqual(yield* Ref.get(b.reads), [
      {
        request: {
          _tag: "ledger",
          query: {
            ...ledgerBody.query,
            bucket: "day",
            groupBy: "initiative",
            start: DateTime.makeUnsafe(ledgerBody.query.start),
            end: DateTime.makeUnsafe(ledgerBody.query.end),
          },
        },
        reach: "machine",
      },
    ]);
  }).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect("refuses anything but a link's own session before reading the ledger", () =>
  Effect.gen(function* () {
    const b = yield* serveBox;
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b);
    const linkBearer = `Bearer ${(yield* a.links.resolve(box.environmentId)).token}`;
    const agent = yield* b.auth.issueMcpClientSession({
      label: "ChatGPT",
      access: "full-access",
      peerLink: false,
      client: { deviceType: "bot" },
    });
    const refusalOf = (headers: Record<string, string>, body = accountsBody) =>
      post(b.url, headers, body).pipe(
        Effect.map(({ status, json, headers: answered }) => ({
          status,
          json,
          cache: answered["cache-control"],
        })),
      );

    assert.deepEqual(yield* refusalOf({}), {
      status: 401,
      json: { error: "unauthorized" },
      cache: "no-store",
    });
    assert.deepEqual(yield* refusalOf({ authorization: "Bearer not-a-token" }), {
      status: 401,
      json: { error: "unauthorized" },
      cache: "no-store",
    });
    // An outside agent's session reads usage through `/mcp`, never here.
    assert.deepEqual(yield* refusalOf({ authorization: `Bearer ${agent.token}` }), {
      status: 403,
      json: { error: "not_a_link_session" },
      cache: "no-store",
    });
    // A browser page never holds a link's token, so no page's request is served.
    assert.deepEqual(
      yield* refusalOf({ authorization: linkBearer, origin: "https://app.t3.codes" }),
      { status: 403, json: { error: "origin_not_allowed" }, cache: "no-store" },
    );
    assert.deepEqual(yield* refusalOf({ authorization: linkBearer }, "{"), {
      status: 400,
      json: { error: "invalid_request" },
      cache: "no-store",
    });
    assert.deepEqual(
      yield* refusalOf({ authorization: linkBearer }, JSON.stringify({ _tag: "spend" })),
      { status: 400, json: { error: "invalid_request" }, cache: "no-store" },
    );
    // The link was made before the policy that turns links off here.
    Object.assign(b.settings, {
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { linkedEnvironments: false },
      },
    });
    assert.deepEqual(yield* refusalOf({ authorization: linkBearer }), {
      status: 403,
      json: { error: "linked_environments_off" },
      cache: "no-store",
    });
    assert.deepEqual(yield* Ref.get(b.reads), []);
  }).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect("answers 503 when this machine's ledger could not be read", () =>
  Effect.gen(function* () {
    const b = yield* serveBox;
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b);
    const token = (yield* a.links.resolve(box.environmentId)).token;
    yield* Ref.set(b.answers, []);

    const answered = yield* post(b.url, { authorization: `Bearer ${token}` }, accountsBody);

    assert.deepEqual(
      { status: answered.status, json: answered.json },
      { status: 503, json: { error: "ledger_unavailable" } },
    );
  }).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect("a fleet read on the linking machine reaches the box over its link", () =>
  Effect.gen(function* () {
    const b = yield* serveBox;
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b);
    const laptopAnswer: UsageMachineAnswer = {
      ...boxAnswer,
      environmentId: laptop.environmentId,
      status: { ...boxAnswer.status, otelReceiver: "off" },
    };
    const federation = Context.get(
      yield* UsageFederation.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(UsageInsights.UsageInsights)({
              read: () => Effect.succeed(laptopAnswer),
            }),
            Layer.mock(UsageLedgerIngest.UsageLedgerIngest)({
              status: () =>
                Effect.succeed({
                  state: "ready",
                  reason: null,
                  lastIngestAt: laptopAnswer.status.lastIngestAt,
                }),
            }),
            Layer.succeed(OtlpUsageReceiver.OtlpUsageReceiver, { status: "off", endpoint: null }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            Layer.succeedContext(a.linking),
          ),
        ),
        Layer.build,
      ),
      UsageFederation.UsageFederation,
    );

    const read = yield* federation.read({
      request: { _tag: "accounts", refreshStale: true },
      reach: "fleet",
    });

    assert.isFalse(read.partial);
    assert.deepEqual(read.machines, [
      {
        environmentId: laptop.environmentId,
        label: "MacBook",
        state: "answered",
        lastSeenAt: laptopAnswer.asOf,
      },
      {
        environmentId: box.environmentId,
        label: "devbox · work",
        state: "answered",
        lastSeenAt: boxAnswer.asOf,
      },
    ]);
    assert.deepEqual(read.answers, [laptopAnswer, boxAnswer]);
    // The box answers for itself; it never fans the read out to its own links.
    assert.deepEqual(yield* Ref.get(b.reads), [
      { request: { _tag: "accounts", refreshStale: true }, reach: "machine" },
    ]);
    const link = yield* a.links.get(box.environmentId);
    assert.equal(link._tag === "Some" ? link.value.lastError : "missing", null);
  }).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);
