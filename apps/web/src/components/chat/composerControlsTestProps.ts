import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ComponentProps } from "react";

import type { ComposerControlsBar } from "./ComposerControlsBar";
import { resolveRuntimeModeOption, runtimeModeOptions } from "./runtimeModeConfig";

const environmentId = EnvironmentId.make("devbox-biruk");
const instanceId = ProviderInstanceId.make("claude-main");
const runtimeOptions = runtimeModeOptions.map((mode) => resolveRuntimeModeOption(mode));
const driver = ProviderDriverKind.make("claudeAgent");
const model = "sonnet";
type ControlsProps = ComponentProps<typeof ComposerControlsBar>;
export const composerControlsProps: Omit<
  ControlsProps,
  "account" | "modelPickerOpen" | "onModelPickerOpenChange"
> = {
  environmentId,
  onAddProvider: undefined,
  workspaceCwd: null,
  routeKind: "server",
  routeThreadRef: { environmentId, threadId: ThreadId.make("pool-thread") },
  draftId: null,
  selectedProvider: driver,
  selectedInstanceId: instanceId,
  selectedModel: model,
  selectedProviderModels: [],
  composerModelOptions: null,
  reportedModelSelection: null,
  promptUltrathink: "none",
  onPromptEdit: () => {},
  effortDisplay: "label",
  permissionsShownInStrip: false,
  compatibleRuntimeMode: "full-access",
  defaultRuntimeMode: "full-access",
  compatibleRuntimeModeOptions: runtimeOptions,
  handleRuntimeModeChange: () => {},
  composerControlsCollapsed: false,
  composerControlsHidden: false,
  restingHiddenBlockCount: 0,
  iconOnlyBlockCount: 0,
  showProviderUnavailable: false,
  providerSetupInstanceId: undefined,
  onOpenProviderSetup: () => {},
  providerCatalogPending: false,
  isSendBusy: false,
  multipleModelsEnabled: false,
  multipleModelSelections: null,
  onMultipleModelSelectionsChange: () => {},
  selectedModelSelection: { instanceId: instanceId, model },
  onProviderModelSelect: () => {},
  activeThreadModelSelection: null,
  selectedModelForPickerWithCustomFallback: model,
  lockedProvider: driver,
  lockedContinuationGroupKey: null,
  providerInstanceEntries: [],
  keybindings: [],
  modelOptionsByInstance: new Map(),
  terminalOpen: false,
  modelPickerIconClassName: undefined,
  getModelDisabledReason: () => null,
};
