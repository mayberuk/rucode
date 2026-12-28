import { useAtomValue } from "@effect/atom-react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { ResolvedChief } from "@t3tools/client-runtime/state/chief/resolve";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import {
  hasDesktopNotifications,
  hasNotificationSound,
  NOTIFICATION_MODE_LABELS,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { updateChief } from "../../rpc/chief";
import { useAtomCommand } from "../../state/use-atom-command";
import { useChief } from "../chief/useChief";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { IphoneSteps } from "./IphoneSteps";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function NotificationSettings() {
  const state = useChief();
  return (
    <>
      <ThreadNotificationSettings />
      {state.status === "ready" && state.chief?.profile.on ? (
        <ChiefNotificationSettings key={state.chief.environmentId} chief={state.chief} />
      ) : null}
    </>
  );
}

function ThreadNotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const updateSettings = useUpdateScopedSettings();
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);

  const blocked = gt`Blocked. Allow notifications for RuCode in your browser or system settings, then try again.`;

  return (
    <SettingsRow
      {...searchableSetting("thread-notifications")}
      description={
        (typeof Notification !== "undefined" && Notification.permission === "denied"
          ? blocked
          : permissionMessage) ??
        gt`System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while RuCode is open.`
      }
      control={
        <Select
          value={mode}
          disabled={requesting}
          onValueChange={async (value) => {
            if (
              value !== "off" &&
              value !== "notifications" &&
              value !== "sound" &&
              value !== "notifications-and-sound"
            )
              return;
            setPermissionMessage(null);
            if (hasNotificationSound(value)) unlockNotificationAudio();
            if (hasDesktopNotifications(value)) {
              if (typeof Notification === "undefined" || !window.isSecureContext) {
                setPermissionMessage(
                  gt`Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.`,
                );
                return;
              }
              setRequesting(true);
              const permission = await settlePromise(() => Notification.requestPermission());
              setRequesting(false);
              if (permission._tag === "Failure") {
                setPermissionMessage(
                  gt`Notifications are unavailable in this browser. Sound only is still available.`,
                );
                return;
              }
              if (permission.value !== "granted") {
                setPermissionMessage(
                  permission.value === "denied"
                    ? blocked
                    : gt`Choose this option again to allow notifications. Sound only is still available.`,
                );
                return;
              }
            }
            updateSettings({ notificationMode: value });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Thread notifications`}>
            <SelectValue>{m(NOTIFICATION_MODE_LABELS[mode])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(NOTIFICATION_MODE_LABELS).map(([value, label]) => (
              <SelectItem key={value} hideIndicator value={value}>
                {m(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function ChiefNotificationSettings({ chief }: { chief: ResolvedChief }) {
  const gt = useGT();
  const [showSteps, setShowSteps] = useState(false);
  const [saving, setSaving] = useState(false);
  const { environmentId, profile } = chief;
  const canUpdate = useAtomValue(updateChief.permissionAtom(environmentId));
  const update = useAtomCommand(updateChief);
  const labels = {
    questions: gt`For questions`,
    "questions-and-ready": gt`For questions and ready work`,
    never: gt`Never`,
  };
  return (
    <>
      <SettingsRow
        title={gt`Chief notifications`}
        control={
          <Select
            value={profile.notify}
            disabled={!chief.connected || !canUpdate || saving}
            onValueChange={async (notify) => {
              if (!notify || notify === profile.notify) return;
              setSaving(true);
              await update({ environmentId, input: { notify } });
              setSaving(false);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-56"
              aria-label={gt`Chief notifications`}
            >
              <SelectValue>{labels[profile.notify]}</SelectValue>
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
      />
      {profile.notify !== "never" ? (
        <SettingsRow
          title={gt`Chief on iPhone`}
          control={
            <Button
              size="sm"
              variant="secondary"
              aria-expanded={showSteps}
              onClick={() => setShowSteps(!showSteps)}
            >
              {showSteps ? gt`Hide steps` : gt`Set up`}
            </Button>
          }
        >
          {showSteps ? <IphoneSteps environmentId={chief.environmentId} /> : null}
        </SettingsRow>
      ) : null}
    </>
  );
}
