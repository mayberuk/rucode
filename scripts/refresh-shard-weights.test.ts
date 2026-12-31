// oxlint-disable effecttsgo/node-builtin-import -- runs test-cached as CI does, with its own result store.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { splitByWeight } from "../apps/server/src/testUtils/weightedShards.ts";
import { refreshShardWeights } from "./refresh-shard-weights.ts";

const json = (times: Readonly<Record<string, number>>) => `${JSON.stringify(times, null, 2)}\n`;

const fixture = Effect.fn("fixture")(function* (
  recorded: Readonly<Record<string, number>>,
  sources: ReadonlyArray<{ name: string; modified: number; times: Record<string, number> }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shard-weights-" });
  const timesDir = path.join(root, "times");
  const weightsFile = path.join(root, "weights.json");
  yield* fs.makeDirectory(timesDir);
  yield* fs.writeFileString(weightsFile, json(recorded));
  for (const source of sources) {
    const file = path.join(timesDir, source.name);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, JSON.stringify(source.times));
    yield* fs.utimes(file, source.modified, source.modified);
  }
  return { timesDir, weightsFile, weights: fs.readFileString(weightsFile) };
});

it.layer(NodeServices.layer)("refreshShardWeights", (it) => {
  it.effect("merges by age, keeps files without news, drops missing files and sorts", () =>
    Effect.gen(function* () {
      // The newer file sorts first by name, so only its modification time can make it win.
      const f = yield* fixture({ "src/kept.test.ts": 7, "src/gone.test.ts": 3 }, [
        {
          name: "a/newer.json",
          modified: 2_000,
          times: { "src/twice.test.ts": 4.44, "src/deleted.test.ts": 9 },
        },
        {
          name: "b.json",
          modified: 1_000,
          times: { "src/twice.test.ts": 8, "src/fresh.test.ts": 1.25 },
        },
      ]);
      yield* refreshShardWeights({
        ...f,
        testFiles: [
          "src/twice.test.ts",
          "src/kept.test.ts",
          "src/unrecorded.test.ts",
          "src/fresh.test.ts",
        ],
        shards: 2,
        check: false,
      });
      expect(yield* f.weights).toBe(
        json({ "src/fresh.test.ts": 1.3, "src/kept.test.ts": 7, "src/twice.test.ts": 4.4 }),
      );
    }),
  );

  const recorded = { "a.test.ts": 3, "b.test.ts": 2, "c.test.ts": 1 };
  // With the recorded times the parts are {a} and {b, c}: 100 s for b and c together.
  it.effect("calls a split stale when a refresh shortens the slowest part by 10 percent", () =>
    Effect.gen(function* () {
      const f = yield* fixture(recorded, [
        {
          name: "t.json",
          modified: 1,
          times: { "a.test.ts": 20, "b.test.ts": 90, "c.test.ts": 10 },
        },
      ]);
      const error = yield* Effect.flip(
        refreshShardWeights({ ...f, testFiles: Object.keys(recorded), shards: 2, check: true }),
      );
      expect(error.message).toBe(
        "The server test split is stale: slowest part 100 s, 90 s after a refresh",
      );
      expect(Runtime.getErrorExitCode(error)).toBe(3);
      expect(yield* f.weights).toBe(json(recorded));
    }),
  );

  it.effect("accepts a split that a refresh shortens by less than 10 percent", () =>
    Effect.gen(function* () {
      const f = yield* fixture(recorded, [
        {
          name: "t.json",
          modified: 1,
          times: { "a.test.ts": 20, "b.test.ts": 90.1, "c.test.ts": 9.9 },
        },
      ]);
      yield* refreshShardWeights({
        ...f,
        testFiles: Object.keys(recorded),
        shards: 2,
        check: true,
      });
      expect(yield* f.weights).toBe(json(recorded));
    }),
  );

  it.effect.each([
    { name: "an empty folder", sources: [] },
    {
      name: "only times of missing files",
      sources: [{ name: "t.json", modified: 1, times: { "gone.test.ts": 1 } }],
    },
  ])("fails on $name and leaves the recorded times alone", ({ sources }) =>
    Effect.gen(function* () {
      const f = yield* fixture(recorded, sources);
      const error = yield* Effect.flip(
        refreshShardWeights({ ...f, testFiles: Object.keys(recorded), shards: 2, check: false }),
      );
      expect(error.message).toBe(`No test times found in ${f.timesDir}`);
      expect(yield* f.weights).toBe(json(recorded));
    }),
  );
});

it("splits longest first, breaking ties by path and then by part", () => {
  const files = [
    { key: "b", seconds: 1 },
    { key: "a", seconds: 1 },
    { key: "c", seconds: 2 },
  ];
  expect(splitByWeight(files, 2)).toEqual([
    { load: 2, keys: ["c"] },
    { load: 2, keys: ["a", "b"] },
  ]);
  // Zero times and more parts than files must not lose or repeat a file.
  for (const count of [1, 3, 8]) {
    const parts = splitByWeight([...files, { key: "d", seconds: 0 }], count);
    expect(parts).toHaveLength(count);
    expect(parts.flatMap((part) => part.keys).toSorted()).toEqual(["a", "b", "c", "d"]);
  }
});

it("test-cached writes the original time of each reused server test file", () => {
  const root = NodePath.resolve(import.meta.dirname, "..");
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-test-times-"));
  const timesFile = NodePath.join(directory, "times.json");
  const cache = NodePath.join(directory, "cache");
  const testCached = (...args: Array<string>) =>
    NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(root, "scripts/test-cached.ts"), "--times-file", timesFile, ...args],
      {
        cwd: root,
        encoding: "utf8",
        // Empty rather than inherited, so a CI run of this test writes no result file or summary.
        env: {
          ...process.env,
          T3_CACHED_TEST_INCLUDE: "",
          GITHUB_ACTIONS: "",
          GITHUB_STEP_SUMMARY: "",
          NODE_OPTIONS: "",
          VP_REMOTE_CACHE: "off",
          VITE_CACHE_PATH: cache,
        },
      },
    );
  const readTimes = () => JSON.parse(NodeFS.readFileSync(timesFile, "utf8"));
  try {
    const refused = testCached("--group-size", "2", "apps/server/src/peer/handoff");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("--times-file needs --group-size 1");
    expect(NodeFS.existsSync(timesFile)).toBe(false);

    const file = "src/peer/handoff/checkoutInUse.test.ts";
    expect(testCached(`apps/server/${file}`).status).toBe(0);
    expect(readTimes()).toEqual({});
    expect(testCached(`apps/server/${file}`).status).toBe(0);
    const [store] = NodeFS.readdirSync(cache, { withFileTypes: true }).filter((entry) =>
      NodeFS.existsSync(NodePath.join(cache, entry.name, "last-summary.json")),
    );
    const summary = JSON.parse(
      NodeFS.readFileSync(NodePath.join(cache, store!.name, "last-summary.json"), "utf8"),
    );
    const saved = summary.tasks.find((task: { result: object }) => "CacheHit" in task.result);
    expect(readTimes()).toEqual({ [file]: saved.result.CacheHit.saved_duration_ms / 1000 });
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
