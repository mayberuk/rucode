#!/usr/bin/env node
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_TEXT_GENERATION_MODEL } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";
import { formatThreadRecapContext } from "@t3tools/provider-core/server/threadRecapContext";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { gradeThreadRecap, summarizeSamples, threadRecapEvaluationCases } from "./cases.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", default: DEFAULT_TEXT_GENERATION_MODEL },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
  },
});
const { out, model } = values;
if (!out || !model?.trim()) throw new Error("Use --out <directory> [--model <configured model>].");
const samples = Number(values.samples);
if (!Number.isSafeInteger(samples) || samples < 1) {
  throw new Error("--samples must be a positive integer.");
}
const requestedCases = new Set(values.case);
for (const id of requestedCases) {
  if (!threadRecapEvaluationCases.some((fixture) => fixture.id === id)) {
    throw new Error(`Unknown case id ${JSON.stringify(id)}.`);
  }
}
const fixtures = threadRecapEvaluationCases.filter(
  ({ id }) => requestedCases.size === 0 || requestedCases.has(id),
);
const decodeSettings = Schema.decodeUnknownEffect(CodexSettings);
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-recap-eval-" });
    const generation = yield* makeCodexTextGeneration(yield* decodeSettings({}));
    if (generation.generateThreadRecap === undefined) {
      throw new Error("Codex text generation has no generateThreadRecap.");
    }
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model };
    const results = [];
    const cases = [];
    for (const fixture of fixtures) {
      const { context, includedMessageCount, totalMessageCount } = formatThreadRecapContext(
        fixture.messages,
      );
      const grades = [];
      for (let sample = 1; sample <= samples; sample += 1) {
        const outcome = yield* generation
          .generateThreadRecap({
            cwd,
            context,
            includedMessageCount,
            totalMessageCount,
            modelSelection,
          })
          .pipe(
            Effect.match({
              onFailure: (error) => ({
                recap: null,
                pass: false,
                failures: [`Could not generate a recap (${error.detail}).`],
              }),
              onSuccess: (recap) => ({ recap, ...gradeThreadRecap(fixture, recap) }),
            }),
          );
        grades.push(outcome.pass);
        results.push({
          id: fixture.id,
          source: fixture.source,
          request: fixture.request,
          rubric: fixture.rubric,
          model,
          sample,
          ...outcome,
        });
      }
      cases.push({ id: fixture.id, source: fixture.source, ...summarizeSamples(grades) });
    }

    const passed = cases.filter(({ pass }) => pass).length;
    const pass = passed === cases.length;
    const summary = { model, modelCalls: results.length, pass, cases };
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeReport(results));
    yield* fs.writeFileString(path.join(out, "summary.json"), yield* encodeReport(summary));
    yield* Effect.log(`${passed}/${cases.length} cases passed. See ${out} for the results.`);
    if (!pass) process.exitCode = 1;
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-recap-eval-state-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  ),
);
