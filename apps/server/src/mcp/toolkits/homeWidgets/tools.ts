import { HomeWidgetId } from "@t3tools/contracts/baseSchemas";
import { HomeWidget, HomeWidgetContent } from "@t3tools/contracts/homeWidget";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HomeWidgets from "../../../homeWidgets.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { ListAnswerFields } from "../../listAnswer.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HomeWidgets.HomeWidgetService,
  ],
};

const WidgetSetTool = Tool.make("t3_widget_set", {
  ...shared,
  description:
    "Set a phone Home Screen widget in RuCode mobile. Omit id to create, pass it to replace title and elements. Gather data first. Text, gauges and lists stay fixed until set again, e.g. by a task. Buttons open HTTPS, prompt this thread or run a task. Toggleable lists and counters sync phone edits, so read with t3_widget_list(id) before rewriting. Other taps open this thread.",
  parameters: Schema.Struct({
    id: Schema.optionalKey(HomeWidgetId.annotate({ description: "Update this widget." })),
    ...HomeWidgetContent.fields,
  }),
  success: Schema.Struct({ widget: HomeWidget, placement: Schema.String }),
})
  .annotate(Tool.Title, "Set Home Screen widget")
  .annotate(Tool.Destructive, false);

const WidgetListTool = Tool.make("t3_widget_list", {
  ...shared,
  description: "List local phone Home Screen widgets. Use after to page, id for full content.",
  parameters: Schema.Struct({
    after: Schema.optionalKey(HomeWidgetId),
    id: Schema.optionalKey(HomeWidgetId),
  }),
  success: Schema.Struct({
    widgets: Schema.Array(
      Schema.Struct({
        ...HomeWidget.fields,
        contentLeftOut: Schema.optionalKey(Schema.Boolean),
      }),
    ),
    ...ListAnswerFields,
  }),
})
  .annotate(Tool.Title, "List Home Screen widgets")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const WidgetDeleteTool = Tool.make("t3_widget_delete", {
  ...shared,
  description: "Delete a phone Home Screen widget, only when the user asks.",
  parameters: Schema.Struct({ id: HomeWidgetId }),
  success: Schema.Struct({ id: HomeWidgetId }),
})
  .annotate(Tool.Title, "Delete Home Screen widget")
  .annotate(Tool.Destructive, true);

export const HomeWidgetToolkit = Toolkit.make(WidgetSetTool, WidgetListTool, WidgetDeleteTool);
