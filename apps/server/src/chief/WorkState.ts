import {
  ChiefWorkStateResult,
  ThreadId,
  type ChiefWorkRef,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as CoordinatorCalls from "../coordinator/CoordinatorCalls.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { dispatchInitiativesRoot } from "../pluginCards/dispatch/liveRegistry.ts";
import { makeDirectoryWatcher } from "../pluginCards/sources/shared/directoryWatcher.ts";
import * as ProcessRunner from "../processRunner.ts";
import { showQuestion } from "../questions/dpQuestions.ts";
import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";
import { WorkState } from "./services.ts";

type State = Effect.Success<ReturnType<WorkState["Service"]["read"]>>[number];

export interface WorkChange extends ChiefWorkRef {
  readonly observation?: { readonly previous: string | null; readonly state: State };
}

export const workKey = (ref: ChiefWorkRef) =>
  JSON.stringify([
    ref.environmentId,
    ref.kind,
    ref.kind === "pull-request" ? (ref.url ?? ref.id) : ref.id,
  ]);

const unknown = (ref: ChiefWorkRef): State => ({ ref, known: false, ended: null, fingerprint: "" });
const known = (ref: ChiefWorkRef, fingerprint: string, ended: State["ended"] = null): State => ({
  ref,
  known: true,
  fingerprint,
  ended,
});

const make = Effect.gen(function* () {
  const context = yield* Effect.context<never>();
  const optional = <I, S>(key: Context.Key<I, S>) =>
    Option.getOrUndefined(Context.getOption(context, key));
  const environment = optional(ServerEnvironment.ServerEnvironment);
  const here = environment ? yield* environment.getEnvironmentId : undefined;
  const projections = optional(ProjectionStore.ProjectionStoreV2);
  const store = optional(CoordinatorStore.CoordinatorStore);
  const peers = optional(PeerMcpClient.PeerMcpClient);
  const links = optional(PeerLinks.PeerLinks);
  const calls = optional(CoordinatorCalls.CoordinatorCalls);
  const events = optional(EventSink.EventSinkV2);
  const fs = optional(FileSystem.FileSystem);
  const path = optional(Path.Path);
  const runner = optional(ProcessRunner.ProcessRunner);
  const files =
    fs && path
      ? Context.make(FileSystem.FileSystem, fs).pipe(Context.add(Path.Path, path))
      : undefined;
  const dp = files && runner ? Context.add(files, ProcessRunner.ProcessRunner, runner) : undefined;

  const pullRequests = Effect.gen(function* () {
    if (!projections) return [];
    const threads = yield* projections.getThreadsWithPullRequests(undefined, {
      includeArchived: true,
    });
    return threads.flatMap((thread) => thread.pullRequests ?? []);
  });

  const local = Effect.fn("WorkState.local")(function* (
    ref: ChiefWorkRef,
    pulls: typeof pullRequests,
  ) {
    switch (ref.kind) {
      case "thread": {
        if (!projections) break;
        const shell = yield* projections.getThreadShell(ThreadId.make(ref.id));
        if (!shell) break;
        return known(
          ref,
          `${shell.latestRunId?.length ?? 0}:${shell.latestRunId ?? ""}:${shell.pendingRuntimeRequest?.id ?? ""}`,
          shell.deletedAt !== null
            ? "dropped"
            : shell.archivedAt !== null || shell.settledOverride === "settled"
              ? "closed"
              : null,
        );
      }
      case "pull-request": {
        const latest = (yield* pulls)
          .filter((link) =>
            ref.url !== undefined
              ? link.url === ref.url
              : link.url === ref.id || threadPullRequestKeyOf(link) === ref.id,
          )
          .map((link) => link.snapshot)
          .filter((snapshot) => snapshot !== null)
          .toSorted((a, b) => b.syncedAt.localeCompare(a.syncedAt))[0];
        if (!latest) break;
        return known(
          ref,
          `${latest.state}:${latest.headSha ?? ""}`,
          latest.state === "open" ? null : latest.state,
        );
      }
      case "dispatch-question": {
        if (!dp) break;
        const question = yield* showQuestion(ref.id).pipe(Effect.provideContext(dp));
        if (question.isOpen) return known(ref, question.pending ? "pending" : "open");
        return known(
          ref,
          question.outcome ?? "closed",
          question.outcome === "answered" ? "answered" : "dropped",
        );
      }
      case "coordinator-call": {
        if (!store) break;
        const row = yield* store.getRecord("call", ref.id);
        if (Option.isNone(row)) break;
        const { status } = row.value.body;
        return known(
          ref,
          status,
          status === "waits-for-you" || status === "to-review"
            ? null
            : status === "superseded"
              ? "dropped"
              : "answered",
        );
      }
    }
    return unknown(ref);
  });

  const linked = Effect.fn("WorkState.linked")(function* (
    environmentId: EnvironmentId,
    refs: readonly ChiefWorkRef[],
  ) {
    const [ref, ...more] = refs;
    if (!ref || !peers || links?.disabled !== undefined) return refs.map(unknown);
    const result = yield* peers
      .call({
        environmentId,
        tool: "chief_work_state",
        arguments: { ref, ...(more.length ? { more } : {}) },
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: ChiefWorkStateResult,
      })
      .pipe(
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      );
    const entries = result ? [result, ...(result.more ?? [])] : [];
    return refs.map((item, index) => {
      const entry = entries[index];
      return entry?.fingerprint
        ? known(item, entry.fingerprint, entry.ended ?? null)
        : unknown(item);
    });
  });

  const read = Effect.fn("WorkState.read")(function* (refs: readonly ChiefWorkRef[]) {
    if (!here) return refs.map(unknown);
    const pulls = yield* Effect.cached(pullRequests);
    const groups = Map.groupBy(refs, (ref) => ref.environmentId);
    const results = yield* Effect.forEach(
      groups,
      ([id, group]) =>
        id === here
          ? Effect.forEach(group, (ref) =>
              local(ref, pulls).pipe(Effect.orElseSucceed(() => unknown(ref))),
            )
          : linked(id, group),
      { concurrency: "unbounded" },
    );
    const byRef = new Map(results.flat().map((state) => [state.ref, state]));
    return refs.map((ref) => byRef.get(ref) ?? unknown(ref));
  });

  if (!here || !store) return WorkState.of({ read, changes: Stream.empty });
  const watched = Effect.forEach(["open", "later", "hidden"] as const, (status) =>
    store.listRecords({ kind: "chief-card", status, limit: -1 }),
  ).pipe(
    Effect.map((rows) => rows.flat().map((row) => row.body)),
    Effect.orElseSucceed(() => []),
  );
  const poll = Effect.gen(function* () {
    const refs = (yield* watched).flatMap((card) =>
      card.refs.flatMap((ref, i) =>
        ref.environmentId !== here ? [{ ref, previous: card.fingerprints?.[i] }] : [],
      ),
    );
    if (!refs.length) return [];
    const states = yield* read(refs.map((item) => item.ref));
    return states.flatMap((state, i): WorkChange[] => {
      const previous = refs[i]?.previous ?? null;
      if (!state.known || (!state.ended && state.fingerprint === previous)) return [];
      return [{ ...state.ref, observation: { previous, state } }];
    });
  });
  const streams: Array<Stream.Stream<ChiefWorkRef>> = [
    Stream.fromSchedule(Schedule.spaced("2 minutes")).pipe(
      Stream.mapEffect(() => poll),
      Stream.flattenIterable,
    ),
  ];
  const matching = (kind: ChiefWorkRef["kind"]) =>
    watched.pipe(
      Effect.map((cards) =>
        cards.flatMap((card) =>
          card.refs.filter((ref) => ref.kind === kind && ref.environmentId === here),
        ),
      ),
    );
  if (events) {
    streams.push(
      Stream.unwrap(
        events
          .latestSequence()
          .pipe(
            Effect.map((afterSequence) =>
              events.stream({ afterSequence, bounded: false, reactor: "lifecycle" }),
            ),
          ),
      ).pipe(
        Stream.mapEffect(({ event }) => {
          if (
            event.type === "thread.pull-request-synced" ||
            event.type === "thread.pull-request-link-updated"
          )
            return matching("pull-request");
          if (
            event.type.startsWith("thread.") ||
            event.type === "runtime-request.updated" ||
            event.type === "run.created"
          )
            return Effect.succeed<ChiefWorkRef[]>([
              { environmentId: here, kind: "thread", id: event.threadId },
            ]);
          return Effect.succeed([]);
        }),
        Stream.flattenIterable,
        Stream.retry(Schedule.spaced("1 second")),
        Stream.orDie,
      ),
    );
  }
  if (calls)
    streams.push(
      calls.changes.pipe(
        Stream.map(({ callId }): ChiefWorkRef => ({
          environmentId: here,
          kind: "coordinator-call",
          id: callId,
        })),
      ),
    );
  if (files && path) {
    const watcher = yield* makeDirectoryWatcher({ debounce: "100 millis" }).pipe(
      Effect.provideContext(files),
    );
    const root = yield* dispatchInitiativesRoot.pipe(Effect.provideContext(files));
    yield* watcher.watchWhenPresent(path.join(root, ".questions", "open"));
    streams.push(
      watcher.changes.pipe(
        Stream.mapEffect(() => matching("dispatch-question")),
        Stream.flattenIterable,
      ),
    );
  }
  return WorkState.of({ read, changes: Stream.mergeAll(streams, { concurrency: "unbounded" }) });
});

export const layer = Layer.effect(WorkState, make);
