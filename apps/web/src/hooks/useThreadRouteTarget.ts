import { useAtomValue } from "@effect/atom-react";
import { resolveChief } from "@t3tools/client-runtime/state/chief/resolve";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMatches, type AnyRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { chiefSnapshotAtomFamily } from "../rpc/chief";
import { coordinatorSnapshotAtomFamily } from "../rpc/coordinator";
import { environmentSummaries } from "../state/presentation";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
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

type RouteThread = { environmentId?: EnvironmentId; threadId: ThreadId } | null;

const noRouteThreadAtom = Atom.make<RouteThread>(null);
const coordinatorRouteThreadAtomFamily = Atom.family((environmentId: EnvironmentId) => {
  const snapshotAtom = coordinatorSnapshotAtomFamily({ environmentId, input: {} });
  return Atom.make((get): RouteThread => {
    const snapshot = get(snapshotAtom);
    const threadId = AsyncResult.isSuccess(snapshot)
      ? resolveCoordinatorThreadId(snapshot.value)
      : null;
    return threadId === null ? null : { threadId };
  });
});

/** Every enabled server as Chief's page reads it, and the Chief among them. */
export const chiefServersAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const servers = get(environmentSummaries.environmentIdsAtom)
    .filter((environmentId) => catalog.entries.get(environmentId)?.enabled !== false)
    .map((environmentId) => {
      const connection = get(environmentConnectionAtom(connectionAtomRuntime, environmentId));
      const state = Option.getOrNull(AsyncResult.value(connection))?.[0];
      const result = get(chiefSnapshotAtomFamily({ environmentId, input: {} }));
      return {
        environmentId,
        label: catalog.entries.get(environmentId)?.target.label ?? environmentId,
        connected: state?.phase === "connected",
        state,
        result,
        snapshot: Option.getOrNull(AsyncResult.value(result)),
      };
    });
  const primary = get(primaryEnvironmentIdAtom);
  return {
    catalogReady: catalog.isReady,
    primary,
    servers,
    chief: resolveChief({ primary, servers }),
  };
}).pipe(Atom.withLabel("web-chief-servers"));

const chiefRouteThreadAtom = Atom.make((get): RouteThread => {
  const { chief } = get(chiefServersAtom);
  return chief?.profile.on === true
    ? { environmentId: chief.environmentId, threadId: chief.threadId }
    : null;
});

/** For the routes whose thread comes from a server's state rather than from the URL. */
function routeThreadAtom({
  routeId,
  params: { environmentId },
}: ReturnType<typeof selectThreadRouteMatch>) {
  if (routeId === "/_chat/chief") return chiefRouteThreadAtom;
  return routeId === "/_chat/coordinator/$environmentId" && environmentId
    ? coordinatorRouteThreadAtomFamily(EnvironmentId.make(environmentId))
    : null;
}

function resolveMatchedThreadRouteTarget(
  params: ReturnType<typeof selectThreadRouteMatch>["params"],
  routeThread: RouteThread,
) {
  return resolveThreadRouteTarget({ ...params, ...routeThread });
}

export function readThreadRouteTarget(
  router: AnyRouter,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): ThreadRouteTarget | null {
  const match = selectThreadRouteMatch(router.state.matches);
  const atom = routeThreadAtom(match);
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
  let atom: ReturnType<typeof routeThreadAtom> = null;
  let unsubscribeAtom: (() => void) | undefined;
  const watchRouteThread = () => {
    const next = routeThreadAtom(selectThreadRouteMatch(router.state.matches));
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
  watchRouteThread();
  const unsubscribeRoute = router.subscribe("onResolved", () => {
    watchRouteThread();
    listener();
  });
  return () => {
    unsubscribeRoute();
    unsubscribeAtom?.();
  };
}

export function useThreadRouteTarget(): ThreadRouteTarget | null {
  const match = useMatches({ select: selectThreadRouteMatch, structuralSharing: true });
  const routeThread = useAtomValue(routeThreadAtom(match) ?? noRouteThreadAtom);
  return resolveMatchedThreadRouteTarget(match.params, routeThread);
}

export function useThreadRouteRef(): ScopedThreadRef | null {
  return resolveActiveThreadRouteRef(useThreadRouteTarget(), null);
}
