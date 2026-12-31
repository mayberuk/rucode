import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { USAGE_TOOL_NAME, UsageToolAnswer, UsageToolInput } from "@t3tools/contracts/usageLedger";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as AccountRegistry from "../../../accounts/AccountRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PluginCards from "../../../pluginCards/core/PluginCards.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as UsageFederation from "../../../usage/ledger/UsageFederation.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const UsageReadTool = Tool.make(USAGE_TOOL_NAME, {
  description:
    "Limits, resets, pace, forecast, what burns them, spend, across linked machines; names those that did not answer.",
  parameters: UsageToolInput,
  success: UsageToolAnswer,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    UsageFederation.UsageFederation,
    AccountRegistry.AccountRegistry,
    ThreadManagementService.ThreadManagementService,
    ProviderRegistry.ProviderRegistry,
    PluginCards.PluginCards,
    ServerSettings.ServerSettingsService,
  ],
})
  .annotate(Tool.Title, "Read account usage")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const UsageToolkit = Toolkit.make(UsageReadTool);
