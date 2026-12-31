import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ChiefBehindProject } from "@t3tools/contracts/chief";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { BehindProjects, behindProjects, layer as layerBehindProjects } from "./behindProjects.ts";
import { usageTestLayer } from "../coordinator/CoordinatorUsage.testkit.ts";
import * as ChiefRpc from "./ChiefRpc.ts";

it.effect("prices a model switch as one uncached write of the whole context", () =>
  Effect.gen(function* () {
    const handlers = yield* ChiefRpc.makeHandlers;
    const cost = (model: string) =>
      handlers[WS_METHODS.chiefSwitchCost]({
        model,
        driver: ProviderDriverKind.make("claudeAgent"),
        contextTokens: 330_000,
      });
    // 330,000 x $3.75 / 1,000,000, the test rate for writing the cache.
    assert.closeTo((yield* cost("model-a")).usd ?? 0, 1.2375, 1e-9);
    assert.deepEqual(yield* cost("unlisted-model"), { usd: null });
  }).pipe(Effect.provide(usageTestLayer)),
);

it.effect("lists a folder only once it has missed main for more than a day, with why", () =>
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const files = yield* FileSystem.FileSystem;
    const root = yield* files.makeTempDirectoryScoped({ prefix: "behind-" });
    const run = (cwd: string, args: ReadonlyArray<string>, at = "2026-12-01T10:00:00Z") =>
      git.execute({
        operation: "test",
        cwd,
        args,
        env: {
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.org",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.org",
          GIT_AUTHOR_DATE: at,
          GIT_COMMITTER_DATE: at,
        },
      });
    const origin = `${root}/origin`;
    const folder = `${root}/folder`;
    yield* run(root, ["init", "-q", "-b", "main", origin]);
    yield* files.writeFileString(`${origin}/a`, "1");
    yield* run(origin, ["add", "."]);
    yield* run(origin, ["commit", "-qm", "one"]);
    yield* run(root, ["clone", "-q", origin, folder]);
    yield* run(origin, ["commit", "-qm", "two", "--allow-empty"], "2026-12-02T10:00:00Z");
    yield* run(origin, ["commit", "-qm", "three", "--allow-empty"], "2026-12-03T09:00:00Z");
    yield* run(folder, ["fetch", "-q"]);
    const projects = [{ id: ProjectId.make("p"), title: "Search", workspaceRoot: folder }];

    yield* TestClock.setTime(Date.parse("2026-12-03T10:00:00Z"));
    assert.deepEqual(yield* behindProjects(projects), []);
    yield* TestClock.setTime(Date.parse("2026-12-03T10:00:01Z"));
    const [row] = yield* behindProjects(projects);
    assert.deepInclude(row, { name: "Search", reason: "not-pulled" });
    assert.equal(Date.parse(row!.since), Date.parse("2026-12-02T10:00:00Z"));
    yield* files.writeFileString(`${folder}/a`, "2");
    yield* files.writeFileString(`${folder}/b`, "new");
    assert.deepInclude((yield* behindProjects(projects))[0], { reason: "changed-files", files: 2 });
    yield* run(folder, ["checkout", "-q", "a"]);
    yield* files.remove(`${folder}/b`);
    yield* run(folder, ["pull", "-q"]);
    assert.deepEqual(yield* behindProjects(projects), []);
    yield* run(folder, ["checkout", "-q", "--detach", "HEAD~2"]);
    assert.deepInclude((yield* behindProjects(projects))[0], { reason: "not-pulled" });
    // Without a known main branch, another branch's upstream says nothing about main.
    yield* run(folder, ["checkout", "-qb", "side", "HEAD"]);
    yield* run(folder, ["branch", "-q", "-u", "origin/main"]);
    yield* run(folder, ["remote", "set-head", "origin", "-d"]);
    assert.deepEqual(yield* behindProjects(projects), []);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-behind-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

/* oxlint-disable t3code/no-mock-soup-in-tests -- real folders can neither count reads nor fail on demand; the test above reads real ones. */
it.effect("reads the folders once for everyone, and goes on after a failed read", () => {
  let reads = 0;
  let broken = false;
  return Effect.gen(function* () {
    const { changes } = yield* BehindProjects;
    const first = yield* Queue.unbounded<ReadonlyArray<ChiefBehindProject>>();
    const second = yield* Queue.unbounded<ReadonlyArray<ChiefBehindProject>>();
    const follow = (into: typeof first) =>
      changes.pipe(
        Stream.runForEach((rows) => Queue.offer(into, rows)),
        Effect.forkScoped({ startImmediately: true }),
      );
    const names = (rows: ReadonlyArray<ChiefBehindProject>) => rows.map(({ name }) => name);
    yield* TestClock.setTime(Date.parse("2026-12-03T10:00:00Z"));
    yield* follow(first);
    assert.deepEqual(names(yield* Queue.take(first)), ["Search"]);
    yield* follow(second);
    assert.deepEqual(names(yield* Queue.take(second)), ["Search"]);
    assert.equal(reads, 1);
    broken = true;
    yield* TestClock.adjust("15 seconds");
    assert.deepEqual(yield* Queue.take(first), []);
    broken = false;
    yield* TestClock.adjust("15 seconds");
    assert.deepEqual(names(yield* Queue.take(first)), ["Search"]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerBehindProjects.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () =>
                Effect.suspend(() => {
                  reads += 1;
                  return broken
                    ? Effect.die("database is locked")
                    : Effect.succeed([
                        { id: ProjectId.make("p"), title: "Search", workspaceRoot: "/repo" },
                      ] as never);
                }),
            }),
            Layer.mock(CoordinatorStore.CoordinatorStore)({
              getSetting: (() => Effect.succeedSome({})) as never,
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: () =>
                Effect.succeed({ exitCode: 0, stdout: "2026-12-01T10:00:00Z" } as never),
              statusDetailsLocal: () =>
                Effect.succeed({
                  branch: "main",
                  isDefaultBranch: true,
                  hasUpstream: true,
                  aheadCount: 0,
                  hasWorkingTreeChanges: false,
                } as never),
            }),
            ServerSettings.layerTest({ defaultAutoPull: true }),
          ),
        ),
      ),
    ),
  );
});

it.effect("reads up-to-date folders only every 5 minutes, and none that do not count", () => {
  const read: Array<string> = [];
  let on = true;
  const folder = (cwd: string) => ({ id: ProjectId.make(cwd), title: cwd, workspaceRoot: cwd });
  return Effect.gen(function* () {
    const { changes } = yield* BehindProjects;
    const rows = yield* Queue.unbounded<ReadonlyArray<ChiefBehindProject>>();
    const cwds = () => [...new Set(read.splice(0))].toSorted();
    yield* TestClock.setTime(Date.parse("2026-12-03T10:00:00Z"));
    yield* changes.pipe(
      Stream.runForEach((next) => Queue.offer(rows, next)),
      Effect.forkScoped({ startImmediately: true }),
    );
    assert.lengthOf(yield* Queue.take(rows), 1);
    assert.deepEqual(cwds(), ["behind", "current"]);
    yield* TestClock.adjust("15 seconds");
    assert.deepEqual(cwds(), ["behind"]);
    yield* TestClock.adjust("5 minutes");
    assert.include(cwds(), "current");
    on = false;
    yield* TestClock.adjust("15 seconds");
    assert.deepEqual(yield* Queue.take(rows), []);
    read.splice(0);
    yield* TestClock.adjust("10 minutes");
    assert.deepEqual(cwds(), []);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerBehindProjects.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () =>
                Effect.succeed([
                  folder("behind"),
                  folder("current"),
                  folder("not-pulled-for-me"),
                ] as never),
            }),
            Layer.mock(CoordinatorStore.CoordinatorStore)({
              getSetting: (() => Effect.sync(() => Option.some({ behindProjects: on }))) as never,
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: ({ cwd }) =>
                Effect.sync(() => {
                  read.push(cwd);
                  const stdout = cwd === "behind" ? "2026-12-01T10:00:00Z" : "";
                  return { exitCode: 0, stdout } as never;
                }),
              statusDetailsLocal: () =>
                Effect.succeed({
                  branch: "main",
                  isDefaultBranch: true,
                  hasUpstream: true,
                  aheadCount: 0,
                  hasWorkingTreeChanges: false,
                } as never),
            }),
            ServerSettings.layerTest({
              defaultAutoPull: true,
              projectSettingsOverrides: {
                [ProjectId.make("not-pulled-for-me")]: { defaultAutoPull: false },
              },
            }),
          ),
        ),
      ),
    ),
  );
});
/* oxlint-enable t3code/no-mock-soup-in-tests */
