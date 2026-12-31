import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import type { WorktreeSubmodules } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useNavigate, Link } from "@tanstack/react-router";
import { T, useGT, useMessages, msg } from "gt-react";
import { useClientSettings } from "../../hooks/useSettings";
import {
  defaultModelSelectionsAreMixed,
  getCustomModelOptionsByInstance,
} from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { firstManagedDenial } from "../../state/managedPolicy";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { resolveEnvModeLabel, WORKTREE_SUBMODULES_LABELS } from "../BranchToolbar.logic";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { PULL_REQUEST_MERGE_METHOD_LABELS } from "../pullRequest/pullRequestDetail.logic";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { Switch } from "../ui/switch";
import {
  resolveDefaultModelSettingsPresentation,
  accountPoolLabel,
  projectPoolOptions,
} from "./ProjectDefaultsSettings.logic";
import type { ProjectSettingsCategory } from "./ProjectSettingsPanel";
import { ProjectSourceControlAccountRow } from "./SourceControlAccountSettings";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingSource,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useAtomValue } from "@effect/atom-react";
import type { AccountPoolKey, AccountProvider } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import { resolveThreadPool } from "@t3tools/shared/accountPools";
import { useState } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { accountPools } from "../../state/accountPools";
import { environmentPoolBook, hasNoPools } from "@t3tools/client-runtime/state/accountPools";
import { accountPoolCopy } from "../../state/accountPoolCopy";
import { useRetainedValue } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { useReadTimedOut } from "../usage/UsageSpendView";
import { applyPendingScopedWrites, pendingScopedWritesAtom } from "./scopedSettings";

const WORKTREE_SUBMODULES_OPTIONS = ["recursive", "top-level", "none"] as const;
function isWorktreeSubmodules(value: string | null): value is WorktreeSubmodules {
  return value !== null && (WORKTREE_SUBMODULES_OPTIONS as readonly string[]).includes(value);
}

export function ProjectDefaultsSettings({ category }: { category: ProjectSettingsCategory }) {
  const subsection = useSettingsSubsection();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { scope, target, targets, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const clientSettings = useClientSettings();
  const updateSettings = useUpdateScopedSettings();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);
  const presentation = resolveDefaultModelSettingsPresentation(
    {
      entries,
      providers,
      settings,
      projectId: target?.projectId ?? null,
    },
    m,
  );
  const selection = presentation.selection;
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const activeEntry = entries.find((entry) => entry.instanceId === selection?.instanceId);
  const mixedModel = defaultModelSelectionsAreMixed(
    clientSettings,
    targets.map((candidate) => ({
      projectId: candidate.projectId,
      settings: candidate.settings,
      providers: providersByEnvironment.get(candidate.environmentId) ?? EMPTY_SERVER_PROVIDERS,
    })),
  );
  const automaticModel =
    targets.length > 0 &&
    targets.every((candidate) => candidate.settings.defaultModelSelection === null);
  const mixedFallback = useScopedSettingsMixed(["fallbackModelSelection"]);
  const fallbackSelection = settings.fallbackModelSelection ?? selection;
  const fallbackEntry = entries.find((entry) => entry.instanceId === fallbackSelection?.instanceId);
  const fallbackModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    fallbackSelection?.instanceId,
    fallbackSelection?.model,
    { keepHiddenSelection: settings.fallbackModelSelection !== null && !mixedFallback },
  );
  const mixedPermissions = useScopedSettingsMixed(["defaultRuntimeMode"]);
  const PermissionIcon = runtimeModeConfig[settings.defaultRuntimeMode].icon;
  const mixedWorkspace = useScopedSettingsMixed(["defaultThreadEnvMode"]);
  const mixedAutoPull = useScopedSettingsMixed(["defaultAutoPull"]);
  const mixedAgentCredits = useScopedSettingsMixed(["removeAgentCreditsOnMerge"]);
  const mixedMergeMethod = useScopedSettingsMixed(["pullRequestMergeMethod"]);
  const modelSource = useScopedSettingSource(["defaultModelSelection"]);
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  // A repository's account is a setting of its environment, so its checkouts there share one row.
  const accountTargets = targets.flatMap((candidate, index) =>
    candidate.projectId === null ||
    targets.findIndex((other) => other.environmentId === candidate.environmentId) !== index
      ? []
      : [{ ...candidate, projectId: candidate.projectId }],
  );
  const unavailable = connectedEnvironments.length === 0;
  const effective = target
    ? resolveProjectSettings(target.settings, null, null, null).settings
    : null;

  const modelDisabledReason = useScopedModelDisabledReason(
    "defaultModelSelection",
    settings,
    entries,
  );
  const effortDisabledReason = selection
    ? modelDisabledReason(selection.instanceId, selection.model)
    : null;

  const setModel = (value: ModelSelection | null) => {
    const reason = value ? modelDisabledReason(value.instanceId, value.model) : null;
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt`Default model not saved`,
        description: reason,
      });
      return;
    }
    updateSettings({ defaultModelSelection: value });
  };

  const modelRow = (
    <SettingsRow
      serverScoped
      settingKeys={["defaultModelSelection"]}
      mixed={mixedModel}
      id="default-model"
      title={gt`Model`}
      description={
        isProjectScope
          ? gt`Model for new threads in this project.`
          : !unavailable && modelSource !== "project" && automaticModel && !mixedModel && selection
            ? gt`New threads use the current thread’s model or your last pick, then the model shown here. Projects can override this.`
            : gt`Default model for new threads. Projects can override it.`
      }
      status={
        mixedModel
          ? automaticModel
            ? gt`Automatic defaults differ. Select one environment or choose a shared model to edit effort.`
            : gt`Defaults differ. Select one environment or choose a shared model to edit effort.`
          : (presentation.providerNote ?? effortDisabledReason)
      }
      resetAction={
        settings.defaultModelSelection !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset default model to default`}
            onClick={() => setModel(null)}
          />
        ) : null
      }
      control={
        selection ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={representative?.environmentId ?? null}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={modelOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              settingLabel={gt`Default model`}
              {...(mixedModel
                ? {
                    triggerLabel: automaticModel
                      ? gt`Automatic (mixed)`
                      : gt({ context: "values differ across targets" })`Mixed`,
                  }
                : {})}
              getModelDisabledReason={modelDisabledReason}
              onOpenProviderSetup={(instanceId) => {
                if (representative)
                  void navigate({
                    to: "/settings/providers",
                    search: { environmentId: representative.environmentId, instanceId },
                  });
              }}
              onInstanceModelChange={(instanceId, model) =>
                setModel(
                  pickModelSelection(mixedModel ? null : selection, instanceId, model, entries),
                )
              }
            />
            {!mixedModel && !presentation.providerNote && !effortDisabledReason && activeEntry ? (
              <TraitsPicker
                provider={activeEntry.driverKind}
                models={activeEntry.models}
                model={selection.model}
                modelOptions={selection.options ?? []}
                closeOnClick={false}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  setModel(createModelSelection(selection.instanceId, selection.model, options))
                }
              />
            ) : null}
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">
            {mixedModel
              ? gt({ context: "values differ across targets" })`Mixed`
              : gt`No providers available`}
          </span>
        )
      }
    />
  );
  const workspaceRow = (
    <SettingsRow
      serverScoped
      settingKeys={["defaultThreadEnvMode"]}
      mixed={mixedWorkspace}
      id={searchableSetting("new-threads").id}
      title={gt`Workspace`}
      description={
        isProjectScope
          ? gt`Where new threads in this project start.`
          : gt`Where new threads start. Projects and their t3.json can override it.`
      }
      resetAction={
        !isProjectScope && settings.defaultThreadEnvMode !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset default workspace to default`}
            onClick={() => updateSettings({ defaultThreadEnvMode: null })}
          />
        ) : null
      }
      control={
        <Select
          value={mixedWorkspace ? null : (effective?.defaultThreadEnvMode ?? null)}
          onValueChange={(value) => {
            if (value === "local" || value === "worktree")
              updateSettings({ defaultThreadEnvMode: value });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Default workspace`}>
            <SelectValue>
              {(value: string | null) =>
                value === "local" || value === "worktree"
                  ? resolveEnvModeLabel(value, m)
                  : unavailable
                    ? gt({ context: "setting value cannot be read" })`Unavailable`
                    : gt({ context: "values differ across targets" })`Mixed`
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="local">{resolveEnvModeLabel("local", m)}</SelectItem>
            <SelectItem value="worktree">{resolveEnvModeLabel("worktree", m)}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );

  const fallbackRow = !isProjectScope ? (
    <SettingsRow
      serverScoped
      settingKeys={["fallbackModelSelection"]}
      mixed={mixedFallback}
      {...searchableSetting("fallback-model")}
      description={gt`Used for new threads when the default model's provider is out of usage.`}
      resetAction={
        mixedFallback || settings.fallbackModelSelection !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset fallback model to default`}
            onClick={() => updateSettings({ fallbackModelSelection: null })}
          />
        ) : null
      }
      control={
        fallbackSelection ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={representative?.environmentId ?? null}
              activeInstanceId={fallbackSelection.instanceId}
              model={fallbackSelection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={fallbackModelOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              settingLabel={gt`Fallback model`}
              {...(mixedFallback
                ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                : settings.fallbackModelSelection === null
                  ? { triggerLabel: gt({ context: "no fallback model" })`None` }
                  : {})}
              getModelDisabledReason={modelDisabledReason}
              onInstanceModelChange={(instanceId, model) => {
                const reason = modelDisabledReason(instanceId, model);
                if (reason) {
                  toastManager.add({
                    type: "error",
                    title: gt`Fallback model not saved`,
                    description: reason,
                  });
                  return;
                }
                updateSettings({
                  fallbackModelSelection: pickModelSelection(
                    mixedFallback ? null : settings.fallbackModelSelection,
                    instanceId,
                    model,
                    entries,
                  ),
                });
              }}
            />
            {settings.fallbackModelSelection !== null && fallbackEntry && !mixedFallback ? (
              <TraitsPicker
                provider={fallbackEntry.driverKind}
                models={fallbackEntry.models}
                model={fallbackSelection.model}
                modelOptions={fallbackSelection.options ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  updateSettings({
                    fallbackModelSelection: createModelSelection(
                      fallbackSelection.instanceId,
                      fallbackSelection.model,
                      options,
                    ),
                  })
                }
              />
            ) : null}
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">
            <T>No providers available</T>
          </span>
        )
      }
    />
  ) : null;

  return (
    <SettingsSection
      {...subsection(
        category === "source-control" ? "source-control-defaults" : "project-defaults",
      )}
    >
      {category === "project" ? (
        <>
          {modelRow}
          {isProjectScope ? <ProjectPoolSettings /> : null}
          {fallbackRow}
          {workspaceRow}
        </>
      ) : category === "general" ? (
        <>
          {modelRow}
          {fallbackRow}
          <SettingsRow
            serverScoped
            settingKeys={["defaultRuntimeMode"]}
            mixed={mixedPermissions}
            {...searchableSetting("default-permissions")}
            description={
              isProjectScope
                ? gt`Permissions for new threads in this project.`
                : gt`Default permissions for new threads. Projects can override them.`
            }
            resetAction={
              settings.defaultRuntimeMode !== DEFAULT_SERVER_SETTINGS.defaultRuntimeMode ? (
                <SettingResetButton
                  ariaLabel={gt`Reset default permissions to default`}
                  onClick={() =>
                    updateSettings({
                      defaultRuntimeMode: DEFAULT_SERVER_SETTINGS.defaultRuntimeMode,
                    })
                  }
                />
              ) : null
            }
            control={
              <Select
                value={mixedPermissions ? null : settings.defaultRuntimeMode}
                onValueChange={(value) => {
                  if (value) updateSettings({ defaultRuntimeMode: value });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Default permissions`}>
                  {!mixedPermissions && (
                    <PermissionIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <SelectValue>
                    {mixedPermissions
                      ? gt({ context: "values differ across targets" })`Mixed`
                      : m(runtimeModeConfig[settings.defaultRuntimeMode].label)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {runtimeModeOptions.map((mode) => {
                    const option = runtimeModeConfig[mode];
                    const Icon = option.icon;
                    const managedReason = firstManagedDenial(
                      connectedEnvironments.map(
                        (environment) => environment.serverConfig?.managedPolicy,
                      ),
                      (policy) => managedRuntimeModeDenial(policy, mode, m),
                    );
                    return (
                      <SelectItem
                        key={mode}
                        value={mode}
                        disabled={managedReason !== undefined}
                        className="min-w-64"
                      >
                        <div className="grid gap-0.5">
                          <span className="inline-flex items-center gap-1.5 font-medium">
                            <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                            {m(option.label)}
                          </span>
                          <span className="text-xs leading-4 text-muted-foreground">
                            {managedReason ?? m(option.description)}
                          </span>
                        </div>
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
            }
          />
          {workspaceRow}
        </>
      ) : (
        <>
          {isProjectScope
            ? accountTargets.map((candidate) => (
                <ProjectSourceControlAccountRow
                  key={candidate.environmentId}
                  environmentId={candidate.environmentId}
                  projectId={candidate.projectId}
                  environmentLabel={accountTargets.length > 1 ? candidate.label : null}
                />
              ))
            : null}
          <SettingsRow
            serverScoped
            settingKeys={["defaultAutoPull"]}
            mixed={mixedAutoPull}
            id="automatic-pull"
            title={gt`Automatically pull`}
            description={
              isProjectScope
                ? gt`Keeps this project's default branch current when the checkout has no local changes or commits.`
                : gt`Keeps the default branch current when the checkout has no local changes or commits. Projects can override it.`
            }
            resetAction={
              settings.defaultAutoPull ? (
                <SettingResetButton
                  ariaLabel={gt`Reset default automatic pull to default`}
                  tooltip={gt`Reset automatic pull to off`}
                  onClick={() => updateSettings({ defaultAutoPull: false })}
                />
              ) : null
            }
            control={
              <Switch
                aria-label={gt`Default automatic pull`}
                mixed={mixedAutoPull}
                checked={mixedAutoPull ? false : settings.defaultAutoPull}
                onCheckedChange={(enabled) => updateSettings({ defaultAutoPull: enabled })}
              />
            }
          />
          <SettingsRow
            serverScoped
            settingKeys={["removeAgentCreditsOnMerge"]}
            mixed={mixedAgentCredits}
            {...searchableSetting("remove-agent-credits-on-merge")}
            description={gt`Remove recognized agent credit lines from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.`}
            resetAction={
              settings.removeAgentCreditsOnMerge ? (
                <SettingResetButton
                  ariaLabel={gt`Reset agent credit removal to default`}
                  tooltip={gt`Keep agent credits`}
                  onClick={() => updateSettings({ removeAgentCreditsOnMerge: false })}
                />
              ) : null
            }
            control={
              <Switch
                aria-label={gt`Remove agent credits when merging`}
                mixed={mixedAgentCredits}
                checked={mixedAgentCredits ? false : settings.removeAgentCreditsOnMerge}
                onCheckedChange={(enabled) =>
                  updateSettings({ removeAgentCreditsOnMerge: enabled })
                }
              />
            }
          />
          <SettingsRow
            serverScoped
            settingKeys={["pullRequestMergeMethod"]}
            mixed={mixedMergeMethod}
            {...searchableSetting("pull-request-merge-method")}
            description={
              isProjectScope
                ? gt`Pull requests in this project start with this method.`
                : gt`Pull requests start with this method. Last selected reuses whatever you chose most recently on this device.`
            }
            resetAction={
              settings.pullRequestMergeMethod !== null ? (
                <SettingResetButton
                  ariaLabel={gt`Reset default merge method to default`}
                  tooltip={gt`Reset to last selected`}
                  onClick={() => updateSettings({ pullRequestMergeMethod: null })}
                />
              ) : null
            }
            control={
              <Select
                value={mixedMergeMethod ? null : (settings.pullRequestMergeMethod ?? "last")}
                onValueChange={(value) => {
                  if (value === "last") updateSettings({ pullRequestMergeMethod: null });
                  else if (value === "merge" || value === "squash" || value === "rebase")
                    updateSettings({ pullRequestMergeMethod: value });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Default pull request merge method`}>
                  <SelectValue>
                    {(value: string | null) =>
                      value === "merge" || value === "squash" || value === "rebase"
                        ? m(PULL_REQUEST_MERGE_METHOD_LABELS[value])
                        : value === "last"
                          ? gt`Last selected`
                          : gt({ context: "values differ across targets" })`Mixed`
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="last">
                    <T>Last selected</T>
                  </SelectItem>
                  <SelectItem value="merge">{m(PULL_REQUEST_MERGE_METHOD_LABELS.merge)}</SelectItem>
                  <SelectItem value="squash">
                    {m(PULL_REQUEST_MERGE_METHOD_LABELS.squash)}
                  </SelectItem>
                  <SelectItem value="rebase">
                    {m(PULL_REQUEST_MERGE_METHOD_LABELS.rebase)}
                  </SelectItem>
                </SelectPopup>
              </Select>
            }
          />
        </>
      )}
    </SettingsSection>
  );
}

export function WorktreeSubmodulesRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, target, connectedEnvironments } = useSettingsScope();
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedSubmodules = useScopedSettingsMixed(["worktreeSubmodules"]);
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const unavailable = connectedEnvironments.length === 0;
  const effective = target
    ? resolveProjectSettings(target.settings, null, null, null).settings
    : null;

  return (
    <SettingsRow
      serverScoped
      settingKeys={["worktreeSubmodules"]}
      mixed={mixedSubmodules}
      {...searchableSetting("worktree-submodules")}
      description={
        isProjectScope
          ? gt`How new worktrees in this project populate git submodules.`
          : gt`How new worktrees populate git submodules. Projects and their t3.json can override it.`
      }
      resetAction={
        !isProjectScope && settings.worktreeSubmodules !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset worktree submodules to default`}
            onClick={() => updateSettings({ worktreeSubmodules: null })}
          />
        ) : null
      }
      control={
        <Select
          value={mixedSubmodules ? null : (effective?.worktreeSubmodules ?? null)}
          onValueChange={(value) => {
            if (isWorktreeSubmodules(value)) updateSettings({ worktreeSubmodules: value });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Worktree submodules`}>
            <SelectValue>
              {(value: string | null) =>
                isWorktreeSubmodules(value)
                  ? m(WORKTREE_SUBMODULES_LABELS[value])
                  : unavailable
                    ? gt({ context: "setting value cannot be read" })`Unavailable`
                    : gt({ context: "values differ across targets" })`Mixed`
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {WORKTREE_SUBMODULES_OPTIONS.map((option) => (
              <SelectItem key={option} value={option}>
                {m(WORKTREE_SUBMODULES_LABELS[option])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const POOL_SETTING_KEYS = ["accountPools"] as const;
const NO_POOL_BOOK = emptyPoolBook();

function ProjectPoolSettings() {
  const { scope, environments, connectedEnvironments } = useSettingsScope();
  const sync = useAtomValue(accountPools.fleetAtom);
  const scoped = sync.machines.filter(({ environmentId }) =>
    scope.environmentIds.includes(environmentId),
  );
  const machines = scoped.filter((machine) => !hasNoPools(machine));
  const key = JSON.stringify(scope.members.map(({ environmentId, id }) => [environmentId, id]));
  const writes = useAtomValue(pendingScopedWritesAtom);
  const confirmed = applyPendingScopedWrites(
    environments,
    writes.filter(({ settledOver }) => settledOver !== undefined),
  );
  const current = scope.members.map(({ environmentId, id }) => {
    const settings = confirmed.find((machine) => machine.environmentId === environmentId)
      ?.serverConfig?.settings;
    return settings === undefined
      ? undefined
      : (settings.projectSettingsOverrides[id]?.accountPools ?? {});
  });
  const retained = useRetainedValue(
    key,
    current.every((pools) => pools !== undefined) ? JSON.stringify(current) : null,
  );
  const saved =
    retained === null
      ? []
      : (JSON.parse(retained) as Array<Partial<Record<AccountProvider, AccountPoolKey>>>);
  const offline = scope.environmentIds.some(
    (id) => !connectedEnvironments.some(({ environmentId }) => environmentId === id),
  );
  const loading =
    !offline &&
    (machines.length === 0 ||
      machines.some(
        ({ snapshot }) =>
          snapshot === "loading" ||
          (typeof snapshot !== "string" && snapshot.state === "converting"),
      ));
  const timedOut = useReadTimedOut(loading);
  const failed =
    !offline && (timedOut || (!loading && machines.some(({ snapshot }) => snapshot === "failed")));
  if (scoped.length > 0 && machines.length === 0) return null;
  return (
    <>
      {(["claudeAgent", "codex"] as const).map((provider) => (
        <ProjectPoolRow
          key={JSON.stringify([key, provider])}
          provider={provider}
          book={sync.knownBook ?? NO_POOL_BOOK}
          machineBooks={machines.map(({ environmentId }) => ({
            environmentId,
            book: environmentPoolBook(sync, environmentId) ?? NO_POOL_BOOK,
          }))}
          saved={saved.map((entry) => entry[provider])}
          environmentIds={scope.environmentIds}
          offline={offline}
          loading={loading && !timedOut}
          failed={failed}
        />
      ))}
    </>
  );
}

function ProjectPoolRow({
  provider,
  book,
  machineBooks,
  saved,
  environmentIds,
  offline,
  loading,
  failed,
}: {
  readonly provider: AccountProvider;
  readonly book: typeof NO_POOL_BOOK;
  readonly machineBooks: readonly {
    readonly environmentId: EnvironmentId;
    readonly book: typeof NO_POOL_BOOK;
  }[];
  readonly saved: readonly (AccountPoolKey | undefined)[];
  readonly environmentIds: readonly EnvironmentId[];
  readonly offline: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
}) {
  const m = useMessages();
  const update = useUpdateScopedSettings();
  const [failedToSave, setFailedToSave] = useState(false);
  const { value, options } = projectPoolOptions(book, provider, saved);
  // A machine skips a project pool it does not have and runs on its own default.
  const offered = options.filter((option) =>
    machineBooks.every(
      (machine) =>
        resolveThreadPool({
          ...machine,
          provider,
          thread: {},
          parentPoolId: null,
          projectPoolId: option.value,
        })?.from === "project",
    ),
  );
  const copy = accountPoolCopy.projectSettings;
  const title = m(provider === "claudeAgent" ? copy.claudePool : copy.codexPool);
  const inherit = m(copy.sameAsMachine);
  const optionLabel = (option: (typeof options)[number]) =>
    option.label ?? accountPoolLabel(book, option.value, provider);
  const machinePool =
    offline && value === null
      ? projectPoolOptions(
          book,
          provider,
          environmentIds.map(
            (environmentId) =>
              book.machineDefaults.find(
                (row) => row.environmentId === environmentId && row.provider === provider,
              )?.poolId,
          ),
        ).value
      : null;
  const selected = options.find((option) => option.value === (value ?? machinePool));
  // Offline and never read: "Same as machine" would claim a saved pool away.
  const unread =
    offline &&
    value === null &&
    (saved.length === 0 || (book === NO_POOL_BOOK && saved.some((id) => id !== undefined)));
  const selectedLabel = selected
    ? optionLabel(selected)
    : unread
      ? m(accountPoolCopy.addAccount.offline)
      : value === undefined
        ? m(msg({ context: "values differ across targets" })`Mixed`)
        : inherit;

  return (
    <SettingsRow
      serverScoped
      settingKeys={POOL_SETTING_KEYS}
      settingField={provider}
      className="[&_svg.lucide-layers]:text-muted-foreground"
      mixed={value === undefined}
      onResetOverride={() => {
        setFailedToSave(false);
        update({ accountPools: { [provider]: null } }, { onFailed: () => setFailedToSave(true) });
      }}
      title={title}
      description={m(copy.accountsForNewThreads)}
      status={
        failedToSave ? (
          <span role="alert">{m(accountPoolCopy.errors.editOutcomeUnknown)}</span>
        ) : null
      }
      control={
        <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:max-w-64">
          <Select
            value={value === undefined ? null : value === null ? "inherit" : `pool:${value}`}
            disabled={offline || loading || failed || options.length === 0}
            onValueChange={(next) => {
              if (next === null) return;
              const poolId =
                next === "inherit"
                  ? null
                  : options.find(({ value }) => `pool:${value}` === next)?.value;
              if (poolId === undefined) return;
              setFailedToSave(false);
              update(
                { accountPools: { [provider]: poolId } },
                { onFailed: () => setFailedToSave(true) },
              );
            }}
          >
            <SelectTrigger size="sm" aria-label={title} className="after:inset-0">
              <SelectValue className="min-w-0">
                <span dir="auto" className="block min-w-0 truncate">
                  {loading && !selected
                    ? m(accountPoolCopy.page.loading)
                    : failed && !selected
                      ? m(accountPoolCopy.page.failed)
                      : selectedLabel}
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="inherit">{inherit}</SelectItem>
              {offered.map((option) => (
                <SelectItem key={option.value} value={`pool:${option.value}`}>
                  <span dir="auto" className="min-w-0 whitespace-normal wrap-anywhere">
                    {optionLabel(option)}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {failed ? (
            <>
              {selected ? (
                <span role="alert" className="text-xs text-muted-foreground">
                  {m(accountPoolCopy.page.failed)}
                </span>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                onClick={() => accountPools.refresh(appAtomRegistry)}
              >
                {m(accountPoolCopy.page.retry)}
              </Button>
            </>
          ) : !offline && !loading && options.length === 0 ? (
            <>
              <span className="text-xs text-muted-foreground">{m(accountPoolCopy.page.empty)}</span>
              <Button
                size="sm"
                variant="link"
                render={
                  <Link
                    to="/settings/accounts"
                    search={{ project: undefined, machine: undefined, checkout: undefined }}
                  />
                }
              >
                {m(accountPoolCopy.page.title)}
              </Button>
            </>
          ) : null}
        </div>
      }
    />
  );
}
