import { useAtomValue } from "@effect/atom-react";
import type { ResolvedChief } from "@t3tools/client-runtime/state/chief/resolve";
import {
  atomCommandFailureMessage,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { environmentPoolBook } from "@t3tools/client-runtime/state/accountPools";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefSnapshot } from "@t3tools/contracts/chief";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import { ConciergeBellIcon, ServerOffIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { isElectron } from "../../env";
import { chiefServersAtom } from "../../hooks/useThreadRouteTarget";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { chiefSnapshotAtomFamily, createChief, updateChief } from "../../rpc/chief";
import { accountPools } from "../../state/accountPools";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCoordinatorFeed, useCoordinatorThreadIds } from "../coordinator/useCoordinator";
import { sidebarProfilesAtom } from "../sidebar/profiles/useSidebarProfiles";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ChiefQuestionsWaiting } from "./ChiefQuestionsWaiting";
import { ChatsFailed, ChiefSetup, ChiefSetupOn } from "./ChiefSetup";
import { setupAccounts, setupMachines, type SetupMachine } from "./chiefSetup.logic";
import { awaitsChiefSnapshot } from "./useChief";
import { useChiefChats } from "./useChiefChats";
import { useMachineOwner } from "./useMachineOwner";

interface UnreadServer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly cause: Cause.Cause<unknown> | null;
  readonly detail: string | null;
}

interface ChiefPageState {
  readonly loading: boolean;
  readonly chief: ResolvedChief | null;
  readonly snapshot: ChiefSnapshot | null;
  /** The connected servers a set-up can go to, once each has been read. */
  readonly setupOn: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  /** Servers that may hold Chief: no snapshot, and none on its way. */
  readonly unread: ReadonlyArray<UnreadServer>;
  readonly serverCount: number;
}

const chiefPageAtom = Atom.make((get): ChiefPageState => {
  const { catalogReady, servers, chief } = get(chiefServersAtom);
  const unread: UnreadServer[] = [];
  let pending = !catalogReady && servers.length === 0;
  for (const { environmentId, label, state, result, snapshot } of servers) {
    if (snapshot !== null) continue;
    if (awaitsChiefSnapshot(state, result)) pending = true;
    else {
      unread.push({
        environmentId,
        label,
        cause: result._tag === "Failure" ? result.cause : null,
        detail: state?.lastFailure?.message ?? null,
      });
    }
  }
  return {
    loading: chief === null && pending,
    chief,
    snapshot:
      servers.find((server) => server.environmentId === chief?.environmentId)?.snapshot ?? null,
    setupOn: servers.filter(({ connected, snapshot }) => connected && snapshot !== null),
    unread,
    serverCount: servers.length,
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

function LoadFailed({ server, named }: { server: UnreadServer | null; named: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const retryConnection = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const reason = server?.cause
    ? formatEnvironmentQueryError(server.cause, m)
    : (server?.detail ?? gt`This server is offline`);
  return (
    <>
      <ServerOffIcon aria-hidden className="size-6 text-muted-foreground" />
      <p role="alert" className="max-w-md wrap-anywhere text-center text-sm">
        {named && server ? <span className="block font-medium">{server.label}</span> : null}
        <span className="block">{reason}</span>
      </p>
      {server ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            const { environmentId, cause } = server;
            appAtomRegistry.refresh(chiefSnapshotAtomFamily({ environmentId, input: {} }));
            if (cause === null) void retryConnection(environmentId);
          }}
        >
          {gt`Try again`}
        </Button>
      ) : null}
    </>
  );
}

function SetupOn({
  environmentId,
  workspace,
  onBusy,
}: SetupMachine & { onBusy: (busy: boolean) => void }) {
  const feed = useCoordinatorFeed(environmentId);
  const providers = useEnvironmentProvidersIgnoringCheckedAt().get(environmentId);
  const create = useAtomCommand(createChief, { reportFailure: false });
  const adopt = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const chats = useChiefChats(environmentId, providers, workspace);
  const pools = useAtomValue(accountPools.fleetAtom);
  const owner = useMachineOwner(environmentId, workspace);
  if (feed.kind === "failed") return <ChatsFailed detail={feed.detail} retry={feed.retry} />;
  if (providers === undefined || chats === null) return <Placeholder />;
  return (
    <ChiefSetupOn
      onBusy={onBusy}
      chats={chats}
      accounts={setupAccounts(
        environmentPoolBook(pools, environmentId),
        environmentId,
        owner,
        deriveProviderInstanceEntries(providers),
      )}
      onAdopt={async (chatId) => {
        const result = await adopt({
          environmentId,
          input: { patch: { chiefThreadId: ThreadId.make(chatId) } },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      }}
      onCreate={async ({ providerInstanceId, model }) => {
        const result = await create({
          environmentId,
          input: { providerInstanceId: ProviderInstanceId.make(providerInstanceId), model },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      }}
    />
  );
}

function Setup({ servers }: { servers: ChiefPageState["setupOn"] }) {
  const { environments } = useEnvironments();
  const coordinators = useCoordinatorThreadIds();
  const workspaces = useAtomValue(sidebarProfilesAtom);
  const [pickedId, setPickedId] = useState<EnvironmentId | null>(null);
  const [busy, setBusy] = useState(false);
  const machines = setupMachines(
    servers.map(({ environmentId, label }) => ({
      environmentId,
      label,
      kind: resolveEnvironmentMachineKind(
        environments.find((entry) => entry.environmentId === environmentId)?.serverConfig ?? null,
      ),
      hasCoordinator: coordinators.has(environmentId),
    })),
    workspaces,
  );
  const machine =
    machines.find(({ environmentId }) => environmentId === pickedId) ??
    machines.find(({ suggested }) => suggested);
  if (machine === undefined) return null;
  return (
    <ChiefSetup
      machines={machines}
      machineId={machine.environmentId}
      onMachine={setPickedId}
      busy={busy}
    >
      {/* Once anything here is touched, a late suggestion must not switch the machine under it. */}
      <div
        className="contents"
        onPointerDownCapture={() => setPickedId(machine.environmentId)}
        onKeyDownCapture={() => setPickedId(machine.environmentId)}
      >
        <SetupOn key={machine.environmentId} {...machine} onBusy={setBusy} />
      </div>
    </ChiefSetup>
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
  const { environmentId } = chief;
  const snapshotAtom = chiefSnapshotAtomFamily({ environmentId, input: {} });
  const result = useAtomValue(snapshotAtom);
  const update = useAtomCommand(updateChief, { reportFailure: false });
  const [press, setPress] = useState<{
    readonly snapshot: ChiefSnapshot | null;
    readonly failure: string | null;
    readonly replyLost: boolean;
  } | null>(null);
  // A lost reply says nothing about the switch, so the press stands until a newer snapshot does,
  // or until asking for one fails.
  const unanswered = press !== null && press.failure === null && press.snapshot === snapshot;
  const askFailed =
    unanswered && press.replyLost && result._tag === "Failure" && !result.waiting
      ? formatEnvironmentQueryError(result.cause, m)
      : null;
  const failure = press?.failure ?? askFailed;
  const switchOn = async () => {
    setPress({ snapshot, failure: null, replyLost: false });
    const outcome = await update({ environmentId, input: { on: true } });
    if (outcome._tag !== "Failure") return;
    if (isAtomCommandOutcomeUnknown(outcome)) {
      appAtomRegistry.refresh(snapshotAtom);
      setPress({ snapshot, failure: null, replyLost: true });
      return;
    }
    setPress({ snapshot, failure: atomCommandFailureMessage(outcome, m), replyLost: false });
  };
  return (
    <>
      <ConciergeBellIcon aria-hidden className="size-6 text-muted-foreground" />
      <h1 className="text-lg font-semibold">{gt`Switched off`}</h1>
      <ChiefQuestionsWaiting />
      {failure ? (
        <p
          role="alert"
          className="max-w-md wrap-anywhere text-center text-sm text-destructive-foreground"
        >
          {failure}
        </p>
      ) : null}
      {askFailed ? (
        <Button size="sm" variant="outline" onClick={() => appAtomRegistry.refresh(snapshotAtom)}>
          {gt`Try again`}
        </Button>
      ) : null}
      <Button
        disabled={(unanswered && askFailed === null) || !chief.connected}
        onClick={() => void switchOn()}
      >
        {gt`Switch on`}
      </Button>
    </>
  );
}

export function ChiefPage() {
  const gt = useGT();
  const { loading, chief, snapshot, setupOn, unread, serverCount } = useAtomValue(chiefPageAtom);
  return (
    <ChiefPageFrame>
      {chief !== null && !chief.profile.on ? (
        <SwitchedOff chief={chief} snapshot={snapshot} />
      ) : chief !== null || loading ? (
        // Chief's chat is the route's own thread, so the chat layout shows it instead of this page.
        <Placeholder />
      ) : serverCount === 0 ? (
        <LoadFailed server={null} named={false} />
      ) : (
        <>
          {unread.map((server) => (
            <LoadFailed key={server.environmentId} server={server} named={serverCount > 1} />
          ))}
          {setupOn.length === 0 ? null : (
            <>
              {unread.length > 0 ? (
                <p className="max-w-md text-center text-sm text-muted-foreground">
                  {gt`Setting up here could make a second Chief.`}
                </p>
              ) : null}
              <Setup servers={setupOn} />
            </>
          )}
        </>
      )}
    </ChiefPageFrame>
  );
}
