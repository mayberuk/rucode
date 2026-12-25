import { type Note, type NotesListResult, WS_METHODS } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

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
  const command = {
    scheduler: commandScheduler,
    concurrency: serialPerEnvironment,
  };
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:notes:list",
    tag: WS_METHODS.notesList,
    staleTimeMs: STALE_TIME_MS,
  });
  const get = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:notes:get",
    tag: WS_METHODS.notesGet,
    staleTimeMs: STALE_TIME_MS,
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
    }),
    search: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:notes:search",
      tag: WS_METHODS.notesSearch,
      staleTimeMs: STALE_TIME_MS,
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
  };
}
