import { useGT, useMessages } from "gt-react";
import { NOTIFICATION_MODE_LABELS, hasDesktopNotifications, hasNotificationSound, unlockNotificationAudio } from "../../threadNotifications";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useNotificationMode } from "./useNotificationMode";
import { useAtomValue } from "@effect/atom-react";
import type { ResolvedChief } from "@t3tools/client-runtime/state/chief/resolve";
import { useEffect, useState } from "react";
import { updateChief } from "../../rpc/chief";
import { useAtomCommand } from "../../state/use-atom-command";
import { useChief } from "../chief/useChief";
import { Button } from "../ui/button";
import { IphoneSteps } from "./IphoneSteps";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";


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
  const { mode, setMode, requesting, permissionMessage } = useNotificationMode();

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
<<<<<<< ours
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
||||||| base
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
                  gt`Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.`,
                );
                return;
              }
            }
            updateSettings({ notificationMode: value });
=======
            await setMode(value);
>>>>>>> theirs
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

function browserPermission(): NotificationPermission | "unsupported" {
  if (window.desktopBridge?.showNotice) return "granted";
  if (typeof Notification === "undefined" || !window.isSecureContext) return "unsupported";
  return Notification.permission;
}

function ChiefNotificationSettings({ chief }: { chief: ResolvedChief }) {
  const gt = useGT();
  const [showSteps, setShowSteps] = useState(false);
  const [saving, setSaving] = useState(false);
  const { environmentId, profile } = chief;
  const canUpdate = useAtomValue(updateChief.permissionAtom(environmentId));
  const update = useAtomCommand(updateChief);
  const [permission, setPermission] = useState(browserPermission);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the permission changes in the browser's own settings
  useEffect(() => {
    const refresh = () => setPermission(browserPermission());
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  const askPermission = async () => {
    if (browserPermission() === "default")
      await settlePromise(() => Notification.requestPermission());
    setPermission(browserPermission());
  };
  const labels = {
    questions: gt`For questions`,
    "questions-and-ready": gt`For questions and ready work`,
    never: gt`Never`,
  };
  return (
    <>
      <SettingsRow
        title={gt`Chief notifications`}
        description={
          profile.notify === "never" || permission === "granted"
            ? undefined
            : permission === "denied"
              ? gt`Blocked. Allow notifications for RuCode in your browser or system settings.`
              : permission === "unsupported"
                ? gt`This browser can’t show them. Use a supported browser over HTTPS, or the desktop app.`
                : gt`This browser needs your permission to show them.`
        }
        status={
          profile.notify !== "never" && permission === "default" ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void askPermission()}
            >{gt`Allow notifications`}</Button>
          ) : undefined
        }
        control={
          <Select
            value={profile.notify}
            disabled={!chief.connected || !canUpdate || saving}
            onValueChange={async (notify) => {
              if (!notify || notify === profile.notify) return;
              setSaving(true);
              // Browsers prompt only during a press, and an unanswered prompt must not hold the save.
              if (notify !== "never") void askPermission();
              await update({ environmentId, input: { notify } });
              setSaving(false);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-auto sm:min-w-56 sm:max-w-80"
              aria-label={gt`Chief notifications`}
            >
              <SelectValue className="my-1 whitespace-normal">{labels[profile.notify]}</SelectValue>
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
