import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, type ProviderAuthState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeCodexCliAuth } from "./CodexCliAuth.ts";

const instanceId = ProviderInstanceId.make("codex");
const apiKey = "sk-test-secret-value";
const AUTHORIZATION_URL =
  "https://auth.openai.com/oauth/authorize?state=s&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";
const CALLBACK_URL = "http://localhost:1455/auth/callback?code=mock%2Bcode&state=s";
const FORWARDED_URL = "http://127.0.0.1:1455/auth/callback?code=mock%2Bcode&state=s";

const callbackPeer = `
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.env.T3_CODEX_LOGIN_LOG;
writeFileSync(log + ".pid", String(process.pid));
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let signedIn = false;
process.on("SIGUSR2", () => {
  send({ method: "account/login/completed", params: { loginId: "other-login", success: false, error: "x" } });
  signedIn = true;
  send({ method: "account/login/completed", params: { loginId: "login-browser", success: true, error: null } });
});

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(log, JSON.stringify({ method, params }) + "\\n");
  if (method === "initialized" && id === undefined) return;
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      return reply({ userAgent: "mock-codex", codexHome: "/tmp", platformFamily: "unix", platformOs: "linux" });
    case "account/login/start":
      if (JSON.stringify(params) !== '{"type":"chatgpt"}') break;
      return reply({ type: "chatgpt", loginId: "login-browser", authUrl: ${JSON.stringify(AUTHORIZATION_URL)} });
    case "account/read":
      if (JSON.stringify(params) !== '{"refreshToken":false}') break;
      return reply({ account: signedIn ? { type: "chatgpt", email: "", planType: "pro" } : null, requiresOpenaiAuth: true });
    case "account/login/cancel":
      if (JSON.stringify(params) !== '{"loginId":"login-browser"}') break;
      return reply({ status: "canceled" });
  }
  throw new Error("Unexpected Codex request: " + line);
});
`;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const makeHarness = Effect.fn("CodexCliAuth.test.makeHarness")(function* (
  scenario: "complete" | "hang" | "deviceCodeDisabled" | "rejectApiKey" | "pasteCallback",
  options: { readonly missingBinary?: boolean } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-login-" });
  const log = path.join(dir, "requests.jsonl");
  const binaryPath = path.join(dir, "codex");
  const peer =
    scenario === "pasteCallback"
      ? path.join(dir, "callbackPeer.mjs")
      : path.join(import.meta.dirname, "testFixtures", "codexLoginMockPeer.mjs");
  if (scenario === "pasteCallback") yield* fileSystem.writeFileString(peer, callbackPeer);
  yield* fileSystem.writeFileString(
    binaryPath,
    `#!/bin/sh\nexec "${process.execPath}" "${peer}" "$@"\n`,
  );
  yield* fileSystem.chmod(binaryPath, 0o755);
  const callbackRequests: Array<{ method: string; url: string }> = [];
  const http = HttpClient.make((request, url) =>
    Effect.sync(() => {
      assert.strictEqual(scenario, "pasteCallback");
      assert.deepEqual(
        { method: request.method, url: url.href },
        { method: "GET", url: FORWARDED_URL },
      );
      callbackRequests.push({ method: request.method, url: url.href });
      return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
    }),
  );
  let changed = 0;
  const controller = yield* makeCodexCliAuth({
    instanceId,
    credentialKey: "codex:test",
    launch: {
      binaryPath: options.missingBinary ? path.join(dir, "missing-codex") : binaryPath,
      homePath: dir,
      environment: { T3_CODEX_LOGIN_LOG: log, T3_CODEX_LOGIN_SCENARIO: scenario },
    },
    onChanged: Effect.sync(() => {
      changed += 1;
    }),
  }).pipe(Effect.provide(Layer.succeed(HttpClient.HttpClient, http)));
  const phase = (phase: ProviderAuthState["phase"]) =>
    controller.subscribe("owner").pipe(
      Stream.filter((state) => state.phase === phase),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const requests = fileSystem.readFileString(log).pipe(
    Effect.map((text) =>
      text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { method: string; params?: unknown }),
    ),
  );
  const pid = fileSystem.readFileString(`${log}.pid`).pipe(Effect.map(Number));
  return { controller, phase, requests, pid, callbackRequests, changed: () => changed };
});

const provide = Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer));

it.live("completes ChatGPT browser sign-in on the matching login notification", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness("complete");
    yield* h.controller.start("owner", undefined, undefined, undefined, "server");
    const done = yield* h.phase("succeeded");
    assert.strictEqual(done.credentialOwner, "provider");
    assert.strictEqual(h.changed(), 1);
    const methods = (yield* h.requests).map((request) => request.method);
    assert.deepEqual(methods.slice(1), ["initialized", "account/login/start", "account/read"]);
    assert.deepEqual((yield* h.requests)[2]!.params, { type: "chatgpt" });
  }).pipe(Effect.scoped, provide),
);

it.live("forwards a pasted browser callback and waits for Codex to report completion", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness("pasteCallback");
    yield* h.controller.start("owner", undefined, undefined, undefined, "server");
    const prompt = yield* h.phase("waiting");
    assert.deepEqual(prompt.interaction, {
      type: "browser",
      id: "browser",
      url: AUTHORIZATION_URL,
      requiresConsent: false,
      acceptsCallback: true,
    });
    const submitted = yield* h.controller.complete("owner", {
      flowId: prompt.flowId!,
      callbackUrl: CALLBACK_URL,
    });
    assert.deepEqual(submitted, prompt);
    assert.deepEqual(h.callbackRequests, [{ method: "GET", url: FORWARDED_URL }]);
    assert.strictEqual(h.changed(), 0);
    assert.deepEqual((yield* h.requests).slice(1), [
      { method: "initialized" },
      { method: "account/login/start", params: { type: "chatgpt" } },
    ]);
    process.kill(yield* h.pid, "SIGUSR2");
    assert.strictEqual((yield* h.phase("succeeded")).credentialOwner, "provider");
    assert.strictEqual(h.changed(), 1);
    assert.deepEqual((yield* h.requests).slice(3), [
      { method: "account/read", params: { refreshToken: false } },
    ]);
  }).pipe(Effect.scoped, provide),
);

it.live.each([
  [
    "a different callback",
    "http://localhost:1455/other?code=mock",
    "That address isn't this sign-in's callback. Paste the code, or the address the browser ended on.",
  ],
  ["a code", "mock-code", "Paste the address the browser ended on."],
] as const)("refuses %s during browser sign-in", ([, callbackUrl, detail]) =>
  Effect.gen(function* () {
    const h = yield* makeHarness("pasteCallback");
    yield* h.controller.start("owner", undefined, undefined, undefined, "server");
    const prompt = yield* h.phase("waiting");
    const error = yield* Effect.flip(
      h.controller.complete("owner", { flowId: prompt.flowId!, callbackUrl }),
    );
    assert.deepEqual(
      { instanceId: error.instanceId, operation: error.operation, detail: error.detail },
      { instanceId, operation: "complete", detail },
    );
    assert.deepEqual(yield* h.phase("waiting"), prompt);
    assert.deepEqual(h.callbackRequests, []);
    assert.strictEqual((yield* h.controller.cancel("owner", prompt.flowId!)).phase, "cancelled");
  }).pipe(Effect.scoped, provide),
);

it.live.each([
  [
    "server",
    {
      type: "browser",
      id: "browser",
      url: "https://auth.openai.com/oauth/authorize?state=s",
      requiresConsent: false,
      acceptsCallback: true,
    },
  ],
  [
    "client",
    {
      type: "deviceCode",
      id: "deviceCode",
      url: "https://auth.openai.com/codex/device",
      userCode: "ABCD-1234",
    },
  ],
  [
    undefined,
    {
      type: "deviceCode",
      id: "deviceCode",
      url: "https://auth.openai.com/codex/device",
      userCode: "ABCD-1234",
    },
  ],
] as const)(
  "publishes the %s callback step and cancel stops the Codex login",
  ([callbackMode, interaction]) =>
    Effect.gen(function* () {
      const h = yield* makeHarness("hang");
      const started = yield* h.controller.start(
        "owner",
        undefined,
        undefined,
        undefined,
        callbackMode,
      );
      const waiting = yield* h.phase("waiting");
      assert.deepEqual(waiting.interaction, interaction);
      if (interaction.type === "deviceCode") {
        const error = yield* Effect.flip(
          h.controller.complete("owner", {
            flowId: started.flowId!,
            callbackUrl: CALLBACK_URL,
          }),
        );
        assert.strictEqual(error.detail, "This sign-in does not accept a redirect URL.");
        assert.deepEqual(h.callbackRequests, []);
      }
      const pid = yield* h.pid;
      yield* h.controller.cancel("owner", started.flowId!);
      const cancel = (yield* h.requests).find(
        (request) => request.method === "account/login/cancel",
      );
      assert.deepEqual(cancel?.params, {
        loginId: callbackMode === "server" ? "login-browser" : "login-device",
      });
      assert.isFalse(isAlive(pid));
      assert.strictEqual(h.changed(), 0);
    }).pipe(Effect.scoped, provide),
);

it.live("explains how to enable device code sign-in when ChatGPT refuses it", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness("deviceCodeDisabled");
    yield* h.controller.start("owner", undefined, "chatgpt", undefined, "client");
    const failed = yield* h.phase("failed");
    assert.include(failed.message, "Turn on device code sign-in for Codex in ChatGPT security");
  }).pipe(Effect.scoped, provide),
);

it.live("signs in with an API key without exposing it on failure", () =>
  Effect.gen(function* () {
    for (const scenario of ["complete", "rejectApiKey"] as const) {
      const h = yield* makeHarness(scenario);
      const started = yield* h.controller.start("owner", undefined, "apiKey");
      const waiting = yield* h.phase("waiting");
      assert.deepEqual(waiting.interaction, {
        type: "credentials",
        id: "apiKey",
        fields: [{ name: "apiKey", label: "OpenAI API key", secret: true }],
      });
      yield* h.controller.respond!("owner", {
        instanceId,
        flowId: started.flowId!,
        interactionId: "apiKey",
        response: { type: "credentials", values: { apiKey: ` ${apiKey} ` } },
      });
      if (scenario === "complete") {
        yield* h.phase("succeeded");
        assert.strictEqual(h.changed(), 1);
      } else {
        const failed = yield* h.phase("failed");
        assert.strictEqual(failed.message, "Codex did not accept the API key.");
        assert.notInclude(JSON.stringify(failed), apiKey);
      }
      const login = (yield* h.requests).find((request) => request.method === "account/login/start");
      assert.deepEqual(login?.params, { type: "apiKey", apiKey });
    }
  }).pipe(Effect.scoped, provide),
);

it.live("logs out through Codex after stopping sessions", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness("complete");
    let stopped = false;
    const state = yield* h.controller.logout(
      Effect.sync(() => {
        stopped = true;
      }),
    );
    assert.isTrue(stopped);
    assert.strictEqual(state.message, "Signed out of Codex.");
    assert.include(
      (yield* h.requests).map((request) => request.method),
      "account/logout",
    );
    assert.strictEqual(h.changed(), 1);
  }).pipe(Effect.scoped, provide),
);

it.live("reports a missing Codex binary as not installed", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness("complete", { missingBinary: true });
    yield* h.controller.start("owner");
    const failed = yield* h.phase("failed");
    assert.strictEqual(failed.message, "Codex is not installed. Install Codex, then sign in.");
  }).pipe(Effect.scoped, provide),
);
