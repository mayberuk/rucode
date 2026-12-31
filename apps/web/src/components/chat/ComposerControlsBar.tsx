import { useLayoutEffect } from "react";
import { type StoreApi, useStore } from "zustand";
import type { ChatComposerProps } from "./ChatComposer";
import type { PromptUltrathink } from "./TraitsPicker";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { type AppModelOption } from "../../modelSelection";
import { useGT, useMessages } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { ComposerControl } from "./ComposerControl";
import {
  ComposerFooterModeControls,
  ComposerModelPicker,
  type RuntimeModeOption,
} from "./ComposerFooterControls";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { EffortDisplay } from "@t3tools/contracts/settings";
import { cn } from "~/lib/utils";
import { resolveComposerTraitsInput } from "./composerProviderState";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "./ComposerModelEffort";
import type { useComposerProviderModel } from "./useComposerProviderModel";
import { resolveComposerControlsOwnership } from "./composerControlsOwnership";
import { ComposerAccountMenu, type ComposerAccount } from "./ComposerAccountMenu";
import { ComposerAccountChip, type ComposerAccount as LegacyAccount } from "./ComposerAccountChip";
import { isJarvisThread } from "@t3tools/contracts/jarvis";
import { useThreadShell } from "../../state/entities";

/**
 * The composer footer controls: the model picker (which also holds effort, speed and
 * permissions), mode controls and the overflow menu for blocks that do not fit. Rendered in the
 * expanded footer or the resting controls host.
 */
// Model and effort share one trigger; it stays filled while its popup is open.
const MODEL_TRIGGER_STATES = "data-popup-open:bg-accent data-popup-open:text-foreground";

export function ComposerControlsBar(props: {
  environmentId: EnvironmentId;
  workspaceCwd: string | null;
  routeKind: ChatComposerProps["routeKind"];
  routeThreadRef: ChatComposerProps["routeThreadRef"];
  draftId: ChatComposerProps["draftId"];
  selectedProvider: ProviderDriverKind;
  selectedInstanceId: ProviderInstanceId;
  selectedModel: string;
  selectedProviderModels: ServerProvider["models"];
  composerModelOptions: ReturnType<typeof useComposerProviderModel>["composerModelOptions"];
  reportedModelSelection: ChatComposerProps["reportedModelSelection"];
  promptUltrathink: PromptUltrathink;
  onPromptEdit: (edit: (prompt: string) => string) => void;
  effortDisplay: EffortDisplay;
  /** The strip under a new thread names the permissions, so the row does not repeat them. */
  permissionsShownInStrip: boolean;
  compatibleRuntimeMode: RuntimeMode;
  defaultRuntimeMode: RuntimeMode | undefined;
  compatibleRuntimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  handleRuntimeModeChange: (mode: RuntimeMode) => void;
  composerControlsCollapsed: boolean;
  composerControlsHidden: boolean;
  restingHiddenBlockCount: number;
  iconOnlyBlockCount: number;
  showProviderUnavailable: boolean;
  providerSetupInstanceId: ProviderInstanceId | undefined;
  onOpenProviderSetup: ChatComposerProps["onOpenProviderSetup"];
  onAddProvider: (() => void) | undefined;
  providerCatalogPending: boolean;
  isSendBusy: boolean;
  multipleModelsEnabled: boolean;
  multipleModelSelections: ChatComposerProps["multipleModelSelections"];
  onMultipleModelSelectionsChange: ChatComposerProps["onMultipleModelSelectionsChange"];
  selectedModelSelection: ModelSelection;
  onProviderModelSelect: ChatComposerProps["onProviderModelSelect"];
  activeThreadModelSelection: ChatComposerProps["activeThreadModelSelection"];
  selectedModelForPickerWithCustomFallback: string;
  lockedProvider: ChatComposerProps["lockedProvider"];
  lockedContinuationGroupKey: string | null;
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings: ChatComposerProps["keybindings"];
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  terminalOpen: boolean;
  modelPickerOpen: StoreApi<boolean>;
  modelPickerIconClassName: string | undefined;
  getModelDisabledReason: ChatComposerProps["getModelDisabledReason"];
  /** Only the model and effort: no permissions, account or overflow. */
  modelOnly?: boolean;
  /** The thread's or draft's account; null when its instance is not bound to a pooled account. */
  account?: ComposerAccount | LegacyAccount | null;
}) {
  const {
    environmentId,
    routeKind,
    routeThreadRef,
    draftId,
    selectedProvider,
    selectedInstanceId,
    selectedModel,
    selectedProviderModels,
    composerModelOptions,
    reportedModelSelection,
    promptUltrathink,
    onPromptEdit,
    compatibleRuntimeMode,
    defaultRuntimeMode,
    compatibleRuntimeModeOptions,
    handleRuntimeModeChange,
    composerControlsCollapsed,
    composerControlsHidden,
    restingHiddenBlockCount: measuredHiddenBlockCount,
    iconOnlyBlockCount,
    showProviderUnavailable,
    providerSetupInstanceId,
    onOpenProviderSetup,
    onAddProvider,
    providerCatalogPending,
    isSendBusy,
    multipleModelsEnabled,
    multipleModelSelections,
    onMultipleModelSelectionsChange,
    selectedModelSelection,
    onProviderModelSelect,
    activeThreadModelSelection,
    selectedModelForPickerWithCustomFallback,
    lockedProvider,
    lockedContinuationGroupKey,
    providerInstanceEntries,
    keybindings,
    modelOptionsByInstance,
    terminalOpen,
    modelPickerOpen,
    modelPickerIconClassName,
    getModelDisabledReason,
    modelOnly = false,
  } = props;
  const isJarvis = isJarvisThread({ tags: useThreadShell(routeThreadRef)?.source.tags });
  const pickerOpen = useStore(modelPickerOpen);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismiss the portaled menu before hidden composer controls paint
  useLayoutEffect(() => {
    if (composerControlsHidden && pickerOpen) modelPickerOpen.setState(false);
  }, [composerControlsHidden, pickerOpen, modelPickerOpen]);
  const accessMatchesDefault = compatibleRuntimeMode === defaultRuntimeMode;
  const pooled = props.account && "menu" in props.account ? props.account : null;
  const pinned =
    pooled !== null
      ? pooled.menu._tag === "ready" && pooled.menu.pin?.checked === true
      : props.account != null && "chip" in props.account
        ? props.account.chip.mode._tag === "pinned"
        : false;
  // A pinned chat keeps its account control wherever the model button shows: it is the way out.
  const bare = modelOnly || (showProviderUnavailable && pinned);
  const account =
    (modelOnly && !pinned) ||
    (pooled?.menu._tag === "ready" && !pooled.menu.showChip && !pooled.offline && !pooled.error)
      ? null
      : (props.account ?? null);
  const {
    accessDisplay,
    blockIds,
    hiddenBlockIds: hiddenRestingBlockIds,
    overflowShowsPermissions,
    overflowShowsAccount,
    pickerOwnsModeShortcut,
  } = resolveComposerControlsOwnership({
    matchesDefault: isJarvis || accessMatchesDefault || props.permissionsShownInStrip,
    collapsed: composerControlsCollapsed,
    // Without the other controls there is no overflow menu for the account to move into.
    hasAccountBlock: account !== null && !bare,
    measuredHiddenBlockCount,
  });
  const noAccount = pooled?.menu._tag === "ready" && pooled.menu.details.account === null;
  const accountShown =
    pooled !== null && account !== null && !composerControlsHidden && !overflowShowsAccount;
  const controlSize = composerControlsCollapsed ? "xs" : "sm";
  const gt = useGT();
  const m = useMessages();
  const applyThreadModelPick = useApplyThreadModelPick();
  const applyRouteThreadModelPick = useStableCallback(() => applyThreadModelPick(routeThreadRef));
  const traitsInput = resolveComposerTraitsInput({
    provider: selectedProvider,
    instanceId: selectedInstanceId,
    ...(routeKind === "server"
      ? { threadRef: routeThreadRef, onDraftModelOptionsChange: applyRouteThreadModelPick }
      : {}),
    ...(routeKind === "draft" && draftId ? { draftId } : {}),
    model: selectedModel,
    models: selectedProviderModels,
    modelOptions: composerModelOptions?.[selectedInstanceId],
    reportedModelSelection,
    promptUltrathink,
    onPromptEdit,
  });
  const effort = describeComposerEffort(traitsInput, props.effortDisplay, controlSize, m);
  const modeControl = (
    <ComposerFooterModeControls
      isJarvis={isJarvis}
      runtimeMode={compatibleRuntimeMode}
      runtimeModeOptions={compatibleRuntimeModeOptions}
      size={controlSize}
      hidden={composerControlsHidden || overflowShowsPermissions}
      accessDisplay={accessDisplay}
      emphasized={!accessMatchesDefault}
      onRuntimeModeChange={handleRuntimeModeChange}
    />
  );
  const accountControl =
    account === null ? null : "menu" in account ? (
      <ComposerAccountMenu
        account={account}
        size={controlSize}
        hidden={composerControlsHidden || overflowShowsAccount}
      />
    ) : (
      <ComposerAccountChip
        account={account}
        size={controlSize}
        hidden={composerControlsHidden || overflowShowsAccount}
      />
    );
  const restingBlockDefs = blockIds.map((id) => ({
    id,
    content: id === "account" ? accountControl : modeControl,
  }));
  // Its own element, so typing (which rebuilds the controls around it) leaves it cached.
  const composerModelPicker = (
    <ComposerModelPicker
      environmentId={environmentId}
      workspaceCwd={props.workspaceCwd}
      compact={false}
      isComposerOwned
      // The trigger grows away from this edge when its model or effort label changes.
      popupAlign={composerControlsCollapsed ? "start" : "end"}
      disabled={providerCatalogPending || isSendBusy}
      multipleModelsEnabled={multipleModelsEnabled}
      multipleModelSelections={multipleModelSelections}
      onMultipleModelSelectionsChange={onMultipleModelSelectionsChange}
      selectedModelSelection={selectedModelSelection}
      onProviderModelSelect={onProviderModelSelect}
      activeInstanceId={
        providerCatalogPending
          ? (activeThreadModelSelection?.instanceId ?? selectedInstanceId)
          : selectedInstanceId
      }
      model={
        providerCatalogPending
          ? (activeThreadModelSelection?.model ?? selectedModelForPickerWithCustomFallback)
          : selectedModelForPickerWithCustomFallback
      }
      lockedProvider={lockedProvider}
      lockedContinuationGroupKey={lockedContinuationGroupKey}
      instanceEntries={providerInstanceEntries}
      keybindings={keybindings}
      accountInput={pooled?.input}
      hideAccountBadge={noAccount || accountShown}
      modelOptionsByInstance={modelOptionsByInstance}
      size={controlSize}
      triggerClassName={cn(
        "group/model-trigger",
        MODEL_TRIGGER_STATES,
        composerControlsCollapsed ? "min-w-13 shrink text-xs!" : "min-w-13",
      )}
      triggerSuffix={effort.suffix}
      triggerDetail={effort.detail}
      triggerShortcuts={
        !isJarvis && !modelOnly && pickerOwnsModeShortcut
          ? "composer.effort composer.mode"
          : "composer.effort"
      }
      effortColumn={<ComposerEffortColumn traits={traitsInput} />}
      footer={
        <ComposerPickerFooter
          traits={traitsInput}
          runtimeMode={compatibleRuntimeMode}
          runtimeModeOptions={isJarvis || modelOnly ? [] : compatibleRuntimeModeOptions}
          onRuntimeModeChange={handleRuntimeModeChange}
        />
      }
      terminalOpen={terminalOpen}
      open={pickerOpen && !composerControlsHidden}
      instanceIndicatorBackground={
        composerControlsCollapsed
          ? "color-mix(in srgb, var(--chat-composer-glass-surface) var(--glass-opacity), transparent)"
          : "var(--contrast-input)"
      }
      {...(modelPickerIconClassName
        ? { activeProviderIconClassName: modelPickerIconClassName }
        : {})}
      onOpenChange={modelPickerOpen.setState}
      getModelDisabledReason={getModelDisabledReason}
      onOpenProviderSetup={onOpenProviderSetup}
      {...(onAddProvider ? { onAddProvider } : {})}
    />
  );
  const modelControl = showProviderUnavailable ? (
    <ComposerControl
      type="button"
      disabled={!providerSetupInstanceId}
      onClick={() => {
        if (providerSetupInstanceId) {
          onOpenProviderSetup(providerSetupInstanceId);
        }
      }}
      data-chat-provider-unavailable="true"
      className="shrink-0"
    >
      <CircleAlertIcon className="size-4" />
      {providerSetupInstanceId ? gt`Open provider settings` : gt`No provider available`}
    </ComposerControl>
  ) : (
    composerModelPicker
  );

  const restingBlocks = restingBlockDefs.map((def, index) => {
    const hidden = index >= restingBlockDefs.length - hiddenRestingBlockIds.length;
    const iconOnly = index >= restingBlockDefs.length - iconOnlyBlockCount;
    return {
      id: def.id,
      node: (
        <div
          key={def.id}
          data-resting-block={def.id}
          data-composer-block-icon-only={iconOnly ? "true" : "false"}
          aria-hidden={hidden || undefined}
          inert={hidden || undefined}
          className={cn(
            "flex w-max min-w-max shrink-0 items-center gap-1",
            hidden && "pointer-events-none invisible absolute",
            iconOnly &&
              "[&_[data-composer-control-label]]:pointer-events-none [&_[data-composer-control-label]]:invisible [&_[data-composer-control-label]]:absolute [&_[data-composer-control-label]]:w-max [&_[data-composer-control-compact-icon]]:[visibility:inherit] [&_[data-composer-control-compact-icon]]:relative",
          )}
        >
          {def.content}
        </div>
      ),
    };
  });

  if (bare)
    return (
      <>
        {accountControl}
        {modelControl}
      </>
    );
  return showProviderUnavailable || isJarvis ? (
    <>
      {modelControl}
      {isJarvis ? modeControl : null}
    </>
  ) : (
    <>
      {/* Blocks hide from the end, and measurement reads them in DOM order, so the account block
          leads both: it sits left of the picker and overflows last. */}
      {restingBlocks.filter((block) => block.id === "account").map((block) => block.node)}
      {modelControl}
      <>
        {restingBlocks.filter((block) => block.id !== "account").map((block) => block.node)}
        <div
          data-resting-controls-overflow
          aria-hidden={hiddenRestingBlockIds.length === 0 || undefined}
          inert={hiddenRestingBlockIds.length === 0 || undefined}
          className={cn(
            "min-w-0 shrink-0",
            hiddenRestingBlockIds.length === 0 && "pointer-events-none invisible absolute",
          )}
        >
          <CompactComposerControlsMenu
            runtimeMode={compatibleRuntimeMode}
            runtimeModeOptions={compatibleRuntimeModeOptions}
            size={controlSize}
            hidden={composerControlsHidden || hiddenRestingBlockIds.length === 0}
            // Permissions join the overflow only when their normal home is in it.
            showPermissions={overflowShowsPermissions}
            account={overflowShowsAccount ? account : null}
            onRuntimeModeChange={handleRuntimeModeChange}
          />
        </div>
      </>
    </>
  );
}
