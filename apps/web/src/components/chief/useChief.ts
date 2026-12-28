import { useAtomValue } from "@effect/atom-react";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import { resolveChief, type ResolvedChief } from "@t3tools/client-runtime/state/chief/resolve";
import type { ChiefRow } from "@t3tools/client-runtime/state/chief/view";
import type { ChiefSnapshot } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { chiefSnapshotAtomFamily } from "../../rpc/chief";
import { environmentSummaries } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useCoordinatorHomes } from "../coordinator/useCoordinator";
import { useQuestionInbox } from "../needsYou/useQuestionInbox";
import { useChiefWork } from "./useChiefWork";

interface ChiefState {
  readonly loading: boolean;
  readonly chief: ResolvedChief | null;
  readonly snapshot: ChiefSnapshot | null;
  /** When contact with Chief's server ended, in epoch milliseconds. */
  readonly lostSince: number | null;
}

// Kept alive so an offline server's last snapshot outlives a closed sidebar.
const chiefStateAtom = Atom.make((get): ChiefState => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const environmentIds = get(environmentSummaries.environmentIdsAtom).filter(
    (environmentId) => catalog.entries.get(environmentId)?.enabled !== false,
  );
  let pending = !catalog.isReady && environmentIds.length === 0;
  const lostAt = new Map<string, number>();
  const servers = environmentIds.map((environmentId) => {
    const connection = get(environmentConnectionAtom(connectionAtomRuntime, environmentId));
    const phase = Option.getOrNull(AsyncResult.value(connection))?.[0].phase;
    const result = get(chiefSnapshotAtomFamily({ environmentId, input: {} }));
    const snapshot = Option.getOrNull(AsyncResult.value(result));
    const onItsWay =
      phase === undefined ||
      phase === "available" ||
      phase === "connecting" ||
      phase === "connected";
    if (snapshot === null && result._tag !== "Failure" && onItsWay) pending = true;
    if (connection._tag === "Success") lostAt.set(environmentId, connection.timestamp);
    return { environmentId, connected: phase === "connected", snapshot };
  });
  const chief = resolveChief({ primary: get(primaryEnvironmentIdAtom), servers });
  const previous = Option.getOrNull(get.self<ChiefState>());
  return {
    loading: chief === null && pending,
    chief,
    snapshot:
      servers.find(({ environmentId }) => environmentId === chief?.environmentId)?.snapshot ?? null,
    lostSince:
      chief === null || chief.connected
        ? null
        : ((previous?.chief?.environmentId === chief.environmentId ? previous.lostSince : null) ??
          lostAt.get(chief.environmentId) ??
          null),
  };
}).pipe(Atom.keepAlive, Atom.withLabel("web-chief-state"));

/** Whether Chief is set up and switched on. Changes far less often than `useChief`'s row. */
export function useChiefOn(): boolean {
  return useAtomValue(chiefStateAtom, ({ chief }) => chief?.profile.on === true);
}

export function useChiefLostSince(): number | null {
  return useAtomValue(chiefStateAtom, ({ lostSince }) => lostSince);
}

export function useChief():
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly chief: ResolvedChief | null;
      readonly snapshot: ChiefSnapshot | null;
      readonly row: ChiefRow;
    } {
  const { loading, chief, snapshot } = useAtomValue(chiefStateAtom);
  const homes = useCoordinatorHomes();
  const { view } = useQuestionInbox();
  const { row } = useChiefWork(
    homes.map(({ environmentId, feed }) => ({
      workspaceId: environmentId,
      environmentId,
      snapshot: feed.kind === "live" || feed.kind === "lost" ? feed.snapshot : null,
    })),
    { chief, cards: snapshot?.cards ?? [], ready: view.ready },
  );
  return loading ? { status: "loading" } : { status: "ready", chief, snapshot, row };
}
