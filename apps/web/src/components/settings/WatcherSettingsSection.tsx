import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type {
  ServerSettings,
  ServerSettingsPatch,
  WatcherCheckMode,
} from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import { ScanLineIcon } from "lucide-react";

import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useChief } from "../chief/useChief";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SaveError, SettingsSkeletonRow, useSaved } from "./ChiefSettingsSection";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function WatcherRows({
  environmentId,
  chiefThreadId,
  connected,
  settings,
}: {
  readonly environmentId: EnvironmentId;
  readonly chiefThreadId: ThreadId | null;
  readonly connected: boolean;
  readonly settings: ServerSettings;
}) {
  const gt = useGT();
  const write = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const denied = useEnvironmentScopeDenied(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const enabled = useSaved(settings.watcherEnabled, settings);
  const mode = useSaved(settings.watcherCheckMode, settings);
  const locked = (key: "watcherEnabled" | "watcherCheckMode") =>
    !connected || denied || isManagedSettingPath(policy, key);
  const set = (patch: ServerSettingsPatch) => write({ environmentId, input: { patch } });
  const labels: Record<WatcherCheckMode, string> = {
    off: gt`Off`,
    compare: gt`Compare`,
    on: gt`On`,
  };
  const visibleMode = enabled.value ? mode.value : "off";
  const schedules = useEnvironmentQuery(
    connected && visibleMode === "on" && chiefThreadId !== null
      ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} })
      : null,
  );
  const checks =
    chiefThreadId === null
      ? []
      : schedules.data?.tasks.filter(
          (task) =>
            task.enabled &&
            task.threadId === chiefThreadId &&
            task.checkMode !== undefined &&
            task.schedule.type !== "once" &&
            task.schedule.type !== "webhook",
        );
  let description: string;
  if (visibleMode === "off") {
    description = gt`Chief runs the full check on schedule.`;
  } else if (visibleMode === "compare") {
    description = gt`The script runs alongside Chief’s full check.`;
  } else if (checks?.length === 0) {
    description = gt`No hourly script is set up for Chief.`;
  } else if (checks?.every(({ checkMode }) => checkMode === "compare")) {
    description = gt`Chief’s task is set to Compare. The full check still runs.`;
  } else {
    description = gt`Tasks set to Decide can skip the full check when nothing needs attention.`;
  }
  const checkLabel = gt`Chief’s hourly check`;
  return (
    <>
      <SettingsRow
        title={gt`Use watcher`}
        control={
          <Switch
            aria-label={gt`Use watcher`}
            checked={enabled.value}
            disabled={locked("watcherEnabled") || enabled.busy}
            onCheckedChange={(next) => void enabled.save(next, () => set({ watcherEnabled: next }))}
          />
        }
      >
        {enabled.error === null ? null : <SaveError error={enabled.error} />}
      </SettingsRow>
      <SettingsRow
        title={checkLabel}
        description={description}
        control={
          <Select
            value={visibleMode}
            disabled={!enabled.value || locked("watcherCheckMode") || mode.busy}
            onValueChange={(next) => {
              if (next === null || next === mode.value) return;
              void mode.save(next, () => set({ watcherCheckMode: next }));
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-28" aria-label={checkLabel}>
              <SelectValue>{labels[visibleMode]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="off">{labels.off}</SelectItem>
              <SelectItem value="compare">{labels.compare}</SelectItem>
              <SelectItem value="on">{gt`On (skip quiet checks)`}</SelectItem>
            </SelectPopup>
          </Select>
        }
      >
        {mode.error === null ? null : <SaveError error={mode.error} />}
      </SettingsRow>
    </>
  );
}

export function WatcherSettingsSection() {
  const gt = useGT();
  const state = useChief();
  const primary = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const chief = state.status === "ready" ? state.chief : null;
  const environment = environments.find(
    ({ environmentId }) => environmentId === (chief?.environmentId ?? primary),
  );
  return (
    <SettingsSection
      id="watcher"
      title={gt`Watcher`}
      icon={<ScanLineIcon aria-hidden className="size-4 text-muted-foreground" />}
    >
      {state.status === "loading" || environment?.serverConfig == null ? (
        <>
          <SettingsSkeletonRow />
          <SettingsSkeletonRow />
        </>
      ) : (
        <WatcherRows
          key={environment.environmentId}
          environmentId={environment.environmentId}
          chiefThreadId={chief?.threadId ?? null}
          connected={environment.connection.phase === "connected"}
          settings={environment.serverConfig.settings}
        />
      )}
    </SettingsSection>
  );
}
