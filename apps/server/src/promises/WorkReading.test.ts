import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type CoordinatorCall, CoordinatorCallId } from "@t3tools/contracts/coordinator";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { LoginReading, PieceFacts } from "@t3tools/contracts/promises";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMessage,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ReadyToTry from "../questions/ReadyToTry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkReading from "./WorkReading.ts";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const time = (ms: number) => DateTime.makeUnsafe(NOW + ms);
const at = (ms: number) => DateTime.formatIso(time(ms));

const HERE = EnvironmentId.make("environment-here");
const CHIEF = ThreadId.make("thread:chief");
const COORDINATOR = ThreadId.make("thread:coordinator");

type Row = Readonly<Record<string, unknown>>;
const lines = (rows: ReadonlyArray<Row>) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

/** A ledger that lists `parts`, plans them all and, unless told otherwise, has them approved. */
const planned = (
  parts: ReadonlyArray<string>,
  { from = -5 * DAY, approved = true } = {},
): ReadonlyArray<Row> => [
  { type: "initiative-created", at: at(from) },
  { type: "split", at: at(from + MINUTE), parts: parts.map((id) => ({ id, wave: 1 })) },
  ...parts.map((part) => ({ type: "spec-emitted", at: at(from + 2 * MINUTE), part })),
  ...(approved ? [{ type: "nod", at: at(from + 3 * MINUTE), batch: "all" }] : []),
];
const PLANNED = { at: at(-5 * DAY + 3 * MINUTE), what: "approved" };

const show = (slug: string, parts: ReadonlyArray<Row>, overrides: Row = {}) => ({
  initiative: { slug, title: `The ${slug}`, repos: null },
  parts: parts.map((part) => ({
    title: `The ${String(part.id)}`,
    repo: "app",
    zone: null,
    wave: 1,
    status: "specced",
    ...part,
  })),
  waves: [],
  progress: [],
  closed: false,
  ...overrides,
});

const link = (overrides: Partial<ThreadPullRequestLink>): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "org/app",
  number: 7,
  url: "https://github.com/org/app/pull/7",
  source: "agent",
  linkedAt: at(-DAY),
  stack: null,
  snapshot: null,
  ...overrides,
});
const snapshot = (
  state: "open" | "merged",
  mergedAt?: string,
): NonNullable<ThreadPullRequestLink["snapshot"]> => ({
  state,
  title: "Desk",
  headBranch: "desk",
  baseBranch: "main",
  isDraft: false,
  updatedAt: at(-HOUR),
  syncedAt: at(-MINUTE),
  ...(mergedAt === undefined ? {} : { mergedAt }),
});

const call = (id: string, overrides: Partial<CoordinatorCall> = {}): CoordinatorCall => ({
  id: CoordinatorCallId.make(`call_${id}`),
  createdAt: at(-HOUR),
  threadId: null,
  class: "direction",
  status: "waits-for-you",
  question: "Merge now?",
  options: [
    { key: "merge", label: "Merge now" },
    { key: "wait", label: "Wait" },
  ],
  recommended: "merge",
  chosen: null,
  why: [
    { text: "Green.", source: { kind: "repo", ref: "a.md", label: "A" } },
    { text: "Small.", source: { kind: "repo", ref: "b.md", label: "B" } },
  ],
  rejected: [{ option: "wait", text: "Nothing is left." }],
  reverse: { reversible: true, how: "Revert it.", cost: "One commit", undoEstimate: null },
  evidence: [],
  evidenceNote: "none",
  grantEntryId: null,
  outsideGrant: false,
  comparison: null,
  actedAt: null,
  reviewedAt: null,
  previousStatus: null,
  askWhy: [],
  dispatchDecision: null,
  helperThreadId: null,
  ...overrides,
});

const readyEntry = (thread: string, overrides: Row = {}) => ({
  threadId: thread,
  source: "report",
  failed: false,
  what: null,
  how: "Open it.",
  name: `Item ${thread}`,
  link: null,
  installedOn: [{ place: "biruk", item: "RuCode", version: null, checked: true }],
  reportedAt: at(-HOUR),
  doneAt: null,
  agedOutAt: null,
  ...overrides,
});

const makeLogin = Effect.fn("makeLogin")(function* (
  options: { readonly without?: "ready to try" | "settings" } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { PATH: hostPath } = yield* HostProcess.Environment;
  yield* TestClock.setTime(NOW);
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-work-reading-" });
  const bin = path.join(root, "bin");
  const shown = path.join(root, "shown");
  const initiatives = path.join(root, "initiatives");
  const feedFile = path.join(root, "feed", "runs.jsonl");
  const dpCalls = path.join(root, "dp-calls");
  yield* fs.makeDirectory(bin);
  yield* fs.makeDirectory(shown);
  yield* fs.writeFileString(dpCalls, "");
  yield* fs.writeFileString(
    path.join(bin, "dp"),
    `#!/bin/sh\necho "$3" >> "${dpCalls}"\nexec cat "${shown}/$3.json"\n`,
    { mode: 0o755 },
  );

  const layerConfig = ServerConfig.layerTest(process.cwd(), path.join(root, "server"));
  const layerStores = Layer.mergeAll(
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    CoordinatorStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
  const layerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(HERE),
    getDescriptor: Effect.succeed({
      environmentId: HERE,
      label: "Desk",
      platform: { os: "linux" as const, arch: "x64" as const },
      serverVersion: "1.2.3",
      capabilities: { repositoryIdentity: true },
    }),
  });
  const layerNeeds = Layer.mergeAll(
    layerStores,
    layerConfig,
    layerEnvironment,
    ProcessRunner.layer,
    Layer.succeed(HostProcess.Environment, {
      PATH: `${bin}:${hostPath}`,
      DISPATCH_INITIATIVES_ROOT: initiatives,
      DP_RUN_FEED: feedFile,
    }),
  );
  const layerSettings =
    options.without === "settings"
      ? Layer.empty
      : ServerSettings.layerTest({ chiefThreadId: CHIEF });
  const layerReady = options.without === "ready to try" ? Layer.empty : ReadyToTry.layer;
  const context = yield* Layer.build(
    WorkReading.layer.pipe(
      Layer.provideMerge(layerReady),
      Layer.provideMerge(layerSettings),
      Layer.provideMerge(layerNeeds),
    ),
  );
  const projections = Context.get(context, ProjectionStore.ProjectionStoreV2);
  const store = Context.get(context, CoordinatorStore.CoordinatorStore);
  const sql = Context.get(context, SqlClient.SqlClient);
  const runner = Context.get(context, ProcessRunner.ProcessRunner);
  const { read } = Context.get(context, WorkReading.WorkReading);
  const readyFile = ReadyToTry.readyToTryPath(
    Context.get(context, ServerConfig.ServerConfig).stateDir,
  );

  const touch = (file: string, ms: number) =>
    fs.utimes(file, DateTime.toDateUtc(time(ms)), DateTime.toDateUtc(time(ms)));
  const write = Effect.fnUntraced(function* (file: string, text: string, changedAt = -HOUR) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, text);
    yield* touch(file, changedAt);
  });
  const ledgerFile = (slug: string) => path.join(initiatives, slug, "ledger.jsonl");
  const ledger = (slug: string, rows: ReadonlyArray<Row>, changedAt?: number) =>
    write(ledgerFile(slug), lines(rows), changedAt);
  const showing = (slug: string, state: unknown) =>
    write(path.join(shown, `${slug}.json`), JSON.stringify(state));
  const live = (slug: string, roots: ReadonlyArray<string>, fields: Row = {}, changedAt?: number) =>
    write(
      path.join(initiatives, ".live", `${slug}.json`),
      JSON.stringify({ slug, repos: roots.map((each) => ({ root: each })), ...fields }),
      changedAt,
    );
  const feed = (rows: ReadonlyArray<Row>, file = feedFile) => write(file, lines(rows));

  const git = Effect.fnUntraced(function* (repo: string, args: ReadonlyArray<string>, ms = 0) {
    const { code, stdout, stderr } = yield* runner.run({
      command: "git",
      args: ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
      env: {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_DATE: at(ms),
        GIT_COMMITTER_DATE: at(ms),
      },
    });
    assert.strictEqual(code, 0, stderr);
    return stdout.trim();
  });
  /** A repository whose only branch, `main`, has one commit from ten days ago. */
  const repository = Effect.fnUntraced(function* (name: string) {
    const folder = path.join(root, "repos", name);
    yield* fs.makeDirectory(folder, { recursive: true });
    yield* git(folder, ["init", "-q", "-b", "main"]);
    const run = (ms: number, ...args: ReadonlyArray<string>) => git(folder, args, ms);
    const commit = (ms: number, message = "work") =>
      run(ms, "commit", "-q", "--allow-empty", "-m", message).pipe(
        Effect.andThen(run(ms, "rev-parse", "HEAD")),
      );
    yield* commit(-10 * DAY, "first");
    return { folder, run, commit };
  });

  /** One initiative, `refresh`, with `parts` in the repository `app`. */
  const refresh = Effect.fnUntraced(function* (
    parts: ReadonlyArray<string>,
    rows: ReadonlyArray<Row> = planned(parts),
  ) {
    const app = yield* repository("app");
    yield* ledger("refresh", rows);
    yield* showing(
      "refresh",
      show(
        "refresh",
        parts.map((id) => ({ id })),
      ),
    );
    yield* live("refresh", [app.folder]);
    return app;
  });

  const chat = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}, ms = -HOUR) =>
    projections.apply(
      threadCreatedEvent(`created:${id}`, makeThread(ThreadId.make(id), time(ms), overrides)),
    );
  const linked = (id: string, pullRequests: ReadonlyArray<ThreadPullRequestLink>) => {
    const thread = makeThread(ThreadId.make(id), time(-HOUR), { pullRequests });
    return projections.apply(threadCreatedEvent(`created:${id}`, thread)).pipe(
      Effect.andThen(
        projections.apply({
          id: EventId.make(`synced:${id}`),
          type: "thread.pull-request-synced",
          threadId: thread.id,
          occurredAt: time(-MINUTE),
          payload: thread,
        }),
      ),
    );
  };
  const later = TestClock.adjust(MINUTE).pipe(Effect.andThen(read));

  return {
    fs,
    path,
    root,
    initiatives,
    feedFile,
    readyFile,
    projections,
    store,
    sql,
    read,
    /** The next reading, a minute on. */
    later,
    touch,
    write,
    ledgerFile,
    ledger,
    showing,
    live,
    feed,
    repository,
    refresh,
    chat,
    linked,
    dpCalls: fs
      .readFileString(dpCalls)
      .pipe(Effect.map((text) => text.split("\n").filter((slug) => slug !== ""))),
  };
});
type Login = Effect.Success<ReturnType<typeof makeLogin>>;

const pieceOf = (reading: LoginReading, part: string, slug = "refresh"): PieceFacts => {
  assert.deepStrictEqual(reading.failed, []);
  const piece = reading.initiatives
    .find((initiative) => initiative.slug === slug)
    ?.pieces.find((candidate) => candidate.part === part);
  assert.isDefined(piece);
  return piece!;
};

const EMPTY = {
  environmentId: HERE,
  label: "Desk",
  readAt: at(0),
  version: "1.2.3",
  failed: [],
  initiatives: [],
  closedEarlier: [],
  waits: [],
  chats: [],
  calls: [],
  ready: [],
  readyLostBefore: null,
  leftOut: { chats: 0, calls: 0, ready: 0 },
} as const;

it.layer(NodeServices.layer)("WorkReading", (it) => {
  it.effect("reads a login on which no source exists as empty, not as failed", () =>
    Effect.gen(function* () {
      const { read } = yield* makeLogin();
      assert.deepStrictEqual<unknown>(yield* read, EMPTY);
    }),
  );

  it.effect("reads a folder without a ledger and a login without its live files as empty", () =>
    Effect.gen(function* () {
      const { read, write, path, initiatives, ledger, showing } = yield* makeLogin();
      yield* write(path.join(initiatives, "notes", "readme.md"), "Nothing here");
      yield* ledger("refresh", planned(["desk"]));
      yield* showing("refresh", show("refresh", [{ id: "desk" }]));
      const reading = yield* read;
      assert.deepStrictEqual(
        reading.initiatives.map(({ slug }) => slug),
        ["refresh"],
      );
      const { repoFound, marks } = pieceOf(reading, "desk");
      assert.isFalse(repoFound);
      assert.deepStrictEqual(marks.merged, {
        state: "cannot-tell",
        detail: "its repository was not found here",
      });
    }),
  );

  const dropTable = (table: string) => (login: Login) => login.sql`DROP TABLE ${login.sql(table)}`;
  const failures: ReadonlyArray<{
    readonly source: string;

    readonly failed: ReadonlyArray<string>;
    readonly harm: (
      login: Login,
    ) => Effect.Effect<unknown, PlatformError.PlatformError | SqlError.SqlError>;
  }> = [
    {
      source: "initiatives folder",

      failed: ["initiatives"],
      harm: ({ fs, initiatives, root, path, write }) =>
        fs
          .rename(initiatives, path.join(root, "moved"))
          .pipe(Effect.andThen(write(initiatives, "not a folder"))),
    },
    {
      source: "ledger",

      failed: ["initiative:refresh"],
      harm: ({ fs, ledgerFile }) =>
        fs
          .remove(ledgerFile("refresh"))
          .pipe(Effect.andThen(fs.makeDirectory(ledgerFile("refresh")))),
    },
    {
      source: "damaged ledger",
      failed: ["initiative:refresh"],
      harm: ({ write, ledgerFile }) =>
        write(
          ledgerFile("refresh"),
          `${lines(planned(["desk"]))}{"type":"gate-pa\n${lines([{ type: "nod" }])}`,
        ),
    },
    {
      source: "answer of dispatch",

      failed: ["initiative:refresh"],
      harm: ({ fs, path, root }) => fs.remove(path.join(root, "shown", "refresh.json")),
    },
    {
      source: "initiative's own live file",

      failed: ["initiative:refresh"],
      harm: ({ write, path, initiatives }) =>
        write(path.join(initiatives, ".live", "refresh.json"), '{"repos":'),
    },
    {
      source: "run feed",

      failed: ["feed"],
      harm: ({ write, feedFile }) =>
        write(feedFile, `{"ts":"${at(-HOUR)}","ev\n${lines([{ ts: at(-HOUR), event: "x" }])}`),
    },
    {
      source: "run feed backup",
      failed: ["feed"],
      harm: ({ fs, feedFile }) => fs.makeDirectory(`${feedFile}.1`, { recursive: true }),
    },
    {
      source: "repository",

      failed: ["branches:app"],
      harm: ({ fs, write, path, root }) => {
        const folder = path.join(root, "repos", "app", ".git");
        return fs
          .rename(folder, path.join(root, "moved"))
          .pipe(Effect.andThen(write(folder, "gitdir: /nowhere\n")));
      },
    },
    {
      source: "synced pull requests",
      failed: ["chats", "pull-requests"],
      harm: dropTable("orchestration_v2_projection_threads"),
    },
    {
      source: "coordinator's questions",
      failed: ["calls"],
      harm: ({ sql }) => sql`
        INSERT INTO coordinator_records (kind, id, status, created_at, updated_at, body_json)
        VALUES ('call', 'damaged', 'waits-for-you', ${at(-HOUR)}, ${at(-HOUR)}, '{}')
      `,
    },
    {
      source: "recorded waits",
      failed: ["waits"],
      harm: ({ sql }) => sql`
        INSERT INTO coordinator_records (kind, id, status, created_at, updated_at, body_json)
        VALUES ('piece-wait', 'damaged', 'open', ${at(-HOUR)}, ${at(-HOUR)}, '{}')
      `,
    },
    {
      source: "ready to try list",

      failed: ["ready"],
      harm: ({ read, fs, readyFile }) =>
        read.pipe(Effect.andThen(fs.makeDirectory(readyFile, { recursive: true }))),
    },
  ];
  it.effect.each(failures)("a failed read of the $source is not an empty one", ({ failed, harm }) =>
    Effect.gen(function* () {
      const login = yield* makeLogin();
      yield* login.refresh(["desk"]);
      yield* harm(login);
      const reading = yield* login.later;
      assert.deepStrictEqual(
        reading.failed.map(({ source }) => source),
        failed,
      );
      assert.isTrue(reading.failed.every(({ why }) => why.trim() !== ""));
      const silenced = failed.some((source) => source.startsWith("initiative"));
      assert.lengthOf(reading.initiatives, silenced ? 0 : 1);
    }),
  );

  it.effect.each([
    { without: "ready to try", source: "ready", name: "ready to try service" },
    { without: "settings", source: "chats", name: "chat list" },
  ] as const)("a failed read of the $name is not an empty one", ({ without, source }) =>
    Effect.gen(function* () {
      const { read } = yield* makeLogin({ without });
      assert.deepStrictEqual(
        (yield* read).failed.map((failure) => failure.source),
        [source],
      );
    }),
  );

  it.effect("reads a source again after it failed", () =>
    Effect.gen(function* () {
      const { refresh, read, later, fs, feedFile, feed } = yield* makeLogin();
      yield* refresh(["desk"]);
      yield* fs.makeDirectory(feedFile, { recursive: true });
      assert.lengthOf((yield* read).failed, 1);
      yield* fs.remove(feedFile);
      yield* feed([{ ts: at(-HOUR), event: "run-opened", initiative: "refresh", part: "desk" }]);
      assert.strictEqual(pieceOf(yield* later, "desk").startedAt, at(-HOUR));
    }),
  );

  it.effect("an unreadable stage list is a failed read", () =>
    Effect.gen(function* () {
      const { refresh, showing, read } = yield* makeLogin();
      yield* refresh(["desk"]);
      yield* showing("refresh", show("refresh", [{ id: "desk" }], { stages: [{ number: "one" }] }));
      const reading = yield* read;
      assert.deepStrictEqual(reading.failed, [
        {
          source: "initiative:refresh",
          why: "Could not read dispatch's state of refresh: its stages are not readable",
        },
      ]);
      assert.deepStrictEqual(reading.initiatives, []);
    }),
  );

  it.effect("a changed ledger shows in the next reading", () =>
    Effect.gen(function* () {
      const { refresh, ledger, read } = yield* makeLogin();
      yield* refresh(["desk"]);
      const first = yield* read;
      assert.deepStrictEqual(pieceOf(first, "desk").recorded, PLANNED);
      yield* ledger(
        "refresh",
        [...planned(["desk"]), { type: "gate-fail", at: at(-MINUTE), part: "desk" }],
        -MINUTE,
      );
      yield* TestClock.adjust(MINUTE - 1);
      assert.strictEqual(yield* read, first);
      yield* TestClock.adjust(1);
      const second = yield* read;
      assert.deepStrictEqual(pieceOf(second, "desk").recorded, {
        at: at(-MINUTE),
        what: "gate failed",
      });
      assert.strictEqual(second.readAt, at(MINUTE));
    }),
  );

  it.effect("an unchanged ledger is not read twice", () =>
    Effect.gen(function* () {
      const { refresh, ledger, read, later, dpCalls } = yield* makeLogin();
      yield* refresh(["desk"]);
      yield* read;
      // The same size and time, so only a second look inside could tell.
      yield* ledger("refresh", planned(["desk"], { from: -4 * DAY }));
      assert.deepStrictEqual(pieceOf(yield* later, "desk").recorded, PLANNED);
      assert.deepStrictEqual(yield* dpCalls, ["refresh"]);
    }),
  );

  it.effect("makes one reading for all who ask at once, and keeps it when the first gives up", () =>
    Effect.gen(function* () {
      const { refresh, read, dpCalls } = yield* makeLogin();
      yield* refresh(["desk"]);
      const first = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
      const others = yield* Effect.all([read, read], { concurrency: "unbounded" }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Fiber.interrupt(first);
      const [second, third] = yield* Fiber.join(others);
      assert.strictEqual(second, third);
      assert.strictEqual(pieceOf(second, "desk").part, "desk");
      assert.deepStrictEqual(yield* dpCalls, ["refresh"]);
    }),
  );

  it.effect("a quiet ledger, a note and an unmerged dependency hide no piece", () =>
    Effect.gen(function* () {
      const { refresh, ledger, showing, read } = yield* makeLogin();
      yield* refresh(["desk"]);
      yield* ledger(
        "refresh",
        [
          ...planned(["desk", "rail"]),
          { type: "discovery", at: at(-3 * DAY), part: "desk", text: "Odd" },
        ],
        -3 * DAY,
      );
      yield* showing(
        "refresh",
        show("refresh", [{ id: "desk" }, { id: "rail", dependsOn: ["desk"] }]),
      );
      const reading = yield* read;
      assert.strictEqual(reading.initiatives[0]?.lastEventAt, at(-3 * DAY));
      const facts = ["desk", "rail"].map((part) => {
        const { agreed, recorded, finished, dependsOn } = pieceOf(reading, part);
        return { part, agreed, recorded, finished, dependsOn };
      });
      const agreed = { at: PLANNED.at, by: null, text: "all", outOfDate: false };
      assert.deepStrictEqual(facts, [
        { part: "desk", agreed, recorded: PLANNED, finished: null, dependsOn: [] },
        { part: "rail", agreed, recorded: PLANNED, finished: null, dependsOn: ["desk"] },
      ]);
    }),
  );

  it.effect("keeps an initiative closed over seven days ago as its slug and time", () =>
    Effect.gen(function* () {
      const { ledger, showing, read, dpCalls } = yield* makeLogin();
      const closing = (ms: number) => ({ type: "initiative-closed", at: at(ms) });
      yield* ledger("eight", [...planned(["a"], { from: -9 * DAY }), closing(-8 * DAY)]);
      yield* ledger("seven", [...planned(["b"], { from: -9 * DAY }), closing(-7 * DAY)]);
      yield* ledger("again", [
        ...planned(["c"], { from: -9 * DAY }),
        closing(-8 * DAY),
        { type: "initiative-reopened", at: at(-7.5 * DAY) },
      ]);
      yield* showing("seven", show("seven", [{ id: "b" }], { closed: true }));
      yield* showing("again", show("again", [{ id: "c" }]));
      const reading = yield* read;
      assert.deepStrictEqual(reading.failed, []);
      assert.deepStrictEqual(reading.closedEarlier, [{ slug: "eight", at: at(-8 * DAY) }]);
      assert.deepStrictEqual(
        reading.initiatives.map(({ slug, closed, pieces }) => ({
          slug,
          closed,
          finished: pieces[0]?.finished ?? null,
        })),
        [
          { slug: "again", closed: false, finished: null },
          {
            slug: "seven",
            closed: true,
            finished: { at: at(-7 * DAY), reason: "closed", by: "ledger" },
          },
        ],
      );
      assert.deepStrictEqual((yield* dpCalls).toSorted(), ["again", "seven"]);
    }),
  );

  it.effect("reports a commit on the piece's branch, local or fetched, in the next reading", () =>
    Effect.gen(function* () {
      const { refresh, read, later } = yield* makeLogin();
      const app = yield* refresh(["desk"]);
      assert.deepStrictEqual(pieceOf(yield* read, "desk").recorded, PLANNED);
      yield* app.run(0, "checkout", "-q", "-b", "desk");
      yield* app.commit(-2 * HOUR);
      const commitAt = (ms: number) => ({ at: at(ms), what: "commit on its branch" });
      assert.deepStrictEqual(pieceOf(yield* later, "desk").recorded, commitAt(-2 * HOUR));
      const fetched = yield* app.commit(-HOUR);
      yield* app.run(0, "update-ref", "refs/remotes/origin/desk", fetched);
      yield* app.run(0, "reset", "-q", "--hard", "HEAD~1");
      yield* app.run(0, "update-ref", "refs/remotes/origin/main", "main");
      assert.deepStrictEqual(pieceOf(yield* later, "desk").recorded, commitAt(-HOUR));
    }),
  );

  it.effect("a new branch without commits records nothing and is not merged", () =>
    Effect.gen(function* () {
      const { refresh, read } = yield* makeLogin();
      const app = yield* refresh(["desk"]);
      yield* app.commit(-HOUR);
      yield* app.run(0, "branch", "desk");
      yield* app.commit(-MINUTE);
      const { recorded, finished } = pieceOf(yield* read, "desk");
      assert.deepStrictEqual(recorded, PLANNED);
      assert.isNull(finished);
    }),
  );

  it.effect("a merge that moves only the default branch is seen", () =>
    Effect.gen(function* () {
      const { refresh, read, later } = yield* makeLogin();
      const app = yield* refresh(["desk"]);
      yield* app.run(0, "checkout", "-q", "-b", "desk");
      yield* app.commit(-6 * HOUR);
      const head = yield* app.commit(-5 * HOUR);
      assert.isNull(pieceOf(yield* read, "desk").finished);

      yield* app.run(0, "checkout", "-q", "main");
      yield* app.commit(-4 * HOUR);
      yield* app.run(-3 * HOUR, "merge", "-q", "--no-ff", "-m", "merge", "desk");
      yield* app.commit(-2 * HOUR);
      yield* app.commit(-HOUR);
      const merged = pieceOf(yield* later, "desk");
      assert.deepStrictEqual(merged.finished, {
        at: at(-3 * HOUR),
        reason: "merged",
        by: "branch",
      });
      assert.deepStrictEqual(merged.recorded, {
        at: at(-5 * HOUR),
        what: "commit on its branch",
      });
      assert.strictEqual(yield* app.run(0, "rev-parse", "desk"), head);
    }),
  );

  it.effect("reads merges from the branch that origin calls its default", () =>
    Effect.gen(function* () {
      const { refresh, read } = yield* makeLogin();
      const app = yield* refresh(["desk"]);
      yield* app.run(0, "checkout", "-q", "-b", "desk");
      yield* app.commit(-5 * HOUR);
      yield* app.run(0, "checkout", "-q", "-b", "trunk", "main");
      yield* app.run(-3 * HOUR, "merge", "-q", "--no-ff", "-m", "merge", "desk");
      yield* app.run(0, "update-ref", "refs/remotes/origin/trunk", "trunk");
      yield* app.run(0, "update-ref", "refs/remotes/origin/main", "main");
      yield* app.run(0, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
      assert.strictEqual(pieceOf(yield* read, "desk").finished?.at, at(-3 * HOUR));
    }),
  );

  const gated = (commit: string, part = "desk") => ({
    type: "gate-pass",
    at: at(-4 * HOUR),
    part,
    revision: commit,
    wave: 1,
    of: 1,
  });

  it.effect.each([
    ["sees a fast-forward merge after the final gate passed", false],
    ["sees the final gate's shortened commit on the default branch's own line", true],
  ] as const)("%s", ([, shorten]) =>
    Effect.gen(function* () {
      const { refresh, ledger, read, later } = yield* makeLogin();
      const app = yield* refresh(["desk"]);
      yield* app.run(0, "checkout", "-q", "-b", "desk");
      const head = yield* app.commit(-5 * HOUR);
      yield* ledger(
        "refresh",
        [...planned(["desk"]), gated(shorten ? head.slice(0, 12) : head)],
        -MINUTE,
      );
      assert.isNull(pieceOf(yield* read, "desk").finished);

      yield* app.run(0, "checkout", "-q", "main");
      yield* app.run(-3 * HOUR, "merge", "-q", "--ff-only", "desk");
      const { finished, marks } = pieceOf(yield* later, "desk");
      assert.deepStrictEqual(finished, { at: at(-4 * HOUR), reason: "merged", by: "final-gate" });
      assert.strictEqual(marks.merged.state, "yes");
    }),
  );

  it.effect("sees a fast-forward when the same final gate is recorded later in the feed", () =>
    Effect.gen(function* () {
      const { refresh, ledger, feed, read, later } = yield* makeLogin();
      const app = yield* refresh(["desk"]);
      yield* app.run(0, "checkout", "-q", "-b", "desk");
      const head = yield* app.commit(-5 * HOUR);
      const record = "/work/desk/gates/final.json";
      yield* ledger("refresh", [...planned(["desk"]), { ...gated(head), record }]);
      yield* app.run(0, "checkout", "-q", "main");
      yield* app.run(-3 * HOUR, "merge", "-q", "--ff-only", "desk");
      const settledAt = -4 * HOUR + MINUTE;
      const settled = ran(settledAt, "gate-settled", {
        initiative: "refresh",
        part: "desk",
        outcome: "passed",
        revision: head,
        wave: 1,
        record,
        ledger: true,
      });
      yield* feed([{ ...settled, record: "/work/desk/gates/another.json" }]);
      assert.isNull(pieceOf(yield* read, "desk").finished);

      yield* feed([settled]);
      const { finished, ranAt } = pieceOf(yield* later, "desk");
      assert.strictEqual(ranAt, at(settledAt));
      assert.deepStrictEqual(finished, { at: at(settledAt), reason: "merged", by: "final-gate" });

      const nextRun = ran(-2 * HOUR, "run-opened", { initiative: "refresh", part: "desk" });
      yield* feed([settled, nextRun]);
      assert.isNull(pieceOf(yield* later, "desk").finished);

      yield* feed([settled, nextRun, { ...settled, ts: at(-HOUR) }]);
      assert.isNull(pieceOf(yield* later, "desk").finished);
    }),
  );

  it.effect("proves a merge by the final gate's commit once the branch is gone", () =>
    Effect.gen(function* () {
      const { refresh, ledger, read } = yield* makeLogin();
      const parts = ["desk", "rail", "alias"];
      const app = yield* refresh(parts);
      yield* app.run(0, "checkout", "-q", "-b", "desk");
      const head = yield* app.commit(-5 * HOUR);
      yield* app.run(0, "checkout", "-q", "main");
      yield* app.run(-3 * HOUR, "merge", "-q", "--no-ff", "-m", "merge", "desk");
      yield* app.run(0, "branch", "-q", "-D", "desk");
      const hexTag = "f".repeat(12);
      yield* app.run(0, "tag", hexTag, head);
      yield* ledger(
        "refresh",
        // A commit git no longer has is no failure.
        [...planned(parts), gated(head), gated("f".repeat(40), "rail"), gated(hexTag, "alias")],
        -MINUTE,
      );
      const reading = yield* read;
      const { finished, marks } = pieceOf(reading, "desk");
      assert.deepStrictEqual(finished, { at: at(-3 * HOUR), reason: "merged", by: "final-gate" });
      assert.deepStrictEqual(marks.built, {
        state: "yes",
        at: at(-4 * HOUR),
        detail: `checks passed on ${head}`,
      });
      assert.isNull(pieceOf(reading, "rail").finished);
      assert.isNull(pieceOf(reading, "alias").finished);
    }),
  );

  it.effect("does not call a piece built after a later commit on its branch", () =>
    Effect.gen(function* () {
      const { refresh, ledger, read, later } = yield* makeLogin();
      const app = yield* refresh(["desk"]);
      yield* app.run(0, "checkout", "-q", "-b", "desk");
      const head = yield* app.commit(-5 * HOUR);
      yield* ledger("refresh", [...planned(["desk"]), gated(head)], -MINUTE);
      assert.deepStrictEqual(pieceOf(yield* read, "desk").marks.built, {
        state: "yes",
        at: at(-4 * HOUR),
      });
      yield* app.commit(-HOUR);
      assert.deepStrictEqual(pieceOf(yield* later, "desk").marks.built, {
        state: "no",
        at: at(-4 * HOUR),
        detail: "checks passed on an older commit",
      });
    }),
  );

  it.effect("a piece in a second repository is found", () =>
    Effect.gen(function* () {
      const { refresh, repository, ledger, showing, live, read } = yield* makeLogin();
      const app = yield* refresh(["desk"]);
      const site = yield* repository("site");
      const review = yield* repository("review");
      yield* ledger("refresh", planned(["own", "second", "elsewhere", "lost"]));
      yield* showing(
        "refresh",
        show("refresh", [
          { id: "own", repo: "app" },
          { id: "second", repo: "org/site" },
          { id: "elsewhere", repo: "org/review" },
          { id: "lost", repo: "org/gone" },
        ]),
      );
      yield* live("refresh", [app.folder, site.folder]);
      yield* live("other", [review.folder]);
      yield* ledger("single", planned(["nameless"]));
      yield* showing("single", show("single", [{ id: "nameless", repo: "" }]));
      yield* live("single", [site.folder]);
      for (const [repo, branch] of [
        [app, "own"],
        [site, "second"],
        [review, "elsewhere"],
        [site, "nameless"],
      ] as const) {
        yield* repo.run(0, "checkout", "-q", "-b", branch, "main");
        yield* repo.commit(-HOUR);
      }
      const reading = yield* read;
      const found = (part: string, slug?: string) => {
        const { repo, repoFound, recorded } = pieceOf(reading, part, slug);
        return { repo, repoFound, seen: recorded?.at === at(-HOUR) };
      };
      assert.deepStrictEqual(found("own"), { repo: "app", repoFound: true, seen: true });
      assert.deepStrictEqual(found("second"), { repo: "site", repoFound: true, seen: true });
      assert.deepStrictEqual(found("elsewhere"), { repo: "review", repoFound: true, seen: true });
      assert.deepStrictEqual(found("lost"), { repo: "gone", repoFound: false, seen: false });
      assert.deepStrictEqual(found("nameless", "single"), {
        repo: "site",
        repoFound: true,
        seen: true,
      });
    }),
  );

  it.effect("fails a repository found nowhere only while another live file is unreadable", () =>
    Effect.gen(function* () {
      const { refresh, live, write, path, root, initiatives, read, later } = yield* makeLogin();
      yield* refresh(["desk"]);
      const damaged = path.join(initiatives, ".live", "other.json");
      yield* write(damaged, "{");
      assert.deepStrictEqual((yield* read).failed, []);
      yield* live("refresh", [path.join(root, "repos", "removed")]);
      assert.deepStrictEqual(
        (yield* later).failed.map(({ source }) => source),
        ["branches:app"],
      );
      yield* write(damaged, "{}");
      assert.isFalse(pieceOf(yield* later, "desk").repoFound);
    }),
  );

  it.effect("takes a piece's pull request from the synced ones", () =>
    Effect.gen(function* () {
      const { refresh, linked, read } = yield* makeLogin();
      yield* refresh(["desk"]);
      yield* linked("thread:old", [
        link({ number: 3, linkedAt: at(-6 * DAY), snapshot: snapshot("merged", at(-6 * DAY)) }),
      ]);
      const url = "https://github.com/org/app/pull/8";
      yield* linked("thread:desk", [
        link({ number: 8, url, snapshot: snapshot("merged", at(-2 * HOUR)) }),
      ]);
      const { request, finished } = pieceOf(yield* read, "desk");
      assert.deepStrictEqual(request, {
        url,
        state: "merged",
        checks: "unknown",
        head: null,
        syncedAt: at(-MINUTE),
      });
      assert.deepStrictEqual(finished, {
        at: at(-2 * HOUR),
        reason: "merged",
        by: "pull-request",
      });
    }),
  );

  const ran = (ms: number, event: string, fields: Row = {}) => ({ ts: at(ms), event, ...fields });
  const inDesk = { initiative: "refresh", part: "desk" };

  it.effect("reads the feed's backup first and goes on where the last reading ended", () =>
    Effect.gen(function* () {
      const { refresh, feed, feedFile, fs, read, later } = yield* makeLogin();
      yield* refresh(["desk"]);
      const facts = (reading: LoginReading) => {
        const { startedAt, ranAt, recorded } = pieceOf(reading, "desk");
        return { startedAt, ranAt, recorded: recorded?.at };
      };
      yield* feed([ran(-9 * HOUR, "run-opened", { ...inDesk, run: "r1" })], `${feedFile}.1`);
      // The run is named in the backup only.
      yield* feed([ran(-8 * HOUR, "gate-opened", { part: "desk", run: "r1" })]);
      assert.deepStrictEqual(facts(yield* read), {
        startedAt: at(-9 * HOUR),
        ranAt: at(-8 * HOUR),
        recorded: at(-8 * HOUR),
      });

      const row = lines([ran(-7 * HOUR, "gate-settled", { ...inDesk, outcome: "passed" })]);
      yield* fs.writeFileString(feedFile, row.slice(0, 30), { flag: "a" });
      assert.strictEqual(facts(yield* later).ranAt, at(-8 * HOUR));
      yield* fs.writeFileString(feedFile, row.slice(30), { flag: "a" });
      assert.strictEqual(facts(yield* later).ranAt, at(-7 * HOUR));

      yield* fs.rename(feedFile, `${feedFile}.1`);
      yield* feed([ran(-6 * HOUR, "heartbeat", inDesk)]);
      assert.deepStrictEqual(facts(yield* later), {
        // The file that named r1's initiative is gone, so nothing says whose the gate start was.
        startedAt: at(-7 * HOUR),
        ranAt: at(-7 * HOUR),
        recorded: at(-6 * HOUR),
      });
    }),
  );

  it.effect("counts a run by its folder only when one open initiative has the piece", () =>
    Effect.gen(function* () {
      const { refresh, ledger, showing, feed, read, later } = yield* makeLogin();
      yield* refresh(["desk"]);
      yield* feed([ran(-2 * HOUR, "run-opened", { run: "r1", dir: "/work/trees/desk" })]);
      assert.strictEqual(pieceOf(yield* read, "desk").startedAt, at(-2 * HOUR));

      const rows = planned(["desk"], { approved: false });
      yield* ledger("second", rows);
      yield* showing("second", show("second", [{ id: "desk" }]));
      const both = yield* later;
      assert.isNull(pieceOf(both, "desk").startedAt);
      assert.isNull(pieceOf(both, "desk", "second").startedAt);

      yield* ledger("second", [...rows, { type: "initiative-closed", at: at(-3 * HOUR) }]);
      const closed = yield* later;
      assert.strictEqual(pieceOf(closed, "desk").startedAt, at(-2 * HOUR));
      assert.isNull(pieceOf(closed, "desk", "second").startedAt);
    }),
  );

  it.effect("requires a local release tag that holds the commit regardless of the last fetch", () =>
    Effect.gen(function* () {
      const { repository, ledger, showing, live, read, later, write, path } = yield* makeLogin();
      const rucode = yield* repository("rucode");
      yield* ledger("refresh", planned(["desk"]));
      yield* showing("refresh", show("refresh", [{ id: "desk", repo: "mayberuk/rucode" }]));
      yield* live("refresh", [rucode.folder]);
      yield* rucode.run(-9 * DAY, "tag", "-a", "v1.0.0", "-m", "one");
      yield* rucode.run(0, "checkout", "-q", "-b", "desk");
      yield* rucode.commit(-5 * HOUR);
      yield* rucode.run(0, "checkout", "-q", "main");
      yield* rucode.run(-3 * HOUR, "merge", "-q", "--no-ff", "-m", "merge", "desk");
      const fetched = (ms: number, repository: string) =>
        write(
          path.join(rucode.folder, ".git", "FETCH_HEAD"),
          `${"a".repeat(40)}\t\tbranch 'main' of https://github.com/${repository}\n`,
          ms,
        );
      const released = (reading: LoginReading) => pieceOf(reading, "desk").marks.released;
      yield* fetched(-HOUR, "pingdotgg/t3code");
      assert.strictEqual(released(yield* read).state, "cannot-tell");
      yield* fetched(-HOUR, "mayberuk/rucode");
      assert.strictEqual(released(yield* later).state, "cannot-tell");

      yield* fetched(-4 * HOUR, "mayberuk/rucode");
      yield* rucode.run(-HOUR, "tag", "-a", "v1.1.0", "-m", "two");
      yield* rucode.run(-MINUTE, "tag", "-a", "v1.2.0", "-m", "three");
      assert.deepStrictEqual(released(yield* later), {
        state: "yes",
        at: at(-HOUR),
        detail: "v1.1.0",
      });
    }),
  );

  it.effect("a failed read of the release tags is not an empty one", () =>
    Effect.gen(function* () {
      const { repository, ledger, showing, live, read, write, path } = yield* makeLogin();
      const rucode = yield* repository("rucode");
      yield* ledger("refresh", [
        ...planned(["desk"]),
        { type: "merged", at: at(-HOUR), part: "desk" },
      ]);
      yield* showing("refresh", show("refresh", [{ id: "desk", repo: "rucode" }]));
      yield* live("refresh", [rucode.folder]);
      yield* write(
        path.join(rucode.folder, ".git", "refs", "tags", "v1.0.0"),
        `${"1".repeat(40)}\n`,
      );
      const reading = yield* read;
      assert.deepStrictEqual(
        reading.failed.map(({ source }) => source),
        ["releases"],
      );
      assert.deepStrictEqual(reading.initiatives[0]?.pieces[0]?.marks.released, {
        state: "cannot-tell",
        detail: "the release tags could not be read",
      });
    }),
  );

  it.effect.each([
    { name: "no grant", grant: null, paused: "no" },
    { name: "one that runs", grant: { state: "active" }, paused: "no" },
    { name: "a paused one", grant: { state: "paused" }, paused: "yes" },
    {
      name: "one paused for it",
      grant: { state: "paused", initiative: "refresh" },
      paused: "yes",
    },
    {
      name: "one paused for another",
      grant: { state: "paused", initiative: "other" },
      paused: "no",
    },
    { name: "a damaged one", grant: "{", paused: "failed" },
  ] as const)("says paused is $paused with $name", ({ grant, paused }) =>
    Effect.gen(function* () {
      const { refresh, write, path, read } = yield* makeLogin();
      const app = yield* refresh(["desk"]);
      if (grant !== null) {
        yield* write(
          path.join(app.folder, ".claude", "work", "grant.json"),
          typeof grant === "string" ? grant : JSON.stringify(grant),
        );
      }
      const reading = yield* read;
      assert.deepStrictEqual(
        reading.failed,
        paused === "failed"
          ? [{ source: "pause:refresh", why: "Could not read its dispatch grant.json" }]
          : [],
      );
      assert.strictEqual(reading.initiatives[0]?.paused, paused);
    }),
  );

  it.effect("a readable pause does not hide an unreadable grant in another checkout", () =>
    Effect.gen(function* () {
      const { refresh, repository, live, write, fs, path, read } = yield* makeLogin();
      const app = yield* refresh(["desk"]);
      const second = yield* repository("second");
      yield* live("refresh", [app.folder, second.folder]);
      yield* write(path.join(app.folder, ".claude", "work", "grant.json"), '{"state":"paused"}');
      yield* fs.makeDirectory(path.join(second.folder, ".claude", "work", "grant.json"), {
        recursive: true,
      });

      const reading = yield* read;
      assert.strictEqual(reading.initiatives[0]?.paused, "yes");
      assert.deepStrictEqual(reading.failed, [
        { source: "pause:refresh", why: "Could not read its dispatch grant.json" },
      ]);
    }),
  );

  it.effect("a chat outside every initiative is listed", () =>
    Effect.gen(function* () {
      const { chat, store, read } = yield* makeLogin();
      yield* store.putSetting("coordinatorThreadId", COORDINATOR, at(0));
      const child = (fields: object) => ({
        parentThreadId: ThreadId.make("thread:mine"),
        relationshipToParent: "fork" as const,
        rootThreadId: ThreadId.make("thread:mine"),
        ...fields,
      });
      yield* chat("thread:mine");
      yield* chat("thread:week", { title: "x".repeat(400) }, -7 * DAY);
      yield* chat("thread:old", {}, -7 * DAY - 1);
      yield* chat(CHIEF);
      yield* chat(COORDINATOR);
      yield* chat("thread:archived", { archivedAt: time(-MINUTE) });
      yield* chat("thread:overseen", { overseenByThreadId: COORDINATOR });
      yield* chat("thread:made", { createdBy: "agent" });
      yield* chat("thread:task", { createdBy: "system" });
      yield* chat("thread:settled", { settledOverride: "settled" });
      yield* chat("thread:side", { lineage: child({ sideChat: true }) });
      yield* chat("thread:helper", { lineage: child({ relationshipToParent: "subagent" }) });
      yield* chat("thread:delegated", {
        delegatedFrom: { environmentId: HERE, threadId: COORDINATOR, title: "Coordinator" },
      });
      const { chats, failed } = yield* read;
      assert.deepStrictEqual(failed, []);
      assert.deepStrictEqual(
        chats.map((line) => ({ ...line, title: line.title.length })),
        [
          {
            threadId: ThreadId.make("thread:made"),
            title: "Thread thread:made".length,
            working: false,
            at: at(-HOUR),
          },
          {
            threadId: ThreadId.make("thread:mine"),
            title: "Thread thread:mine".length,
            working: false,
            at: at(-HOUR),
          },
          {
            threadId: ThreadId.make("thread:week"),
            title: 300,
            working: false,
            at: at(-7 * DAY),
          },
        ],
      );
    }),
  );

  const asking = (thread: string, question: string) => ({
    openQuestions: [
      {
        key: thread.slice(-16),
        summary: question,
        text: question,
        kind: "needs-your-call" as const,
        runId: RunId.make(`${thread}:asked`),
        firstAskedAt: time(-30 * MINUTE),
      },
    ],
  });
  const ranIn = (thread: string, run: string, ms: number, status: "completed" | "running") =>
    runEvent(
      `run:${thread}:${run}`,
      "run.created",
      makeRun(ThreadId.make(thread), RunId.make(`${thread}:${run}`), time(ms), {
        ordinal: run === "asked" ? 1 : 2,
        status,
      }),
    );

  it.effect("a question he has answered since does not wait for him", () =>
    Effect.gen(function* () {
      const { chat, projections, read } = yield* makeLogin();
      yield* chat("thread:asks", asking("thread:asks", "Keep the old view?"));
      yield* chat("thread:answered", asking("thread:answered", "Ship it?"));
      yield* projections.apply(ranIn("thread:asks", "asked", -31 * MINUTE, "completed"));
      yield* projections.apply(ranIn("thread:answered", "asked", -31 * MINUTE, "completed"));
      const answer = makeMessage(
        ThreadId.make("thread:answered"),
        MessageId.make("message:thread:answered:answer"),
        time(-10 * MINUTE),
        { role: "user", runId: RunId.make("thread:answered:answer") },
      );
      yield* projections.apply(ranIn("thread:answered", "answer", -10 * MINUTE, "running"));
      yield* projections.apply(messageUpdatedEvent("answer", answer));
      const { chats } = yield* read;
      assert.deepStrictEqual(
        chats.map(({ threadId, working, asks }) => ({ threadId, working, asks: asks ?? null })),
        [
          { threadId: ThreadId.make("thread:answered"), working: true, asks: null },
          {
            threadId: ThreadId.make("thread:asks"),
            working: false,
            asks: { text: "Keep the old view?", askedAt: at(-30 * MINUTE) },
          },
        ],
      );
    }),
  );

  it.effect("a step only he can do waits for him, and other background work does not", () =>
    Effect.gen(function* () {
      const { chat, projections, read } = yield* makeLogin();
      const waiting = Effect.fnUntraced(function* (id: string, needsUserAction?: true) {
        const threadId = ThreadId.make(id);
        const providerThreadId = ProviderThreadId.make(`provider:${id}`);
        yield* chat(id, { activeProviderThreadId: providerThreadId });
        const provider = makeProviderThread(threadId, providerThreadId, time(-20 * MINUTE), {
          pendingBackgroundTasks: [
            {
              kind: "command",
              taskId: "task",
              description: "Open the sign-in link",
              awaited: true,
              ...(needsUserAction && { needsUserAction }),
            },
          ],
        });
        yield* projections.apply(providerThreadUpdatedEvent(`provider:${id}`, provider));
        yield* projections.apply(ranIn(id, "asked", -30 * MINUTE, "completed"));
      });
      yield* waiting("thread:link", true);
      yield* waiting("thread:build");
      const { chats } = yield* read;
      assert.deepStrictEqual(
        chats
          .map(({ threadId, working, asks }) => ({ threadId, working, asks: asks ?? null }))
          .toSorted((a, b) => a.threadId.localeCompare(b.threadId)),
        [
          { threadId: ThreadId.make("thread:build"), working: true, asks: null },
          {
            threadId: ThreadId.make("thread:link"),
            working: true,
            asks: { text: "Open the sign-in link", askedAt: at(-20 * MINUTE) },
          },
        ],
      );
    }),
  );

  it.effect("lists the coordinator's questions that wait for him, and the recorded waits", () =>
    Effect.gen(function* () {
      const { chat, store, read } = yield* makeLogin();
      const worker = ThreadId.make("thread:worker");
      yield* chat(worker, { title: "Worker", overseenByThreadId: COORDINATOR });
      const put = (body: CoordinatorCall) =>
        store.putRecord({
          kind: "call",
          id: body.id,
          createdAt: body.createdAt,
          updatedAt: body.createdAt,
          threadId: body.threadId,
          status: body.status,
          body,
        });
      yield* put(call("asks", { threadId: worker, question: "Merge the docs?" }));
      yield* put(call("reviewed", { status: "to-review" }));
      yield* put(call("with-chief", { waitsForChief: true }));
      const wait = {
        initiative: "refresh",
        part: "desk",
        firstSetAt: at(-HOUR),
        waits: [{ reason: "usage-limit", until: at(HOUR), setAt: at(-HOUR), setBy: COORDINATOR }],
      } as const;
      yield* store.putRecord({
        kind: "piece-wait",
        id: "refresh/desk",
        createdAt: at(-HOUR),
        updatedAt: at(-HOUR),
        threadId: null,
        status: "open",
        body: wait,
      });
      const { calls, waits, failed } = yield* read;
      assert.deepStrictEqual(failed, []);
      assert.deepStrictEqual<unknown>(calls, [
        {
          id: "call_asks",
          threadId: worker,
          title: "Worker",
          question: "Merge the docs?",
          askedAt: at(-HOUR),
        },
      ]);
      assert.deepStrictEqual<unknown>(waits, [wait]);
    }),
  );

  it.effect("keeps the newest of a long list and counts the rest", () =>
    Effect.gen(function* () {
      const { chat, read } = yield* makeLogin();
      yield* Effect.forEach(
        Array.from({ length: 102 }, (_, index) => index),
        (index) => chat(`thread:${index}`, {}, -index * MINUTE),
        { discard: true },
      );
      const { chats, leftOut } = yield* read;
      assert.lengthOf(chats, 100);
      assert.strictEqual(chats[0]?.threadId, "thread:0");
      assert.strictEqual(chats.at(-1)?.threadId, "thread:99");
      assert.deepStrictEqual(leftOut, { chats: 2, calls: 0, ready: 0 });
    }),
  );

  it.effect("lists what is ready to try with its checked places, without what was withdrawn", () =>
    Effect.gen(function* () {
      const { write, readyFile, read } = yield* makeLogin();
      yield* write(
        readyFile,
        JSON.stringify({
          version: 1,
          entries: [
            readyEntry("thread:desk", { doneAt: at(-MINUTE) }),
            readyEntry("thread:taken", { withdrawn: "Not done yet" }),
          ],
        }),
      );
      const { ready, readyLostBefore, failed } = yield* read;
      assert.deepStrictEqual(failed, []);
      assert.isNull(readyLostBefore);
      assert.deepStrictEqual<unknown>(ready, [
        {
          threadId: "thread:desk",
          name: "Item thread:desk",
          reportedAt: at(-HOUR),
          doneAt: at(-MINUTE),
          places: [{ place: "biruk", item: "RuCode", ok: true }],
        },
      ]);
    }),
  );

  it.effect("keeps ready names that fit the contract's limit", () =>
    Effect.gen(function* () {
      const { write, readyFile, read } = yield* makeLogin();
      const names = [58, 59, 60].map((length) => "n".repeat(length));
      yield* write(
        readyFile,
        JSON.stringify({
          version: 1,
          entries: names.map((name, index) => readyEntry(`thread:ready-${index}`, { name })),
        }),
      );
      const { ready, failed } = yield* read;
      assert.deepStrictEqual(failed, []);
      assert.deepStrictEqual(ready.map(({ name }) => name).toSorted(), names);
    }),
  );

  it.effect("clips chat titles to the contract's UTF-16 limit without splitting emoji", () =>
    Effect.gen(function* () {
      const { chat, read } = yield* makeLogin();
      const prefix = "x".repeat(250);
      yield* chat("thread:emoji", { title: prefix + "😀".repeat(200) });
      const { chats, failed } = yield* read;
      assert.deepStrictEqual(failed, []);
      assert.deepStrictEqual(
        chats.map(({ title }) => title),
        [prefix + "😀".repeat(23) + "..."],
      );
    }),
  );

  it.effect("a ready list that was set aside is not an empty one", () =>
    Effect.gen(function* () {
      const { write, readyFile, read } = yield* makeLogin();
      yield* write(`${readyFile}.unreadable-2026-12-20T08-00-00.000Z`, "{");
      yield* write(readyFile, "{");
      const { ready, readyLostBefore, failed } = yield* read;
      assert.deepStrictEqual(failed, []);
      assert.deepStrictEqual(ready, []);
      assert.strictEqual(readyLostBefore, at(0));
    }),
  );
});
