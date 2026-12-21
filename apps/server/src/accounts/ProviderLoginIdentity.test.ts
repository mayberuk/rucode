// @effect-diagnostics nodeBuiltinImport:off -- The expected hash is computed synchronously before registering tests.
import * as NodeCrypto from "node:crypto";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { makeClaudeAuth } from "../provider/ClaudeAuth.ts";
import { makeCodexCliAuth } from "../provider/CodexCliAuth.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderLoginIdentity from "./ProviderLoginIdentity.ts";

const email = "mock.login@example.invalid";
const hash = NodeCrypto.createHash("sha256").update(email).digest("hex").slice(0, 16);
const instanceId = ProviderInstanceId.make("custom-account-instance");
const futureExpiry = "2099-12-20T00:00:00.000Z";
const status = { loggedIn: true, authMethod: "claude.ai", email: `  ${email.toUpperCase()}  ` };
const chatgpt = { type: "chatgpt", email, planType: "plus" };
const services = Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer));
const noHttp = HttpClient.make(() => Effect.die("Unexpected HTTP request from login probe"));

function instanceFor(driver: string, auth?: ProviderAuthController): ProviderInstance {
  const driverKind = ProviderDriverKind.make(driver);
  return {
    instanceId,
    driverKind,
    displayName: undefined,
    enabled: true,
    continuationIdentity: { driverKind, continuationKey: "shared-home" },
    ...(auth ? { auth } : {}),
    get snapshot(): never {
      throw new Error("Login identity must come from the CLI.");
    },
    get orchestrationAdapter(): never {
      throw new Error("Login identity must not start a session.");
    },
    get textGeneration(): never {
      throw new Error("Unexpected text generation.");
    },
  };
}

const identityLayer = (instance: ProviderInstance | undefined) =>
  ProviderLoginIdentity.layer.pipe(
    Layer.provide(
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: (id) => {
          assert.strictEqual(id, instanceId);
          return Effect.succeed(instance);
        },
      }),
    ),
  );

const read = (instance: ProviderInstance | undefined) =>
  ProviderLoginIdentity.ProviderLoginIdentity.use((service) => service.read(instanceId)).pipe(
    Effect.provide(identityLayer(instance)),
  );

function forbidFileSystem(fs: FileSystem.FileSystem) {
  const operations: PropertyKey[] = [];
  const guarded = new Proxy(fs, {
    get: (target, key, receiver) => {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return () => {
        operations.push(key);
        throw new Error(`Unexpected filesystem operation: ${String(key)}`);
      };
    },
  });
  return { guarded, operations };
}

const makeFixture = Effect.fn("ProviderLoginIdentity.test.makeFixture")(function* (peer: string) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-login-identity-" });
  const home = `${dir}/instance-home`;
  const binaryPath = `${dir}/custom-binary`;
  const requestLog = `${dir}/requests`;
  const cli = `${dir}/peer.mjs`;
  yield* fs.makeDirectory(home);
  yield* fs.writeFileString(cli, peer);
  yield* fs.writeFileString(binaryPath, `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, {
    mode: 0o755,
  });
  return { home, binaryPath, requestLog, fs, ...forbidFileSystem(fs) };
});

it("normalizes the email and uses none for a missing organization", () => {
  assert.strictEqual(
    ProviderLoginIdentity.accountKeyFor("claudeAgent", `  ${email.toUpperCase()}  `, null),
    `claudeAgent:${hash}:none`,
  );
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("CLI login identity", () => {
  const claudeCases: ReadonlyArray<{
    name: string;
    payload?: object;
    raw?: string;
    exitCode?: number;
    now?: string;
    expected: ProviderLoginIdentity.ProviderLoginProbe;
  }> = [
    {
      name: "reports the team, organization and future expiry",
      payload: {
        ...status,
        orgId: "org-team",
        subscriptionType: "team",
        loginExpiresAt: futureExpiry,
      },
      expected: {
        _tag: "signedIn",
        provider: "claudeAgent",
        accountKey: `claudeAgent:${hash}:org-team`,
        organizationId: "org-team",
        plan: "team",
        loginExpiresAt: DateTime.makeUnsafe(futureExpiry),
      },
    },
    {
      name: "accepts absent organization, plan and expiry",
      payload: status,
      expected: {
        _tag: "signedIn",
        provider: "claudeAgent",
        accountKey: `claudeAgent:${hash}:none`,
        organizationId: null,
        plan: null,
        loginExpiresAt: null,
      },
    },
    {
      name: "recognizes signed-out JSON with exit code 1",
      payload: { loggedIn: false },
      exitCode: 1,
      expected: { _tag: "signedOut" },
    },
    {
      name: "recognizes signed-out JSON with stale account metadata",
      payload: { loggedIn: false, loginExpiresAt: "unknown" },
      exitCode: 1,
      expected: { _tag: "signedOut" },
    },
    {
      name: "rejects an expired subscription",
      payload: { ...status, loginExpiresAt: "2000-01-01T00:00:00.000Z" },
      expected: { _tag: "expired" },
    },
    {
      name: "expires the login at its reported timestamp",
      payload: { ...status, loginExpiresAt: Date.parse(futureExpiry) },
      now: futureExpiry,
      expected: { _tag: "expired" },
    },
    {
      name: "refuses console authentication",
      payload: { ...status, authMethod: "console", loginExpiresAt: "unknown" },
      expected: { _tag: "unsupported", reason: "apiKey" },
    },
    {
      name: "suppresses malformed CLI output",
      raw: `Unexpected output for ${email}`,
      expected: { _tag: "failed", message: "Claude could not report its login identity." },
    },
    {
      name: "rejects signed-in JSON from a failed command",
      payload: status,
      exitCode: 2,
      expected: { _tag: "failed", message: "Claude could not report its login identity." },
    },
    {
      name: "rejects a subscription without an email",
      payload: { ...status, email: null },
      expected: { _tag: "failed", message: "Claude could not report its login identity." },
    },
    {
      name: "rejects email in an organization field",
      payload: { ...status, orgId: email },
      expected: { _tag: "failed", message: "Claude could not report its login identity." },
    },
  ];
  it.live.each(claudeCases)("Claude $name", (row) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture(`
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
assert.deepEqual(process.argv.slice(2), ["auth", "status", "--json"]);
assert.equal(process.env.CLAUDE_CONFIG_DIR, process.env.EXPECTED_HOME);
assert.equal(process.env.RESOLVED_INSTANCE, "retained");
writeFileSync(process.env.REQUEST_LOG, "auth status --json");
console.log(${JSON.stringify(row.raw ?? JSON.stringify(row.payload))});
process.exitCode = ${row.exitCode ?? 0};
`);
      const auth = yield* makeClaudeAuth({
        instanceId,
        credentialKey: "claude:instance-home",
        binaryPath: fixture.binaryPath,
        environment: {
          CLAUDE_CONFIG_DIR: fixture.home,
          EXPECTED_HOME: fixture.home,
          REQUEST_LOG: fixture.requestLog,
          RESOLVED_INSTANCE: "retained",
        },
        onChanged: Effect.die("Unexpected sign-in change"),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fixture.guarded),
        Effect.provideService(HttpClient.HttpClient, noHttp),
      );
      const probe = read(instanceFor("claudeAgent", auth)).pipe(
        Effect.provideService(FileSystem.FileSystem, fixture.guarded),
      );
      const result = yield* row.now === undefined
        ? probe
        : TestClock.setTime(Date.parse(row.now)).pipe(
            Effect.andThen(probe),
            Effect.provide(TestClock.layer()),
          );
      assert.strictEqual(
        yield* fixture.fs.readFileString(fixture.requestLog),
        "auth status --json",
      );
      assert.deepEqual(fixture.operations, []);
      assert.notInclude(JSON.stringify(result).toLowerCase(), email);
      assert.deepEqual(result, row.expected);
    }).pipe(services),
  );

  const codexCases: ReadonlyArray<{
    name: string;
    account?: object | null;
    config?: object;
    limits?: object;
    requiresOpenaiAuth?: boolean;
    accountError?: string;
    limitsError?: string;
    exitError?: string;
    expected: ProviderLoginIdentity.ProviderLoginProbe;
  }> = [
    {
      name: "skips rate limits on a custom route and reports no organization",
      account: chatgpt,
      config: {
        model_provider: "custom",
        model_providers: { custom: { base_url: "https://gateway.example.invalid/v1" } },
      },
      expected: {
        _tag: "signedIn",
        provider: "codex",
        accountKey: `codex:${hash}:none`,
        organizationId: null,
        plan: "plus",
        loginExpiresAt: null,
      },
    },
    {
      name: "uses the rate-limits account id and account plan",
      account: chatgpt,
      limits: { accountId: "codex-org", rateLimits: { planType: "pro" } },
      expected: {
        _tag: "signedIn",
        provider: "codex",
        accountKey: `codex:${hash}:codex-org`,
        organizationId: "codex-org",
        plan: "plus",
        loginExpiresAt: null,
      },
    },
    {
      name: "accepts an omitted rate-limits account id",
      account: chatgpt,
      limits: { rateLimits: {} },
      expected: {
        _tag: "signedIn",
        provider: "codex",
        accountKey: `codex:${hash}:none`,
        organizationId: null,
        plan: "plus",
        loginExpiresAt: null,
      },
    },
    { name: "recognizes a missing OpenAI login", account: null, expected: { _tag: "signedOut" } },
    {
      name: "refuses an API key",
      account: { type: "apiKey" },
      expected: { _tag: "unsupported", reason: "apiKey" },
    },
    {
      name: "refuses a provider that does not use OpenAI auth",
      account: null,
      requiresOpenaiAuth: false,
      expected: { _tag: "unsupported", reason: "apiKey" },
    },
    {
      name: "recognizes an expired refresh token on account/read",
      accountError: `Refresh token has expired for ${email}`,
      expected: { _tag: "expired" },
    },
    {
      name: "recognizes the expired token error code in the message",
      accountError: `refresh_token_expired for ${email}`,
      expected: { _tag: "expired" },
    },
    {
      name: "recognizes a revoked token on account/rateLimits/read",
      account: chatgpt,
      limitsError: `The access token was revoked for ${email}`,
      expected: { _tag: "expired" },
    },
    {
      name: "recognizes expired-token stderr when the app-server exits",
      exitError: `Error: Access token expired for ${email}`,
      expected: { _tag: "expired" },
    },
    {
      name: "suppresses an unrelated app-server failure",
      account: chatgpt,
      limitsError: `Rate-limit request failed for ${email}`,
      expected: { _tag: "failed", message: "Codex could not report its login identity." },
    },
    {
      name: "rejects a ChatGPT account without an email",
      account: { ...chatgpt, email: null },
      limits: { rateLimits: {} },
      expected: { _tag: "failed", message: "Codex could not report its login identity." },
    },
    {
      name: "rejects email in the rate-limits account id",
      account: chatgpt,
      limits: { accountId: email, rateLimits: {} },
      expected: { _tag: "failed", message: "Codex could not report its login identity." },
    },
    {
      name: "rejects email in the plan",
      account: { ...chatgpt, planType: email },
      limits: { rateLimits: {} },
      expected: { _tag: "failed", message: "Codex could not report its login identity." },
    },
  ];
  it.live.each(codexCases)("Codex $name", (row) =>
    Effect.gen(function* () {
      const useLimits = row.limits !== undefined || row.limitsError !== undefined;
      const expected = [
        "initialize",
        "initialized",
        "account/read",
        ...(useLimits || row.config !== undefined ? ["config/read"] : []),
        ...(useLimits ? ["account/rateLimits/read"] : []),
      ];
      const account = {
        account: row.account,
        requiresOpenaiAuth: row.requiresOpenaiAuth ?? true,
      };
      const fixture = yield* makeFixture(`
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
assert.equal(process.argv[2], "app-server");
assert.equal(process.env.CODEX_HOME, process.env.EXPECTED_HOME);
assert.equal(process.env.RESOLVED_INSTANCE, "retained");
const expected = ${JSON.stringify(expected)};
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(process.env.REQUEST_LOG, method + "\\n");
  assert.equal(method, expected.shift());
  const reply = (result) => send({ id, result });
  const fail = (message) => send({ id, error: { code: -32001, message } });
  switch (method) {
    case "initialize":
      assert.equal(params.capabilities.experimentalApi, true);
      return reply({ userAgent: "mock-codex", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "linux" });
    case "initialized":
      assert.equal(id, undefined);
      assert.equal(params, undefined);
      return;
    case "account/read":
      assert.deepEqual(params, { refreshToken: false });
      const exitError = ${JSON.stringify(row.exitError)};
      if (exitError) {
        process.stderr.write(exitError + "\\n", () => process.exit(1));
        return;
      }
      return ${row.accountError ? `fail(${JSON.stringify(row.accountError)})` : `reply(${JSON.stringify(account)})`};
    case "config/read":
      assert.deepEqual(params, { includeLayers: false });
      return reply({ config: ${JSON.stringify(row.config ?? {})}, origins: {} });
    case "account/rateLimits/read":
      assert.equal(params, null);
      return ${row.limitsError ? `fail(${JSON.stringify(row.limitsError)})` : `reply(${JSON.stringify(row.limits)})`};
    default:
      assert.fail("Unexpected app-server request");
  }
});
`);
      const auth = yield* makeCodexCliAuth({
        instanceId,
        credentialKey: "codex:shadow-home",
        launch: {
          binaryPath: fixture.binaryPath,
          homePath: fixture.home,
          environment: {
            CODEX_HOME: `${fixture.home}-shared`,
            EXPECTED_HOME: fixture.home,
            REQUEST_LOG: fixture.requestLog,
            RESOLVED_INSTANCE: "retained",
          },
        },
        onChanged: Effect.die("Unexpected sign-in change"),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fixture.guarded),
        Effect.provideService(HttpClient.HttpClient, noHttp),
      );
      const spans: string[] = [];
      const failures: string[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span.name);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            if (Exit.isFailure(exit)) failures.push(Cause.pretty(exit.cause));
          };
          return span;
        },
      });
      const result = yield* read(instanceFor("codex", auth)).pipe(
        Effect.provideService(FileSystem.FileSystem, fixture.guarded),
        Effect.withTracer(tracer),
      );
      assert.deepEqual(
        (yield* fixture.fs.readFileString(fixture.requestLog)).trim().split("\n"),
        expected,
      );
      assert.deepEqual(fixture.operations, []);
      assert.include(spans, "ProviderLoginIdentity.read");
      assert.notInclude(failures.join("\n"), email);
      assert.notInclude(JSON.stringify(result), email);
      assert.deepEqual(result, row.expected);
    }).pipe(services),
  );
});

it.effect("refuses the RuCode-managed Codex connection and other drivers", () =>
  Effect.gen(function* () {
    const auth: ProviderAuthController = new Proxy({} as ProviderAuthController, {
      get: (_, key) => {
        assert.strictEqual(key, "credentialBinding");
        return { owner: "t3", key: "managed-codex" };
      },
    });
    assert.deepEqual(yield* read(instanceFor("codex", auth)), {
      _tag: "unsupported",
      reason: "managed",
    });
    assert.deepEqual(yield* read(instanceFor("cursor", auth)), {
      _tag: "unsupported",
      reason: "otherProvider",
    });
  }),
);

it.effect("reports an unavailable instance and a missing launch hook as failures", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* read(undefined), {
      _tag: "failed",
      message: "Provider instance is unavailable.",
    });
    assert.deepEqual(yield* read(instanceFor("claudeAgent")), {
      _tag: "failed",
      message: "Claude could not report its login identity.",
    });
    assert.deepEqual(yield* read(instanceFor("codex")), {
      _tag: "failed",
      message: "Codex could not report its login identity.",
    });
  }),
);

it.effect("returns a timeout at 20 seconds while a hung subprocess cleans up", () =>
  Effect.gen(function* () {
    const spawned = yield* Deferred.make<void>();
    const stopping = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const auth = yield* makeClaudeAuth({
      instanceId,
      credentialKey: "claude:hung",
      binaryPath: "claude",
      environment: {},
      onChanged: Effect.die("Unexpected sign-in change"),
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          assert.strictEqual(command._tag, "StandardCommand");
          if (command._tag === "StandardCommand") {
            assert.strictEqual(command.command, "claude");
            assert.deepEqual(command.args, ["auth", "status", "--json"]);
          }
          return Deferred.succeed(spawned, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Deferred.succeed(stopping, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Deferred.succeed(stopped, undefined)),
              ),
            ),
          );
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ProviderLoginIdentity.ProviderLoginIdentity;
      const pending = yield* service.read(instanceId).pipe(Effect.forkChild);
      yield* Deferred.await(spawned);
      yield* TestClock.adjust("19999 millis");
      assert.isUndefined(pending.pollUnsafe());
      yield* TestClock.adjust("1 millis");
      yield* Deferred.await(stopping);
      assert.deepEqual(
        yield* Fiber.await(pending),
        Exit.succeed<ProviderLoginIdentity.ProviderLoginProbe>({
          _tag: "failed",
          message: "Provider login probe timed out.",
        }),
      );
      assert.isFalse(yield* Deferred.isDone(stopped));
    }).pipe(
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.provide(identityLayer(instanceFor("claudeAgent", auth))),
    );
    assert.isTrue(yield* Deferred.isDone(stopped));
  }).pipe(services, Effect.provideService(HostProcess.Platform, "linux")),
);
