#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  splitByWeight,
  UNRECORDED_FILE_SECONDS,
} from "../apps/server/src/testUtils/weightedShards.ts";
import { shardedTestFiles } from "./lib/sharded-tests.ts";

const Times = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Finite), { space: 2 });
const decodeTimes = Schema.decodeEffect(Times);
const encodeTimes = Schema.encodeEffect(Times);

export class NoTestTimesError extends Schema.TaggedError<NoTestTimesError>()("NoTestTimesError", {
  timesDir: Schema.String,
}) {
  override get message(): string {
    return `No test times found in ${this.timesDir}`;
  }
}

export class StaleShardSplitError extends Schema.TaggedError<StaleShardSplitError>()(
  "StaleShardSplitError",
  { before: Schema.Finite, after: Schema.Finite },
) {
  override readonly [Runtime.errorExitCode] = 3;
  override get message(): string {
    return `The server test split is stale: slowest part ${this.before} s, ${this.after} s after a refresh`;
  }
}

// Whole tenths, so that the 10 percent limit is exact.
const tenths = (seconds: number) => Math.round(seconds * 10);

export const refreshShardWeights = Effect.fn("refreshShardWeights")(function* (input: {
  readonly timesDir: string;
  readonly weightsFile: string;
  /** Every server test file, relative to apps/server. */
  readonly testFiles: ReadonlyArray<string>;
  readonly shards: number;
  readonly check: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Downloaded artifacts arrive in one folder each.
  const names = (yield* fs.exists(input.timesDir))
    ? yield* fs.readDirectory(input.timesDir, { recursive: true })
    : [];
  const sources = yield* Effect.forEach(
    names.filter((name) => name.endsWith(".json")),
    Effect.fn("refreshShardWeights.readTimes")(function* (name) {
      const file = path.join(input.timesDir, name);
      const { mtime } = yield* fs.stat(file);
      return {
        file,
        modified: Option.getOrThrow(mtime).getTime(),
        times: yield* decodeTimes(yield* fs.readFileString(file)),
      };
    }),
  );
  const times = new Map(
    sources
      .toSorted((a, b) => a.modified - b.modified || a.file.localeCompare(b.file))
      .flatMap((source) => Object.entries(source.times)),
  );
  if (!input.testFiles.some((file) => times.has(file))) {
    return yield* new NoTestTimesError({ timesDir: input.timesDir });
  }

  const recorded = yield* decodeTimes(yield* fs.readFileString(input.weightsFile));
  const next = Object.fromEntries(
    input.testFiles.toSorted().flatMap((file) => {
      const seconds = times.get(file) ?? recorded[file];
      return seconds === undefined ? [] : [[file, tenths(seconds) / 10] as const];
    }),
  );
  const slowestTenths = (weights: Readonly<Record<string, number>>) =>
    Math.max(
      ...splitByWeight(
        input.testFiles.map((key) => ({ key, seconds: weights[key] ?? UNRECORDED_FILE_SECONDS })),
        input.shards,
      ).map((part) =>
        part.keys.reduce((load, key) => load + tenths(next[key] ?? UNRECORDED_FILE_SECONDS), 0),
      ),
    );
  const before = slowestTenths(recorded);
  const after = slowestTenths(next);
  yield* Console.log(
    `${Object.keys(next).length} of ${input.testFiles.length} server test files have a time.\n` +
      `Slowest of ${input.shards} parts: ${before / 10} s before, ${after / 10} s after.`,
  );

  if (!input.check) {
    yield* fs.writeFileString(input.weightsFile, `${yield* encodeTimes(next)}\n`);
  } else if ((before - after) * 10 >= before) {
    return yield* new StaleShardSplitError({ before: before / 10, after: after / 10 });
  }
});

const command = Command.make(
  "refresh-shard-weights",
  {
    timesDir: Flag.String("times-dir").pipe(
      Flag.withDescription("Folder of JSON files written by test-cached --times-file."),
    ),
    shards: Flag.Int("shards").pipe(
      Flag.withSchema(Schema.Int.check(Schema.isGreaterThan(0))),
      Flag.withDescription("Number of parts the server tests are split into."),
    ),
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Write nothing; exit 3 when a refresh would shorten the slowest part."),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("refreshShardWeights.command")(function* ({ timesDir, shards, check }) {
    const path = yield* Path.Path;
    const serverDir = path.join(import.meta.dirname, "../apps/server");
    const files = yield* Effect.promise(() => shardedTestFiles(serverDir, "1/1"));
    yield* refreshShardWeights({
      timesDir: path.resolve(timesDir),
      weightsFile: path.join(serverDir, "src/testUtils/shardWeights.json"),
      testFiles: files.map((file) => path.relative(serverDir, file).replaceAll("\\", "/")),
      shards,
      check,
    });
  }),
).pipe(Command.withDescription("Refresh the recorded server test times."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
