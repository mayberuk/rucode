import {
  OrchestratorMcpFailure,
  USAGE_TOOL_NAME,
  UsageToolAnswer,
  UsageToolInput,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";

import * as AccountRegistry from "../../../accounts/AccountRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PluginCards from "../../../pluginCards/core/PluginCards.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as UsageFederation from "../../../usage/ledger/UsageFederation.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const UsageReadTool = Tool.make(USAGE_TOOL_NAME, {
  description:
    "Read-only. Account limits, resets, pace and forecast per pool, what burns them, and spend, across linked machines.",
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
  ],
})
  .annotate(Tool.Title, "Read account usage")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const UsageToolkit = Toolkit.make(UsageReadTool);
