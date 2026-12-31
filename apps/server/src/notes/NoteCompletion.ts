/** Closes a Picked up note once the thread working on it is done, so nobody has to. */
import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Note } from "@t3tools/contracts/note";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import { MCP_COMMAND_PREFIX } from "../mcp/threadAccess.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { SETTLE_AFTER_RUN_COMMAND_PREFIX } from "../orchestration-v2/ThreadManagementService.ts";
import { isAutomaticSettlementCommandId } from "../orchestration-v2/ThreadSettlementService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import {
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";

class NoteCompletion extends Context.Service<
  NoteCompletion,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/notes/NoteCompletion") {}

type PickedNote = Note & { readonly picked: NonNullable<Note["picked"]> };
type MergedPullRequest = Pick<
  PullRequestService.PullRequestMergeEvent,
  "host" | "repository" | "number" | "mergedAt"
>;

const linksOf = (thread: OrchestrationV2AppThread) =>
  visibleThreadPullRequests(threadPullRequestsOf(thread));

const isMerge = (link: ThreadPullRequestLink, merged: MergedPullRequest) =>
  link.number === merged.number &&
  link.repository.toLowerCase() === merged.repository.toLowerCase() &&
  (merged.host === undefined || link.host.toLowerCase() === merged.host.toLowerCase());

/** When the thread took the note: what it finished before that was some other work. */
const pickedUpAt = (note: Note) =>
  DateTime.toEpochMillis(
    DateTime.makeUnsafe(
      note.history.findLast(({ event }) => event === "picked-up" || event === "broke-again")?.at ??
        note.created,
    ),
  );

/**
 * Whether the user or an agent with full access settled `thread`. An agent cannot settle a thread
 * that runs above its own access, so a thread with full access was settled by one that has it.
 */
const settledWithTrust = (commandId: CommandId | null, thread: OrchestrationV2AppThread) =>
  thread.runtimeMode === "full-access" ||
  (commandId !== null &&
    !commandId.startsWith(MCP_COMMAND_PREFIX) &&
    !commandId.startsWith(SETTLE_AFTER_RUN_COMMAND_PREFIX));

/** One failure is logged and leaves the rest of the work going. */
const logged = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  message: string,
  about: Record<string, string> = {},
) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.logWarning(message, about, cause),
    ),
  );

export const make = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const { notes } = yield* IssueTrackerRegistry.IssueTrackerRegistry;

  const pickedNotes = notes.list.pipe(
    Effect.map((all) =>
      all.filter((note): note is PickedNote => note.status === "picked-up" && note.picked !== null),
    ),
  );

  const change = (note: PickedNote, patch: Parameters<typeof notes.update>[1]) =>
    notes.update(note.key, (current) =>
      current.status === "picked-up" && current.picked?.threadId === note.picked.threadId
        ? patch(current)
        : null,
    );

  /** The pull request that finished the note, unless another one of the thread is still open. */
  const mergedFor = Effect.fn("NoteCompletion.mergedFor")(function* (
    note: PickedNote,
    thread: OrchestrationV2AppThread,
    merged: MergedPullRequest | null,
  ) {
    const links = yield* Effect.forEach(
      linksOf(thread),
      Effect.fnUntraced(function* (link) {
        const { host, repository, number, snapshot } = link;
        if (merged !== null && isMerge(link, merged)) {
          return { link, state: "merged", mergedAt: merged.mergedAt };
        }
        if (snapshot !== null && snapshot.state !== "open") {
          return { link, state: snapshot.state, mergedAt: snapshot.mergedAt };
        }
        // The stored copy is as old as the last sync, which stops while the server is off.
        const read = yield* pullRequests
          .summary({ projectId: thread.projectId, host, repository, number })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "Could not check a pull request of a note's thread",
                { key: note.key, threadId: thread.id },
                error,
              ).pipe(Effect.as(null)),
            ),
          );
        return { link, state: read?.state ?? "open", mergedAt: read?.mergedAt };
      }),
    );
    if (links.some(({ state }) => state === "open")) return null;
    const since = pickedUpAt(note);
    const finished = links
      .filter(({ state }) => state === "merged")
      .map(({ link, mergedAt }) => ({
        link,
        at: Option.match(DateTime.make(mergedAt ?? ""), {
          // A host that does not say when is taken at its word that it merged.
          onNone: () => since,
          onSome: DateTime.toEpochMillis,
        }),
      }))
      .filter(({ at }) => at >= since)
      .toSorted((left, right) => right.at - left.at);
    const latest =
      (merged === null ? undefined : finished.find(({ link }) => isMerge(link, merged))) ??
      finished[0];
    if (latest === undefined) return null;
    return {
      url: latest.link.url,
      label: `#${latest.link.number}`,
      // The host does not say who merged, so only the access of the thread's own agent counts.
      trusted: thread.runtimeMode === "full-access",
    };
  });

  /** Both kinds of settling look the same on a thread; only the stored event tells them apart. */
  const settledFor = Effect.fn("NoteCompletion.settledFor")(function* (
    note: PickedNote,
    thread: OrchestrationV2AppThread,
  ) {
    if (thread.settledOverride !== "settled" || thread.deletedAt !== null) return null;
    const last = yield* eventSink
      .stream({
        threadId: thread.id,
        eventType: "thread.settled",
        throughSequence: yield* eventSink.latestSequence(),
      })
      .pipe(Stream.runLast);
    if (
      Option.isNone(last) ||
      isAutomaticSettlementCommandId(last.value.commandId) ||
      DateTime.toEpochMillis(last.value.event.occurredAt) < pickedUpAt(note)
    ) {
      return null;
    }
    const environmentId = yield* environment.getEnvironmentId;
    return {
      // Without a label the link is written as `<address>`.
      url: formatThreadLink({ environmentId, threadId: thread.id }).slice(1, -1),
      label: thread.title,
      trusted: settledWithTrust(last.value.commandId, thread),
    };
  });

  const close = (
    note: PickedNote,
    done: (NonNullable<Note["built"]> & { readonly trusted: boolean }) | null,
  ) => {
    if (done === null) return Effect.void;
    const { trusted, ...built } = done;
    return change(note, () => ({ status: "closed", built, trustedClose: trusted }));
  };

  const forEachNote = <E>(
    picked: ReadonlyArray<PickedNote>,
    work: (note: PickedNote) => Effect.Effect<unknown, E>,
  ) =>
    Effect.forEach(
      picked,
      (note) =>
        logged(work(note), "Could not check whether a note is done", {
          key: note.key,
          threadId: note.picked.threadId,
        }),
      { discard: true },
    );

  const closeMerged = Effect.fn("NoteCompletion.closeMerged")(function* (
    merged: PullRequestService.PullRequestMergeEvent,
  ) {
    yield* forEachNote(
      yield* pickedNotes,
      Effect.fnUntraced(function* (note) {
        const thread = yield* projections.findThread(note.picked.threadId);
        if (thread === null || !linksOf(thread).some((link) => isMerge(link, merged))) return;
        yield* close(note, yield* mergedFor(note, thread, merged));
      }),
    );
  });

  const notesOf = (threadId: ThreadId) =>
    pickedNotes.pipe(
      Effect.map((picked) => picked.filter((note) => note.picked.threadId === threadId)),
    );

  const closeSynced = Effect.fn("NoteCompletion.closeSynced")(function* ({
    event,
  }: OrchestrationV2StoredEvent) {
    if (event.type !== "thread.pull-request-synced") return;
    const thread = event.payload;
    // Most syncs change something else, and are told apart here without reading the notes.
    if (!linksOf(thread).some(({ snapshot }) => snapshot?.state === "merged")) return;
    yield* forEachNote(yield* notesOf(event.threadId), (note) =>
      mergedFor(note, thread, null).pipe(Effect.flatMap((built) => close(note, built))),
    );
  });

  const closeSettled = Effect.fn("NoteCompletion.closeSettled")(function* ({
    event,
    commandId,
  }: OrchestrationV2StoredEvent) {
    if (event.type !== "thread.settled" || isAutomaticSettlementCommandId(commandId)) return;
    yield* forEachNote(
      yield* notesOf(event.threadId),
      Effect.fnUntraced(function* (note) {
        const thread = yield* projections.findThread(event.threadId);
        if (thread !== null) yield* close(note, yield* settledFor(note, thread));
      }),
    );
  });

  /** Catches up with what happened while the server was off. */
  const sweep = Effect.fn("NoteCompletion.sweep")(function* (startedAtMs: number) {
    yield* forEachNote(
      yield* pickedNotes,
      Effect.fnUntraced(function* (note) {
        const thread = yield* projections.findThread(note.picked.threadId);
        const built =
          thread === null
            ? null
            : ((yield* mergedFor(note, thread, null)) ?? (yield* settledFor(note, thread)));
        if (built !== null) return yield* close(note, built);
        // Work that started by itself is launched again under the same thread id, not reopened.
        if ((thread !== null && thread.deletedAt === null) || note.brokeAgain !== null) return;
        // Picked up since this server started: its thread may be about to be stored.
        if (pickedUpAt(note) >= startedAtMs) return;
        yield* change(note, ({ history }) =>
          thread === null && history.at(-1)?.event === "picked-up"
            ? { status: "open", cause: "start-failed" }
            : { status: "open" },
        );
      }),
    );
  });

  const start = Effect.fn("NoteCompletion.start")(function* () {
    const startedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    const merges = yield* pullRequests.subscribeMerges;
    yield* forkParked(
      Stream.runForEach(merges, (merged) =>
        logged(closeMerged(merged), "Could not close the notes of a merged pull request"),
      ),
    );
    yield* forkParked(
      Effect.gen(function* () {
        // Read before the sweep, so that what happens during it is not missed by both.
        const afterSequence = yield* eventSink.latestSequence();
        const follow = <E>(
          eventType: OrchestrationV2StoredEvent["event"]["type"],
          work: (stored: OrchestrationV2StoredEvent) => Effect.Effect<void, E>,
        ) =>
          Stream.runForEach(eventSink.stream({ afterSequence, eventType }), (stored) =>
            logged(work(stored), "Could not close the notes of a thread", {
              threadId: stored.event.threadId,
            }),
          ).pipe((following) => logged(following, "Note completion stopped following threads"));
        yield* Effect.all(
          [
            follow("thread.settled", closeSettled),
            follow("thread.pull-request-synced", closeSynced),
            logged(sweep(startedAtMs), "Could not look through the picked up notes"),
          ],
          { concurrency: "unbounded", discard: true },
        );
      }).pipe((work) => logged(work, "Note completion could not start")),
    );
  });

  return NoteCompletion.of({ start });
});
