import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { msg } from "gt-i18n";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { questionInboxAtom } from "../../state/questionInbox.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { prompt, showAlert } from "../../ui/uikit.ts";
import { quietHoursClock, quietHoursTime, sharedQuietHours } from "../needsYou/needsYouRows.ts";
import {
  applyLiveActivityUpdatesPreference,
  isLiveActivityEnvironmentUpdateError,
} from "../notifications/liveActivityPreferences.ts";
import {
  type NotificationPermission,
  pushRegistrationAtom,
  readNotificationPermission,
  readPushSessionClerkToken,
  refreshPushRegistration,
  requestNotificationPermission,
} from "../notifications/pushRegistration.ts";
import { ActionRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { settingsTargetsAtom } from "./EnvironmentPicker.tsx";
import { openAccount } from "./T3ConnectProfilePage.tsx";

async function alertOpenSettings(title: string, message: string): Promise<void> {
  const buttons = [
    { title: mNow(msg("Cancel")), style: "cancel" as const },
    { title: mNow(msg("Open Settings")) },
  ];
  if ((await showAlert(title, message, buttons)) === 1) t3Platform().openAppSettings();
}

function isAndroidLiveUpdateSettingsSupported(): boolean {
  if (Platform.OS !== "android") return false;
  try {
    const version = t3Platform().getAppBuild().systemVersion;
    const major = Number.parseInt(version.split(".")[0] ?? "", 10);
    return Number.isFinite(major) && major >= 36;
  } catch {
    return false;
  }
}

// A server without the question list is older than quiet hours and would drop the write.
const quietHoursServersAtom = Atom.make((get) => {
  const older = new Set(get(questionInboxAtom).withoutList);
  return get(settingsTargetsAtom)
    .filter((target) => !older.has(target.environmentId))
    .map((target) => ({
      environmentId: target.environmentId,
      settings: target.serverConfig.settings,
      policy: target.serverConfig.managedPolicy,
      canWrite: sessionHasScope(
        get(environmentSession.sessionStateAtom(target.environmentId)),
        AuthSettingsWriteScope,
      ),
    }));
}).pipe(Atom.withLabel("nitro:quiet-hours-servers"));

/** The only server's time zone, or null. Its settings carry none; the schedule list reports it. */
const quietHoursZoneAtom = Atom.make((get) => {
  const servers = get(quietHoursServersAtom);
  const [only] = servers.length === 1 ? servers : [];
  if (only === undefined) return null;
  const { environmentId } = only;
  const schedules = get(serverEnvironment.scheduledTasksLive({ environmentId, input: {} }));
  return AsyncResult.getOrElse(schedules, () => null)?.timeZone ?? null;
}).pipe(Atom.withLabel("nitro:quiet-hours-zone"));

type QuietHoursPatch =
  | { readonly phoneQuietHoursEnabled: boolean }
  | { readonly phoneQuietHoursFrom: string }
  | { readonly phoneQuietHoursTo: string };

function TimeRow(props: {
  readonly title: string;
  readonly value: string;
  readonly onPress?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const row = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        minHeight: 48,
        paddingLeft: 18,
        paddingRight: 18,
      }}
    >
      <Text fontSize={17} color={theme.foreground}>
        {props.title}
      </Text>
      <Text fontSize={17} color={props.onPress ? theme.primaryText : theme.secondary}>
        {props.value}
      </Text>
    </View>
  );
  return props.onPress ? <Pressable onPress={props.onPress}>{row}</Pressable> : row;
}

/** One switch and two times, shown for every connected server and written to each one. */
function QuietHoursSection() {
  const m = useMessages();
  const servers = useAtomValue(quietHoursServersAtom);
  const onlyZone = useAtomValue(quietHoursZoneAtom);
  const shared = sharedQuietHours(servers.map((server) => server.settings));
  if (shared === null) return null;

  const writers = (key: "phoneQuietHoursEnabled" | "phoneQuietHoursFrom" | "phoneQuietHoursTo") =>
    servers.filter((server) => server.canWrite && !isManagedSettingPath(server.policy, key));
  const save = async (targets: ReturnType<typeof writers>, patch: QuietHoursPatch) => {
    const results = await Promise.all(
      targets.map(({ environmentId }) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          { environmentId, input: { patch } },
          { reportFailure: false },
        ),
      ),
    );
    if (results.some((r) => r._tag === "Failure" && !isAtomCommandInterrupted(r))) {
      void showAlert(mNow(msg("Couldn't save quiet hours")), "", [{ title: mNow(msg("OK")) }]);
    }
  };
  const editTime = async (
    key: "phoneQuietHoursFrom" | "phoneQuietHoursTo",
    title: string,
    current: string | null,
  ) => {
    const typed = await prompt({
      title,
      initialValue: current ?? "",
      confirmText: mNow(msg("Save")),
    });
    if (typed === undefined) return;
    const time = quietHoursTime(typed);
    if (time === null) {
      void showAlert(mNow(msg("Enter a time as HH:MM.")), "", [{ title: mNow(msg("OK")) }]);
      return;
    }
    await save(
      writers(key),
      key === "phoneQuietHoursFrom" ? { phoneQuietHoursFrom: time } : { phoneQuietHoursTo: time },
    );
  };

  const mixed = m(msg("Mixed"));
  const enabledWriters = writers("phoneQuietHoursEnabled");
  const timeRow = (
    key: "phoneQuietHoursFrom" | "phoneQuietHoursTo",
    title: string,
    value: string | null,
  ) => (
    <TimeRow
      title={title}
      value={value ?? mixed}
      onPress={writers(key).length > 0 ? () => void editTime(key, title, value) : undefined}
    />
  );

  const clock = quietHoursClock(servers.length, onlyZone, m);
  return (
    <GroupedSection {...(clock === null ? {} : { footer: clock })}>
      {enabledWriters.length > 0 ? (
        <ToggleRow
          title={m(msg("Quiet hours"))}
          {...(shared.enabled === null ? { description: mixed } : {})}
          value={shared.enabled === true}
          onChange={(value) => void save(enabledWriters, { phoneQuietHoursEnabled: value })}
        />
      ) : (
        <TimeRow
          title={m(msg("Quiet hours"))}
          value={shared.enabled === null ? mixed : shared.enabled ? m(msg("On")) : m(msg("Off"))}
        />
      )}
      {timeRow(
        "phoneQuietHoursFrom",
        m(msg({ context: "start time of quiet hours" })`From`),
        shared.from,
      )}
      {timeRow("phoneQuietHoursTo", m(msg({ context: "end time of quiet hours" })`To`), shared.to)}
    </GroupedSection>
  );
}

/** Settings → Notifications: Device Notifications and iOS Live Activities / Android Live Updates. */
export function NotificationsScreen() {
  const m = useMessages();
  const account = useAtomValue(cloudAccountAtom);
  const accountLoaded = useAtomValue(cloudAccountLoadedAtom);
  const registration = useAtomValue(pushRegistrationAtom);
  const preferences = useAtomValue(preferencesAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [permission, setPermission] = useState<NotificationPermission | "checking">("checking");
  const [requesting, setRequesting] = useState(false);
  const [liveActivityUpdating, setLiveActivityUpdating] = useState(false);
  const [savingOnlyWhenNeeded, setSavingOnlyWhenNeeded] = useState(false);
  const liveActivityWriteInFlight = useRef(false);

  const isAndroid = Platform.OS === "android";
  const supportsAndroidLiveUpdateSettings = isAndroidLiveUpdateSettingsSupported();
  const isSignedIn = account !== null;
  const environmentCount = catalog.entries.size;

  useEffect(() => {
    let current = true;
    const read = () =>
      void readNotificationPermission().then((next) => {
        if (current) setPermission(next);
      });
    read();
    const stop = onAppStateChange((state) => {
      if (state === "active") read();
    });
    return () => {
      current = false;
      stop();
    };
  }, []);

  const promptSignInForLiveActivities = async () => {
    const choice = await showAlert(
      mNow(msg`Sign in to ${{ product: "T3 Connect" }}`),
      mNow(
        msg`Live Activity updates require ${{ product: "T3 Connect" }} so relay can deliver updates to this device.`,
      ),
      [{ title: mNow(msg("Cancel")), style: "cancel" }, { title: mNow(msg("Continue")) }],
    );
    if (choice === 1) openAccount();
  };

  const enableNotifications = async () => {
    if (!isSignedIn) {
      const choice = await showAlert(
        mNow(msg`Sign in to ${{ product: "T3 Connect" }}`),
        mNow(
          msg`Notifications require ${{ product: "T3 Connect" }} so the relay can deliver them to this device.`,
        ),
        [{ title: mNow(msg("Cancel")), style: "cancel" }, { title: mNow(msg("Continue")) }],
      );
      if (choice === 1) openAccount();
      return;
    }
    if (permission === "denied") {
      await alertOpenSettings(
        mNow(msg("Notifications disabled")),
        mNow(msg("Notifications were denied for this app. Open Settings to enable them.")),
      );
      return;
    }
    setRequesting(true);
    const next = await requestNotificationPermission().catch(() => null);
    setRequesting(false);
    if (next === null) {
      void showAlert(
        mNow(msg("Notifications unavailable")),
        mNow(msg("Could not request notification permission.")),
      );
      return;
    }
    setPermission(next);
    if (next === "denied") {
      void showAlert(
        mNow(msg("Notifications disabled")),
        mNow(msg("Notifications were not enabled.")),
      );
      return;
    }
    const { status, withPushToken } = appAtomRegistry.get(pushRegistrationAtom);
    if (next === "granted" && !(status === "registered" && withPushToken)) {
      void showAlert(
        mNow(msg("Couldn't finish enabling notifications")),
        mNow(
          msg`Notification access was granted, but this device could not be registered with ${{ product: "T3 Connect" }}. Notifications will start once registration succeeds.`,
        ),
      );
    }
  };

  const onNotificationsChange = (value: boolean) => {
    if (value) {
      void enableNotifications();
      return;
    }
    void alertOpenSettings(
      mNow(msg("Disable notifications")),
      mNow(msg`Open system Settings to disable notifications for ${{ product: "RuCode" }}.`),
    );
  };

  const onOnlyWhenNeededChange = async (notificationsOnlyWhenNeeded: boolean) => {
    setSavingOnlyWhenNeeded(true);
    try {
      // The switch reads memory, so the relay follows it even if the file write fails.
      await savePreferences({ notificationsOnlyWhenNeeded }).catch(() => undefined);
      if (!(await refreshPushRegistration())) {
        void showAlert(
          mNow(msg("Couldn't update notifications")),
          mNow(
            msg`Your choice is saved, but this device could not reach ${{ product: "T3 Connect" }}. It will apply the next time you open the app.`,
          ),
        );
      }
    } finally {
      setSavingOnlyWhenNeeded(false);
    }
  };

  const onLiveActivitiesChange = async (enabled: boolean) => {
    if (liveActivityWriteInFlight.current) return;
    if (enabled && !isSignedIn) {
      await promptSignInForLiveActivities();
      return;
    }

    liveActivityWriteInFlight.current = true;
    setLiveActivityUpdating(true);
    try {
      if (enabled && isAndroid) {
        const nextPerm = await requestNotificationPermission().catch(() => null);
        if (nextPerm === null) {
          void showAlert(
            mNow(msg("Ongoing activity unavailable")),
            mNow(msg("Could not enable agent notifications.")),
          );
          return;
        }
        setPermission(nextPerm);
        if (nextPerm !== "granted") {
          await alertOpenSettings(
            mNow(msg("Notification permission needed")),
            mNow(msg("Enable notifications in system Settings to show ongoing agent activity.")),
          );
          return;
        }
      }

      const clerkToken = isSignedIn ? await readPushSessionClerkToken() : null;
      if (enabled && !clerkToken) {
        await promptSignInForLiveActivities();
        return;
      }

      const { someUnsupported } = await applyLiveActivityUpdatesPreference({
        enabled,
        previousEnabled: preferences.liveActivitiesEnabled,
        clerkToken,
      });

      if (someUnsupported) {
        void showAlert(
          mNow(msg("Some environments need an update")),
          mNow(
            msg(
              "The device preference was saved. Update older environment servers to apply the setting there.",
            ),
          ),
        );
      } else if (enabled) {
        if (appAtomRegistry.get(pushRegistrationAtom).status === "registered") {
          void showAlert(
            isAndroid
              ? mNow(msg("Ongoing activity enabled"))
              : mNow(msg("Live Activities enabled")),
            environmentCount > 0
              ? mNow(msg("Agent activity updates are enabled for eligible environments."))
              : mNow(
                  msg(
                    "Agent activity updates are enabled. Add an environment to start receiving updates.",
                  ),
                ),
          );
        } else {
          void showAlert(
            mNow(msg("Couldn't finish enabling activity updates")),
            mNow(
              msg`This device could not be registered with ${{ product: "T3 Connect" }}, so activity updates won't appear yet. They'll start once registration succeeds.`,
            ),
          );
        }
      }
    } catch (error) {
      if (isLiveActivityEnvironmentUpdateError(error)) {
        void showAlert(
          mNow(msg("Some environments were updated")),
          mNow(
            msg`The device setting was not saved. The new setting was applied to: ${{ environments: error.updatedEnvironments.join(", ") }}.`,
          ),
        );
      } else {
        void showAlert(
          isAndroid
            ? mNow(msg("Ongoing activity unavailable"))
            : mNow(msg("Live Activities unavailable")),
          error instanceof Error
            ? (errorDisplayMessage(error, mNow) ?? error.message)
            : mNow(msg("Could not enable agent activity updates.")),
        );
      }
    } finally {
      liveActivityWriteInFlight.current = false;
      setLiveActivityUpdating(false);
    }
  };

  const notificationsReady = registration.status === "registered" && registration.withPushToken;
  const deviceRegistered = registration.status === "registered";
  const liveActivityTitle = isAndroid
    ? supportsAndroidLiveUpdateSettings
      ? m(msg("Agent Live Updates"))
      : m(msg("Ongoing Agent Activity"))
    : m(msg("Live Activity Updates"));
  const liveActivityDescription = isAndroid
    ? m(msg("Show running agents and pending approvals in an ongoing notification"))
    : m(msg("Show running agents and pending approvals on the Lock Screen and Dynamic Island"));
  const liveActivityChecked =
    !accountLoaded || !preferencesLoaded
      ? null
      : isSignedIn &&
        (preferences.liveActivitiesEnabled || liveActivityUpdating) &&
        deviceRegistered;

  return (
    <SettingsPage>
      <GroupedSection title={m(msg("Agent activity"))}>
        <ToggleRow
          title={m(msg("Device Notifications"))}
          description={m(
            msg("Approvals, questions and finished work, from every environment on your account"),
          )}
          value={permission === "checking" ? null : permission === "granted" && notificationsReady}
          disabled={!accountLoaded || requesting}
          onChange={onNotificationsChange}
        />
        <ToggleRow
          title={m(msg("Only when a thread needs you"))}
          description={m(msg("Approvals, questions and failures. Finished turns stay quiet."))}
          value={preferencesLoaded ? preferences.notificationsOnlyWhenNeeded : null}
          disabled={savingOnlyWhenNeeded}
          onChange={(value) => void onOnlyWhenNeededChange(value)}
        />
        <ToggleRow
          title={liveActivityTitle}
          description={liveActivityDescription}
          value={liveActivityChecked}
          disabled={!accountLoaded || !preferencesLoaded || liveActivityUpdating}
          onChange={(value) => void onLiveActivitiesChange(value)}
        />
        {/* The switch reads off until this device registers, so it cannot turn a saved preference off. */}
        {(!isSignedIn || !deviceRegistered) &&
        accountLoaded &&
        preferencesLoaded &&
        preferences.liveActivitiesEnabled ? (
          <ActionRow
            icon="bolt.circle"
            title={m(msg("Turn off Live Activity preference"))}
            disabled={liveActivityUpdating}
            onPress={() => void onLiveActivitiesChange(false)}
          />
        ) : null}
        {supportsAndroidLiveUpdateSettings ? (
          <ActionRow
            icon="bolt.circle"
            title={m(msg("Live Update Settings"))}
            onPress={() => {
              if (!t3Platform().openAndroidLiveUpdateSettings()) {
                void showAlert(
                  mNow(msg("Couldn't open Settings")),
                  mNow(
                    msg`Open Android Settings, select ${{ product: "RuCode" }}, then enable Live Updates in Notifications.`,
                  ),
                );
              }
            }}
          />
        ) : null}
      </GroupedSection>
      {!isSignedIn && accountLoaded ? (
        <Note>
          {m(msg`Sign in to ${{ product: "T3 Connect" }} to receive notifications on this device.`)}
        </Note>
      ) : null}
      <QuietHoursSection />
    </SettingsPage>
  );
}
