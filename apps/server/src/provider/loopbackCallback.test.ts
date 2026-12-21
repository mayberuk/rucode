import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as TestClock from "effect/testing/TestClock";
import type * as Undici from "undici";

import { loadUndici } from "../outboundHttp.ts";
import {
  classifyPastedSignIn,
  forwardLoopbackCallback,
  LoopbackCallbackInstanceId,
} from "./loopbackCallback.ts";

const instanceId = ProviderInstanceId.make("codex_account_2");
const authorize = (redirect: string) =>
  `https://provider.test/authorize?redirect_uri=${encodeURIComponent(redirect)}`;
const CALLBACK = "http://localhost:1455/auth/callback?code=mock%2Bcode&state=s#fragment";
const AUTHORIZATION = authorize("http://localhost:1455/auth/callback");
const FORWARDED = "http://127.0.0.1:1455/auth/callback?code=mock%2Bcode&state=s";
const forward = () =>
  forwardLoopbackCallback(new URL(CALLBACK)).pipe(
    Effect.provideService(LoopbackCallbackInstanceId, instanceId),
  );
const DELIVERY_ERROR = {
  instanceId,
  operation: "complete",
  detail:
    "Could not reach the sign-in callback. Check that sign-in is still running and try again.",
  cause: undefined,
};

it.each(["localhost", "127.0.0.1", "[::1]"])("accepts a matching callback on %s", (host) => {
  const address = `http://${host}:1455/auth/callback?code=mock&state=s`;
  const submission = classifyPastedSignIn(` ${address} `, AUTHORIZATION);
  if (submission._tag !== "callback")
    return assert.fail(`Expected a callback, got ${submission._tag}`);
  assert.strictEqual(submission.url.href, address);
});

it.each([
  ["another port", "http://localhost:1456/auth/callback?code=mock", AUTHORIZATION],
  ["another path", "http://localhost:1455/auth/callback/extra", AUTHORIZATION],
  ["a non-loopback host", "http://localhost.example.test:1455/auth/callback", AUTHORIZATION],
  ["HTTPS", "https://localhost:1455/auth/callback", AUTHORIZATION],
  ["a non-HTTP scheme", "mailto:mock", AUTHORIZATION],
  ["no authorization URL", CALLBACK, null],
  ["a malformed authorization URL", CALLBACK, "bad-url"],
  ["no redirect URI", CALLBACK, "https://provider.test/authorize"],
  ["a malformed redirect URI", CALLBACK, authorize("bad-url")],
  ["a non-loopback redirect URI", CALLBACK, authorize("http://external.test:1455/auth/callback")],
  ["an HTTPS redirect URI", CALLBACK, authorize("https://localhost:1455/auth/callback")],
] as const)("refuses URLs with %s", (_, address, authorization) => {
  assert.deepEqual(classifyPastedSignIn(address, authorization), { _tag: "foreignAddress" });
});

it("preserves a trimmed code when the paste is not an address", () => {
  assert.deepEqual(classifyPastedSignIn(" mock-code ", AUTHORIZATION), {
    _tag: "code",
    code: "mock-code",
  });
});

it.effect.each([302, 500])("treats HTTP %s as delivered with one direct local GET", (status) =>
  Effect.gen(function* () {
    const dispatchers: Undici.Agent[] = [];
    const fetch: typeof globalThis.fetch = (input, init) => {
      assert.strictEqual(String(input), FORWARDED);
      assert.strictEqual(init?.method, "GET");
      assert.strictEqual(init?.redirect, "manual");
      assert.isFalse(new Headers(init?.headers).has("traceparent"));
      const dispatcher = (init as Undici.RequestInit | undefined)?.dispatcher;
      assert.instanceOf(dispatcher, loadUndici().Agent);
      dispatchers.push(dispatcher as Undici.Agent);
      return Promise.resolve(
        new Response(null, {
          status,
          headers: { location: "https://elsewhere.test/" },
        }),
      );
    };
    const result = yield* forward().pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
    assert.isUndefined(result);
    assert.lengthOf(dispatchers, 1);
    assert.isTrue(dispatchers[0]!.destroyed);
  }),
);

it.effect("reports a safe setup error when the local listener cannot be reached", () =>
  Effect.gen(function* () {
    const client = HttpClient.make((request, url) => {
      assert.strictEqual(request.method, "GET");
      assert.strictEqual(url.href, FORWARDED);
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
      );
    });
    const error = yield* forward().pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.flip,
    );
    assert.deepEqual(
      {
        instanceId: error.instanceId,
        operation: error.operation,
        detail: error.detail,
        cause: error.cause,
      },
      DELIVERY_ERROR,
    );
  }),
);

it.effect("times out an unanswered callback at ten seconds and aborts the request", () =>
  Effect.gen(function* () {
    const requested = yield* Deferred.make<AbortSignal>();
    const finished = yield* Deferred.make<void>();
    const client = HttpClient.make((request, url, signal) => {
      assert.strictEqual(request.method, "GET");
      assert.strictEqual(url.href, FORWARDED);
      return Deferred.succeed(requested, signal).pipe(Effect.andThen(Effect.never));
    });
    const delivery = yield* forward().pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.ensuring(Deferred.succeed(finished, undefined)),
      Effect.flip,
      Effect.forkScoped,
    );
    const signal = yield* Deferred.await(requested);
    yield* TestClock.adjust("9999 millis");
    assert.isFalse(yield* Deferred.isDone(finished));
    assert.isFalse(signal.aborted);
    yield* TestClock.adjust("1 millis");
    assert.isTrue(yield* Deferred.isDone(finished));
    assert.isTrue(signal.aborted);
    const error = yield* Fiber.join(delivery);
    assert.deepEqual(
      {
        instanceId: error.instanceId,
        operation: error.operation,
        detail: error.detail,
        cause: error.cause,
      },
      DELIVERY_ERROR,
    );
  }),
);
