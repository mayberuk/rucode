import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { runPreviewPools } from "./preview-pools.ts";

const date = "2026-01-01T00:00:00.000Z";
const registry = (label = "hidden@example.test", icon = "house", name?: string) =>
  JSON.stringify({
    version: 1,
    machineScope: "any",
    accounts: {
      privateKey: {
        key: "privateKey",
        provider: "claudeAgent",
        planKind: "individual",
        scope: "personal",
        plan: "max",
        organizationId: null,
        label,
        icon,
        color: "#123456",
        poolOverride: null,
        createdAt: date,
        updatedAt: date,
      },
    },
    bindings: {
      claudeAgent: {
        accountKey: "privateKey",
        origin: "adopted",
        boundaryOverride: false,
        boundAt: date,
      },
    },
    pending: {},
    poolNames: name ? { "claudeAgent:personal": { name, updatedAt: date } } : {},
  });

const settings = (automatic: boolean, left: number) =>
  JSON.stringify({
    accountSwitching: { automatic, moveAtWeeklyLeftPercent: left },
    providerInstances: {
      privateCopy: {
        driver: "claudeAgent",
        displayName: "hidden@example.test",
        environment: [
          { name: "ANTHROPIC_API_KEY", value: "invented-key" },
          { name: "MODE", value: "private-value" },
        ],
      },
    },
  });

it.layer(NodeServices.layer)("preview-pools", (it) => {
  it.effect("shows a move and identifies the possible icon winners", () =>
    Effect.gen(function* () {
      const a = JSON.parse(registry());
      Object.assign(a.accounts.privateKey, { planKind: "organization", organizationId: "studio" });
      const b = structuredClone(a);
      Object.assign(b.accounts.privateKey, { icon: "star", poolOverride: "claudeAgent:personal" });
      const files = new Map([
        ["s", "{}"],
        ["a", JSON.stringify(a)],
        ["b", JSON.stringify(b)],
      ]);
      const current = yield* Console.Console;
      const output: string[] = [];
      yield* runPreviewPools([
        "--settings",
        "s",
        "--registry",
        "a",
        "--settings",
        "s",
        "--registry",
        "b",
        "--json",
      ]).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            readFileString: (file) => Effect.succeed(files.get(file)!),
          }),
        ),
        Effect.provideService(Console.Console, {
          ...current,
          log: (line: string) => output.push(line),
        }),
      );
      const result = JSON.parse(output.join(""));
      expect(result.differences).toContainEqual({
        account: "Account 1",
        pool: "Personal",
        setting: "membership",
        values: {
          "Machine 1": null,
          "Machine 2": { backup: true, order: 0, keep: { _tag: "percent", left: 30 } },
        },
        result: { backup: true, order: 0, keep: { _tag: "percent", left: 30 } },
      });
      expect(result.dependsOnMachineIds).toContainEqual({
        account: "Account 1",
        setting: "icon",
        candidates: ["house", "star"],
      });
    }),
  );

  it.effect(
    "reads just the paired copies, prints safe text and JSON, and compares a second conversion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const files = [
          `// saved settings\n${settings(true, 9).slice(0, -1)},}`,
          registry(),
          settings(false, 3),
          registry(),
          settings(true, 2),
          registry("private-name", "star", "private-pool"),
        ];
        const paths = files.map((_, i) => path.join(dir, String(i)));
        for (const [i, file] of files.entries()) yield* fs.writeFileString(paths[i]!, file);
        const args = paths.flatMap((file, i) => [i % 2 === 0 ? "--settings" : "--registry", file]);
        const current = yield* Console.Console;
        for (const json of [true, false]) {
          const reads: string[] = [];
          const output: string[] = [];
          const unexpected = () => {
            throw new Error("The preview may only read the supplied files.");
          };
          const readOnly = FileSystem.makeNoop({
            readFileString(file) {
              expect(paths).toContain(file);
              reads.push(file);
              return fs.readFileString(file);
            },
            readFile: unexpected,
            open: unexpected,
            writeFile: unexpected,
            writeFileString: unexpected,
            remove: unexpected,
            rename: unexpected,
          });
          yield* runPreviewPools(json ? [...args, "--json"] : args).pipe(
            Effect.provideService(FileSystem.FileSystem, readOnly),
            Effect.provideService(Console.Console, {
              ...current,
              log: (line: string) => output.push(line),
            }),
          );
          expect(reads.toSorted()).toEqual(paths.toSorted());
          const text = output.join("\n");
          expect(text).not.toMatch(/@|private|invented-key|ANTHROPIC_API_KEY/i);
          if (json) {
            const result = JSON.parse(text);
            expect(result.secondRunUnchanged).toBe(true);
            expect(result.totals).toEqual({ accounts: 1, memberships: 1, pools: 1 });
            expect(result.machines.map((machine: { name: string }) => machine.name)).toEqual([
              "Machine 1",
              "Machine 2",
              "Machine 3",
            ]);
            expect(result.machines[0]).toMatchObject({
              follows: [{ provider: "claudeAgent", pool: "Personal" }],
              copies: [
                {
                  instanceId: "claudeAgent",
                  result: "account",
                  account: "Account 1",
                  pool: "Personal",
                  sharesLoginOf: null,
                },
                {
                  instanceId: "Copy 1",
                  result: "apiKey",
                  account: null,
                  pool: null,
                  sharesLoginOf: null,
                },
              ],
              hidden: { environmentValues: 2, emails: 2, apiKeys: 1 },
              notes: ["Keeping 9%, the largest changed switching threshold."],
            });
            expect(result.differences).toEqual([
              {
                pool: "Pool 1",
                setting: "keep",
                values: { "Machine 1": 9, "Machine 2": 3, "Machine 3": 2 },
                result: 9,
              },
              {
                pool: "Pool 1",
                setting: "switchAutomatically",
                values: { "Machine 1": true, "Machine 2": false, "Machine 3": true },
                result: false,
              },
              {
                pool: "Pool 1",
                setting: "name",
                values: { "Machine 1": null, "Machine 2": null, "Machine 3": "Pool 1" },
                result: "Pool 1",
              },
              {
                account: "Account 1",
                setting: "name",
                values: { "Machine 1": "Name 1", "Machine 2": "Name 1", "Machine 3": "Name 2" },
                result: "Name 2",
              },
              {
                account: "Account 1",
                setting: "icon",
                values: { "Machine 1": "house", "Machine 2": "house", "Machine 3": "star" },
                result: "star",
              },
            ]);
          } else {
            expect(text).toContain("Machine 1");
            expect(text).toContain("Copy 1");
            expect(text).toContain("Personal");
            expect(text).toContain("9%");
            expect(text).toContain("Automatic switching");
            expect(text).toContain("off");
            expect(text).toContain("Second run unchanged");
          }
        }
        expect((yield* fs.readDirectory(dir)).toSorted()).toEqual(["0", "1", "2", "3", "4", "5"]);
        expect(yield* Effect.forEach(paths, (file) => fs.readFileString(file))).toEqual(files);
      }),
  );

  it.effect.each([
    ["missing settings", null, "Cannot read settings for Machine 1."],
    ["missing registry", null, "Cannot read registry for Machine 1."],
    ["malformed settings", "{bad@example.test", "Cannot read settings for Machine 1."],
    [
      "invalid threshold",
      '{"accountSwitching":{"moveAtWeeklyLeftPercent":"bad@example.test"}}',
      "Cannot read settings for Machine 1.",
    ],
    [
      "invalid registry",
      '{"version":2,"value":"bad@example.test"}',
      "Cannot read registry for Machine 1.",
    ],
  ] as const)("rejects %s without exposing its value or path", ([name, value, reason]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const settingsPath = path.join(dir, "settings@example.test");
      const registryPath = path.join(dir, "registry@example.test");
      const settingsData = name.endsWith("registry") ? "{}" : value;
      const registryData = name.endsWith("registry") ? value : registry();
      if (settingsData !== null) yield* fs.writeFileString(settingsPath, settingsData);
      if (registryData !== null) yield* fs.writeFileString(registryPath, registryData);
      const error = yield* Effect.flip(
        runPreviewPools(["--settings", settingsPath, "--registry", registryPath]),
      );
      expect(error.message).toBe(reason);
      expect(JSON.stringify(error)).not.toContain("@");
    }),
  );

  it.effect.each([
    {
      name: "unequal numbers of files",
      args: ["--settings", "a", "--registry", "b", "--settings", "c"],
    },
    { name: "no settings", args: ["--registry", "missing@example.test"] },
    { name: "no registry", args: ["--settings", "missing@example.test"] },
  ])("rejects $name before reading any path", ({ args }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(runPreviewPools(args));
      expect(error.message).toBe("Pass one --settings and one --registry per machine.");
    }),
  );
});
