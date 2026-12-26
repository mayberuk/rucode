import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EventId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type QuestionInboxError,
  type ReadyToTryReport,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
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
const finish = DateTime.makeUnsafe;

const report = (what: string): ReadyToTryReport => ({
  what,
  how: "Open Settings and press Export.",
  link: "https://acme.test/export",
  installedOn: [{ place: "Build server", item: "acme", version: "1.4.0", readBack: "1.4.0" }],
});

const reported = (what: string, reportedAt: string, fields: object = {}) => ({
  threadId,
  source: "report",
  failed: false,
  what,
  how: "Open Settings and press Export.",
  link: "https://acme.test/export",
  installedOn: [{ place: "Build server", item: "acme", version: "1.4.0", checked: true }],
  reportedAt,
  doneAt: null,
  agedOutAt: null,
  ...fields,
});

const night = (reportedAt: string, fields: object = {}) => ({
  threadId,
  source: "night",
  failed: false,
  what: null,
  how: null,
  link: null,
  installedOn: [],
  reportedAt,
  doneAt: null,
  agedOutAt: null,
  ...fields,
});

const refusal = <A>(effect: Effect.Effect<A, QuestionInboxError>) =>
  Effect.map(Effect.flip(effect), ({ reason, detail }) => ({ reason, detail }));

it.layer(layerTest)("ReadyToTry", (it) => {
  describe("reports", () => {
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
          what: "CSV export",
          how: "Press Export.",
          installedOn: [{ place: "Build server", item: "acme" }],
        });
        expect(yield* store.list).toEqual([
          reported("CSV export", EVENING, {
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
        yield* store.noteFinished(otherThread, finish(EVENING));
        yield* store.markDone(threadId);
        yield* store.undoDone(threadId);
        expect(yield* Fiber.join(changed)).toEqual([threadId, otherThread, threadId, threadId]);
      }),
    );
  });

  describe("finishes in quiet hours", () => {
    it.effect("lists a finish once, also after a restart reads it again", () =>
      Effect.gen(function* () {
        const { start, store } = yield* setup;
        yield* goTo(NIGHT);
        yield* store.noteFinished(threadId, finish(NIGHT));
        yield* store.noteFinished(threadId, finish(NIGHT));
        const restarted = yield* start;
        yield* restarted.noteFinished(threadId, finish(NIGHT));
        expect(yield* restarted.list).toEqual([night(NIGHT)]);
      }),
    );

    it.effect("keeps the latest finish of a thread when an older one is read again", () =>
      Effect.gen(function* () {
        const { store } = yield* setup;
        yield* goTo(MORNING);
        yield* store.noteFinished(threadId, finish(EVENING), { failed: true });
        expect(yield* store.list).toEqual([night(EVENING, { failed: true })]);
        yield* store.noteFinished(threadId, finish(NIGHT));
        yield* store.noteFinished(threadId, finish(EVENING), { failed: true });
        expect(yield* store.list).toEqual([night(NIGHT)]);
      }),
    );

    it.effect("keeps a report that is not done, and a report replaces a finish", () =>
      Effect.gen(function* () {
        const { store } = yield* setup;
        yield* store.report(threadId, report("CSV export"));
        yield* goTo(NIGHT);
        yield* store.noteFinished(threadId, finish(NIGHT));
        expect(yield* store.list).toEqual([reported("CSV export", EVENING)]);

        yield* store.noteFinished(otherThread, finish(NIGHT));
        yield* goTo(MORNING);
        yield* store.report(otherThread, report("CSV import"));
        expect(yield* store.list).toEqual([
          reported("CSV export", EVENING),
          reported("CSV import", MORNING, { threadId: otherThread }),
        ]);
      }),
    );

    it.effect("puts a finish beside a report that was done before it", () =>
      Effect.gen(function* () {
        const { store } = yield* setup;
        yield* store.report(threadId, report("CSV export"));
        yield* store.markDone(threadId);
        yield* goTo(NIGHT);
        yield* store.noteFinished(threadId, finish(NIGHT));
        expect(yield* store.list).toEqual([
          reported("CSV export", EVENING, { doneAt: EVENING, agedOutAt: NIGHT }),
          night(NIGHT),
        ]);
      }),
    );

    it.effect("does not bring back a finish whose report was marked done after it", () =>
      Effect.gen(function* () {
        const { start, store } = yield* setup;
        yield* store.report(threadId, report("CSV export"));
        yield* goTo(NIGHT);
        yield* store.noteFinished(threadId, finish(NIGHT));
        yield* goTo(MORNING);
        yield* store.markDone(threadId);
        const restarted = yield* start;
        yield* restarted.noteFinished(threadId, finish(NIGHT));
        expect(yield* restarted.list).toEqual([
          reported("CSV export", EVENING, { doneAt: MORNING }),
        ]);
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

    it.effect("undoes a done report beside a newer finish without making both current", () =>
      Effect.gen(function* () {
        const { store } = yield* setup;
        yield* store.report(threadId, report("CSV export"));
        yield* store.markDone(threadId);
        yield* goTo(NIGHT);
        yield* store.noteFinished(threadId, finish(NIGHT));
        yield* store.undoDone(threadId);
        expect(yield* store.list).toEqual([
          reported("CSV export", EVENING, { agedOutAt: NIGHT }),
          night(NIGHT),
        ]);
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
