import {
  AccountPoolError,
  type AccountPoolBook,
  type AccountPoolEdit,
  type AccountPoolSnapshot,
} from "@t3tools/contracts/accountPools";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { emptyPoolBook, mergePoolBooks } from "@t3tools/shared/accountPoolBook";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentUnaryRpcTag } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  isAtomCommandOutcomeUnknown,
} from "./runtime.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

export interface AccountPoolMachine {
  readonly environmentId: EnvironmentId;
  readonly snapshot:
    | AccountPoolSnapshot
    | "offline"
    | "olderVersion"
    | "incompatible"
    | "loading"
    | "failed";
  readonly failure?: AccountPoolError["reason"] | "failed";
  /** The book it last sent, for while it is not sending one. */
  readonly lastBook?: AccountPoolBook;
}

/** A retry changes nothing here: the server predates pools, or has not converted or has undone them. */
export function hasNoPools({ snapshot }: AccountPoolMachine) {
  if (typeof snapshot === "string")
    return snapshot === "olderVersion" || snapshot === "incompatible";
  return snapshot.state === "undone" || snapshot.state === "notConverted";
}

/** What the machine's pools are, or were when it last answered. */
function machinePoolBook(machine: AccountPoolMachine) {
  const { snapshot, lastBook } = machine;
  if (hasNoPools(machine)) return null;
  if (typeof snapshot !== "string" && snapshot.state !== "converting") return snapshot.book;
  return lastBook ?? null;
}

/** The book to show for one machine: its own, else the one the other machines share. */
export function environmentPoolBook(
  {
    machines,
    knownBook,
  }: {
    readonly machines: ReadonlyArray<AccountPoolMachine>;
    readonly knownBook: AccountPoolBook | null;
  },
  environmentId: EnvironmentId,
) {
  const machine = machines.find((row) => row.environmentId === environmentId);
  if (!machine) return knownBook;
  return hasNoPools(machine) ? null : (machinePoolBook(machine) ?? knownBook);
}
type Reason =
  | Exclude<AccountPoolMachine["snapshot"], AccountPoolSnapshot>
  | Exclude<AccountPoolSnapshot["state"], "ready">
  | AccountPoolError["reason"]
  | "unknown";
interface NotUpdated {
  readonly environmentId: EnvironmentId;
  readonly reason: Reason;
}

export function syncPoolBooks(machines: ReadonlyArray<AccountPoolMachine>) {
  const notUpdated: NotUpdated[] = [];
  const copies = new Map<EnvironmentId, AccountPoolBook>();
  let book: AccountPoolBook | null = null;
  for (const { environmentId, snapshot, failure } of machines) {
    if (typeof snapshot === "string") {
      notUpdated.push({ environmentId, reason: failure ?? snapshot });
      continue;
    }
    if (snapshot.state !== "ready") {
      notUpdated.push({ environmentId, reason: snapshot.state });
      continue;
    }
    // A local edit appends rows. Compare in merge order so row order alone never triggers a write.
    const copy = mergePoolBooks(emptyPoolBook(), snapshot.book);
    copies.set(environmentId, copy);
    book = book === null ? copy : mergePoolBooks(book, copy);
  }
  const targets = [...copies].flatMap(([id, copy]) => (Equal.equals(book, copy) ? [] : [id]));
  let state: "loading" | "ready" | "failed" | "unknown";
  if (machines.length === 0 || notUpdated.some(({ reason }) => reason === "loading")) {
    state = "loading";
  } else if (book !== null) {
    state = "ready";
  } else {
    state = machines.some(({ snapshot }) => snapshot === "failed") ? "failed" : "unknown";
  }
  // `book` is what may be written back; `knownBook` is what may be shown.
  let knownBook: AccountPoolBook | null = null;
  for (const machine of machines) {
    const seen = machinePoolBook(machine);
    if (seen) knownBook = knownBook === null ? seen : mergePoolBooks(knownBook, seen);
  }
  return { state, book, knownBook, machines, targets, notUpdated };
}

interface Presentation {
  readonly entry: { readonly enabled: boolean };
  readonly connection: {
    readonly phase: EnvironmentConnectionPhase;
    readonly awaitingApproval?: true;
  };
  readonly serverConfig?: {
    readonly environment: { readonly alwaysOn?: boolean | undefined };
  } | null;
}

function connectionStatus({ entry, connection }: Presentation) {
  if (!entry.enabled) return "offline";
  switch (connection.phase) {
    case "connected":
      return "connected";
    case "connecting":
      return "loading";
    case "reconnecting":
      return connection.awaitingApproval ? "loading" : "offline";
    case "unsupported":
      return "incompatible";
    default:
      return "offline";
  }
}

const isPoolError = Schema.is(AccountPoolError);

function failureReason(cause: Cause.Cause<unknown>) {
  const failure = Cause.squash(cause);
  return isPoolError(failure) ? failure.reason : "failed";
}

/**
 * Resubscribes and returns the next value sent. A live subscription stays `waiting` while open, so
 * `awaitAtomResult` never settles on one.
 */
export const readSubscriptionAgain = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* AtomRegistry.mount(registry, atom);
      const before = registry.get(atom);
      const since = AsyncResult.isSuccess(before) ? before.timestamp : 0;
      registry.refresh(atom);
      const next = yield* AtomRegistry.toStream(registry, atom).pipe(
        Stream.filter(
          (result): result is AsyncResult.Success<A, E> =>
            AsyncResult.isSuccess(result) && result.timestamp > since,
        ),
        Stream.runHead,
      );
      return Option.getOrThrow(next).value;
    }),
  );

export function createAccountPoolAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  presentations: Atom.Atom<ReadonlyMap<EnvironmentId, Presentation>>,
  accountSnapshot: (environmentId: EnvironmentId) => Atom.Atom<unknown>,
) {
  const subscription = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:account-pools",
    tag: WS_METHODS.accountsPoolsSubscribe,
    idleTtlMs: 0,
  });
  const snapshot = (environmentId: EnvironmentId) => subscription({ environmentId, input: {} });
  const scheduler = createAtomCommandScheduler();
  const command = <Tag extends Extract<EnvironmentUnaryRpcTag, `accounts.pools${string}`>>(
    tag: Tag,
  ) =>
    createEnvironmentRpcCommand(runtime, {
      label: `environment-data:${tag}`,
      tag,
      scheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    });
  const sessions = createEnvironmentSessionAtoms(runtime);
  const merge = command(WS_METHODS.accountsPoolsMerge);
  const save = command(WS_METHODS.accountsPoolsEdit);
  const failures = Atom.make<ReadonlyMap<EnvironmentId, { book: AccountPoolBook; reason: Reason }>>(
    new Map(),
  );
  const planAtom = Atom.make((get) => {
    const machines: AccountPoolMachine[] = [];
    const environments = get(presentations);
    const hasAlternative = [...environments.values()].some((value) => {
      const status = connectionStatus(value);
      return (
        status === "connected" ||
        (status === "loading" &&
          value.serverConfig?.environment.alwaysOn !== false &&
          !value.connection.awaitingApproval)
      );
    });
    for (const [environmentId, value] of environments) {
      const status = connectionStatus(value);
      if (status !== "connected") {
        const expectedOffline =
          status === "loading" &&
          hasAlternative &&
          value.serverConfig?.environment.alwaysOn === false &&
          !value.connection.awaitingApproval;
        machines.push({ environmentId, snapshot: expectedOffline ? "offline" : status });
        continue;
      }
      const result = get(snapshot(environmentId));
      if (AsyncResult.isInitial(result)) {
        machines.push({ environmentId, snapshot: "loading" });
      } else if (AsyncResult.isFailure(result)) {
        const older = result.cause.reasons.some(
          (reason) =>
            reason._tag === "Die" &&
            String(reason.defect).includes(
              `Unknown request tag: ${WS_METHODS.accountsPoolsSubscribe}`,
            ),
        );
        machines.push(
          older
            ? { environmentId, snapshot: "olderVersion" }
            : { environmentId, snapshot: "failed", failure: failureReason(result.cause) },
        );
      } else {
        const value = result.value;
        if (value.state === "ready") {
          const session = get(sessions.sessionStateAtom(environmentId));
          if (session._tag !== "Success") {
            machines.push({
              environmentId,
              snapshot: session._tag === "Initial" ? "loading" : "failed",
            });
            continue;
          }
        }
        machines.push({
          environmentId,
          snapshot:
            value.state === "ready" && !get(save.permissionAtom(environmentId))
              ? { ...value, state: "readOnly" }
              : value,
        });
      }
    }
    const previous = Option.getOrUndefined(get.self<ReturnType<typeof syncPoolBooks>>());
    return syncPoolBooks(
      machines.map((machine) => {
        const before = previous?.machines.find(
          (row) => row.environmentId === machine.environmentId,
        );
        const lastBook = before && machinePoolBook(before);
        return lastBook ? { ...machine, lastBook } : machine;
      }),
    );
  });
  const fleetAtom = Atom.make((get) => {
    const plan = get(planAtom);
    const errors = get(failures);
    const notUpdated = [...plan.notUpdated];
    for (const environmentId of plan.targets) {
      const failure = errors.get(environmentId);
      if (failure && Equal.equals(failure.book, plan.book))
        notUpdated.push({ environmentId, reason: failure.reason });
    }
    return { ...plan, notUpdated };
  });

  const sync = Effect.fn("accountPools.sync")(function* (registry: AtomRegistry.AtomRegistry) {
    const sent = new Map<EnvironmentId, AccountPoolBook>();
    const scope = yield* Effect.scope;
    yield* AtomRegistry.toStream(registry, fleetAtom).pipe(
      Stream.runForEach(({ machines, book, targets }) =>
        Effect.gen(function* () {
          for (const id of sent.keys()) {
            const value = machines.find((machine) => machine.environmentId === id)?.snapshot;
            if (!value || typeof value === "string" || value.state !== "ready") sent.delete(id);
          }
          if (book === null) return;
          for (const environmentId of targets) {
            if (Equal.equals(sent.get(environmentId), book)) continue;
            sent.set(environmentId, book);
            yield* merge.run(registry, { environmentId, input: { book } }).pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => {
                  if (sent.get(environmentId) !== book || Cause.hasInterruptsOnly(cause)) return;
                  const reason = isAtomCommandOutcomeUnknown(AsyncResult.failure(cause))
                    ? "unknown"
                    : failureReason(cause);
                  registry.update(failures, (old) =>
                    new Map(old).set(environmentId, { book, reason }),
                  );
                }),
              ),
              Effect.forkIn(scope),
            );
          }
        }),
      ),
    );
  });

  const edit = Effect.fn("accountPools.edit")(function* (
    registry: AtomRegistry.AtomRegistry,
    edit: AccountPoolEdit,
  ) {
    const { machines, book, notUpdated, targets, state } = registry.get(fleetAtom);
    const available = machines.filter(
      ({ environmentId }) => !notUpdated.some((row) => row.environmentId === environmentId),
    );
    const environmentId = (
      available.find((machine) => !targets.includes(machine.environmentId)) ?? available[0]
    )?.environmentId;
    if (!environmentId)
      return {
        _tag: state === "loading" ? "loading" : "failed",
        reason: notUpdated[0]?.reason ?? "unknown",
        book,
      } as const;
    return yield* save.run(registry, { environmentId, input: { edit } }).pipe(
      Effect.matchCause({
        onSuccess: () => ({ _tag: "saved", environmentId }) as const,
        onFailure: (cause) => {
          const confirmed = registry.get(fleetAtom).book ?? book;
          return isAtomCommandOutcomeUnknown(AsyncResult.failure(cause))
            ? ({
                _tag: "unknown",
                reason: "editOutcomeUnknown",
                book: confirmed,
                environmentId,
              } as const)
            : ({
                _tag: "failed",
                reason: failureReason(cause),
                book: confirmed,
                environmentId,
              } as const);
        },
      }),
    );
  });

  function refresh(registry: AtomRegistry.AtomRegistry) {
    for (const [id, { entry, connection }] of registry.get(presentations)) {
      if (!entry.enabled || connection.phase !== "connected") continue;
      registry.refresh(snapshot(id));
      registry.refresh(accountSnapshot(id));
    }
  }

  return {
    snapshot,
    fleetAtom,
    sync,
    edit,
    save,
    refresh,
    permissionAtom: save.permissionAtom,
    undoConversion: command(WS_METHODS.accountsPoolsUndoConversion),
    convertAgain: command(WS_METHODS.accountsPoolsConvertAgain),
    dismissNotice: command(WS_METHODS.accountsPoolsDismissNotice),
  };
}
