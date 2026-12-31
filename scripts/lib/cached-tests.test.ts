// oxlint-disable effecttsgo/node-builtin-import -- verifies native task caching in isolated subprocesses.
import { describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { readRunSummary } from "./cached-tests.ts";
import { testResultsDirectory } from "./test-results-reporter.ts";

describe("cachedTestTasks", () => {
  it("reuses individual results across unrelated directories, invalidates filesystem inputs, and never caches failures", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    const root = NodePath.resolve(import.meta.dirname, "../..");
    let runId = 0;
    const run = async (files = ["a.test.ts", "b.test.ts"], uncached: Array<string> = []) => {
      runId += 1;
      const requestFile = NodePath.join(directory, "request.json");
      await NodeFSP.writeFile(
        requestFile,
        JSON.stringify({ run: String(runId), files, groupSize: 1, uncached }),
      );
      return new Promise<number | null>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [NodePath.join(root, "node_modules/vite-plus/dist/bin.js"), "run", "test-cache"],
          {
            cwd: directory,
            env: {
              ...process.env,
              NODE_OPTIONS: "",
              VP_REMOTE_CACHE: "off",
              T3_CACHED_TESTS_FILE: requestFile,
              VITE_CACHE_PATH: NodePath.join(directory, "cache"),
              PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
            },
            stdio: "ignore",
          },
        );
        child.once("error", reject);
        child.once("close", resolve);
      });
    };
    const summary = async () =>
      readRunSummary(NodePath.join(directory, "cache"), String(runId))!.tasks.filter(
        (task) => task.result.CacheHit,
      ).length;
    const reporter = NodePath.join(import.meta.dirname, "test-results-reporter.ts");
    const resultsDirectory = NodePath.join(directory, testResultsDirectory);
    const results = async () => {
      const names = await NodeFSP.readdir(resultsDirectory).catch(() => []);
      return Promise.all(
        names.map((name) => NodeFSP.readFile(NodePath.join(resultsDirectory, name), "utf8")),
      );
    };
    const clearResults = () => NodeFSP.rm(resultsDirectory, { recursive: true, force: true });
    // The reporter names files from the repository root, which the fixture lies outside.
    const reportedPath = async (file: string) =>
      NodePath.relative(root, NodePath.join(await NodeFSP.realpath(directory), file)).replaceAll(
        "\\",
        "/",
      );
    const marker = "console-marker-line";
    try {
      await NodeFSP.mkdir(NodePath.join(directory, "node_modules"));
      await NodeFSP.symlink(
        NodePath.join(root, "node_modules/vite-plus"),
        NodePath.join(directory, "node_modules/vite-plus"),
        "dir",
      );
      await NodeFSP.writeFile(NodePath.join(directory, "package.json"), '{"type":"module"}');
      await NodeFSP.writeFile(
        NodePath.join(directory, "vite.config.ts"),
        `import {cachedTestInclude, cachedTestTasks} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {run:{tasks:cachedTestTasks(process.env.T3_CACHED_TESTS_FILE, import.meta.dirname)},test:{include:(await cachedTestInclude()) ?? ["**/*.test.ts"],reporters:["default",[${JSON.stringify(reporter)},{}]]}};`,
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "a.test.ts"),
        'import {test,expect} from "vite-plus/test"; import {readFileSync} from "node:fs"; test("fixture",()=>expect(readFileSync("fixture.txt","utf8")).toMatch(/^hello/));',
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        `import {test,expect} from "vite-plus/test"; test("independent",()=>{console.log(${JSON.stringify(marker.split("-"))}.join("-"));expect(1).toBe(1)});`,
      );
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello");
      await NodeFSP.mkdir(NodePath.join(directory, "other"));
      expect(await run()).toBe(0);
      const written = await results();
      expect(written).toHaveLength(2);
      for (const [file, title] of [
        ["a.test.ts", "fixture"],
        ["b.test.ts", "independent"],
      ] as const) {
        const path = await reportedPath(file);
        const report = written.find((xml) => xml.includes(`<testsuite name="${path}"`));
        expect(report).toContain(`<testcase classname="${path}" name="${title}"`);
      }
      expect(written.join()).not.toContain(marker);
      await clearResults();
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      expect(await results()).toEqual([]);
      await NodeFSP.writeFile(NodePath.join(directory, "other/unrelated.ts"), "export {};");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      expect(await run(["b.test.ts"])).toBe(0);
      expect(await summary()).toBe(1);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello changed");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "broken");
      await clearResults();
      expect(await run()).toBe(1);
      const failed = await results();
      expect(failed).toHaveLength(1);
      expect(failed[0]).toContain(`classname="${await reportedPath("a.test.ts")}" name="fixture"`);
      expect(failed[0]).toMatch(/<failure message="expected &apos;broken&apos; to match/);
      expect(failed.join()).not.toContain(marker);
      expect(await run()).toBe(1);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello again");
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        'import {test} from "vite-plus/test";import {writeFileSync} from "node:fs";test("report",()=>writeFileSync("report.json","{}"));',
      );
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      await NodeFSP.unlink(NodePath.join(directory, "report.json"));
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      expect(await NodeFSP.readFile(NodePath.join(directory, "report.json"), "utf8")).toBe("{}");
      const pastEnvironmentLimit = Array.from(
        { length: 2_000 },
        (_, index) => `${"long/".repeat(16)}${index}.test.ts`,
      );
      expect(await run(undefined, pastEnvironmentLimit)).toBe(0);
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });
});
