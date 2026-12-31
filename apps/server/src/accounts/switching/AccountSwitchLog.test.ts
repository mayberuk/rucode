import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AccountSwitchRecord } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ServerActivation from "../../serverActivation.ts";
import * as AccountSwitchLog from "./AccountSwitchLog.ts";

const NOW = Date.parse("2026-12-22T10:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const utc = (ms: number) => DateTime.makeUnsafe(ms);

const main = AccountKey.make("codex:main:none");
const spare = AccountKey.make("codex:spare:none");
const work = AccountKey.make("codex:work:none");

const record = (
  switchId: string,
  atMs: number,
  overrides: Partial<AccountSwitchRecord> = {},
): AccountSwitchRecord => ({
  switchId,
  threadId: ThreadId.make("thread-a"),
  environmentId: EnvironmentId.make("devbox-biruk"),
  runId: RunId.make(`run-${switchId}`),
  threadTitle: "Fix the parser",
  provider: "codex",
  poolKey: AccountPoolKey.make("codex:personal"),
  fromAccountKey: main,
  toAccountKey: spare,
  fromInstanceId: ProviderInstanceId.make("codex-main"),
  toInstanceId: ProviderInstanceId.make("codex-spare"),
  at: utc(atMs),
  reason: "fiveHourLow",
  trigger: { windowKind: "session", leftPercent: 4, resetsAt: utc(atMs + HOUR) },
  method: "nativeResume",
  contextTokens: 120_000,
  compactedFromTokens: null,
  savedMinutes: 60,
  firstTurnCacheWriteTokens: null,
  settledAt: null,
  ...overrides,
});

const encodeLine = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(AccountSwitchRecord)),
);
const lines = (...records: ReadonlyArray<AccountSwitchRecord>) =>
  records.map((entry) => `${encodeLine(entry)}\n`).join("");

const switchEvent = (entry: AccountSwitchRecord) =>
  ({
    type: "turn-item.updated",
    threadId: entry.threadId,
    payload: { type: "account_switch", switch: entry },
  }) as unknown as OrchestrationV2DomainEvent;

const otherItemEvent = {
  type: "turn-item.updated",
  threadId: ThreadId.make("thread-a"),
  payload: { type: "compaction" },
} as unknown as OrchestrationV2DomainEvent;

const denied = (method: string) =>
  Effect.fail(
    PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method }),
  );

const layerFiles = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-account-switch-log-",
}).pipe(Layer.provideMerge(NodeServices.layer));

const files = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const directory = path.join(stateDir, "accounts");
  const filePath = path.join(directory, "switches.ndjson");
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  const read = (name: string) => fileSystem.readFileString(path.join(directory, name));
  return {
    filePath,
    read,
    write: (text: string) => fileSystem.writeFileString(filePath, text),
    names: fileSystem.readDirectory(directory).pipe(Effect.map((names) => names.toSorted())),
    switchIds: read("switches.ndjson").pipe(
      Effect.map((text) =>
        text
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => (JSON.parse(line) as { readonly switchId: string }).switchId),
      ),
    ),
  };
});

const buildLog = Effect.fn("AccountSwitchLogTest.buildLog")(function* (options: {
  readonly stream: Stream.Stream<OrchestrationV2DomainEvent, Orchestrator.OrchestratorV2Error>;
  readonly fileSystem?: (real: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>;
  readonly activation?: Effect.Effect<void>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const log = Layer.fresh(AccountSwitchLog.layer).pipe(
    Layer.provide(Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: options.stream })),
    Layer.provide(
      Layer.succeed(FileSystem.FileSystem, {
        ...fileSystem,
        ...options.fileSystem?.(fileSystem),
      }),
    ),
  );
  const context = yield* Layer.build(
    options.activation === undefined
      ? log
      : log.pipe(
          Layer.provide(Layer.succeed(ServerActivation.ServerActivation, options.activation)),
        ),
  );
  return Context.get(context, AccountSwitchLog.AccountSwitchLog);
});

const afterEvents = (
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
  handled: Deferred.Deferred<void>,
) =>
  Stream.fromIterable(events).pipe(
    Stream.concat(Stream.drain(Stream.fromEffect(Deferred.succeed(handled, undefined)))),
  );

/** Builds a log whose reactor has handled every one of `events` by the time this returns. */
const startLog = Effect.fn("AccountSwitchLogTest.startLog")(function* (
  events: ReadonlyArray<OrchestrationV2DomainEvent> = [],
  fileSystem: (real: FileSystem.FileSystem) => Partial<FileSystem.FileSystem> = () => ({}),
) {
  const handled = yield* Deferred.make<void>();
  const log = yield* buildLog({ stream: afterEvents(events, handled), fileSystem });
  yield* Deferred.await(handled);
  return log;
});

const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, {
  discard: true,
});

const ids = (result: { readonly switches: ReadonlyArray<AccountSwitchRecord> }) =>
  result.switches.map((entry) => entry.switchId);

const everything = { since: utc(NOW - 35 * DAY), limit: 200 };

it.layer(NodeServices.layer)("AccountSwitchLog", (it) => {
  const test = <A, E>(
    name: string,
    body: () => Effect.Effect<
      A,
      E,
      ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | Scope.Scope
    >,
  ) =>
    it.effect(name, () =>
      TestClock.setTime(NOW).pipe(Effect.andThen(body), Effect.provide(layerFiles)),
    );

  describe("recording", () => {
    test("lists a switch once, as its settled copy, also after a restart", () =>
      Effect.gen(function* () {
        const { switchIds } = yield* files;
        const started = {
          ...record("one", NOW - MINUTE),
          cause: "picked" as const,
          crossedOwner: true,
        };
        const settled = {
          ...started,
          firstTurnCacheWriteTokens: 9_000,
          settledAt: utc(NOW),
        };
        const log = yield* startLog([switchEvent(started), otherItemEvent, switchEvent(settled)]);
        expect(yield* log.list(everything)).toStrictEqual({ switches: [settled] });
        expect(yield* switchIds).toEqual(["one", "one"]);

        const restarted = yield* startLog();
        expect(yield* restarted.list(everything)).toStrictEqual({ switches: [settled] });
        expect(yield* switchIds).toEqual(["one"]);
      }));

    test("recovers a switch that is still open, complete, after a restart", () =>
      Effect.gen(function* () {
        const started = record("one", NOW - MINUTE);
        yield* startLog([switchEvent(started)]);
        const restarted = yield* startLog();
        expect(yield* restarted.list(everything)).toStrictEqual({ switches: [started] });
      }));

    test("lists two moves of one thread separately", () =>
      Effect.gen(function* () {
        const first = record("first", NOW - 2 * MINUTE, {
          fromAccountKey: main,
          toAccountKey: spare,
        });
        const second = record("second", NOW - MINUTE, {
          fromAccountKey: spare,
          toAccountKey: work,
        });
        const log = yield* startLog([switchEvent(first), switchEvent(second)]);
        expect(yield* log.list(everything)).toStrictEqual({ switches: [second, first] });
      }));

    test("starts recording only once the server has activated", () =>
      Effect.gen(function* () {
        const entry = record("one", NOW - MINUTE);
        const activation = yield* Deferred.make<void>();
        const handled = yield* Deferred.make<void>();
        const log = yield* buildLog({
          stream: afterEvents([switchEvent(entry)], handled),
          activation: Deferred.await(activation),
        });
        yield* settle;
        expect(yield* log.list(everything)).toStrictEqual({ switches: [] });

        yield* Deferred.succeed(activation, undefined);
        yield* Deferred.await(handled);
        expect(yield* log.list(everything)).toStrictEqual({ switches: [entry] });
      }));

    test("records a later move after the event stream failed to open", () =>
      Effect.gen(function* () {
        const entry = record("one", NOW - MINUTE);
        const failed = yield* Deferred.make<void>();
        const handled = yield* Deferred.make<void>();
        let opened = 0;
        const log = yield* buildLog({
          stream: Stream.suspend(() => {
            opened += 1;
            return opened === 1
              ? Stream.fromEffect(Deferred.succeed(failed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(
                    Stream.fail(new Orchestrator.OrchestratorDomainEventStreamError({})),
                  ),
                )
              : afterEvents([switchEvent(entry)], handled);
          }),
        });
        yield* Deferred.await(failed);
        yield* settle;
        yield* TestClock.adjust(Duration.seconds(10));
        yield* Deferred.await(handled);
        expect(yield* log.list({ since: utc(NOW - DAY) })).toStrictEqual({ switches: [entry] });
      }));

    test("keeps answering when a switch cannot be appended", () =>
      Effect.gen(function* () {
        const entry = record("one", NOW - MINUTE);
        const log = yield* startLog([switchEvent(entry)], () => ({
          writeFileString: () => denied("writeFileString"),
        }));
        expect(yield* log.list(everything)).toStrictEqual({ switches: [entry] });
      }));
  });

  describe("list", () => {
    const seeded = [
      record("oldest", NOW - 3 * DAY),
      record("elsewhere", NOW - 2 * DAY, {
        threadId: ThreadId.make("thread-b"),
        fromAccountKey: work,
        toAccountKey: main,
      }),
      record("newest", NOW - DAY, { fromAccountKey: spare, toAccountKey: work }),
    ];

    test("filters by time, account on either side, thread and limit, newest first", () =>
      Effect.gen(function* () {
        const { write } = yield* files;
        yield* write(lines(...seeded));
        const log = yield* startLog();
        const since = utc(NOW - 10 * DAY);
        const listed = (input: Omit<Parameters<typeof log.list>[0], "since">) =>
          log.list({ since, ...input }).pipe(Effect.map(ids));

        expect(yield* listed({})).toEqual(["newest", "elsewhere", "oldest"]);
        expect(yield* listed({ accountKeys: [main] })).toEqual(["elsewhere", "oldest"]);
        expect(yield* listed({ accountKeys: [work] })).toEqual(["newest", "elsewhere"]);
        expect(yield* listed({ accountKeys: [main, work] })).toEqual([
          "newest",
          "elsewhere",
          "oldest",
        ]);
        expect(yield* listed({ accountKeys: [] })).toEqual([]);
        expect(yield* listed({ threadId: ThreadId.make("thread-b") })).toEqual(["elsewhere"]);
        expect(yield* listed({ limit: 2 })).toEqual(["newest", "elsewhere"]);
        expect(yield* listed({ accountKeys: [main], limit: 1 })).toEqual(["elsewhere"]);
        expect(yield* listed({ accountKeys: [work], threadId: ThreadId.make("thread-a") })).toEqual(
          ["newest"],
        );
        expect(ids(yield* log.list({ since: utc(NOW - 2 * DAY) }))).toEqual([
          "newest",
          "elsewhere",
        ]);
      }));

    test("returns at most 50 switches without a limit, and at most the limit with one", () =>
      Effect.gen(function* () {
        const { write } = yield* files;
        yield* write(
          lines(...Array.from({ length: 201 }, (_, i) => record(`s${i}`, NOW - i * MINUTE))),
        );
        const log = yield* startLog();
        const since = utc(NOW - DAY);
        expect(ids(yield* log.list({ since }))).toEqual(
          Array.from({ length: 50 }, (_, i) => `s${i}`),
        );
        expect(ids(yield* log.list({ since, limit: 200 }))).toEqual(
          Array.from({ length: 200 }, (_, i) => `s${i}`),
        );
      }));

    test("orders by when the thread moved, not when the switch settled", () =>
      Effect.gen(function* () {
        const { write } = yield* files;
        const earlier = record("earlier", NOW - 2 * HOUR, { settledAt: utc(NOW - MINUTE) });
        const later = record("later", NOW - HOUR);
        yield* write(lines(earlier, later));
        const log = yield* startLog();
        expect(ids(yield* log.list(everything))).toEqual(["later", "earlier"]);
      }));

    test("refuses a range starting in the future or before the retention period", () =>
      Effect.gen(function* () {
        const log = yield* startLog();
        for (const since of [NOW + 1, NOW - 35 * DAY - 1]) {
          const error = yield* log.list({ since: utc(since) }).pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "AccountSwitchingError", reason: "invalidRange" });
        }
        for (const since of [NOW, NOW - 35 * DAY]) {
          expect(yield* log.list({ since: utc(since) })).toStrictEqual({ switches: [] });
        }
      }));
  });

  describe("retention", () => {
    const boundary = record("boundary", NOW - 35 * DAY);
    const expired = record("expired", NOW - 36 * DAY);
    const justExpired = record("justExpired", NOW - 35 * DAY - 1);
    const fading = record("fading", NOW - 34 * DAY);
    const recent = record("recent", NOW - DAY);

    test("drops records older than 35 days and torn lines on start", () =>
      Effect.gen(function* () {
        const { write, switchIds, names } = yield* files;
        yield* write(`${lines(expired, justExpired, boundary, recent)}{"switchId":"to`);
        yield* startLog();
        expect(yield* switchIds).toEqual(["boundary", "recent"]);
        expect(yield* names).toEqual(["switches.ndjson"]);
      }));

    test("prunes again every day", () =>
      Effect.gen(function* () {
        const { write, switchIds } = yield* files;
        yield* write(lines(boundary, fading, recent));
        const rewrites = yield* Queue.unbounded<void>();
        const log = yield* startLog([], (real) => ({
          remove: (path, options) =>
            real.remove(path, options).pipe(Effect.tap(() => Queue.offer(rewrites, undefined))),
        }));
        yield* Queue.take(rewrites);
        yield* settle;

        yield* TestClock.adjust(DAY - 1);
        expect(yield* Queue.size(rewrites)).toBe(0);
        expect(yield* switchIds).toEqual(["boundary", "fading", "recent"]);

        yield* TestClock.adjust(1);
        yield* Queue.take(rewrites);
        expect(yield* switchIds).toEqual(["fading", "recent"]);
        yield* settle;

        yield* TestClock.adjust(DAY);
        yield* Queue.take(rewrites);
        expect(yield* switchIds).toEqual(["recent"]);
        expect(ids(yield* log.list({ since: utc(NOW - 30 * DAY) }))).toEqual(["recent"]);
      }));

    test("keeps a switch recorded while the daily rewrite is under way", () =>
      Effect.gen(function* () {
        const { write } = yield* files;
        yield* write(lines(recent));
        const feed = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const rewriting = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const written = yield* Queue.unbounded<void>();
        let renames = 0;
        let appendsStarted = 0;
        yield* buildLog({
          stream: Stream.fromQueue(feed),
          fileSystem: (real) => ({
            makeDirectory: () => Effect.void,
            rename: (from, to) => {
              renames += 1;
              return renames === 1
                ? real.rename(from, to)
                : Deferred.succeed(rewriting, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(real.rename(from, to)),
                  );
            },
            writeFileString: (path, data, options) => {
              appendsStarted += 1;
              return real
                .writeFileString(path, data, options)
                .pipe(Effect.tap(() => Queue.offer(written, undefined)));
            },
          }),
        });

        yield* TestClock.adjust(DAY);
        yield* Deferred.await(rewriting);
        const late = record("late", NOW + DAY);
        yield* Queue.offer(feed, switchEvent(late));
        yield* settle;
        expect(appendsStarted).toBe(0);

        yield* Deferred.succeed(release, undefined);
        yield* Queue.take(written);
        const restarted = yield* startLog();
        expect(ids(yield* restarted.list({ since: utc(NOW - 30 * DAY), limit: 200 }))).toEqual([
          "late",
          "recent",
        ]);
      }));

    test("keeps answering when the rewrite fails", () =>
      Effect.gen(function* () {
        const { write } = yield* files;
        yield* write(lines(recent));
        const log = yield* startLog([], () => ({ rename: () => denied("rename") }));
        expect(ids(yield* log.list(everything))).toEqual(["recent"]);
      }));
  });

  describe("an unreadable file", () => {
    const aside = "switches.ndjson.unreadable-2026-12-22T100000.000Z";
    const entry = record("after", NOW - MINUTE);

    test("is moved aside when nothing in it decodes", () =>
      Effect.gen(function* () {
        const { write, read, names, switchIds } = yield* files;
        yield* write("not a switch log\n");
        const log = yield* startLog([switchEvent(entry)]);
        expect(yield* log.list(everything)).toStrictEqual({ switches: [entry] });
        expect(yield* names).toEqual(["switches.ndjson", aside]);
        expect(yield* read(aside)).toBe("not a switch log\n");
        expect(yield* switchIds).toEqual(["after"]);
      }));

    test("is moved aside when reading it fails", () =>
      Effect.gen(function* () {
        const { filePath, names, switchIds } = yield* files;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(filePath);
        const log = yield* startLog([switchEvent(entry)]);
        expect(yield* log.list(everything)).toStrictEqual({ switches: [entry] });
        expect(yield* names).toEqual(["switches.ndjson", aside]);
        expect(yield* switchIds).toEqual(["after"]);
      }));

    test("is moved aside when reading it is denied", () =>
      Effect.gen(function* () {
        const { write, read, names } = yield* files;
        yield* write(lines(record("before", NOW - HOUR)));
        const log = yield* startLog([switchEvent(entry)], () => ({
          readFileString: () => denied("readFileString"),
        }));
        expect(yield* log.list(everything)).toStrictEqual({ switches: [entry] });
        expect(yield* names).toEqual(["switches.ndjson", aside]);
        expect(yield* read(aside)).toBe(lines(record("before", NOW - HOUR)));
      }));

    test("is left untouched, and listing refused, when it cannot be moved", () =>
      Effect.gen(function* () {
        const { write, read, names } = yield* files;
        yield* write("not a switch log\n");
        const log = yield* startLog([switchEvent(entry)], () => ({
          rename: () => denied("rename"),
        }));
        const error = yield* log.list(everything).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "AccountSwitchingError", reason: "logUnavailable" });
        expect(yield* names).toEqual(["switches.ndjson"]);
        expect(yield* read("switches.ndjson")).toBe("not a switch log\n");
      }));
  });
});
