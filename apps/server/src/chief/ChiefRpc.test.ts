import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { behindProjects } from "./behindProjects.ts";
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
