import { useAtomValue } from "@effect/atom-react";
import {
  presentConnectionState,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import { resolveChief, type ResolvedChief } from "@t3tools/client-runtime/state/chief/resolve";
import { type ChiefRow, chiefRow } from "@t3tools/client-runtime/state/chief/view";
import type { ChiefCard, ChiefSnapshot } from "@t3tools/contracts/chief";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useNowMinute } from "../../hooks/useNowMinute";
import { chiefSnapshotAtomFamily } from "../../rpc/chief";
import { useThreadShell } from "../../state/entities";
import { environmentSummaries } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useQuestionInbox } from "../needsYou/useQuestionInbox";

interface ChiefState {
  readonly loading: boolean;
  readonly chief: ResolvedChief | null;
  readonly snapshot: ChiefSnapshot | null;
  /** When contact with Chief's server ended, in epoch milliseconds. */
  readonly lostSince: number | null;
}

/** Whether a server's first snapshot may still come. Retries don't count, or the row would flicker. */
export function awaitsChiefSnapshot(
  connection: SupervisorConnectionState | undefined,
  result: AsyncResult.AsyncResult<ChiefSnapshot, unknown>,
): boolean {
  if (result._tag !== "Initial") return false;
  if (connection === undefined) return true;
  const { phase } = presentConnectionState(connection);
  return phase === "available" || phase === "connecting" || phase === "connected";
}

// Kept alive so an offline server's last snapshot outlives a closed sidebar.
export const chiefStateAtom = Atom.make((get): ChiefState => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const environmentIds = get(environmentSummaries.environmentIdsAtom).filter(
    (environmentId) => catalog.entries.get(environmentId)?.enabled !== false,
  );
  let pending = !catalog.isReady && environmentIds.length === 0;
  const lostAt = new Map<string, number>();
  const servers = environmentIds.map((environmentId) => {
    const connection = get(environmentConnectionAtom(connectionAtomRuntime, environmentId));
    const state = Option.getOrNull(AsyncResult.value(connection))?.[0];
    const result = get(chiefSnapshotAtomFamily({ environmentId, input: {} }));
    const snapshot = Option.getOrNull(AsyncResult.value(result));
    if (awaitsChiefSnapshot(state, result)) pending = true;
    if (connection._tag === "Success") lostAt.set(environmentId, connection.timestamp);
    return { environmentId, connected: state?.phase === "connected", snapshot };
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

/** Whether Chief is set up, on and reachable. While not, questions stay where they are without it. */
export function useChiefOn(): boolean {
  return useAtomValue(chiefStateAtom, ({ chief }) => chief?.profile.on === true && chief.connected);
}

export function useBirdsEyeOn(): boolean {
  return useAtomValue(
    chiefStateAtom,
    ({ chief }) => chief !== null && (chief.profile.birdsEye ?? true),
  );
}

/** Chief itself, while `useChiefOn` holds. */
export function useReachableChief(): ResolvedChief | null {
  return useAtomValue(chiefStateAtom, ({ chief }) =>
    chief?.profile.on === true && chief.connected ? chief : null,
  );
}

/** Chief's chat, whether or not Chief is on or reachable just now. */
export function useChiefThread(): ScopedThreadRef | null {
  const environmentId = useAtomValue(chiefStateAtom, ({ chief }) => chief?.environmentId ?? null);
  const threadId = useAtomValue(chiefStateAtom, ({ chief }) => chief?.threadId ?? null);
  return environmentId === null || threadId === null ? null : { environmentId, threadId };
}

const NO_CARDS: ReadonlyArray<ChiefCard> = [];

export function useSwitchedOffChiefCards(): ReadonlyArray<ChiefCard> {
  return useAtomValue(chiefStateAtom, ({ chief, snapshot }) =>
    chief?.profile.on === false && snapshot ? snapshot.cards : NO_CARDS,
  );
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
  const { view } = useQuestionInbox();
  const chat = useThreadShell(
    chief === null ? null : scopeThreadRef(chief.environmentId, chief.threadId),
  );
  const row = chiefRow({
    chat: chat?.source ?? null,
    chief,
    cards: snapshot?.cards ?? NO_CARDS,
    ready: view.ready,
    now: `${useNowMinute()}:00Z`,
  });
  return loading ? { status: "loading" } : { status: "ready", chief, snapshot, row };
}
