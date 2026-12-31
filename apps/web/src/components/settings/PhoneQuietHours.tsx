import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { DraftInput } from "../ui/draft-input";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

function QuietHoursTimeField(props: {
  label: string;
  settingKey: "phoneQuietHoursFrom" | "phoneQuietHoursTo";
}) {
  const saved = useScopedSettings((settings) => settings[props.settingKey]);
  const mixed = useScopedSettingsMixed([props.settingKey]);
  const updateSettings = useUpdateScopedSettings();
  return (
    <label className="flex items-center gap-2">
      <span className="text-muted-foreground">{props.label}</span>
      <DraftInput
        type="time"
        size="sm"
        className="w-auto"
        value={mixed ? "" : saved}
        // An emptied or half-typed time field reads "", and saving nothing restores the saved time.
        onCommit={(next) => {
          if (next !== "") updateSettings({ [props.settingKey]: next });
        }}
      />
    </label>
  );
}

export function PhoneQuietHours() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const enabled = useScopedSettings((settings) => settings.phoneQuietHoursEnabled);
  const from = useScopedSettings((settings) => settings.phoneQuietHoursFrom);
  const to = useScopedSettings((settings) => settings.phoneQuietHoursTo);
  const updateSettings = useUpdateScopedSettings();
  const { targets } = useSettingsScope();
  const [onlyTarget] = targets.length === 1 ? targets : [];
  // The settings carry no zone; the schedule list is what reports the server's.
  const timeZone = useEnvironmentQuery(
    onlyTarget
      ? serverEnvironment.scheduledTasksLive({
          environmentId: onlyTarget.environmentId,
          input: {},
        })
      : null,
    m,
  ).data?.timeZone;
  const changed =
    enabled !== DEFAULT_UNIFIED_SETTINGS.phoneQuietHoursEnabled ||
    from !== DEFAULT_UNIFIED_SETTINGS.phoneQuietHoursFrom ||
    to !== DEFAULT_UNIFIED_SETTINGS.phoneQuietHoursTo;

  return (
    <SettingsRow
      serverScoped
      settingKeys={["phoneQuietHoursEnabled", "phoneQuietHoursFrom", "phoneQuietHoursTo"]}
      {...searchableSetting("phone-quiet-hours")}
      description={<T>Holds phone alerts overnight.</T>}
      resetAction={
        changed ? (
          <SettingResetButton
            ariaLabel={gt`Reset quiet hours to default`}
            onClick={() =>
              updateSettings({
                phoneQuietHoursEnabled: DEFAULT_UNIFIED_SETTINGS.phoneQuietHoursEnabled,
                phoneQuietHoursFrom: DEFAULT_UNIFIED_SETTINGS.phoneQuietHoursFrom,
                phoneQuietHoursTo: DEFAULT_UNIFIED_SETTINGS.phoneQuietHoursTo,
              })
            }
          />
        ) : null
      }
      control={
        <ScopedSwitch
          settingKeys={["phoneQuietHoursEnabled"]}
          checked={enabled}
          onCheckedChange={(checked) => updateSettings({ phoneQuietHoursEnabled: checked })}
          aria-label={gt`Quiet hours on the phone`}
        />
      }
    >
      {enabled ? (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 pb-2 text-sm">
          <QuietHoursTimeField label={gt`From`} settingKey="phoneQuietHoursFrom" />
          <QuietHoursTimeField label={gt`To`} settingKey="phoneQuietHoursTo" />
          <span className="text-muted-foreground text-xs">
            {targets.length > 1 ? <T>Each server's time zone</T> : timeZone}
          </span>
        </div>
      ) : null}
    </SettingsRow>
  );
}
