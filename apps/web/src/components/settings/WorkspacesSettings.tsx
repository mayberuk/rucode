import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveThreadProfiles,
  seedProfiles,
} from "@t3tools/client-runtime/state/sidebar-profiles/membership";
import { isServerConfigPending } from "@t3tools/client-runtime/state/shared-settings";
import type { SidebarProfile } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { cn, randomUUID } from "../../lib/utils";
import { useQuietThreadShells } from "../../state/entities";
import {
  type EnvironmentPresentation,
  usePrimaryEnvironment,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useCoordinatorHomes, useCoordinatorThreadIds } from "../coordinator/useCoordinator";
import { useActiveProfileState } from "../sidebar/profiles/activeProfile";
import { ProfileEditor } from "../sidebar/profiles/ProfileEditor";
import { PROFILE_ICON_COLORS, PROFILE_ICONS } from "../sidebar/profiles/profileLook";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE } from "../../hooks/useSettings";
import { applyPendingScopedWrites, pendingScopedWritesAtom } from "./scopedSettings";
import { SettingsRow, useSettingsControlLock } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useUpdateEveryEnvironmentSettings } from "./useScopedSettings";

const MAX_WORKSPACES = 8;

/** The primary server's list, with a save still in flight applied over it. */
function useSavedWorkspaces(): ReadonlyArray<SidebarProfile> {
  const primary = usePrimaryEnvironment();
  const pending = useAtomValue(pendingScopedWritesAtom);
  return (
    applyPendingScopedWrites(primary ? [primary] : [], pending)[0]?.serverConfig?.settings
      .sidebarProfiles ?? []
  );
}

export function useSaveThemeOnOpenWorkspace(): (theme: string) => void {
  const workspaces = useSavedWorkspaces();
  const { activeId } = useActiveProfileState();
  const update = useUpdateEveryEnvironmentSettings();
  return (theme) => {
    const open = workspaces.find(({ id }) => id === activeId) ?? workspaces[0];
    if (!open || open.theme === theme) return;
    update({
      sidebarProfiles: workspaces.map((workspace) =>
        workspace.id === open.id ? { ...workspace, theme } : workspace,
      ),
    });
  };
}

export function WorkspacesSettings({
  environments,
  isReady,
}: {
  environments: ReadonlyArray<EnvironmentPresentation>;
  isReady: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const update = useUpdateEveryEnvironmentSettings();
  const workspaces = useSavedWorkspaces();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const coordinatorHomes = useCoordinatorHomes();
  const lock = useSettingsControlLock({ serverScoped: true, settingKeys: ["sidebarProfiles"] });
  // The row already makes its children inert when unavailable, but not for its other locks.
  const listLocked = lock.reason !== undefined && !lock.unavailable;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<SidebarProfile | null>(null);

  const loading = !isReady || environments.some(isServerConfigPending);
  const primary = usePrimaryEnvironment();
  // A disconnected primary keeps its cached config, and the save would reach only the others.
  const primaryAway = primary?.connection.phase !== "connected" || primary.serverConfig === null;
  const title = setting("workspaces");

  if (isReady && primaryEnvironmentId === null) {
    return <SettingsRow {...title} description={m(PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE)} />;
  }

  const save = (sidebarProfiles: ReadonlyArray<SidebarProfile>) => update({ sidebarProfiles });

  const setUp = () => {
    if (primaryEnvironmentId === null) return;
    const connected = environments.flatMap(({ environmentId, serverConfig, connection }) =>
      connection.phase === "connected" && serverConfig !== null
        ? [
            {
              environmentId,
              login: serverConfig.host?.login ?? null,
              hostsCoordinator: coordinatorHomes.some(
                (home) => home.environmentId === environmentId,
              ),
            },
          ]
        : [],
    );
    save(seedProfiles(connected, primaryEnvironmentId));
  };

  const add = () => {
    // Never a reused id: threads filed under a removed workspace must not move into a new one.
    const id = randomUUID();
    save([
      ...workspaces,
      {
        id,
        name: gt`New workspace`,
        icon: "folder",
        iconColor: "teal",
        theme: null,
        environmentIds: [],
        coordinatorEnvironmentId: null,
      },
    ]);
    setEditingId(id);
  };

  const machineNames = ({ environmentIds }: SidebarProfile) =>
    environmentIds
      .map((id) => {
        const environment = environments.find(({ environmentId }) => environmentId === id);
        if (!environment) return gt`Unknown machine`;
        const machine =
          environment.serverConfig?.environment.host?.machineLabel ?? environment.label;
        const login = environment.serverConfig?.host?.login;
        return login ? `${machine} · ${login}` : machine;
      })
      .join(", ") || gt`No machines`;

  const atLimit = workspaces.length >= MAX_WORKSPACES;

  return (
    <>
      <SettingsRow
        {...title}
        serverScoped
        settingKeys={["sidebarProfiles"]}
        description={
          workspaces.length === 0 ? (
            <T>
              Split the sidebar into workspaces, each with its own look, coordinator and machines.
            </T>
          ) : atLimit ? (
            <T>The first workspace is the default. You can have up to 8 workspaces.</T>
          ) : (
            <T>The first workspace is the default.</T>
          )
        }
        control={
          workspaces.length === 0 ? (
            <Button size="sm" disabled={loading || primaryAway} onClick={setUp}>
              {loading ? gt`Loading machines…` : gt`Set up workspaces`}
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={atLimit} onClick={add}>
              <PlusIcon />
              {gt`Add workspace`}
            </Button>
          )
        }
      >
        {workspaces.length === 0 ? null : (
          <ul
            className={cn("mt-2 flex flex-col gap-1", listLocked && "opacity-50")}
            inert={listLocked}
          >
            {workspaces.map((workspace, index) => {
              const Icon = PROFILE_ICONS[workspace.icon];
              const editing = workspace.id === editingId;
              const { name } = workspace;
              return (
                <li key={workspace.id} className="flex min-w-0 flex-col gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1">
                    <button
                      type="button"
                      className="flex min-w-40 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 text-left text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      aria-expanded={editing}
                      onClick={() => setEditingId(editing ? null : workspace.id)}
                    >
                      <Icon
                        className={cn("size-4 shrink-0", PROFILE_ICON_COLORS[workspace.iconColor])}
                      />
                      <span className="flex min-w-0 flex-col">
                        <span className="break-words">{name}</span>
                        <span className="break-words text-muted-foreground text-xs">
                          {machineNames(workspace)}
                        </span>
                      </span>
                    </button>
                    <div className="ml-auto flex gap-1">
                      {index === 0 ? null : (
                        <Button
                          size="xs"
                          variant="ghost"
                          aria-label={gt`Make ${{ name }} the default`}
                          onClick={() =>
                            save([workspace, ...workspaces.filter(({ id }) => id !== workspace.id)])
                          }
                        >
                          {gt`Make default`}
                        </Button>
                      )}
                      <Button
                        size="xs"
                        variant="ghost"
                        aria-label={gt`Remove ${{ name }}`}
                        onClick={() => setRemoving(workspace)}
                      >
                        {gt`Remove`}
                      </Button>
                    </div>
                  </div>
                  {editing ? (
                    <div className="max-w-sm pb-2">
                      <ProfileEditor profileId={workspace.id} onClose={() => setEditingId(null)} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </SettingsRow>
      {removing ? (
        <RemoveWorkspaceDialog
          removing={removing}
          workspaces={workspaces}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            save(workspaces.filter(({ id }) => id !== removing.id));
            setEditingId((id) => (id === removing.id ? null : id));
            setRemoving(null);
          }}
        />
      ) : null}
    </>
  );
}

/** Mounted only while asking, so the thread list is not followed the rest of the time. */
function RemoveWorkspaceDialog({
  removing,
  workspaces,
  onCancel,
  onConfirm,
}: {
  removing: SidebarProfile;
  workspaces: ReadonlyArray<SidebarProfile>;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const gt = useGT();
  const threads = useQuietThreadShells();
  const remaining = workspaces.filter(({ id }) => id !== removing.id);
  const coordinatorThreadIds = useCoordinatorThreadIds();
  const before = resolveThreadProfiles(threads, workspaces, coordinatorThreadIds);
  const after = resolveThreadProfiles(threads, remaining, coordinatorThreadIds);
  const destinations = new Set(
    threads.flatMap((thread) => {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      return before.get(key) === removing.id ? [after.get(key)] : [];
    }),
  );
  const names = remaining.filter(({ id }) => destinations.has(id)).map(({ name }) => name);
  const target = names.join(", ") || remaining[0]?.name;

  return (
    <AlertDialog open onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Remove ${{ name: removing.name }}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {target === undefined
              ? gt`The sidebar goes back to how it was without workspaces. Nothing is deleted.`
              : gt`Its threads move to ${{ target }}. Nothing is deleted.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>{gt`Cancel`}</AlertDialogClose>
          <Button variant="destructive" onClick={onConfirm}>{gt`Remove workspace`}</Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
