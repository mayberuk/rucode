// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the filesystem boundary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { cli } from "../binCli.ts";

const TOKEN = "0f".repeat(32);
const RECEIVER_PORT = 43_117;

const runCli = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const exit = yield* Command.runWith(cli, { version: "0.0.0" })(args).pipe(Effect.exit);
    return { exit, lines: yield* TestConsole.logLines };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        Layer.fresh(TestConsole.layer),
      ),
    ),
  );

const makeBaseDir = (receiverFile?: string) => {
  const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-usage-cli-"));
  if (receiverFile !== undefined) {
    const usageDir = NodePath.join(baseDir, "userdata", "usage");
    NodeFS.mkdirSync(usageDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(usageDir, "otel-receiver.json"), receiverFile, {
      mode: 0o600,
    });
  }
  return baseDir;
};

describe("t3 usage otel-env", () => {
  it.effect("prints the environment lines for this machine's receiver", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir(
        JSON.stringify({ version: 1, port: RECEIVER_PORT, token: TOKEN }),
      );
      const { exit, lines } = yield* runCli(["usage", "otel-env", "--base-dir", baseDir]);
      assert.strictEqual(exit._tag, "Success");
      assert.deepStrictEqual(lines.join("\n").split("\n"), [
        "export CLAUDE_CODE_ENABLE_TELEMETRY=1",
        "export OTEL_LOGS_EXPORTER=otlp",
        "export OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json",
        `export OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:${RECEIVER_PORT}/v1/logs`,
        `export OTEL_EXPORTER_OTLP_HEADERS='Authorization=Bearer ${TOKEN}'`,
      ]);
    }),
  );

  it.effect.each([
    { name: "no receiver file", file: undefined },
    { name: "a receiver file that is not JSON", file: "{port" },
    {
      name: "a receiver file with a short token",
      file: JSON.stringify({ version: 1, port: RECEIVER_PORT, token: "abc" }),
    },
  ])("fails without printing when there is $name", ({ file }) =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir(file);
      const { exit, lines } = yield* runCli(["usage", "otel-env", "--base-dir", baseDir]);
      assert.strictEqual(exit._tag, "Failure");
      assert.include(
        String(exit),
        "The RuCode server has not started its usage receiver yet. Start the server, then run this again.",
      );
      assert.deepStrictEqual(lines, []);
    }),
  );
});
