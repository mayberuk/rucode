import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthRequestsAnswerScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  PendingInboxAlreadyAnsweredError,
  PendingInboxNotAnswerableError,
  PendingInboxNotFoundError,
  type PendingInboxAnswer,
} from "@t3tools/contracts/pendingRequestInbox";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ProjectionStoreReadError } from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PendingRequestInbox from "./PendingRequestInbox.ts";
import * as PendingRequestsHttp from "./http.ts";

class PendingRequestsTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.pendingRequests,
) {}

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-pending-requests-http-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const threadId = ThreadId.make("thread:desk");
const accept = { type: "decision", decision: "accept" } satisfies PendingInboxAnswer;
const createdAt = "2026-12-14T18:00:00.000Z";

// Each request id scripts one service outcome; any other argument is a wiring bug.
const answerOutcomes = {
  "request:ok": Effect.succeed({ outcome: "answered" as const }),
  "request:taken": Effect.fail(
    new PendingInboxAlreadyAnsweredError({ code: "already_answered", status: "expired" }),
  ),
  "request:missing": Effect.fail(new PendingInboxNotFoundError({ code: "not_found" })),
  "request:typed": Effect.fail(
    new PendingInboxNotAnswerableError({ code: "not_answerable", reason: "typed_answer_needed" }),
  ),
  "request:broken": Effect.fail(new ProjectionStoreReadError({ threadId })),
} as const;

const fixture = Effect.fnUntraced(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const clock = yield* Clock.Clock;
  const calls: Array<string> = [];
  const inbox = PendingRequestInbox.PendingRequestInbox.of({
    list: () =>
      Effect.sync(() => calls.push("list")).pipe(
        Effect.as({
          items: [
            {
              threadId,
              requestId: RuntimeRequestId.make("request:ok"),
              projectName: "Alpha",
              threadTitle: "Ship it",
              createdAt: DateTime.makeUnsafe(createdAt),
              answerable: true,
              prompt: {
                type: "approval" as const,
                requestKind: "command" as const,
                prompt: "make clean",
                reason: null,
              },
            },
          ],
        }),
      ),
    answer: (input) =>
      Effect.gen(function* () {
        calls.push(`answer:${input.requestId}`);
        const outcome = answerOutcomes[input.requestId as keyof typeof answerOutcomes];
        if (outcome === undefined || input.threadId !== threadId) {
          return yield* Effect.die(`unexpected answer arguments ${JSON.stringify(input)}`);
        }
        assert.deepStrictEqual(input.body, accept);
        return yield* outcome;
      }),
  });
  const routes = HttpApiBuilder.layer(PendingRequestsTestApi).pipe(
    Layer.provide(PendingRequestsHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
    Layer.provide(Layer.succeed(PendingRequestInbox.PendingRequestInbox, inbox)),
    Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
    Layer.provide(HttpServer.layerServices),
  );
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
    (web) => Effect.promise(() => web.dispose()),
  );
  const send = (path: string, init: { readonly token?: string; readonly body?: unknown } = {}) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://192.168.8.10:3780${path}`, {
          method: init.body === undefined ? "GET" : "POST",
          headers: {
            ...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
            ...(init.body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        cacheControl: response.headers.get("cache-control"),
        body: text === "" ? undefined : (JSON.parse(text) as unknown),
      };
    });
  const issue = (scopes: ReadonlyArray<AuthEnvironmentScope>, ttl?: Duration.Duration) =>
    auth.issueSession({ scopes, label: "Desk panel", ...(ttl === undefined ? {} : { ttl }) });
  const list = (token?: string) =>
    send("/api/pending-requests", token === undefined ? {} : { token });
  const answer = (requestId: string, token?: string, body: unknown = accept) =>
    send(
      `/api/pending-requests/${encodeURIComponent(threadId)}/${encodeURIComponent(requestId)}/answer`,
      {
        body,
        ...(token === undefined ? {} : { token }),
      },
    );
  return { auth, calls, issue, list, answer };
});

const layerTest = Layer.mergeAll(layerEnvironmentAuth, NodeServices.layer);

it.effect("serves the list and answers to a credential holding only requests:answer", () =>
  Effect.gen(function* () {
    const { calls, issue, list, answer } = yield* fixture();
    const panel = yield* issue([AuthRequestsAnswerScope]);

    assert.deepStrictEqual(yield* list(panel.token), {
      status: 200,
      cacheControl: "no-store",
      body: {
        items: [
          {
            threadId: "thread:desk",
            requestId: "request:ok",
            projectName: "Alpha",
            threadTitle: "Ship it",
            createdAt,
            answerable: true,
            prompt: {
              type: "approval",
              requestKind: "command",
              prompt: "make clean",
              reason: null,
            },
          },
        ],
      },
    });
    assert.deepStrictEqual(yield* answer("request:ok", panel.token), {
      status: 200,
      cacheControl: "no-store",
      body: { outcome: "answered" },
    });
    assert.deepStrictEqual(calls, ["list", "answer:request:ok"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("answers each refusal with its status and body", () =>
  Effect.gen(function* () {
    const { calls, issue, answer } = yield* fixture();
    const panel = yield* issue([AuthRequestsAnswerScope]);
    const refusals = [
      ["request:taken", 409, { code: "already_answered", status: "expired" }],
      ["request:missing", 404, { code: "not_found" }],
      ["request:typed", 422, { code: "not_answerable", reason: "typed_answer_needed" }],
    ] as const;
    for (const [requestId, status, body] of refusals) {
      const response = yield* answer(requestId, panel.token);
      assert.deepStrictEqual([response.status, response.body], [status, body]);
    }
    const broken = yield* answer("request:broken", panel.token);
    assert.strictEqual(broken.status, 500);
    assert.deepInclude(broken.body, { code: "internal_error", reason: "internal_error" });
    assert.deepStrictEqual(calls, [
      "answer:request:taken",
      "answer:request:missing",
      "answer:request:typed",
      "answer:request:broken",
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects a body that is neither answers nor accept or decline before the service", () =>
  Effect.gen(function* () {
    const { calls, issue, answer } = yield* fixture();
    const panel = yield* issue([AuthRequestsAnswerScope]);
    for (const body of [
      { type: "decision", decision: "acceptAlways" },
      { type: "decision", decision: "accept", answers: {} },
      { type: "answers", answers: { color: 1 } },
      { type: "feedback", text: "do it differently" },
    ]) {
      assert.strictEqual((yield* answer("request:ok", panel.token, body)).status, 400);
    }
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a missing credential and one without requests:answer", () =>
  Effect.gen(function* () {
    const { calls, issue, list, answer } = yield* fixture();
    for (const response of [yield* list(), yield* answer("request:ok")]) {
      assert.strictEqual(response.status, 401);
    }
    for (const scopes of [
      [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      AuthStandardClientScopes,
    ]) {
      const operator = yield* issue(scopes);
      for (const response of [
        yield* list(operator.token),
        yield* answer("request:ok", operator.token),
      ]) {
        assert.strictEqual(response.status, 403);
        assert.deepInclude(response.body, {
          code: "insufficient_scope",
          requiredScope: AuthRequestsAnswerScope,
          requiredPermission: AuthRequestsAnswerScope,
        });
      }
    }
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses the panel credential once it is revoked or expired", () =>
  Effect.gen(function* () {
    const { auth, calls, issue, list, answer } = yield* fixture();
    const revoked = yield* issue([AuthRequestsAnswerScope]);
    const expiring = yield* issue([AuthRequestsAnswerScope], Duration.minutes(5));
    assert.strictEqual((yield* list(revoked.token)).status, 200);
    assert.strictEqual((yield* list(expiring.token)).status, 200);

    assert.isTrue(yield* auth.revokeSession(revoked.sessionId));
    for (const response of [
      yield* list(revoked.token),
      yield* answer("request:ok", revoked.token),
    ]) {
      assert.strictEqual(response.status, 401);
    }

    yield* TestClock.adjust(Duration.minutes(6));
    for (const response of [
      yield* list(expiring.token),
      yield* answer("request:ok", expiring.token),
    ]) {
      assert.strictEqual(response.status, 401);
    }
    assert.deepStrictEqual(calls, ["list", "list"]);
  }).pipe(Effect.provide(layerTest)),
);
