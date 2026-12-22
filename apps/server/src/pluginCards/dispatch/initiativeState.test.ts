import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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
  parts: [{ id: "part-a", title: "Parser", repo: "app", zone: [], wave: 0, status: "specced" }],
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

const readShow = Effect.fn("InitiativeStateTest.readShow")(function* (
  fields: Readonly<Record<string, unknown>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-state-" });
  const dp = path.join(bin, "dp");
  yield* fs.writeFileString(dp, "", { mode: 0o755 });
  return yield* readInitiativeState("alpha").pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Environment, { PATH: bin }),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (input) => {
        assert.deepStrictEqual(input, {
          command: dp,
          args: ["initiative", "show", "alpha", "--json"],
          timeout: Duration.seconds(15),
        });
        return Effect.succeed({
          stdout: JSON.stringify({ ...legacyShow, ...fields }),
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
            { ...stage, draftingDue: "2026-12-20T23:00:00Z", approval },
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
  ])("keeps a stage with a $name approval", ({ approval }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* readShow({ stages: [{ ...stage, approval }] }), {
        ...expectedLegacy,
        stages: [{ ...stage, approval: null }],
        backlog: [],
      });
    }),
  );

  it.effect("ignores malformed stages while keeping the backlog and legacy state", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* readShow({ stages: [{ ...stage, needsPerson: "yes" }], backlog: [backlogEntry] }),
        { ...expectedLegacy, stages: null, backlog: [backlogEntry] },
      );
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
