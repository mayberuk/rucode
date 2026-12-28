import { useAtomValue } from "@effect/atom-react";
import type { ResolvedChief } from "@t3tools/client-runtime/state/chief/resolve";
import {
  atomCommandFailureMessage,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import { environmentPoolBook } from "@t3tools/client-runtime/state/accountPools";
import {
  AuthSettingsWriteScope,
  type ChiefSnapshot,
  type EnvironmentId,
  ProviderInstanceId,
  resolveEnvironmentMachineKind,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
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
import { useQuietThreadShells } from "../../state/entities";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { isClaudeThread } from "../cliSession.logic";
import { useCoordinatorFeed, useCoordinatorThreadIds } from "../coordinator/useCoordinator";
import { canBecomeChief, coordinatorMenuState, isTopLevelThread } from "../threadActionMenu.logic";
import { sidebarProfilesAtom } from "../sidebar/profiles/useSidebarProfiles";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ChiefQuestionsWaiting } from "./ChiefQuestionsWaiting";
import { ChiefSetup, ChiefSetupOn } from "./ChiefSetup";
import {
  isActingChief,
  setupAccounts,
  setupChats,
  setupMachines,
  type SetupMachine,
} from "./chiefSetup.logic";
import { awaitsChiefSnapshot } from "./useChief";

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

/** The chats set-up offers to make Chief, newest first. Null while that is not known yet. */
function useChiefChats(
  environmentId: EnvironmentId,
  providers: ReadonlyArray<ServerProvider> | undefined,
) {
  const threads = useQuietThreadShells();
  const feed = useCoordinatorFeed(environmentId);
  const coordinatorThreadId = useCoordinatorThreadIds().get(environmentId);
  const mayChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  if (providers === undefined) return null;
  if (!mayChange) return [];
  const claude = threads.filter(
    (thread) =>
      thread.environmentId === environmentId &&
      thread.archivedAt === null &&
      isClaudeThread(thread, providers),
  );
  // Offering a new chat before the coordinator is read would hide the chats there are.
  if (claude.length > 0 && feed.kind === "loading") return null;
  const open = claude.filter((thread) => {
    if (thread.id === coordinatorThreadId) return false;
    const overseen = coordinatorMenuState(feed, thread.id);
    return canBecomeChief(
      { isTopLevel: isTopLevelThread(thread.lineage), isClaude: true },
      // The server ends the oversight of a chat that becomes Chief.
      overseen && isActingChief({ name: thread.title })
        ? { ...overseen, isCoordinated: false }
        : overseen,
    );
  });
  return sortThreads(open, "updated_at").map(
    ({ id, title, modelSelection, accountPool, pinnedAt }) => ({
      id,
      name: title,
      model: modelSelection.model,
      instanceId: modelSelection.instanceId,
      poolId: accountPool?.poolId ?? null,
      pinned: pinnedAt !== null,
    }),
  );
}

function SetupOn({ environmentId, workspace }: SetupMachine) {
  const providers = useEnvironmentProvidersIgnoringCheckedAt().get(environmentId);
  const create = useAtomCommand(createChief, { reportFailure: false });
  const adopt = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const chats = useChiefChats(environmentId, providers);
  const pools = useAtomValue(accountPools.fleetAtom);
  const read = pools.machines.find((row) => row.environmentId === environmentId)?.snapshot;
  if (providers === undefined || chats === null || read === undefined || read === "loading") {
    return <Placeholder />;
  }
  const book = environmentPoolBook(pools, environmentId);
  return (
    <ChiefSetupOn
      chats={setupChats(chats, book, environmentId, workspace)}
      accounts={setupAccounts(
        book,
        environmentId,
        workspace,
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
    <ChiefSetup machines={machines} machineId={machine.environmentId} onMachine={setPickedId}>
      <SetupOn key={machine.environmentId} {...machine} />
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
