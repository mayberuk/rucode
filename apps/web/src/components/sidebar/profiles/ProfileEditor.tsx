import { useAtomValue } from "@effect/atom-react";
import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { coordinatorLoginTakenBy } from "@t3tools/client-runtime/state/sidebar-profiles/membership";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type SidebarProfile,
  SidebarProfileIcon,
  SidebarProfileIconColor,
} from "@t3tools/contracts/settings";
import { BUILT_IN_THEMES, type ThemeDefinition } from "@t3tools/shared/themePalettes";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useCustomThemes } from "~/hooks/useCustomThemes";
import { useEnvironmentThemeDefinitions } from "~/hooks/useEnvironmentTheme";
import { getThemeSnapshot } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { appAtomRegistry, subscribeAtomChanges } from "~/rpc/atomRegistry";
import {
  readEnvironment,
  readPrimaryEnvironmentId,
  useEnvironments,
  usePrimaryEnvironment,
} from "~/state/environments";
import { primaryServerSettingsAtom } from "~/state/server";
import { canonicalThemePreference, isKnownThemePreference } from "~/themePalette";

import { connectionPhaseDotClassName, ConnectionStatusDot } from "../../ConnectionStatusDot";
import { applyPendingScopedWrites, pendingScopedWritesAtom } from "../../settings/scopedSettings";
import { useUpdateEveryEnvironmentSettings } from "../../settings/useScopedSettings";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { DraftInput } from "../../ui/draft-input";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../ui/select";
import { ToggleGroup, ToggleGroupItem } from "../../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { readActiveProfileState, useActiveProfileState } from "./activeProfile";
import { PROFILE_ICON_COLORS, PROFILE_ICONS } from "./profileLook";
import { switchTheme } from "./switchTheme";

const THEME_ORDER = ["t3-chat", "iris", "ocean", "grove", "ember"];
const BUILT_IN_THEME_CHOICES = THEME_ORDER.flatMap((id) =>
  BUILT_IN_THEMES.filter((theme) => theme.id === id),
);
const MAX_NAME_LENGTH = 40;
// An environment id is never empty, so this cannot be mistaken for one.
const NO_COORDINATOR = "";

/** The theme the workspace has saved, or is saving, as the editor shows it. */
function shownTheme(profileId: string) {
  const primaryId = readPrimaryEnvironmentId();
  const primary = primaryId === null ? null : readEnvironment(primaryId);
  const [shown] = applyPendingScopedWrites(
    primary ? [primary] : [],
    appAtomRegistry.get(pendingScopedWritesAtom),
  );
  return shown?.serverConfig?.settings.sidebarProfiles.find(({ id }) => id === profileId)?.theme;
}

function openProfileId() {
  const profiles = appAtomRegistry.get(primaryServerSettingsAtom).sidebarProfiles;
  const { activeId } = readActiveProfileState();
  return (profiles.find(({ id }) => id === activeId) ?? profiles[0])?.id;
}

let followed: {
  readonly profileId: string;
  readonly before: string;
  readonly stop: () => void;
} | null = null;

/**
 * Applies a theme picked for the open workspace, then keeps the screen on what that workspace turns
 * out to have saved, also after the editor closes. Returns the check to run when a save is refused.
 */
function applyPickedTheme(profileId: string, theme: string): () => void {
  const screen = getThemeSnapshot().theme;
  // A pick made over one still saving goes back to what was there before both.
  const saving = appAtomRegistry.get(pendingScopedWritesAtom).length > 0;
  const before = saving && followed?.profileId === profileId ? followed.before : screen;
  followed?.stop();
  // Any other theme on screen was chosen elsewhere, and stays.
  const ours = new Set([screen, theme]);
  let asked = theme;
  const follow = () => {
    const shown = shownTheme(profileId);
    if (shown === undefined) return;
    const next = shown ?? before;
    if (next === asked) return;
    if (!ours.has(getThemeSnapshot().theme) || openProfileId() !== profileId) return stop();
    asked = next;
    ours.add(next);
    switchTheme(next);
  };
  const subscriptions = [
    subscribeAtomChanges(pendingScopedWritesAtom, follow),
    subscribeAtomChanges(primaryServerSettingsAtom, follow),
  ];
  const stop = () => {
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
  };
  followed = { profileId, before, stop };
  switchTheme(theme);
  return follow;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-muted-foreground text-xs">{label}</span>
      {children}
    </div>
  );
}

function ThemeChoice({ theme }: { theme: ThemeDefinition }) {
  const { canvas, sidebar, accent } = theme.colors;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span
        aria-hidden
        className="flex h-4 w-7 shrink-0 overflow-hidden rounded-sm border border-foreground/15"
        style={{ backgroundColor: canvas }}
      >
        <span className="h-full w-2.5" style={{ backgroundColor: sidebar }} />
        <span className="m-auto size-1.5 rounded-full" style={{ backgroundColor: accent }} />
      </span>
      <span className="min-w-0 wrap-anywhere whitespace-normal" dir="auto">
        {theme.label}
      </span>
    </span>
  );
}

function WorkspaceThemeSelect({
  value,
  onChange,
}: {
  value: SidebarProfile["theme"];
  onChange: (theme: string) => void;
}) {
  const gt = useGT();
  const customThemes = useCustomThemes();
  const environmentThemes = useEnvironmentThemeDefinitions();
  const themesById = new Map<string, ThemeDefinition>();
  const groups = [
    { label: gt`Built in`, themes: BUILT_IN_THEME_CHOICES },
    { label: gt`Yours`, themes: customThemes },
    { label: gt`From servers`, themes: environmentThemes },
  ].map(({ label, themes }) => ({
    label,
    themes: themes.filter((theme) => {
      if (themesById.has(theme.id)) return false;
      themesById.set(theme.id, theme);
      return true;
    }),
  }));
  const selected = value === null ? undefined : themesById.get(canonicalThemePreference(value));
  const missing =
    value !== null && !selected && !isKnownThemePreference(value) ? (
      <span className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 wrap-anywhere whitespace-normal" dir="auto">
          {value}
        </span>{" "}
        <span className="shrink-0 text-muted-foreground">{gt`Not found`}</span>
      </span>
    ) : null;

  return (
    <Select
      value={value}
      onValueChange={(theme) => {
        if (theme !== null) onChange(theme);
      }}
    >
      <SelectTrigger aria-label={gt`Theme`} className="pointer-coarse:min-h-11">
        <SelectValue>
          {selected ? (
            <ThemeChoice theme={selected} />
          ) : (
            (missing ?? value ?? gt`Keep current theme`)
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {groups.map(({ label, themes }) =>
          themes.length === 0 ? null : (
            <SelectGroup key={label}>
              <SelectGroupLabel>{label}</SelectGroupLabel>
              {themes.map((theme) => (
                <SelectItem key={theme.id} value={theme.id} className="pointer-coarse:min-h-11">
                  <ThemeChoice theme={theme} />
                </SelectItem>
              ))}
            </SelectGroup>
          ),
        )}
        {missing ? (
          <SelectItem value={value} disabled>
            {missing}
          </SelectItem>
        ) : null}
      </SelectPopup>
    </Select>
  );
}

export function ProfileEditor({ profileId, onClose }: { profileId: string; onClose?: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const update = useUpdateEveryEnvironmentSettings();
  const primary = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const { activeId } = useActiveProfileState();
  const [nameError, setNameError] = useState<string | null>(null);
  // The overlay shows a value while it saves and drops it when the save fails.
  const pending = useAtomValue(pendingScopedWritesAtom);
  const profiles =
    applyPendingScopedWrites(primary ? [primary] : [], pending)[0]?.serverConfig?.settings
      .sidebarProfiles ?? [];
  const profile = profiles.find((candidate) => candidate.id === profileId);
  if (!profile) return null;

  const save = (change: Partial<SidebarProfile>, onFailed?: () => void) =>
    update(
      {
        sidebarProfiles: profiles.map((candidate) =>
          candidate.id === profileId ? { ...candidate, ...change } : candidate,
        ),
      },
      onFailed ? { onFailed } : undefined,
    );

  const saveName = (draft: string) => {
    const name = draft.trim();
    if (name.length === 0) return setNameError(gt`Enter a name.`);
    if (name.length > MAX_NAME_LENGTH) return setNameError(gt`Use 40 characters or fewer.`);
    setNameError(null);
    if (name !== profile.name) save({ name });
  };

  const saveTheme = (theme: string) => {
    if (profile.id !== (profiles.find(({ id }) => id === activeId) ?? profiles[0])?.id) {
      return save({ theme });
    }
    save({ theme }, applyPickedTheme(profile.id, theme));
  };

  const machines = [
    ...environments.map((environment) => ({
      environmentId: environment.environmentId,
      machine: environment.serverConfig?.environment.host?.machineLabel ?? environment.label,
      login: environment.serverConfig?.host?.login ?? null,
      connection: environment.connection,
    })),
    // A login this device does not know stays listed, so saving does not lose it.
    ...profile.environmentIds
      .filter((id) => !environments.some((environment) => environment.environmentId === id))
      .map((environmentId) => ({
        environmentId,
        machine: gt`Unknown machine`,
        login: null,
        connection: null,
      })),
  ].map((entry) => ({
    ...entry,
    label: entry.login === null ? entry.machine : `${entry.machine} · ${entry.login}`,
  }));

  const setMember = (environmentId: EnvironmentId, member: boolean) =>
    save({
      environmentIds: member
        ? [...profile.environmentIds, environmentId]
        : profile.environmentIds.filter((id) => id !== environmentId),
      ...(!member && profile.coordinatorEnvironmentId === environmentId
        ? { coordinatorEnvironmentId: null }
        : {}),
    });

  const coordinatorChoices = machines.filter(({ environmentId }) =>
    profile.environmentIds.includes(environmentId),
  );
  const coordinatorLabel =
    coordinatorChoices.find(
      ({ environmentId }) => environmentId === profile.coordinatorEnvironmentId,
    )?.label ?? gt`No coordinator`;

  const iconLabels: Record<SidebarProfileIcon, string> = {
    house: gt`House`,
    briefcase: gt`Briefcase`,
    sparkles: gt`Sparkles`,
    cpu: gt`Chip`,
    folder: gt`Folder`,
    monitor: gt`Monitor`,
    laptop: gt`Laptop`,
    hash: gt`Hash`,
  };
  const colorLabels: Record<SidebarProfileIconColor, string> = {
    violet: gt`Violet`,
    teal: gt`Teal`,
    blue: gt`Blue`,
    green: gt`Green`,
    amber: gt`Amber`,
    rose: gt`Rose`,
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Field label={gt`Name`}>
        <DraftInput
          aria-label={gt`Name`}
          aria-invalid={nameError !== null}
          className="pointer-coarse:[&_input]:min-h-11"
          value={profile.name}
          onCommit={saveName}
          onFocusCapture={() => setNameError(null)}
        />
        {nameError ? (
          <span role="alert" className="text-destructive text-xs">
            {nameError}
          </span>
        ) : null}
      </Field>
      <Field label={gt`Icon`}>
        <ToggleGroup
          aria-label={gt`Icon`}
          className="flex-wrap pointer-coarse:*:min-h-11 pointer-coarse:*:min-w-11"
          size="sm"
          value={[profile.icon]}
          onValueChange={(next) => {
            const icon = SidebarProfileIcon.literals.find((value) => value === next[0]);
            if (icon) save({ icon });
          }}
        >
          {SidebarProfileIcon.literals.map((icon) => {
            const Icon = PROFILE_ICONS[icon];
            return (
              <ToggleGroupItem key={icon} value={icon} aria-label={iconLabels[icon]}>
                <Icon className={cn("opacity-100", PROFILE_ICON_COLORS[profile.iconColor])} />
              </ToggleGroupItem>
            );
          })}
        </ToggleGroup>
      </Field>
      <Field label={gt`Icon colour`}>
        <ToggleGroup
          aria-label={gt`Icon colour`}
          className="flex-wrap pointer-coarse:*:min-h-11 pointer-coarse:*:min-w-11"
          value={[profile.iconColor]}
          onValueChange={(next) => {
            const iconColor = SidebarProfileIconColor.literals.find((value) => value === next[0]);
            if (iconColor) save({ iconColor });
          }}
        >
          {SidebarProfileIconColor.literals.map((color) => (
            <ToggleGroupItem key={color} value={color} aria-label={colorLabels[color]}>
              <span className={cn("size-4 rounded-full bg-current", PROFILE_ICON_COLORS[color])} />
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </Field>
      <Field label={gt`Theme`}>
        <WorkspaceThemeSelect value={profile.theme} onChange={saveTheme} />
      </Field>
      <Field label={gt`Coordinator runs on`}>
        <Select
          value={profile.coordinatorEnvironmentId ?? NO_COORDINATOR}
          onValueChange={(value) => {
            const chosen = coordinatorChoices.find(({ environmentId }) => environmentId === value);
            save({ coordinatorEnvironmentId: chosen?.environmentId ?? null });
          }}
        >
          <SelectTrigger aria-label={gt`Coordinator runs on`} className="pointer-coarse:min-h-11">
            <SelectValue>{coordinatorLabel}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={NO_COORDINATOR} className="pointer-coarse:min-h-11">
              {gt`No coordinator`}
            </SelectItem>
            {coordinatorChoices.map(({ environmentId, label }) => {
              const takenBy = coordinatorLoginTakenBy(profiles, profileId, environmentId);
              return (
                <SelectItem
                  key={environmentId}
                  value={environmentId}
                  disabled={!!takenBy}
                  className="pointer-coarse:min-h-11"
                >
                  {label}{" "}
                  {takenBy ? (
                    <span className="ms-1 text-muted-foreground">
                      {gt`Used by ${{ name: takenBy.name }}`}
                    </span>
                  ) : null}
                </SelectItem>
              );
            })}
          </SelectPopup>
        </Select>
      </Field>
      <Field label={gt`Machines and logins`}>
        <ul className="flex flex-col gap-1">
          {machines.map(({ environmentId, machine, login, label, connection }) => {
            const status = connection ? connectionStatusText(connection, m) : null;
            return (
              <li key={environmentId}>
                <label className="flex min-w-0 items-center gap-2 text-sm pointer-coarse:min-h-11">
                  <Checkbox
                    aria-label={label}
                    checked={profile.environmentIds.includes(environmentId)}
                    onCheckedChange={(checked) => setMember(environmentId, checked)}
                  />
                  <ConnectionStatusDot
                    dotClassName={connectionPhaseDotClassName(connection?.phase ?? "offline")}
                  />
                  <Tooltip>
                    <TooltipTrigger render={<span className="min-w-0 truncate" />}>
                      {machine}
                      {login === null ? null : (
                        <span className="ms-1.5 text-muted-foreground">{login}</span>
                      )}
                    </TooltipTrigger>
                    <TooltipPopup>{label}</TooltipPopup>
                  </Tooltip>
                  {status === null ? null : (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <span className="ms-auto max-w-1/2 shrink-0 truncate text-muted-foreground text-xs" />
                        }
                      >
                        {status}
                      </TooltipTrigger>
                      <TooltipPopup>{status}</TooltipPopup>
                    </Tooltip>
                  )}
                </label>
              </li>
            );
          })}
        </ul>
        <Button
          className="self-start"
          size="xs"
          variant="ghost-muted"
          onClick={() => {
            onClose?.();
            void navigate({ to: "/settings/connections" });
          }}
        >
          <PlusIcon />
          {gt`Add machine`}
        </Button>
      </Field>
    </div>
  );
}
