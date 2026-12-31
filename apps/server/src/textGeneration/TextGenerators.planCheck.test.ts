import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "./TextGenerators.ts";

const ID = ProviderInstanceId.make("router");

const layer = (kind: "openaiCompatible" | "anthropic") =>
  TextGenerators.layer.pipe(
    Layer.provideMerge(
      ServerSettings.layerTest({
        textGenerators: { [ID]: { kind, baseUrl: "https://api.test/v1", apiKey: "secret" } },
      }),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );

const request = {
  cwd: "/unused",
  prompt: "Check this plan.",
  modelSelection: { instanceId: ID, model: "some/model" },
} as const;

it.effect.each(["openaiCompatible", "anthropic"] as const)(
  "a %s text generator accepts a plan check reply after two minutes",
  (kind) =>
    Effect.gen(function* () {
      const requested = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<Response>();
      const upstream = vi.fn<typeof fetch>(() => {
        requested.resolve();
        return reply.promise;
      });
      const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(layer(kind)));
      const run = yield* generators.runner(ID);
      const fiber = yield* run!({
        ...request,
        operation: "checkPlan",
        responseTimeout: "3 minutes",
        outputSchema: Schema.Struct({ findings: Schema.Array(Schema.Unknown) }),
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.forkChild);
      yield* Effect.promise(() => requested.promise);

      yield* TestClock.adjust("150 seconds");
      const findings = '{"findings":[]}';
      reply.resolve(
        Response.json(
          kind === "openaiCompatible"
            ? { choices: [{ message: { content: findings } }] }
            : { content: [{ type: "text", text: findings }] },
        ),
      );
      expect(yield* Fiber.join(fiber)).toEqual({ findings: [] });
    }),
);
