import * as McpToolAccess from "../../McpToolAccess.ts";
import { UsageToolkit } from "./tools.ts";
import { usageToolAnswer } from "./usageToolAnswer.ts";

const handlers = {
  usage_read: McpToolAccess.reads(usageToolAnswer),
} satisfies McpToolAccess.Handlers<typeof UsageToolkit.tools>;

export const layer = McpToolAccess.toLayer(UsageToolkit, handlers);
