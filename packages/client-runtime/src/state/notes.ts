import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { Note, NotesListResult } from "@t3tools/contracts/note";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadListStatus } from "./threadStatus.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

export function noteWorkState(chat: EnvironmentThreadShell | null) {
  if (chat === null) return "picked-up";
  const status = resolveThreadListStatus(chat);
  const background =
    (chat.runningSubagentCount ?? 0) > 0 ||
    backgroundWorkHoldsCompletion(chat.pendingBackgroundTasks);
  if (status === "working" || status === "preparing" || (status === "ready" && background)) {
    return "working";
  }
  const finished =
    chat.goal === null ? chat.latestRun?.status === "completed" : chat.goal.status === "complete";
  return status === "ready" &&
    !chat.hasActionableProposedPlan &&
    !chat.source.latestRunQuiet &&
    finished
    ? "ready"
    : "picked-up";
}

const BUSY_REFRESH_INTERVAL_MS = 2_000;
const STALE_TIME_MS = 30_000;

/**
 * Not the query's own `refreshIntervalMs`, which also runs until a first answer: that would restart
 * a slow read and retry for good against a server that has no notes calls.
 */
const refreshWhileBusy = <A>(isBusy: (value: A) => boolean) => {
  const polled = Atom.family((query: Atom.Atom<AsyncResult.AsyncResult<A, unknown>>) =>
    Atom.transform(
      query,
      (get) => {
        const result = get(query);
        if (!result.waiting && Option.exists(AsyncResult.value(result), isBusy)) {
          // oxlint-disable-next-line effecttsgo/global-timers -- Mirrors `Atom.withRefresh`, outside an Effect runtime.
          const handle = setTimeout(() => get.refresh(query), BUSY_REFRESH_INTERVAL_MS);
          get.addFinalizer(() => clearTimeout(handle));
        }
        return result;
      },
      { initialValueTarget: query },
    ),
  );
  return <E>(query: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
    polled(query) as Atom.Atom<AsyncResult.AsyncResult<A, E>>;
};

const isListBusy = (list: NotesListResult) => list.rows.some((row) => row.filling || row.checking);

const isNoteBusy = (note: Note) => note.filling || note.repeatOf?.state === "checking";

export function createNoteEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const serialPerEnvironment = {
    mode: "serial",
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  } as const;
  const changes = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));
  const refreshTrigger = ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
    changes(environmentId);
  const serial = { scheduler: commandScheduler, concurrency: serialPerEnvironment };
  const refresh = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    registry.update(changes(environmentId), (count) => count + 1);
  const command = {
    ...serial,
    onSuccess: (
      { environmentId }: { readonly environmentId: EnvironmentId },
      registry: AtomRegistry.AtomRegistry,
    ) => Effect.sync(() => refresh(registry, environmentId)),
  };
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:notes:list",
    tag: WS_METHODS.notesList,
    staleTimeMs: STALE_TIME_MS,
    refreshTrigger,
  });
  const get = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:notes:get",
    tag: WS_METHODS.notesGet,
    staleTimeMs: STALE_TIME_MS,
    refreshTrigger,
  });
  const listWhileBusy = refreshWhileBusy(isListBusy);
  const getWhileBusy = refreshWhileBusy(isNoteBusy);

  return {
    list: (...args: Parameters<typeof list>) => listWhileBusy(list(...args)),
    get: (...args: Parameters<typeof get>) => getWhileBusy(get(...args)),
    five: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:notes:five",
      tag: WS_METHODS.notesFive,
      staleTimeMs: STALE_TIME_MS,
      refreshTrigger,
    }),
    search: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:notes:search",
      tag: WS_METHODS.notesSearch,
      staleTimeMs: STALE_TIME_MS,
      refreshTrigger,
    }),
    add: createEnvironmentRpcCommand(runtime, {
      ...command,
      label: "environment-data:notes:add",
      tag: WS_METHODS.notesAdd,
    }),
    start: createEnvironmentRpcCommand(runtime, {
      ...command,
      label: "environment-data:notes:start",
      tag: WS_METHODS.notesStart,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      ...command,
      label: "environment-data:notes:stop",
      tag: WS_METHODS.notesStop,
    }),
    // A batch shares the queue with individual edits but refreshes once after the last answer.
    batch: {
      refresh,
      setStatus: createEnvironmentRpcCommand(runtime, {
        ...serial,
        label: "environment-data:notes:batch-status",
        tag: WS_METHODS.notesSetStatus,
      }),
      setComesBack: createEnvironmentRpcCommand(runtime, {
        ...serial,
        label: "environment-data:notes:batch-comes-back",
        tag: WS_METHODS.notesSetComesBack,
      }),
      undo: createEnvironmentRpcCommand(runtime, {
        ...serial,
        label: "environment-data:notes:batch-undo",
        tag: WS_METHODS.notesUndo,
      }),
    },
    setStatus: createEnvironmentRpcCommand(runtime, {
      ...command,
      label: "environment-data:notes:set-status",
      tag: WS_METHODS.notesSetStatus,
    }),
    later: createEnvironmentRpcCommand(runtime, {
      ...command,
      label: "environment-data:notes:later",
      tag: WS_METHODS.notesLater,
    }),
    setComesBack: createEnvironmentRpcCommand(runtime, {
      ...command,
      label: "environment-data:notes:set-comes-back",
      tag: WS_METHODS.notesSetComesBack,
    }),
    answer: createEnvironmentRpcCommand(runtime, {
      ...command,
      label: "environment-data:notes:answer",
      tag: WS_METHODS.notesAnswer,
    }),
    edit: createEnvironmentRpcCommand(runtime, {
      ...command,
      label: "environment-data:notes:edit",
      tag: WS_METHODS.notesEdit,
    }),
  };
}
