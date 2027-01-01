import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ReadyTried, type ReadyToTryReport } from "@t3tools/contracts/coordinator";
import {
  QuestionInboxError,
  type ReadyTriedMark,
  ReadyToTryItem,
} from "@t3tools/contracts/questionInbox";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { ChiefDirectory } from "../chief/services.ts";
import * as ServerConfig from "../config.ts";
import { makeDispatchReadiness } from "../pluginCards/runs/readiness.ts";
import type { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type * as ProcessRunner from "../processRunner.ts";
import { bareVersion, checkInstalled, installedVersion } from "./installCheck.ts";

const DAY_MS = 24 * 60 * 60_000;
const SHOWN_MS = 14 * DAY_MS;
/** The pull request sync tries a new link within a minute, so one unread for longer has failed. */
const FIRST_READ_MS = 5 * 60_000;

const StoredEntry = Schema.Struct({
  ...Struct.omit(ReadyToTryItem.fields, [
    "threadTitle",
    "settled",
    "unreadPullRequests",
    "triedMark",
  ]),
  tried: Schema.optionalKey(ReadyTried),
  /** Why the thread took the item back. The file keeps it, and no list shows it. */
  withdrawn: Schema.optionalKey(Schema.String),
});
export interface StoredReady extends Schema.Schema.Type<typeof StoredEntry> {}

const ReadyFile = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), entries: Schema.Array(StoredEntry) }),
);
const decodeReadyFile = Schema.decodeEffect(ReadyFile);
const encodeReadyFile = Schema.encodeEffect(ReadyFile);

type Entries = ReadonlyArray<StoredReady>;

const notAvailable = Effect.fail(
  new QuestionInboxError({ reason: "failed", detail: "Ready to try is not available here." }),
);

/** What each thread has ready for the person to try. The default refuses, for tests and tools-only servers. */
export class ReadyToTry extends Context.Reference<{
  readonly report: (
    threadId: ThreadId,
    report: ReadyToTryReport & { readonly tried?: ReadyTried | undefined },
  ) => Effect.Effect<void, QuestionInboxError>;
  /** The thread taking back its own current entry, which leaves the person's lists. */
  readonly withdraw: (
    threadId: ThreadId,
    reason: string,
  ) => Effect.Effect<void, QuestionInboxError>;
  readonly markDone: (threadId: ThreadId) => Effect.Effect<void, QuestionInboxError>;
  readonly undoDone: (threadId: ThreadId) => Effect.Effect<void, QuestionInboxError>;
  /** Every entry ever stored, oldest first; the older ones have `agedOutAt`. */
  readonly list: Effect.Effect<Entries>;
  /** What each entry may say today about having been tried. An entry without a mark is absent. */
  readonly triedMarks: (
    entries: Entries,
  ) => Effect.Effect<ReadonlyMap<StoredReady, ReadyTriedMark>>;
  /** Read afresh, unlike the marks. Null when this server cannot tell. */
  readonly installedVersion: (product: string) => Effect.Effect<string | null>;
  readonly changes: Stream.Stream<ThreadId>;
}>("t3/questions/ReadyToTry", {
  defaultValue: () => ({
    report: () => notAvailable,
    withdraw: () => notAvailable,
    markDone: () => notAvailable,
    undoDone: () => notAvailable,
    list: Effect.succeed([]),
    triedMarks: () => Effect.succeed(new Map()),
    installedVersion: () => Effect.succeed(null),
    changes: Stream.empty,
  }),
}) {}

export const readyToTryPath = (stateDir: string) => `${stateDir}/ready-to-try.json`;

/** Returns `entries` itself when none is due. */
const ageOut = (entries: Entries, now: DateTime.Utc): Entries => {
  const olderThan = (at: string, ms: number) => DateTime.toEpochMillis(now) - Date.parse(at) > ms;
  const isDue = (entry: StoredReady) =>
    entry.agedOutAt === null &&
    (olderThan(entry.reportedAt, SHOWN_MS) ||
      (entry.doneAt !== null && olderThan(entry.doneAt, DAY_MS)));
  if (!entries.some(isDue)) return entries;
  const agedOutAt = DateTime.formatIso(now);
  return entries.map((entry) => (isDue(entry) ? { ...entry, agedOutAt } : entry));
};

const currentOf = (entries: Entries, threadId: ThreadId) =>
  entries.find((entry) => entry.threadId === threadId && entry.agedOutAt === null);

const replace = (entries: Entries, old: StoredReady, next: StoredReady) =>
  entries.map((entry) => (entry === old ? next : entry));

const withNewCurrent = (entries: Entries, next: StoredReady) => {
  const current = currentOf(entries, next.threadId);
  return [...entries.filter((entry) => entry !== current), next];
};

const withoutDone = (entries: Entries, threadId: ThreadId) => {
  const current = currentOf(entries, threadId);
  if (current !== undefined && current.doneAt !== null) {
    return replace(entries, current, { ...current, doneAt: null });
  }
  const aged = entries.findLast(
    (entry) => entry.threadId === threadId && entry.agedOutAt !== null && entry.doneAt !== null,
  );
  if (aged === undefined) return current === undefined ? null : entries;
  // It becomes current again only when nothing newer has taken its place.
  const agedOutAt = current === undefined ? null : aged.agedOutAt;
  return replace(entries, aged, { ...aged, doneAt: null, agedOutAt });
};

const make = Effect.gen(function* () {
  const directory = yield* Effect.serviceOption(ChiefDirectory);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projections = yield* ProjectionStoreV2;
  const filePath = readyToTryPath((yield* ServerConfig.ServerConfig).stateDir);
  const installServices = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner | ServerEnvironment
  >();
  // The list is rebuilt on every change, and reading this version starts dp.
  const dispatch = yield* makeDispatchReadiness({ ttl: "1 minute" });
  const permit = yield* Semaphore.make(1);
  const changes = yield* Effect.acquireRelease(PubSub.unbounded<ThreadId>(), PubSub.shutdown);

  // Only this server writes the file, and it never shrinks, so it is read once.
  let loaded: Entries | null = null;

  const setAside = Effect.fnUntraced(function* (error: { readonly _tag: string }) {
    const at = DateTime.formatIso(yield* DateTime.now).replaceAll(":", "-");
    const movedTo = `${filePath}.unreadable-${at}`;
    // Without the move the next write would destroy what the file still holds.
    yield* fs.rename(filePath, movedTo);
    // A schema error quotes the file's text, so only its kind is logged.
    yield* Effect.logWarning("The ready to try file could not be read and was set aside", {
      movedTo,
      reason: error._tag,
    });
    return [] satisfies Entries;
  });

  const load = Effect.gen(function* () {
    if (loaded !== null) return loaded;
    loaded = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap((contents) => decodeReadyFile(contents)),
      // An earlier version also listed chats that finished overnight.
      Effect.map((file): Entries => file.entries.filter(({ source }) => source === "report")),
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed<Entries>([]) : setAside(error),
        SchemaError: setAside,
      }),
    );
    return loaded;
  }).pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("The ready to try file could not be read or set aside", { cause }),
    ),
    Effect.mapError(() => new QuestionInboxError({ reason: "failed" })),
  );

  const save = (entries: Entries) =>
    encodeReadyFile({ version: 1, entries }).pipe(
      Effect.flatMap((contents) =>
        writeFileStringAtomically({ filePath, contents: `${contents}\n` }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tap(() => Effect.sync(() => void (loaded = entries))),
      Effect.tapError((error) =>
        Effect.logWarning("The ready to try file could not be saved", { reason: error._tag }),
      ),
      Effect.mapError(() => new QuestionInboxError({ reason: "failed" })),
      // An interrupt between the write and the assignment would leave memory behind the file.
      Effect.uninterruptible,
    );

  /** `update` returns null when the thread has no entry it could act on. */
  const change = (
    threadId: ThreadId,
    update: (entries: Entries, now: DateTime.Utc) => Entries | null,
  ) =>
    permit.withPermits(1)(
      Effect.gen(function* () {
        const entries = yield* load;
        const now = yield* DateTime.now;
        const updated = update(entries, now);
        if (updated === null) return yield* new QuestionInboxError({ reason: "not-found" });
        const next = ageOut(updated, now);
        if (next === entries) return;
        yield* save(next);
        yield* PubSub.publish(changes, threadId);
      }),
    );

  const report = Effect.fn("ReadyToTry.report")(function* (
    threadId: ThreadId,
    input: ReadyToTryReport & { readonly tried?: ReadyTried | undefined },
  ) {
    if (!input.picture?.trim()) {
      const chief = Option.orElse(yield* Effect.serviceOption(ChiefDirectory), () => directory);
      if (
        Option.isSome(chief) &&
        (yield* chief.value.find.pipe(Effect.orElseSucceed(() => null)))
      ) {
        return yield* new QuestionInboxError({
          reason: "refused",
          detail: "Add a picture before calling this ready.",
        });
      }
    }
    const thread = yield* projections.getThread(threadId).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not read a thread that reported ready to try", {
          threadId,
          cause,
        }),
      ),
      Effect.mapError(() => new QuestionInboxError({ reason: "failed" })),
    );
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const isOpen = visibleThreadPullRequests(thread.pullRequests ?? []).some((link) =>
      // A new link may well be open; one on a host this server cannot read never gets a state.
      link.snapshot === null
        ? nowMs - Date.parse(link.linkedAt) < FIRST_READ_MS
        : link.snapshot.state === "open",
    );
    if (isOpen) {
      return yield* new QuestionInboxError({
        reason: "refused",
        detail:
          "A linked pull request is still open. Report ready to try after it is merged and installed.",
      });
    }
    const installedOn = yield* checkInstalled(input.installedOn).pipe(
      Effect.provideContext(installServices),
    );
    yield* change(threadId, (entries, now) =>
      withNewCurrent(ageOut(entries, now), {
        threadId,
        source: "report",
        failed: false,
        what: input.name,
        name: input.name,
        firstStep: input.firstStep,
        how: input.how,
        link: input.link ?? null,
        ...(input.picture === undefined ? {} : { picture: input.picture }),
        installedOn,
        ...(input.tried === undefined ? {} : { tried: input.tried }),
        reportedAt: DateTime.formatIso(now),
        doneAt: null,
        agedOutAt: null,
      }),
    );
  });

  const withdraw = Effect.fn("ReadyToTry.withdraw")(function* (threadId: ThreadId, reason: string) {
    let refusal: string | null = null;
    yield* change(threadId, (entries, now) => {
      const live = ageOut(entries, now);
      const current = currentOf(live, threadId);
      if (current === undefined) refusal = "You have no ready to try item to withdraw.";
      else if (current.doneAt !== null)
        refusal = "The person already marked your ready to try item done, so it stays.";
      else {
        const agedOutAt = DateTime.formatIso(now);
        return replace(live, current, { ...current, agedOutAt, withdrawn: reason });
      }
      return entries;
    });
    if (refusal !== null) {
      return yield* new QuestionInboxError({ reason: "refused", detail: refusal });
    }
  });

  const markDone = Effect.fn("ReadyToTry.markDone")((threadId: ThreadId) =>
    change(threadId, (entries, now) => {
      const current = currentOf(entries, threadId);
      if (current === undefined) return null;
      return current.doneAt !== null
        ? entries
        : replace(entries, current, { ...current, doneAt: DateTime.formatIso(now) });
    }),
  );

  const undoDone = Effect.fn("ReadyToTry.undoDone")((threadId: ThreadId) =>
    change(threadId, (entries) => withoutDone(entries, threadId)),
  );

  const list = permit
    .withPermits(1)(
      Effect.gen(function* () {
        const entries = yield* load;
        const next = ageOut(entries, yield* DateTime.now);
        // Unsaved ages are worked out again on the next read, so a failed save loses nothing.
        if (next !== entries) yield* Effect.ignore(save(next));
        return next;
      }),
    )
    .pipe(
      Effect.orElseSucceed((): Entries => []),
      Effect.withSpan("ReadyToTry.list"),
    );

  const triedMarks = Effect.fn("ReadyToTry.triedMarks")(function* (entries: Entries) {
    const marks = new Map<StoredReady, ReadyTriedMark>();
    const chief = Option.orElse(yield* Effect.serviceOption(ChiefDirectory), () => directory);
    const here = Option.isSome(chief)
      ? yield* chief.value.here.pipe(Effect.orElseSucceed(() => null))
      : null;
    if (here?.profile?.triedFirst === false) return marks;
    const installed = new Map<string, string | null>();
    for (const entry of entries) {
      const { tried } = entry;
      if (tried === undefined) continue;
      if ("notTried" in tried) {
        marks.set(entry, { notTried: tried.notTried });
        continue;
      }
      let version = installed.get(tried.product);
      if (version === undefined) {
        version = yield* installedVersion(tried.product, dispatch.current).pipe(
          Effect.provideContext(installServices),
        );
        installed.set(tried.product, version);
      }
      if (version !== null && version === bareVersion(tried.version)) {
        const isRuCode = tried.product.trim().toLowerCase() === "rucode";
        marks.set(entry, { version: `${isRuCode ? "RuCode" : tried.product} ${version}` });
      }
    }
    return marks;
  });

  return {
    report,
    withdraw,
    markDone,
    undoDone,
    list,
    triedMarks,
    installedVersion: (product: string) =>
      installedVersion(product).pipe(Effect.provideContext(installServices)),
    changes: Stream.fromPubSub(changes),
  };
});

/**
 * What the reference reads. No layer type shows a reference, so this shows that a server has it.
 *
 * @public for the test that checks what the composed server provides.
 */
export class ReadyToTryStore extends Context.Service<
  ReadyToTryStore,
  Effect.Success<typeof ReadyToTry>
>()("t3/questions/ReadyToTry/ReadyToTryStore") {}

export const layer = Layer.effect(ReadyToTry, ReadyToTryStore).pipe(
  Layer.provideMerge(Layer.effect(ReadyToTryStore, make)),
);
