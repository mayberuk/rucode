import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveChief, type ResolvedChief } from "@t3tools/client-runtime/state/chief/resolve";
import {
  atomCommandFailureMessage,
  environmentConnectionAtom,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ChiefSnapshot, EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { ConciergeBellIcon, ServerOffIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { isElectron } from "../../env";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { chiefSnapshotAtomFamily, createChief, updateChief } from "../../rpc/chief";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { environmentSummaries } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { ThreadRouteView } from "../ThreadRouteView";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ChiefSetup } from "./ChiefSetup";

interface ChiefPageState {
  readonly loading: boolean;
  readonly chief: ResolvedChief | null;
  readonly snapshot: ChiefSnapshot | null;
  /** The server a set-up goes to: the primary one, else a connected one. */
  readonly target: EnvironmentId | null;
  /** Why the target's snapshot can't be read, or null when it was read. */
  readonly failure: {
    readonly cause: Cause.Cause<unknown> | null;
    readonly detail: string | null;
  } | null;
}

const chiefPageAtom = Atom.make((get): ChiefPageState => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const environmentIds = get(environmentSummaries.environmentIdsAtom).filter(
    (environmentId) => catalog.entries.get(environmentId)?.enabled !== false,
  );
  let pending = !catalog.isReady && environmentIds.length === 0;
  const servers = environmentIds.map((environmentId) => {
    const connection = get(environmentConnectionAtom(connectionAtomRuntime, environmentId));
    const state = Option.getOrNull(AsyncResult.value(connection))?.[0];
    const result = get(chiefSnapshotAtomFamily({ environmentId, input: {} }));
    const snapshot = Option.getOrNull(AsyncResult.value(result));
    const onItsWay =
      state === undefined ||
      state.phase === "available" ||
      state.phase === "connecting" ||
      state.phase === "connected";
    if (snapshot === null && result._tag !== "Failure" && onItsWay) pending = true;
    return {
      environmentId,
      connected: state?.phase === "connected",
      snapshot,
      result,
      lastFailure: state?.lastFailure?.message ?? null,
    };
  });
  const primary = get(primaryEnvironmentIdAtom);
  const chief = resolveChief({ primary, servers });
  const target =
    servers.find((server) => server.environmentId === primary) ??
    servers.find((server) => server.connected) ??
    servers[0];
  return {
    loading: chief === null && pending,
    chief,
    snapshot:
      servers.find((server) => server.environmentId === chief?.environmentId)?.snapshot ?? null,
    target: target?.environmentId ?? null,
    failure:
      target?.result._tag === "Failure"
        ? { cause: target.result.cause, detail: null }
        : target?.snapshot
          ? null
          : { cause: null, detail: target?.lastFailure ?? null },
  };
}).pipe(Atom.withLabel("web-chief-page"));

function ChiefPageFrame({ children }: { children: ReactNode }) {
  const gt = useGT();
  return (
    <SidebarInset className="h-svh min-h-0 overflow-hidden md:h-dvh">
      <WorkspacePageHeader electron={isElectron}>
        <ConciergeBellIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <h2 className="truncate text-sm font-medium">{gt`Chief`}</h2>
      </WorkspacePageHeader>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-4 overflow-y-auto p-6 scrollbar-gutter-both">
        {children}
      </div>
    </SidebarInset>
  );
}

function Placeholder() {
  const gt = useGT();
  return (
    <div role="status" aria-label={gt`Loading`} className="flex w-full max-w-md flex-col gap-3">
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-4 w-1/2" />
      <Skeleton className="h-4 w-2/3" />
    </div>
  );
}

function LoadFailed({
  environmentId,
  failure,
}: {
  environmentId: EnvironmentId | null;
  failure: NonNullable<ChiefPageState["failure"]>;
}) {
  const gt = useGT();
  const m = useMessages();
  const retryConnection = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const reason = failure.cause
    ? formatEnvironmentQueryError(failure.cause, m)
    : (failure.detail ?? gt`This server is offline`);
  return (
    <>
      <ServerOffIcon aria-hidden className="size-6 text-muted-foreground" />
      <p role="alert" className="max-w-md wrap-anywhere text-center text-sm">
        {reason}
      </p>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          if (environmentId === null) return;
          appAtomRegistry.refresh(chiefSnapshotAtomFamily({ environmentId, input: {} }));
          if (failure.cause === null) void retryConnection(environmentId);
        }}
      >
        {gt`Try again`}
      </Button>
    </>
  );
}

function Setup({ environmentId }: { environmentId: EnvironmentId }) {
  const providers = useEnvironmentProvidersIgnoringCheckedAt().get(environmentId);
  const create = useAtomCommand(createChief, { reportFailure: false });
  if (providers === undefined) return <Placeholder />;
  return (
    <ChiefSetup
      providers={deriveProviderInstanceEntries(providers)
        .filter(
          (entry) =>
            entry.enabled && entry.installed && entry.isAvailable && entry.models.length > 0,
        )
        .map((entry) => ({
          id: entry.instanceId,
          name: entry.displayName,
          // The server can hold only Claude to the look-up limit for every tool.
          enforcesLimits: entry.driverKind === "claudeAgent",
          models: entry.models.map((model) => ({ slug: model.slug, name: model.name })),
        }))}
      onCreate={async ({ providerInstanceId, model }) => {
        const result = await create({
          environmentId,
          input: { providerInstanceId: providerInstanceId as never, model },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      }}
    />
  );
}

function SwitchedOff({
  chief,
  snapshot,
}: {
  chief: ResolvedChief;
  snapshot: ChiefSnapshot | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const update = useAtomCommand(updateChief, { reportFailure: false });
  const [press, setPress] = useState<{
    readonly snapshot: ChiefSnapshot | null;
    readonly failure: string | null;
  } | null>(null);
  // A lost reply says nothing about the switch, so the press stands until a newer snapshot does.
  const pending = press !== null && press.failure === null && press.snapshot === snapshot;
  const switchOn = async () => {
    const { environmentId } = chief;
    setPress({ snapshot, failure: null });
    const result = await update({ environmentId, input: { on: true } });
    if (result._tag !== "Failure") return;
    if (isAtomCommandOutcomeUnknown(result)) {
      appAtomRegistry.refresh(chiefSnapshotAtomFamily({ environmentId, input: {} }));
      return;
    }
    setPress({ snapshot, failure: atomCommandFailureMessage(result, m) });
  };
  return (
    <>
      <ConciergeBellIcon aria-hidden className="size-6 text-muted-foreground" />
      <h1 className="text-lg font-semibold">{gt`Switched off`}</h1>
      {press?.failure ? (
        <p
          role="alert"
          className="max-w-md wrap-anywhere text-center text-sm text-destructive-foreground"
        >
          {press.failure}
        </p>
      ) : null}
      <Button disabled={pending || !chief.connected} onClick={() => void switchOn()}>
        {gt`Switch on`}
      </Button>
    </>
  );
}

export function ChiefPage() {
  const { loading, chief, snapshot, target, failure } = useAtomValue(chiefPageAtom);
  if (chief !== null && chief.profile.on) {
    return (
      <ThreadRouteView
        target={{ kind: "server", threadRef: scopeThreadRef(chief.environmentId, chief.threadId) }}
      />
    );
  }
  return (
    <ChiefPageFrame>
      {chief !== null ? (
        <SwitchedOff chief={chief} snapshot={snapshot} />
      ) : loading ? (
        <Placeholder />
      ) : failure !== null || target === null ? (
        <LoadFailed environmentId={target} failure={failure ?? { cause: null, detail: null }} />
      ) : (
        <Setup environmentId={target} />
      )}
    </ChiefPageFrame>
  );
}
