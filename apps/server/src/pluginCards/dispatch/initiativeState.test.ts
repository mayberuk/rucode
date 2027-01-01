import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import { readInitiativeState } from "./initiativeState.ts";

const legacyShow = {
  initiative: { slug: "alpha", title: "Alpha rollout", repos: null },
  parts: [{ id: "part-a", title: "Parser", repo: "app", zone: null, wave: 0, status: "specced" }],
  waves: [{ number: 0, opened: true, closed: false, parts: ["part-a"] }],
  progress: [{ part: "part-a", gate: { passed: false, record: "/repo/gate.json" } }],
  deliveries: [{ part_id: "part-a", mr: "!42" }],
  closed: false,
  lifecycle: "active",
  nods: null,
  notes: null,
};

const expectedLegacy = {
  initiative: { slug: "alpha", title: "Alpha rollout", repos: [] },
  parts: [
    {
      id: "part-a",
      title: "Parser",
      repo: "app",
      zone: [],
      dependsOn: [],
      wave: 0,
      status: "specced",
    },
  ],
  waves: [{ number: 0, opened: true, closed: false, parts: ["part-a"] }],
  progress: [
    {
      part: "part-a",
      lastEventAt: null,
      gate: { passed: false, at: null, record: "/repo/gate.json" },
    },
  ],
  deliveries: [{ part: "part-a", mr: "!42" }],
  closed: false,
};

const fixturePath = `${import.meta.dirname}/fixtures/initiative-show.json`;

const readStdout = Effect.fn("InitiativeStateTest.readStdout")(function* (
  slug: string,
  stdout: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-state-" });
  const dp = path.join(bin, "dp");
  yield* fs.writeFileString(dp, "", { mode: 0o755 });
  return yield* readInitiativeState(slug).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Environment, { PATH: bin }),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (input) => {
        assert.deepStrictEqual(input, {
          command: dp,
          args: ["initiative", "show", slug, "--json"],
          timeout: Duration.seconds(15),
        });
        return Effect.succeed({
          stdout,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        });
      },
    }),
  );
});

const readShow = (fields: Readonly<Record<string, unknown>>) =>
  readStdout("alpha", JSON.stringify({ ...legacyShow, ...fields }));

const warningsOf = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const warnings: Array<string> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(JSON.stringify(message));
  });
  const result = yield* effect.pipe(
    Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
  );
  return { result, warnings };
});

const stage = {
  number: 2,
  state: "review",
  branches: ["part-b", "part-c"],
  plans: { written: 1, total: 2 },
  needsPerson: true,
};
const backlogEntry = {
  part: "part-b",
  stage: 2,
  outcome: "Import receipts",
  interfaces: ["receipts.import", "receipts.list"],
  dependsOn: ["part-a"],
};

it.layer(NodeServices.layer)("dispatch initiative state", (it) => {
  it.effect.each([
    { name: "omitted fields", fields: {}, stages: null },
    { name: "Go null lists", fields: { stages: null, backlog: null }, stages: null },
    { name: "reported empty lists", fields: { stages: [], backlog: [] }, stages: [] },
  ])("keeps the legacy state with $name", ({ fields, stages }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* readShow(fields), { ...expectedLegacy, stages, backlog: [] });
    }),
  );

  it.effect("reads reported stages, approval details and backlog entries", () =>
    Effect.gen(function* () {
      const approval = {
        actor: "person",
        at: "2026-12-20T22:00:00Z",
        summary: "Ready",
      } as const;
      assert.deepStrictEqual(
        yield* readShow({
          stages: [
            { ...stage, draftingDue: true, approval },
            {
              number: 3,
              state: "drafting",
              branches: null,
              plans: { written: 0, total: 0 },
              needsPerson: false,
              approval: { actor: "coordinator" },
            },
          ],
          backlog: [
            backlogEntry,
            { part: "part-c", stage: 3, outcome: null, interfaces: null, dependsOn: null },
            { part: "part-d", stage: 3 },
          ],
        }),
        {
          ...expectedLegacy,
          stages: [
            { ...stage, approval },
            {
              number: 3,
              state: "drafting",
              branches: [],
              plans: { written: 0, total: 0 },
              needsPerson: false,
              approval: { actor: "coordinator", at: null, summary: null },
            },
          ],
          backlog: [
            backlogEntry,
            { part: "part-c", stage: 3, outcome: null, interfaces: [], dependsOn: [] },
            { part: "part-d", stage: 3, outcome: null, interfaces: [], dependsOn: [] },
          ],
        },
      );
    }),
  );

  it.effect.each([
    { name: "missing", approval: undefined },
    { name: "null", approval: null },
    { name: "unknown", approval: { actor: "observer", at: "2026-12-20T22:00:00Z" } },
    {
      name: "stale",
      approval: { actor: "person", at: "2026-12-20T22:00:00Z", stale: true },
      also: { approvalOutOfDate: true },
    },
    {
      name: "stale and unnamed",
      approval: { actor: "", at: "2026-12-20T22:00:00Z", stale: true },
      also: { approvalOutOfDate: true },
    },
  ])("keeps a stage with a $name approval", ({ approval, also }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* readShow({ stages: [{ ...stage, approval }] }), {
        ...expectedLegacy,
        stages: [{ ...stage, approval: null, ...also }],
        backlog: [],
      });
    }),
  );

  it.effect(
    "reports malformed stages as unreadable while keeping the backlog and legacy state",
    () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          yield* readShow({ stages: [{ ...stage, needsPerson: "yes" }], backlog: [backlogEntry] }),
          { ...expectedLegacy, stages: null, stagesUnreadable: true, backlog: [backlogEntry] },
        );
      }),
  );

  it.effect("reads the stages and backlog that dp 1.26.0 prints", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { result, warnings } = yield* warningsOf(
        readStdout("invoice-export", yield* fs.readFileString(fixturePath)),
      );

      assert.deepStrictEqual(result?.stages, [
        {
          number: 1,
          state: "running",
          branches: ["csv-writer"],
          plans: { written: 1, total: 1 },
          needsPerson: true,
          approval: {
            actor: "person",
            at: "2026-12-24T23:42:25Z",
            summary: "Writes invoices as CSV",
          },
        },
        {
          number: 2,
          state: "backlog",
          branches: ["export-queue"],
          plans: { written: 0, total: 1 },
          needsPerson: false,
          approval: null,
        },
        {
          number: 3,
          state: "review",
          branches: ["download-button", "export-audit", "export-endpoint"],
          plans: { written: 3, total: 3 },
          needsPerson: true,
          approval: null,
          approvalOutOfDate: true,
        },
      ]);
      assert.deepStrictEqual(result?.backlog, [
        {
          part: "export-queue",
          stage: 2,
          outcome: "Large exports run in the background",
          interfaces: ["exports.enqueue"],
          dependsOn: ["csv-writer"],
        },
      ]);
      assert.deepStrictEqual(warnings, []);
    }),
  );

  it.effect("names the failing stage field in a warning without quoting the initiative", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const text = yield* fs.readFileString(fixturePath);
      const unread = text.replace('"draftingDue": false', '"draftingDue": "rejected-value"');
      assert.notStrictEqual(unread, text);
      const unchanged = yield* readStdout("invoice-export", text);
      const ignored = yield* warningsOf(readStdout("invoice-export", unread));

      assert.lengthOf(ignored.result?.stages ?? [], unchanged?.stages?.length ?? 0);
      assert.lengthOf(ignored.warnings, 0);

      const bad = text.replace('"needsPerson": true', '"needsPerson": "rejected-value"');
      assert.notStrictEqual(bad, text);

      const { result, warnings } = yield* warningsOf(readStdout("invoice-export", bad));

      assert.strictEqual(result?.stages, null);
      assert.strictEqual(result?.initiative.title, "Invoice export");
      assert.lengthOf(result?.backlog ?? [], 1);
      assert.lengthOf(warnings, 1);
      assert.include(warnings[0], "stages.0.needsPerson");
      assert.include(warnings[0], '"slug":"invoice-export"');
      for (const value of [
        "rejected-value",
        "Invoice export",
        "CSV writer",
        "Download button",
        "Export audit log",
        "Export endpoint",
        "Export queue",
        "Writes invoices as CSV",
        "Download an export",
        "Large exports run in the background",
      ]) {
        assert.notInclude(warnings[0], value);
      }
    }),
  );

  it.effect.each([
    {
      name: "backlog field",
      fields: { backlog: [{ ...backlogEntry, dependsOn: "rejected-value" }] },
      path: "backlog.0.dependsOn",
    },
    {
      name: "field that makes the whole state unreadable",
      fields: { waves: [{ number: "rejected-value", opened: true, closed: false, parts: null }] },
      path: "waves.0.number",
    },
  ])("warns with the path of a bad $name", ({ fields, path }) =>
    Effect.gen(function* () {
      const { warnings } = yield* warningsOf(readShow(fields));

      assert.lengthOf(warnings, 1);
      assert.include(warnings[0], path);
      assert.include(warnings[0], '"slug":"alpha"');
      assert.notInclude(warnings[0], "rejected-value");
      assert.notInclude(warnings[0], "Alpha rollout");
    }),
  );

  it.effect("ignores malformed backlog while keeping stages and legacy state", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* readShow({ stages: [stage], backlog: [{ ...backlogEntry, dependsOn: "part-a" }] }),
        { ...expectedLegacy, stages: [{ ...stage, approval: null }], backlog: [] },
      );
    }),
  );
});
