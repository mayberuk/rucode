import {
  backgroundCompactionDescription,
  managedCapabilityDenial,
} from "@t3tools/client-runtime/contract-labels";
import { useAuth } from "@clerk/react";
import { TriangleAlertIcon, XIcon } from "lucide-react";
import { hiddenSettingInUse, hiddenSettingsVisible } from "@t3tools/client-runtime/hidden-settings";
import { T, useGT, useMessages } from "gt-react";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { isElectron } from "~/env";
import {
  updateClientSettings,
  useClientSettings,
  useClientSettingsHydrationStatus,
} from "~/hooks/useSettings";
import { isMacPlatform } from "~/lib/utils";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsPageContainer, SettingsRow, SettingsSection, SettingResetButton } from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings, useScopedSettingsMixed } from "./useScopedSettings";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { firstManagedDenial, usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { hasDesktopNotifications, hasNotificationSound } from "~/threadNotifications";
import { threadPopoutsSupported } from "~/threadPopoutStore";
import { useNotificationMode } from "./useNotificationMode";
import { Link } from "@tanstack/react-router";
import { DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT, MAX_WORKFLOW_SKIPPED_RUNS_KEPT } from "@t3tools/contracts/settings";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";


export function LabsSettingsPanel() {
  const subsection = useSettingsSubsection();
  return (
    <SettingsPageContainer banner={<LabsNotice />}>
      <SettingsSection {...subsection("beta")}>
        <ThreadGroupsRow />
        <BroadcastModeRow />
        {threadPopoutsSupported ? <ThreadPopoutWindowsRow /> : null}
        {/* Clerk is only mounted when this build has T3 Connect. */}
        {hasCloudPublicConfig() ? <GuestLinksRowWithSignIn /> : <GuestLinksRow />}
        <WorkflowsRow />
<<<<<<< ours
        <WorkflowSkippedRunsRow />
        <ReviewAskRow />
        <WhoseTurnCardRow />
||||||| base
        <WorkflowSkippedRunsRow />
=======
>>>>>>> theirs
        <BackgroundCompactionRow />
        {isElectron && !isMacPlatform(navigator.platform) ? <KeepRunningInTrayRow /> : null}
        <DeleteOldToolCallsRow />
        <ThreadFactsRow />
      </SettingsSection>
      <HiddenSettingsSection />
    </SettingsPageContainer>
  );
}

<<<<<<< ours
function ThreadFactsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("thread-facts-beta")}
      settingKeys={["threadFactsEnabled"]}
      description={gt`Give the agent a short card of this thread's worktree, branch, linked pull requests and issues on each turn, and again after its context is compacted.`}
      control={
        <ScopedSwitch
          settingKeys={["threadFactsEnabled"]}
          checked={settings.threadFactsEnabled}
          onCheckedChange={(checked) => updateSettings({ threadFactsEnabled: Boolean(checked) })}
          aria-label={gt`Thread facts`}
        />
      }
    />
||||||| base
=======
function HiddenSettingsSection() {
  const subsection = useSettingsSubsection();
  const visible = useClientSettings(hiddenSettingsVisible);
  const canHide = useClientSettings((settings) => !hiddenSettingInUse(settings));
  if (!visible) return null;
  return (
    <SettingsSection
      {...subsection("hidden-settings")}
      headerAction={
        canHide ? (
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => void updateClientSettings({ hiddenSettingsUnlocked: false })}
          >
            <T>Hide again</T>
          </Button>
        ) : null
      }
    >
      <FoldBackgroundUpdatesRow />
    </SettingsSection>
>>>>>>> theirs
  );
}

function LabsNotice() {
  const gt = useGT();
  const hydrationStatus = useClientSettingsHydrationStatus();
  const dismissed = useClientSettings((settings) => settings.labsWarningAccepted);
  if (hydrationStatus === "pending" || dismissed) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <TriangleAlertIcon />
      <AlertTitle>
        <T>These are EXPERIMENTAL features.</T>
      </AlertTitle>
      <AlertDescription>
        <T>Things here can break, change and disappear at any point</T>
      </AlertDescription>
      <AlertAction>
        <Button
          aria-label={gt`Dismiss`}
          onClick={() => void updateClientSettings({ labsWarningAccepted: true })}
          size="icon-xs"
          variant="ghost-muted"
        >
          <XIcon />
        </Button>
      </AlertAction>
    </Alert>
  );
}

function ThreadGroupsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("thread-groups")}
      settingKeys={["threadGroupsEnabled"]}
      description={gt`Group related threads together in the sidebar.`}
      control={
        <ScopedSwitch
          settingKeys={["threadGroupsEnabled"]}
          checked={settings.threadGroupsEnabled}
          onCheckedChange={(checked) => updateSettings({ threadGroupsEnabled: Boolean(checked) })}
          aria-label={gt`Thread groups`}
        />
      }
    />
  );
}

function BroadcastModeRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("broadcast-mode")}
      devicePreference
      description={gt`Mask emails, IP addresses, and API keys on screen.`}
      control={
        <Switch
          checked={settings.broadcastMode}
          onCheckedChange={(broadcastMode) => updateSettings({ broadcastMode })}
          aria-label={searchableSetting("broadcast-mode").title}
        />
      }
    />
  );
}

function KeepRunningInTrayRow() {
  const searchableSetting = useSearchableSetting();
  const { mode, setMode, requesting, permissionMessage } = useNotificationMode();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("keep-running-in-tray")}
      devicePreference
      description={
        navigator.platform.toLowerCase().includes("linux")
          ? gt`Keep RuCode in the system tray when closed. Quits normally if no tray exists.`
          : gt`Keep RuCode in the system tray when closed so agents stay active.`
      }
      status={permissionMessage}
      control={
        <>
          {settings.keepRunningInTray && !hasDesktopNotifications(mode) ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={requesting}
              onClick={() =>
                void setMode(
                  hasNotificationSound(mode) ? "notifications-and-sound" : "notifications",
                )
              }
            >
              <T>Turn on notifications</T>
            </Button>
          ) : null}
          <Switch
            checked={settings.keepRunningInTray}
            onCheckedChange={(checked) => updateSettings({ keepRunningInTray: Boolean(checked) })}
            aria-label={gt`Keep running in tray`}
          />
        </>
      }
    />
  );
}

function ThreadPopoutWindowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("thread-popout-windows")}
      devicePreference
      description={gt`Open any thread in its own window from the header or right-click menu.`}
      control={
        <Switch
          checked={settings.threadPopoutWindowsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ threadPopoutWindowsEnabled: Boolean(checked) })
          }
          aria-label={gt`Thread pop-out windows`}
        />
      }
    />
  );
}

function FoldBackgroundUpdatesRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("fold-background-updates")}
      devicePreference
      description={gt`Collapse short subagent and PR updates once a newer reply arrives.`}
      control={
        <Switch
          checked={settings.foldBackgroundUpdates}
          onCheckedChange={(checked) => updateSettings({ foldBackgroundUpdates: Boolean(checked) })}
          aria-label={gt`Fold background updates`}
        />
      }
    />
  );
}

/** Signed out of T3 Connect, the row offers to sign in instead of its switch. */
function GuestLinksRowWithSignIn() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const { isSignedIn } = useAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  // `isSignedIn` is undefined until Clerk loads.
  if (isSignedIn !== false) return <GuestLinksRow />;
  return (
    <SettingsRow
      {...searchableSetting("guest-links")}
      description={gt`Let guests watch and suggest messages. Sign in to T3 Connect to enable.`}
      control={
        <Button size="sm" variant="outline" onClick={openAuthPrompt}>
          <T>Sign in</T>
        </Button>
      }
    />
  );
}

function GuestLinksRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const messages = useMessages();
  const scope = useOptionalSettingsScope();
  const primaryPolicy = usePrimaryManagedPolicy();
  // Guests arrive through T3 Connect, so a policy that turns Connect off turns this off too.
  const connectDenial = firstManagedDenial(
    scope
      ? scope.connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy)
      : [primaryPolicy],
    (policy) => managedCapabilityDenial(policy, "connect", messages),
  );
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("guest-links")}
      settingKeys={["guestSharingEnabled"]}
      // Turning guest links off still works without T3 Connect.
      managed={settings.guestSharingEnabled ? undefined : connectDenial}
      description={gt`Let guests watch and suggest messages.`}
      control={
        <ScopedSwitch
          settingKeys={["guestSharingEnabled"]}
          checked={settings.guestSharingEnabled}
          onCheckedChange={(checked) => updateSettings({ guestSharingEnabled: Boolean(checked) })}
          aria-label={gt`Guest links`}
        />
      }
    />
  );
}

function WorkflowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflows-beta")}
      settingKeys={["workflowsEnabled"]}
      description={gt`Run workflows from this server's workflows folder via the command palette.`}
      control={
        <ScopedSwitch
          settingKeys={["workflowsEnabled"]}
          checked={settings.workflowsEnabled}
          onCheckedChange={(checked) => updateSettings({ workflowsEnabled: Boolean(checked) })}
          aria-label={gt`Workflows`}
        />
      }
    />
  );
}

<<<<<<< ours
function ReviewAskRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("review-ask-beta")}
      settingKeys={["reviewAskEnabled"]}
      description={gt`When a merge request's pipeline passes, offer to ask a reviewer in Slack from above the composer. Nothing is sent until you click Send. Web and desktop only.`}
      control={
        <ScopedSwitch
          settingKeys={["reviewAskEnabled"]}
          checked={settings.reviewAskEnabled}
          onCheckedChange={(checked) => updateSettings({ reviewAskEnabled: Boolean(checked) })}
          aria-label={gt`Ask for review`}
        />
      }
    />
  );
}

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

function WorkflowSkippedRunsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["workflowSkippedRunsKept"]);
  const gt = useGT();
  if (!settings.workflowsEnabled) return null;
  const kept = settings.workflowSkippedRunsKept;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflow-skipped-runs")}
      settingKeys={["workflowSkippedRunsKept"]}
      description={gt`How many skipped runs each workflow keeps in its history. Older skipped runs are deleted; runs that did something are always kept.`}
      resetAction={
        mixed || kept !== DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT ? (
          <SettingResetButton
            ariaLabel={gt`Reset skipped runs kept to default`}
            onClick={() =>
              updateSettings({ workflowSkippedRunsKept: DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT })
            }
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : kept}
            min={0}
            max={MAX_WORKFLOW_SKIPPED_RUNS_KEPT}
            format={NO_GROUPING}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || !Number.isInteger(value) || (!mixed && value === kept)) return;
              updateSettings({ workflowSkippedRunsKept: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Skipped runs kept`}
                placeholder={mixed ? gt`Mixed` : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}

||||||| base
const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

function WorkflowSkippedRunsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["workflowSkippedRunsKept"]);
  const gt = useGT();
  if (!settings.workflowsEnabled) return null;
  const kept = settings.workflowSkippedRunsKept;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflow-skipped-runs")}
      settingKeys={["workflowSkippedRunsKept"]}
      description={gt`How many skipped runs each workflow keeps in its history. Older skipped runs are deleted; runs that did something are always kept.`}
      resetAction={
        mixed || kept !== DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT ? (
          <SettingResetButton
            ariaLabel={gt`Reset skipped runs kept to default`}
            onClick={() =>
              updateSettings({ workflowSkippedRunsKept: DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT })
            }
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : kept}
            min={0}
            max={MAX_WORKFLOW_SKIPPED_RUNS_KEPT}
            format={NO_GROUPING}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || !Number.isInteger(value) || (!mixed && value === kept)) return;
              updateSettings({ workflowSkippedRunsKept: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Skipped runs kept`}
                placeholder={mixed ? gt`Mixed` : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}

=======
>>>>>>> theirs
function BackgroundCompactionRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const m = useMessages();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("background-compaction-beta")}
      settingKeys={["backgroundCompactionEnabled"]}
      description={m(backgroundCompactionDescription)}
      control={
        <ScopedSwitch
          settingKeys={["backgroundCompactionEnabled"]}
          checked={settings.backgroundCompactionEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ backgroundCompactionEnabled: Boolean(checked) })
          }
          aria-label={gt`Background compaction`}
        />
      }
    />
  );
}

<<<<<<< ours
function McpGatewayRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("mcp-gateway-beta")}
      settingKeys={["mcpGatewayEnabled"]}
      description={gt`RuCode handles HTTP MCP sign-in. Sign in again here if you signed in elsewhere. Once RuCode knows the tools, Claude starts command servers on first use. To start a server every session, use Settings → Tools. Changes apply when the agent restarts.`}
      control={
        <ScopedSwitch
          settingKeys={["mcpGatewayEnabled"]}
          checked={settings.mcpGatewayEnabled}
          onCheckedChange={(checked) => updateSettings({ mcpGatewayEnabled: Boolean(checked) })}
          aria-label={gt`MCP gateway`}
        />
      }
    />
  );
}

function WhoseTurnCardRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("reviewdesk-whose-turn")}
      settingKeys={["reviewdeskQueueCardEnabled"]}
      description={gt`Show the merge requests waiting on you when an agent runs reviewdesk queue --mine.`}
      control={
        <ScopedSwitch
          settingKeys={["reviewdeskQueueCardEnabled"]}
          checked={settings.reviewdeskQueueCardEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ reviewdeskQueueCardEnabled: Boolean(checked) })
          }
          aria-label={gt`Whose turn from reviewdesk`}
        />
      }
    />
  );
}

function SimlockHostsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("simlock-hosts")}
      settingKeys={["simlockDeviceHostsEnabled"]}
      description={
        <T>
          Let the Device panel lease simulators and emulators from your own{" "}
          <a
            href="https://incubator.callstack.com/simlock/"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            Simlock
          </a>{" "}
          pool, added in{" "}
          <Link to="/settings/devices" className="underline underline-offset-2">
            Devices
          </Link>
          . An alpha that may change or break. RuCode never installs Simlock.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["simlockDeviceHostsEnabled"]}
          checked={settings.simlockDeviceHostsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ simlockDeviceHostsEnabled: Boolean(checked) })
          }
          aria-label={gt`Simlock device hosts`}
        />
      }
    />
  );
}

/** Shows only when every machine in scope is a Mac, since only macOS servers honor it. */
function FastWorktreeCheckoutRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("worktree-fast-checkout")}
      settingKeys={["fastWorktreeCheckout"]}
      description={gt`On a Mac, clone new worktrees from a checkout cached in the RuCode home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.`}
      control={
        <ScopedSwitch
          settingKeys={["fastWorktreeCheckout"]}
          checked={settings.fastWorktreeCheckout}
          onCheckedChange={(checked) => updateSettings({ fastWorktreeCheckout: Boolean(checked) })}
          aria-label={gt`Fast worktree checkout`}
        />
      }
    />
  );
}

||||||| base
function McpGatewayRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("mcp-gateway-beta")}
      settingKeys={["mcpGatewayEnabled"]}
      description={gt`RuCode handles HTTP MCP sign-in. Sign in again here if you signed in elsewhere. Once RuCode knows the tools, Claude starts command servers on first use. To start a server every session, use Settings → Tools. Changes apply when the agent restarts.`}
      control={
        <ScopedSwitch
          settingKeys={["mcpGatewayEnabled"]}
          checked={settings.mcpGatewayEnabled}
          onCheckedChange={(checked) => updateSettings({ mcpGatewayEnabled: Boolean(checked) })}
          aria-label={gt`MCP gateway`}
        />
      }
    />
  );
}

function SimlockHostsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("simlock-hosts")}
      settingKeys={["simlockDeviceHostsEnabled"]}
      description={
        <T>
          Let the Device panel lease simulators and emulators from your own{" "}
          <a
            href="https://incubator.callstack.com/simlock/"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            Simlock
          </a>{" "}
          pool, added in{" "}
          <Link to="/settings/devices" className="underline underline-offset-2">
            Devices
          </Link>
          . An alpha that may change or break. RuCode never installs Simlock.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["simlockDeviceHostsEnabled"]}
          checked={settings.simlockDeviceHostsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ simlockDeviceHostsEnabled: Boolean(checked) })
          }
          aria-label={gt`Simlock device hosts`}
        />
      }
    />
  );
}

/** Shows only when every machine in scope is a Mac, since only macOS servers honor it. */
function FastWorktreeCheckoutRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("worktree-fast-checkout")}
      settingKeys={["fastWorktreeCheckout"]}
      description={gt`On a Mac, clone new worktrees from a checkout cached in the RuCode home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.`}
      control={
        <ScopedSwitch
          settingKeys={["fastWorktreeCheckout"]}
          checked={settings.fastWorktreeCheckout}
          onCheckedChange={(checked) => updateSettings({ fastWorktreeCheckout: Boolean(checked) })}
          aria-label={gt`Fast worktree checkout`}
        />
      }
    />
  );
}

=======
>>>>>>> theirs
function DeleteOldToolCallsRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.deleteOldToolCalls !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("delete-old-tool-calls")}
      settingKeys={["deleteOldToolCalls"]}
      description={gt`Permanently delete outdated tool calls from old threads.`}
      control={
        <ScopedSwitch
          settingKeys={["deleteOldToolCalls"]}
          checked={settings.deleteOldToolCalls}
          onCheckedChange={(checked) => updateSettings({ deleteOldToolCalls: Boolean(checked) })}
          aria-label={gt`Delete old tool calls`}
        />
      }
    />
  );
}
