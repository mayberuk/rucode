import { useAtomValue } from "@effect/atom-react";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { ResolvedChief } from "@t3tools/client-runtime/state/chief/resolve";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ChiefProfile, ChiefSnapshot } from "@t3tools/contracts/chief";
import type { PromiseMode } from "@t3tools/contracts/promises";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CircleAlertIcon, ConciergeBellIcon } from "lucide-react";
import { useId, useState } from "react";

import { forgetChiefMemory, rememberForChief, updateChief } from "../../rpc/chief";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useChief } from "../chief/useChief";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { commandOutcome } from "./CoordinatorProfileDialog";
import { MemoryList } from "./MemoryList";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/**
 * Shows the pressed value while it saves. `generation` is whatever the server's next word replaces:
 * once it changes, the saved value wins, including after a save whose outcome is unknown.
 */
export function useSaved<T>(saved: T, generation: unknown) {
  const gt = useGT();
  const [pending, setPending] = useState<{
    readonly value: T;
    readonly generation: unknown;
    readonly state: "saving" | "saved" | "unknown";
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const holding =
    pending !== null && (pending.state === "saving" || pending.generation === generation);

  const save = async (
    value: T,
    send: () => Promise<AtomCommandResult<unknown, unknown>>,
    onUnknown?: () => void,
  ) => {
    setError(null);
    setPending({ value, generation, state: "saving" });
    const outcome = commandOutcome(await send());
    if (outcome.kind === "refused") {
      setPending(null);
      setError(outcome.detail ?? gt`Not saved`);
      return;
    }
    setPending({ value, generation, state: outcome.kind === "unknown" ? "unknown" : "saved" });
    if (outcome.kind === "unknown") onUnknown?.();
  };

  return {
    value: holding ? pending.value : saved,
    busy: holding && pending.state !== "saved",
    error,
    save,
  };
}

export function SaveError({ error }: { readonly error: string | null }) {
  if (error === null) return null;
  return (
    <p role="alert" className="flex items-center gap-1.5 text-xs text-destructive-foreground">
      <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 wrap-anywhere">{error}</span>
    </p>
  );
}

export function SettingsSkeletonRow() {
  return (
    <div data-skeleton-row="" aria-hidden className="flex min-h-12 items-center gap-3 px-4 py-3">
      <Skeleton className="size-4" />
      <div className="flex flex-1 flex-col gap-2">
        <Skeleton className="h-3 w-1/3" />
        <Skeleton className="h-2.5 w-1/2" />
      </div>
    </div>
  );
}

function ChiefSwitch({
  title,
  description,
  field,
  chief,
  disabled,
}: {
  readonly title: string;
  readonly description?: string | undefined;
  readonly field:
    | "on"
    | "quiet"
    | "maySettings"
    | "birdsEye"
    | "requestNames"
    | "behindProjects"
    | "triedFirst";
  readonly chief: ResolvedChief;
  readonly disabled: boolean;
}) {
  const update = useAtomCommand(updateChief, { reportFailure: false });
  const saved = useSaved(chief.profile[field] ?? true, chief.profile);
  return (
    <SettingsRow
      title={title}
      description={field === "quiet" || saved.value ? description : undefined}
      control={
        <Switch
          aria-label={title}
          checked={saved.value}
          disabled={disabled || saved.busy}
          onCheckedChange={(next) =>
            void saved.save(next, () =>
              update({ environmentId: chief.environmentId, input: { [field]: next } }),
            )
          }
        />
      }
    >
      <SaveError error={saved.error} />
    </SettingsRow>
  );
}

function NotifyRow({
  chief,
  disabled,
}: {
  readonly chief: ResolvedChief;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const update = useAtomCommand(updateChief, { reportFailure: false });
  const saved = useSaved(chief.profile.notify, chief.profile);
  const labels: Record<ChiefProfile["notify"], string> = {
    questions: gt`For questions`,
    "questions-and-ready": gt`For questions and ready work`,
    never: gt`Never`,
  };
  return (
    <SettingsRow
      title={gt`Notifications`}
      control={
        <Select
          value={saved.value}
          disabled={disabled || saved.busy}
          onValueChange={(notify) => {
            if (notify === null || notify === saved.value) return;
            void saved.save(notify, () =>
              update({ environmentId: chief.environmentId, input: { notify } }),
            );
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-auto sm:min-w-56 sm:max-w-80"
            aria-label={gt`Notifications`}
          >
            <SelectValue className="my-1 whitespace-normal">{labels[saved.value]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(labels).map(([value, label]) => (
              <SelectItem key={value} hideIndicator value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      <SaveError error={saved.error} />
    </SettingsRow>
  );
}

function PromisesRow({
  chief,
  disabled,
  listRunsOn,
}: {
  readonly chief: ResolvedChief | null;
  readonly disabled: boolean;
  readonly listRunsOn?: string | undefined;
}) {
  const gt = useGT();
  const descriptionId = useId();
  const update = useAtomCommand(updateChief, { reportFailure: false });
  const saved = useSaved(
    chief === null ? null : (chief.profile.promises ?? "trial"),
    chief?.profile,
  );
  const title = gt`List of promises`;
  const labels: Record<PromiseMode, string> = {
    off: gt`Off`,
    trial: gt({ context: "setting mode for trying a feature" })`Trial`,
    on: gt`On`,
  };
  return (
    <SettingsRow
      title={title}
      description={
        <span id={descriptionId} className="wrap-anywhere">
          {listRunsOn === undefined
            ? gt`In a trial it answers when you ask. Its warnings are only logged.`
            : gt`The list runs on ${{ label: listRunsOn }}. This choice does nothing here.`}
        </span>
      }
      control={
        <Select<PromiseMode>
          value={saved.value}
          disabled={disabled || saved.busy}
          onValueChange={(promises) => {
            if (chief === null || promises === null || promises === saved.value) return;
            void saved.save(promises, () =>
              update({ environmentId: chief.environmentId, input: { promises } }),
            );
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-auto sm:min-w-56 sm:max-w-80"
            aria-label={title}
            aria-describedby={descriptionId}
          >
            <SelectValue className="my-1 whitespace-normal" placeholder={gt`Loading…`}>
              {saved.value === null ? null : labels[saved.value]}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(labels).map(([value, label]) => (
              <SelectItem key={value} hideIndicator value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      <SaveError error={saved.error} />
    </SettingsRow>
  );
}

const QUIET_PRESETS = {
  night: { phoneQuietHoursEnabled: true, phoneQuietHoursFrom: "22:00", phoneQuietHoursTo: "07:00" },
  late: { phoneQuietHoursEnabled: true, phoneQuietHoursFrom: "23:00", phoneQuietHoursTo: "08:00" },
  off: { phoneQuietHoursEnabled: false },
} as const satisfies Record<string, ServerSettingsPatch>;

type QuietChoice = keyof typeof QUIET_PRESETS | "custom";

function quietChoice(settings: ServerSettings): QuietChoice {
  if (!settings.phoneQuietHoursEnabled) return "off";
  const { phoneQuietHoursFrom: from, phoneQuietHoursTo: to } = settings;
  if (from === "22:00" && to === "07:00") return "night";
  if (from === "23:00" && to === "08:00") return "late";
  return "custom";
}

function QuietHoursRow({
  chief,
  settings,
}: {
  readonly chief: ResolvedChief;
  readonly settings: ServerSettings;
}) {
  const gt = useGT();
  const write = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const denied = useEnvironmentScopeDenied(chief.environmentId, AuthSettingsWriteScope);
  const saved = useSaved(quietChoice(settings), settings);
  const labels: Record<QuietChoice, string> = {
    night: gt`10 PM to 7 AM`,
    late: gt`11 PM to 8 AM`,
    off: gt`Off`,
    custom: gt`${{ from: settings.phoneQuietHoursFrom }} to ${{ to: settings.phoneQuietHoursTo }}`,
  };
  return (
    <SettingsRow
      title={gt`Quiet hours`}
      control={
        <Select
          value={saved.value}
          disabled={!chief.connected || denied || saved.busy}
          onValueChange={(next) => {
            if (next === null || next === "custom" || next === saved.value) return;
            void saved.save(next, () =>
              write({
                environmentId: chief.environmentId,
                input: { patch: QUIET_PRESETS[next] },
              }),
            );
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Quiet hours`}>
            <SelectValue>{labels[saved.value]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {(Object.keys(QUIET_PRESETS) as Array<keyof typeof QUIET_PRESETS>).map((value) => (
              <SelectItem key={value} hideIndicator value={value}>
                {labels[value]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      <SaveError error={saved.error} />
    </SettingsRow>
  );
}

function ChiefRows({
  chief,
  snapshot,
  workspaceNames,
}: {
  readonly chief: ResolvedChief;
  readonly snapshot: ChiefSnapshot | null;
  readonly workspaceNames: ReadonlyMap<string, string>;
}) {
  const gt = useGT();
  const { environmentId } = chief;
  const { environments } = useEnvironments();
  const settings = environments.find((entry) => entry.environmentId === environmentId)?.serverConfig
    ?.settings;
  const canUpdate = useAtomValue(updateChief.permissionAtom(environmentId));
  const remember = useAtomCommand(rememberForChief, { reportFailure: false });
  const forget = useAtomCommand(forgetChiefMemory, { reportFailure: false });
  const disabled = !chief.connected || !canUpdate;

  return (
    <>
      <ChiefSwitch title={gt`Use Chief`} field="on" chief={chief} disabled={disabled} />
      <ChiefSwitch
        title={gt`Hold agents' messages`}
        description={gt`Delivered together every 5 minutes. Updates that need nothing from you stay folded.`}
        field="quiet"
        chief={chief}
        disabled={disabled}
      />
      <PromisesRow chief={chief} disabled={disabled} listRunsOn={snapshot?.listRunsOn} />
      <ChiefSwitch
        title={gt`May change settings and connections`}
        description={gt`Asks first: access, sign-ins, anything permanent`}
        field="maySettings"
        chief={chief}
        disabled={disabled}
      />
      <ChiefSwitch title={gt`Bird's-eye view`} field="birdsEye" chief={chief} disabled={disabled} />
      <ChiefSwitch
        title={gt`Show chats by request name`}
        field="requestNames"
        chief={chief}
        disabled={disabled}
      />
      <ChiefSwitch
        title={gt`List projects that stopped updating`}
        field="behindProjects"
        chief={chief}
        disabled={disabled}
      />
      <ChiefSwitch
        title={gt`Have an agent try finished work first`}
        field="triedFirst"
        chief={chief}
        disabled={disabled}
      />
      <NotifyRow chief={chief} disabled={disabled} />
      {settings === undefined ? null : <QuietHoursRow chief={chief} settings={settings} />}
      <SettingsRow title={gt`What it remembers`}>
        <MemoryList
          items={(snapshot?.memories ?? []).map((memory) => ({
            ...memory,
            note:
              memory.workspaceId === null
                ? undefined
                : gt`Only in ${{ name: workspaceNames.get(memory.workspaceId) ?? memory.workspaceId }}`,
          }))}
          disabled={disabled}
          onAdd={(text) => remember({ environmentId, input: { text, workspaceId: null } })}
          onForget={(memory) => forget({ environmentId, input: { memoryId: memory.id } })}
          onRestore={({ text, workspaceId }) =>
            remember({ environmentId, input: { text, workspaceId } })
          }
        />
      </SettingsRow>
    </>
  );
}

export function ChiefSettingsSection({
  workspaceNames,
}: {
  /** What each workspace id in a memory is called. */
  readonly workspaceNames: ReadonlyMap<string, string>;
}) {
  const gt = useGT();
  const state = useChief();
  return (
    <SettingsSection
      id="chief"
      title={gt`Chief`}
      icon={<ConciergeBellIcon aria-hidden className="size-4 text-muted-foreground" />}
    >
      {state.status === "loading" ? (
        <>
          <SettingsSkeletonRow />
          <SettingsSkeletonRow />
          <PromisesRow chief={null} disabled />
        </>
      ) : state.chief === null ? (
        <SettingsRow
          title={gt`Use Chief`}
          control={
            <Button size="sm" variant="outline" render={<Link to="/chief" />}>
              {gt`Set up`}
            </Button>
          }
        />
      ) : (
        <ChiefRows
          key={state.chief.environmentId}
          chief={state.chief}
          snapshot={state.snapshot}
          workspaceNames={workspaceNames}
        />
      )}
    </SettingsSection>
  );
}
