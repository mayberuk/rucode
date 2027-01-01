import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReadyToTryReport } from "@t3tools/contracts/coordinator";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { QuestionInboxError } from "@t3tools/contracts/questionInbox";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ChiefDirectory } from "../chief/services.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { layerRuntimeCoreDependenciesBase } from "../server.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ReadyToTry from "./ReadyToTry.ts";

const threadId = ThreadId.make("thread:export");
const otherThread = ThreadId.make("thread:import");

const EVENING = "2026-12-20T20:00:00.000Z";
const NIGHT = "2026-12-21T03:00:00.000Z";
const MORNING = "2026-12-21T08:00:00.000Z";

const pullRequest = (
  number: number,
  state: "open" | "merged" | "closed" | null,
  source: ThreadPullRequestLink["source"] = "created",
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/app",
  number,
  url: `https://github.com/acme/app/pull/${number}`,
  source,
  linkedAt: EVENING,
  snapshot:
    state === null
      ? null
      : {
          state,
          title: "Add CSV export",
          headBranch: "csv-export",
          baseBranch: "main",
          isDraft: false,
          updatedAt: EVENING,
          syncedAt: EVENING,
        },
  stack: null,
});

const instanceId = ProviderInstanceId.make("codex");
const createdAt = DateTime.makeUnsafe(EVENING);
const appThread = (
  id: ThreadId,
  pullRequests: ReadonlyArray<ThreadPullRequestLink>,
): OrchestrationV2AppThread => ({
  id,
  projectId: ProjectId.make("project"),
  title: "CSV export",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  branch: null,
  worktreePath: null,
  pullRequests,
  activeProviderThreadId: null,
  createdAt,
  updatedAt: createdAt,
  archivedAt: null,
  settledAt: null,
  settledOverride: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const layerTest = Layer.mergeAll(
  ProcessRunner.layer,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  ),
).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ready-" });
  yield* TestClock.setTime(Date.parse(EVENING));
  const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), baseDir);
  const { stateDir } = Context.get(yield* Layer.build(layerConfig), ServerConfig.ServerConfig);
  const link = (id: ThreadId, ...pullRequests: ReadonlyArray<ThreadPullRequestLink>) =>
    projections.apply({
      id: EventId.make(`created:${id}`),
      type: "thread.created",
      threadId: id,
      occurredAt: createdAt,
      payload: appThread(id, pullRequests),
    });
  yield* link(threadId);
  yield* link(otherThread);
  /** Each call is a server started on the same state folder. */
  const start = Layer.build(
    ReadyToTry.layer.pipe(
      Layer.provide(ServerEnvironment.layer),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerConfig),
    ),
  ).pipe(Effect.map((context) => Context.get(context, ReadyToTry.ReadyToTry)));
  const filePath = ReadyToTry.readyToTryPath(stateDir);
  return { fs, stateDir, filePath, start, store: yield* start, link };
});

const goTo = (time: string) => TestClock.setTime(Date.parse(time));

const report = (name: string): ReadyToTryReport => ({
  name,
  firstStep: "Open Settings",
  how: "Open Settings and press Export.",
  link: "https://acme.test/export",
  installedOn: [{ place: "Build server", item: "acme", version: "1.4.0", readBack: "1.4.0" }],
});

const reported = (what: string, reportedAt: string, fields: object = {}) => ({
  threadId,
  source: "report",
  failed: false,
  what,
  name: what,
  firstStep: "Open Settings",
  how: "Open Settings and press Export.",
  link: "https://acme.test/export",
  installedOn: [{ place: "Build server", item: "acme", version: "1.4.0", checked: true }],
  reportedAt,
  doneAt: null,
  agedOutAt: null,
  ...fields,
});

const refusal = <A>(effect: Effect.Effect<A, QuestionInboxError>) =>
  Effect.map(Effect.flip(effect), ({ reason, detail }) => ({ reason, detail }));

it.layer(layerTest)("ReadyToTry", (it) => {
  describe("reports", () => {
    it.effect(
      "requires a picture while a Chief is reachable and saves the picture with the report",
      () =>
        Effect.gen(function* () {
          const { store } = yield* setup;
          const input = report("Export");
          expect(yield* refusal(store.report(threadId, { ...input, picture: "  " }))).toEqual({
            reason: "refused",
            detail: "Add a picture before calling this ready.",
          });
          expect(yield* store.list).toEqual([]);
          yield* store.report(threadId, { ...input, picture: "export.png" });
          expect(yield* store.list).toEqual([
            reported("Export", EVENING, { picture: "export.png" }),
          ]);
        }).pipe(
          Effect.provideService(ChiefDirectory, {
            here: Effect.succeed(null),
            find: Effect.succeed({ place: "here" as const }),
          }),
        ),
    );
    it.effect("keeps everything a thread reported, also after a restart", () =>
      Effect.gen(function* () {
        const { start, store } = yield* setup;
        yield* store.report(threadId, report("CSV export"));
        expect(yield* store.list).toEqual([reported("CSV export", EVENING)]);
        expect(yield* (yield* start).list).toEqual([reported("CSV export", EVENING)]);
      }),
    );

    it.effect("keeps a report without a link or a version", () =>
      Effect.gen(function* () {
        const { store } = yield* setup;
        yield* store.report(threadId, {
          name: "CSV export",
          firstStep: "Press Export",
          how: "Press Export.",
          installedOn: [{ place: "Build server", item: "acme" }],
        });
        expect(yield* store.list).toEqual([
          reported("CSV export", EVENING, {
            firstStep: "Press Export",
            how: "Press Export.",
            link: null,
            installedOn: [{ place: "Build server", item: "acme", version: null, checked: false }],
          }),
        ]);
      }),
    );

    it.effect("replaces only the same thread's report and lists it as not done", () =>
      Effect.gen(function* () {
        const { store } = yield* setup;
        yield* store.report(threadId, report("CSV export"));
        yield* store.report(otherThread, report("CSV import"));
        yield* store.markDone(threadId);
        yield* goTo(MORNING);
        yield* store.report(threadId, report("CSV export with headers"));
        expect(yield* store.list).toEqual([
          reported("CSV import", EVENING, { threadId: otherThread }),
          reported("CSV export with headers", MORNING),
        ]);
      }),
    );

    it.effect.each([
      ["open", pullRequest(2, "open")],
      ["not read yet", pullRequest(2, null)],
    ] as const)("refuses while a linked pull request is %s", ([, open]) =>
      Effect.gen(function* () {
        const { link, store } = yield* setup;
        yield* link(threadId, pullRequest(1, "merged"), open);
        expect(yield* refusal(store.report(threadId, report("CSV export")))).toEqual({
          reason: "refused",
          detail:
            "A linked pull request is still open. Report ready to try after it is merged and installed.",
        });
        expect(yield* store.list).toEqual([]);
      }),
    );

    it.effect("accepts when a pull request linked hours ago could never be read", () =>
      Effect.gen(function* () {
        const { link, store } = yield* setup;
        yield* link(threadId, pullRequest(1, "merged"), pullRequest(2, null));
        yield* goTo(MORNING);
        yield* store.report(threadId, report("CSV export"));
        expect(yield* store.list).toEqual([reported("CSV export", MORNING)]);
      }),
    );

    it.effect("still refuses hours later while a pull request it can read is open", () =>
      Effect.gen(function* () {
        const { link, store } = yield* setup;
        yield* link(threadId, pullRequest(1, null), pullRequest(2, "open"));
        yield* goTo(MORNING);
        expect((yield* refusal(store.report(threadId, report("CSV export")))).reason).toBe(
          "refused",
        );
        expect(yield* store.list).toEqual([]);
      }),
    );

    it.effect("accepts once every pull request still linked is merged or closed", () =>
      Effect.gen(function* () {
        const { link, store } = yield* setup;
        yield* link(
          threadId,
          pullRequest(1, "merged"),
          pullRequest(2, "closed"),
          pullRequest(3, "open", "stack-dismissed"),
        );
        yield* store.report(threadId, report("CSV export"));
        expect(yield* store.list).toEqual([reported("CSV export", EVENING)]);
      }),
    );

    it.effect("keeps every report of threads that report at once", () =>
      Effect.gen(function* () {
        const { start, store } = yield* setup;
        yield* Effect.all(
          [
            store.report(threadId, report("CSV export")),
            store.report(otherThread, report("CSV import")),
          ],
          { concurrency: "unbounded" },
        );
        const threads = (yield* (yield* start).list).map((entry) => entry.threadId);
        expect(threads.toSorted()).toEqual([threadId, otherThread]);
      }),
    );

    it.effect("names the thread in changes", () =>
      Effect.gen(function* () {
        const { store } = yield* setup;
        const changed = yield* store.changes.pipe(
          Stream.take(4),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* store.report(threadId, report("CSV export"));
        yield* store.report(otherThread, report("CSV import"));
        yield* store.markDone(threadId);
        yield* store.undoDone(threadId);
        expect(yield* Fiber.join(changed)).toEqual([threadId, otherThread, threadId, threadId]);
      }),
    );
  });

  describe("done", () => {
    it.effect("marks the current entry done once and undoes it", () =>
      Effect.gen(function* () {
        const { store } = yield* setup;
        yield* store.report(threadId, report("CSV export"));
        yield* goTo(NIGHT);
        yield* store.markDone(threadId);
        yield* goTo(MORNING);
        yield* store.markDone(threadId);
        expect(yield* store.list).toEqual([reported("CSV export", EVENING, { doneAt: NIGHT })]);
        yield* store.undoDone(threadId);
        expect(yield* store.list).toEqual([reported("CSV export", EVENING)]);
      }),
    );

    it.effect(
      "moves an entry done for more than a day to the older ones, and Undo returns it",
      () =>
        Effect.gen(function* () {
          const { store } = yield* setup;
          yield* store.report(threadId, report("CSV export"));
          yield* store.markDone(threadId);
          yield* goTo("2026-12-21T20:00:00.000Z");
          expect(yield* store.list).toEqual([reported("CSV export", EVENING, { doneAt: EVENING })]);
          yield* goTo("2026-12-21T20:00:00.001Z");
          expect(yield* store.list).toEqual([
            reported("CSV export", EVENING, {
              doneAt: EVENING,
              agedOutAt: "2026-12-21T20:00:00.001Z",
            }),
          ]);
          yield* store.undoDone(threadId);
          expect(yield* store.list).toEqual([reported("CSV export", EVENING)]);
        }),
    );

    it.effect("answers not-found for a thread without an entry", () =>
      Effect.gen(function* () {
        const { store } = yield* setup;
        yield* store.report(otherThread, report("CSV import"));
        const notFound = { reason: "not-found", detail: undefined };
        expect(yield* refusal(store.markDone(threadId))).toEqual(notFound);
        expect(yield* refusal(store.undoDone(threadId))).toEqual(notFound);
      }),
    );
  });

  it.effect("lets a thread take back its own item, until the person marked it done", () =>
    Effect.gen(function* () {
      const { fs, filePath, start, store } = yield* setup;
      yield* store.report(threadId, report("CSV export"));
      yield* store.report(otherThread, report("CSV import"));
      yield* goTo(MORNING);
      yield* store.withdraw(threadId, "Nothing to try: a docs-only change.");
      const after = [
        reported("CSV export", EVENING, { agedOutAt: MORNING }),
        reported("CSV import", EVENING, { threadId: otherThread }),
      ];
      expect(yield* store.list).toMatchObject(after);
      expect(yield* (yield* start).list).toMatchObject(after);
      expect(yield* fs.readFileString(filePath)).toContain("Nothing to try: a docs-only change.");

      yield* store.markDone(otherThread);
      expect((yield* refusal(store.withdraw(otherThread, "Too late."))).reason).toBe("refused");
      expect((yield* refusal(store.withdraw(threadId, "Again."))).reason).toBe("refused");
    }),
  );

  it.effect("moves an entry to the older ones after 14 days and never drops it", () =>
    Effect.gen(function* () {
      const { start, store } = yield* setup;
      yield* store.report(threadId, report("CSV export"));
      yield* goTo("2027-01-03T20:00:00.000Z");
      expect(yield* store.list).toEqual([reported("CSV export", EVENING)]);
      const aged = "2027-01-03T20:00:00.001Z";
      yield* goTo(aged);
      const older = reported("CSV export", EVENING, { agedOutAt: aged });
      expect(yield* store.list).toEqual([older]);

      yield* goTo("2027-02-01T08:00:00.000Z");
      const restarted = yield* start;
      expect(yield* restarted.list).toEqual([older]);
      yield* restarted.report(threadId, report("CSV export again"));
      expect(yield* restarted.list).toEqual([
        older,
        reported("CSV export again", "2027-02-01T08:00:00.000Z"),
      ]);
    }),
  );

  it.effect("ages an entry nobody listed before a new report could replace it", () =>
    Effect.gen(function* () {
      const { store } = yield* setup;
      yield* store.report(threadId, report("CSV export"));
      const later = "2027-01-10T08:00:00.000Z";
      yield* goTo(later);
      yield* store.report(threadId, report("CSV export again"));
      expect(yield* store.list).toEqual([
        reported("CSV export", EVENING, { agedOutAt: later }),
        reported("CSV export again", later),
      ]);
    }),
  );

  it.effect("reads a file from when chats that finished overnight were listed too", () =>
    Effect.gen(function* () {
      const { filePath, fs, start } = yield* setup;
      const overnight = {
        ...reported("", NIGHT),
        source: "night",
        what: null,
        how: null,
        link: null,
        installedOn: [],
      };
      const entries = [reported("CSV export", EVENING), { ...overnight, threadId: otherThread }];
      yield* fs.writeFileString(filePath, JSON.stringify({ version: 1, entries }));
      expect(yield* (yield* start).list).toEqual([reported("CSV export", EVENING)]);
    }),
  );

  it.effect.each<readonly [string, string]>([
    ["is not JSON", "{ broken"],
    ["has another shape", '{"version":1,"entries":[{"threadId":"thread:export"}]}'],
  ])("sets a file aside that %s, and goes on empty", ([, contents]) =>
    Effect.gen(function* () {
      const { filePath, fs, start, stateDir } = yield* setup;
      yield* fs.writeFileString(filePath, contents);
      const store = yield* start;
      expect(yield* store.list).toEqual([]);
      const aside = `${filePath}.unreadable-2026-12-20T20-00-00.000Z`;
      expect(yield* fs.readFileString(aside)).toBe(contents);
      yield* store.report(threadId, report("CSV export"));
      expect(yield* (yield* start).list).toEqual([reported("CSV export", EVENING)]);
      expect(
        (yield* fs.readDirectory(stateDir)).filter((name) => name.includes("ready")).toSorted(),
      ).toEqual(["ready-to-try.json", "ready-to-try.json.unreadable-2026-12-20T20-00-00.000Z"]);
    }),
  );

  it.effect("reports a save that failed and does not list what it could not keep", () =>
    Effect.gen(function* () {
      const { fs, stateDir, store } = yield* setup;
      yield* store.report(threadId, report("CSV export"));
      yield* fs.rename(stateDir, `${stateDir}-gone`);
      yield* fs.writeFileString(stateDir, "a file where the folder was");
      const failed = { reason: "failed", detail: undefined };
      expect(yield* refusal(store.report(otherThread, report("CSV import")))).toEqual(failed);
      expect(yield* refusal(store.markDone(threadId))).toEqual(failed);
      expect(yield* store.list).toEqual([reported("CSV export", EVENING)]);
    }),
  );

  it.effect("marks what was tried only while that version is the installed one", () =>
    Effect.gen(function* () {
      const { fs, start } = yield* setup;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ready-home-" });
      yield* fs.makeDirectory(`${home}/.claude/plugins`, { recursive: true });
      const install = (version: string) =>
        fs.writeFileString(
          `${home}/.claude/plugins/installed_plugins.json`,
          JSON.stringify({ plugins: { "acme@shop": [{ scope: "user", version }] } }),
        );
      const store = yield* start;
      const tried = (product: string, version: string) => ({
        ...report("CSV export"),
        tried: { threadId: otherThread, product, version, picture: "end.png" },
      });
      const marks = Effect.gen(function* () {
        const entries = yield* store.list;
        const found = yield* store.triedMarks(entries);
        return entries.map((entry) => found.get(entry));
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, { PATH: home }),
      );

      yield* install("1.4.0");
      yield* store.report(threadId, tried("acme", "v1.4.0"));
      expect(yield* marks).toEqual([{ version: "acme 1.4.0" }]);
      const restarted = yield* start;
      expect(yield* restarted.list).toMatchObject([
        { tried: { product: "acme", version: "v1.4.0" } },
      ]);
      yield* install("v1.4.0");
      expect(yield* marks).toEqual([{ version: "acme 1.4.0" }]);
      yield* install("1.5.0");
      expect(yield* marks).toEqual([undefined]);
      yield* fs.writeFileString(`${home}/.claude/plugins/installed_plugins.json`, "broken");
      expect(yield* marks).toEqual([undefined]);

      yield* store.report(threadId, tried("rucode", packageJson.version));
      expect(yield* marks).toEqual([{ version: `RuCode ${packageJson.version}` }]);
      yield* store.report(threadId, tried("rucode", "0.0.0-older"));
      expect(yield* marks).toEqual([undefined]);
      yield* store.report(threadId, tried("the iPhone app", "1.4.0"));
      expect(yield* marks).toEqual([undefined]);
      yield* store.report(threadId, report("CSV export"));
      expect(yield* marks).toEqual([undefined]);
      yield* store.report(threadId, {
        ...report("CSV export"),
        tried: { notTried: "needs your Mac" },
      });
      expect(yield* marks).toEqual([{ notTried: "needs your Mac" }]);
      const off = {
        on: true,
        createdAt: EVENING,
        maySettings: false,
        notify: "never" as const,
        triedFirst: false,
      };
      const silenced = yield* marks.pipe(
        Effect.provideService(ChiefDirectory, {
          here: Effect.succeed({ thread: {} as OrchestrationV2ThreadShell, profile: off }),
          find: Effect.succeed({ place: "here" as const }),
        }),
      );
      expect(silenced).toEqual([undefined]);
    }),
  );

  it.effect("marks from one reading of dispatch for a minute, and checks a report afresh", () =>
    Effect.gen(function* () {
      const { fs, start } = yield* setup;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ready-dp-" });
      yield* fs.copyFile(
        `${import.meta.dirname}/../pluginCards/runs/fixtures/fake-dp.sh`,
        `${home}/dp`,
      );
      yield* fs.chmod(`${home}/dp`, 0o755);
      yield* fs.writeFileString(`${home}/1.out`, JSON.stringify({ version: "v2.5.0" }));
      for (const call of [2, 3, 4]) {
        yield* fs.writeFileString(`${home}/${call}.out`, JSON.stringify({ version: "2.6.0" }));
      }
      yield* fs.writeFileString(`${home}/next`, "1\n");
      const starts = Effect.map(
        fs.readFileString(`${home}/calls.log`),
        (log) => log.trim().split("\n").length,
      );

      yield* Effect.gen(function* () {
        const store = yield* start;
        const marks = Effect.gen(function* () {
          const entries = yield* store.list;
          const found = yield* store.triedMarks(entries);
          return entries.map((entry) => found.get(entry));
        });
        yield* store.report(threadId, {
          ...report("CSV export"),
          tried: {
            threadId: otherThread,
            product: "dispatch",
            version: "2.5.0",
            picture: "end.png",
          },
        });

        for (let rebuild = 0; rebuild < 3; rebuild += 1) {
          expect(yield* marks).toEqual([{ version: "dispatch 2.5.0" }]);
        }
        yield* TestClock.adjust("59 seconds");
        expect(yield* marks).toEqual([{ version: "dispatch 2.5.0" }]);
        expect(yield* starts).toBe(1);

        yield* TestClock.adjust("1 second");
        expect(yield* marks).toEqual([undefined]);
        expect(yield* starts).toBe(2);

        yield* store.report(otherThread, {
          ...report("CSV import"),
          installedOn: [{ place: "box-7", item: "dispatch", version: "2.6.0" }],
        });
        expect(yield* starts).toBe(3);
        expect(yield* store.installedVersion("dispatch")).toBe("2.6.0");
        expect(yield* starts).toBe(4);
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Hostname, "box-7"),
        Effect.provideService(HostProcess.Environment, {
          PATH: `${home}:/usr/bin:/bin`,
          FAKE_DP_DIR: home,
        }),
      );
    }),
  );

  it.effect("refuses where the server did not set it up", () =>
    Effect.gen(function* () {
      const unavailable = yield* ReadyToTry.ReadyToTry;
      expect(yield* refusal(unavailable.report(threadId, report("CSV export")))).toEqual({
        reason: "failed",
        detail: "Ready to try is not available here.",
      });
      expect(yield* unavailable.list).toEqual([]);
    }),
  );
});

// Checked by the type check, not at run time. Without the store the reference refuses every report.
it("is wired into the composed server", () => {
  expectTypeOf<
    Extract<Layer.Success<typeof layerRuntimeCoreDependenciesBase>, ReadyToTry.ReadyToTryStore>
  >().not.toBeNever();
});
