#!/usr/bin/env node
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { repositoryFromWords } from "../../apps/server/src/notes/noteRepository.ts";
import { makeClaudeTextGeneration } from "../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { gradeRepository, isPlainTitle, knownRepositories, noteRepositoryCases } from "./cases.ts";

// The command line tools use their own sign-in; a key in the environment would bill the API instead.
delete process.env.ANTHROPIC_API_KEY;
delete process.env.OPENAI_API_KEY;

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: {
      type: "string",
      default: DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")]!,
    },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
    baseline: { type: "string" },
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
  if (!noteRepositoryCases.some((fixture) => fixture.id === id)) {
    throw new Error(`Unknown case id ${JSON.stringify(id)}.`);
  }
}
const fixtures = noteRepositoryCases.filter(
  ({ id }) => requestedCases.size === 0 || requestedCases.has(id),
);
const instanceId = ProviderInstanceId.make(model.startsWith("claude") ? "claudeAgent" : "codex");
const known = knownRepositories.map(({ name }) => name);
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const decodeBaseline = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ id: Schema.String, model: Schema.String, grade: Schema.String })),
  ),
);

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-note-repository-eval-" });
    const generation = yield* model.startsWith("claude")
      ? makeClaudeTextGeneration(yield* decodeClaudeSettings({}))
      : makeCodexTextGeneration(yield* decodeCodexSettings({}));
    const writeUp = generation.generateNoteWriteUp;
    if (writeUp === undefined) throw new Error("This text generation writes up no notes.");

    const previous =
      values.baseline === undefined
        ? undefined
        : yield* fs.readFileString(values.baseline).pipe(Effect.flatMap(decodeBaseline));
    const gradesBefore = (id: string) =>
      previous?.filter((row) => row.id === id && row.model === model).map((row) => row.grade);
    for (const { id } of fixtures) {
      if (gradesBefore(id)?.length === 0) {
        throw new Error(`Baseline is missing ${id} for model ${model}.`);
      }
    }

    const results = yield* Effect.forEach(
      fixtures.flatMap((fixture) =>
        Array.from({ length: samples }, (_, index) => ({ fixture, sample: index + 1 })),
      ),
      ({ fixture, sample }) =>
        writeUp({
          cwd,
          said: fixture.said,
          flag: false,
          today: "2026-12-25",
          threadTitle: fixture.thread?.title ?? null,
          threadContext: fixture.thread?.context ?? null,
          repository: null,
          repositories: knownRepositories.map(({ name, about }) => ({
            name,
            about: [...(fixture.moreAbout?.[name] ?? []), ...about],
          })),
          candidates: [],
          modelSelection: { instanceId, model },
        }).pipe(
          Effect.map((result) => {
            const filled = repositoryFromWords(fixture.said, result.repository, known);
            const grade = gradeRepository(fixture.expected, filled?.name ?? null);
            return {
              claim: result.repository,
              filled: filled?.name ?? null,
              title: result.title,
              grade:
                grade !== "wrong" && !isPlainTitle(result.title, fixture.jargon) ? "jargon" : grade,
            };
          }),
          Effect.catch((error) =>
            Effect.succeed({ claim: null, filled: null, grade: "failed", error: error.detail }),
          ),
          Effect.map((outcome) => ({
            id: fixture.id,
            said: fixture.said,
            expected: fixture.expected,
            model,
            sample,
            ...outcome,
          })),
        ),
      { concurrency: 4 },
    );

    const count = (grade: string) => results.filter((result) => result.grade === grade).length;
    const cases = fixtures.map(({ id }) => {
      const grades = results.filter((result) => result.id === id).map((result) => result.grade);
      const failed = grades.filter((grade) => grade !== "right" && grade !== "empty").length;
      const pass = !grades.includes("wrong") && failed * 2 < grades.length;
      return { id, grades, baseline: gradesBefore(id), pass };
    });
    const summary = {
      model,
      modelCalls: results.length,
      right: count("right"),
      empty: count("empty"),
      missed: count("missed"),
      wrong: count("wrong"),
      jargon: count("jargon"),
      failed: count("failed"),
      pass: cases.every(({ pass }) => pass),
      cases,
    };
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeReport(results));
    yield* fs.writeFileString(path.join(out, "summary.json"), yield* encodeReport(summary));
    yield* Effect.log(
      `${summary.right} right, ${summary.empty} rightly empty, ${summary.missed} missed, ${summary.wrong} wrong, ${summary.jargon} unreadable titles, ${summary.failed} failed. See ${out}.`,
    );
    if (!summary.pass) process.exitCode = 1;
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-note-repository-eval-state-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  ),
);
