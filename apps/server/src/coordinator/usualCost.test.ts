// oxlint-disable effecttsgo/node-builtin-import -- computes dispatch's folder hashes independently of the code under test
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLedgerStore from "../usage/ledger/UsageLedgerStore.ts";
import { recordUsage } from "./CoordinatorUsage.testkit.ts";
import { dispatchSpend, jobCosts, USUAL_COST_FACT_KEY, usualCostAtStart } from "./usualCost.ts";

const AT = "2026-11-01T09:00:00.000Z";
const LATER = "2026-11-01T10:00:00.000Z";

const testLayer = Layer.mergeAll(CoordinatorStore.layer, UsageLedgerStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-usual-cost-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
  Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, "/home/u")),
);

const fact = (threadId: string, factKey: string, value: unknown) =>
  Effect.flatMap(CoordinatorStore.CoordinatorStore, (store) =>
    store.putFact({
      threadId: ThreadId.make(threadId),
      factKey,
      value,
      source: "rucode-events",
      observedAt: AT,
      budgetSeconds: null,
    }),
  );

const thread = (
  threadId: string,
  {
    state = "settled",
    worktreePath = null,
    createdAt = AT,
  }: {
    state?: "open" | "settled" | "archived";
    worktreePath?: string | null;
    createdAt?: string;
  } = {},
) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_threads ${sql.insert({
        thread_id: threadId,
        project_id: "project",
        title: threadId,
        default_provider: "claude",
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_at: createdAt,
        updated_at: AT,
        archived_at: state === "archived" ? AT : null,
        payload_json: JSON.stringify({
          createdAt,
          worktreePath,
          settledOverride: state === "settled" ? "settled" : null,
        }),
      })}
    `,
  );

const helper = (parent: string, child: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_subagents ${sql.insert({
        subagent_id: child,
        thread_id: parent,
        parent_node_id: parent,
        provider: "claude",
        child_thread_id: child,
        origin: "app_owned",
        status: "completed",
        updated_at: AT,
        payload_json: "{}",
      })}
    `,
  );

/** A dispatch run, with the chat that drove it. */
const run = (name: string, driver: string, dir: string, from: string, to: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO coordinator_dispatch_runs ${sql.insert({
        run: name,
        wave: 1,
        pid: 1,
        role: "wave-run",
        dir,
        part: "part",
        state: "settled",
        opened_at: from,
        last_row_at: to,
        every_s: 60,
        view_json: JSON.stringify({ threadId: driver }),
      })}
    `,
  );

/** A turn of a chat. */
const turn = (threadId: string, from: string, to: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_runs ${sql.insert({
        run_id: `${threadId}-${from}`,
        thread_id: threadId,
        ordinal: Date.parse(from),
        provider: "claude",
        status: "completed",
        requested_at: from,
        completed_at: to,
        payload_json: JSON.stringify({ startedAt: from }),
      })}
    `,
  );

const record = (usd: number, options: Partial<Parameters<typeof recordUsage>[1]> = {}) =>
  recordUsage(usd, { at: LATER, ...options });

const job = (
  threadId: string,
  limitUsd: number,
  usd: number,
  options: Parameters<typeof thread>[1] = {},
) =>
  Effect.all([
    thread(threadId, options),
    fact(threadId, "launch", { budgetUsd: limitUsd }),
    record(usd, { threadId }),
  ]);

/** Nine jobs that cost $1 to $9, with limits from half of $30 to double it. */
const nineJobs = Effect.all([
  job("a", 15, 1, { state: "archived" }),
  job("b", 60, 2),
  ...[3, 4, 5, 6, 7, 8, 9].map((usd) => job(`job-${usd}`, 30, usd)),
]);

const ask = (threadId: string, limitUsd: number) =>
  usualCostAtStart(ThreadId.make(threadId), limitUsd);

const savedFor = (threadId: string) =>
  Effect.flatMap(CoordinatorStore.CoordinatorStore, (store) =>
    store.getFacts(ThreadId.make(threadId)),
  ).pipe(
    Effect.map((facts) => facts.find((entry) => entry.factKey === USUAL_COST_FACT_KEY)?.value),
  );

it.effect("states what finished jobs cost, helpers included, and how many are still open", () =>
  Effect.gen(function* () {
    yield* nineJobs;
    // $2 of the job's own, $3 by a helper and $5 by that helper's helper.
    yield* job("j10", 30, 2);
    yield* helper("j10", "child");
    yield* record(3, { threadId: "child" });
    yield* helper("child", "grandchild");
    yield* record(5, { threadId: "grandchild" });
    // Started at $30 and raised to $300 later.
    yield* job("j11", 30, 11);
    yield* fact("j11", "plannedBudget", { highMinutes: null, highUsd: 300, finishBy: null });
    yield* job("unfinished", 30, 900, { state: "open" });
    yield* job("open-under", 30, 1, { state: "open" });
    // The job being started is in the history too, and is not one of the others.
    yield* thread("new", { state: "open" });
    yield* fact("new", "launch", { budgetUsd: 30 });
    yield* job("limit-too-small", 14, 900);
    yield* job("limit-too-large", 61, 900);

    // $1 to $11: the median is $6, the 10th and 90th percentiles $2 and $10. None of the jobs
    // has a worktree.
    const line =
      "Finished jobs with a similar limit ($15 to $60) usually cost $6; 8 in 10 cost $2 to $10, helpers included (11 jobs). 11 had no worktree of their own, so their shell helpers are not counted. 2 more are still open and not counted, 1 of them already over the limit they started with.";
    expect(yield* ask("new", 30)).toBe(line);
    expect(yield* savedFor("new")).toMatchObject({ limitUsd: 30, jobs: 11 });
    // A repeated launch call shows what the first showed, though history has moved on.
    yield* job("later", 30, 900);
    expect(yield* ask("new", 30)).toBe(line);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("gives no number with fewer than ten priced jobs, and says what it left out", () =>
  Effect.gen(function* () {
    yield* nineJobs;
    yield* job("part-priced", 30, 4);
    yield* record(0, { threadId: "part-priced", unpriced: true });
    yield* job("running", 30, 40, { state: "open" });
    expect(yield* ask("new", 30)).toBe(
      "Too few finished jobs with a similar limit to say what they usually cost (9 of the 10 needed). 1 more is left out: no full price on record. 1 more is still open and not counted, already over the limit it started with.",
    );
  }).pipe(Effect.provide(testLayer)),
);

// Dispatch names a copy of a checkout after its folder and a hash of its whole path.
const childTree = (checkout: string) =>
  `~/.local/state/dispatch/child-trees/${checkout.split("/").at(-1)}-${NodeCrypto.createHash(
    "sha256",
  )
    .update(checkout)
    .digest("hex")
    .slice(0, 8)}/1`;

it.effect("adds the records with no chat from the job's own worktree and copies of it", () =>
  Effect.gen(function* () {
    yield* job("job", 30, 1, { worktreePath: "/home/u/w/job" });
    // A chat's record from the same folder counts once.
    yield* record(2, { threadId: "job", folder: "~/w/job" });
    yield* record(4, { folder: "~/w/job" });
    yield* record(8, { folder: "~/w/job/nested" });
    yield* record(16, { folder: childTree("/home/u/w/job") });
    // codex-exec's copy: 12 hex of `git hash-object` over the path and its default work folder.
    yield* record(32, { folder: "~/.local/state/dispatch/child-trees/job-f087dd14af31/step--1" });
    yield* record(900, { folder: "~/w/job-2" });
    yield* record(900, { folder: childTree("/home/u/w/job-2") });
    // Another repository's worktree of the same name.
    yield* record(900, { folder: childTree("/home/u/other/job") });
    yield* record(900, { folder: "~/w/job", at: "2026-11-01T08:00:00.000Z" });

    expect(yield* jobCosts).toMatchObject([{ limitUsd: 30, spentUsd: 63, ownWorktree: true }]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("counts a shared checkout's records from when another chat left it to the job", () =>
  Effect.gen(function* () {
    const at = (time: string) => `2026-11-01T${time}:00.000Z`;
    const worktreePath = "/home/u/w/shared";
    yield* job("job", 100, 1, { worktreePath });
    yield* thread("earlier", { state: "open", worktreePath });
    // The earlier chat launches the job and ends its turn a little after the job's has begun.
    yield* turn("earlier", at("09:00"), at("09:10"));
    yield* turn("job", at("09:08"), at("09:20"));
    // It comes back once, and the job takes the folder again at 11:00.
    yield* turn("earlier", at("10:00"), at("10:10"));
    yield* turn("job", at("11:00"), at("11:10"));
    const shared = (usd: number, time: string) =>
      record(usd, { folder: "~/w/shared", at: at(time) });
    yield* shared(900, "09:09");
    yield* shared(2, "09:30");
    yield* shared(900, "10:05");
    yield* shared(900, "10:30");
    yield* shared(4, "11:30");
    // Dispatch records the other chat's run here, which outlasts its turn.
    yield* run("theirs", "earlier", worktreePath, at("11:40"), at("11:50"));
    yield* shared(900, "11:45");
    yield* record(8, { folder: childTree(worktreePath), at: at("09:30") });
    yield* record(900, { folder: childTree(worktreePath), at: at("10:30") });

    // The job's own $1, then $2, $4 and $8 from the times the folder was the job's.
    expect(yield* jobCosts).toMatchObject([{ spentUsd: 15 }]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps the job's own recorded run while another chat takes a turn in the folder", () =>
  Effect.gen(function* () {
    const at = (time: string) => `2026-11-01T${time}:00.000Z`;
    const worktreePath = "/home/u/w/shared";
    yield* job("job", 100, 1, { worktreePath });
    yield* thread("older", { state: "open", worktreePath });
    yield* turn("job", at("09:00"), at("09:10"));
    yield* run("own", "job", worktreePath, at("09:05"), at("12:00"));
    yield* turn("older", at("10:00"), at("10:01"));
    yield* record(2, { folder: "~/w/shared", at: at("09:30") });
    yield* record(4, { folder: "~/w/shared", at: at("11:00") });
    yield* record(900, { folder: "~/w/shared", at: at("12:30") });

    // The job's own $1, then $2 and $4 from during its run.
    expect(yield* jobCosts).toMatchObject([{ spentUsd: 7 }]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("counts a shared folder's record for one job, whatever their helpers do elsewhere", () =>
  Effect.gen(function* () {
    const at = (time: string) => `2026-11-01T${time}:00.000Z`;
    const worktreePath = "/home/u/w/shared";
    yield* job("first", 100, 1, { worktreePath });
    yield* job("second", 100, 2, { worktreePath });
    yield* thread("elsewhere", { state: "open", worktreePath: "/home/u/w/other" });
    yield* helper("second", "elsewhere");
    yield* job("third", 100, 3, { worktreePath: "/home/u/w/other" });
    yield* turn("second", at("09:00"), at("09:10"));
    yield* turn("first", at("09:20"), at("09:30"));
    yield* turn("elsewhere", at("09:40"), at("09:50"));
    yield* record(4, { folder: "~/w/shared", at: at("10:00") });

    expect(
      (yield* jobCosts).toSorted((a, b) => a.jobThreadId.localeCompare(b.jobThreadId)),
    ).toMatchObject([
      { jobThreadId: "first", spentUsd: 5 },
      { jobThreadId: "second", spentUsd: 2 },
      { jobThreadId: "third", spentUsd: 3 },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps a run a job's helper drives in another job's worktree", () =>
  Effect.gen(function* () {
    const at = (time: string) => `2026-11-01T${time}:00.000Z`;
    const worktreePath = "/home/u/w/theirs";
    yield* job("driving", 100, 1, { worktreePath: "/home/u/w/own" });
    yield* job("holding", 100, 2, { worktreePath });
    yield* thread("visitor", { state: "open", worktreePath });
    yield* helper("driving", "visitor");
    yield* run("theirs", "visitor", worktreePath, at("09:30"), at("10:30"));
    yield* record(4, { folder: "~/w/theirs", at: at("10:00") });
    yield* record(8, { folder: childTree(worktreePath), at: at("10:00") });

    expect(
      (yield* jobCosts).toSorted((a, b) => a.jobThreadId.localeCompare(b.jobThreadId)),
    ).toMatchObject([
      { jobThreadId: "driving", spentUsd: 13 },
      { jobThreadId: "holding", spentUsd: 2 },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("adds dispatch runs the job's chats drove, and reports the rest as not assigned", () =>
  Effect.gen(function* () {
    // Its checkout is shared, so only the run records say which dispatch spend is its own.
    yield* job("job", 30, 1, { worktreePath: "/home/u/repo" });
    yield* thread("someone-else", { state: "open", worktreePath: "/home/u/repo" });
    const dir = "/home/u/w/part";
    yield* run("one", "job", dir, "2026-11-01T09:30:00.000Z", "2026-11-01T11:00:00.000Z");
    // A second run in the same folder and time counts no record twice.
    yield* run("two", "job", dir, "2026-11-01T09:45:00.000Z", "2026-11-01T10:15:00.000Z");
    // Another chat's run there from 10:30: what falls in both belongs to neither.
    yield* run("other", "stranger", dir, "2026-11-01T10:30:00.000Z", "2026-11-01T12:00:00.000Z");
    yield* record(7, { folder: "~/w/part" });
    yield* record(2, { folder: childTree(dir) });
    yield* record(5, { folder: "~/w/part", at: "2026-11-01T10:45:00.000Z" });
    yield* record(3, { folder: "~/w/part", at: "2026-11-01T13:00:00.000Z" });

    // The job's own $1, $7 in the run folder and $2 in its copy.
    expect(yield* jobCosts).toMatchObject([{ limitUsd: 30, spentUsd: 10 }]);
    // $5 shared with the other chat's run and $3 after every run.
    expect(yield* dispatchSpend(Date.parse(AT))).toEqual({ inJobs: 9, notAssigned: 8 });
    // A job inside another shares its records, which still count once.
    yield* job("inner", 30, 1, { worktreePath: "/home/u/w/inner" });
    yield* helper("job", "inner");
    yield* record(4, { folder: "~/w/inner" });
    expect(yield* dispatchSpend(Date.parse(AT))).toEqual({ inJobs: 13, notAssigned: 8 });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("saves no forecast for a repeat that is not the one shown at the start", () =>
  Effect.gen(function* () {
    yield* nineJobs;
    yield* record(4, { threadId: "running" });
    expect(yield* ask("running", 30)).toBeUndefined();
    expect(yield* savedFor("running")).toBeUndefined();
    // The job's first limit counts, not the one a repeated call asks for.
    yield* fact("waiting", "launch", {
      initiativeId: null,
      launcherThreadId: null,
      orchestratorSession: null,
      providerInstance: null,
      recordedAt: AT,
      budgetUsd: 30,
    });
    yield* ask("waiting", 500);
    expect(yield* savedFor("waiting")).toMatchObject({ limitUsd: 30 });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("leaves out jobs older than the records the ledger keeps", () =>
  Effect.gen(function* () {
    yield* nineJobs;
    yield* TestClock.setTime(Date.parse(AT) + 93 * 86_400_000);
    yield* job("recent", 30, 4, { createdAt: DateTime.formatIso(yield* DateTime.now) });
    expect(yield* ask("new", 30)).toBe(
      "Too few finished jobs with a similar limit to say what they usually cost (1 of the 10 needed).",
    );
  }).pipe(Effect.provide(Layer.merge(testLayer, ServerSettings.layerTest()))),
);

it.effect("leaves the line out when the ledger cannot be read", () =>
  Effect.gen(function* () {
    yield* nineJobs;
    const ledger = yield* UsageLedgerStore.UsageLedgerStore;
    const unreadable = UsageLedgerStore.UsageLedgerStore.of({
      ...ledger,
      threadCosts: () =>
        Effect.fail(new UsageLedgerStore.UsageLedgerUnavailableError({ reason: "openFailed" })),
    });
    expect(
      yield* ask("new", 30).pipe(
        Effect.provideService(UsageLedgerStore.UsageLedgerStore, unreadable),
      ),
    ).toBeUndefined();
  }).pipe(Effect.provide(testLayer)),
);
