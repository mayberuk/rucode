import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Logger from "effect/Logger";


const Result = Schema.Struct({ modes: Schema.String });
const toolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Returns this request's mode limits.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("hold", {
    description: "Holds a tool request open.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

const hereDescriptor = descriptorOf("environment-a", "A");
const layerHere = Layer.succeed(
  ServerEnvironment.ServerEnvironment,
  ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(hereDescriptor.environmentId),
    getDescriptor: Effect.succeed(hereDescriptor),
  }),
);

const layerFixedPeerLink = (
  box: ReturnType<typeof descriptorOf>,
  overrides: Partial<PeerLinks.PeerLinks["Service"]> = {},
) =>
  Layer.succeed(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.of({
      link: () => Effect.die("unused"),
      linkUnlessLinked: () => Effect.die("unused"),
      list: Effect.succeed([]),
      names: Effect.succeed([]),
      get: () => Effect.succeedNone,
      unlink: () => Effect.die("unused"),
      resolve: () =>
        Effect.succeed({
          link: {
            environmentId: box.environmentId,
            label: box.label,
            urls: ["https://peer.example"],
            access: "auto",
            linkedAt: DateTime.makeUnsafe(0),
            expiresAt: DateTime.makeUnsafe(1),
            lastReachedAt: null,
            lastError: null,
          },
          url: "https://peer.example",
          token: "fixture",
          capabilities: box.capabilities,
        }),
      recordOutcome: () => Effect.void,
      recordExpiry: () => Effect.void,
      inspect: () => Effect.succeed({ label: box.label, savedLogin: true, lastRefusal: null }),
      ...overrides,
    }),
  );

/** A client whose linked peer is at a remote address, answered by `http`. */
const clientThrough = Effect.fn(function* (
  http: HttpClient.HttpClient,
  links: Partial<PeerLinks.PeerLinks["Service"]> = {},
) {
  const box = descriptorOf("environment-box", "Box");
  const context = yield* Layer.build(
    PeerMcpClient.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, http),
          layerHere,
          layerFixedPeerLink(box, links),
        ),
      ),
    ),
  );
  return Context.get(context, PeerMcpClient.PeerMcpClient);
});

/** One `probe` call through such a client. */
const probeThrough = (
  http: HttpClient.HttpClient,
  links: Partial<PeerLinks.PeerLinks["Service"]> = {},
) =>
  Effect.map(clientThrough(http, links), (client) =>
    client.call({
      environmentId: EnvironmentId.make("environment-box"),
      tool: "probe",
      arguments: {},
      limits: { runtimeMode: "approval-required", interactionMode: "plan" },
      success: Result,
    }),
  );

const probeResult = JSON.stringify({
  result: { content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }] },
});

it.effect("reuses an initialized session before its first call finishes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const modes = McpInvocationContext.McpInvocationContext.pipe(
        Effect.map((scope) => {
          const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
          return { modes: `${ceiling.runtimeMode}/${ceiling.interactionMode}` };
        }),
      );
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => modes),
        hold: McpToolAccess.reads(() =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(modes),
          ),
        ),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      const held = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "hold",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: Result,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      const before = (yield* Ref.get(b.bearers)).length;
      expect(
        yield* client.call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: Result,
        }),
      ).toEqual({ modes: "approval-required/plan" });
      // One tool POST; no second initialize or initialized notification.
      expect((yield* Ref.get(b.bearers)).length - before).toBe(1);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(held)).toEqual({ modes: "auto/default" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps the expiry the peer answers with, so a used link outlives its first 30 days", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      const linked = yield* linkTo(links, b);
      const day = 24 * 60 * 60 * 1000;
      const call = client.call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: Result,
      });
      const storedExpiry = links
        .get(box.environmentId)
        .pipe(
          Effect.map((link) => (Option.isSome(link) ? link.value.expiresAt.epochMilliseconds : 0)),
        );
      const expiryThere = b.linkedSessions.pipe(
        Effect.map((sessions) => sessions[0]?.expiresAt.epochMilliseconds),
      );
      const linkedAt = linked.linkedAt.epochMilliseconds;
      expect(yield* storedExpiry).toBe(linkedAt + 30 * day);

      yield* TestClock.adjust("20 days");
      yield* call;
      expect(yield* expiryThere).toBe(linkedAt + 50 * day);
      expect(yield* storedExpiry).toBe(linkedAt + 50 * day);

      yield* TestClock.adjust("20 days");
      expect(yield* call).toEqual({ modes: "" });
      expect(yield* storedExpiry).toBe(linkedAt + 70 * day);

      // Idle for the whole window, the link expires on both sides.
      yield* TestClock.adjust("30 days");
      expect((yield* call.pipe(Effect.flip)).code).toBe("capability_denied");
      expect((yield* links.list)[0]?.status).toBe("expired");
      expect(yield* b.linkedSessions).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("renews a missing peer session once and reuses its replacement", () =>
  Effect.gen(function* () {
    const sessionHeaders: Array<string | undefined> = [];
    const statuses = [200, 202, 404, 200, 202, 200, 200, 200];
    const outcomes: Array<Outcome> = [];
    const expiries: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const index = sessionHeaders.length;
        sessionHeaders.push(request.headers["mcp-session-id"]);
        const status = statuses[index];
        if (status === undefined) throw new Error("Unexpected retry");
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            index === 7
              ? "{}"
              : index >= 5
                ? JSON.stringify({
                    result: {
                      content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }],
                    },
                  })
                : "",
            {
              status,
              headers:
                index === 0
                  ? {
                      "mcp-session-id": "old",
                      [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: "1970-01-02T00:00:00.000Z",
                    }
                  : index === 3
                    ? { "mcp-session-id": "renewed" }
                    : {},
            },
          ),
        );
      }),
    );
    const probe = yield* probeThrough(http, {
      recordOutcome: (_, outcome) => Effect.sync(() => outcomes.push(outcome)),
      recordExpiry: (_, expiresAt) =>
        Effect.sync(() => expiries.push(DateTime.formatIso(expiresAt))),
    });
    for (let call = 0; call < 2; call++) {
      expect(yield* probe).toEqual({ modes: "approval-required/plan" });
    }
    // An answer with neither a result nor an error is the link's problem, not the call's.
    const empty = yield* probe.pipe(Effect.flip);
    expect(outcomes).toEqual([
      { error: null },
      { error: null },
      { error: empty.message, reason: "version_skew" },
    ]);
    // Only the handshake answered with an expiry, and it is kept.
    expect(expiries).toEqual(["1970-01-02T00:00:00.000Z"]);
    expect(sessionHeaders).toEqual([
      undefined,
      "old",
      "old",
      undefined,
      "renewed",
      "renewed",
      "renewed",
      "renewed",
    ]);
  }),
);

it.effect("bounds the session handshake, not a tool call that waits longer", () =>
  Effect.gen(function* () {
    const arrived = yield* Queue.unbounded<number>();
    const answer = yield* Deferred.make<void>();
    let requests = 0;
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const index = requests++;
        yield* Queue.offer(arrived, index);
        // The first initialize, then the next initialized notification, never answer;
        // the third session's tool call answers late.
        if (index === 0 || index === 2) return yield* Effect.never;
        if (index === 5) yield* Deferred.await(answer);
        return HttpClientResponse.fromWeb(
          request,
          new Response(index === 5 ? probeResult : "", {
            status: index === 4 ? 202 : 200,
            headers: { "mcp-session-id": "session" },
          }),
        );
      }),
    );
    const probe = yield* probeThrough(http);

    for (const requestsBeforeStall of [1, 2]) {
      const stalled = yield* probe.pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.takeN(arrived, requestsBeforeStall);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(stalled)).toMatchObject({
        code: "orchestration_error",
        message: expect.stringMatching(/did not start a session.*Retry once in a moment/),
      });
    }

    const waiting = yield* Effect.forkScoped(probe);
    yield* Queue.takeN(arrived, 3);
    yield* TestClock.adjust(Duration.minutes(1));
    yield* Deferred.succeed(answer, undefined);
    expect(yield* Fiber.join(waiting)).toEqual({ modes: "approval-required/plan" });
  }),
);

type Outcome = Parameters<PeerLinks.PeerLinks["Service"]["recordOutcome"]>[1];

/** Answers each request in order with a status, or drops the connection for "drop". */
const answering = (answers: ReadonlyArray<number | "drop">) => {
  let requests = 0;
  return HttpClient.make((request) => {
    const answer = answers[requests++];
    if (answer === undefined) return Effect.die("Unexpected retry");
    return answer === "drop"
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "ECONNRESET" }),
          }),
        )
      : Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("", { status: answer, headers: { "mcp-session-id": "session" } }),
          ),
        );
  });
};

it.effect.each([
  {
    name: "a peer no address answers as",
    answers: [],
    silent: true,
    says: [
      /^Box did not answer at https:\/\/peer\.example, https:\/\/box\.example\. /,
      /the call did not run there/,
      /Retrying right away rarely helps/,
    ],
  },
  {
    name: "a session that never starts",
    answers: ["drop"],
    says: [/did not start a session/, /The call did not run there/, /Retry once/],
  },
  {
    name: "a gateway error before the session starts",
    answers: [502],
    says: [/answered HTTP 502 instead of RuCode/, /The call did not run there/, /Retry once/],
  },
  {
    name: "a reply lost after the tool request left",
    answers: [200, 202, "drop"],
    says: [/dropped before its reply arrived/, /may still have run there/, /Retry a read once/],
  },
  {
    name: "a tunnel timeout on the tool request",
    answers: [200, 202, 524],
    says: [/answered HTTP 524 instead of RuCode/, /may still have run there/, /Retry a read once/],
  },
] as const)("tells the agent what failed and whether to retry: $name", (failure) =>
  Effect.gen(function* () {
    const outcomes: Array<Outcome> = [];
    const probe = yield* probeThrough(answering(failure.answers), {
<<<<<<< ours
      recordOutcome: (_environmentId, outcome) => Effect.sync(() => outcomes.push(outcome)),
||||||| base
      recordOutcome: (_environmentId, outcome) => Effect.sync(() => outcomes.push(outcome.error)),
=======
      recordOutcome: (_environmentId, outcome) => Effect.sync(() => outcomes.push(outcome.error)),
      ...("silent" in failure
        ? {
            resolve: () =>
              Effect.fail(
                PeerLinks.LinkedPeerSilent.at({
                  label: "Box",
                  urls: ["https://peer.example", "https://box.example"],
                }),
              ),
          }
        : {}),
>>>>>>> theirs
    });
    const failed = yield* Effect.flip(probe);
    // Still the code RemoteDelegation follows again, unlike a revoked or expired link.
    expect(failed.code).toBe("orchestration_error");
    for (const said of failure.says) expect(failed.message).toMatch(said);
    // A user is shown the same failure without the last pattern, the advice to the agent.
    const diagnosis = PeerMcpClient.isPeerTransportFailure(failed) ? failed.diagnosis : "";
    for (const said of failure.says.slice(0, -1)) expect(diagnosis).toMatch(said);
    expect(diagnosis).not.toMatch(failure.says.at(-1)!);
    // A lost transport says nothing lasting about the link, so the listing stays clean.
    expect(outcomes).toEqual([{ error: failed.message, reason: "offline", transient: true }]);
  }),
);

it.effect.each([
  {
    name: "a revoked link",
    answers: [401],
    code: "capability_denied",
    reason: "credential_rejected",
  },
  {
    name: "links off there",
    answers: [403],
    code: "orchestration_error",
    reason: "credential_rejected",
  },
  {
    name: "a link revoked after the session started",
    answers: [200, 202, 401],
    code: "capability_denied",
    reason: "credential_rejected",
  },
  {
    name: "an answer that does not decode",
    answers: [200, 202, 200],
    code: "orchestration_error",
    reason: "version_skew",
  },
] as const)("records and logs why a call failed: $name", ({ answers, code, reason }) =>
  Effect.gen(function* () {
    const outcomes: Array<Outcome> = [];
    const logged: Array<unknown> = [];
    const logger = Logger.make(({ logLevel, message }) => logged.push({ logLevel, message }));
    const probe = yield* probeThrough(answering(answers), {
      recordOutcome: (_environmentId, outcome) => Effect.sync(() => outcomes.push(outcome)),
    });
    const failed = yield* Effect.flip(probe).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
    expect(failed.code).toBe(code);
    expect(outcomes).toEqual([{ error: failed.message, reason }]);
    expect(logged).toEqual([
      {
        logLevel: "Warn",
        message: [
          "peer link refused a call",
          { environmentId: EnvironmentId.make("environment-box"), reason },
        ],
      },
    ]);
  }),
);

it.effect.each([
  { name: "a rejected credential", answers: [401], reason: "credential_rejected" },
  { name: "links off there", answers: [403], reason: "credential_rejected" },
  { name: "a gateway error", answers: [502], reason: "offline" },
  { name: "no answer", answers: ["drop"], reason: "offline" },
  { name: "a gateway error after initialize", answers: [200, 503], reason: "offline" },
  { name: "an answer it does not know", answers: [400], reason: "version_skew" },
  { name: "a working link", answers: [200, 202], reason: null },
] as const)(
  "diagnoses the initialize, calling no tool and recording nothing: $name",
  ({ answers, reason }) =>
    Effect.gen(function* () {
      // `answering` dies on a request past its list, such as a tool call.
      const client = yield* clientThrough(answering(answers), {
        recordOutcome: () => Effect.die("a diagnosis records nothing"),
        recordExpiry: () => Effect.die("a diagnosis records nothing"),
      });
      const diagnosis = yield* client.diagnose(EnvironmentId.make("environment-box"));
      expect(diagnosis.reason).toBe(reason);
      expect(diagnosis.reachableOrigin).toBe("https://peer.example");
    }),
);
