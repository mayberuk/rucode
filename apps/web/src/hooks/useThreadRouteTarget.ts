import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, type ScopedThreadRef, type ThreadId } from "@t3tools/contracts";
import { useMatches, type AnyRouter } from "@tanstack/react-router";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { coordinatorSnapshotAtomFamily } from "../rpc/coordinator";
import {
  resolveActiveThreadRouteRef,
  resolveCoordinatorThreadId,
  resolveThreadRouteTarget,
  type ThreadRouteTarget,
} from "../threadRoutes";

function selectThreadRouteMatch(matches: AnyRouter["state"]["matches"]) {
  const match = matches.at(-1);
  const params: Parameters<typeof resolveThreadRouteTarget>[0] = match?.params ?? {};
  const { environmentId, threadId, draftId } = params;
  return { routeId: match?.routeId, params: { environmentId, threadId, draftId } };
}

const noCoordinatorThreadIdAtom = Atom.make<ThreadId | null>(null);
const coordinatorThreadIdAtomFamily = Atom.family((environmentId: EnvironmentId) => {
  const snapshotAtom = coordinatorSnapshotAtomFamily({ environmentId, input: {} });
  return Atom.make((get) => {
    const snapshot = get(snapshotAtom);
    return AsyncResult.isSuccess(snapshot) ? resolveCoordinatorThreadId(snapshot.value) : null;
  });
});

function coordinatorRouteThreadIdAtom({
  routeId,
  params: { environmentId },
}: ReturnType<typeof selectThreadRouteMatch>) {
  return routeId === "/_chat/coordinator/$environmentId" && environmentId
    ? coordinatorThreadIdAtomFamily(EnvironmentId.make(environmentId))
    : null;
}

function resolveMatchedThreadRouteTarget(
  params: ReturnType<typeof selectThreadRouteMatch>["params"],
  coordinatorThreadId: ThreadId | null,
) {
  return resolveThreadRouteTarget({
    ...params,
    threadId: params.threadId ?? coordinatorThreadId ?? undefined,
  });
}

export function readThreadRouteTarget(
  router: AnyRouter,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): ThreadRouteTarget | null {
  const match = selectThreadRouteMatch(router.state.matches);
  const atom = coordinatorRouteThreadIdAtom(match);
  return resolveMatchedThreadRouteTarget(match.params, atom ? registry.get(atom) : null);
}

export function readThreadRouteRef(
  router: AnyRouter,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): ScopedThreadRef | null {
  return resolveActiveThreadRouteRef(readThreadRouteTarget(router, registry), null);
}

export function subscribeThreadRouteTarget(
  router: AnyRouter,
  listener: () => void,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): () => void {
  let atom: ReturnType<typeof coordinatorRouteThreadIdAtom> = null;
  let unsubscribeAtom: (() => void) | undefined;
  const watchCoordinator = () => {
    const next = coordinatorRouteThreadIdAtom(selectThreadRouteMatch(router.state.matches));
    if (atom === next) return;
    unsubscribeAtom?.();
    atom = next;
    unsubscribeAtom = undefined;
    if (atom) {
      // A non-immediate subscription needs the first read to establish atom dependencies.
      registry.get(atom);
      unsubscribeAtom = registry.subscribe(atom, listener);
    }
  };
  watchCoordinator();
  const unsubscribeRoute = router.subscribe("onResolved", () => {
    watchCoordinator();
    listener();
  });
  return () => {
    unsubscribeRoute();
    unsubscribeAtom?.();
  };
}

export function useThreadRouteTarget(): ThreadRouteTarget | null {
  const match = useMatches({ select: selectThreadRouteMatch, structuralSharing: true });
  const atom = coordinatorRouteThreadIdAtom(match);
  const coordinatorThreadId = useAtomValue(atom ?? noCoordinatorThreadIdAtom);
  return resolveMatchedThreadRouteTarget(match.params, coordinatorThreadId);
}

export function useThreadRouteRef(): ScopedThreadRef | null {
  return resolveActiveThreadRouteRef(useThreadRouteTarget(), null);
}
